import { execFile } from 'node:child_process';
import { readFile, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { imageType } from './file-preview.mjs';
import { sameProcess } from './history.mjs';
import { recordedToolInvocation, recordedToolOutput } from './history-tools.mjs';
import { Failure } from './state.mjs';

const run = promisify(execFile);
const sources = new WeakMap();
const archives = new WeakMap();
export const openCodeSessionId = (value) => typeof value === 'string' && /^ses_[a-z0-9]{8,80}$/i.test(value);
const sessionId = openCodeSessionId;
const titlePrefix = 'OC | ';
const defaultTitle = /^(?:New|Child) session - \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const maxImage = 1024 * 1024;
const pageSize = 35;
const scanSize = pageSize * 4;
const maxText = 32_000;
const ansi = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// The browser orders and paginates by numeric message ID. Reserve the low bits
// for the native ID's order among messages with the same creation time.
const timeStride = 2048;
let sqlite;

function decode(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function openCodeTitle(title) {
  if (!title || defaultTitle.test(title)) return '';
  return titlePrefix + (title.length > 40 ? title.slice(0, 37) + '…' : title).toWellFormed();
}

function resumeId(args) {
  const end = args.indexOf('--');
  if (end >= 0) args = args.slice(0, end);
  if (args.some((arg) => arg === '--fork' || arg.startsWith('--fork='))) return null;
  const ids = args.flatMap((arg, index) => {
    if (arg === '-s' || arg === '--session') return [args[index + 1]];
    if (arg.startsWith('--session=') || arg.startsWith('-s=')) return [arg.slice(arg.indexOf('=') + 1)];
    return [];
  });
  return ids.length === 1 && sessionId(ids[0]) ? ids[0] : null;
}

async function trackedSession(directory, process, pane) {
  const filename = join(directory, 'opencode-' + process.pid + '.json');
  const info = await stat(filename).catch(() => null);
  if (!info?.isFile() || info.size > 128 * 1024 || info.mtimeMs < process.started_at_ticks * 1000) return null;
  const value = decode(await readFile(filename, 'utf8').catch(() => ''));
  if (value?.tool !== 'opencode' || value.pid !== process.pid || value.env?.tmux_pane !== pane
      || !sessionId(value.session_id) || value.session?.id && value.session.id !== value.session_id) return null;
  return value.session_id;
}

async function paneTitle(socket, pane, tty) {
  const { stdout } = await run('tmux', [
    '-u', '-S', socket, 'display-message', '-p', '-t', pane, '#{pane_id}\n#{pane_tty}\n#{pane_title}',
  ], { encoding: 'utf8', timeout: 1500, maxBuffer: 8192 });
  const [actual, terminal, title, remainder] = stdout.split('\n');
  if (actual === pane && terminal === tty && remainder === '' && title.startsWith(titlePrefix)) return title;
}

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

async function processDatabase(directory, configured, descriptors) {
  if (configured === ':memory:') return null;
  const custom = configured && await realpath(resolve(directory, configured)).catch(() => null);
  if (configured && !custom) return null;
  const root = await realpath(directory).catch(() => null);
  const files = new Map();
  for (const [fd, path] of descriptors) {
    if (!isAbsolute(path) || path.endsWith(' (deleted)')
        || (custom ? custom !== path : !root || join(root, basename(path)) !== path
          || !/^opencode(?:-[a-z0-9._-]+)?\.db$/i.test(basename(path)))) continue;
    const [held, current] = await Promise.all([stat(fd).catch(() => null), stat(path).catch(() => null)]);
    if (held?.isFile() && current?.isFile() && sameFile(held, current)) files.set(path, { filename: path, file: current, fd });
  }
  if (files.size === 1) return files.values().next().value;
}

function foregroundStart(status) {
  const fields = status.slice(status.lastIndexOf(')') + 1).trim().split(' ');
  const [, , group, , terminal, foreground] = fields;
  // The kernel start tick also distinguishes a PID reused within a second.
  if (terminal !== '0' && group === foreground) return fields[19];
}

async function observe(agent, socket) {
  const process = agent.process;
  const pane = agent.target?.pane_id;
  if (!/^%\d+$/.test(pane) || !Number.isSafeInteger(process?.pid) || process.pid < 1
      || !Number.isSafeInteger(process.started_at_ticks) || process.started_at_ticks < 1
      || !await sameProcess(process)) return null;

  const proc = '/proc/' + process.pid;
  const [environment, command, exe, tty, status, fds] = await Promise.all([
    readFile(join(proc, 'environ'), 'utf8'), readFile(join(proc, 'cmdline'), 'utf8'), readlink(join(proc, 'exe')),
    readlink(join(proc, 'fd/0')), readFile(join(proc, 'stat'), 'utf8'), readdir(join(proc, 'fd')),
  ]);
  const args = command.split('\0').filter(Boolean);
  if (!/^opencode(?:[.-][a-z0-9._-]+)?$/i.test(basename(args[0] || '')) || !tty.startsWith('/dev/pts/')
      || process.executable && await realpath(process.executable).catch(() => null) !== exe
      || ['attach', 'serve', 'web', 'run', 'acp'].includes(args[1])) return null;
  const started = foregroundStart(status);
  if (!started) return null;
  const env = Object.fromEntries(environment.split('\0').flatMap((variable) => {
    const end = variable.indexOf('=');
    return end > 0 ? [[variable.slice(0, end), variable.slice(end + 1)]] : [];
  }));
  const processSocket = /^(.*),\d+,\d+$/.exec(env.TMUX || '')?.[1];
  if (env.TMUX_PANE !== pane || !processSocket || !isAbsolute(processSocket) || !isAbsolute(env.HOME || '')) return null;
  if (['1', 'true'].includes(env.OPENCODE_DISABLE_TERMINAL_TITLE?.toLowerCase())) return null;
  if (socket && await realpath(socket) !== await realpath(processSocket)) return null;

  const data = isAbsolute(env.XDG_DATA_HOME || '') ? env.XDG_DATA_HOME : join(env.HOME, '.local/share');
  const tracker = env.TMUX_ASSISTANT_RESURRECT_DIR || join(env.HOME, '.local/state/tmux-assistant-resurrect');
  const [title, tracked, descriptors] = await Promise.all([
    paneTitle(processSocket, pane, tty),
    isAbsolute(tracker) ? trackedSession(tracker, process, pane) : null,
    Promise.all(fds.map(async (name) => {
      const fd = join(proc, 'fd', name);
      return [fd, await readlink(fd).catch(() => '')];
    })),
  ]);
  if (!title) return null;
  const ids = [...new Set([tracked, agent.hook_session_id, resumeId(args.slice(1))].filter(sessionId))];
  if (!ids.length) return null;
  const database = await processDatabase(join(data, 'opencode'), env.OPENCODE_DB, descriptors);
  if (database) return { title, tty, pane, socket: processSocket, ids, database, started, proc };
}

function foregroundSession(db, { title, ids }) {
  // OpenCode 1.x's tracker and hook can see background sessions or retain a
  // previous route. The live pane's title must corroborate an exact ID. Check
  // for collisions after applying the same truncation as the actual TUI.
  const prefix = [...title.slice(titlePrefix.length)].slice(0, 15).join('');
  if (!prefix) return null;
  const candidates = db.prepare('SELECT id, title FROM session WHERE substr(title, 1, length(?)) = ?');
  let match;
  for (const row of candidates.iterate(prefix, prefix)) {
    if (openCodeTitle(row.title) !== title) continue;
    if (match) return null;
    match = row;
  }
  if (!match || !ids.includes(match.id)) return null;
  return db.prepare('SELECT id, revert FROM session WHERE id = ?').get(match.id);
}

async function withSession(agent, socket, expected, read) {
  if (process.platform !== 'linux') return;
  sqlite ??= import('node:sqlite').catch(() => null);
  const driver = await sqlite;
  if (!driver) return;
  const evidence = await observe(agent, socket);
  if (!evidence) return;
  const { filename, file, fd } = evidence.database;
  if (expected && (expected.started !== evidence.started || expected.filename !== filename || !sameFile(expected.file, file))) return;
  const db = new driver.DatabaseSync(filename, { readOnly: true, enableDoubleQuotedStringLiterals: false });
  try {
    db.exec('BEGIN');
    const session = foregroundSession(db, evidence);
    if (!session || expected && expected.id !== session.id) return;
    const value = read(db, session, { filename, file, started: evidence.started });
    const [current, held, title, status] = await Promise.all([
      stat(filename), stat(fd), paneTitle(evidence.socket, evidence.pane, evidence.tty),
      readFile(join(evidence.proc, 'stat'), 'utf8'),
    ]);
    if (foregroundStart(status) === evidence.started && title === evidence.title
        && sameFile(current, file) && sameFile(held, file)) return value;
  } finally {
    db.close();
  }
}

async function discoverOpenCodeSession(agent, socket) {
  if (agent.kind !== 'opencode' || agent.exited || agent.stale || agent.relay_focus) return null;
  const resolved = await withSession(agent, socket, null, (_db, { id }, file) => ({ id, ...file })).catch(() => null);
  if (!resolved) return null;
  const source = Object.freeze({ id: resolved.id, format: 'opencode' });
  sources.set(source, { agent, socket, expected: resolved });
  return source;
}

export async function activeOpenCodeSessions(agents, { socket } = {}) {
  const matches = await Promise.all(agents.map(async (agent) => [agent.instance_id, await discoverOpenCodeSession(agent, socket)]));
  return new Map(matches.filter(([, source]) => source));
}

export function archiveOpenCodeBinding(source) {
  const expected = sources.get(source)?.expected;
  return expected && { id: expected.id, filename: expected.filename, dev: expected.file.dev, ino: expected.file.ino };
}

export function archivedOpenCodeSource(indexed, id) {
  if (!sessionId(id) || indexed?.id !== id || !isAbsolute(indexed.filename || '')
      || !Number.isSafeInteger(indexed.dev) || !Number.isSafeInteger(indexed.ino)) return null;
  const source = Object.freeze({ id, format: 'opencode' });
  archives.set(source, indexed);
  return source;
}

async function readArchive(binding, read) {
  const { filename, id } = binding;
  if (await realpath(filename).catch(() => null) !== filename) return;
  const file = await stat(filename).catch(() => null);
  if (!file?.isFile() || !sameFile(file, binding)) return;
  sqlite ??= import('node:sqlite').catch(() => null);
  const driver = await sqlite;
  if (!driver) return;
  const db = new driver.DatabaseSync(filename, { readOnly: true, enableDoubleQuotedStringLiterals: false });
  try {
    db.exec('BEGIN');
    const session = db.prepare('SELECT id, revert FROM session WHERE id = ?').get(id);
    if (!session) return;
    const value = read(db, session);
    const current = await stat(filename).catch(() => null);
    if (current && sameFile(current, binding)) return value;
  } finally {
    db.close();
  }
}

async function readSource(source, read) {
  const binding = sources.get(source);
  if (!binding) {
    const archive = archives.get(source);
    return archive ? readArchive(archive, read).catch(() => undefined) : undefined;
  }
  const { agent, socket, expected } = binding;
  return withSession(agent, socket, expected, read).catch(() => undefined);
}

function messageRows(db, session, before, limit) {
  return db.prepare(`
    WITH ranked AS (
      SELECT m.id, m.data, m.time_created, (
        SELECT COUNT(*) FROM message AS same_time
        WHERE same_time.session_id = m.session_id AND same_time.time_created = m.time_created AND same_time.id <= m.id
      ) AS ordinal
      FROM message AS m
      WHERE m.session_id = ? AND m.time_created BETWEEN 1 AND ?
    )
    SELECT id, CASE WHEN json_valid(data) THEN json_extract(data, '$.role') END AS role,
      CASE WHEN json_valid(data) THEN json_type(data, '$.time.created') = 'integer'
        AND json_extract(data, '$.time.completed') IS NULL END AS streaming,
      time_created, time_created * ${timeStride} + ordinal AS key
    FROM ranked
    WHERE ordinal < ${timeStride} AND time_created * ${timeStride} + ordinal < ?
    ORDER BY time_created DESC, id DESC LIMIT ?
  `).all(session.id, Math.floor(before / timeStride), before, limit);
}

function inlineImage(part) {
  if (part?.type !== 'file' || !/^image\/(?:png|jpeg|gif|webp)$/.test(part.mime)) return null;
  const prefix = 'data:' + part.mime + ';base64,';
  if (typeof part.url !== 'string' || !part.url.startsWith(prefix)
      || part.url.length > prefix.length + Math.ceil(maxImage / 3) * 4) return null;
  const content = part.url.slice(prefix.length);
  const bytes = Buffer.from(content, 'base64');
  if (bytes.length > maxImage || bytes.toString('base64') !== content || imageType(bytes) !== part.mime) return null;
  return { mime: part.mime, content };
}

function messageParts(db, session, row) {
  const parts = db.prepare(`
    SELECT json_extract(data, '$.type') AS type, json_extract(data, '$.mime') AS mime,
      CASE WHEN json_type(data, '$.text') = 'text' THEN substr(json_extract(data, '$.text'), 1, ${maxText}) END AS text,
      substr(json_extract(data, '$.url'), 1, ${Math.ceil(maxImage / 3) * 4 + 64}) AS url
    FROM part
    WHERE session_id = ? AND message_id = ? AND CASE WHEN json_valid(data) THEN
      json_extract(data, '$.type') IN ('text', 'file')
      AND COALESCE(json_extract(data, '$.synthetic'), 0) = 0
      AND COALESCE(json_extract(data, '$.ignored'), 0) = 0
    END
    ORDER BY id
  `);
  const text = [];
  const images = [];
  for (const part of parts.iterate(session.id, row.id)) {
    if (part.type === 'text' && typeof part.text === 'string') text.push(part.text);
    const image = inlineImage(part);
    if (image) images.push(image);
  }
  let caption = text.join('\n').replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, '');
  if (row.role === 'user' && images.length) {
    // The native TUI saves the visible attachment labels in its text part.
    const labels = images.map((_, index) => '[Image ' + (index + 1) + ']').join(' ');
    if (caption === labels || caption.startsWith(labels + ' ')) caption = caption.slice(labels.length + 1);
  }
  return { text: caption.slice(0, maxText), images };
}

function revertedMessage(db, session) {
  const id = decode(session.revert)?.messageID;
  if (typeof id === 'string') return db.prepare('SELECT id FROM message WHERE session_id = ? AND id = ?').get(session.id, id)?.id;
}

const maxTools = 32;
const toolStates = new Map([['pending', 'unconfirmed'], ['running', 'running'], ['completed', 'finished'], ['error', 'failed']]);

function openCodeTools(db, session, message, call) {
  const details = call !== undefined;
  const rows = db.prepare(`
    SELECT substr(json_extract(data, '$.tool'), 1, 150) AS name,
      json_extract(data, '$.state.status') AS status,
      substr(json_extract(data, '$.state.input'), 1, 12001) AS input,
      json_type(data, '$.state.output') = 'text' OR json_type(data, '$.state.error') = 'text' AS hasOutput,
      json_extract(data, '$.state.time.start') AS started, json_extract(data, '$.state.time.end') AS finished
      ${details ? `, substr(COALESCE(json_extract(data, '$.state.output'), json_extract(data, '$.state.error')), 1, 24001) AS output` : ''}
    FROM part
    WHERE session_id = ? AND message_id = ?
      AND CASE WHEN json_valid(data) THEN json_extract(data, '$.type') = 'tool' END
    ORDER BY id LIMIT ? OFFSET ?
  `).all(session.id, message.id, details ? 1 : maxTools, details ? call - 1 : 0);
  return rows.flatMap(({ name, status, input, output, hasOutput, started, finished }, index) => {
    const state = toolStates.get(status);
    if (!state || typeof name !== 'string' || !name.trim()) return [];
    const invocation = recordedToolInvocation(input);
    if (details) return [{ ...invocation, ...recordedToolOutput(output), failed: state === 'failed' }];
    return [{ id: index + 1, name, state, ...invocation,
      ...(hasOutput && { resultOffset: message.key }),
      ...(Number.isFinite(started) && Number.isFinite(finished) && finished >= started && { elapsed: finished - started }) }];
  });
}

export async function readOpenCodeHistory(source, before, { includeLive } = {}) {
  const page = await readSource(source, (db, session) => {
    const cutoff = Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER;
    const rows = messageRows(db, session, cutoff, scanSize + 1);
    const reverted = revertedMessage(db, session);
    const messages = [];
    let visited = 0;
    for (const row of rows.slice(0, scanSize)) {
      visited++;
      if (reverted && row.id >= reverted) continue;
      const { role } = row;
      if (role !== 'user' && role !== 'assistant') continue;
      const { text, images } = messageParts(db, session, row);
      const tools = role === 'assistant' ? openCodeTools(db, session, row) : [];
      if (!text.trim() && !images.length && !tools.length) continue;
      const time = new Date(row.time_created).toISOString();
      messages.push({ id: row.key, role, text, time, timestamp: time,
        ...(includeLive && !before && role === 'assistant' && row.streaming && { streaming: true }),
        ...(tools.length && { tools }),
        ...(images.length && { images: images.length, imagePlaceholderIds: [] }) });
      if (messages.length === pageSize) break;
    }
    return { messages: messages.reverse(), before: visited < rows.length ? rows[visited - 1].key : null };
  });
  if (!page) throw new Failure(409, 'The active OpenCode session changed or its history is unavailable.');
  return page;
}

export async function readOpenCodeToolResult(source, call, message) {
  const unavailable = () => new Failure(404, 'Tool result is unavailable.');
  if (!Number.isSafeInteger(call) || call < 1 || call > maxTools || !Number.isSafeInteger(message) || message < 1) throw unavailable();
  const result = await readSource(source, (db, session) => {
    const [row] = messageRows(db, session, message + 1, 1);
    if (row?.key !== message || row.role !== 'assistant') return;
    const reverted = revertedMessage(db, session);
    if (!reverted || row.id < reverted) return openCodeTools(db, session, row, call)[0];
  });
  if (!Object.hasOwn(result || {}, 'output')) throw unavailable();
  return result;
}

export async function readOpenCodeImage(source, message, index) {
  const unavailable = () => new Failure(404, 'Image is unavailable.');
  if (!Number.isSafeInteger(message) || message < 1 || !Number.isSafeInteger(index) || index < 0) throw unavailable();
  const image = await readSource(source, (db, session) => {
    const [row] = messageRows(db, session, message + 1, 1);
    if (row?.key !== message) return;
    const { role } = row;
    if (role !== 'user' && role !== 'assistant') return;
    const reverted = revertedMessage(db, session);
    if (!reverted || row.id < reverted) return messageParts(db, session, row).images[index];
  });
  if (!image) throw unavailable();
  return image;
}

function composerFrame(screen) {
  if (typeof screen?.text !== 'string') return null;
  const raw = screen.text.split('\n');
  const rows = raw.map((line) => line.replace(ansi, ''));
  const bottom = rows.findLastIndex((line) => /^ *╹▀{8,} *$/u.test(line));
  const footer = /^( *┃)  (\S.*?) · (\S.*?)(?: · (\S.*?))?(?: {3,}\S.*?)?\s*$/u.exec(rows[bottom - 1] || '');
  if (bottom < 2 || !footer || !rows[bottom - 2].startsWith(footer[1])) return null;
  const [, rail, agent, label, variant] = footer;
  return { raw, rows, bottom, rail, agent, label, variant };
}

const readonlySettings = () => ({ modelWritable: false, permissionWritable: false, speedModes: [] });

export function readOpenCodeStatus(screen) {
  const frame = composerFrame(screen);
  if (!frame) return readonlySettings();
  const { agent, label, variant } = frame;
  const auto = agent.endsWith(' auto');
  // The picker and variant change shared profile state. Auto-approve belongs
  // to the whole TUI and survives session switches. Variants are not speeds.
  return { ...readonlySettings(), model: label, label, effort: variant || null,
    permission: auto ? { id: 'Auto-approve', mode: 'auto', labelKey: 'permission_autoShort' }
      : { id: 'Configured permissions', mode: 'configured' } };
}

export async function openCodeSettings(source, screen) {
  if (source && !await readSource(source, () => true)) return readonlySettings();
  return readOpenCodeStatus(screen);
}

export function openCodeImageCount(screen) {
  const frame = composerFrame(screen);
  if (!frame || !screen.bracketed || !Number.isInteger(screen.cursor)) return null;
  const { raw, rows, rail, bottom } = frame;
  const start = rows.findLastIndex((line, index) => index < bottom - 1 && !line.startsWith(rail)) + 1;
  if (screen.cursor < start || screen.cursor >= bottom - 1) return null;
  const draft = rows.slice(start, bottom - 1).map((line) => line.slice(rail.length).trim()).filter(Boolean).join(' ');
  // Native badges switch their background before the label. Plain text
  // resembling a label does not confirm that a paste attached a file.
  const badge = /\x1b\[(?:48[;:][0-9;:]+|4[0-7]|10[0-7])m(?:\x1b\[[0-9;:]*m)*\[Image (\d+)\]/gu;
  const images = raw.slice(start, bottom - 1).flatMap((line) => [...line.matchAll(badge)].map((match) => Number(match[1])));
  if (!images.length || images.some((index, offset) => index !== offset + 1)
      || images.map((index) => '[Image ' + index + ']').join(' ') !== draft) return null;
  return images.length;
}

export const openCodeSessionAdapter = Object.freeze({
  discover(agent, env = {}) {
    const socket = env.TMUX_AGENT_WORKBENCH_TMUX_SOCKET || /^(.*),\d+,\d+$/.exec(env.TMUX || '')?.[1];
    return discoverOpenCodeSession(agent, socket);
  },
  history: Object.freeze({ page: readOpenCodeHistory, image: readOpenCodeImage, toolResult: readOpenCodeToolResult,
    features: (source) => source && { liveHistory: true } }),
  readStatus: readOpenCodeStatus,
  imageCount: openCodeImageCount,
});
