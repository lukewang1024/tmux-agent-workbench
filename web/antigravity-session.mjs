import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { hasThread, processEnvironment, sameProcess } from './process-identity.mjs';
import { imageType } from './file-preview.mjs';
import { Failure, workbenchState } from './state.mjs';
import { antigravityQuestionCall, antigravityQuestionReceipt } from './antigravity-question.mjs';

const maxTranscript = 32 * 1024 * 1024;
const maxMetadata = 64 * 1024;
const maxCallsPerStep = 32;
const maxCallsPerGroup = 128;
const thoughtPageBytes = 512 * 1024;
const separator = /^\s*─{8,}\s*$/u;
const stripStyle = (line) => line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
const reasoning = /^(?:none|low|medium|high|xhigh|max)$/;
const footerHint = /^(\? for shortcuts|[Ee]sc to (?:cancel|interrupt))(?=[ \t]|$)/u;
const backgroundTask = /^ {2}● \[\d{2}:\d{2}:\d{2}\] \S.* running[ \t]*$/u;
const backgroundFooter = /^(\? for shortcuts[ \t]{2,}\S.*) · (\d+) task\(s\) · \/tasks[ \t]*$/u;
const permissionHints = new Set([
  'Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
  'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
  'Plan mode: research & plan only (shift+tab to cycle)',
]);
const json = (text) => { try { return JSON.parse(text); } catch { return null; } };

export function isAntigravityExecutable(path) {
  return typeof path === 'string' && isAbsolute(path)
    && /^(?:agy(?:\.real|-cli)?(?:-[a-z0-9._-]+)?|agy(?:\.real)?\.\d+\.old)$/i.test(basename(path.replace(/ \(deleted\)$/, '')));
}

export function matchesAntigravityInvocation(path, argv0) {
  if (!isAntigravityExecutable(path) || typeof argv0 !== 'string' || !argv0) return false;
  const executable = basename(path.replace(/ \(deleted\)$/, ''));
  const original = basename(argv0);
  const backup = /^(agy(?:\.real)?)\.\d+\.old$/i.exec(executable);
  return backup ? backup[1] === original : executable === original;
}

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
  const taskStart = view.bottom + 1;
  let footerIndex = taskStart;
  while (backgroundTask.test(view.rows[footerIndex] || '')) footerIndex++;
  let footer = view.rows[footerIndex] || '';
  if (footerIndex !== taskStart) {
    const summary = backgroundFooter.exec(view.rows[footerIndex + 1] || '');
    if (footer !== view.rows[view.bottom] || !summary || Number(summary[2]) < footerIndex - taskStart) return null;
    footer = summary[1];
    footerIndex++;
  }
  const hint = footerHint.exec(footer)?.[0];
  if (!hint) return null;
  return { ...view, footerIndex, working: hint !== '? for shortcuts', status: footer.slice(hint.length) };
}

function clippedPermissionHint(view, input) {
  // AGY 1.5.29 clips its placeholder to the rule width minus the prompt
  // prefix and one trailing cell. Treat the result as a placeholder so
  // callers still probe the cursor before writing to the composer.
  const width = view.rows[view.top].trim().length;
  if (!input.endsWith('...') || input.length !== width - 3
      || view.rows[view.bottom].trim().length !== width) return false;
  const prefix = input.slice(0, -3);
  for (const hint of permissionHints) {
    if (hint.length > input.length && hint.startsWith(prefix)) return true;
  }
  return false;
}

