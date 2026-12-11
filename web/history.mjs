import { execFile } from 'node:child_process';
import { copyFile, link, mkdir, open, readFile, readdir, readlink, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { codexRuntimeSettings } from './codex.mjs';
import { imageType } from './file-preview.mjs';
import { execResult, HistoryTools } from './history-tools.mjs';
import { Failure, hash, secret, workbenchState } from './state.mjs';
import { hasTraeProjection, readTraeCanonical } from './trae-history.mjs';

const maxRead = 4 * 1024 * 1024;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const rolloutPattern = /^rollout-.+-([0-9a-f-]{36})\.jsonl$/i;
const run = promisify(execFile);
const goalContext = /^\s*<codex_internal_context\s+source="(?:user_goal|goal)"\s*>/;
const contextEnd = '</codex_internal_context>';
const imageData = /^data:(?:image\/[a-z]+|application\/octet-stream);base64,/i;
const maxHistoryImage = 1024 * 1024;
const selectedSkillKind = 'skills.selected_skill_instructions';
const selectedSkillHeader = /^<skill>\r?\n<name>([^<>\r\n]{1,160})<\/name>\r?\n<path>[^<>\r\n]+<\/path>\r?\n/;
const selectedSkillEnd = '\n</skill>';
// Even text that expands sixfold under JSON escaping fits the paired-node reply.
const maxSkillDocument = 256 * 1024;

export function hasThread(id) {
  return typeof id === 'string' && idPattern.test(id);
}

async function findRollout(directory, suffix, depth) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const entry = entries.find((item) => item.isFile() && item.name.endsWith(suffix));
  if (entry) return join(directory, entry.name);
  if (depth) {
    for (const item of entries.sort((a, b) => b.name.localeCompare(a.name))) {
      if (!item.isDirectory() || !/^\d{2,4}$/.test(item.name)) continue;
      const found = await findRollout(join(directory, item.name), suffix, depth - 1);
      if (found) return found;
    }
  }
  return null;
}

function decode(line) {
  try { return JSON.parse(line.toString('utf8')); } catch { return null; }
}

async function rolloutRecord(file, offset, size) {
  if (!Number.isSafeInteger(offset) || offset < 1 || offset >= size) return null;
  const block = Buffer.alloc(Math.min(maxRead, size - offset + 1));
  const { bytesRead } = await file.read(block, 0, block.length, offset - 1);
  const end = block.subarray(0, bytesRead).indexOf(10, 1);
  return block[0] === 10 && end > 0 ? decode(block.subarray(1, end)) : null;
}

async function rolloutHeader(file) {
  const head = Buffer.alloc(64 * 1024);
  const { bytesRead } = await file.read(head, 0, head.length, 0);
  const newline = head.subarray(0, bytesRead).indexOf(10);
  const meta = newline < 0 ? null : decode(head.subarray(0, newline));
  return meta?.type === 'session_meta' ? { metadata: meta.payload, offset: newline + 1 } : null;
}

async function rolloutMetadata(file) { return (await rolloutHeader(file))?.metadata; }

async function rolloutId(file) { return (await rolloutMetadata(file))?.id; }

const traeThreadMatches = (meta, id) => meta?.id === id && (meta.session_id == null || meta.session_id === id);
const traePaginated = (meta) => meta?.history_mode === 'paginated' || meta?.history_format === 'canonical_v1';
const primaryRollout = (meta) => meta?.source === 'cli' && (meta.thread_source == null || meta.thread_source === 'user');

async function openHistoryFiles(pids, accepts) {
  const files = new Map(pids.map((pid) => [pid, []]));
  if (process.platform === 'linux') {
    await Promise.all(pids.map(async (pid) => {
      const directory = '/proc/' + pid + '/fd';
      const descriptors = await readdir(directory).catch(() => []);
      const names = await Promise.all(descriptors.map(async (number) => {
        const fd = join(directory, number);
        return { fd, name: await readlink(fd).catch(() => '') };
      }));
      files.set(pid, names.filter(({ name }) => isAbsolute(name) && accepts(name)));
    }));
  } else if (process.platform === 'darwin') {
    // macOS has no procfs. Limit lsof to the Workbench-identified processes.
    const { stdout } = await run('/usr/sbin/lsof', ['-nP', '-a', '-p', pids.join(','), '-FpfnDi0'], {
      timeout: 2000, maxBuffer: 2 * 1024 * 1024,
    }).catch(() => ({ stdout: '' }));
    let paths;
    let file;
    for (const value of stdout.split('\0')) {
      const field = value.trimStart();
      if (field.startsWith('p')) paths = files.get(Number(field.slice(1)));
      else if (field.startsWith('f')) file = {};
      else if (file && field.startsWith('D')) file.dev = Number(field.slice(1));
      else if (file && field.startsWith('i')) file.ino = Number(field.slice(1));
      else if (paths && field.startsWith('n' + sep) && accepts(field.slice(1))) paths.push({ ...file, name: field.slice(1) });
    }
  }
  return files;
}

async function procStartTimes(pids) {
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

async function psStartTimes(pids) {
  if (!pids.length) return new Map();
  const { stdout } = await run('/bin/ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')], {
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 1500,
  }).catch(() => ({ stdout: '' }));
  const times = new Map();
  for (const line of stdout.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (match) times.set(Number(match[1]), Date.parse(match[2] + ' UTC') / 1000);
  }
  return times;
}

const usesProcClock = (identity) => process.platform === 'android' || Object.hasOwn(identity, 'proc_start_ticks');
const identityStart = (identity) => Object.hasOwn(identity, 'proc_start_ticks') ? identity.proc_start_ticks : identity.started_at_ticks;
const validStart = (ticks) => Number.isSafeInteger(ticks) && ticks > 0;

export function sameProcessFingerprint(first, second) {
  return Boolean(first && second && first.pid === second.pid && validStart(identityStart(first))
    && usesProcClock(first) === usesProcClock(second) && identityStart(first) === identityStart(second));
}

