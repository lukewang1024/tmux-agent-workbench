import { imageType } from './file-preview.mjs';
import { Failure } from './state.mjs';
import { traeTool, traeToolResult, traeToolTypes } from './trae-tools.mjs';

const pageSize = 35;
const toolsPerGroup = 128;
const pageToolWindow = (pageSize + 1) * toolsPerGroup;
const maxImage = 1024 * 1024;
const maxItem = 4 * 1024 * 1024;
const imageData = /^data:(?:image\/[a-z]+|application\/octet-stream);base64,/i;
const turnId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const turnStates = new Map([
  ['inProgress', 'running'], ['completed', 'finished'], ['failed', 'finished'], ['interrupted', 'stopped'],
]);
const messageTypes = "'userMessage', 'agentMessage'";
const toolTypes = traeToolTypes.map((type) => "'" + type + "'").join(', ');
const cappedItem = `CASE WHEN length(item_json) <= ${maxItem} THEN item_json END`;
const itemRows = (payload = cappedItem) => `
  SELECT rollout_ordinal, item_id, item_type, turn_id, created_at_ms, updated_at_ordinal,
    ${payload} AS item_json
  FROM thread_items
  WHERE thread_id = ?
`;
// Only project the fields that the summary uses. Original output is read on
// demand, and a large result must not hide its call from the history page.
const pageRows = itemRows(`CASE WHEN item_type IN (${toolTypes}) THEN
  CASE WHEN json_valid(item_json) THEN json_object(
    'id', json_extract(item_json, '$.id'),
    'type', json_extract(item_json, '$.type'),
    'source', substr(json_extract(item_json, '$.source'), 1, 32),
    'command', substr(json_extract(item_json, '$.command'), 1, 32),
    'tool', CASE WHEN json_type(item_json, '$.tool') = 'text' THEN substr(json_extract(item_json, '$.tool'), 1, 151) END,
    'status', substr(json_extract(item_json, '$.status'), 1, 32),
    'durationMs', CASE WHEN json_type(item_json, '$.durationMs') = 'integer' THEN json_extract(item_json, '$.durationMs') END
  ) END ELSE ${cappedItem} END`);
let sqlite;

function inlineImage(url) {
  return typeof url === 'string' && url.length <= Math.ceil(maxImage / 3) * 4 + 64 && imageData.test(url);
}

// The display items record what the TUI shows. Raw history_mutation items are
// model inputs and may contain generated context even when their role is user.
function nativeItem(row) {
  let item;
  try { item = JSON.parse(row.item_json); } catch { return; }
  if (item?.id === row.item_id && item.type === row.item_type) return item;
}

function displayItem(item) {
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
  if (kinds != null && !Array.isArray(kinds)) return;
  const parts = item.content;
  // The native projection can collapse several user.image pipeline entries
  // into one displayed local image. Only accept that layout for a user caption.
  const collapsed = kinds?.length > parts.length && parts.length > 1
    && kinds.at(-1) === 'user.text' && kinds.slice(0, -1).every((kind) => kind === 'user.image')
    && parts.at(-1)?.type === 'text' && parts.slice(0, -1).every((part) => part?.type === 'localImage');
  if (kinds?.length && kinds.length !== parts.length && !collapsed) return;
  const localPaths = [];
  const content = item.content.flatMap((part, index) => {
    const kind = collapsed ? kinds.at(index === parts.length - 1 ? -1 : 0) : kinds?.[index];
    if (part?.type === 'text' && typeof part.text === 'string' && (kind === 'user.text' || !kinds?.length)) {
      return [{ type: 'input_text', text: part.text }];
    }
    if (part?.type === 'image' || part?.type === 'localImage') {
      // Trae also stores remote attachment keys and local paths. Keep their
      // place in the transcript without dereferencing either kind of locator.
      localPaths.push(part.type === 'localImage' && kind === 'user.image' && typeof part.path === 'string' ? part.path : null);
      return [{ type: 'input_image', image_url: inlineImage(part.url) ? part.url : 'unavailable' }];
    }
    return [];
  });
  const attachmentPaths = localPaths.length && localPaths.every(Boolean) ? localPaths : null;
  return { type: 'message', role: 'user', content, attachmentPaths };
}

function timeOf(ms) {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}

