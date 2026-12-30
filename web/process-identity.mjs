// Shared by Web Chat and the standalone tmux snapshot hook. Keep this
// module independent of gateway packages and preview renderers.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function hasThread(id) {
  return typeof id === 'string' && idPattern.test(id);
}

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

const psStartTimes = batchProcessStarts(async (pids) => {
  const { stdout } = await run('/bin/ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')], {
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 1500,
  }).catch(() => ({ stdout: '' }));
  const times = new Map();
  for (const line of stdout.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (match) times.set(Number(match[1]), Date.parse(match[2] + ' UTC') / 1000);
  }
  return times;
});

const usesProcClock = (identity) => process.platform === 'android' || Object.hasOwn(identity, 'proc_start_ticks');
const identityStart = (identity) => Object.hasOwn(identity, 'proc_start_ticks') ? identity.proc_start_ticks : identity.started_at_ticks;
const validStart = (ticks) => Number.isSafeInteger(ticks) && ticks > 0;

export function sameProcessFingerprint(first, second) {
  return Boolean(first && second && first.pid === second.pid && validStart(identityStart(first))
    && usesProcClock(first) === usesProcClock(second) && identityStart(first) === identityStart(second));
}

export async function matchingProcesses(identities) {
  const proc = new Set();
  const ps = new Set();
  const valid = identities.filter((identity) => Number.isSafeInteger(identity?.pid) && identity.pid > 0
    && validStart(identityStart(identity)));
  for (const identity of valid) (usesProcClock(identity) ? proc : ps).add(identity.pid);
  const [procTimes, psTimes] = await Promise.all([procStartTimes([...proc]), psStartTimes([...ps])]);
  return new Set(valid.filter((identity) => (usesProcClock(identity) ? procTimes : psTimes).get(identity.pid) === identityStart(identity)));
}

export async function sameProcess(identity) {
  return (await matchingProcesses([identity])).has(identity);
}

export async function processEnvironment(pid, defaults = process.env) {
  const environment = process.platform === 'linux'
    ? await readFile('/proc/' + pid + '/environ', 'utf8').catch(() => null) : null;
  if (environment === null) return (name) => defaults[name];
  const variables = environment.split('\0');
  return (name) => variables.find((entry) => entry.startsWith(name + '='))?.slice(name.length + 1);
}