// AGY renders native media above the input rule. Never count a transcript
// mention as a receipt or include someone's existing terminal draft.
function mediaCount(view) {
  const row = view.rows[view.top - 1]?.trim() || '';
  if (/^\(ctrl\+o to collapse/i.test(row)) return -1;
  if (!/^[▸▾]\s*📎/u.test(row)) return 0;
  const match = /^▸\s*📎\s*(\d+) media attached\b/u.exec(row);
  return match ? Number(match[1]) : -1;
}

function antigravityImageCount(screen) {
  const view = antigravityFrame(screen);
  if (!view || screen.cursorVisible === false || antigravityInputBlock(screen)) return -1;
  const composer = readComposer(view);
  return composer === 'empty' || composer === 'placeholder' ? mediaCount(view) : -1;
}

function antigravityComposer(screen) {
  const view = antigravityFrame(screen);
  if (view && mediaCount(view) !== 0) return 'draft';
  return readComposer(view);
}

function readComposer(view, running = false) {
  if (!view || view.working !== running || view.rows.some((row) => /Eligibility check failed:|Account ineligible:|Do you trust the contents of this project\?|You are currently not signed in\./i.test(row))) return null;
  if (view.cursor !== view.top + 1 || view.x !== 2 || view.input.length !== 1) return 'draft';
  const input = view.first.slice(1).trim();
  if (!input) return 'empty';
  return permissionHints.has(input) || clippedPermissionHint(view, input) ? 'placeholder' : 'draft';
}

export function antigravityRunningComposer(screen) {
  const view = antigravityFrame(screen);
  if (!view?.working || !screen.bracketed || screen.cursorVisible !== true || mediaCount(view) !== 0) return null;
  return readComposer(view, true);
}

export function antigravityIdleLines(screen, attached = 0, running = false) {
  if (attached && antigravityImageCount(screen) !== attached) return null;
  const composer = running ? !attached && antigravityRunningComposer(screen)
    : attached ? readComposer(antigravityFrame(screen)) : antigravityComposer(screen);
  if (composer !== 'empty' && composer !== 'placeholder') return null;
  const frame = antigravityFrame(screen);
  return { input: frame.cursor + 1, footer: frame.footerIndex + 1, attached, ...(running && { running }), hint: frame.first.slice(1).trim() };
}

export function antigravitySelectionStyle(screen) {
  const row = screen.text.split('\n')[screen.cursor] || '';
  for (const match of row.matchAll(/\x1b\[([\d;:]*)m/gu)) {
    const codes = match[1].split(';');
    for (let index = 0; index < codes.length; index++) {
      const code = Number(codes[index].split(':')[0]);
      if (code === 7 || code === 48 || (code >= 40 && code <= 47) || (code >= 100 && code <= 107)) return true;
      if (code === 38 && codes[index] === '38') index += codes[index + 1] === '2' ? 4 : 2;
    }
  }
  return false;
}

export function antigravityReviewEnded(live, screen) {
  return live?.managed === true && live.reviewObservedAt <= Date.now() - 10_000
    && !live.status.approvalPending && !live.resumeMismatch && !live.resumePermissionPending
    && screen?.bracketed === true && screen.cursorVisible === true
    && ['empty', 'placeholder'].includes(antigravityComposer(screen)) && !antigravityInputBlock(screen);
}

function antigravityInputBlock(screen) {
  if (antigravityFrame(screen)) return;
  const tail = screen.text.split('\n').map(stripStyle).map((row) => row.trim()).filter(Boolean).slice(-15);
  if (tail.at(-1)?.startsWith('esc to cancel') && tail.at(-2)?.startsWith('↑/↓ Navigate · tab Amend')
      && tail.includes('Requesting permission for:') && tail.includes('Run this command?')) return 'agy_terminal_approval';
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
  return antigravityFooterSettings(value);
}

function antigravityFooterSettings(value) {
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

export function normalizeAntigravityModel(value) {
  return value?.trim().toLowerCase().replace(/\s*\((?:none|low|medium|high|xhigh|max)\)$/u, '');
}

export function antigravityIdleDraft(screen, status) {
  if (antigravityComposer(screen) === 'draft') return true;
  // AGY 1.5.29 hides the shortcuts hint while text is in the composer.
  // Check the remaining footer against the model and effort of this process.
  const view = composerFrame(screen, /^>(?: |$)/);
  if (!view || !view.input.some((row, index) => (index ? row : row.slice(1)).trim())
      || antigravityInputBlock(screen)) return false;
  const { model, effort } = antigravityFooterSettings(view.rows[view.bottom + 1]?.trim());
  return Boolean(model && effort === status.effort && [status.model, status.label].some(
    (value) => normalizeAntigravityModel(value) === normalizeAntigravityModel(model)));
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
  ...terminal, history: 'antigravity', imageCount: antigravityImageCount, read: antigravityComposer, readStatus: antigravityScreenStatus,
  inputBlock: antigravityInputBlock,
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
      const reviewEnded = ['idle', 'done'].includes(entry.state) && (live?.workbenchId ?? live?.id) === entry.thread
        && antigravityReviewEnded(live, screen);
      const ready = screen && ['empty', 'placeholder'].includes(antigravityComposer(screen))
        && live?.status.inputReady !== false;
      const inputBlock = live?.resumeMismatch ? 'agy_resume_mismatch'
        : live?.resumePermissionPending ? 'agy_resume_permission'
        : live?.status.approvalPending ? 'agy_terminal_approval' : undefined;
      return { ...live?.status, ...visible, settingsReady: Boolean(ready && !working),
        inputReady: Boolean((ready || reviewEnded) && !working), ...(inputBlock && { inputBlock }),
        ...(live?.status.permission?.id === 'yolo' && { permission: live.status.permission }),
        modelWritable: working || Boolean(ready && visible.model),
        permissionWritable: live?.status.permission?.id !== 'yolo' && (working || Boolean(ready && visible.model && visible.permission)),
        ...((working || visible?.model) && { modelScope: 'native-default' }) };
    },
  }),
  features: Object.freeze({ images: true, model: true, permission: true, interrupt: true, interruptRequiresTurn: true }),
  operations: Object.freeze({ capabilities: 'terminalCapabilities', changeSettings: 'changeTerminalSettings',
    changePermission: 'changeTerminalPermission', interrupt: 'interruptAntigravityTurn', chatQueue: 'readAntigravityChatQueue' }),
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

async function readSidecar(agent, env, stateDirectory, observeReview = false) {
  const { process: identity, target } = agent;
  const pane = target?.pane_id;
  if (agent.kind !== 'antigravity' || !activeAgent(agent) || !/^%\d+$/.test(pane || '')) return null;
  try {
    const state = stateDirectory || (validHome(env.XDG_STATE_HOME) ? join(env.XDG_STATE_HOME, 'tmux-agent-workbench') : workbenchState);
    const root = await realpath(state);
    const directory = join(root, 'agy-live');
    const filename = await canonicalFile(root, join(directory, identity.pid + '.json'));
    if (!filename) return null;
    const before = observeReview ? await stat(filename) : null;
    const payload = json(await readBounded(filename, maxMetadata));
    if (payload?.product !== 'antigravity' || payload.pid !== identity.pid || payload.pane !== pane
        || payload.started_at_ticks !== identity.started_at_ticks
        || (payload.proc_start_ticks && identity.proc_start_ticks && payload.proc_start_ticks !== identity.proc_start_ticks)
        || !await sameProcess(identity)) return null;
    if (payload.managed === true && (!Number.isSafeInteger(payload.proc_start_ticks)
        || !await sameProcess({ ...identity, proc_start_ticks: payload.proc_start_ticks }))) return null;
    let reviewObservedAt;
    if (before && payload.managed && payload.agent_state === 'reviewing') {
      const after = await stat(filename);
      if (before.dev === after.dev && before.ino === after.ino && before.mtimeMs === after.mtimeMs) reviewObservedAt = after.mtimeMs;
    }
    return { payload, reviewObservedAt };
  } catch {
    return null;
  }
}

export async function readAntigravitySidecar(agent, env = process.env, stateDirectory) {
  const { payload, reviewObservedAt } = await readSidecar(agent, env, stateDirectory, true) ?? {};
  if (!payload) return null;
  const { id, permission: mode, ...model } = readAntigravityStatus(payload);
  const yolo = payload.managed === true && process.platform === 'linux'
    && (await readFile('/proc/' + agent.process.pid + '/cmdline', 'utf8').catch(() => '')).split('\0').includes('--dangerously-skip-permissions');
  const permission = yolo ? { id: 'yolo', mode: 'yolo', labelKey: 'permission_yolo' }
    : antigravityApprovalModes[mode ?? (payload.cycle_mode == null ? 'default' : '')];
  const transcriptPath = validHome(payload.transcript_path);
  const busy = payload.tool_confirmation_pending === true
    || ['working', 'tool_use', 'reviewing', 'authenticating', 'initializing'].includes(payload.agent_state);
  const resumeMismatch = hasThread(payload.resume_expected) && id !== payload.resume_expected;
  const resumePermissionPending = payload.resume_permission_ready === false;
  return { id, transcriptPath, managed: payload.managed === true, resumeMismatch,
    ...(resumePermissionPending && { resumePermissionPending }),
    ...(reviewObservedAt !== undefined && { reviewObservedAt }),
    ...(payload.managed === true && { procStart: payload.proc_start_ticks, working: ['working', 'tool_use'].includes(payload.agent_state), idle: payload.agent_state === 'idle' }),
    ...(hasThread(payload.workbench_id) && id === payload.resume_expected && { workbenchId: payload.workbench_id }),
    status: { ...model, ...(permission && { permission }), ...(busy || resumeMismatch || resumePermissionPending ? { inputReady: false } : {}),
    ...(payload.tool_confirmation_pending === true && { approvalPending: true }),
    modelWritable: false, permissionWritable: false,
  } };
}

export async function managedAntigravityAgent(state, pid, pane) {
  if (process.platform !== 'linux' || !validHome(state) || !Number.isSafeInteger(pid) || pid < 1 || !/^%\d+$/.test(pane || '')) return null;
  try {
    const root = await realpath(state);
    const marker = await canonicalFile(root, join(root, 'agy-live', pid + '.json'));
    if (!marker) return null;
    const report = json(await readBounded(marker, maxMetadata));
    const executable = await readlink('/proc/' + pid + '/exe');
    const argv = await readFile('/proc/' + pid + '/cmdline', 'utf8');
    const binary = await stat('/proc/' + pid + '/exe');
    if (report?.managed !== true || !Number.isSafeInteger(report.proc_start_ticks) || report.proc_start_ticks < 1
        || !matchesAntigravityInvocation(executable, argv.split('\0')[0])) return null;
    const agent = { kind: 'antigravity', target: { pane_id: pane }, process: {
      pid, started_at_ticks: report.started_at_ticks, proc_start_ticks: report.proc_start_ticks, executable,
    } };
    const live = await readAntigravitySidecar(agent, process.env, state);
    const current = await stat('/proc/' + pid + '/exe');
    if (binary.dev !== current.dev || binary.ino !== current.ino || !await sameProcess(agent.process)) return null;
    return live?.managed ? { agent, live } : null;
  } catch { return null; }
}

export async function antigravityManagedLaunch(identity) {
  if (process.platform !== 'linux') return false;
  if (!Number.isSafeInteger(identity?.pid)) return null;
  const command = await readFile('/proc/' + identity.pid + '/cmdline', 'utf8').catch(() => null);
  if (!command || !await sameProcess(identity)) return null;
  const argv = command.split('\0');
  return argv.some((argument, index) => {
    if (argument !== '--settings') return false;
    const recorder = json(argv[index + 1])?.statusLine?.command;
    return typeof recorder === 'string' && /\/agy-live\/status\.mjs' antigravity managed(?: |$)/u.test(recorder);
  });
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
export async function discoverAntigravitySession(agent, env = process.env, stateDirectory) {
  const identity = agent.process;
  if (agent.kind !== 'antigravity' || !activeAgent(agent)) return null;
  const { payload } = await readSidecar(agent, env, stateDirectory) ?? {};
  const recorded = payload ? payload.conversation_id : agent.hook_session_id;
  if ((payload || recorded != null) && !hasThread(recorded)) return null;
  if (hasThread(payload?.resume_expected) && payload.resume_expected !== recorded) return null;
  const path = payload ? validHome(payload.transcript_path) : agent.hook_transcript_path;
  try {
    if (!payload && !await sameProcess(identity)) return null;
    const get = await processEnvironment(identity.pid, env);
    const home = validHome(get('HOME')) || homedir();
    const id = recorded ?? await presenceConversation(identity, home);
    if (!hasThread(id)) return null;
    const filename = await antigravityTranscript(home, id, path, payload);
    if (!filename || (!recorded && await presenceConversation(identity, home) !== id)
        || !await sameProcess(identity)) return null;
    const alias = payload?.resume_expected === id && hasThread(payload.workbench_id) ? payload.workbench_id : id;
    return { id: alias, filename, format: 'antigravity', ...(alias !== id && { providerId: id }),
      ...(payload?.managed === true && { nativeManaged: true }) };
  } catch {
    // The native process or its transcript can disappear during observation.
    return null;
  }
}

function validHome(value) {
  return typeof value === 'string' && isAbsolute(value) ? value : null;
}

async function antigravityTranscript(home, id, path, live) {
  const suffix = join('brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  const reported = path && await realpath(path).catch(() => null);
  // 1.5.29's status line names the App root while the native CLI writes to its own root.
  if (path && !reported && !(live?.version === '1.5.29' && path === join(home, '.gemini', 'antigravity', suffix))) return null;
  const locations = reported && live ? ['antigravity-cli', 'antigravity'] : ['antigravity-cli'];
  for (const location of locations) {
    const root = await realpath(join(home, '.gemini', location)).catch(() => null);
    if (!root) continue;
    const filename = join(root, suffix);
    if (reported && reported !== filename) continue;
    const match = await canonicalFile(root, filename);
    if (match) return match;
  }
  return null;
}

function trajectory(text) {
  const byStep = new Map();
  for (const line of completeLines(text)) {
    const record = json(line);
    if (!Number.isSafeInteger(record?.step_index) || record.step_index < 0 || record.step_index >= Number.MAX_SAFE_INTEGER) continue;
    byStep.set(record.step_index, record);
  }
  return [...byStep].sort(([left], [right]) => left - right);
}

function userInput(record) {
  if (record.type !== 'USER_INPUT' || record.status !== 'DONE' || record.source !== 'USER_EXPLICIT'
      || typeof record.content !== 'string') return null;
  // The native CLI wraps the input, which may itself contain either marker.
  const open = '<USER_REQUEST>';
  const start = record.content.indexOf(open);
  const end = record.content.lastIndexOf('</USER_REQUEST>');
  return start >= 0 && end >= start + open.length ? record.content.slice(start + open.length, end) : record.content;
}

// Read only AGY-generated metadata outside the user request. The transcript
// cannot select another thread or supply an arbitrary file to the gateway.
function uploadedMedia(record, filename) {
  if (userInput(record) === null) return [];
  const end = record.content.lastIndexOf('</USER_REQUEST>');
  if (end < 0) return [];
  const metadata = record.content.slice(end + '</USER_REQUEST>'.length).trim();
  if (!metadata.startsWith('<ADDITIONAL_METADATA>')) return [];
  const header = /^The user has uploaded ([1-9]\d*) image\(s\):\r?$/m.exec(metadata);
  if (!header) return [];
  const directory = join(dirname(filename), '..', '..', '.user_uploaded');
  const paths = [];
  for (const line of metadata.slice(header.index + header[0].length).trimStart().split(/\r?\n/, Math.min(32, Number(header[1])))) {
    const path = line.slice(2);
    if (!line.startsWith('- ') || !isAbsolute(path) || !dirname(path).endsWith(sep + join('brain', basename(dirname(directory)), '.user_uploaded'))
        || !/^uploaded_media_\d+(?:_\d+)?\.(?:jpe?g|png|webp|gif)$/i.test(basename(path))) return [];
    // The CLI may report a symlinked HOME. Resolve only the basename
    // relative to the verified conversation, never open the supplied path.
    paths.push(join(directory, basename(path)));
  }
  return paths;
}

export async function readAntigravityImage(source, message, index) {
  const missing = () => new Failure(404, 'Image is unavailable.');
  if (!Number.isSafeInteger(message) || message < 1 || !Number.isSafeInteger(index) || index < 0 || index >= 32) throw missing();
  const filename = await verifiedTranscript(source);
  const record = trajectory(await readBounded(filename)).find(([step]) => step + 1 === message)?.[1];
  const path = record && uploadedMedia(record, filename)[index];
  if (!path || !await canonicalFile(dirname(path), path)) throw missing();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) throw missing();
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > 1024 * 1024) throw missing();
    const bytes = await file.readFile();
    const mime = imageType(bytes);
    if (!mime || bytes.length !== info.size) throw missing();
    return { mime, content: bytes.toString('base64') };
  } finally { await file.close(); }
}