function latestTurn(db, thread) {
  let row;
  try {
    row = db.prepare(`SELECT turn_id, rollout_ordinal, status FROM thread_turns
      WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1`).get(thread);
  } catch (error) {
    // Some earlier projections only recorded thread_items.
    if (/no such (?:table|column):/.test(error.message)) return null;
    throw error;
  }
  const state = turnStates.get(row?.status);
  if (!state || !turnId.test(row.turn_id)) return null;
  const offset = row.rollout_ordinal * 2 + (state === 'running' ? 0 : 1);
  if (Number.isSafeInteger(offset) && offset >= 0) return { id: row.turn_id, state, offset };
  return null;
}

function historyPage(db, thread, before, visibleMessage) {
  const end = Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER;
  const messages = [];
  const attachments = new Map();
  const rows = db.prepare(pageRows + ` AND item_type IN (${messageTypes}, ${toolTypes})
    AND rollout_ordinal BETWEEN 0 AND ? ORDER BY rollout_ordinal DESC`);
  const tools = [];
  let toolCount = 0;
  let turn;
  function finishToolGroups(anchor) {
    // Chunk from the oldest call, so new calls only extend the latest group.
    // An exclusive cursor at any group ID leaves all earlier groups intact.
    if (!toolCount) return;
    let size = (toolCount - 1) % toolsPerGroup + 1;
    let offset = 0;
    while (offset < tools.length && messages.length <= pageSize) {
      const next = offset + size;
      const entries = tools.slice(offset, next).reverse();
      const group = entries.map(({ tool }) => tool);
      if (next === toolCount && anchor) anchor.tools = group;
      else messages.push({ id: group[0].id, role: 'assistant', text: '', time: entries[0].time, tools: group });
      offset = next;
      size = toolsPerGroup;
    }
    tools.length = 0;
    toolCount = 0;
  }
  for (const row of rows.iterate(thread, end - 2)) {
    if (row.turn_id !== turn) {
      finishToolGroups();
      if (messages.length > pageSize) break;
      turn = row.turn_id;
    }
    const item = nativeItem(row);
    if (!item) continue;
    if (traeToolTypes.includes(item.type)) {
      const tool = traeTool(item, row);
      if (tool) {
        toolCount++;
        if (tools.length < pageToolWindow) tools.push({ tool, time: timeOf(row.created_at_ms) });
      }
      continue;
    }
    const payload = displayItem(item);
    if (!payload) continue;
    const time = timeOf(row.created_at_ms);
    const message = visibleMessage({ type: 'response_item', payload, timestamp: time }, 'trae');
    if (!message) continue;
    finishToolGroups(message.role === 'assistant' ? message : undefined);
    const imageFallback = payload.content.some(({ type, image_url }) => type === 'input_image' && image_url === 'unavailable');
    const id = row.rollout_ordinal + 1;
    if (imageFallback && payload.attachmentPaths) attachments.set(id, payload.attachmentPaths);
    messages.push({ ...message, id,
      ...(imageFallback && { imageFallback }) });
    if (messages.length > pageSize) break;
  }
  finishToolGroups();
  const more = messages.length > pageSize;
  if (more) messages.length = pageSize;
  return { before: more ? messages.at(-1).id : null, messages: messages.reverse(), attachments };
}

async function historyImage(db, thread, { message, index }, { visibleMessage, sentImages }) {
  if (!Number.isSafeInteger(message) || message < 1 || !Number.isSafeInteger(index) || index < 0) return;
  const row = db.prepare(itemRows() + " AND rollout_ordinal = ? AND item_type = 'userMessage'").get(thread, message - 1);
  const item = row && nativeItem(row);
  const payload = item && displayItem(item);
  const url = payload?.content.filter(({ type }) => type === 'input_image')[index]?.image_url;
  let content;
  if (inlineImage(url)) content = url.replace(imageData, '');
  else if (url && payload.attachmentPaths && sentImages) {
    const entry = visibleMessage({ type: 'response_item', payload, timestamp: timeOf(row.created_at_ms) }, 'trae');
    if (entry) content = (await sentImages({ ...entry, id: message }, payload.attachmentPaths))?.[index];
  }
  if (typeof content !== 'string') return;
  const bytes = Buffer.from(content, 'base64');
  const mime = imageType(bytes);
  if (mime && bytes.length <= maxImage && bytes.toString('base64') === content) return { mime, content };
}

function historyTool(db, thread, { call, result }) {
  if (!Number.isSafeInteger(call) || call < 1 || result !== call) return;
  const row = db.prepare(itemRows() + ` AND rollout_ordinal = ? AND item_type IN (${toolTypes})`).get(thread, call - 1);
  const item = row && nativeItem(row);
  if (item && traeTool(item, row)) return traeToolResult(item);
}

