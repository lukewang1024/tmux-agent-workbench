import assert from 'node:assert/strict';
import { mkdtemp, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { History, batchProcessStarts } from '../history.mjs';
import { LocalNode } from '../tmux.mjs';

const thread = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
const sibling = 'd5a27de3-936f-446e-9de1-797eaa1cfc00';
const agent = (id, hook, identity) => ({
  instance_id: id, kind: 'codex', hook_session_id: hook, process: identity,
  target: { session_id: '$1', pane_id: '%' + id, window_id: '@' + id, session_name: 'Test' },
});
const pane = (id) => ({ session: '$1', pane: '%' + id, window: '@' + id, key: '1.2.' + id + '.4' });

async function identity() {
  const stat = await readFile('/proc/self/stat', 'utf8');
  const ticks = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
  return { pid: process.pid, started_at_ticks: ticks, proc_start_ticks: ticks };
}

test('process checks batch before launch and never reuse in-flight or failed observations', async () => {
  const calls = [];
  const started = Promise.withResolvers();
  const held = Promise.withResolvers();
  const read = batchProcessStarts(async (pids) => {
    calls.push(pids);
    if (calls.length === 1) {
      started.resolve();
      return held.promise;
    }
    if (calls.length === 3) throw new Error('unavailable');
    return new Map(pids.map((pid) => [pid, calls.length]));
  });
  assert.deepEqual(await read([]), new Map());
  const first = Promise.all([read([3]), read([7]), read([3, 11])]);
  await started.promise;
  assert.deepEqual(calls, [[3, 7, 11]]);
  assert.equal((await read([3])).get(3), 2);
  held.resolve(new Map([[3, 1]]));
  assert.equal((await first)[0].get(3), 1);
  await assert.rejects(read([3]), /unavailable/);
  assert.equal((await read([3])).get(3), 4);
});

test('parallel chat reads share a live inventory and discover only their own agents', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const node = new LocalNode({ socket: 'unused', observeSnapshot: true });
  t.after(() => node.close());
  const current = await identity();
  const agents = [agent('1', thread, current), agent('2', sibling, current), agent('3', sibling, current)];
  const commands = [];
  const checks = [];
  let panes = 0;
  node.coreCommand = async (args) => {
    commands.push(args);
    return JSON.stringify({ schema_version: 1, agents, sessions: [] });
  };
  node.panes = async () => { panes++; return agents.map(({ instance_id }) => pane(instance_id)); };
  node.history.activeThreads = async (items) => {
    checks.push(items.map(({ instance_id }) => instance_id));
    return new Map();
  };
  node.history.page = async (id) => ({ messages: [{ text: id }] });
  node.readCodexChatQueue = async (entry) => ({ thread: entry.thread });
  node.readCodexSettings = async (entry) => ({ thread: entry.thread });
  const args = { agent: '1', thread, pane: pane('1').key };
  const [first, second, queue, settings] = await Promise.all([
    node.request('history', args), node.request('history', { agent: '2', thread: sibling }),
    node.request('chat-queue', args), node.request('chat-settings', args),
  ]);
  assert.deepEqual([first.messages[0].text, second.messages[0].text, queue.thread, settings.thread], [thread, sibling, thread, thread]);
  assert.deepEqual(commands, [['snapshot', '--json', '--observe']]);
  assert.equal(panes, 1);
  assert.deepEqual(checks, [['1'], ['2']]);

  agents[0].hook_session_id = sibling;
  await assert.rejects(node.request('history', args), { status: 409 });
  await assert.rejects(node.request('chat-queue', { ...args, thread: sibling, pane: pane('2').key }), { status: 409 });
  agents[0].process = { ...current, proc_start_ticks: current.proc_start_ticks + 1 };
  await assert.rejects(node.request('chat-settings', { ...args, thread: sibling }), { status: 409 });
  agents[0].stale = true;
  await assert.rejects(node.request('history', { agent: '1', thread: sibling }), { status: 404 });
  assert.equal(commands.length, 5);
});

test('write checks bypass pending reads and failed reads never poison later polls', async (t) => {
  const node = new LocalNode({ socket: 'unused' });
  t.after(() => node.close());
  const held = Promise.withResolvers();
  const current = agent('1', sibling);
  let requests = 0;
  node.coreCommand = async (args) => {
    if (args[0] !== 'snapshot') return '';
    requests++;
    if (requests === 1) return held.promise;
    return JSON.stringify({ schema_version: 1, agents: [current], sessions: [] });
  };
  node.panes = async () => [pane('1')];
  node.tmux = async () => '';
  node.history.page = async (id) => ({ messages: [{ text: id }] });
  const old = node.transcript('1', null, thread);
  await assert.rejects(node.chatAgent('1', thread, pane('1').key), { status: 409 });
  assert.equal(requests, 2);
  held.reject(new Error('snapshot failed'));
  await assert.rejects(old, { status: 404 });
  assert.equal((await node.transcript('1', null, sibling)).messages[0].text, sibling);
  assert.equal(requests, 3);
});

test('a remembered Codex descriptor must still match the live process, thread and metadata', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-live-rollout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'sessions'));
  const history = new History(root);
  const current = agent('1', thread, await identity());
  const filename = (id) => join(root, 'sessions', 'rollout-test-' + id + '.jsonl');
  const write = (id, recorded = id) => writeFile(filename(id), JSON.stringify({
    type: 'session_meta', payload: { id: recorded, source: 'cli' },
  }) + '\n');
  const identify = async (item = current) => (await history.activeThreads([item])).get('1');
  await write(thread);
  await write(sibling);
  const first = await open(filename(thread));
  t.after(() => first.close());
  assert.equal(await identify(), thread);
  const other = await open(filename(sibling));
  t.after(() => other.close());
  assert.equal(await identify(), thread);
  assert.equal(await identify({ ...current, hook_session_id: null }), undefined);
  assert.equal(await identify({ ...current, process: { ...current.process, proc_start_ticks: 0 } }), undefined);
  await write(thread, sibling);
  assert.equal(await identify(), undefined);
  await write(thread);
  assert.equal(await identify(), thread);
  await first.close();
  assert.equal(await identify(), undefined);
  assert.equal(await identify({ ...current, hook_session_id: sibling }), sibling);
});
