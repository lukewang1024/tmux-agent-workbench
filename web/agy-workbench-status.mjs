import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function agentPid() {
  let pid = process.ppid;
  for (let depth = 0; pid > 1 && depth < 6; depth++) {
    const result = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'ppid=,comm='], { encoding: 'utf8', timeout: 500 });
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(result);
    if (!match) return;
    if (/^agy(?:-cli)?(?:-[a-z0-9._-]+)?$/i.test(basename(match[2]))) return pid;
    pid = Number(match[1]);
  }
}

const string = (value, limit) => typeof value === 'string' && value.length <= limit && !/\p{Cc}/u.test(value) ? value : undefined;
const thread = (value) => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value) ? value : undefined;

try {
  const payload = JSON.parse(readFileSync(0, 'utf8'));
  const pane = process.env.TMUX_PANE;
  if (!/^%\d+$/.test(pane || '') || payload?.product !== 'antigravity') process.exit(0);
  const pid = agentPid();
  if (!pid) process.exit(0);
  const model = string(payload.model?.id, 128);
  const value = JSON.stringify({ pid, pane, product: 'antigravity', cwd: string(payload.cwd, 4096),
    conversation_id: thread(payload.conversation_id), transcript_path: string(payload.transcript_path, 4096),
    model: model && { id: model, effort: string(payload.model.effort, 16) },
    cycle_mode: string(payload.cycle_mode, 32) || 'default',
    agent_state: string(payload.agent_state, 32), tool_confirmation_pending: payload.tool_confirmation_pending === true });
  const directory = dirname(fileURLToPath(import.meta.url));
  const target = join(directory, pid + '.json');
  let previous;
  try { previous = readFileSync(target, 'utf8'); } catch {}
  if (previous !== value) {
    const staging = join(directory, '.' + randomUUID() + '.tmp');
    try {
      writeFileSync(staging, value, { mode: 0o600, flag: 'wx' });
      renameSync(staging, target);
    } finally { rmSync(staging, { force: true }); }
  }
} catch {
  // The normal CLI status line is still available if Workbench is detached.
}
