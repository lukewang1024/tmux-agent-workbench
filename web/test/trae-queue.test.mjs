import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { enqueueTraePrompt, readTraeQueue } from '../trae-queue.mjs';

const sqlite = await import('node:sqlite').catch(() => null);

test('TraeX reads pending native inputs in queue order from the bound profile and thread', { skip: !sqlite }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-trae-queue-read-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dbPath = join(directory, 'queue_1.sqlite');
  const thread = randomUUID();
  const sibling = randomUUID();
  const binding = { id: thread, database: join(directory, 'thread_history_1.sqlite'), verify: async () => true };
  const db = new sqlite.DatabaseSync(dbPath);
  t.after(() => db.close());
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE queued_items (
      id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, payload_json TEXT NOT NULL, queue_order INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
    );
  `);
  assert.deepEqual(await readTraeQueue(thread, binding), []);
  const insert = db.prepare('INSERT INTO queued_items VALUES (?, ?, ?, ?, 0, 0)');
  const input = (...content) => JSON.stringify({ UserInput: { content } });
  const text = (value) => ({ type: 'text', text: value });
  const later = randomUUID();
  const earlier = randomUUID();
  insert.run(later, thread, input(text('later')), 2);
  insert.run(earlier, thread, input(text('first'), { type: 'localImage', path: '/private/local' }, text('line two')), 1);
  insert.run(randomUUID(), sibling, input(text('wrong thread')), 0);
  assert.deepEqual(await readTraeQueue(thread, binding), [
    { id: earlier, text: 'first\nline two', attachments: 1 },
    { id: later, text: 'later', attachments: 0 },
  ]);
  await assert.rejects(readTraeQueue(sibling, binding), { status: 503 });
  let checks = 0;
  await assert.rejects(readTraeQueue(thread, { ...binding, verify: async () => ++checks === 1 }), { status: 503 });
  assert.equal(checks, 2);
  db.prepare('DELETE FROM queued_items WHERE thread_id = ?').run(thread);
  assert.deepEqual(await readTraeQueue(thread, binding), []);
  insert.run(randomUUID(), thread, '{invalid', 0);
  await assert.rejects(readTraeQueue(thread, binding), { status: 503 });
});

test('a missing or redirected TraeX queue is unavailable', { skip: !sqlite || process.platform === 'win32' }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-trae-queue-path-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const thread = randomUUID();
  const binding = { id: thread, database: join(directory, 'thread_history_1.sqlite'), verify: async () => true };
  await assert.rejects(readTraeQueue(thread, binding), { status: 503 });
  const path = join(directory, 'queue_1.sqlite');
  const db = new sqlite.DatabaseSync(path);
  db.exec('CREATE TABLE queued_items (id, thread_id, payload_json, queue_order)');
  db.close();
  const moved = join(directory, 'different-profile.sqlite');
  await rename(path, moved);
  await symlink(moved, path);
  await assert.rejects(readTraeQueue(thread, binding), { status: 503 });
});

test('native TraeX queue receipts survive replacement and prevent replay after a lost acknowledgement', {
  skip: process.platform === 'win32',
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-trae-queue-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, 'traex');
  const calls = join(directory, 'native-calls');
  const thread = randomUUID();
  const queueId = randomUUID();
  await writeFile(executable, [
    '#!/bin/sh',
    'printf "%s\\n" "$4" >> "$FIXTURE_CALLS"',
    'if [ "$4" = "--message=ambiguous" ]; then exit 1; fi',
    'printf "Queued message %s for thread %s.\\n" "$FIXTURE_QUEUE_ID" "$3"',
  ].join('\n'), { mode: 0o700 });
  const prepared = {
    executable, cwd: directory, after: 7,
    env: { ...process.env, FIXTURE_CALLS: calls, FIXTURE_QUEUE_ID: queueId },
  };
  const request = {
    directory: join(directory, 'receipts'), requestId: randomUUID(), thread, fingerprint: 'target/turn/payload',
    text: 'next turn', prepare: async () => prepared,
  };
  const receipt = await enqueueTraePrompt(request);
  assert.equal(receipt.queueId, queueId);
  assert.equal(receipt.queued, true);
  assert.equal(receipt.after, 7);
  const rejectPreflight = () => assert.fail('Persistence must be checked before inspecting the current turn.');
  assert.deepEqual(await enqueueTraePrompt({ ...request, prepare: rejectPreflight }), receipt);
  await assert.rejects(enqueueTraePrompt({ ...request, fingerprint: 'other-target/turn/payload' }), { status: 409 });

  const ambiguous = { ...request, requestId: randomUUID(), text: 'ambiguous' };
  await assert.rejects(enqueueTraePrompt(ambiguous), { code: 'trae_queue_unconfirmed' });
  await assert.rejects(enqueueTraePrompt({ ...ambiguous, prepare: rejectPreflight }), { code: 'trae_queue_unconfirmed' });
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'), ['--message=next turn', '--message=ambiguous']);
});