function decodeAntigravity(text, filename, userLimit = 32_000) {
  const messages = [];
  let toolGroup;
  for (const [step, record] of trajectory(text)) {
    if (record.type === 'USER_INPUT') toolGroup = undefined;
    if (record.status !== 'DONE') continue;
    const prompt = userInput(record);
    if (prompt !== null) {
      const images = uploadedMedia(record, filename).length;
      const message = visible(step + 1, 'user', prompt, record.created_at, userLimit);
      if (images) messages.push({ id: step + 1, role: 'user', text: message?.text ?? '', time: record.created_at, images, imagePlaceholderIds: [] });
      else if (message) messages.push(message);
    }
    if (record.type !== 'PLANNER_RESPONSE' || record.source !== 'MODEL') continue;
    const reply = visible(step + 1, 'assistant', typeof record.content === 'string' ? record.content : '', record.created_at);
    // This field is the text AGY renders in its user-facing /thinking view.
    const thoughtText = typeof record.thinking === 'string' ? stripStyle(record.thinking).trim() : '';
    const thought = thoughtText && thoughtPreview(thoughtText);
    const calls = Array.isArray(record.tool_calls) ? record.tool_calls.slice(0, maxCallsPerStep) : [];
    const tools = calls.flatMap((call, index) => {
      if (typeof call?.name !== 'string' || !/^[\w.:-]{1,120}$/u.test(call.name)) return [];
      const id = step * maxCallsPerStep + index + 1;
      if (!Number.isSafeInteger(id)) return [];
      const invocation = call.args && typeof call.args === 'object' ? JSON.stringify(call.args) : '';
      // The native log records the call but does not correlate a structured result ID.
      return { id, name: call.name, state: 'unconfirmed', invocation: invocation.slice(0, 4096),
        ...(invocation.length > 4096 && { invocationTruncated: true }) };
    });
    if (!reply && !thought && !tools.length) continue;
    if (!reply && !thought && toolGroup && toolGroup.tools.length + tools.length <= maxCallsPerGroup) {
      toolGroup.tools.push(...tools);
      continue;
    }
    // Anchor a group to its first step so extending it keeps the same history
    // cursor and the browser can update an open disclosure in place.
    const message = reply ?? { id: step + 1, role: 'assistant', text: '', time: record.created_at };
    if (thought) Object.assign(message, { thought, thoughtText });
    if (tools.length) message.tools = tools;
    messages.push(message);
    toolGroup = tools.length ? message : undefined;
  }
  return messages;
}

