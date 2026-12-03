import { open, realpath, stat } from 'node:fs/promises';
import { imageType } from './file-preview.mjs';
import { processEnvironment } from './history.mjs';
import { Failure } from './state.mjs';
import { discoverLocalSession, sessionControl } from './local-agent-session.mjs';

const sessionLimit = 64 * 1024 * 1024;
const imageLimit = 1024 * 1024;
const sessionFiles = new Map();

const discoverPiSession = (agent) => discoverLocalSession(agent, 'pi-live');

function parse(bytes, source, leaf) {
  const branch = new Map();
  let last;
  let offset = 0;
  for (let end; (end = bytes.indexOf(10, offset)) >= 0; offset = end + 1) {
    let row;
    try { row = JSON.parse(bytes.subarray(offset, end).toString('utf8')); } catch { continue; }
    if (!offset) {
      if (row?.type !== 'session' || row.id !== source.id || row.cwd !== source.cwd
        || ![2, 3].includes(row.version)) throw new Failure(409, 'Pi history does not match the running session.');
      continue;
    }
    if (typeof row?.id !== 'string') continue;
    branch.set(row.id, { offset, row });
    last = row.id;
  }
  if (leaf !== undefined) last = leaf;
  const active = [];
  const seen = new Set();
  while (branch.has(last) && !seen.has(last)) {
    seen.add(last);
    const item = branch.get(last);
    active.push(item);
    last = item.row.parentId;
  }
  return active.reverse();
}

async function piHistory(source) {
  const filename = await realpath(source.filename).catch(() => null);
  if (filename !== source.filename) throw new Failure(404, 'Pi history is unavailable.');
  const info = await stat(filename).catch(() => null);
  if (!info) throw new Failure(404, 'Pi history is unavailable.');
  if (!info.isFile() || info.size > sessionLimit) throw new Failure(409, 'Pi history exceeds the supported read limit.');
  const live = source.socket ? await sessionControl(source, 'status') : null;
  const key = JSON.stringify([filename, source.id, source.cwd, info.ino, info.size, info.mtimeMs, live?.leaf]);
  const cached = sessionFiles.get(key);
  if (cached) return cached;
  const file = await open(filename, 'r');
  try {
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(bytes);
    const records = parse(bytes.subarray(0, bytesRead), source, live?.leaf);
    sessionFiles.set(key, records);
    if (sessionFiles.size > 3) sessionFiles.delete(sessionFiles.keys().next().value);
    return records;
  } finally { await file.close(); }
}

function imageParts(content) {
  return Array.isArray(content) ? content.filter((item) => item?.type === 'image' && typeof item.data === 'string') : [];
}

function messageOf({ row, offset }) {
  const message = row.type === 'message' && row.message;
  if (!['user', 'assistant'].includes(message?.role)) return null;
  const content = message.content;
  const text = typeof content === 'string' ? content : (Array.isArray(content) ? content : [])
    .filter((item) => item?.type === 'text' && typeof item.text === 'string').map((item) => item.text).join('\n');
  const images = message.role === 'user' ? imageParts(content).length : 0;
  const error = message.role === 'assistant' && message.stopReason === 'error' && typeof message.errorMessage === 'string'
    ? message.errorMessage.slice(0, 1000) : '';
  if (!text && !images && !error) return null;
  return { id: offset, role: message.role, text: (text || error).slice(0, 32_000), time: row.timestamp, ...(images && { images, imagePlaceholderIds: [] }) };
}

export const piHistoryAdapter = {
  discover: discoverPiSession,
  features: (source) => ({ images: Boolean(source?.socket) }),
  async page(source, before) {
    const messages = (await piHistory(source)).filter(({ offset }) => !(Number.isSafeInteger(before) && before > 0) || offset < before).map(messageOf).filter(Boolean);
    const page = messages.slice(-35);
    return { messages: page, before: messages.length > page.length ? page[0].id : null };
  },
  async image(source, message, index) {
    if (!Number.isSafeInteger(index) || index < 0) throw new Failure(404, 'Image is unavailable.');
    const record = (await piHistory(source)).find(({ offset }) => offset === message);
    const part = record?.row.message?.role === 'user' ? imageParts(record.row.message.content)[index] : null;
    const data = part?.data;
    if (!data || data.length > Math.ceil(imageLimit / 3) * 4) throw new Failure(404, 'Image is unavailable.');
    const bytes = Buffer.from(data, 'base64');
    const mime = imageType(bytes);
    if (bytes.length > imageLimit || !mime || mime !== part.mimeType || bytes.toString('base64') !== data) {
      throw new Failure(404, 'Image is unavailable.');
    }
    return { mime, content: data };
  },
  async endOffset(source) { return (await stat(source.filename).catch(() => null))?.size; },
};

export async function piProfile(pid, env) {
  const get = await processEnvironment(pid, env);
  const model = get('WORKBENCH_TRAE_BRIDGE_MODEL');
  return /^[a-z0-9._-]{1,100}$/i.test(model || '') ? { fixedModel: model } : {};
}

export function piStatus({ text }) {
  const footer = text.split('\n').map((line) => line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''))
    .findLast((line) => /\d+(?:\.\d+)?%\/\S+/.test(line));
  const match = footer?.match(/\s{2,}(?:\(([a-z0-9_.-]+)\)\s+)?([a-z0-9_./:-]+)(?:\s+•\s+(?:thinking:\s*)?(off|minimal|low|medium|high|xhigh|max))?\s*$/i);
  if (!match) return {};
  return { model: match[1] ? match[1] + '/' + match[2] : match[2], label: match[2], effort: match[3],
    permission: { id: 'cli', mode: 'default', labelKey: 'launchCliDefaultPermission' } };
}