export async function openTraeDatabase(database) {
  sqlite ??= import('node:sqlite').catch(() => null);
  const driver = await sqlite;
  if (!driver) throw new Failure(503, 'This Workbench runtime cannot read Trae history.');
  return new driver.DatabaseSync(database, { readOnly: true, enableDoubleQuotedStringLiterals: false });
}

function projectionOffset(db, thread) {
  const cursor = db.prepare(`SELECT canonical_projection_version AS version, next_rollout_ordinal AS ordinal,
      next_rollout_byte_offset AS offset FROM thread_history_projection_state WHERE thread_id = ?`).get(thread);
  if (!Number.isSafeInteger(cursor?.version) || cursor.version < 1
      || !Number.isSafeInteger(cursor.ordinal) || cursor.ordinal < 1
      || !Number.isSafeInteger(cursor.offset) || cursor.offset < cursor.ordinal) return;
  const foreign = db.prepare(`SELECT 1 FROM thread_turns WHERE thread_id = ? AND (
      rollout_thread_id <> ? OR rollout_end_thread_id <> ?
      OR rollout_raw_ordinal NOT BETWEEN 0 AND ? OR rollout_end_ordinal NOT BETWEEN 0 AND ?
      OR rollout_byte_offset NOT BETWEEN 0 AND ? OR rollout_end_byte_offset NOT BETWEEN 0 AND ?
    ) LIMIT 1`).get(thread, thread, thread, cursor.ordinal - 1, cursor.ordinal - 1, cursor.offset, cursor.offset);
  if (foreign) return;
  // Require the display projection schema before selecting a database.
  db.prepare(itemRows() + ' LIMIT 0');
  return cursor.offset;
}

export async function traeProjectionOffset(database, thread) {
  const db = await openTraeDatabase(database);
  try {
    db.exec('BEGIN');
    return projectionOffset(db, thread);
  } finally { db.close(); }
}

function firstPrompt(db, thread, expected) {
  const rows = db.prepare(itemRows() + ` AND item_type = 'userMessage'
    AND rollout_ordinal >= 0 ORDER BY rollout_ordinal LIMIT 2`).all(thread);
  const input = (row) => {
    const value = row && nativeItem(row);
    const content = value && displayItem(value)?.content;
    if (content?.length && content.every((item) => item.type === 'input_text')) {
      return content.map(({ text }) => text).join('\n');
    }
  };
  // Check the first native user item directly. The rendered transcript can
  // strip Workbench envelopes and insert generated context.
  const normalize = (text) => text?.replaceAll('\r\n', '\n');
  if (normalize(input(rows[0])) === normalize(expected) && normalize(input(rows[1])) !== normalize(expected)) {
    return { ordinal: rows[0].rollout_ordinal };
  }
  return null;
}

export async function readTraeCanonical(thread, binding, { before, end, turn, image, tool, visibleMessage, sentImages, submittedPrompt }) {
  const unavailable = () => new Failure(image || tool ? 404 : 409, image ? 'Image is unavailable.'
    : tool ? 'Tool result is unavailable.' : 'Trae history no longer matches this thread.');
  if (binding?.id !== thread || !await binding.verify()) throw unavailable();
  let db;
  let result;
  try {
    db = await openTraeDatabase(binding.database);
    db.exec('BEGIN');
    if (binding.verifyProjection && !await binding.verifyProjection(() => projectionOffset(db, thread))) throw unavailable();
    if (submittedPrompt !== undefined) result = firstPrompt(db, thread, submittedPrompt);
    else if (end) {
      const row = db.prepare('SELECT MAX(rollout_ordinal) AS ordinal FROM thread_items WHERE thread_id = ?').get(thread);
      const offset = row.ordinal == null ? 1 : row.ordinal + 2;
      if (Number.isSafeInteger(offset)) result = offset;
    } else if (turn) result = latestTurn(db, thread);
    else if (image) result = await historyImage(db, thread, image, { visibleMessage, sentImages });
    else if (tool) result = historyTool(db, thread, tool);
    else {
      const { attachments, ...page } = historyPage(db, thread, before, visibleMessage);
      if (sentImages) {
        for (const message of page.messages) {
          const paths = attachments.get(message.id);
          if (paths && await sentImages(message, paths)) delete message.imageFallback;
        }
      }
      const latest = !before && latestTurn(db, thread);
      result = latest ? { ...page, turn: latest } : page;
    }
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw unavailable();
  } finally {
    db?.close();
  }
  if (result === undefined || !await binding.verify()) throw unavailable();
  return result;
}