function thoughtPreview(value) {
  const [line] = value.split(/\r?\n/u, 1);
  const limit = 96;
  const characters = [...line.trimEnd().slice(0, 2 * (limit + 1))];
  const preview = characters.slice(0, limit).join('').trimEnd();
  return (characters.length > limit || line.length < value.length) && !preview.endsWith('…') ? preview + '…' : preview;
}

function visible(id, role, value, time, limit = 32_000) {
  const text = value.trim().slice(0, limit);
  if (!text) return null;
  return { id, role, text, time };
}

async function verifiedTranscript({ id, providerId = id, filename, format }) {
  if (!hasThread(id) || !hasThread(providerId) || typeof filename !== 'string' || !isAbsolute(filename)
      || await realpath(filename).catch(() => null) !== filename) {
    throw new Failure(404, 'Agent history is unavailable.');
  }
  if (format === 'antigravity') {
    const suffix = sep + join('brain', providerId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!filename.endsWith(suffix)) throw new Failure(409, 'Agent history does not match the running thread.');
    return filename;
  }
  throw new Failure(409, 'Agent history does not match the running thread.');
}

async function readHistory(source, userLimit) {
  return { messages: decodeAntigravity(await readBounded(await verifiedTranscript(source)), source.filename, userLimit) };
}

