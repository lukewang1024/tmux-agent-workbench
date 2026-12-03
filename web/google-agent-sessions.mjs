import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { imageType } from './file-preview.mjs';
import { hasThread, processEnvironment, sameProcess } from './history.mjs';
import { loadLaunchCatalog } from './launch-adapters.mjs';
import { Failure, workbenchState } from './state.mjs';

const maxTranscript = 32 * 1024 * 1024;
const maxImage = 1024 * 1024;
const maxMetadata = 64 * 1024;
const separator = /^\s*─{8,}\s*$/u;
const stripStyle = (line) => line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
const modelId = /^[a-z\d][a-z\d._-]{0,127}$/i;
const reasoning = /^(?:low|medium|high|xhigh|max)$/;
const json = (text) => { try { return JSON.parse(text); } catch { return null; } };

function composerFrame({ text, cursor, x }, prefix) {
  if (!Number.isInteger(cursor) || !Number.isInteger(x)) return null;
  const rows = text.split('\n').map(stripStyle);
  const top = rows.findLastIndex((row, index) => index < cursor && separator.test(row));
  const bottom = rows.findIndex((row, index) => index > cursor && separator.test(row));
  if (top < 0 || bottom < 0 || bottom - top > 10 || !prefix.test(rows[top + 1])) return null;
  return { rows, top, bottom, first: rows[top + 1], input: rows.slice(top + 1, bottom), cursor, x };
}

const geminiPrefix = /^ >(?: |$)/;
const geminiFooter = /^\s*workspace \(\/directory\)\s+sandbox\s+\/model\s*$/;
const geminiHint = 'Type your message or @path/to/file';

function geminiFrame(screen) {
  const view = composerFrame(screen, geminiPrefix);
  if (!view) return null;
  const { rows, top, bottom } = view;
  if (rows.slice(Math.max(0, top - 5), top).some((row) => /\(esc to cancel, [^)]+\)\s*$/i.test(row))) return null;
  const header = rows.findIndex((row, index) => index > bottom && geminiFooter.test(row));
  if (header < 0 || header - bottom > 16 || !rows[header + 1]
      || rows.slice(bottom + 1, header).some((row) => separator.test(row) || /^\s*[│╭╰]/u.test(row))) return null;
  const model = /\s{2,}(Auto|[a-z\d][a-z\d._-]{0,127})\s*$/i.exec(rows[header + 1])?.[1];
  if (!model) return null;
  const approval = rows[view.top - 1]?.trim();
  return { ...view, model: model === 'Auto' ? 'auto' : model, approval, suggestions: rows.slice(bottom + 1, header) };
}

function geminiComposer(screen) {
  const view = geminiFrame(screen);
  if (!view) return null;
  if (view.cursor !== view.top + 1 || view.x !== 3 || view.input.length !== 1) return 'draft';
  const value = view.first.slice(3).trim();
  return value === geminiHint ? 'placeholder' : value ? 'draft' : 'empty';
}

function geminiImageCount(screen) {
  const view = geminiFrame(screen);
  if (!view || view.cursor !== view.bottom - 1 || view.x !== view.rows[view.cursor].trimEnd().length + 1
      || !view.input.slice(1).every((row) => /^ {3}/.test(row))) return null;
  const draft = view.input.map((row) => row.slice(3).trim()).join(' ').trim();
  const token = /\[Image [^\[\]\r\n]+\.(?:png|jpe?g|gif|webp)\]/gi;
  const matches = [...draft.matchAll(token)];
  return matches.length && !draft.replace(token, '').trim() ? matches.length : null;
}

function geminiCommandDraft(screen, command) {
  const view = geminiFrame(screen);
  return Boolean(view && view.cursor === view.top + 1 && view.input.length === 1
    && view.first.slice(3).trimEnd() === command && view.x === command.length + 3);
}

