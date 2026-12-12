import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { hasThread, processEnvironment, sameProcess } from './history.mjs';
import { Failure, workbenchState } from './state.mjs';

const maxTranscript = 32 * 1024 * 1024;
const maxMetadata = 64 * 1024;
const separator = /^\s*─{8,}\s*$/u;
const stripStyle = (line) => line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
const reasoning = /^(?:none|low|medium|high|xhigh|max)$/;
const footerHint = /^(\? for shortcuts|[Ee]sc to (?:cancel|interrupt))(?=[ \t]|$)/u;
const permissionHints = new Set([
  'Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
  'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
  'Plan mode: research & plan only (shift+tab to cycle)',
]);
const json = (text) => { try { return JSON.parse(text); } catch { return null; } };

function composerFrame({ text, cursor, x }, prefix) {
  if (!Number.isInteger(cursor) || !Number.isInteger(x)) return null;
  const rows = text.split('\n').map(stripStyle);
  const top = rows.findLastIndex((row, index) => index < cursor && separator.test(row));
  const bottom = rows.findIndex((row, index) => index > cursor && separator.test(row));
  if (top < 0 || bottom < 0 || bottom - top > 10 || !prefix.test(rows[top + 1])) return null;
  return { rows, top, bottom, first: rows[top + 1], input: rows.slice(top + 1, bottom), cursor, x };
}

function antigravityFrame(screen) {
  const view = composerFrame(screen, /^>(?: |$)/);
  if (!view) return null;
  const footer = view.rows[view.bottom + 1];
  const hint = footerHint.exec(footer || '')?.[0];
  if (!hint) return null;
  return { ...view, working: hint !== '? for shortcuts', status: footer.slice(hint.length) };
}

function antigravityComposer(screen) {
  const view = antigravityFrame(screen);
  if (!view || view.working || view.rows.some((row) => /Eligibility check failed:|Account ineligible:|Do you trust the contents of this project\?|You are currently not signed in\./i.test(row))) return null;
  if (view.cursor !== view.top + 1 || view.x !== 2 || view.input.length !== 1) return 'draft';
  const input = view.first.slice(1).trim();
  if (!input) return 'empty';
  return permissionHints.has(input) ? 'placeholder' : 'draft';
}

export async function readAntigravityTurn(source, screen) {
  const view = screen?.bracketed && screen.cursorVisible !== false && antigravityFrame(screen);
  if (!view || source?.format !== 'antigravity') return null;
  // Escape can edit the terminal prompt or dismiss an overlay. Require the
  // regular AGY composer with its running or idle footer and no terminal draft.
  if (view.cursor !== view.top + 1 || view.x !== 2 || view.input.length !== 1
      || view.first.slice(1).trim() && !permissionHints.has(view.first.slice(1).trim())) return null;
  const scrollback = screen.scrollback?.map(stripStyle) || [];
  const rows = [...scrollback, ...view.rows.slice(0, view.top)];
  const echo = rows.findLastIndex((row) => /^> \S/u.test(row));
  if (echo < 0) return null;
  const interrupted = rows.slice(echo + 1)
    .some((row) => /^\s*⎿\s+Interrupted · What should Antigravity CLI do instead\?\s*$/u.test(row));
  if (!view.working && !interrupted) return null;
  const { messages } = await readHistory(source);
  const latest = messages.findLast(({ role }) => role === 'user');
  if (!latest) return null;
  const normalize = (text) => text.trim().replace(/\s+/gu, ' ');
  const prompt = normalize(latest.text);
  let shown = normalize(rows[echo].slice(2));
  for (let i = echo + 1; i < rows.length && shown.length < prompt.length; i++) {
    if (!/^ {2}\S/u.test(rows[i])) break;
    shown += ' ' + normalize(rows[i]);
  }
  if (shown !== prompt) return null;
  const id = createHash('sha256').update(JSON.stringify([source.id, latest.id, latest.time, latest.text])).digest('hex');
  return { id, state: view.working ? 'running' : 'cancelled' };
}