export async function readAntigravityQuestionState(source, receiptId) {
  const records = trajectory(await readBounded(await verifiedTranscript(source)));
  let latest;
  let pending;
  let receipt;
  for (let index = records.length - 1; index >= 0; index--) {
    const [, record] = records[index];
    const question = antigravityQuestionCall(record, source.id);
    if (!question) continue;
    latest ??= question.id;
    if (index === records.length - 1) pending = question;
    if (receiptId && question.id !== receiptId) continue;
    receipt = antigravityQuestionReceipt(question, records[index + 1]?.[1]);
    break;
  }
  return { latest, pending, receipt };
}

const exactInput = (value) => value.replaceAll('\r\n', '\n').trim();

export async function antigravityUserReceipt(source, text) {
  if (!source || typeof text !== 'string' || !exactInput(text)) return null;
  const { messages } = await readHistory(source, Infinity);
  const prompt = messages.findLast((message) => message.role === 'user' && exactInput(message.text) === exactInput(text));
  return prompt ? { thread: source.id, ordinal: prompt.id } : null;
}

// Alt+M inverts the native Queued Messages preference. Read it on the
// execution node, from the CLI home that owns this verified transcript.
export async function antigravityImmediateKey(source) {
  const filename = await verifiedTranscript(source);
  const path = join(dirname(filename), '..', '..', '..', '..', 'settings.json');
  try {
    const { queuedMessages = 'queue' } = JSON.parse(await readFile(path, 'utf8'));
    if (queuedMessages === 'send-immediately') return 'Enter';
    if (queuedMessages === 'queue') return 'M-m';
  } catch (error) {
    if (error.code === 'ENOENT') return 'M-m';
  }
  throw new Failure(409, 'Check the Antigravity Queued Messages setting.', 'steer_unavailable');
}

