import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { WebSocket } from 'ws';
import { Auth } from '../auth.mjs';
import { nodeProtocol } from '../connector.mjs';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';
import { WorkspaceCatalog } from '../workspace-catalog.mjs';

const catalog = (title) => ({ snapshotAvailable: true, agents: [{ id: title, title }] });
const withScope = (...ids) => () => (id) => ids.includes(id);
const require = createRequire(import.meta.url);
let playwright;
if (process.platform !== 'android') try { playwright = require('playwright'); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

test('catalog single-flights clients per node and filter, keeping a bounded stale snapshot', async () => {
  let now = 1000;
  let localReads = 0;
  let slowReads = 0;
  let slow = Promise.withResolvers();
  const local = { request: (_method, { hidden }) => catalog('local-' + (++localReads) + hidden.join('/')) };
  const peer = { request: () => { slowReads++; return slow.promise; } };
  const nodes = new Map([['local', local], ['peer', peer]]);
  const service = new WorkspaceCatalog({
    inventory: () => [...nodes.keys()].map((id) => ({ id, state: 'online' })),
    lookup: (id) => nodes.get(id), pinnedOrders: () => ({}), wait: 15, now: () => now,
  });
  const both = withScope('local', 'peer');
  const [tabA, tabB, localOnly] = await Promise.all([
    service.read(['idle', 'done'], both), service.read(['done', 'idle', 'idle'], both),
    service.read(['done', 'idle'], withScope('local')),
  ]);
  assert.deepEqual(tabA, tabB);
  assert.deepEqual(localOnly.nodes, [tabA.nodes[0]]);
  assert.deepEqual([localReads, slowReads], [1, 1]);
  assert.equal(tabA.nodes[0].agents[0].title, 'local-1done/idle');
  assert.deepEqual(tabA.nodes[1], { id: 'peer', state: 'online', snapshotAvailable: false });

  slow.resolve(catalog('peer-first'));
  await slow.promise;
  assert.equal((await service.read(['idle', 'done'], both)).nodes[1].agents[0].title, 'peer-first');

  now = 4000;
  slow = Promise.withResolvers();
  const late = await service.read(['idle', 'done'], both);
  assert.equal(late.nodes[0].agents[0].title, 'local-2done/idle');
  assert.equal(late.nodes[1].agents[0].title, 'peer-first');
  assert.equal(late.nodes[1].catalogStale, undefined);

  now = 5200;
  slow.resolve(catalog('peer-second'));
  await delay(0);
  now = 7000;
  slow = Promise.withResolvers();
  const nextPoll = await service.read(['idle', 'done'], both);
  assert.equal(nextPoll.nodes[1].agents[0].title, 'peer-second');
  assert.equal(nextPoll.nodes[1].catalogStale, undefined);

  now = 12001;
  const stale = await service.read(['idle', 'done'], both);
  assert.equal(stale.nodes[1].agents[0].title, 'peer-second');
  assert.equal(stale.nodes[1].catalogStale, true);
  now = 20201;
  assert.deepEqual((await service.read(['idle', 'done'], both)).nodes[1], {
    id: 'peer', state: 'online', snapshotAvailable: false,
  });

  const isolated = await service.read(['working'], withScope('local'));
  assert.equal(isolated.nodes[0].agents[0].title, 'local-6working');
  assert.equal(slowReads, 3);
  slow.resolve(catalog('peer-late'));
});

test('a failed or invalidated catalog read makes even a recent snapshot stale until renewed', async () => {
  let now = 1000;
  let reply = () => catalog('initial');
  const peer = { request: () => reply() };
  const service = new WorkspaceCatalog({
    inventory: () => [{ id: 'peer', state: 'online' }],
    lookup: () => peer, pinnedOrders: () => ({}), wait: 15, now: () => now,
  });
  const read = async () => (await service.read([], withScope('peer'))).nodes[0];
  assert.equal((await read()).catalogStale, undefined);
  now = 2000;
  reply = () => { throw new Error('Local fixture lost its catalog'); };
  assert.equal((await read()).catalogStale, true);
  now = 3000;
  reply = () => catalog('renewed');
  assert.equal((await read()).catalogStale, undefined);
  const held = Promise.withResolvers();
  reply = () => held.promise;
  service.invalidate('peer');
  const afterWrite = await read();
  assert.equal(afterWrite.agents[0].title, 'renewed');
  assert.equal(afterWrite.catalogStale, true);
  held.resolve(catalog('after write'));
});

test('a directory mutation starts a fresh read only for its node and discards the pre-mutation reply', async () => {
  const before = Promise.withResolvers();
  const started = Promise.withResolvers();
  let reads = 0;
  let peers = 0;
  const local = { request: () => {
    if (++reads !== 1) return catalog('after');
    started.resolve();
    return before.promise;
  } };
  const peer = { request: () => { peers++; return catalog('unaffected'); } };
  const service = new WorkspaceCatalog({
    inventory: () => [{ id: 'local', state: 'online' }, { id: 'peer', state: 'online' }],
    lookup: (id) => id === 'local' ? local : peer, pinnedOrders: () => ({}), wait: 20,
  });
  const both = withScope('local', 'peer');
  const oldRequest = service.read([], both);
  await started.promise;
  service.invalidate('local');
  const fresh = await service.read([], both);
  before.resolve(catalog('before'));
  assert.deepEqual(await oldRequest, fresh);
  assert.deepEqual(await service.read([], both), fresh);
  assert.deepEqual(fresh.nodes.map((node) => node.agents[0].title), ['after', 'unaffected']);
  assert.deepEqual([reads, peers], [2, 1]);
});

async function browserPort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  const closed = once(probe, 'close');
  probe.close();
  await closed;
  return port;
}

