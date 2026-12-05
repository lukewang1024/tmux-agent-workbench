import * as zlib from 'node:zlib';

// DeepSeek Harness dsh-v0.2.2-rc.5, released JSONL format v4.
// https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.2-rc.5/packages/session/session-persistence-jsonl
const maxBytes = 16 * 1024 * 1024;
const pageSize = 50;
const zstdMagic = 0xfd2fb528;
const utf8 = new TextDecoder('utf-8', { fatal: true });

// DSH stores one independently checksummed frame per batch. Node's one-shot
// decoder stops at the first frame and can return bytes from a torn frame.
function* completeFrames(bytes) {
  let offset = 0;
  while (offset + 4 <= bytes.length) {
    if (bytes.readUInt32LE(offset) !== zstdMagic) throw new Error('Invalid DeepSeek Harness Zstandard frame');
    if (offset + 4 === bytes.length) return;
    const start = offset;
    const descriptor = bytes[offset + 4];
    if ((descriptor & 0x1c) !== 0x04) {
      throw new Error('Invalid DeepSeek Harness Zstandard frame');
    }
    const singleSegment = (descriptor & 0x20) !== 0;
    const dictionaryLength = [0, 1, 2, 4][descriptor & 3];
    const sizeLength = [Number(singleSegment), 2, 4, 8][descriptor >>> 6];
    offset += 5 + Number(!singleSegment) + dictionaryLength + sizeLength;
    while (true) {
      if (offset + 3 > bytes.length) return;
      const block = bytes.readUIntLE(offset, 3);
      const kind = (block >>> 1) & 3;
      if (kind === 3) throw new Error('Invalid DeepSeek Harness Zstandard block');
      offset += 3 + (kind === 1 ? 1 : block >>> 3);
      if (block & 1) break;
    }
    offset += 4; // checksum
    if (offset > bytes.length) return;
    yield bytes.subarray(start, offset);
  }
}

function uncompress(bytes) {
  if (bytes.length < 4 || bytes.readUInt32LE() !== zstdMagic) return bytes;
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('Node.js Zstandard support is required for this DeepSeek Harness session log');
  }
  const chunks = [];
  let length = 0;
  for (const frame of completeFrames(bytes)) {
    if (length === maxBytes) throw new RangeError('DeepSeek Harness session log exceeds the read limit');
    const chunk = zlib.zstdDecompressSync(frame, {
      maxOutputLength: maxBytes - length,
      params: { [zlib.constants.ZSTD_d_windowLogMax]: 24 },
    });
    if (!chunk.length) throw new Error('Empty DeepSeek Harness Zstandard frame');
    chunks.push(chunk);
    length += chunk.length;
  }
  return Buffer.concat(chunks, length);
}

function* records(bytes) {
  let offset = 0;
  for (let end; (end = bytes.indexOf(10, offset)) !== -1; offset = end + 1) {
    yield JSON.parse(utf8.decode(bytes.subarray(offset, end)));
  }
}

function messageFor(event) {
  if (event.surfaceOp !== 'append') return;
  let message;
  if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
    message = event.data;
  } else if (event.type === 'assistant/message') {
    message = event.data?.message;
  } else {
    return;
  }
  const role = event.type === 'user/message' ? 'user' : 'assistant';
  if (message?.role !== role || !Array.isArray(message.content)) throw new Error('Invalid DeepSeek Harness message');
  const text = message.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
  if (text.trim()) return { id: event.seq + 1, role, text: text.slice(0, 32_000), time: new Date(event.time).toISOString() };
}

// The caller supplies the exact artifact for an authorized DSH session. One
// DSH Web process can own multiple sessions, so a pane or CWD is insufficient.
// The cursor is exclusive and uses the stored event sequence plus one.
export function readDshSession(artifact, { sessionId, before } = {}) {
  if (!(artifact instanceof Uint8Array) || artifact.byteLength > maxBytes) {
    throw new RangeError('Expected a DeepSeek Harness session log within the read limit');
  }
  if (typeof sessionId !== 'string' || !sessionId
      || (before !== undefined && (!Number.isSafeInteger(before) || before < 1))) {
    throw new TypeError('A DeepSeek Harness session ID and a valid cursor are required');
  }
  const bytes = Buffer.from(artifact.buffer, artifact.byteOffset, artifact.byteLength);
  const rows = records(uncompress(bytes));
  const { value: header } = rows.next();
  if (header?.type !== 'session' || header.version !== 4 || header.id !== sessionId
      || !Number.isSafeInteger(header.createdAt) || header.createdAt < 0
      || typeof header.isSeeded !== 'boolean'
      || !Number.isSafeInteger(header.delegationDepth) || header.delegationDepth < 0) {
    throw new Error('Unexpected DeepSeek Harness session header');
  }
  const messages = [];
  let seq = 0;
  let more = false;
  for (const row of rows) {
    if (row?.seq !== seq || typeof row.type !== 'string'
        || !Number.isSafeInteger(row.time) || row.time < 0 || row.time > 8.64e15) {
      throw new Error('Invalid DeepSeek Harness session event');
    }
    seq += 1;
    if (seq >= before) break;
    const message = messageFor(row);
    if (!message) continue;
    if (messages.length === pageSize) {
      messages.shift();
      more = true;
    }
    messages.push(message);
  }
  return { messages, before: more ? messages[0].id : null };
}