function geminiSlash(screen, command) {
  return command === '/model' && geminiCommandDraft(screen, command)
    && geminiFrame(screen).suggestions.some((row) => /^\s*model\s{2,}Manage model configuration\s*$/.test(row));
}

const geminiApprovalModes = Object.freeze([
  { id: 'default', mode: 'default', labelKey: 'permission_manual', status: 'Shift+Tab to accept edits' },
  { id: 'auto_edit', mode: 'acceptEdits', labelKey: 'permission_acceptEdits', status: 'auto-accept edits Shift+Tab to plan' },
  { id: 'plan', mode: 'plan', labelKey: 'permission_plan', status: 'plan Shift+Tab to manual' },
  { id: 'yolo', mode: 'yolo', labelKey: 'permission_yolo', status: 'YOLO Ctrl+Y' },
]);

function geminiApproval(screen) {
  const status = geminiFrame(screen)?.approval;
  return geminiApprovalModes.find((option) => option.status === status);
}

function geminiStatus(screen) {
  const current = geminiFrame(screen);
  if (!current) return {};
  const permission = geminiApprovalModes.find(({ status }) => status === current.approval);
  if (!permission) return { model: current.model };
  const { id, mode, labelKey } = permission;
  return { model: current.model, permission: { id, mode, labelKey } };
}

const geminiPermissions = Object.freeze({
  read: geminiApproval,
  options: (current) => current?.id === 'yolo' ? [] : geminiApprovalModes.slice(0, 3),
  async change(menu, requested) {
    const unavailable = () => new Failure(409, 'Could not confirm Gemini CLI approval mode.');
    const ready = (screen) => ['empty', 'placeholder'].includes(geminiComposer(screen));
    let current = await menu.wait((screen) => ready(screen) && geminiApproval(screen));
    const options = geminiApprovalModes.slice(0, 3);
    if (!options.includes(current) || !options.includes(requested)) throw unavailable();
    if (current === requested) return;
    const unchanged = (screen) => ready(screen) && geminiApproval(screen) === current;
    await menu.press('End', unchanged);
    await delay(120);
    await menu.wait(unchanged);
    const seen = new Set();
    while (current !== requested && !seen.has(current)) {
      seen.add(current);
      const next = options[(options.indexOf(current) + 1) % options.length];
      await menu.press('BTab', unchanged);
      await menu.wait((screen) => ready(screen) && geminiApproval(screen) === next);
      current = next;
    }
    if (current !== requested) throw unavailable();
  },
});

function geminiModelMenu({ text }) {
  const rows = text.split('\n').map(stripStyle);
  const title = rows.findLastIndex((row) => /^│\s+Select Model\s*│$/u.test(row));
  if (title < 0) return null;
  const bottom = rows.findIndex((row, index) => index > title && /^╰─+╯$/u.test(row));
  if (bottom < 0) return null;
  const panel = rows.slice(title + 1, bottom).map((row) => row.replace(/^│|│$/gu, '').trim());
  const remember = panel.find((row) => /^Remember model for future sessions: (?:true|false) \(Press Tab to toggle\)$/.test(row));
  if (!remember || !panel.includes('(Press Esc to close)')) return null;
  const options = panel.flatMap((row) => {
    const match = /^(●\s+)?(\d+)\.\s+(Manual)(?: \([a-z\d][a-z\d._-]{0,127}\))?$/iu.exec(row)
      || /^(●\s+)?(\d+)\.\s+([a-z\d][a-z\d._-]{0,127})$/iu.exec(row);
    return match ? [{ number: Number(match[2]), label: match[3], selected: Boolean(match[1]) }] : [];
  });
  if (!options.length || options.some(({ number }, index) => number !== index + 1)
      || options.filter(({ selected }) => selected).length !== 1) return null;
  return { options, remember: remember.includes(': true ') };
}

