import { document } from './state-db.mjs';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { hasThread } from './history.mjs';

const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const attemptFile = (state, thread, id) => {
  if (!hasThread(thread) || !digest(id)) throw new Error('Invalid Antigravity question attempt reference.');
  return join(state, 'agy-live', 'question-attempts', thread + '.' + id + '.json');
};

export async function readAntigravityQuestionAttempt(state, thread, id) {
  const filename = attemptFile(state, thread, id);
  const doc = document(filename);
  if (doc) {
    const row = doc.db.get.get(doc.key);
    if (!row) return null;
    const attempt = JSON.parse(row.body);
    return attempt?.version === 1 && attempt.thread === thread && attempt.id === id && digest(attempt.receipt)
      && digest(attempt.token) ? attempt : { id };
  }
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 4096) return { id };
    const raw = await file.readFile('utf8');
    let attempt;
    try { attempt = JSON.parse(raw); } catch { return { id }; }
    return attempt?.version === 1 && attempt.thread === thread && attempt.id === id && digest(attempt.receipt)
      && digest(attempt.token) ? attempt : { id };
  } finally { await file.close(); }
}

async function syncDirectory(path) {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await directory.sync(); } finally { await directory.close(); }
}

// Publish a complete, exclusively created record before allowing the final
// key. A process that stops before learning the outcome leaves the record in place.
export async function claimAntigravityQuestionAttempt(state, thread, id, { receipt, token }) {
  if (!digest(receipt) || !digest(token)) throw new Error('Invalid Antigravity question attempt.');
  const filename = attemptFile(state, thread, id);
  const doc = document(filename);
  if (doc) {
    const body = JSON.stringify({ version: 1, thread, id, token, receipt });
    if (!doc.db.claim.run(doc.key, body).changes) return null;
    return async () => { doc.db.release.run(doc.key, body); };
  }
  const parent = dirname(filename);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  const file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify({ version: 1, thread, id, token, receipt }));
    await file.sync();
    try { await link(temporary, filename); }
    catch (error) {
      if (error.code === 'EEXIST') return null;
      throw error;
    }
    await syncDirectory(parent);
    await syncDirectory(dirname(parent));
    await syncDirectory(state);
    return async function releaseUnwrittenAttempt() {
      await unlink(filename);
      await syncDirectory(parent);
    };
  } finally {
    await file.close();
    await unlink(temporary);
  }
}