function antigravityScreenStatus(screen) {
  const value = /^[ \t]{2,}(\S.*?)[ \t]*$/u.exec(antigravityFrame(screen)?.status || '')?.[1];
  if (!value) return {};
  const parts = value.split(/\s+·\s+/u);
  const effort = parts.length > 1 && reasoning.test(parts.at(-1)) ? parts.pop() : undefined;
  const explicit = Object.hasOwn(antigravityApprovalModes, parts[0])
    ? antigravityApprovalModes[parts.shift()] : undefined;
  const model = parts.join(' · ');
  // An initialized default-mode footer omits the mode label.
  const permission = explicit || (parts.length === 1 && model ? antigravityApprovalModes.default : undefined);
  return { ...(model && { model }), ...(effort && { effort }), ...(permission && { permission }) };
}

function antigravityCommandDraft(screen, command) {
  const view = composerFrame(screen, /^>(?: |$)/);
  return Boolean(view && view.cursor === view.top + 1 && view.x === command.length + 2
    && view.first.trimEnd() === '> ' + command);
}

function antigravitySlash(screen, command) {
  return command === '/model' && antigravityCommandDraft(screen, command)
    && screen.text.split('\n').slice(screen.cursor + 1, screen.cursor + 15).map(stripStyle)
      .some((row) => /^>\s*\/model\s{2,}Set a model\b/u.test(row));
}

function matchesModel(option, value) {
  const active = value.toLowerCase();
  return option.label.toLowerCase() === active || option.id.toLowerCase() === active;
}

// The optional Antigravity statusline payload carries the exact live model and
// cycle mode. A statusline consumer must obtain it from the active process.
export function readAntigravityStatus(payload) {
  const id = payload?.conversation_id;
  const model = payload?.model?.id;
  const label = payload?.model?.display_name;
  const effort = payload?.model?.effort;
  const mode = payload?.cycle_mode;
  return {
    ...(hasThread(id) && { id }),
    ...(typeof model === 'string' && model.length && model.length <= 128 && !/\p{Cc}/u.test(model) && { model }),
    ...(typeof label === 'string' && label.length && label.length <= 128 && !/\p{Cc}/u.test(label) && { label }),
    ...(typeof effort === 'string' && reasoning.test(effort) && { effort }),
    ...(['default', 'accept-edits', 'auto', 'plan'].includes(mode) && { permission: mode }),
  };
}

const terminal = {
  mode: 'terminal', cursorProbe: 'End',
  session: Object.freeze({ discover: discoverAntigravitySession,
    page: (source, before) => readAntigravityHistory(source, { before }) }),
  send: (node, entry, prompt) => node.deliverTerminalPrompt(entry, prompt),
  settings: (node, entry, args) => node.readTerminalSettings(entry, args),
};

export const antigravitySession = Object.freeze({
  ...terminal, history: 'antigravity', read: antigravityComposer, readStatus: antigravityScreenStatus,
  slash: antigravitySlash, commandDraft: antigravityCommandDraft,
  permissions: Object.freeze({
    read: (screen) => antigravityScreenStatus(screen).permission,
    options: () => Object.values(antigravityApprovalModes),
    async change(menu, option) {
      const read = (screen) => {
        const { model, permission } = antigravityScreenStatus(screen);
        return model && permission;
      };
      const seen = new Set();
      let current = await menu.wait(read);
      while (current.id !== option.id) {
        const previous = current.id;
        if (seen.has(previous)) throw new Failure(409, 'The Agent did not offer the selected permission mode.');
        seen.add(previous);
        await menu.pressInComposer('BTab', (screen) => read(screen)?.id === previous);
        current = await menu.wait((screen) => {
          const permission = read(screen);
          return permission?.id !== previous && permission;
        });
      }
    },
  }),
  controls: Object.freeze({
    read: antigravityScreenStatus,
    models: (node, entry) => node.antigravityConversationModels(entry),
    matchesModel,
    async changeModel(menu, option, effort) {
      await menu.command('/model', effort ? option.presets[effort] : option.id);
      return menu.wait((screen) => {
        const current = antigravityScreenStatus(screen);
        return current.model && matchesModel(option, current.model) && (!effort || current.effort === effort);
      });
    },
    async observe(node, entry, _summary, screen) {
      const live = await readAntigravitySidecar({
        kind: entry.kind, process: node.agentProcesses.get(entry), target: { pane_id: entry.pane?.pane },
      }, node.env);
      const visible = screen && antigravityScreenStatus(screen);
      const working = entry.state === 'working' || Boolean(screen && antigravityFrame(screen)?.working);
      const ready = screen && ['empty', 'placeholder'].includes(antigravityComposer(screen))
        && live?.status.inputReady !== false;
      return { ...live?.status, ...visible, settingsReady: Boolean(ready && !working),
        modelWritable: working || Boolean(ready && visible.model),
        permissionWritable: working || Boolean(ready && visible.model && visible.permission),
        ...((working || visible?.model) && { modelScope: 'native-default' }) };
    },
  }),
  features: Object.freeze({ model: true, permission: true, interrupt: true, interruptRequiresTurn: true }),
  operations: Object.freeze({ capabilities: 'terminalCapabilities', changeSettings: 'changeTerminalSettings',
    changePermission: 'changeTerminalPermission', interrupt: 'interruptAntigravityTurn' }),
});