const geminiModelEnvironment = [
  'HOME', 'GEMINI_CLI_HOME', 'GEMINI_CLI_SYSTEM_SETTINGS_PATH', 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_VERTEX_BASE_URL',
];

const geminiControls = Object.freeze({
  read: geminiStatus,
  matchesModel: ({ id, label }, model) => id === model || label === model,
  async models(node, entry) {
    const identity = node.agentProcesses.get(entry);
    if (!identity || !await sameProcess(identity)) return [];
    return node.terminalCatalog(JSON.stringify(['gemini', identity.pid, identity.started_at_ticks]), async () => {
      const get = await processEnvironment(identity.pid, node.env);
      const env = { ...node.env };
      for (const key of geminiModelEnvironment) {
        const value = get(key);
        if (value === undefined) delete env[key];
        else env[key] = value;
      }
      const catalog = loadLaunchCatalog(env, () => []);
      const { providers } = await catalog({ providers: [{ id: 'gemini' }] }, 'agent');
      return providers[0].models;
    });
  },
  async changeModel(menu, option) {
    const label = option.id === 'auto' ? 'Auto' : option.label;
    if (!modelId.test(label)) throw new Failure(400, 'Select a model supported by Gemini CLI.');
    const sessionOnly = (screen) => {
      const picker = geminiModelMenu(screen);
      return picker?.remember === false ? picker.options : null;
    };
    const category = (screen) => {
      const options = sessionOnly(screen);
      return options?.length === 2 && options[0].label === 'Auto' && options[1].label === 'Manual' ? options : null;
    };
    const models = (screen) => {
      const options = sessionOnly(screen);
      return options?.every((item) => item.label !== 'Auto' && item.label !== 'Manual') ? options : null;
    };
    const picker = await menu.open('/model', geminiModelMenu);
    if (picker.remember) throw new Failure(409, 'Gemini CLI is set to remember the model for future sessions.');
    if (label === 'Auto') {
      await menu.choose(category, (item) => item.label === 'Auto');
    } else {
      await menu.choose(category, (item) => item.label === 'Manual');
      await menu.follow(models);
      try {
        await menu.choose(models, (item) => item.label === label);
      } catch (error) {
        // Escape in the model list returns to the category picker.
        await menu.press('Escape', models).catch(() => {});
        throw error;
      }
    }
    await menu.wait((screen) => geminiFrame(screen)?.model === (label === 'Auto' ? 'auto' : label));
  },
});

function antigravityFrame(screen) {
  const view = composerFrame(screen, /^>(?: |$)/);
  if (!view || view.rows.some((row) => /Eligibility check failed:|Account ineligible:|Do you trust the contents of this project\?|You are currently not signed in\./i.test(row))) return null;
  const footer = view.rows[view.bottom + 1];
  if (!/^\? for shortcuts(?:\s|$)/.test(footer || '')) return null;
  return { ...view, footer };
}

function antigravityComposer(screen) {
  const view = antigravityFrame(screen);
  if (!view) return null;
  return view.cursor === view.top + 1 && view.x === 2 && view.input.length === 1
    && !view.first.slice(1).trim() ? 'empty' : 'draft';
}