async function fixture(t, request, { loopback = false } = {}) {
  const portWanted = loopback ? await browserPort() : 0;
  const origin = loopback ? 'http://localhost:' + portWanted : 'https://catalog.workbench.test';
  const state = await mkdtemp(join(tmpdir(), 'wb-catalog-'));
  const store = new Store(state);
  const paired = store.enroll(store.issue('node', 'peer'));
  store.writeKeys([
    { id: 'owner-key' },
    { id: 'viewer-key', grant: store.validateGrant({ role: 'viewer', nodes: ['peer'] }) },
    { id: 'local-key', grant: store.validateGrant({ role: 'viewer', nodes: ['local'] }) },
  ]);
  const auth = new Auth(store, new URL(origin));
  const cookies = Object.fromEntries(['owner', 'viewer', 'local'].map((id) =>
    [id, auth.issueSession(id + '-key').split(';')[0]]));
  const gateway = await startServer({ local: { request, cleanup() {}, close() {} }, localName: 'fixture',
    store, listen: '127.0.0.1:' + portWanted, origin });
  const { port } = gateway.address;
  const sockets = new Set();
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await gateway.close();
    await rm(state, { recursive: true, force: true });
  });
  const connect = async (handle, { id, credential } = paired) => {
    const socket = new WebSocket('ws://127.0.0.1:' + port + '/node/control', {
      headers: { 'x-workbench-node': id, authorization: 'Bearer ' + credential, 'x-workbench-protocol': nodeProtocol },
    });
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('message', async (raw) => {
      const packet = JSON.parse(raw);
      const result = await handle(packet.method, packet.args);
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: packet.id, result }));
    });
    await once(socket, 'open');
    return socket;
  };
  const call = (path, actor = 'owner', body) => fetch('http://127.0.0.1:' + port + path, {
    headers: { Cookie: cookies[actor], ...(body && { Origin: origin, 'Content-Type': 'application/json' }) },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  const workspace = (actor, query = '') => call('/api/workspace' + query, actor);
  return { store, connect, workspace, call, browserOrigin: 'http://localhost:' + port };
}

test('workspace publishes the fast node to two clients while keeping the slow node scoped', async (t) => {
  const hold = Promise.withResolvers();
  const started = Promise.withResolvers();
  let localReads = 0;
  let peerReads = 0;
  const { connect, workspace } = await fixture(t, (method) => {
    assert.equal(method, 'catalog');
    localReads++;
    return catalog('fast');
  });
  await connect(() => {
    peerReads++;
    started.resolve();
    return hold.promise;
  });
  const tabs = [workspace('owner'), workspace('owner'), workspace('local')];
  await started.promise;
  const [a, b, localOnly] = await Promise.all(tabs.map(async (response) => (await response).json()));
  assert.deepEqual(a, b);
  assert.deepEqual(localOnly.nodes, [a.nodes[0]]);
  assert.equal(a.nodes[0].agents[0].title, 'fast');
  assert.equal(a.nodes[1].id, 'peer');
  assert.equal(a.nodes[1].snapshotAvailable, false);
  assert.deepEqual([localReads, peerReads], [1, 1]);

  hold.resolve(catalog('now available'));
  let nodes;
  for (let attempt = 0; attempt < 25; attempt++) {
    ({ nodes } = await (await workspace('viewer')).json());
    if (nodes[0]?.snapshotAvailable) break;
    await delay(20);
  }
  assert.deepEqual(nodes.map(({ id, agents }) => [id, agents[0].title]), [['peer', 'now available']]);
});

test('two browser tabs render the fast directory before a connector replies', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const hold = Promise.withResolvers();
  const title = (label, index) => ({ snapshotAvailable: true, agents: [{
    id: 'agent-' + index, title: label, kind: 'codex', state: 'idle',
    pane: { key: '1.2.3.' + index, pane: '%' + index, window: '@1', session: '$2' },
  }] });
  const { connect, browserOrigin } = await fixture(t, (method) =>
    method === 'catalog' ? title('Fast fixture agent', 1) : {}, { loopback: true });
  let peerReads = 0;
  await connect(() => { peerReads++; return hold.promise; });
  const browser = await playwright.chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const pages = await Promise.all([context.newPage(), context.newPage()]);
    await Promise.all(pages.map(async (page) => {
      await page.goto(browserOrigin + '/agents');
      await page.locator('#groups').getByText('Fast fixture agent', { exact: true }).waitFor({ timeout: 8000 });
    }));
    assert.equal(peerReads, 1);
    hold.resolve(title('Slow fixture agent', 2));
    await pages[0].bringToFront();
    await pages[0].locator('#groups').getByText('Slow fixture agent', { exact: true }).waitFor({ timeout: 8000 });
  } finally {
    hold.resolve(title('Slow fixture agent', 2));
    await browser.close();
  }
});

