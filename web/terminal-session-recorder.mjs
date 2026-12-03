import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function agentIdentity(kind) {
  let pid = process.ppid;
  for (let depth = 0; pid > 1 && depth < 6; depth++) {
    const result = execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'ppid=,lstart=,command='], {
      encoding: 'utf8', timeout: 500, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
    const match = /^\s*(\d+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.+?)\s*$/.exec(result);
    if (!match) return;
    const name = basename(match[3].split(/\s+/, 1)[0]);
    const recognized = kind === 'antigravity' ? /^agy(?:-cli)?(?:-[a-z0-9._-]+)?$/i.test(name)
      : name === 'gemini' || name === 'node'
        && /(?:^|\s)\S*\/@google\/gemini-cli\/(?:bundle\/gemini|dist\/index)\.js(?:\s|$)/.test(match[3]);
    if (recognized) return { pid, started_at_ticks: Date.parse(match[2] + ' UTC') / 1000 };
    pid = Number(match[1]);
  }
}

const string = (value, limit) => typeof value === 'string' && value.length <= limit && !/\p{Cc}/u.test(value) ? value : undefined;
const thread = (value) => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value) ? value : undefined;

function record(kind, payload) {
  const pane = process.env.TMUX_PANE;
  if (!/^%\d+$/.test(pane || '')) return;
  if (kind === 'antigravity' && payload?.product !== kind || kind === 'gemini' && !['SessionStart', 'BeforeAgent'].includes(payload?.hook_event_name)) return;
  const identity = agentIdentity(kind);
  if (!Number.isSafeInteger(identity?.started_at_ticks)) return;
  const model = string(payload.model?.id, 128);
  const value = JSON.stringify({ ...identity, pane, product: kind, cwd: string(payload.cwd, 4096),
    conversation_id: thread(payload.conversation_id ?? payload.session_id),
    transcript_path: string(payload.transcript_path, 4096),
    ...(kind === 'antigravity' && {
      model: model && { id: model, display_name: string(payload.model.display_name, 128), effort: string(payload.model.effort, 16) },
      cycle_mode: string(payload.cycle_mode, 32) || 'default',
      agent_state: string(payload.agent_state, 32), tool_confirmation_pending: payload.tool_confirmation_pending === true,
    }) });
  const directory = dirname(fileURLToPath(import.meta.url));
  const target = join(directory, identity.pid + '.json');
  let previous;
  try { previous = readFileSync(target, 'utf8'); } catch {}
  if (previous === value) return;
  const staging = join(directory, '.' + randomUUID() + '.tmp');
  try {
    writeFileSync(staging, value, { mode: 0o600, flag: 'wx' });
    renameSync(staging, target);
  } finally { rmSync(staging, { force: true }); }
}

const kind = process.argv[2];
try {
  if (['gemini', 'antigravity'].includes(kind)) record(kind, JSON.parse(readFileSync(0, 'utf8')));
} catch {
  // Keep the native CLI usable even when Workbench cannot observe the session.
}
if (kind === 'gemini') process.stdout.write('{}\n');
