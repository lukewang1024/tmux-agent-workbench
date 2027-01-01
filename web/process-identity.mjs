// Shared by Web Chat and the standalone tmux snapshot hook. Keep this
// module independent of gateway packages and preview renderers.
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function hasThread(id) {
  return typeof id === 'string' && idPattern.test(id);
}

export const usesProcfs = () => process.platform === 'linux' || process.platform === 'android';

export async function procStartTimes(pids) {
  const times = new Map();
  await Promise.all(pids.map(async (pid) => {
    const stat = await readFile('/proc/' + pid + '/stat', 'utf8').catch(() => '');
    const commEnd = stat.lastIndexOf(')');
    if (commEnd < 0) return;
    // Field 3 follows the command name, and field 22 is the start counter.
    const fields = stat.slice(commEnd + 1).trim().split(/\s+/);
    const ticks = Number(fields[19]);
    if (!['Z', 'X', 'x'].includes(fields[0]) && Number.isSafeInteger(ticks) && ticks > 0) times.set(pid, ticks);
  }));
  return times;
}

// Parallel provider discovery can ask for a separate ps for each pane. Group
// requests only until the command starts. A later check (including a second
// check after opening a file) always gets a new process observation.
export function batchProcessStarts(read) {
  let next;
  return (pids) => {
    if (!pids.length) return new Map();
    if (!next) {
      const ids = new Set();
      const result = new Promise((resolve) => setTimeout(resolve, 1)).then(() => {
        next = undefined;
        return read([...ids]);
      });
      next = { ids, result };
    }
    for (const pid of pids) next.ids.add(pid);
    return next.result;
  };
}

// procps quick selection reads just the requested PIDs. Older implementations
// reject the option. Remember only that capability, never the process list.
export function processStartReader(execute = run, platform = process.platform) {
  let quick = platform === 'linux';
  return async (pids) => {
    const read = (option) => execute('/bin/ps', ['-o', 'pid=,lstart=', option, pids.join(',')], {
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 1500,
    });
    const result = await (quick ? read('-q').catch((error) => {
      if (error.killed || !/unknown|unrecognized|invalid|illegal|unsupported|bad option|usage:/i.test(error.stderr || '')) throw error;
      quick = false;
      return read('-p');
    }) : read('-p')).catch(() => null);
    const times = new Map();
    for (const line of result?.stdout.split('\n') || []) {
      const match = line.trim().match(/^(\d+)\s+(.+)$/);
      if (match) times.set(Number(match[1]), Date.parse(match[2] + ' UTC') / 1000);
    }
    return times;
  };
}

const observations = new AsyncLocalStorage();
const readStarts = processStartReader();
const psStartTimes = batchProcessStarts((pids) => {
  const metrics = observations.getStore()?.metrics;
  return metrics ? metrics.measure('snapshotPs', () => readStarts(pids)) : readStarts(pids);
});

// A catalog may inspect the same process before and after opening a transcript,
// then again for status. Bind its wall-clock identity to Linux start ticks once.
// Every subsequent check still reads the kernel, including after a PID reuse.
export function observeCatalogProcesses(load, metrics) {
  const bound = process.platform === 'linux' ? new Map() : undefined;
  return observations.run({ bound, metrics }, load);
}

const usesProcClock = (identity) => process.platform === 'android' || Object.hasOwn(identity, 'proc_start_ticks');
const identityStart = (identity) => Object.hasOwn(identity, 'proc_start_ticks') ? identity.proc_start_ticks : identity.started_at_ticks;
const validStart = (ticks) => Number.isSafeInteger(ticks) && ticks > 0;

export function sameProcessFingerprint(first, second) {
  return Boolean(first && second && first.pid === second.pid && validStart(identityStart(first))
    && usesProcClock(first) === usesProcClock(second) && identityStart(first) === identityStart(second));
}

export async function matchingProcesses(identities) {
  const bound = observations.getStore()?.bound;
  const valid = identities.filter((identity) => Number.isSafeInteger(identity?.pid) && identity.pid > 0
    && validStart(identityStart(identity)));
  const native = valid.filter(usesProcClock);
  const wall = valid.filter((identity) => !usesProcClock(identity));
  const key = (identity) => identity.pid + '/' + identity.started_at_ticks;
  const pending = wall.filter((identity) => !bound?.has(key(identity)));
  const pids = (items) => [...new Set(items.map((identity) => identity.pid))];
  // Read the ticks before checking lstart so a replacement cannot inherit
  // the earlier ps observation. Never fall back on a tick mismatch.
  const ticks = await procStartTimes(pids(bound ? valid : native));
  const starts = await psStartTimes(pids(pending));
  const live = new Set(native.filter((identity) => ticks.get(identity.pid) === identityStart(identity)));
  for (const identity of wall) {
    const observed = ticks.get(identity.pid);
    const expected = bound?.get(key(identity));
    if (expected !== undefined ? expected !== observed : starts.get(identity.pid) !== identity.started_at_ticks) continue;
    if (bound && observed !== undefined) bound.set(key(identity), observed);
    live.add(identity);
  }
  return live;
}

export async function sameProcess(identity) {
  return (await matchingProcesses([identity])).has(identity);
}

export async function processEnvironment(pid, defaults = process.env) {
  const environment = usesProcfs()
    ? await readFile('/proc/' + pid + '/environ', 'utf8').catch(() => null) : null;
  if (environment === null) return (name) => defaults[name];
  const variables = environment.split('\0');
  return (name) => variables.find((entry) => entry.startsWith(name + '='))?.slice(name.length + 1);
}
