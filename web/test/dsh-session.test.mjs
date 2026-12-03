import assert from 'node:assert/strict';
import test from 'node:test';
import * as zlib from 'node:zlib';
import { readDshSession } from '../dsh-session.mjs';

const sessionId = 'session-6f07155e-28f6-45fb-aec8-885c3c1bede0';
const header = { type: 'session', version: 4, id: sessionId, createdAt: 1000, cwd: '/work', isSeeded: false, delegationDepth: 0 };
const text = (value) => ({ type: 'text', text: value });
const user = (value) => ({
  type: 'user/message', data: { role: 'user', content: [text(value)], source: { kind: 'user' }, id: sessionId },
  surfaceOp: 'append',
});
const assistant = (...content) => ({
  type: 'assistant/message',
  data: { turn: 1, step: 1, message: { role: 'assistant', content, source: { kind: 'model' }, id: sessionId }, stream: [] },
  surfaceOp: 'append',
});
const line = (row) => JSON.stringify(row) + '\n';
const event = (seq, row) => line({ ...row, seq, time: 1000 + seq });
const log = (entries, meta = header) => Buffer.from(line(meta) + entries.map((row, seq) => event(seq, row)).join(''));
const frame = (value) => zlib.zstdCompressSync(value, { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });

test('reads text from the committed human and assistant append events of the exact session', () => {
  const artifact = log([
    user('How is it going?'),
    { ...user('Internal context'), data: { ...user('Internal context').data, source: { kind: 'system-reminder' } } },
    { type: 'assistant/attempt', data: { stream: [{ type: 'text', text: 'retry' }] } },
    assistant({ type: 'reasoning', text: 'private thought' }, text('Going '), text('well.')),
    assistant({ type: 'tool-call', name: 'bash' }),
    { ...user('Compacted context'), surfaceOp: { op: 'replace', startSeq: 0, endSeq: 3 } },
  ]);
  assert.deepEqual(readDshSession(artifact, { sessionId }), {
    messages: [
      { id: 1, role: 'user', text: 'How is it going?', time: '1970-01-01T00:00:01.000Z' },
      { id: 4, role: 'assistant', text: 'Going well.', time: '1970-01-01T00:00:01.003Z' },
    ],
    before: null,
  });
  assert.throws(() => readDshSession(artifact, { sessionId: 'another-session' }), /session header/);
  assert.throws(() => readDshSession(log([], { ...header, version: 3 }), { sessionId }), /session header/);
  assert.throws(() => readDshSession(log([], { ...header, version: 5 }), { sessionId }), /session header/);
});

test('reads successive checksummed frames and skips an unfinished final frame', {
  skip: typeof zlib.zstdCompressSync !== 'function',
}, () => {
  const first = event(0, user('第一条'));
  const second = event(1, assistant(text('第二条')));
  const last = frame(event(2, user('unfinished')));
  const compressed = Buffer.concat([frame(line(header)), frame(first), frame(second), last.subarray(0, -1)]);
  const expected = readDshSession(Buffer.from(line(header) + first + second), { sessionId });
  assert.equal(expected.messages.length, 2);
  assert.deepEqual(readDshSession(compressed, { sessionId }), expected);

  const complete = Buffer.concat([frame(line(header)), frame(first), frame(second)]);
  complete[complete.length - 1] ^= 1;
  assert.throws(() => readDshSession(complete, { sessionId }), /checksum/i);
});

test('skips a torn plain record and rejects malformed complete records', () => {
  const first = event(0, user('first'));
  const expected = readDshSession(Buffer.from(line(header) + first), { sessionId });
  assert.deepEqual(readDshSession(Buffer.from(line(header) + first + '{"seq":1'), { sessionId }), expected);
  assert.throws(() => readDshSession(Buffer.from(line(header) + event(1, user('gap'))), { sessionId }), /session event/);
  assert.throws(() => readDshSession(Buffer.from(line(header) + 'invalid JSON\n'), { sessionId }), SyntaxError);
});

test('pages by exclusive event cursor with stable IDs across appends', () => {
  const entries = Array.from({ length: 55 }, (_, index) => user(String(index)));
  const latest = readDshSession(log(entries), { sessionId });
  assert.equal(latest.messages.length, 50);
  assert.equal(latest.before, 6);
  const earlier = readDshSession(log([...entries, assistant(text('next'))]), { sessionId, before: latest.before });
  assert.deepEqual(earlier.messages.map(({ id }) => id), [1, 2, 3, 4, 5]);
  assert.equal(earlier.before, null);
  assert.throws(() => readDshSession(log(entries), { sessionId, before: -1 }), /cursor/);
});
