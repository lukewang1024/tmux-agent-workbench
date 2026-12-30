// Enrich the detector snapshot only from the same live bindings used by Chat.
// A cwd, pane number or stale PID alone must never select a conversation.
import { readFileSync, writeFileSync } from 'node:fs';
import { readlink, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { processEnvironment, sameProcess } from './process-identity.mjs';
import { readAntigravitySidecar } from './antigravity-session.mjs';
import { discoverLocalSession } from './local-agent-session.mjs';

const profiles = new Map([['antigravity', 'agy-acp'], ['dsh', 'dsh-live'], ['pi', 'pi-live'], ['codex', 'codex']]);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// Codex can expose a native thread UUID before its first turn and hook.
// Validate it against the process and DB instead of picking the most recent
// conversation in a shared cwd. Never interpret a human title as a command.
async function freshCodex(agent) {
  const { process: identity, thread_name: id } = agent;
  if (!identity || !uuid.test(id) || !await sameProcess(identity)) return;
  const env = await processEnvironment(identity.pid, {});
  const root = env('CODEX_HOME') || join(env('HOME') || homedir(), '.codex');
  const cwd = await readlink('/proc/' + identity.pid + '/cwd').catch(() => '');
  if (!cwd || !isAbsolute(root)) return;
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const { readdir } = await import('node:fs/promises');
    const files = (await readdir(root)).filter((name) => /^state_\d+\.sqlite$/.test(name));
    const latest = files.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
    if (!latest) return;
    db = new DatabaseSync(join(root, latest), { readOnly: true });
    const row = db.prepare('SELECT cwd FROM threads WHERE id = ? AND archived = 0 AND created_at >= ?')
      .get(id, identity.started_at_ticks - 2);
    if (row && await realpath(row.cwd) === cwd && await sameProcess(identity)) return { tool: 'codex', cwd, id, native: id };
  } catch {
    // Older Node runtimes and unknown DB schemas keep the existing detector.
  } finally { db?.close(); }
}

async function binding(agent) {
  if (agent.kind === 'codex') return freshCodex(agent);
  const profile = profiles.get(agent.kind);
  const live = await discoverLocalSession(agent, profile, { includeNativeId: true });
  if (live) {
    return { tool: agent.kind === 'dsh' ? 'dsh' : profile, cwd: live.cwd,
      id: live.id, native: agent.kind === 'pi' ? live.id : live.nativeId };
  }
  if (agent.kind !== 'antigravity') return;
  const status = await readAntigravitySidecar(agent);
  if (!status || status.resumeMismatch || status.resumePermissionPending || !uuid.test(status.id)) return;
  // AGY keys folder trust by the logical launch path. Only keep PWD when
  // it still resolves to the process's actual working directory.
  const pid = agent.process.pid;
  const physical = await readlink('/proc/' + pid + '/cwd').catch(() => '');
  const logical = (await processEnvironment(pid, {}))('PWD');
  const cwd = physical && logical && isAbsolute(logical) && !/\p{Cc}/u.test(logical)
    && await realpath(logical).catch(() => null) === physical ? logical : physical;
  return { tool: 'antigravity', cwd, id: status.workbenchId || status.id, native: status.id };
}

const overlay = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { agents } = JSON.parse(readFileSync(0, 'utf8'));
for (const agent of agents) {
  if (!profiles.has(agent.kind) || agent.exited || agent.stale || agent.relay_focus) continue;
  if (agent.kind === 'codex' && (agent.hook_session_id || !uuid.test(agent.thread_name))) continue;
  const { session_name, window_index, pane_index, pane_id } = agent.target || {};
  if (!session_name || !/^%\d+$/.test(pane_id) || !Number.isInteger(window_index) || !Number.isInteger(pane_index)) continue;
  const source = await binding(agent);
  if (!source || !uuid.test(source.id) || typeof source.native !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(source.native)) {
    console.error('workbench resurrect: no verified ' + agent.kind + ' binding for ' + pane_id);
    continue;
  }
  overlay.push({ pane: session_name + ':' + window_index + '.' + pane_index, session_name,
    window_index: String(window_index), pane_index: String(pane_index), pid: String(agent.process.pid),
    tool: source.tool, session_id: source.tool === 'codex' ? source.id : source.id + ':' + source.native, cwd: source.cwd });
}
writeFileSync(process.argv[2], JSON.stringify(overlay));
