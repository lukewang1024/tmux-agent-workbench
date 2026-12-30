import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { latestRoute, readModelRoute } from '../model-route.mjs';
import { AgentOperations } from '../agent-operations.mjs';
import { LocalNode } from '../tmux.mjs';
import { ChatState } from '../public/chat-state.js';

const thread = '00000000-0000-0000-0000-000000000001';
const time = Date.now() - 10000;
const row = (fields = {}) => JSON.stringify({ session: thread, agent: 'codex', status: 200, req: 'astra',
  served: 'sol', provider: 'codex', response_id: 'response-1', t: new Date(time).toISOString(),
  host: 'private', providerAccount: 'private', ...fields }) + '\n';

test('route evidence uses only the current thread and exact served model of the last success', () => {
  const result = latestRoute(row() + row({ status: 503 }) + row({ session: 'another', native_session: thread })
    + row({ rejected: true }), thread);
  assert.deepEqual(result, { requested: 'astra', served: 'sol', provider: 'codex', time });
  for (const fields of [{ served: '' }, { response_id: null }, { native_session: 'other' }, { provider: 'https://private' }]) {
    assert.equal(latestRoute(row(fields), thread), null);
  }
  assert.equal(latestRoute(row() + row({ response_id: 'conflicting' }), thread), null);
  assert.equal(latestRoute(row({ t: new Date(time + 100).toISOString(), provider: 'astergate' }) + row(), thread).provider, 'astergate');
});

test('missing, symlinked or incomplete usage files give no route', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-model-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'usage');
  assert.equal(await readModelRoute(thread, file), null);
  await writeFile(file, row().trim());
  assert.equal(await readModelRoute(thread, file), null);
  await writeFile(file, 'x'.repeat(1100000) + '\n' + row());
  assert.equal((await readModelRoute(thread, file)).served, 'sol');
  await symlink(file, file + '.link');
  assert.equal(await readModelRoute(thread, file + '.link'), null);
});

test('pane operations block both race directions and release on failure without blocking other panes', async () => {
  const guard = new AgentOperations();
  const pane = 'one';
  const hold = Promise.withResolvers();
  const sending = guard.run('prompt-with-images', { pane }, () => hold.promise);
  const noop = () => true;
  for (const method of ['close-target', 'auto-close', 'switch-agent-handoff', 'move-agent-folder']) {
    await assert.rejects(guard.run(method, { pane }, noop), { status: 409 });
  }
  await assert.rejects(guard.run('close-target', { pane: 'two', scope: 'session', session: '$1' }, noop,
    async () => [{ key: pane, session: '$1' }]), { status: 409 });
  assert.equal(await guard.run('close-target', { pane: 'two' }, noop), true);
  hold.resolve();
  await sending;
  const close = Promise.withResolvers();
  const closing = guard.run('switch-agent', { pane }, () => close.promise);
  for (const method of ['prompt', 'steer-prompt', 'queue-prompt', 'input', 'change-chat-settings']) {
    await assert.rejects(guard.run(method, { pane }, noop), { status: 409 });
  }
  assert.deepEqual(await guard.run('deliver-queued', { pane }, noop), { issue: 'waiting' });
  close.reject(Error('changed'));
  await assert.rejects(closing, /changed/);
  assert.equal(await guard.run('prompt', { pane }, noop), true);
});

test('empty queue never establishes idle and pending messages prevent the actual transition', async (t) => {
  const node = new LocalNode({ socket: '/unused' });
  t.after(() => node.close());
  const item = { pane: { key: 'p' }, thread, kind: 'antigravity', state: 'working' };
  node.catalog = async () => ({ agents: [item] });
  node.antigravityQueue?.close();
  node.antigravityQueue = { items: () => [], close() {} };
  node.closeTarget = () => true;
  const close = () => node.request('close-target', { pane: 'p', scope: 'agent' });
  await assert.rejects(close(), /active work/);
  item.state = 'idle';
  item.backgroundTasks = 1;
  await assert.rejects(close(), /active work/);
  item.backgroundTasks = 0;
  node.antigravityQueue.items = () => [{}];
  await assert.rejects(close(), /queued messages/);
  node.antigravityQueue.items = () => [];
  assert.equal(await close(), true);
  item.kind = 'codex';
  node.codexScreen = async () => ({ text: '\x1b[1m› unsent message', cursor: 0, x: 16, cols: 80 });
  await assert.rejects(close(), { code: 'codex_terminal_draft' });
  node.catalog = async () => ({ snapshotAvailable: false, agents: [] });
  await assert.rejects(close(), /Refresh/);
});

test('restored settings survive reload, detect missing evidence and never apply permissions automatically', () => {
  const storage = new Map();
  const store = () => ({ getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) });
  const a = new ChatState(store);
  const first = { thread, pane: 'a', agent: 'a' };
  const next = { thread, pane: 'b', agent: 'b' };
  const profile = { model: 'sol', effort: 'high', permission: { mode: 'plan' } };
  a.restoredProfile(thread, first, profile);
  const b = new ChatState(store);
  assert.equal(b.restoredProfile(thread, next).waiting, true);
  const change = b.restoredProfile(thread, next, { model: 'sol', permission: { mode: 'yolo' } });
  assert.deepEqual(change.changed, ['effort', 'permission']);
  assert.equal(b.restoredProfile(thread, next, profile), undefined);
  assert.equal(b.settings(thread).pending, undefined);
});