function within(root, filename) {
  const path = relative(root, filename);
  return Boolean(path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path));
}

async function canonicalFile(root, filename) {
  const actual = await realpath(filename).catch(() => null);
  return actual === filename && within(root, filename) ? actual : null;
}

async function readBounded(filename, limit = maxTranscript, prefix = false) {
  // Canonical paths are checked during discovery. Refuse a replaced final symlink.
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Failure(404, 'Agent history is unavailable.');
    const { size } = info;
    if (!prefix && size > limit) throw new Failure(413, 'Agent history exceeds the supported size.');
    const buffer = Buffer.alloc(Math.min(size, limit));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await file.close();
  }
}

function completeLines(text) {
  return text.slice(0, Math.max(0, text.lastIndexOf('\n'))).split('\n');
}

function validProcess(identity) {
  return Number.isSafeInteger(identity?.pid) && identity.pid > 0
    && Number.isSafeInteger(identity.started_at_ticks) && identity.started_at_ticks > 0;
}

function activeAgent(agent) {
  return !agent.exited && !agent.stale && !agent.relay_focus && validProcess(agent.process);
}

const antigravityApprovalModes = Object.freeze({
  default: { id: 'default', mode: 'default', labelKey: 'permission_manual' },
  'accept-edits': { id: 'accept-edits', mode: 'acceptEdits', labelKey: 'permission_acceptEdits' },
  auto: { id: 'auto', mode: 'auto', labelKey: 'permission_autoShort' },
  plan: { id: 'plan', mode: 'plan', labelKey: 'permission_plan' },
});

