import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { archivedPiSource, piHistoryAdapter, piStatus } from '../pi-session.mjs';

const id = 'e603fb16-6c2f-4f38-8504-43239f37f032';
const timestamp = '2026-12-04T04:00:00.000Z';
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/axw0QAAAABJRU5ErkJggg==';

test('Pi history follows the selected branch and keeps original text and image bytes', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'wb-pi-session-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const filename = join(cwd, '2026-12-04T040000_' + id + '.jsonl');
  const message = (role, content, entry, parentId) => ({ type: 'message', timestamp, id: entry, parentId,
    message: { role, content } });
  const rows = [{ type: 'session', version: 3, id, cwd, timestamp },
    message('user', [{ type: 'image', data: image, mimeType: 'image/png' }, { type: 'text', text: '[Image #1] Hi' }], 'first', null),
    message('assistant', 'prior branch', 'abandoned', 'first'),
    message('toolResult', 'not a visible user message', 'tool', 'first'),
    message('assistant', [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'active branch' }], 'answer', 'tool'),
  ];
  await writeFile(filename, rows.map((row) => JSON.stringify(row)).join('\n') + '\n' + '{"type":"message"');
  const source = { filename, id, cwd };
  const page = await piHistoryAdapter.page(source);
  assert.deepEqual(page.messages.map((message) => [message.role, message.text]), [['user', '[Image #1] Hi'], ['assistant', 'active branch']]);
  assert.equal(page.messages[0].images, 1);
  assert.deepEqual(await piHistoryAdapter.image(source, page.messages[0].id, 0), { mime: 'image/png', content: image });
  assert.deepEqual((await piHistoryAdapter.page(source, page.messages[1].id)).messages, page.messages.slice(0, 1));
  await assert.rejects(piHistoryAdapter.page({ ...source, cwd: '/different' }), { status: 409 });
  await assert.rejects(piHistoryAdapter.page(archivedPiSource(source, id)), /selected branch/);
});

test('Pi keeps tool-only messages and completed results from the bound journal after exit', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'wb-pi-tools-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const filename = join(cwd, id + '.jsonl');
  const message = (entry, parentId, fields) => ({ type: 'message', timestamp, id: entry, parentId, message: fields });
  const rows = [
    { type: 'session', version: 3, id, cwd, timestamp },
    message('user', null, { role: 'user', content: 'hello' }),
    message('calls', 'user', { role: 'assistant', content: [
      { type: 'toolCall', id: 'read-id', name: 'read', arguments: { path: 'fixture' } },
      { type: 'toolCall', id: 'grep-id', name: 'grep', arguments: { pattern: 'verify' } },
    ] }),
    message('answer', 'calls', { role: 'toolResult', toolCallId: 'read-id', toolName: 'read',
      isError: true, content: [{ type: 'text', text: 'Fixture tool failed' }] }),
    message('done', 'answer', { role: 'assistant', content: 'Ready again' }),
  ];
  await writeFile(filename, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const source = archivedPiSource({ id, cwd, filename, socket: join(cwd, 'exited.sock') }, id);
  const { messages } = await piHistoryAdapter.page(source);
  assert.equal(messages.length, 3);
  assert.equal(messages[1].text, '');
  const [read, grep] = messages[1].tools;
  assert.equal(read.state, 'failed');
  assert.equal(grep.state, 'unconfirmed');
  assert.equal(grep.resultOffset, undefined);
  assert.deepEqual(await piHistoryAdapter.toolResult(source, read.id, read.resultOffset), { output: 'Fixture tool failed', failed: true });
  await assert.rejects(piHistoryAdapter.toolResult(source, grep.id, read.resultOffset), { status: 404 });
});

test('Pi status recognizes the active model without synthesizing Fast or YOLO', () => {
  assert.deepEqual(piStatus({ text: 'ready\n↑7.5k 0.0%/200k (auto)              DeepSeek-V4.1-Flash' }),
    { model: 'DeepSeek-V4.1-Flash', label: 'DeepSeek-V4.1-Flash', effort: undefined,
      permission: { id: 'cli', mode: 'default', labelKey: 'launchCliDefaultPermission' } });
  assert.deepEqual(piStatus({ text: '↑4k 2.4%/200k (auto)              (openai) gpt-6 · unrelated' }), {});
});
