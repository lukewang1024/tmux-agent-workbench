import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { enqueueTraePrompt } from '../trae-queue.mjs';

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