async function matchingProcesses(identities) {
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

async function liveRollouts(agents, rootsForProcess, interactiveOnly = false) {
  const candidates = agents.filter(({ process }) => Number.isInteger(process?.pid) && process.pid > 0
    && Number.isSafeInteger(process.started_at_ticks) && process.started_at_ticks > 0);
  const rollouts = new Map();
  if (!candidates.length) return rollouts;
  const pids = [...new Set(candidates.map(({ process }) => process.pid))];
  const files = await openHistoryFiles(pids, (name) => rolloutPattern.test(basename(name)));
  const observed = pids.filter((pid) => files.get(pid).length);
  if (!observed.length) return rollouts;
  // Compare the native Unix process fingerprint before trusting its descriptors.
  const live = await matchingProcesses(candidates.filter(({ process }) => files.get(process.pid).length).map(({ process }) => process));
  for (const agent of candidates) {
    const { pid } = agent.process;
    if (!live.has(agent.process)) continue;
    const roots = await rootsForProcess(pid);
    const hint = agent.hook_session_id;
    const matches = new Map();
    for (const name of new Set(files.get(pid).map(({ name }) => name))) {
      const id = basename(name).match(rolloutPattern)?.[1];
      if (!hasThread(id) || (hint && !hasThread(hint) && (hint.length < 29 || !id.startsWith(hint)))) continue;
      const filename = await realpath(name).catch(() => null);
      if (!filename || !roots.some((root) => root && filename.startsWith(root + sep))) continue;
      const file = await open(filename, 'r').catch(() => null);
      if (!file) continue;
      try {
        const meta = await rolloutMetadata(file);
        const primary = primaryRollout(meta);
        if (meta?.id === id && (!interactiveOnly || primary && traeThreadMatches(meta, id))) {
          matches.set(id, { id, filename, primary, hint, paginated: traePaginated(meta) });
        }
      } catch {
        // The process can replace or close the rollout during observation.
      } finally { await file.close(); }
    }
    const match = matches.get(hint) || (matches.size === 1 ? matches.values().next().value : null);
    if (match) rollouts.set(agent.instance_id, match);
  }
  return rollouts;
}

export async function processEnvironment(pid, defaults = process.env) {
  const environment = process.platform === 'linux'
    ? await readFile('/proc/' + pid + '/environ', 'utf8').catch(() => null) : null;
  if (environment === null) return (name) => defaults[name];
  const variables = environment.split('\0');
  return (name) => variables.find((entry) => entry.startsWith(name + '='))?.slice(name.length + 1);
}

async function claudeTranscriptMatches(file, id) {
  const head = Buffer.alloc(64 * 1024);
  const { bytesRead } = await file.read(head, 0, head.length, 0);
  const bytes = head.subarray(0, bytesRead);
  const end = bytes.lastIndexOf(10);
  if (end < 0) return false;
  return bytes.subarray(0, end).toString('utf8').split('\n').some((line) => decode(line)?.sessionId === id);
}

async function historyFileMatches(file, id, format) {
  if (format === 'claude') return claudeTranscriptMatches(file, id);
  const meta = await rolloutMetadata(file);
  return format === 'trae' ? traeThreadMatches(meta, id) && !traePaginated(meta) : meta?.id === id;
}

async function claudeTranscriptPath(root, project, id) {
  const filename = join(root, project, id + '.jsonl');
  if (await realpath(filename).catch(() => null) !== filename) return null;
  return (await stat(filename).catch(() => null))?.isFile() ? filename : null;
}

function claudeRecord(row, id) {
  if (row?.sessionId !== id || row.isSidechain || row.isMeta || row.isCompactSummary) return null;
  if (row.type === 'system' && row.subtype === 'turn_duration') {
    return { type: 'event_msg', timestamp: row.timestamp, payload: { type: 'turn_completed', duration_ms: row.durationMs } };
  }
  const role = row.type;
  if (!['user', 'assistant'].includes(role) || row.message?.role !== role) return null;
  const value = row.message.content;
  const blocks = typeof value === 'string' ? [{ type: 'text', text: value }] : value;
  if (!Array.isArray(blocks)) return null;
  const content = blocks.flatMap((part) => {
    if (part?.type === 'text' && typeof part.text === 'string'
        && (role !== 'user' || !/^\s*<(?:local-command-caveat|local-command-stdout|local-command-stderr|command-name)\b/.test(part.text))) {
      return [{ type: role === 'user' ? 'input_text' : 'output_text', text: part.text }];
    }
    const src = part?.source;
    if (role === 'user' && part?.type === 'image' && src?.type === 'base64'
        && /^image\/(?:png|jpeg|gif|webp)$/.test(src.media_type) && typeof src.data === 'string'
        && src.data.length <= Math.ceil(maxHistoryImage / 3) * 4) {
      return [{ type: 'input_image', image_url: `data:${src.media_type};base64,${src.data}` }];
    }
    return [];
  });
  const pasted = Array.isArray(row.imagePasteIds) ? row.imagePasteIds : [];
  const imagePlaceholderIds = pasted.every((index) => Number.isSafeInteger(index) && index > 0)
    && pasted.length === content.filter(({ type }) => type === 'input_image').length ? pasted : [];
  return { type: 'response_item', timestamp: row.timestamp, payload: { type: 'message', role, content, imagePlaceholderIds } };
}

export async function activeTraeRollouts(agents, { profiles = {}, env = process.env, writerLockHeld } = {}) {
  const rollouts = await liveRollouts(agents, async (pid) => {
    const profile = profiles[pid];
    const get = profile ? (name) => profile[name] : await processEnvironment(pid, env);
    const cli = get('TRAECLI_HOME');
    const base = get('TRAE_HOME');
    const home = get('HOME');
    const root = cli && isAbsolute(cli) ? cli : join(base && isAbsolute(base) ? base
      : join(home && isAbsolute(home) ? home : homedir(), '.trae'), 'cli');
    // Launchers may set TRAECLI_HOME to either the CLI directory or the profile root.
    return Promise.all(['sessions', 'cli/sessions'].map((name) => realpath(join(root, name)).catch(() => null)));
  }, true);
  const matches = await Promise.all(agents.map(async ({ instance_id, process }) => {
    const rollout = rollouts.get(instance_id);
    if (!rollout || hasThread(rollout.hint) && rollout.id !== rollout.hint) return;
    if (!rollout.paginated) return [instance_id, { ...rollout, format: 'trae' }];
    const binding = await bindTraeCanonical(rollout, process, writerLockHeld).catch(() => null);
    if (binding) return [instance_id, { ...rollout, format: 'trae-canonical', binding }];
  }));
  return new Map(matches.filter(Boolean));
}

const traeDatabase = /^thread_history_\d+\.sqlite$/;
const sameFile = (info, identity) => info?.isFile() && info.dev === identity?.dev && info.ino === identity?.ino;
const fileIdentity = ({ dev, ino }) => ({ dev, ino });
const fileStat = (name) => stat(name).catch(() => null);

function traeRolloutDirectory(filename, id) {
  if (typeof filename !== 'string' || !isAbsolute(filename) || basename(filename).match(rolloutPattern)?.[1] !== id) return;
  const boundary = filename.lastIndexOf(sep + 'sessions' + sep);
  if (boundary > 0) return filename.slice(0, boundary);
}

async function traeProjection(directory, id) {
  const entries = await readdir(directory, { withFileTypes: true });
  let match;
  for (const entry of entries) {
    if (!entry.isFile() || !traeDatabase.test(entry.name)) continue;
    const name = join(directory, entry.name);
    const before = await fileStat(name);
    if (await realpath(name).catch(() => null) !== name
        || !await hasTraeProjection(name, id).catch(() => false)
        || !sameFile(await fileStat(name), before)) continue;
    if (match) return;
    match = { database: name, databaseIdentity: fileIdentity(before) };
  }
  return match;
}

function canonicalSource(id, filename, rolloutIdentity, { database, databaseIdentity }) {
  return { id, filename, format: 'trae-canonical', rolloutIdentity, database, databaseIdentity };
}

async function verifyTraeFiles({ filename, rolloutIdentity, database, databaseIdentity }, rolloutFile) {
  const [rollout, projection] = await Promise.all([fileStat(filename), fileStat(database)]);
  return sameFile(rollout, rolloutIdentity) && sameFile(projection, databaseIdentity)
    && (!rolloutFile || sameFile(await rolloutFile.stat(), rolloutIdentity));
}

// A registered rollout already belongs to a previously observed direction
// member. Read its actual header before upgrading an older index entry.
export async function archivedTraeSource(id, source) {
  if (!source || source.id !== id || !['trae', 'trae-canonical'].includes(source.format)) return;
  const directory = traeRolloutDirectory(source.filename, id);
  if (!directory || await realpath(source.filename).catch(() => null) !== source.filename) return;
  const file = await open(source.filename, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const [meta, info] = await Promise.all([rolloutMetadata(file), file.stat()]);
    if (!info.isFile() || !primaryRollout(meta) || !traeThreadMatches(meta, id)) return;
    if (!traePaginated(meta)) return source.format === 'trae' ? source : undefined;
    let record;
    if (source.format === 'trae-canonical') {
      const database = source.database;
      if (typeof database !== 'string' || !traeDatabase.test(basename(database))
          || join(directory, basename(database)) !== database
          || await realpath(database).catch(() => null) !== database) return;
      record = source;
    } else {
      const projection = await traeProjection(directory, id);
      if (!projection) return;
      record = canonicalSource(id, source.filename, fileIdentity(info), projection);
    }
    if (!await verifyTraeFiles(record, file)) return;
    return { ...record, binding: { id, database: record.database, verify: () => verifyTraeFiles(record) } };
  } finally { await file.close(); }
}

async function bindTraeCanonical({ id, filename }, identity, writerLockHeld) {
  const linux = process.platform === 'linux';
  const darwin = process.platform === 'darwin';
  const start = linux && (await procStartTimes([identity.pid])).get(identity.pid);
  if ((linux && !start) || !await sameProcess(identity)) return;
  const directory = traeRolloutDirectory(filename, id);
  if (!directory) return;
  const writerLock = join(directory, 'thread-writer-locks', id + '.lock');
  const isDatabase = (name) => traeDatabase.test(basename(name)) && join(directory, basename(name)) === name;
  const accept = (name) => name === filename || name === writerLock || isDatabase(name);
  const inspect = async () => (await openHistoryFiles([identity.pid], accept)).get(identity.pid);
  const descriptors = await inspect();
  const databases = new Set(descriptors.map(({ name }) => name).filter(isDatabase));
  if (databases.size > 1 || !descriptors.some(({ name }) => name === filename)) return;
  const holdsFile = async (entries, name, info) => {
    const handles = entries.filter((entry) => entry.name === name);
    if (!linux) return handles.some((entry) => entry.dev === info.dev && entry.ino === info.ino);
    const opened = await Promise.all(handles.map(({ fd }) => fileStat(fd)));
    return opened.some((entry) => sameFile(entry, info));
  };
  // Trae releases the SQLite descriptor while idle and retains its per-thread writer lock.
  const holdsWriterLock = async (current) => {
    if ((!linux && !(darwin && writerLockHeld)) || await realpath(writerLock).catch(() => null) !== writerLock) return false;
    const info = await fileStat(writerLock);
    if (!info?.isFile()) return false;
    if (darwin) {
      if (!await holdsFile(current, writerLock, info) || !await writerLockHeld(writerLock, info)) return false;
      // Darwin does not report flock ownership. Check all holders of this
      // exact inode between exclusive-lock observations.
      const { stdout } = await run('/usr/sbin/lsof', ['-nP', '-t', writerLock], {
        timeout: 2000, maxBuffer: 64 * 1024,
      }).catch(() => ({ stdout: '' }));
      return stdout.trim() === String(identity.pid) && await writerLockHeld(writerLock, info);
    }
    for (const { fd, name } of current) {
      if (name !== writerLock || !sameFile(await fileStat(fd), info)) continue;
      const fdInfo = await readFile(join('/proc', String(identity.pid), 'fdinfo', basename(fd)), 'utf8').catch(() => '');
      const locks = fdInfo.matchAll(/^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+\S+:(\d+)\s+0\s+EOF$/gm);
      for (const [, pid, inode] of locks) {
        if (Number(pid) === identity.pid && Number(inode) === info.ino) return true;
      }
    }
    return false;
  };
  let projection;
  if (databases.size) {
    const [database] = databases;
    const info = await fileStat(database);
    if (!info?.isFile() || await realpath(database).catch(() => null) !== database) return;
    projection = { database, databaseIdentity: fileIdentity(info) };
  } else if (await holdsWriterLock(descriptors)) {
    projection = await traeProjection(directory, id);
  }
  if (!projection) return;

  const file = await open(filename, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const [meta, info] = await Promise.all([rolloutMetadata(file), file.stat()]);
    if (!info.isFile() || !primaryRollout(meta) || !traeThreadMatches(meta, id) || !traePaginated(meta)) return;
    const record = canonicalSource(id, filename, fileIdentity(info), projection);
    const { database, databaseIdentity, rolloutIdentity } = record;
    const verify = async (rolloutFile) => {
      if (!await verifyTraeFiles(record, rolloutFile)) return false;
      const current = linux ? descriptors : await inspect();
      if (!await holdsFile(current, filename, rolloutIdentity)) return false;
      if (!await holdsFile(current, database, databaseIdentity) && !await holdsWriterLock(current)) return false;
      return linux ? (await procStartTimes([identity.pid])).get(identity.pid) === start : sameProcess(identity);
    };
    if (await verify(file)) return { id, database, verify, archive: record };
  } finally { await file.close(); }
}

export function stripGoalContext(text) {
  let visible = text;
  for (let start; (start = visible.match(goalContext)); ) {
    const end = visible.indexOf(contextEnd, start[0].length);
    if (end < 0) break;
    visible = visible.slice(end + contextEnd.length);
  }
  return visible === text ? text : visible.replace(/^(?:[ \t]*\r?\n)+/, '');
}

const directionReportHeader = /^\[Workbench direction · Subagent report · (%\d+)\]\r?\n/;
const directionAssignmentHeader = /^\[Workbench direction · Expert assignment · (%\d+)\]\r?\n/;
const userAssignmentHeader = /^\[Workbench direction · User assignment\]\r?\n/;
const inboxAssignmentHeader = /^\[Workbench Inbox · 用户委派\](?:[ \t]+([^\r\n]*))?(?:\r?\n|$)/;
const inboxNoticeHeader = /^\[Workbench Inbox · ([^\]\r\n]+)\](?:[ \t]+([^\r\n]*))?(?:\r?\n|$)/;
const directionNoticeHeader = /^\[Workbench direction · Expert (assignment update|scope update|review|note) · (%\d+)\](?:[ \t]+([^\r\n]*))?(?:\r?\n|$)/;
const terminalNoticeHeader = /^\[Workbench direction · 全屏 TUI 切换回执\]\r?\n/;
const workspaceNoticeHeader = /^\[Workbench (跨方向依赖 · [^\]\r\n]+|#[1-9]\d* \/ [^\]\r\n]+)\](?:[ \t]+([^\r\n]*))?(?:\r?\n|$)/;
const confirmationNotice = /^\[Workbench confirmation · Resolved · ([0-9a-f-]+)\]\r?\n([^\r\n]+)\r?\n\r?\nQuestion: ([\s\S]+?)\r?\n\r?\nAnswer: ([\s\S]+?)\r?\n\r?\nApply this answer to the existing work\. If this confirmation ID was already handled, do not repeat the action\.[ \t\r\n]*$/;
const handoffHeader = /^You are taking over an in-progress coding task from another coding agent\.\r?\n(?:[^\r\n]+\r?\n){5}\r?\n\[workbench context\]\r?\nsource_session: ([^\r\n]*)\r?\nsource_window: ([^\r\n]*)\r?\nsource_pane: %\d+\r?\n(?:[^\r\n]+\r?\n){8}\r?\n\[agent handoff\]\r?\n/;
const kanbanNoticeHeader = /^\[Workbench Task · ([1-9]\d*) · revision ([1-9]\d*)\]\r?\n([^\r\n]+)\r?\n\r?\n/;
const kanbanAssignmentFooter = /\r?\n\r?\nRead this card with tmux-agent-workbench kanban show ([1-9]\d*)\. Update it with your current revision\. If you already acted on this notification, do not repeat the action\.[ \t\r\n]*$/;
const kanbanUpdateFooter = /\r?\n\r?\nView this card with tmux-agent-workbench kanban show ([1-9]\d*)\. Do not reply or update the card just to acknowledge this notice\.[ \t\r\n]*$/;
const kanbanRetirementBody = /^The Owner accepted the result and asked you to reflect and end your Executor session\.\r?\nRecord lessons and unresolved follow-up with tmux-agent-workbench kanban retire ([1-9]\d*) --revision ([1-9]\d*) --note 'Reflection'\. Once it succeeds, end your session\. If you already acted on this notification, do not repeat the action\.[ \t\r\n]*$/;
const directionReportMetadata = /^\[Workbench report metadata\] ([^\r\n]+)\r?\n/;
const directionStatusHeader = /^\[Workbench direction · subagent updates\]\r?\n([^\r\n]+)(?:\r?\nUse direction status for the live roster\.[^\r\n]*)?$/;
// Compatibility with earlier plain-text watcher messages.
const legacyWatchHeader = /^\[自动巡检 (watch-[a-z0-9-]{1,64})\](?:[ \t]+|\r?\n)/i;
const bracketHeader = /^\[([^\[\]\r\n]{1,160})\][ \t]*\r?\n/;
const directionStates = new Set(['unknown', 'idle', 'working', 'blocked', 'done']);
const agentMessageHeader = '[Workbench message] ';
const taskMessageTypes = new Set(['task.assigned', 'task.updated', 'task.retirement-requested']);
const senderRoles = new Set(['inbox', 'owner', 'executor', 'agent', 'operator']);

function parseMetadata(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function reportTitle(title) {
  if (typeof title !== 'string') return undefined;
  return [...title.replace(/\p{Cc}/gu, ' ').trim()].slice(0, 160).join('') || undefined;
}

function agentMessage(message, thread) {
  const line = message.text.indexOf('\n', agentMessageHeader.length);
  if (line < 0) return message;
  const header = parseMetadata(message.text.slice(agentMessageHeader.length, line));
  const text = message.text.slice(line + 1);
  if (header?.version !== 1 || !hasThread(header.recipient?.thread)
      || (thread && thread !== header.recipient.thread)
      || !senderRoles.has(header.sender?.role) || !text.trim()) return message;
  const { id: messageId, type, sender, recipient } = header;
  const metadata = { messageId, type };
  const project = (workbench) => ({ ...message, role: 'workbench', text, workbench: { ...metadata, ...workbench } });

  if (type === 'confirmation.resolved') {
    const { confirmation: id, question } = header;
    const title = reportTitle(header.title);
    return hasThread(id) && messageId === `${id}:${recipient.thread}` && title
      && typeof question === 'string' && question.trim()
      ? project({ kind: 'confirmation', id, title, question }) : message;
  }
  if (!hasThread(messageId)) return message;
  if (taskMessageTypes.has(type)) {
    const { id, revision, title: rawTitle } = header.task || {};
    const title = reportTitle(rawTitle);
    return Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(revision) && revision > 0 && title
      ? project({ kind: 'task', id, revision, title }) : message;
  }
  if (type !== 'direction.assigned' && type !== 'direction.reported') return message;
  if (typeof sender.pane !== 'string' || !/^%\d+$/.test(sender.pane)
      || !hasThread(sender.direction) || sender.direction !== recipient.direction
      || sender.role !== (type === 'direction.assigned' ? 'owner' : 'executor')) return message;
  return project({
    kind: type === 'direction.assigned' ? 'assignment' : 'report',
    pane: sender.pane, title: reportTitle(sender.title),
    ...(hasThread(sender.thread) && { senderThread: sender.thread }),
  });
}

function bracketedNotice(message) {
  const watch = legacyWatchHeader.exec(message.text);
  if (watch) {
    const title = watch[1];
    const lines = message.text.slice(watch[0].length).trim().split(/\r?\n/);
    if (lines.at(-1) === '通知编号 ' + title) lines.pop();
    const text = lines.join('\n').trimEnd();
    if (text) return { ...message, role: 'workbench', text, workbench: { kind: 'watch', title } };
    return message;
  }
  const header = bracketHeader.exec(message.text);
  const title = header && reportTitle(header[1]);
  if (!title || /^Workbench (?:Task|confirmation|quote)(?: |$)/.test(title)) return message;
  const headerLength = header[0].length;
  return message.text.slice(headerLength).trim()
    ? { ...message, workbench: { kind: 'bracketNotice', title, headerLength } }
    : message;
}

export function workbenchHistoryMessages(messages, { thread } = {}) {
  const titles = new Map();
  return messages.map((message) => {
    if (message.role !== 'user' || message.images || typeof message.text !== 'string') return message;
    if (message.text.startsWith(agentMessageHeader)) return agentMessage(message, thread);
    const task = kanbanNoticeHeader.exec(message.text);
    if (task) {
      const id = Number(task[1]);
      const revision = Number(task[2]);
      const title = task[3].trim();
      const body = message.text.slice(task[0].length);
      const footer = kanbanUpdateFooter.exec(body) || kanbanAssignmentFooter.exec(body);
      const retirement = kanbanRetirementBody.exec(body);
      let text;
      if (footer?.[1] === task[1]) text = body.slice(0, footer.index).trim();
      else if (retirement?.[1] === task[1] && retirement[2] === task[2]) text = body.trim();
      if (!title || !text || !Number.isSafeInteger(id) || !Number.isSafeInteger(revision)) return message;
      return { ...message, role: 'workbench', text, workbench: { kind: 'task', id, revision, title } };
    }
    const inbox = message.text.match(inboxAssignmentHeader);
    if (inbox) {
      const body = message.text.slice(inbox[0].length);
      const text = [inbox[1]?.trim(), body].filter((part) => part?.trim()).join('\n\n');
      if (!text) return message;
      return { ...message, role: 'workbench', text, workbench: { kind: 'assignment', title: 'Inbox', source: 'inbox' } };
    }
    const confirmation = message.text.match(confirmationNotice);
    if (confirmation) {
      const [, id, rawTitle, question, answer] = confirmation;
      const title = reportTitle(rawTitle);
      if (!hasThread(id) || !title || !question.trim() || !answer.trim()) return message;
      return { ...message, role: 'workbench', text: answer, workbench: { kind: 'confirmation', id, title, question } };
    }
    const assignment = message.text.match(directionAssignmentHeader);
    if (assignment) {
      const text = message.text.slice(assignment[0].length);
      if (!text.trim()) return message;
      return { ...message, role: 'workbench', text, workbench: { kind: 'assignment', pane: assignment[1] } };
    }
    const userAssignment = message.text.match(userAssignmentHeader);
    if (userAssignment) {
      const text = message.text.slice(userAssignment[0].length);
      if (!text.trim()) return message;
      return { ...message, role: 'workbench', text, workbench: { kind: 'assignment', source: 'user' } };
    }
    const directionNotice = message.text.match(directionNoticeHeader);
    if (directionNotice) {
      const [, type, pane, subject] = directionNotice;
      const text = [subject, message.text.slice(directionNotice[0].length)].filter((part) => part?.trim()).join('\n\n');
      if (!text) return message;
      return { ...message, role: 'workbench', text, workbench: { kind: 'directionNotice', type, pane } };
    }
    for (const [header, kind] of [[inboxNoticeHeader, 'inbox'], [workspaceNoticeHeader, 'workspaceNotice'],
      [terminalNoticeHeader, 'terminalNotice'], [handoffHeader, 'handoff']]) {
      const notice = message.text.match(header);
      if (!notice) continue;
      const title = kind === 'handoff' ? reportTitle(notice[2] || notice[1]) : reportTitle(notice[1]);
      const subject = kind === 'handoff' ? '' : notice[2];
      const text = [subject, message.text.slice(notice[0].length)].filter((part) => part?.trim()).join('\n\n');
      if (!text) return message;
      return { ...message, role: 'workbench', text, workbench: { kind, ...(title && { title }) } };
    }
    const report = message.text.match(directionReportHeader);
    if (report) {
      const pane = report[1];
      const body = message.text.slice(report[0].length);
      const metadata = body.match(directionReportMetadata);
      const recordedTitle = metadata && reportTitle(parseMetadata(metadata[1])?.title);
      const text = recordedTitle ? body.slice(metadata[0].length) : body;
      if (!text.trim()) return message;
      if (recordedTitle) titles.set(pane, recordedTitle);
      return { ...message, role: 'workbench', text, workbench: { kind: 'report', pane, title: titles.get(pane) } };
    }
    const status = message.text.match(directionStatusHeader);
    if (!status) return bracketedNotice(message);
    const rows = parseMetadata(status[1]);
    if (!Array.isArray(rows) || !rows.length || rows.some((row) => typeof row?.pane !== 'string'
      || !/^%\d+$/.test(row.pane) || !directionStates.has(row.state))) return message;
    const members = rows.map(({ pane, state, title, blockedReason }) => {
      title = reportTitle(title);
      if (title) titles.set(pane, title);
      return { pane, state, title, ...(state === 'blocked' && blockedReason === 'hook_review' && { blockedReason }) };
    });
    return { ...message, role: 'workbench', text: '', workbench: { kind: 'status', members } };
  });
}

function inlineImage(url) {
  return url.length <= Math.ceil(maxHistoryImage / 3) * 4 + 64 && imageData.test(url);
}

function imageItems(content, format) {
  if (content?.role !== 'user' || !Array.isArray(content.content)) return [];
  return content.content.filter((part) => part?.type === 'input_image' && typeof part.image_url === 'string'
    && (inlineImage(part.image_url) || format === 'trae' && part.image_url.length > 0 && part.image_url.length <= 4096
      && !/^data:/i.test(part.image_url)));
}

function userContentKinds(content, parts) {
  const kinds = content.internal_chat_message_metadata_passthrough?.content_item_kinds;
  return content.role === 'user' && Array.isArray(kinds) && kinds.length === parts.length ? kinds : [];
}

function selectedSkill(text) {
  if (typeof text !== 'string') return null;
  const clean = text.trimEnd();
  const header = selectedSkillHeader.exec(clean);
  const name = header?.[1].trim();
  if (!name || !clean.endsWith(selectedSkillEnd) || /\p{Cc}/u.test(name)) return null;
  return { name, start: header[0].length, end: clean.length - selectedSkillEnd.length };
}

function visibleMessage(row, format, includeSkills) {
  const content = row?.payload;
  if (row?.type !== 'response_item' || content?.type !== 'message'
      || !['user', 'assistant'].includes(content.role)) return null;
  const images = imageItems(content, format).length;
  const parts = Array.isArray(content.content) ? content.content : [];
  // Codex records selected skill instructions as user content. Use its
  // per-part provenance so a user-pasted <skill> example stays visible.
  const userKinds = userContentKinds(content, parts);
  const skills = includeSkills && parts.flatMap((part, index) => {
    const skill = userKinds[index] === selectedSkillKind && selectedSkill(part?.text);
    return skill ? [{ name: skill.name, index }] : [];
  });
  const text = parts
    .filter((part, index) => userKinds[index] !== selectedSkillKind
      && (format !== 'trae' || !userKinds.length || userKinds[index] === 'user.text')
      && ['input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string')
    .map((part) => content.role === 'user' ? stripGoalContext(part.text) : part.text)
    .filter((part) => !/^# AGENTS\.md instructions\b|^<environment_context>|^<permissions instructions>/.test(part))
    .filter((part) => !images || !/^(?:<image(?: name=.+)?>|<\/image>)$/.test(part))
    .join('\n').replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, '');
  if (!text.trim() && !images) return skills?.length ? { role: 'skill', skills } : null;
  return { role: content.role, text: text.slice(0, 32_000), time: row.timestamp,
    phase: content.phase, ...(images && { images }), ...(skills?.length && { skills }),
    ...(images && format === 'claude' && { imagePlaceholderIds: content.imagePlaceholderIds }) };
}

function archivedCaption(text, count) {
  for (let index = 1; index <= count; index++) {
    const label = `[Image #${index}]`;
    if (!text.startsWith(label)) return null;
    text = text.slice(label.length).replace(/^ /, '');
  }
  return text.trim();
}

function promptImageReceipt(text, images, time, paths) {
  return { time, caption: hash(text.trim()), images: images.map(({ bytes }) => bytes.toString('base64')),
    ...(paths && { paths }) };
}

async function saveImageReceipt(path, receipt) {
  const temporary = path + '.' + secret();
  try {
    await writeFile(temporary, JSON.stringify(receipt), { mode: 0o600, flag: 'wx' });
    try {
      await link(temporary, path);
    } catch (error) {
      if (!['EACCES', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(error.code)) throw error;
      // Android's app-private filesystems can deny hard links. COPYFILE_EXCL
      // keeps the no-overwrite behavior for that platform fallback.
      await copyFile(temporary, path, fsConstants.COPYFILE_EXCL);
    }
  } finally { await unlink(temporary).catch(() => {}); }
  return () => unlink(path).catch(() => {});
}

async function isFirstPrompt(file, start, offset) {
  const length = offset - start + 1;
  if (length < 1 || length > maxRead) return false;
  const bytes = Buffer.alloc(length);
  const { bytesRead } = await file.read(bytes, 0, length, start - 1);
  if (bytesRead !== length || bytes[0] !== 10 || bytes.at(-1) !== 10) return false;
  // Trae also writes generated context as role:user. Its user_message event
  // distinguishes a submitted prompt from that context.
  return !bytes.toString('utf8').split('\n').some((line) => {
    const row = decode(line);
    return row?.type === 'event_msg' && row.payload?.type === 'user_message'
      || row?.type === 'response_item' && imageItems(row.payload, 'trae').length > 0;
  });
}

function turnEvent(row, offset, withCompletedReply) {
  if (row?.type !== 'event_msg') return null;
  const { type, turn_id: id, root_turn_id: root, reason } = row.payload || {};
  if (root && id && root !== id) return null;
  let state;
  if (type === 'task_started' || type === 'turn_started') state = 'running';
  else if (type === 'turn_aborted' && (reason == null || reason === 'interrupted')) state = 'stopped';
  else if (type === 'task_complete' || type === 'turn_completed' || type === 'turn_aborted') state = 'finished';
  else return null;
  const reply = row.payload?.last_agent_message;
  const completedReply = withCompletedReply && ['task_complete', 'turn_completed'].includes(type)
    && typeof reply === 'string' && { text: reply, time: row.timestamp };
  const timed = state === 'stopped' || (type === 'task_complete' || type === 'turn_completed') && !row.payload.error;
  const timing = timed && turnTiming(row, offset);
  return { offset, state, ...(hasThread(id) && { id }), ...(completedReply && { completedReply }), ...(timing && { timing }) };
}

function turnTiming(row, id) {
  const { started_at: started, completed_at: completed, duration_ms: recorded } = row.payload;
  const epochSeconds = (value) => Number.isSafeInteger(value) && value > 0 && value <= 8.64e12;
  const hasCompletionTime = epochSeconds(completed);
  const time = hasCompletionTime ? completed * 1_000 : Date.parse(typeof row.timestamp === 'string' ? row.timestamp : '');
  let durationMs;
  if (Number.isSafeInteger(recorded) && recorded >= 0) durationMs = recorded;
  else if (hasCompletionTime && epochSeconds(started) && completed >= started) durationMs = (completed - started) * 1_000;
  if (!Number.isFinite(time) && durationMs === undefined) return null;
  return { id, ...(Number.isFinite(time) && { time }), ...(durationMs !== undefined && { durationMs }) };
}

function rolloutTurnId(payload) {
  return payload?.internal_chat_message_metadata_passthrough?.turn_id || payload?.root_turn_id || payload?.turn_id;
}

function inboxBackgroundTurns(bytes) {
  if (!bytes.includes('<codex_delegation>')) return new Set();
  const turns = new Map();
  let current;
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!/task_started|turn_started|user_message|send_message_to_thread|"user"/.test(line)) continue;
    const row = decode(line);
    const item = row?.payload;
    if (!item) continue;
    if (row.type === 'event_msg' && ['task_started', 'turn_started'].includes(item.type)
        && hasThread(item.turn_id) && rolloutTurnId(item) === item.turn_id) {
      current = { id: item.turn_id, user: false, delegated: false };
      turns.set(current.id, current);
    }
    if (!current) continue;
    const turn = rolloutTurnId(item);
    if (turn && turn !== current.id) continue;
    if (row.type === 'event_msg' && item.type === 'user_message'
        || row.type === 'response_item' && item.type === 'message' && item.role === 'user') {
      current.user = true;
    } else if (row.type === 'response_item' && item.type === 'function_call_output'
        && item.namespace === 'codex_tui' && item.name === 'send_message_to_thread'
        && turn === current.id && typeof item.output === 'string'
        && item.output.startsWith('<codex_delegation>\n') && item.output.endsWith('\n</codex_delegation>')) {
      current.delegated = true;
    }
  }
  return new Set([...turns.values()].filter(({ delegated, user }) => delegated && !user).map(({ id }) => id));
}

export class History {
  filenames = new Map();
  #missingHints = new Map();
  #settings = new Map();
  #claudeFiles = new Map();

  constructor(codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'), attachmentRoot = join(workbenchState, 'history-images')) {
    this.root = codexHome;
    this.attachmentRoot = attachmentRoot;
  }

  async rememberImagePrompt(id, filename, offset, text, images, time, paths) {
    return this.#writePromptImages(id, filename, offset, promptImageReceipt(text, images, time, paths));
  }

  async #writePromptImages(id, filename, offset, receipt) {
    if (!hasThread(id) || !Number.isSafeInteger(offset) || offset < 1) return;
    const { ino, dev } = await stat(filename);
    const directory = join(this.attachmentRoot, id);
    const target = join(directory, offset + '.json');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stored = { ...receipt, ino, dev };
    return saveImageReceipt(target, stored);
  }

  async rememberFirstImagePrompt(key, text, images, time, paths) {
    const directory = join(this.attachmentRoot, 'first');
    const path = join(directory, hash(key) + '.json');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const old = await stat(path).catch(() => null);
    if (old && time - old.mtimeMs > 120_000) await unlink(path).catch(() => {});
    return saveImageReceipt(path, promptImageReceipt(text, images, time, paths));
  }

  async bindFirstImagePrompt(key, id, filename, binding) {
    const path = join(this.attachmentRoot, 'first', hash(key) + '.json');
    const receipt = decode(await readFile(path).catch(() => Buffer.alloc(0)));
    if (!receipt) return;
    const file = await open(filename, 'r');
    try {
      const header = await rolloutHeader(file);
      if (header?.metadata?.id !== id) return;
      if (binding && (!receipt.paths || !await binding.verify(file))) return;
      try {
        await this.#writePromptImages(id, filename, binding ? 1 : header.offset, receipt);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      await unlink(path).catch(() => {});
    } finally { await file.close(); }
  }

  async #promptImages(file, id, message, count, offsets, identity) {
    const start = offsets.find((before) => before <= message.id);
    const stored = await this.#imageReceipt(id, message, count, start, identity);
    if (stored && await isFirstPrompt(file, start, message.id)) return stored.images;
  }

  async #imageReceipt(id, message, count, start, identity) {
    if (!start || !identity) return;
    const caption = archivedCaption(message.text, count);
    const time = Date.parse(message.time);
    if (caption === null || !Number.isFinite(time)) return;
    const stored = decode(await readFile(join(this.attachmentRoot, id, start + '.json')).catch(() => Buffer.alloc(0)));
    if (!Array.isArray(stored?.images) || stored.images.length !== count || stored.ino !== identity.ino || stored.dev !== identity.dev
        || stored.caption !== hash(caption) || !Number.isFinite(stored.time) || time < stored.time - 1000 || time - stored.time > 120_000) return;
    return stored;
  }

  #canonicalImages(id, filename) {
    let evidence;
    return async (message, paths) => {
      evidence ??= Promise.all([this.#promptImageOffsets(id), fileStat(filename)]);
      const [offsets, identity] = await evidence;
      const start = offsets.find((before) => before <= message.id);
      const stored = await this.#imageReceipt(id, message, paths.length, start, identity);
      // Only saved Workbench bytes are served. The native paths are compared
      // with the send receipt and are never opened by the history reader.
      if (stored?.paths?.length === paths.length && paths.every((path, index) => path === stored.paths[index])) return stored.images;
    };
  }

  async #promptImageOffsets(id) {
    if (!hasThread(id)) return [];
    const entries = await readdir(join(this.attachmentRoot, id)).catch(() => []);
    return entries.filter((name) => /^[1-9]\d*\.json$/.test(name)).map((name) => Number(name.slice(0, -5)))
      .filter(Number.isSafeInteger).sort((a, b) => b - a);
  }

  remember(id, filename) {
    this.filenames.set(id, filename);
    this.#missingHints.delete(id);
    if (this.filenames.size > 100) this.filenames.delete(this.filenames.keys().next().value);
  }

  async activeThreads(agents) {
    const threads = new Map();
    let roots;
    const rollouts = await liveRollouts(agents, () => roots ??= Promise.all(['sessions', 'archived_sessions']
      .map((name) => realpath(join(this.root, name)).catch(() => null))));
    for (const [agent, { id, filename, primary, hint }] of rollouts) {
      // An exact hook ID can exist before Codex writes that thread. Only
      // correct a missing ID using one verified, interactive CLI rollout.
      if (hasThread(hint) && id !== hint && (!primary || !await this.#missingHint(hint))) continue;
      this.remember(id, filename);
      threads.set(agent, id);
    }
    return threads;
  }

  async activeClaudeTranscripts(agents, env) {
    const eligible = agents.filter(({ hook_session_id, process }) => hasThread(hook_session_id)
      && Number.isInteger(process?.pid) && process.pid > 0 && Number.isSafeInteger(process.started_at_ticks));
    if (!eligible.length) return new Map();
    const live = await matchingProcesses(eligible.map(({ process }) => process));
    const projectListings = new Map();
    const matches = await Promise.all(eligible.map(async ({ instance_id, hook_session_id: id, process }) => {
      if (!live.has(process)) return;
      const get = await processEnvironment(process.pid, env);
      const configured = get('CLAUDE_CONFIG_DIR');
      const home = get('HOME');
      const config = configured && isAbsolute(configured) ? configured : join(home && isAbsolute(home) ? home : homedir(), '.claude');
      const root = await realpath(join(config, 'projects')).catch(() => null);
      if (!root) return;
      const key = root + '\0' + id;
      let project = this.#claudeFiles.get(key);
      let filename = project && await claudeTranscriptPath(root, project, id);
      if (filename) return [instance_id, { id, filename, format: 'claude' }];
      const cwd = process.platform === 'linux' ? await readlink('/proc/' + process.pid + '/cwd').catch(() => '') : '';
      if (cwd) {
        project = cwd.replace(/[^a-z0-9]/gi, '-');
        filename = await claudeTranscriptPath(root, project, id);
      }
      if (!filename) {
        let listing = projectListings.get(root);
        if (!listing) {
          listing = readdir(root, { withFileTypes: true }).catch(() => []);
          projectListings.set(root, listing);
        }
        const paths = (await listing).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
        for (const name of paths) {
          const found = await claudeTranscriptPath(root, name, id);
          if (!found) continue;
          if (filename) return; // An ambiguous fallback must never expose another project's transcript.
          filename = found;
          project = name;
        }
      }
      if (!filename) return;
      const file = await open(filename, 'r').catch(() => null);
      if (!file) return;
      try {
        if (!await claudeTranscriptMatches(file, id)) return;
      } catch { return; }
      finally { await file.close(); }
      this.#claudeFiles.set(key, project);
      if (this.#claudeFiles.size > 100) this.#claudeFiles.delete(this.#claudeFiles.keys().next().value);
      return [instance_id, { id, filename, format: 'claude' }];
    }));
    return new Map(matches.filter(Boolean));
  }

  async #missingHint(id) {
    if ((this.#missingHints.get(id) || 0) > Date.now()) return true;
    try {
      await this.locate(id);
      return false;
    } catch (error) {
      if (error.status !== 404) return false;
      this.#missingHints.set(id, Date.now() + 15_000);
      if (this.#missingHints.size > 100) this.#missingHints.delete(this.#missingHints.keys().next().value);
      return true;
    }
  }

  async locate(id) {
    if (!hasThread(id)) throw new Failure(409, 'The running agent has no verified Codex thread ID.');
    let filename = this.filenames.get(id);
    if (!filename) {
      const suffix = '-' + id + '.jsonl';
      filename = await findRollout(join(this.root, 'sessions'), suffix, 3)
        || await findRollout(join(this.root, 'archived_sessions'), suffix, 0);
      if (!filename) throw new Failure(404, 'Codex has not written history for this thread.');
      this.remember(id, filename);
    }
    return filename;
  }

  async endOffset(id, filename, binding) {
    if (binding) return readTraeCanonical(id, binding, { end: true });
    try {
      return (await stat(filename || await this.locate(id))).size;
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof Failure && error.status === 404) return 0;
      throw error;
    }
  }


  async latestSettings(id) {
    return (await this.#latestContext(id))?.settings ?? null;
  }

  async latestTraeSettings(source) {
    if (source?.format !== 'trae-canonical' || source.binding?.id !== source.id) return null;
    return (await this.#latestContext(source.id, source))?.settings ?? null;
  }

  async previewRoots(id) {
    return (await this.#latestContext(id))?.roots ?? [];
  }

  async #latestContext(id, source) {
    const key = source ? source.filename : id;
    const file = source ? await open(source.filename, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
      : await open(await this.locate(id), 'r');
    try {
      if (source && !await source.binding.verify(file)) return null;
      const { size, ino, mtimeMs } = await file.stat();
      const cached = this.#settings.get(key);
      if (cached?.ino === ino && cached.size === size && cached.mtimeMs === mtimeMs) return cached.value;
      const meta = await rolloutMetadata(file);
      if (source ? !traeThreadMatches(meta, id) : meta?.id !== id) return null;
      const start = Math.max(0, size - maxRead);
      const data = Buffer.alloc(size - start);
      const { bytesRead } = await file.read(data, 0, data.length, start);
      const bytes = data.subarray(0, bytesRead);
      const first = start ? bytes.indexOf(10) + 1 : 0;
      let context;
      for (let end = bytes.lastIndexOf(10); end >= first;) {
        const previous = end > 0 ? bytes.lastIndexOf(10, end - 1) : -1;
        const line = bytes.subarray(previous + 1, end);
        end = previous;
        if (previous + 1 < first) break;
        if (!line.includes('"thread_settings_applied"') && !line.includes('"turn_context"')) continue;
        const row = decode(line);
        if (row?.type === 'event_msg' && row.payload?.type === 'thread_settings_applied' && row.payload.thread_id === id
            && row.payload.thread_settings?.model) {
          context = row.payload.thread_settings;
          break;
        }
        if (!source && row?.type === 'turn_context' && row.payload?.model) {
          context = row.payload;
          break;
        }
      }
      let value = cached?.ino === ino && cached.size <= size ? cached.value : null;
      if (context || !value) {
        const runtimeRoots = context?.runtime_workspace_roots ?? meta.runtime_workspace_roots;
        const writableRoots = context?.sandbox_policy?.writable_roots;
        const paths = [meta.cwd, context?.cwd, ...(Array.isArray(runtimeRoots) ? runtimeRoots : []),
          ...(Array.isArray(writableRoots) ? writableRoots : [])];
        const roots = [...new Set(paths.filter((path) => typeof path === 'string' && isAbsolute(path)))];
        value = { settings: context ? codexRuntimeSettings(context) : null, roots };
      }
      if (source && !await source.binding.verify(file)) return null;
      this.#settings.set(key, { size, ino, mtimeMs, value });
      if (this.#settings.size > 64) this.#settings.delete(this.#settings.keys().next().value);
      return value;
    } finally {
      await file.close();
    }
  }

  async page(id, before, { withCompletedReply = false, filename, format, binding, hideInboxBackground = false, includeSkills = false } = {}) {
    if (format === 'trae-canonical') return readTraeCanonical(id, binding, { before, visibleMessage, sentImages: this.#canonicalImages(id, filename) });
    let file;
    try {
      file = await open(filename || await this.locate(id), 'r');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!filename) this.filenames.delete(id);
      throw new Failure(404, filename ? 'Agent history moved. Refresh to reopen it.' : 'Codex history moved. Refresh to reopen it.');
    }
    try {
      const matches = await historyFileMatches(file, id, format);
      if (!matches) {
        throw new Failure(409, filename ? 'Agent history does not match the running thread.' : 'Codex history does not match the running thread.');
      }

      const identity = await file.stat();
      const { size } = identity;
      const end = Number.isSafeInteger(before) && before > 0 ? Math.min(before, size) : size;
      const start = Math.max(0, end - maxRead);
      const block = Buffer.alloc(end - start);
      const { bytesRead } = await file.read(block, 0, block.length, start);
      const bytes = block.subarray(0, bytesRead);
      // A rollout may be in the middle of an append. Only parse complete records.
      let last = bytes.lastIndexOf(10);
      const first = start ? bytes.indexOf(10) + 1 : 0;
      const hidden = hideInboxBackground ? inboxBackgroundTurns(bytes.subarray(first, last + 1)) : null;
      const records = [];
      const stopped = [];
      const turnTimings = [];
      const detached = [];
      let turn;
      const tools = new HistoryTools(end === size && !before);
      while (last >= first) {
        const previous = last > 0 ? bytes.lastIndexOf(10, last - 1) : -1;
        const lineStart = previous + 1;
        if (lineStart < first) break;
        const entry = decode(bytes.subarray(lineStart, last));
        const row = format === 'claude' ? claudeRecord(entry, id) : entry;
        const offset = start + lineStart;
        const pastPage = records.length === 35;
        if (hidden?.has(rolloutTurnId(row?.payload))) {
          if (!pastPage && !turn) {
            const event = turnEvent(row, offset, false);
            if (event) {
              const { timing, ...lifecycle } = event;
              turn = lifecycle;
            }
          }
          last = previous;
          continue;
        }
        const message = visibleMessage(row, format, includeSkills);
        if (pastPage && message?.role === 'assistant') break;
        tools.observe(row, message, offset);
        if (pastPage && message) break;
        const event = turnEvent(row, offset, withCompletedReply && !turn);
        if (event && !pastPage) {
          const { timing, ...lifecycle } = event;
          turn ??= lifecycle;
          if (event.state === 'stopped') stopped.push(offset);
          if (timing) turnTimings.push(timing);
        }
        if (message) {
          records.push(Object.assign(message, { id: offset }));
          if (format === 'trae' && message.images && imageItems(row.payload, format).some((part) => !inlineImage(part.image_url))) detached.push(message);
        }
        last = previous;
      }
      if (records.length < 35) tools.finish();
      if (detached.length) {
        const offsets = await this.#promptImageOffsets(id);
        for (const message of detached) {
          if (!await this.#promptImages(file, id, message, message.images, offsets, identity)) message.imageFallback = true;
        }
      }
      // Advance even if a block contained only tool data or part of a large record.
      const blockBoundary = first && start + first < end ? start + first : start;
      const next = records.length === 35 ? records.at(-1).id : blockBoundary;
      const runningToolNames = tools.runningNames.reverse();
      return { messages: records.reverse(), before: next || null,
        ...(!before && turn && { turn }), ...(stopped.length && { stopped: stopped.reverse() }),
        ...(turnTimings.length && { turnTimings: turnTimings.reverse() }),
        ...(runningToolNames.length && { runningTools: runningToolNames.length, runningToolNames }) };
    } finally {
      await file.close();
    }
  }

  async image(id, message, index, filename, format, binding) {
    if (format === 'trae-canonical') return readTraeCanonical(id, binding, {
      image: { message, index }, visibleMessage, sentImages: this.#canonicalImages(id, filename),
    });
    const unavailable = () => new Failure(404, 'Image is unavailable.');
    if (!Number.isSafeInteger(message) || message < 1 || !Number.isSafeInteger(index) || index < 0) throw unavailable();
    const file = await open(filename || await this.locate(id), 'r');
    try {
      const matches = await historyFileMatches(file, id, format);
      if (!matches) throw unavailable();
      const identity = await file.stat();
      const entry = await rolloutRecord(file, message, identity.size);
      const row = format === 'claude' ? claudeRecord(entry, id) : entry;
      if (row?.type !== 'response_item' || row.payload?.type !== 'message') throw unavailable();
      const images = imageItems(row.payload, format);
      const data = images[index]?.image_url;
      if (!data) throw unavailable();
      const content = inlineImage(data) ? data.replace(imageData, '') : (await this.#promptImages(file, id,
        { ...visibleMessage(row, format), id: message }, images.length, await this.#promptImageOffsets(id), identity))?.[index];
      if (typeof content !== 'string') throw unavailable();
      const bytes = Buffer.from(content, 'base64');
      const mime = imageType(bytes);
      if (!mime || bytes.length > maxHistoryImage || bytes.toString('base64') !== content) throw unavailable();
      return { mime, content };
    } finally { await file.close(); }
  }

  async skill(id, message, index, filename) {
    const unavailable = () => new Failure(404, 'Recorded skill is unavailable.');
    if (!Number.isSafeInteger(message) || message < 1 || !Number.isSafeInteger(index) || index < 0) throw unavailable();
    const file = await open(filename || await this.locate(id), 'r').catch((error) => {
      if (error.code === 'ENOENT') throw unavailable();
      throw error;
    });
    try {
      if (await rolloutId(file) !== id) throw unavailable();
      const row = await rolloutRecord(file, message, (await file.stat()).size);
      const content = row?.payload;
      if (row?.type !== 'response_item' || content?.type !== 'message' || !Array.isArray(content.content)
          || userContentKinds(content, content.content)[index] !== selectedSkillKind) throw unavailable();
      const raw = content.content[index]?.text;
      const skill = selectedSkill(raw);
      if (!skill) throw unavailable();
      const text = raw.slice(skill.start, skill.end).trimEnd();
      if (Buffer.byteLength(text) > maxSkillDocument) throw new Failure(413, 'The recorded skill is too large to preview.');
      return { name: skill.name, text };
    } finally {
      await file.close();
    }
  }

  async toolResult(id, callOffset, resultOffset, filename, format, binding) {
    if (format === 'trae-canonical') return readTraeCanonical(id, binding, { tool: { call: callOffset, result: resultOffset } });
    const unavailable = () => new Failure(404, 'Tool result is unavailable.');
    if (!Number.isSafeInteger(callOffset) || !Number.isSafeInteger(resultOffset)
        || callOffset < 1 || resultOffset <= callOffset) throw unavailable();
    const file = await open(filename || await this.locate(id), 'r');
    try {
      const matches = format === 'trae' ? await historyFileMatches(file, id, format) : await rolloutId(file) === id;
      if (!matches) throw unavailable();
      const { size } = await file.stat();
      const call = await rolloutRecord(file, callOffset, size);
      const output = await rolloutRecord(file, resultOffset, size);
      const result = execResult(call, output);
      if (!result) throw unavailable();
      return result;
    } finally { await file.close(); }
  }
}
