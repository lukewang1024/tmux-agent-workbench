import { imageType } from './file-preview.mjs';
import { Failure } from './state.mjs';

const pageSize = 35;
const maxImage = 1024 * 1024;
const maxItem = 4 * 1024 * 1024;
const imageData = /^data:(?:image\/[a-z]+|application\/octet-stream);base64,/i;
const messageRows = `
  SELECT rollout_ordinal, item_id, item_type, created_at_ms,
    CASE WHEN length(item_json) <= ${maxItem} THEN item_json END AS item_json
  FROM thread_items
  WHERE thread_id = ? AND item_type IN ('userMessage', 'agentMessage')
`;
let sqlite;

function inlineImage(url) {
  return typeof url === 'string' && url.length <= Math.ceil(maxImage / 3) * 4 + 64 && imageData.test(url);
}

// The display items record what the TUI shows. Raw history_mutation items are
// model inputs and may contain generated context even when their role is user.
function displayItem(row) {
  let item;
  try { item = JSON.parse(row.item_json); } catch { return; }
  if (item?.id !== row.item_id || item.type !== row.item_type) return;
  if (item.type === 'agentMessage') {
    if (typeof item.text === 'string') {
      return { type: 'message', role: 'assistant',
        phase: ['commentary', 'final_answer'].includes(item.phase) ? item.phase : undefined,
        content: [{ type: 'output_text', text: item.text }] };
    }
    return;
  }
  if (!Array.isArray(item.content)) return;
  const kinds = item.sourceContentKinds;
  if (kinds != null && (!Array.isArray(kinds) || kinds.length && kinds.length !== item.content.length)) return;
  const content = item.content.flatMap((part, index) => {
    const kind = kinds?.[index];
    if (part?.type === 'text' && typeof part.text === 'string' && (kind === 'user.text' || !kinds?.length)) {
      return [{ type: 'input_text', text: part.text }];
    }
    if (part?.type === 'image' || part?.type === 'localImage') {
      // Trae also stores remote attachment keys and local paths. Keep their
      // place in the transcript without dereferencing either kind of locator.
      return [{ type: 'input_image', image_url: inlineImage(part.url) ? part.url : 'unavailable' }];
    }
    return [];
  });
  return { type: 'message', role: 'user', content };
}

function timeOf(ms) {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}

function historyPage(db, thread, before, visibleMessage) {
  const end = Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER;
  const messages = [];
  const rows = db.prepare(messageRows + ' AND rollout_ordinal BETWEEN 0 AND ? ORDER BY rollout_ordinal DESC');
  for (const row of rows.iterate(thread, end - 2)) {
    const payload = displayItem(row);
    if (!payload) continue;
    const time = timeOf(row.created_at_ms);
    const message = visibleMessage({ type: 'response_item', payload, timestamp: time }, 'trae');
    if (!message) continue;
    const imageFallback = payload.content.some(({ type, image_url }) => type === 'input_image' && image_url === 'unavailable');
    messages.push({ ...message, id: row.rollout_ordinal + 1, ...(imageFallback && { imageFallback }) });
    if (messages.length > pageSize) break;
  }
  const more = messages.length > pageSize;
  if (more) messages.pop();
  return { before: more ? messages.at(-1).id : null, messages: messages.reverse() };
}

function historyImage(db, thread, { message, index }) {
  if (!Number.isSafeInteger(message) || message < 1 || !Number.isSafeInteger(index) || index < 0) return;
  const row = db.prepare(messageRows + " AND rollout_ordinal = ? AND item_type = 'userMessage'").get(thread, message - 1);
  const url = row && displayItem(row)?.content.filter(({ type }) => type === 'input_image')[index]?.image_url;
  if (!inlineImage(url)) return;
  const content = url.replace(imageData, '');
  const bytes = Buffer.from(content, 'base64');
  const mime = imageType(bytes);
  if (mime && bytes.length <= maxImage && bytes.toString('base64') === content) return { mime, content };
}

export async function readTraeCanonical(thread, binding, { before, end, image, visibleMessage }) {
  const unavailable = () => new Failure(image ? 404 : 409, image ? 'Image is unavailable.' : 'Trae history no longer matches the running thread.');
  if (binding?.id !== thread || !await binding.verify()) throw unavailable();
  sqlite ??= import('node:sqlite').catch(() => null);
  const driver = await sqlite;
  if (!driver) throw new Failure(503, 'This Workbench runtime cannot read Trae history.');
  let db;
  let result;
  try {
    db = new driver.DatabaseSync(binding.database, { readOnly: true, enableDoubleQuotedStringLiterals: false });
    db.exec('BEGIN');
    if (end) {
      const row = db.prepare('SELECT MAX(rollout_ordinal) AS ordinal FROM thread_items WHERE thread_id = ?').get(thread);
      const offset = row.ordinal == null ? 1 : row.ordinal + 2;
      if (Number.isSafeInteger(offset)) result = offset;
    } else {
      result = image ? historyImage(db, thread, image) : historyPage(db, thread, before, visibleMessage);
    }
  } catch {
    throw unavailable();
  } finally {
    db?.close();
  }
  if (result === undefined || !await binding.verify()) throw unavailable();
  return result;
}