test('workspace rechecks the browser grant and discards replies from a rotated node connection', async (t) => {
  const oldReply = Promise.withResolvers();
  const oldStarted = Promise.withResolvers();
  const { call, store, connect, workspace } = await fixture(t, () => catalog('local'));
  const old = await connect((_method, { hidden }) => {
    if (hidden.includes('done')) { oldStarted.resolve(); return oldReply.promise; }
    return catalog('old connector');
  });
  assert.equal((await (await workspace('viewer')).json()).nodes[0].agents[0].title, 'old connector');

  const waiting = workspace('viewer', '?hide=done');
  await oldStarted.promise;
  const update = await call('/api/passkeys/access', 'owner', { id: 'viewer-key', grant: { role: 'viewer', nodes: ['local'] } });
  assert.equal(update.status, 200);
  assert.equal((await waiting).status, 401);

  store.revokeNode('peer');
  oldReply.resolve(catalog('old reply'));
  assert.deepEqual((await (await workspace('owner')).json()).nodes.map(({ id }) => id), ['local']);
  const rotated = store.enroll(store.issue('node', 'peer'));
  const closed = old.readyState === WebSocket.CLOSED ? null : once(old, 'close');
  await connect(() => catalog('new connector'), rotated);
  await closed;
  const { nodes } = await (await workspace('owner')).json();
  assert.deepEqual(nodes.map(({ id, agents }) => [id, agents[0].title]), [['local', 'local'], ['peer', 'new connector']]);
  assert.equal((await workspace('viewer')).status, 401);
  assert.deepEqual((await (await workspace('local')).json()).nodes.map(({ id }) => id), ['local']);
});

test('the gateway normalizes V1 legacy and explicit launch options within the node grant', async (t) => {
  const oldOptions = { providers: [{ id: 'codex' }, { id: 'gemini' }, { id: 'dsh', managed: true }],
    models: [{ id: 'legacy', efforts: ['high'] }], lastAgent: { tool: 'codex', model: 'legacy' } };
  const currentOptions = { providers: [
    { id: 'codex', managed: false, controls: [], models: [] },
    { id: 'opencode', managed: true, controls: [], modelWritable: false, models: [{ id: 'open/model' }] },
    { id: 'claude', available: false },
    { id: 'traex', managed: true, customModel: false, models: [{ id: 'inactive', available: false }, { id: 'live' }] },
  ], models: [{ id: 'ignored fallback' }] };
  const { call, connect } = await fixture(t, (method, { target }) => {
    assert.equal(method, 'launch-options');
    assert.equal(target, 'agent');
    return oldOptions;
  });
  await connect((method, { target }) => {
    assert.equal(method, 'launch-options');
    assert.equal(target, 'managed');
    return currentOptions;
  });
  const legacy = await (await call('/api/agent-launch-options?node=local&target=agent')).json();
  assert.deepEqual(legacy.providers.map(({ id }) => id), ['codex', 'dsh']);
  assert.deepEqual(legacy.providers[0].models, [{ id: 'legacy', label: 'legacy', efforts: ['high'] }]);
  assert.deepEqual(legacy.providers[0].controls, ['permission', 'speed']);
  assert.equal(legacy.providers[0].managed, true);
  assert.equal(legacy.providers[1].customModel, false);
  assert.deepEqual(legacy.lastAgent, oldOptions.lastAgent);

  const modern = '/api/agent-launch-options?node=peer&target=executor';
  assert.equal((await call(modern, 'local')).status, 403);
  const current = await (await call(modern, 'viewer')).json();
  assert.deepEqual(current.providers.map(({ id }) => id), ['codex', 'opencode', 'traex']);
  assert.deepEqual(current.providers[0], { id: 'codex', name: 'codex', managed: false, controls: [], models: [] });
  assert.equal(current.providers[1].modelWritable, false);
  assert.equal(current.providers[1].customModel, false);
  assert.deepEqual(current.providers[1].models, []);
  assert.deepEqual(current.providers[2].models, [{ id: 'live', label: 'live', efforts: [] }]);
  assert.deepEqual(current.models, []);
});