async function readSidecar(agent, env) {
  const { process: identity, target } = agent;
  const pane = target?.pane_id;
  if (agent.kind !== 'antigravity' || !activeAgent(agent) || !/^%\d+$/.test(pane || '')) return null;
  try {
    const state = validHome(env.XDG_STATE_HOME) ? join(env.XDG_STATE_HOME, 'tmux-agent-workbench') : workbenchState;
    const root = await realpath(state);
    const directory = join(root, 'agy-live');
    const filename = await canonicalFile(root, join(directory, identity.pid + '.json'));
    if (!filename) return null;
    const payload = json(await readBounded(filename, maxMetadata));
    if (payload?.product !== 'antigravity' || payload.pid !== identity.pid || payload.pane !== pane
        || payload.started_at_ticks !== identity.started_at_ticks || !await sameProcess(identity)) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function readAntigravitySidecar(agent, env = process.env) {
  const payload = await readSidecar(agent, env);
  if (!payload) return null;
  const { id, permission: mode, ...model } = readAntigravityStatus(payload);
  const permission = antigravityApprovalModes[mode ?? (payload.cycle_mode == null ? 'default' : '')];
  const transcriptPath = validHome(payload.transcript_path);
  const busy = payload.tool_confirmation_pending === true
    || ['working', 'tool_use', 'reviewing', 'authenticating', 'initializing'].includes(payload.agent_state);
  return { id, transcriptPath, status: {
    ...model, ...(permission && { permission }), ...(busy && { inputReady: false }),
    modelWritable: false, permissionWritable: false,
  } };
}

async function presenceConversation(identity, home) {
  if (process.platform !== 'linux') return null;
  const root = await realpath(join(home, '.gemini', 'antigravity-cli')).catch(() => null);
  if (!root) return null;
  const presence = join(root, 'presence');
  const proc = join('/proc', String(identity.pid));
  const directory = join(proc, 'fd');
  const descriptors = await readdir(directory).catch(() => []);
  const candidates = await Promise.all(descriptors.map(async (fd) => {
    const descriptor = join(directory, fd);
    const path = await readlink(descriptor).catch(() => '');
    if (dirname(path) !== presence || !path.endsWith('.lock')) return null;
    const id = basename(path, '.lock');
    if (!hasThread(id)) return null;
    const info = await readFile(join(proc, 'fdinfo', fd), 'utf8').catch(() => '');
    const owner = /^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\b/m.exec(info)?.[1];
    if (Number(owner) !== identity.pid || await readlink(descriptor).catch(() => '') !== path) return null;
    return id;
  }));
  const ids = new Set(candidates.filter(Boolean));
  return ids.size === 1 ? ids.values().next().value : null;
}

// Prefer the statusline ID. A terminal started directly can instead hold the
// CLI's per-conversation presence lock, including after a native resume.
async function discoverAntigravitySession(agent, env = process.env) {
  const identity = agent.process;
  if (agent.kind !== 'antigravity' || !activeAgent(agent)) return null;
  const payload = await readSidecar(agent, env);
  const recorded = payload ? payload.conversation_id : agent.hook_session_id;
  if ((payload || recorded != null) && !hasThread(recorded)) return null;
  const path = payload ? validHome(payload.transcript_path) : agent.hook_transcript_path;
  try {
    if (!payload && !await sameProcess(identity)) return null;
    const get = await processEnvironment(identity.pid, env);
    const home = validHome(get('HOME')) || homedir();
    const id = recorded ?? await presenceConversation(identity, home);
    if (!hasThread(id)) return null;
    const filename = await antigravityTranscript(home, id, path, Boolean(payload));
    if (!filename || (!recorded && await presenceConversation(identity, home) !== id)
        || !await sameProcess(identity)) return null;
    return { id, filename, format: 'antigravity' };
  } catch {
    // The native process or its transcript can disappear during observation.
    return null;
  }
}

function validHome(value) {
  return typeof value === 'string' && isAbsolute(value) ? value : null;
}

async function antigravityTranscript(home, id, path, live) {
  const reported = path && await realpath(path).catch(() => null);
  if (path && !reported) return null;
  const locations = reported && live ? ['antigravity-cli', 'antigravity'] : ['antigravity-cli'];
  for (const location of locations) {
    const root = await realpath(join(home, '.gemini', location)).catch(() => null);
    if (!root) continue;
    const filename = join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    if (reported && reported !== filename) continue;
    const match = await canonicalFile(root, filename);
    if (match) return match;
  }
  return null;
}

function decodeAntigravity(text) {
  const byStep = new Map();
  for (const line of completeLines(text)) {
    const record = json(line);
    if (!Number.isSafeInteger(record?.step_index) || record.step_index < 0 || record.step_index >= Number.MAX_SAFE_INTEGER) continue;
    byStep.set(record.step_index, record);
  }
  return [...byStep.entries()].sort(([left], [right]) => left - right).flatMap(([step, record]) => {
    if (record.status !== 'DONE' || typeof record.content !== 'string') return [];
    if (record.type === 'USER_INPUT' && record.source === 'USER_EXPLICIT') {
      const request = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u.exec(record.content)?.[1];
      return visible(step + 1, 'user', request ?? record.content, record.created_at) || [];
    }
    if (record.type === 'PLANNER_RESPONSE' && record.source === 'MODEL') {
      return visible(step + 1, 'assistant', record.content, record.created_at) || [];
    }
    return [];
  });
}

function visible(id, role, value, time) {
  const text = value.trim().slice(0, 32_000);
  if (!text) return null;
  return { id, role, text, time };
}

async function readHistory({ id, filename, format }) {
  if (!hasThread(id) || typeof filename !== 'string' || !isAbsolute(filename)
      || await realpath(filename).catch(() => null) !== filename) {
    throw new Failure(404, 'Agent history is unavailable.');
  }
  if (format === 'antigravity') {
    const suffix = sep + join('brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    if (!filename.endsWith(suffix)) throw new Failure(409, 'Agent history does not match the running thread.');
    return { messages: decodeAntigravity(await readBounded(filename)) };
  }
  throw new Failure(409, 'Agent history does not match the running thread.');
}

export async function readAntigravityHistory(source, { before, limit = 35 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || before != null && (!Number.isSafeInteger(before) || before < 1)) {
    throw new Failure(400, 'Invalid Agent history page.');
  }
  const { messages: all } = await readHistory(source);
  const eligible = before == null ? all : all.filter(({ id }) => id < before);
  const messages = eligible.slice(-limit);
  return { messages, before: eligible.length > limit ? messages[0].id : null };
}
