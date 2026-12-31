import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
import { LocalNode } from '../tmux.mjs';
import { WorkspaceCatalog, browserCatalog } from '../workspace-catalog.mjs';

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

test('a progressive catalog publishes local changes without waiting for peers and rechecks access after roster work', async () => {
  const held = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const started = Promise.withResolvers();
  let calls = 0;
  const local = { request: () => catalog('local-' + ++calls) };
  const peer = { request: () => { started.resolve(); return held.promise; } };
  const service = new WorkspaceCatalog({
    inventory: () => ['local', 'peer'].map((id) => ({ id, state: 'online' })),
    lookup: (id) => id === 'local' ? local : peer, pinnedOrders: () => ({}), wait: 2000,
  });
  const both = withScope('local', 'peer');
  const read = () => service.read([], both, { progressive: true });
  let visible = true;
  const constrained = service.read([], () => (id) => id === 'local' || visible, { progressive: true, ready: ready.promise });
  try {
    await started.promise;
    const first = await Promise.race([read(), delay(500, null, { ref: false })]);
    assert.equal(first?.nodes[0].agents[0].id, 'local-1');
    assert.equal(first.pending, true);
    assert.equal(first.nodes[1].snapshotAvailable, false);
    visible = false;
    ready.resolve();
    assert.deepEqual(await constrained, { nodes: [first.nodes[0]] });
    service.invalidate('local');
    const changed = await read();
    assert.equal(changed.nodes[0].agents[0].id, 'local-2');
    assert.equal(changed.pending, true);
  } finally {
    ready.resolve();
    held.resolve(catalog('late'));
  }
  await delay(0);
  const final = await read();
  assert.equal(final.pending, undefined);
  assert.equal(final.nodes[1].agents[0].id, 'late');
  assert.equal(calls, 2);
});

