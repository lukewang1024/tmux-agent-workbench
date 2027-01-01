import { document } from './state-db.mjs';
import { execFile } from 'node:child_process';
import { lstat, mkdir, open, readFile, readdir, readlink, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { nodeReplyLimit } from './connector.mjs';
import { Failure, writeJson } from './state.mjs';
import { sameProcess } from './process-identity.mjs';
import { openTraeDatabase } from './trae-history.mjs';

const run = promisify(execFile);
const accepted = /^Queued message ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) for thread ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.$/im;
const uncertain = () => new Failure(503, 'Could not confirm the TraeX queue. Check the Agent terminal before sending again.', 'trae_queue_unconfirmed');

export async function readTraeQueue(thread, binding) {
  const unavailable = () => new Failure(503, 'The TraeX message queue is unavailable.', 'message_queue_unavailable');
  if (binding?.id !== thread || !binding?.database) throw unavailable();
  return readNativeQueue(join(dirname(binding.database), 'queue_1.sqlite'), thread, () => binding.verify(), unavailable);
}

// Standalone Termux TUIs can own a durable queue without an app-server.
// Trust only the database held open by this exact live Agent.
export async function readCodexProcessQueue(thread, identity) {
  const unavailable = () => new Failure(503, 'The message queue is unavailable.', 'message_queue_unavailable');
  if (!identity || !await sameProcess(identity)) throw unavailable();
  const root = '/proc/' + identity.pid + '/fd';
  const files = new Map();
  const descriptors = await readdir(root).catch(() => []);
  await Promise.all(descriptors.map(async (number) => {
    const fd = join(root, number);
    const path = await readlink(fd).catch(() => '');
    if (isAbsolute(path) && basename(path) === 'queue_1.sqlite') files.set(path, fd);
  }));
  if (files.size !== 1) throw unavailable();
  const [[path, fd]] = files;
  return readNativeQueue(path, thread, async (info) => {
    const openFile = await stat(fd);
    return openFile.dev === info.dev && openFile.ino === info.ino && await sameProcess(identity);
  }, unavailable, true);
}

async function readNativeQueue(path, thread, verify, unavailable, strict = false) {
  let db;
  try {
    const before = await lstat(path);
    if (!before.isFile() || !await verify(before)) throw unavailable();
    db = await openTraeDatabase(path);
    const rows = db.prepare(`
      SELECT id, CASE WHEN length(CAST(payload_json AS BLOB)) <= ? THEN payload_json END AS payload
      FROM queued_items WHERE thread_id = ? ORDER BY queue_order, id
    `).iterate(nodeReplyLimit, thread);
    const items = [];
    let bytes = 0;
    for (const { id, payload } of rows) {
      const entry = JSON.parse(payload);
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw unavailable();
      if (!Object.hasOwn(entry, 'UserInput')) {
        if (strict) throw unavailable();
        continue;
      }
      const content = entry.UserInput?.content;
      if (!Array.isArray(content) || !content.length) throw unavailable();
      const text = [];
      let attachments = 0;
      for (const part of content) {
        if (part?.type === 'text' && typeof part.text === 'string') text.push(part.text);
        else if (part?.type && part.type !== 'text') attachments++;
        else throw unavailable();
      }
      const item = { id, text: text.join('\n'), attachments };
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes > nodeReplyLimit - 1024) throw unavailable();
      items.push(item);
    }
    const after = await lstat(path);
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino || !await verify(after)) throw unavailable();
    return items;
  } catch {
    throw unavailable();
  } finally {
    db?.close();
  }
}

export async function enqueueTraePrompt({ directory, requestId, fingerprint, thread, text, prepare }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, requestId.toLowerCase() + '.json');
  const doc = document(path);
  const saved = doc ? doc.db.get.get(doc.key)?.body : await readFile(path, 'utf8').catch((error) => error.code === 'ENOENT' ? undefined : null);
  if (saved !== undefined) {
    let receipt;
    try { receipt = JSON.parse(saved); } catch { throw uncertain(); }
    if (!receipt) throw uncertain();
    if (receipt.fingerprint !== fingerprint) throw new Failure(409, 'A message request ID was reused with different content.');
    if (receipt.result) return receipt.result;
    throw uncertain();
  }
  const { executable, cwd, env, after } = await prepare();
  // Record the attempt before contacting the native queue. The CLI creates its
  // own message ID and cannot deduplicate a retry after an ambiguous failure.
  let file;
  try {
    if (doc) {
      if (!doc.db.claim.run(doc.key, JSON.stringify({ fingerprint })).changes) throw uncertain();
    } else {
      file = await open(path, 'wx', 0o600);
      await file.writeFile(JSON.stringify({ fingerprint }));
      await file.sync();
    }
  } catch { throw uncertain(); }
  finally { await file?.close(); }
  let output;
  try {
    ({ stdout: output } = await run(executable, ['queue', '--thread', thread, '--message=' + text],
      { cwd, env, timeout: 2500, maxBuffer: 32 * 1024 }));
  } catch { throw uncertain(); }
  const resultId = output.match(accepted);
  if (!resultId || resultId[2] !== thread) throw uncertain();
  const result = { queued: true, queueId: resultId[1], submittedAt: Date.now(), ...(after !== undefined && { after }) };
  // Losing the confirmation can retain the attempt without allowing a second
  // enqueue, even when the connector process is replaced.
  try { writeJson(path, { fingerprint, result }); } catch {}
  return result;
}
