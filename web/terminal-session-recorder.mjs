import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

function agentIdentity() {
  let pid = process.ppid;
  for (let depth = 0; pid > 1 && depth < 6; depth++) {
    const result = execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'ppid=,lstart=,command='], {
      encoding: 'utf8', timeout: 500, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
    const match = /^\s*(\d+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.+?)\s*$/.exec(result);
    if (!match) return;
    const name = basename(match[3].split(/\s+/, 1)[0]);
    if (/^agy(?:\.real|-cli)?(?:-[a-z0-9._-]+)?$/i.test(name)) {
      const identity = { pid, started_at_ticks: Date.parse(match[2] + ' UTC') / 1000 };
      if (process.platform === 'linux') {
        const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
        identity.proc_start_ticks = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
      }
      return identity;
    }
    pid = Number(match[1]);
  }
}

const string = (value, limit) => typeof value === 'string' && value.length <= limit && !/\p{Cc}/u.test(value) ? value : undefined;
const thread = (value) => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value) ? value : undefined;

function record(payload) {
  const pane = process.env.TMUX_PANE;
  if (!/^%\d+$/.test(pane || '')) return;
  if (payload?.product !== 'antigravity') return;
  const identity = agentIdentity();
  if (!Number.isSafeInteger(identity?.started_at_ticks)) return;
  const [managed, resume, alias, requiredPermission] = process.argv.slice(3);
  const conversation = thread(payload.conversation_id ?? payload.session_id);
  const model = string(payload.model?.id, 128);
  const mode = string(payload.cycle_mode, 32) || 'default';
  const directory = dirname(fileURLToPath(import.meta.url));
  const target = join(directory, identity.pid + '.json');
  let previous;
  try { previous = readFileSync(target, 'utf8'); } catch {}
  let permissionReady;
  if (thread(resume) && ['auto', 'default', 'accept-edits', 'plan', 'yolo'].includes(requiredPermission)) {
    let prior;
    try { prior = JSON.parse(previous); } catch {}
    const verified = prior?.proc_start_ticks === identity.proc_start_ticks
      && prior.resume_expected === resume && prior.resume_permission_ready === true;
    const current = requiredPermission === 'yolo'
      ? readFileSync('/proc/' + identity.pid + '/cmdline', 'utf8').split('\0').includes('--dangerously-skip-permissions')
      : mode === requiredPermission;
    permissionReady = Boolean(verified || (conversation === resume && model && current));
  }
  const value = JSON.stringify({ ...identity, pane, product: 'antigravity', cwd: string(payload.cwd, 4096),
    ...(managed === 'managed' && { managed: true }),
    ...(thread(resume) && { resume_expected: resume, ...(resume === conversation && { workbench_id: thread(alias) }) }),
    conversation_id: conversation, version: string(payload.version, 32),
    resume_permission_ready: permissionReady,
    transcript_path: string(payload.transcript_path, 4096),
      model: model && { id: model, display_name: string(payload.model.display_name, 128), effort: string(payload.model.effort, 16) },
      cycle_mode: mode,
      agent_state: string(payload.agent_state, 32), tool_confirmation_pending: payload.tool_confirmation_pending === true,
  });
  if (previous === value) return;
  const staging = join(directory, '.' + randomUUID() + '.tmp');
  try {
    writeFileSync(staging, value, { mode: 0o600, flag: 'wx' });
    renameSync(staging, target);
  } finally { rmSync(staging, { force: true }); }
}

function showCustomStatusLine(input) {
  if (process.argv[3] !== 'managed') return;
  const { statusLine } = JSON.parse(readFileSync(join(homedir(), '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
  const command = statusLine?.command;
  if (statusLine?.enabled === false || typeof command !== 'string' || !command.trim()
      || command.includes(fileURLToPath(import.meta.url))) return;
  const result = spawnSync('/bin/sh', ['-c', command.replace(/^~(?=\/)/, '$HOME')], {
    input, timeout: 2500, maxBuffer: 32 * 1024, stdio: ['pipe', 'pipe', 'ignore'],
  });
  if (result.status === 0 && result.stdout?.length) process.stdout.write(result.stdout);
}

try {
  const input = readFileSync(0, 'utf8');
  try { record(JSON.parse(input)); } catch {}
  showCustomStatusLine(input);
} catch {
  // Keep the native CLI usable even when Workbench cannot observe the session.
}