function antigravityScreenStatus(screen) {
  const match = /^\? for shortcuts\s{2,}(\S.*?)\s+·\s+(low|medium|high|xhigh|max)\s*$/u
    .exec(antigravityFrame(screen)?.footer || '');
  return match ? { model: match[1], effort: match[2] } : {};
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

// The Web transcript renderer still uses time, while the registry contract uses timestamp.
const googleHistory = Object.freeze({
  page: (source, before) => readGoogleSession(source, { before }),
  image: readGoogleSessionImage,
  endOffset: readGoogleSessionEndOffset,
});

export const googleSessionAdapter = Object.freeze({
  discover: discoverGoogleSession,
  history: Object.freeze({
    ...googleHistory,
    async page(source, before) {
      const page = await googleHistory.page(source, before);
      return { ...page, messages: page.messages.map(({ time, ...message }) => ({ ...message, timestamp: time })) };
    },
  }),
});

const terminal = {
  mode: 'terminal', cursorProbe: 'End',
  session: Object.freeze({ discover: googleSessionAdapter.discover, ...googleHistory }),
  send: (node, entry, prompt) => node.deliverTerminalPrompt(entry, prompt),
  settings: (node, entry, args) => node.readTerminalSettings(entry, args),
};

export const antigravitySession = Object.freeze({
  ...terminal, history: 'antigravity', read: antigravityComposer, readStatus: antigravityScreenStatus,
  controls: Object.freeze({
    read: antigravityScreenStatus,
    async observe(node, entry) {
      const live = await readAntigravitySidecar({
        kind: entry.kind, process: node.agentProcesses.get(entry), target: { pane_id: entry.pane?.pane },
      }, node.env);
      return live?.status;
    },
  }),
  features: Object.freeze({ model: true, permission: true }), operations: Object.freeze({}),
});

export const geminiSession = Object.freeze({
  ...terminal, history: 'gemini', read: geminiComposer, readStatus: geminiStatus,
  imageCount: geminiImageCount, commandDraft: geminiCommandDraft, slash: geminiSlash,
  permissions: geminiPermissions, controls: geminiControls,
  features: Object.freeze({ images: true, permission: true, model: true }),
  operations: Object.freeze({ capabilities: 'terminalCapabilities', changePermission: 'changeTerminalPermission',
    changeSettings: 'changeTerminalSettings' }),
});

export function googleSessionFormat(kind) {
  if (kind === 'gemini') return kind;
  if (kind === 'agy' || kind === 'antigravity') return 'antigravity';
  return null;
}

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

function geminiMetadataMatches(metadata, id) {
  return metadata?.sessionId === id && typeof metadata.projectHash === 'string'
    && metadata.projectHash.length > 0 && (metadata.kind == null || metadata.kind === 'main');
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

async function readGoogleSidecar(agent, format, env) {
  const { process: identity, target } = agent;
  const pane = target?.pane_id;
  if (!format || googleSessionFormat(agent.kind) !== format || !activeAgent(agent) || !/^%\d+$/.test(pane || '')) return null;
  try {
    const state = validHome(env.XDG_STATE_HOME) ? join(env.XDG_STATE_HOME, 'tmux-agent-workbench') : workbenchState;
    const root = await realpath(state);
    const directory = join(root, format === 'antigravity' ? 'agy-live' : 'gemini-live');
    const filename = await canonicalFile(root, join(directory, identity.pid + '.json'));
    if (!filename) return null;
    const payload = json(await readBounded(filename, maxMetadata));
    if (payload?.product !== format || payload.pid !== identity.pid || payload.pane !== pane
        || payload.started_at_ticks !== identity.started_at_ticks || !await sameProcess(identity)) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function readAntigravitySidecar(agent, env = process.env) {
  const payload = await readGoogleSidecar(agent, 'antigravity', env);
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

const geminiFilename = /^session-[\w-]+\.jsonl?$/;

async function verifyGeminiFile(root, filename, id) {
  if (!geminiFilename.test(basename(filename)) || basename(dirname(filename)) !== 'chats'
      || dirname(dirname(dirname(filename))) !== root) return null;
  const actual = await canonicalFile(root, filename);
  if (!actual) return null;
  try {
    const legacy = actual.endsWith('.json');
    const data = await readBounded(actual, legacy ? maxTranscript : maxMetadata, !legacy);
    const metadata = json(legacy ? data : completeLines(data)[0]);
    return geminiMetadataMatches(metadata, id) ? actual : null;
  } catch {
    return null;
  }
}

async function geminiTranscript(root, id, path) {
  if (path) {
    const filename = validHome(path) && await realpath(path).catch(() => null);
    return filename && verifyGeminiFile(root, filename, id);
  }
  const paths = [];
  for (const project of await readdir(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const chats = join(root, project.name, 'chats');
    const entries = await readdir(chats, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase().includes(id.slice(0, 8).toLowerCase())
          && geminiFilename.test(entry.name)) paths.push(join(chats, entry.name));
    }
  }
  const matches = (await Promise.all(paths.map((filename) => verifyGeminiFile(root, filename, id)))).filter(Boolean);
  const legacy = new Set(matches.filter((filename) => filename.endsWith('.jsonl')).map((filename) => filename.slice(0, -1)));
  const primary = matches.filter((filename) => !legacy.has(filename));
  return primary.length === 1 ? primary[0] : null;
}

// A native statusline or lifecycle hook supplies the current ID across resume
// and clear. Startup arguments and workspace caches can point to an older turn.
async function discoverGoogleSession(agent, env = process.env) {
  const identity = agent.process;
  const format = googleSessionFormat(agent.kind);
  if (!format || !activeAgent(agent)) return null;
  const payload = await readGoogleSidecar(agent, format, env);
  const id = payload ? payload.conversation_id : agent.hook_session_id;
  const path = payload ? validHome(payload.transcript_path) : agent.hook_transcript_path;
  if (!hasThread(id)) return null;
  try {
    if (!payload && !await sameProcess(identity)) return null;
    const get = await processEnvironment(identity.pid, env);
    const geminiHome = validHome(get('GEMINI_CLI_HOME'));
    const home = validHome(get('HOME')) || homedir();
    const filename = format === 'gemini'
      ? await geminiTranscript(await realpath(join(geminiHome || home, '.gemini', 'tmp')), id, path)
      : await antigravityTranscript(home, id, path, Boolean(payload));
    return filename && await sameProcess(identity) ? { id, filename, format } : null;
  } catch {
    // The native process or its transcript can disappear during observation.
    return null;
  }
}

export async function activeGoogleSessions(agents, env = process.env) {
  const sources = await Promise.all(agents.map(async (agent) => [agent.instance_id, await discoverGoogleSession(agent, env)]));
  return new Map(sources.filter(([, source]) => source));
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

function decodeGemini(text, legacy, id) {
  const [metadata, ...deltas] = legacy ? [json(text)] : completeLines(text).map(json);
  if (!geminiMetadataMatches(metadata, id)) return null;
  const messages = new Map();
  const offsets = new Map();
  function append(message) {
    if (typeof message?.id !== 'string' || typeof message.type !== 'string') return;
    if (!offsets.has(message.id)) offsets.set(message.id, offsets.size + 1);
    messages.set(message.id, message);
  }
  if (Array.isArray(metadata.messages)) metadata.messages.forEach(append);
  for (const delta of deltas) {
    if (typeof delta?.$rewindTo === 'string') {
      if (!messages.has(delta.$rewindTo)) messages.clear();
      else {
        let remove = false;
        for (const key of messages.keys()) {
          if (key === delta.$rewindTo) remove = true;
          if (remove) messages.delete(key);
        }
      }
    } else if (delta?.$set && typeof delta.$set === 'object') {
      if ('sessionId' in delta.$set && delta.$set.sessionId !== id
          || delta.$set.kind != null && delta.$set.kind !== 'main') return null;
      if (Array.isArray(delta.$set.messages)) {
        messages.clear();
        delta.$set.messages.forEach(append);
      }
    } else {
      append(delta);
    }
  }
  const entries = [...messages.values()].flatMap((message) => geminiMessage(message, offsets.get(message.id)) || []);
  return { messages: entries.sort((left, right) => left.id - right.id),
    ...(!legacy && { endOffset: offsets.size + 1 }) };
}

function textParts(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((part) => typeof part?.text === 'string' && part.thought !== true ? part.text : '').join('') : '';
}

function inlineImage(part) {
  const { mimeType: mime, data: content } = part?.inlineData || {};
  if (typeof mime !== 'string' || !/^image\/(?:png|jpeg|gif|webp)$/.test(mime) || typeof content !== 'string'
      || !content || content.length > Math.ceil(maxImage / 3) * 4) return null;
  const bytes = Buffer.from(content, 'base64');
  return bytes.length <= maxImage && imageType(bytes) === mime && bytes.toString('base64') === content ? { mime, content } : null;
}

function geminiMessage(message, id) {
  const role = message.type === 'gemini' ? 'assistant' : message.type === 'user' ? 'user' : null;
  if (!role) return null;
  const display = textParts(message.displayContent ?? message.content).trim();
  if (role === 'user' && /^<(?:session_context|system-reminder)>(?:\s|$)/.test(display)) return null;
  if (role === 'user' && message.displayContent == null
      && display === 'User has manually exited Plan Mode. Switching to Default mode (edits will require confirmation).') return null;
  const assets = role === 'user' && Array.isArray(message.content) ? message.content.map(inlineImage).filter(Boolean) : [];
  const text = role === 'user' ? withoutStagedImages(display, assets.length) : display;
  return visible(id, role, text, message.timestamp, assets);
}

function withoutStagedImages(text, count) {
  const prefix = '@' + join(workbenchState, 'web-images') + sep;
  let rest = text;
  let folder;
  for (let index = 1; index <= count; index++) {
    if (!rest.startsWith(prefix)) return text;
    const image = /^(upload-[a-z\d]{6})[/\\](\d+)\.(?:png|jpg|gif|webp)(?: |$)/i.exec(rest.slice(prefix.length));
    if (!image || Number(image[2]) !== index || folder && image[1] !== folder) return text;
    folder = image[1];
    rest = rest.slice(prefix.length + image[0].length);
  }
  return rest;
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
      return visible(step + 1, 'user', request ?? record.content, record.created_at, []) || [];
    }
    if (record.type === 'PLANNER_RESPONSE' && record.source === 'MODEL') {
      return visible(step + 1, 'assistant', record.content, record.created_at, []) || [];
    }
    return [];
  });
}

function visible(id, role, value, time, assets) {
  const text = value.trim().slice(0, 32_000);
  if (!text && !assets.length) return null;
  return { id, role, text, time, assets };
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
  if (format === 'gemini' && geminiFilename.test(basename(filename))) {
    const history = decodeGemini(await readBounded(filename), filename.endsWith('.json'), id);
    if (history) return history;
  }
  throw new Failure(409, 'Agent history does not match the running thread.');
}

export async function readGoogleSession(source, { before, limit = 35 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || before != null && (!Number.isSafeInteger(before) || before < 1)) {
    throw new Failure(400, 'Invalid Agent history page.');
  }
  const { messages: all } = await readHistory(source);
  const eligible = before == null ? all : all.filter(({ id }) => id < before);
  const messages = eligible.slice(-limit).map(({ assets, ...message }) => ({
    ...message, ...(assets.length && { images: assets.length }),
  }));
  return { messages, before: eligible.length > limit ? messages[0].id : null };
}

export async function readGoogleSessionImage(source, message, index) {
  if (!Number.isSafeInteger(message) || message < 1 || !Number.isSafeInteger(index) || index < 0) {
    throw new Failure(404, 'Image is unavailable.');
  }
  const { messages } = await readHistory(source);
  const row = messages.find(({ id }) => id === message);
  const image = row?.assets[index];
  if (!image) throw new Failure(404, 'Image is unavailable.');
  return image;
}

async function readGoogleSessionEndOffset(source) {
  // The Gemini journal preserves a sequence across rewind and snapshot records.
  // The legacy JSON and Antigravity trajectory can be rewritten in place.
  if (source?.format !== 'gemini' || !source.filename?.endsWith('.jsonl')) return undefined;
  return (await readHistory(source)).endOffset;
}