test('browser validators ignore only terminal cursor motion and still expose pending, stale and grant changes', () => {
  const pane = { key: '1.2.3.4', pane: '%3', x: 8, y: 11, inMode: false };
  const node = { ...catalog('agent'), id: 'local', terminals: [{ pane }] };
  const first = browserCatalog({ nodes: [node] });
  assert.deepEqual(JSON.parse(first.body).nodes[0].terminals[0].pane, { key: pane.key, pane: pane.pane, inMode: false });
  pane.x++;
  const same = browserCatalog({ nodes: [node], pending: true }, first.tag);
  assert.equal(same.pending, true);
  assert.equal(same.body, null);
  for (const changed of [{ nodes: [] }, { nodes: [{ ...node, catalogStale: true }] },
    { nodes: [node], directionAssignments: [{ revision: 2 }] }, { nodes: [{ ...node, executorExits: [{}] }] }]) {
    assert.ok(browserCatalog(changed, first.tag).body);
  }
  pane.inMode = true;
  assert.ok(browserCatalog({ nodes: [node] }, first.tag).body);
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

test('an old response cannot carry an Agent across a connector or access change', async () => {
  let now = 1000;
  let online = true;
  let authorized = true;
  let reply = catalog('First instance');
  const previous = { request: () => reply };
  let machine = previous;
  const service = new WorkspaceCatalog({
    inventory: () => [{ id: 'peer', state: online ? 'online' : 'offline' }],
    lookup: () => online ? machine : null, pinnedOrders: () => ({}), wait: 15, now: () => now,
  });
  const read = () => service.read([], () => () => authorized);
  assert.equal((await read()).nodes[0].agents[0].id, 'First instance');

  now += 6000;
  const pending = Promise.withResolvers();
  reply = pending.promise;
  const stale = await read();
  assert.equal(stale.nodes[0].catalogStale, true);
  assert.equal(stale.nodes[0].agents[0].id, 'First instance');

  online = false;
  service.forget('peer', previous);
  assert.deepEqual((await read()).nodes, [{ id: 'peer', state: 'offline' }]);
  const reconnect = Promise.withResolvers();
  machine = { request: () => reconnect.promise };
  online = true;
  const checking = read();
  authorized = false;
  pending.resolve(catalog('Old reply'));
  assert.deepEqual((await checking).nodes, []);
  authorized = true;
  assert.deepEqual((await read()).nodes, [{ id: 'peer', state: 'online', snapshotAvailable: false }]);
  reconnect.resolve(catalog('New instance'));
  await delay(0);
  const [fresh] = (await read()).nodes;
  assert.equal(fresh.agents[0].id, 'New instance');
  assert.equal(fresh.catalogStale, undefined);
});

test('a tmux Session leaves the catalog when its last user pane exits', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-ended-'));
  const socket = join(directory, 'tmux.sock');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8' }).trim();
  t.after(async () => {
    try { tmux('kill-server'); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const pane = tmux('-f', '/dev/null', 'new-session', '-ds', 'fixture', '-PF', '#{pane_id}', 'exec /bin/sh -i');
  const id = tmux('display-message', '-pt', pane, '#{session_id}');
  tmux('set-option', '-w', '-t', pane, 'remain-on-exit', 'on');
  const sidebar = tmux('split-window', '-dt', pane, '-PF', '#{pane_id}', 'sleep 60');
  tmux('set-option', '-p', '-t', sidebar, '@pane_role', 'sidebar');
  const node = new LocalNode({ socket, core: '/bin/false' });
  t.after(() => node.close());
  const archived = [{ id: 'history', terminatedAt: 1 }];
  node.snapshot = () => ({
    sessions: [{ session_id: id, session_name: 'fixture', last_active_pane_id: pane }],
    sidebar: { sessionRows: [id], pinnedSessions: [id] },
  });
  const createCatalog = () => new WorkspaceCatalog({
    inventory: () => [{ id: 'local', state: 'online' }],
    lookup: () => node,
    pinnedOrders: () => ({}),
    wait: 4000,
  });
  const catalog = createCatalog();
  // Include the same archived history on each read to check that only Sessions change.
  const request = node.request.bind(node);
  node.request = async (...args) => ({ ...await request(...args), terminatedAgents: archived });
  const read = async (service = catalog) => (await service.read([], withScope('local'))).nodes[0];
  assert.deepEqual((await read()).sessions.map(({ id }) => id), [id]);
  tmux('send-keys', '-t', pane, 'exit', 'Enter');
  for (let i = 0; i < 40 && tmux('display-message', '-pt', pane, '#{pane_dead}') !== '1'; i++) await delay(25);
  assert.equal(tmux('display-message', '-pt', pane, '#{pane_dead}'), '1');
  assert.equal(tmux('display-message', '-pt', sidebar, '#{pane_dead}'), '0');
  assert.equal((await node.catalog(true)).sessions[0].retainedOnly, true);
  catalog.invalidate('local');
  for (const service of [catalog, createCatalog()]) {
    const record = await read(service);
    assert.equal(record.snapshotAvailable, true);
    assert.deepEqual(record.sessions, []);
    assert.deepEqual(record.sidebar.sessionRows, []);
    assert.deepEqual(record.sidebar.pinnedSessions, []);
    assert.deepEqual(record.terminatedAgents, archived);
  }
  const revived = tmux('split-window', '-dt', sidebar, '-PF', '#{pane_id}', 'sleep 60');
  catalog.invalidate('local');
  assert.deepEqual((await read()).sessions.map(({ id }) => id), [id]);
  const tmuxCall = node.tmux.bind(node);
  const pidField = new RegExp('^(' + revived + '\\|[^|]+\\|[^|]+\\|)[^|]*', 'm');
  node.tmux = async (args) => {
    const result = await tmuxCall(args);
    // An unaddressable live pane still prevents a dead-only classification.
    return args[0] === 'list-panes' ? result.replace(pidField, '$1') : result;
  };
  catalog.invalidate('local');
  const [unaddressable] = (await read()).sessions;
  assert.equal(unaddressable.id, id);
  assert.equal(unaddressable.pane, undefined);
  assert.equal(unaddressable.closeKey, undefined);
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

async function fixture(t, request, { loopback = false, kanbanCall, directionAssignments, executorHandoffCapabilities } = {}) {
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
  const gateway = await startServer({ local: { request, kanbanCall, directionAssignments, executorHandoffCapabilities, cleanup() {}, close() {},
    ...(directionAssignments && { kanbanBridgeInfo: () => ({ socket: join(state, 'tasks.sock'), marker: join(state, 'route.json') }) }),
  }, localName: 'fixture', sharedTasks: Boolean(directionAssignments), store, listen: '127.0.0.1:' + portWanted, origin });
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
  const call = (path, actor = 'owner', body, headers) => fetch('http://127.0.0.1:' + port + path, {
    headers: { Cookie: cookies[actor], ...(body && { Origin: origin, 'Content-Type': 'application/json' }), ...headers },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  const workspace = (actor, query = '') => call('/api/workspace' + query, actor);
  return { store, connect, workspace, call, browserOrigin: 'http://localhost:' + port };
}

test('workspace validators apply only after fresh access checks and retain the legacy representation', async (t) => {
  const pane = { key: '1.2.3.4', pane: '%3', x: 4, y: 9 };
  const local = { ...catalog('local'), terminals: [{ pane }] };
  const { workspace, call } = await fixture(t, () => local);
  const read = (tag, actor) => call('/api/workspace', actor, null, {
    'x-workbench-catalog': '1', ...(tag && { 'if-none-match': tag }),
  });
  const first = await read();
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const tag = first.headers.get('etag');
  assert.ok(tag);
  assert.equal((await first.json()).nodes[0].terminals[0].pane.x, undefined);
  assert.equal((await read(tag)).status, 304);
  const legacy = await workspace('owner');
  assert.equal((await legacy.json()).nodes[0].terminals[0].pane.x, 4);
  const changed = await read(tag, 'viewer');
  assert.equal(changed.status, 200);
  assert.deepEqual((await changed.json()).nodes.map(({ id }) => id), ['peer']);
  const denied = await call('/api/workspace', 'owner', null, {
    Cookie: '', 'x-workbench-catalog': '1', 'if-none-match': tag,
  });
  assert.equal(denied.status, 401);
  await denied.body.cancel();
});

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

test('legacy retained Sessions stay hidden across connector reconnects and viewer scope', async (t) => {
  const active = { id: '$1', pane: { key: '1.2.3.4' }, windows: [] };
  const retained = { id: '$1', closeKey: '5.6.7.8', canClose: true, windows: [] };
  const unknown = { id: '$2', windows: [] };
  const reply = (...sessions) => ({ snapshotAvailable: true, sessions,
    sidebar: { pinnedSessions: sessions.map(({ id }) => id) } });
  const { connect, workspace, call } = await fixture(t, () => reply(active));
  const read = async (actor) => (await (await workspace(actor)).json()).nodes;
  const peer = await connect(() => reply(retained, unknown));
  const online = await read('owner');
  assert.deepEqual(online.map(({ id, sessions }) => [id, sessions.map((session) => session.id)]),
    [['local', ['$1']], ['peer', ['$2']]]);
  assert.deepEqual(online[1].sidebar.pinnedSessions, ['$2']);
  assert.deepEqual((await read('viewer')).map(({ id }) => id), ['peer']);
  const protectedClose = await call('/api/close', 'viewer',
    { node: 'peer', scope: 'session', session: retained.id, pane: retained.closeKey });
  assert.equal(protectedClose.status, 403);
  const closed = once(peer, 'close');
  peer.close();
  await closed;
  const [offline] = await read('viewer');
  assert.equal(offline.state, 'offline');
  assert.equal(offline.sessions, undefined);
  await connect(() => reply(retained, { ...active, id: '$3' }));
  const [reconnected] = await read('viewer');
  assert.equal(reconnected.state, 'online');
  assert.deepEqual(reconnected.sessions.map(({ id }) => id), ['$3']);
});

test('Agent dots keep a bounded last known color during catalog delays and distinguish a disconnected peer', {
  skip: !playwright, timeout: 60_000,
}, async (t) => {
  const agent = (title, index, state) => ({
    id: 'agent-' + index, title, state, kind: 'codex',
    pane: { key: '1.2.' + index + '.4', pane: '%' + index, session: '$2', window: '@' + index },
  });
  const local = agent('Local Agent', 3, 'done');
  const oldAgents = [agent('Remote working', 4, 'working'), agent('Remote idle', 5, 'idle')];
  const nextAgent = agent('Replacement Agent', 6, 'blocked');
  const asCatalog = (agents) => ({ snapshotAvailable: true, agents });
  const { connect, browserOrigin } = await fixture(t, () => asCatalog([local]), {
    loopback: true, directionAssignments: async () => [], kanbanCall: async () => ({ deliveries: [] }),
  });
  let remoteReply = asCatalog(oldAgents);
  const peer = await connect(() => remoteReply);
  const browser = await playwright.chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(9000);
  await page.goto(browserOrigin + '/agents');
  const groups = page.locator('#groups');
  const row = (item) => groups.locator('.record-row').filter({ hasText: item.title });
  const badge = (item) => row(item).locator('.record-state');
  const color = (item) => row(item).locator('.state-dot').evaluate((dot) => getComputedStyle(dot).backgroundColor);
  const remoteStatus = page.locator('#toast[data-node-status] li').filter({ hasText: 'peer' });
  await row(oldAgents[0]).waitFor();
  const colors = await Promise.all([local, ...oldAgents].map(color));
  assert.equal(new Set(colors).size, 3);

  const firstDelay = Promise.withResolvers();
  remoteReply = firstDelay.promise;
  for (const item of oldAgents) {
    await row(item).locator('.record-state:is([data-tooltip="Snapshot delayed"], [data-tooltip^="Last known status:"])')
      .waitFor({ timeout: 13_000 });
  }
  assert.deepEqual(await Promise.all([local, ...oldAgents].map(color)), colors);
  assert.equal(await badge(oldAgents[0]).getAttribute('data-tooltip'), 'Last known status: Working');
  assert.equal(await row(oldAgents[1]).locator('.state-dot').evaluate((dot) => getComputedStyle(dot).outlineStyle), 'dashed');
  await remoteStatus.getByText('Snapshot delayed', { exact: true }).waitFor();
  assert.equal(await badge(local).getAttribute('data-tooltip'), 'Done');
  firstDelay.resolve(asCatalog(oldAgents));
  remoteReply = asCatalog(oldAgents);
  await remoteStatus.waitFor({ state: 'detached' });
  assert.equal(await badge(oldAgents[0]).getAttribute('data-tooltip'), 'Working');

  const secondDelay = Promise.withResolvers();
  remoteReply = secondDelay.promise;
  await remoteStatus.getByText('Snapshot delayed', { exact: true }).waitFor({ timeout: 13_000 });
  await remoteStatus.getByText('Snapshot unavailable', { exact: true }).waitFor({ timeout: 15_000 });
  assert.equal(await row(oldAgents[0]).count(), 0);
  assert.equal(await color(local), colors[0]);

  const disconnected = once(peer, 'close');
  peer.terminate();
  await disconnected;
  await remoteStatus.getByText('Offline', { exact: true }).waitFor();
  const reconnect = Promise.withResolvers();
  let reconnectedReply = reconnect.promise;
  await connect(() => reconnectedReply);
  await remoteStatus.getByText('Snapshot unavailable', { exact: true }).waitFor();
  secondDelay.resolve(asCatalog(oldAgents));
  assert.equal(await row(oldAgents[0]).count(), 0);
  reconnect.resolve(asCatalog([{ ...nextAgent, state: 'unknown' }]));
  await row(nextAgent).waitFor();
  await remoteStatus.waitFor({ state: 'detached' });
  assert.equal(await badge(nextAgent).getAttribute('data-tooltip'), 'Checking');
  reconnectedReply = asCatalog([nextAgent]);
  await row(nextAgent).locator('.record-state[data-tooltip="Blocked"]').waitFor();
  assert.equal(await badge(nextAgent).getAttribute('data-tooltip'), 'Blocked');
  assert.equal(await badge(nextAgent).getAttribute('data-stale'), null);
  assert.equal(await row(oldAgents[0]).count(), 0);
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

test('message queues route to the requested node with read access and check the thread in its reply', async (t) => {
  const thread = '01944000-1111-7777-aaaa-555555555555';
  const target = { agent: 'agent-fixture', pane: '1.2.3.4', thread };
  const read = (method, args, text) => {
    assert.equal(method, 'chat-queue');
    assert.deepEqual(args, target);
    return { thread, items: [{ text }] };
  };
  const { call, connect } = await fixture(t, (method, args) => read(method, args, 'local payload'));
  let peerReads = 0;
  let replyThread = thread;
  await connect((method, args) => {
    peerReads++;
    return { ...read(method, args, 'paired payload'), thread: replyThread };
  });
  const path = '/api/chat-queue?' + new URLSearchParams(target);
  assert.equal((await call(path + '&node=peer', 'local')).status, 403);
  assert.equal(peerReads, 0);
  assert.equal((await call(path, 'viewer')).status, 403);
  assert.equal((await (await call(path + '&node=peer', 'viewer')).json()).items[0].text, 'paired payload');
  assert.equal((await (await call(path, 'local')).json()).items[0].text, 'local payload');
  replyThread = '01944000-2222-7777-aaaa-555555555555';
  assert.equal((await call(path + '&node=peer', 'viewer')).status, 409);
});

test('an older connector advertises and starts native CLIs after its bridge choices are retired', async (t) => {
  const saved = (tool) => ({ tool, preset: 'single', model: 'workbench-trae/DeepSeek-V4.1-Flash', effort: 'high' });
  const options = {
    providers: ['claude-trae', 'claude', 'opencode-trae', 'opencode', 'pi-trae', 'pi', 'traex']
      .map((id) => ({ id, managed: true })),
    lastAgent: saved('opencode-trae'), lastDirection: saved('claude-trae'), lastExecutor: saved('pi-trae'),
  };
  const writes = [];
  const { call, connect } = await fixture(t, () => ({}));
  await connect((method, args) => {
    if (method === 'launch-options') return options;
    writes.push({ method, profile: args.profile });
    return {};
  });
  const response = await call('/api/agent-launch-options?node=peer&target=agent', 'owner');
  const result = await response.json();
  assert.deepEqual(result.providers.map(({ id }) => id), ['claude', 'opencode', 'pi', 'traex']);
  const [claude, opencode, pi] = ['claude', 'opencode', 'pi'].map((tool) => ({ tool, preset: 'single' }));
  assert.deepEqual([result.lastDirection, result.lastAgent, result.lastExecutor], [claude, opencode, pi]);
  const post = (path, input) => call(path, 'owner', { node: 'peer', ...input });
  assert.equal((await post('/api/agents', { newSession: 'Quick Agent' })).status, 201);
  assert.equal((await post('/api/agents', { newSession: 'Owner', role: 'direction' })).status, 201);
  assert.equal((await post('/api/agents', { session: '$2', pane: '1.2.3.4', role: 'subagent' })).status, 409);
  assert.equal((await post('/api/subdirections', { profile: saved('pi-trae') })).status, 400);
  assert.deepEqual(writes, [
    { method: 'launch', profile: opencode },
    { method: 'launch', profile: claude },
  ]);
});

test('dragging an Executor retries its card handoff without moving twice', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const [from, to] = ['7d36225c-eaa9-4008-a0d3-24afb0da4c39', '4910388c-a17d-48f5-9e30-02e0333cfca0'];
  const source = { id: '$3', title: 'Old direction', moveDirection: from };
  const destination = { id: '$6', title: 'New direction', moveDirection: to };
  const owner = (session, n) => ({
    id: 'owner-' + n, title: session.title, expert: true, direction: session.moveDirection,
    kind: 'codex', state: 'idle', session: session.title,
    pane: { pane: '%' + n, key: '1.2.' + n + '.4', session: session.id, window: '@' + n },
  });
  const executor = {
    id: 'agent-012345678901234567890123', title: 'Executor to move', kind: 'codex',
    state: 'working', canMove: true, thread: '01a253e4-5164-7ed2-b7b0-d7272953c9b5',
  };
  const pane = { pane: '%13', key: '1.2.13.4', window: '@13' };
  let session = source;
  let moves = 0;
  let handoffs = 0;
  const { browserOrigin } = await fixture(t, (method, input) => {
    if (method === 'catalog') return {
      snapshotAvailable: true, sessions: [source, destination],
      agents: [owner(source, 3), owner(destination, 6), {
        ...executor, direction: session.moveDirection, session: session.title, pane: { ...pane, session: session.id },
      }],
    };
    if (method !== 'move-agent-with-handoff') return {};
    moves++;
    assert.deepEqual(input, { node: 'local', agent: executor.id, pane: pane.key,
      source: source.id, destination: destination.id, direction: to });
    session = destination;
    return { pane: pane.pane, session: destination.id, handoff: {
      id: '2e27b20e-007e-4a0f-a41c-ea16cff48f85', thread: executor.thread,
      source: from, sourceName: source.title, destination: to, destinationName: destination.title,
    } };
  }, { loopback: true, async kanbanCall(input) {
    if (input.mode === 'pending') return { deliveries: [] };
    assert.equal(input.mode, 'handoff');
    assert.equal(input.thread, executor.thread);
    if (++handoffs === 1) throw new Error('Task board temporarily unavailable');
    return { task: 72 };
  } });
  const browser = await playwright.chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    await page.route('**/api/workspace*', async (route) => {
      const response = await route.fetch();
      if (response.status() === 304) return route.fulfill({ response });
      await route.fulfill({ response, json: { ...await response.json(), sharedTasks: true } });
    });
    await page.goto(browserOrigin + '/agents');
    const groups = page.locator('#groups');
    const fromRow = groups.locator('[data-move-session="$3"]').filter({ hasText: source.title });
    await fromRow.waitFor();
    const row = groups.locator('.agent-row[draggable="true"]').filter({ hasText: executor.title });
    const drop = groups.locator('[data-move-session="$6"]').filter({ hasText: destination.title });
    const accepted = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/move-agent' && response.status() === 200);
    await row.dragTo(drop);
    await accepted;
    await groups.locator('.record-row').filter({ hasText: executor.title }).waitFor();
    assert.equal(await groups.locator('.record-row').filter({ hasText: executor.title })
      .getAttribute('data-move-session'), null);
    assert.equal(moves, 1);
    assert.equal(handoffs, 2);
  } finally {
    await browser.close();
  }
});

for (const task of [42, null]) {
  test('dragging a paired Executor ' + (task ? 'with an active card' : 'without a card') + ' keeps its physical pane', {
    skip: !playwright, timeout: 25_000,
  }, (t) => dragPairedExecutor(t, task));
}

async function dragPairedExecutor(t, task) {
  const sourceDirection = crypto.randomUUID();
  const targetDirection = crypto.randomUUID();
  const alternateDirection = crypto.randomUUID();
  const thread = crypto.randomUUID();
  const pane = { pane: '%13', key: '1.2.13.4', session: '$3', window: '@13' };
  const executor = { id: 'agent-012345678901234567890123', title: 'Original executor',
    kind: 'codex', state: 'working', canMove: true, chat: true, thread, direction: sourceDirection, pane };
  const root = (title, direction) => ({
    id: 'owner-' + direction, title, expert: true, direction, kind: 'codex', state: 'idle', session: title,
    pane: { pane: '%2', key: '1.2.2.4', session: '$3', window: '@2' },
  });
  const catalogFor = (title, direction, agents) => ({ snapshotAvailable: true, executorHandoff: 1,
    sessions: [{ id: '$3', title, moveDirection: direction }], agents: [root(title, direction), ...agents] });
  const resident = { ...executor, id: 'resident', title: 'Destination executor',
    thread: crypto.randomUUID(), direction: targetDirection, canMove: false };
  const alternate = root('Another Owner on the Executor machine', alternateDirection);
  alternate.pane = { pane: '%7', key: '1.2.7.4', session: '$6', window: '@7' };
  let assignment = task ? { task, revision: 4, active: true, ownerNode: 'peer', ownerDirection: sourceDirection,
    executorNode: 'peer', executorThread: thread, executorDirection: sourceDirection } : null;
  let commits = 0;
  const fixtureOptions = { loopback: true,
    executorHandoffCapabilities: async () => ({ version: 1, executorPlacements: task === null }),
    directionAssignments: async () => assignment ? [assignment] : [],
    kanbanCall(input) {
      if (input.mode === 'pending') return { deliveries: [] };
      assert.equal(input.mode, 'transfer-executor');
      const destination = commits === 0
        ? { node: 'destination', direction: targetDirection, name: 'Remote direction' }
        : { node: 'peer', direction: alternateDirection, name: alternate.title };
      const revision = assignment?.revision ?? 0;
      assert.deepEqual(input.transfer, { task, revision, thread,
        executorNode: 'peer', executorDirection: sourceDirection,
        ownerNode: assignment?.ownerNode ?? 'peer', ownerDirection: assignment?.ownerDirection ?? sourceDirection,
        destinationNode: destination.node, destinationDirection: destination.direction });
      assert.equal(input.destinationName, destination.name);
      commits++;
      assignment = { task, revision: revision + 1, active: Boolean(task), executorThread: thread,
        executorNode: 'peer', executorDirection: sourceDirection,
        ownerNode: destination.node, ownerDirection: destination.direction };
      return { task };
    },
  };
  const { connect, store, workspace, call, browserOrigin } = await fixture(t, (method) =>
    method === 'catalog' ? { snapshotAvailable: true, agents: [] } : {}, fixtureOptions);
  const targetNode = store.enroll(store.issue('node', 'destination'));
  const request = { node: 'peer', agent: executor.id, pane: pane.key, source: '$3', destination: '$3',
    direction: targetDirection, destinationNode: 'destination',
    transfer: { task, revision: assignment?.revision ?? 0, thread, ownerNode: 'peer', ownerDirection: sourceDirection,
      executorDirection: sourceDirection, requestId: crypto.randomUUID() } };
  const target = () => connect((method, args) => {
    if (method === 'catalog') return catalogFor('Remote direction', targetDirection, [resident]);
    assert.equal(method, 'executor-handoff-target');
    assert.deepEqual(args, { direction: targetDirection, session: '$3' });
    return { direction: targetDirection, session: '$3', name: 'Remote direction' };
  }, targetNode);
  const firstTarget = await target();
  assert.equal((await call('/api/move-agent', 'owner', request)).status, 503);
  const closed = once(firstTarget, 'close');
  firstTarget.close();
  await closed;
  await connect((method, args) => {
    if (method === 'catalog') {
      const source = catalogFor('Source direction', sourceDirection, [executor, alternate]);
      source.sessions.push({ id: '$6', title: alternate.title, moveDirection: alternateDirection });
      return source;
    }
    if (method === 'executor-handoff-target') {
      assert.deepEqual(args, { direction: alternateDirection, session: '$6' });
      return { ...args, name: alternate.title };
    }
    assert.equal(method, 'executor-handoff-source');
    assert.deepEqual(args, { agent: executor.id, pane: pane.key, thread, direction: sourceDirection, session: '$3' });
    return { pane: '%13', thread, direction: sourceDirection };
  });
  assert.equal((await call('/api/move-agent', 'owner', request)).status, 503);
  assert.equal(commits, 0);
  assert.equal((await call('/api/move-agent', 'viewer', request)).status, 403);
  await target();
  const ready = await workspace('owner').then((result) => result.json());
  assert.deepEqual(ready.directionAssignments, assignment ? [assignment] : []);
  assert.equal(Boolean(ready.executorPlacements), task === null);
  const browser = await playwright.chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    await page.goto(browserOrigin + '/agents');
    if (task === null) {
      await page.locator('#workspace-sort-trigger').click();
      await page.getByRole('button', { name: 'Separate tree for each machine' }).click();
      await page.locator('#groups .group').filter({ hasText: 'Source direction' }).waitFor();
    }
    const source = page.locator('#groups [data-move-node="peer"]').filter({ hasText: 'Source direction' });
    await source.waitFor();
    const row = page.locator('#groups .agent-row[draggable="true"]').filter({ hasText: executor.title });
    const destination = page.locator('#groups [data-move-node="destination"]').filter({ hasText: 'Remote direction' });
    await destination.waitFor();
    const invalid = page.locator('#groups .record-row').filter({ hasText: resident.title });
    const newOwner = page.locator('#groups [data-move-node="peer"][data-move-session="$6"]');
    const machineGroup = (owner) => owner.locator('xpath=ancestor::section[contains(@class, "group")]');
    const expectMachineCounts = async (sourceCount, destinationCount) => {
      if (task !== null) return;
      await Promise.all([[source, sourceCount], [destination, destinationCount]].map(([owner, count]) =>
        machineGroup(owner).locator('.group-count').filter({ hasText: new RegExp('^' + count + ' Agents$') }).waitFor()));
    };
    await expectMachineCounts(3, 2);
    let writes = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/move-agent') writes++;
    });
    assert.equal(await invalid.getAttribute('data-move-session'), null);
    const data = await page.evaluateHandle(() => new DataTransfer());
    await row.dispatchEvent('dragstart', { dataTransfer: data });
    assert.equal(await page.locator('#groups .agent-drop-eligible').count(), 2);
    assert.equal(await destination.evaluate((row) => getComputedStyle(row).outlineStyle), 'dashed');
    assert.equal(await newOwner.evaluate((row) => getComputedStyle(row).outlineStyle), 'dashed');
    assert.equal(await source.evaluate((row) => row.classList.contains('agent-drop-eligible')), false);
    assert.equal(await invalid.evaluate((row) => row.classList.contains('agent-drop-eligible')), false);
    await destination.dispatchEvent('dragover', { dataTransfer: data });
    assert.equal(await destination.evaluate((row) => getComputedStyle(row).outlineStyle), 'solid');
    await invalid.dispatchEvent('dragover', { dataTransfer: data });
    assert.equal(await page.locator('#groups .agent-drop-active').count(), 0);
    await row.dispatchEvent('dragend', { dataTransfer: data });
    assert.equal(await page.locator('#groups .agent-drop-eligible').count(), 0);
    await row.dragTo(invalid);
    assert.equal(writes, 0);
    const dropOnOwner = async (owner) => {
      const applied = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/move-agent');
      await row.dragTo(owner);
      const response = await applied;
      const body = await response.json();
      assert.equal(response.status(), 200, JSON.stringify(body));
      assert.deepEqual(body, { task, pane: '%13', session: '$3', node: 'peer' });
    };
    await dropOnOwner(destination);
    await row.waitFor();
    if (task === null) {
      // Machine mode groups peers by physical machine even after a task changes hands.
      await machineGroup(source).getByText(executor.title, { exact: true }).waitFor();
    }
    assert.equal(commits, 1);
    await expectMachineCounts(3, 2);
    await dropOnOwner(newOwner);
    await expectMachineCounts(3, 2);
    assert.equal(commits, 2);
    assert.equal(writes, 2);
    assert.equal(assignment.ownerDirection, alternateDirection);
    const result = await workspace('owner').then((response) => response.json());
    assert.deepEqual(result.nodes.find(({ id }) => id === 'peer').agents.find(({ id }) => id === executor.id), executor);
  } finally {
    await browser.close();
  }
}


test('a successful Agent close removes only its identity from cached catalogs during refresh', async () => {
  const pane = { key: '1.2.3.4', window: '@5' };
  const agent = { id: 'agent-old', pane, state: 'idle' };
  const sibling = { id: 'agent-live', pane: { key: '1.2.6.4', window: '@5' }, state: 'idle' };
  const terminal = { id: '@5', kind: 'shell', pane };
  const other = { id: '@7', kind: 'shell', pane: { key: '1.2.8.4', window: '@7' } };
  let now = 1000;
  let pending;
  const node = { request: () => pending || { snapshotAvailable: true, agents: [agent, sibling],
    pinnedAgents: [agent, terminal, other], sidebar: {} } };
  const service = new WorkspaceCatalog({ inventory: () => [{ id: 'peer', state: 'online' }],
    lookup: () => node, pinnedOrders: () => ({}), wait: 5, now: () => now });
  const read = async () => (await service.read([], withScope('peer'))).nodes[0];
  assert.equal((await read()).agents.length, 2);
  // The caller's unrelated Window must never remove another pinned terminal.
  service.confirmClose('peer', { scope: 'agent', agent: agent.id, pane: pane.key, window: other.id });
  service.invalidate('peer');
  pending = new Promise(() => {});
  now += 1000;
  const stale = await read();
  assert.equal(stale.catalogStale, true);
  assert.deepEqual(stale.agents.map((item) => item.id), [sibling.id]);
  assert.deepEqual(stale.pinnedAgents.map((item) => item.id), [other.id]);
});

test('progressive polls serve a recent local catalog while refreshing and respect invalidation', async () => {
  let now = 100;
  let result = catalog('first');
  const machine = { request: () => result };
  const service = new WorkspaceCatalog({
    inventory: () => [{ id: 'local', state: 'online' }],
    lookup: () => machine, pinnedOrders: () => ({}), now: () => now,
  });
  const read = () => service.read([], withScope('local'), { progressive: true, background: true });
  assert.equal((await read()).nodes[0].agents[0].title, 'first');
  now += 100;
  service.live.requestRefresh('local');
  const slow = Promise.withResolvers();
  result = slow.promise;
  const warm = await read();
  assert.equal(warm.pending, true);
  assert.equal(warm.nodes[0].agents[0].title, 'first');
  service.invalidate('local');
  result = catalog('after mutation');
  slow.resolve(catalog('obsolete'));
  assert.equal((await read()).nodes[0].agents[0].title, 'after mutation');
});

test('local delay metrics distinguish invalidation, failures, missing snapshots and expiry', async () => {
  let now = 1;
  const held = Promise.withResolvers();
  let result = () => catalog('fresh');
  const machine = { request: (_method, args) => result(args) };
  const service = new WorkspaceCatalog({
    inventory: () => [{ id: 'local', state: 'online' }], lookup: () => machine, pinnedOrders: () => ({}),
    now: () => now, wait: 10,
  });
  const read = async () => (await service.read([], withScope('local'))).nodes[0];
  await read();
  now += 1000;
  result = () => { throw Error('fixture'); };
  assert.ok((await read()).catalogStale);
  now += 1000;
  result = () => ({ snapshotAvailable: false });
  assert.ok((await read()).catalogStale);
  now += 1000;
  result = () => catalog('new');
  await read();
  now += 6000;
  result = () => held.promise;
  assert.ok((await read()).catalogStale);
  service.invalidate('local');
  let fresh;
  result = (args) => { fresh = args.fresh; return held.promise; };
  assert.ok((await read()).catalogStale);
  assert.equal(fresh, true);
  held.resolve(catalog('latest'));
  const { live, gatewayLocal } = service.live.queries.metrics();
  assert.equal(live.localWaitExpired, 2);
  assert.deepEqual(live.localDelayed, { failed: 1, unavailable: 1, expired: 1, invalidated: 1 });
  assert.equal(gatewayLocal.failures, 1);
});

test('reordering cached pins keeps the original observation and a pending membership refresh', async () => {
  const pins = ['a', 'b'].map((id) => ({ id, pane: { key: id } }));
  const held = Promise.withResolvers();
  let reads = 0;
  let order = [];
  const machine = { request: () => ++reads === 1 ? { snapshotAvailable: true, pinnedAgents: pins } : held.promise };
  const service = new WorkspaceCatalog({
    inventory: () => [{ id: 'local', state: 'online' }], lookup: () => machine,
    pinnedOrders: () => ({ local: order }), wait: 10, now: () => 1,
  });
  const read = () => service.read([], withScope('local'), { progressive: true, background: true, observe: true });
  await read();
  order = ['pane/b', 'pane/a'];
  service.reorderPins('local', 'agent', order);
  const warm = await read();
  assert.equal(warm.pending, true);
  assert.equal(warm.nodes[0].catalogObservedAt, 1);
  assert.deepEqual(warm.nodes[0].pinnedAgents.map((pin) => pin.id), ['b', 'a']);
  assert.equal(warm.nodes[0].catalogStale, undefined);
  held.resolve({ snapshotAvailable: true, pinnedAgents: [...pins, { id: 'c', pane: { key: 'c' } }] });
  await delay(0);
  assert.deepEqual((await read()).nodes[0].pinnedAgents.map((pin) => pin.id), ['b', 'a', 'c']);
  assert.equal(reads, 2);
});

test('only administrators can inspect aggregate snapshot timings', async (t) => {
  const { call, workspace } = await fixture(t, () => catalog('private title'));
  await workspace('owner');
  const result = await (await call('/api/query-metrics')).json();
  assert.equal(result.gatewayLocal.count, 1);
  assert.ok(result.gatewayLocal.p95Ms >= 0);
  assert.ok(!JSON.stringify(result).includes('private title'));
  assert.equal((await call('/api/query-metrics', 'viewer')).status, 403);
});