export async function antigravityQueueCheckpoint(source) {
  const filename = await verifiedTranscript(source);
  const before = await stat(filename);
  const records = trajectory(await readBounded(filename));
  const after = await stat(filename);
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Failure(409, 'The Antigravity transcript changed before submission.');
  }
  return { dev: before.dev, ino: before.ino, size: before.size, lastStep: records.at(-1)?.[0] ?? -1 };
}

// Only the live fenced write may use this observation. A later match by itself
// cannot identify a Workbench request in the native log.
export async function observeQueuedAntigravityInput(source, text, { dev, ino, size, lastStep }, writtenAfter, expectedImages = 0) {
  const filename = await verifiedTranscript(source);
  const sameFile = (info) => info.dev === dev && info.ino === ino && size <= info.size;
  if (!sameFile(await stat(filename))) return { observed: true };
  const records = trajectory(await readBounded(filename));
  if (!sameFile(await stat(filename))) return { observed: true };
  const first = records.find(([step, record]) => step > lastStep && record.type === 'USER_INPUT');
  if (!first || first[1].status !== 'DONE') return null;
  const input = userInput(first[1]);
  const timestamp = first[1].created_at;
  const digits = typeof timestamp === 'string' ? /\.(\d+)(?:Z|[+-]\d\d:\d\d)$/u.exec(timestamp)?.[1] : undefined;
  // AGY 1.5.29 records whole seconds. Discard only records known to precede
  // the write, since the represented second can overlap it.
  const endOfTimestamp = Date.parse(timestamp) + 10 ** Math.max(0, 3 - (digits?.length ?? 0));
  return { observed: true, ...(endOfTimestamp > writtenAfter && input !== null && uploadedMedia(first[1], filename).length === expectedImages && exactInput(input) === exactInput(text)
    && { ordinal: first[0] + 1 }) };
}

export async function readAntigravityHistory(source, { before, limit = 35 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || before != null && (!Number.isSafeInteger(before) || before < 1)) {
    throw new Failure(400, 'Invalid Agent history page.');
  }
  const { messages: all } = await readHistory(source);
  const eligible = before == null ? all : all.filter(({ id }) => id < before);
  // Page at whole entries so long thoughts stay complete and a poll stays bounded.
  let callsLeft = limit * maxCallsPerStep;
  let thoughtBytesLeft = thoughtPageBytes;
  let start = eligible.length;
  while (start > 0 && eligible.length - start < limit) {
    const message = eligible[start - 1];
    const count = message.tools?.length ?? 0;
    const thoughtBytes = message.thoughtText ? Buffer.byteLength(message.thoughtText) : 0;
    if (start < eligible.length && (count > callsLeft || thoughtBytes > thoughtBytesLeft)) break;
    callsLeft -= count;
    thoughtBytesLeft -= thoughtBytes;
    start--;
  }
  const messages = eligible.slice(start);
  return { messages, before: start > 0 ? messages[0].id : null };
}
