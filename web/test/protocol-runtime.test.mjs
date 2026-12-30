import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { PromptJournal, steer, steeringSocket } from '../protocol/runtime.mjs';
import { LocalNode } from '../tmux.mjs';
import { HistoryReplay } from '../public/history-replay.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wb-steer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'tmux-agent-workbench');
  await mkdir(join(root, 'kanban'), { recursive: true });
  await writeFile(join(root, 'kanban/topics.json'), '{}');
  execFileSync('python3', [fileURLToPath(new URL('../../bin/workbench-state-db.py', import.meta.url)), root]);
  const server = createServer();
  const ws = new WebSocketServer({ server });
  const path = join(dir, 'app-server-control/app-server-control.sock');
  await mkdir(join(dir, 'app-server-control'));
  server.listen(path);
  await once(server, 'listening');
  t.after(() => { for (const peer of ws.clients) peer.terminate(); ws.close(); server.close(); });
  const thread = randomUUID(), turn = randomUUID();
  const identity = { pid: 123, started_at_ticks: 20 };
  const source = { format: 'trae-canonical', cliVersion: '0.226.0',
    binding: { database: join(dir, 'state_5.sqlite'), id: thread, verify: async () => true } };
  assert.equal(await steeringSocket(source, thread), path);
  assert.equal(await steeringSocket(source, randomUUID()), undefined);
  const state = { writes: [], reply: 'accepted', activeFlags: [] };
  ws.on('connection', (peer) => peer.on('message', (data) => {
    const { id, method, params } = JSON.parse(data);
    const reply = (result) => peer.send(JSON.stringify({ id, result }));
    if (method === 'initialize') return reply({});
    if (method === 'initialized') return;
    if (method === 'thread/read') return reply({ thread: { id: thread, status: { type: 'active', activeFlags: state.activeFlags } } });
    assert.equal(method, 'turn/steer');
    state.writes.push(params);
    if (state.reply === 'lost') return peer.terminate();
    if (state.reply === 'reject') return reply({ turnId: turn, submissionResult: { outcome: 'rejected', rejectionKind: 'expectedTurnMismatch' } });
    reply({ turnId: state.reply === 'wrong' ? randomUUID() : turn, submissionResult: { outcome: 'steered' } });
  }));
  const send = (id, text = 'adjust') => steer({
    path, thread, turn, text, id, identity, verify: async () => 5,
    reserve: () => new PromptJournal(root).begin(id, 'hash-' + id, [thread, turn]),
  });
  return { thread, turn, root, send, state, source };
}

test('steering uses the active native turn, persists acceptance and never answers approval requests', async (t) => {
  const { thread, turn, state, send } = await fixture(t);
  state.activeFlags = ['waitingOnApproval'];
  await assert.rejects(send(randomUUID()), { status: 409 });
  assert.equal(state.writes.length, 0);
  state.activeFlags = [];
  const id = randomUUID();
  const result = await send(id);
  assert.equal(result.steered, true);
  assert.equal(result.protocolReceipt.requestId, id);
  assert.deepEqual(await send(id), result);
  assert.deepEqual(state.writes, [{ threadId: thread, expectedTurnId: turn, input: [{ type: 'text', text: 'adjust', text_elements: [] }], submissionId: id }]);
  state.reply = 'reject';
  await assert.rejects(send(randomUUID()), { code: 'steer_unavailable' });
  state.reply = 'accepted';
  assert.equal((await send(randomUUID())).steered, true);
});

for (const mode of ['lost', 'wrong']) test('an ambiguous steering response locks this turn across restarts: ' + mode, async (t) => {
  const { state, send } = await fixture(t);
  state.reply = mode;
  const id = randomUUID();
  for (const next of [id, id, randomUUID()]) await assert.rejects(send(next), { code: 'steer_unconfirmed' });
  assert.equal(state.writes.length, 1);
});

test('a normal prompt survives a connector restart without resubmission', async (t) => {
  const { root, thread } = await fixture(t);
  const requestId = randomUUID();
  let count = 0;
  function sender(kind) {
    const node = new LocalNode({ socket: 'test' });
    t.after(() => node.close());
    node.journal = new PromptJournal(root);
    node.deliverPrompt = async (...args) => { count++; const entry = { kind, thread }; node.agentProcesses.set(entry, { pid: 10, proc_start_ticks: 20 }); args[6](entry); return { after: 2 }; };
    return (text) => node.request('prompt', { agent: 'x', thread, pane: '1.2.3.4', requestId, text, protocolVersion: 1 });
  }
  const first = await sender('codex')('one');
  assert.equal(first.protocolReceipt.provider, 'codex');
  assert.deepEqual(await sender('codex')('one'), first);
  await assert.rejects(sender('codex')('two'), { status: 409 });
  assert.equal(count, 1);
});

test('reconnect reads back through unfinished tools and deduplicates overlapping history', async () => {
  const history = new HistoryReplay();
  history.commit('t', { messages: [{ id: 2, tools: [{ state: 'running' }] }, { id: 8 }] });
  const read = async (before) => before === 10
    ? { messages: [{ id: 6 }, { id: 8 }, { id: 10, text: 'old' }], before: 6 }
    : { messages: [{ id: 2, tools: [{ state: 'finished' }] }], before: 2 };
  const last = { messages: [{ id: 10, text: 'new' }], before: 10 };
  assert.equal(await history.recover(last, read, () => false), undefined);
  const page = await history.recover(last, read, () => true);
  assert.deepEqual(page.messages.map((row) => row.id), [2, 6, 8, 10]);
  assert.equal(page.messages.at(-1).text, 'new');
  history.commit('t', page);
  assert.equal(await history.recover(last, () => assert.fail(), () => true), last);
});

test('OSC fragments report only status and preserve original terminal bytes', async (t) => {
  const node = new LocalNode({});
  t.after(() => node.close());
  const watch = { frames: [], seq: 0, bytes: 0 };
  for (const chunk of ['before\x1b]750', '1;state=working;app=traecli\x07after']) node.append(watch, Buffer.from(chunk));
  assert.equal(watch.programState, 'working');
  assert.equal(Buffer.concat(watch.frames.map((f) => f.chunk)).toString(), 'before\x1b]7501;state=working;app=traecli\x07after');
  node.append(watch, Buffer.from('\x1b]7501;state=clear\x07'));
  assert.equal(watch.programState, null);
});

test('connector rechecks the process, canonical turn and terminal draft before steering', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { root, source, thread, turn, state } = await fixture(t);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(source.binding.database);
  db.exec('CREATE TABLE thread_turns(thread_id,turn_id,rollout_ordinal,status)');
  db.prepare('INSERT INTO thread_turns VALUES(?,?,1,?)').run(thread, turn, 'inProgress');
  db.close();
  const node = new LocalNode({ socket: 'test' });
  t.after(() => node.close());
  node.journal = new PromptJournal(root);
  const entry = { kind: 'trae', thread, pane: {}, state: 'working' };
  node.agentProcesses.set(entry, { pid: process.pid,
    proc_start_ticks: Number((await readFile('/proc/self/stat', 'utf8')).split(') ')[1].split(' ')[19]) });
  node.agentHistories.set(entry, source);
  node.chatAgent = async () => entry;
  node.history.endOffset = async () => 5;
  const line = '──────────────────────────';
  let draft = true;
  node.agentScreen = async () => ({
    text: ['✦ Working… (5s • esc to interrupt)', '└ Tip: Use /review', line, draft ? '❯ Terminal draft' : '❯', '', line,
      '  GPT · Context 100% left · /work'].join('\n'), x: draft ? 16 : 2, cursor: 4, bracketed: true,
  });
  const send = (turnId) => node.request('steer-prompt', { thread, agent: 'x', pane: '1.2.3.4', turnId,
    requestId: randomUUID(), text: 'adjust' });
  await assert.rejects(send(turn), { status: 409 });
  draft = false;
  await assert.rejects(send(randomUUID()), { status: 409 });
  assert.equal(state.writes.length, 0);
  assert.equal((await send(turn)).steered, true);
  assert.equal(state.writes.length, 1);
});

test('Codex uses its client message id, guards its composer and refuses a stale turn', { skip: process.platform !== 'linux' }, async (t) => {
  const { root, source, thread, turn, state } = await fixture(t);
  const node = new LocalNode({ socket: 'test' });
  t.after(() => node.close());
  node.env.WORKBENCH_WEB_CODEX_SOCKET = await steeringSocket(source, thread);
  node.journal = new PromptJournal(root);
  const entry = { kind: 'codex', thread, pane: {}, state: 'working' };
  node.agentProcesses.set(entry, { pid: process.pid,
    proc_start_ticks: Number((await readFile('/proc/self/stat', 'utf8')).split(') ')[1].split(' ')[19]) });
  node.chatAgent = async () => entry;
  node.history.endOffset = async () => 7;
  node.history.page = async () => ({ turn: { state: 'running', id: turn } });
  let draft = true;
  node.requireEmptyCodexComposer = async () => { if (draft) throw new Error('draft'); };
  const args = { thread, agent: 'x', pane: '1.2.3.4', turnId: turn, requestId: randomUUID(), text: 'adjust' };
  await assert.rejects(node.request('steer-prompt', args), { status: 409 });
  draft = false;
  await assert.rejects(node.request('steer-prompt', { ...args, turnId: randomUUID() }), { status: 409 });
  const delivered = await node.request('steer-prompt', args);
  assert.equal(delivered.protocolReceipt.provider, 'codex');
  assert.deepEqual(await node.request('steer-prompt', args), delivered);
  assert.deepEqual(state.writes, [{ threadId: thread, expectedTurnId: turn, clientUserMessageId: args.requestId,
    input: [{ type: 'text', text: 'adjust', text_elements: [] }] }]);
});

test('Antigravity manual hold and queue receipts do not imply delivery', async (t) => {
  const node = new LocalNode({ socket: 'test' });
  t.after(() => node.close());
  for (const manual of [false, true]) {
    const requestId = randomUUID();
    node.queueAntigravityPrompt = async () => ({ queueId: requestId, queued: true, manual });
    const { protocolReceipt } = await node.request('queue-prompt', { requestId, defer: 'antigravity', protocolVersion: 1 });
    assert.deepEqual(protocolReceipt, { requestId, provider: 'antigravity', stages: [manual ? 'held' : 'queued'] });
  }
});
