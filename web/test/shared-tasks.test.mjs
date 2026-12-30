import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { WebSocket } from 'ws';
import { Auth } from '../auth.mjs';
import { nodeProtocol, runConnector } from '../connector.mjs';
import { startServer } from '../server.mjs';
import { directionForest } from '../public/direction-forest.js';
import { requirePeerTaskCall, SharedTasks, startTaskBridge, taskBridgeRequest, taskRequestLimit } from '../shared-tasks.mjs';
import { Failure, readJson, Store } from '../state.mjs';
import { LocalNode } from '../tmux.mjs';

test('the shared bridge preserves routine and immediate notification commands', () => {
  const actor = { role: 'worker', title: 'Worker', direction: randomUUID(), thread: randomUUID() };
  for (const command of [
    { command: 'update', id: 7, revision: 3, note: 'Working', routine: true },
    { command: 'notify', id: 7, revision: 4, note: 'Action needed' },
  ]) {
    const forwarded = taskBridgeRequest({ mode: 'run', actor, command }, 'worker-host');
    assert.deepEqual(forwarded.command, command);
    assert.equal(forwarded.actor.node, 'worker-host');
  }
});

async function scratch(t) {
  const path = await mkdtemp(join(tmpdir(), 'wb-task-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function socketRequest(path, ...chunks) {
  return new Promise((resolve, reject) => {
    const client = createConnection(path, () => {
      for (const chunk of chunks) client.write(chunk);
      client.end();
    });
    client.setTimeout(4000, () => client.destroy(new Error('Bridge read timed out.')));
    client.setEncoding('utf8');
    let reply = '';
    client.on('data', (chunk) => { reply += chunk; });
    client.on('end', () => {
      assert.equal(reply.split('\n').length, 2);
      resolve(JSON.parse(reply));
    });
    client.on('error', reject);
  });
}

async function eventually(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await check();
    if (result) return result;
    await delay(30);
  }
  assert.fail('Expected state change.');
}

test('a gateway restart resumes an interrupted handoff and retries each notification independently', async (t) => {
  const path = await scratch(t);
  const calls = [];
  const delivered = [];
  const pending = ['previous-owner', 'next-owner', 'executor'].map((key) =>
    ({ task: 72, key, node: 'peer', handoff: true }));
  let failHandoff = true;
  let failQueue = true;
  const local = {
    async kanbanCall(input) {
      calls.push(input);
      if (input.mode === 'handoff' && failHandoff) throw new Error('Board temporarily unavailable');
      if (input.mode === 'pending') return { deliveries: pending.slice() };
      if (input.mode === 'ack-handoff') pending.splice(pending.findIndex(({ key }) => key === input.key), 1);
      return {};
    },
  };
  const lookup = () => ({
    async request(method, { notice }) {
      assert.equal(method, 'kanban-call');
      if (notice.key === 'executor' && failQueue) throw new Error('Executor temporarily unavailable');
      delivered.push(notice.key);
      return { queued: true };
    },
  });
  const move = { node: 'peer', pane: '%13', session: '$6',
    receipt: { id: 'move-uuid', thread: 'thread-uuid', source: 'from', sourceName: 'From',
      destination: 'to', destinationName: 'To' } };
  const gateway = new SharedTasks(local, lookup, () => ['peer'], path);
  await assert.rejects(gateway.handoff('move', move), /temporarily unavailable/);
  gateway.stop();
  assert.deepEqual(gateway.pendingHandoff('move'), move);
  failHandoff = false;

  const restarted = new SharedTasks(local, lookup, () => ['peer'], path);
  t.after(() => restarted.stop());
  assert.deepEqual(restarted.pendingHandoff('move'), move);
  restarted.schedule();
  await eventually(() => pending.length === 1);
  assert.equal(restarted.pendingHandoff('move'), undefined);
  assert.deepEqual(calls.filter(({ mode }) => mode === 'handoff'), Array(2).fill({
    mode: 'handoff', id: 'move-uuid', thread: 'thread-uuid',
    source: { direction: 'from', name: 'From', node: 'peer' },
    destination: { direction: 'to', name: 'To', node: 'peer' },
  }));
  failQueue = false;
  restarted.schedule();
  await eventually(() => pending.length === 0);
  assert.deepEqual(delivered, ['previous-owner', 'next-owner', 'executor']);
});

test('the private bridge uses one bounded JSON line and leaves the marker on shutdown', async (t) => {
  const path = await scratch(t);
  const socket = join(path, 'bridge.sock');
  const marker = join(path, 'bridge.json');
  const local = { kanbanBridgeInfo: async () => ({ socket, marker }) };
  let requests = 0;
  const bridge = await startTaskBridge(local, 'gateway', (input) => {
    requests++;
    if (input === 'fail') throw new Failure(400, 'Fixture Core error.');
    return input.length ?? input;
  });
  try {
    assert.equal((await stat(socket)).mode & 0o777, 0o600);
    assert.equal((await stat(marker)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(await readFile(marker)), 'gateway');
    await assert.rejects(startTaskBridge(local, 'connector', () => null), { code: 'EADDRINUSE' });
    assert.deepEqual(await socketRequest(socket, '{"a":', '1}\n{"a":2}\n'), { result: { a: 1 } });
    const max = JSON.stringify('x'.repeat(taskRequestLimit - 2));
    assert.deepEqual(await socketRequest(socket, max + '\n'), { result: taskRequestLimit - 2 });
    assert.match((await socketRequest(socket, max + ' \n')).error, /too large/);
    assert.match((await socketRequest(socket, '{"a":1}')).error, /JSON line/);
    assert.match((await socketRequest(socket, 'not-json\n')).error, /Invalid shared task JSON/);
    assert.deepEqual(await socketRequest(socket, '"fail"\n'), { error: 'Fixture Core error.' });
    assert.equal(requests, 3);
  } finally {
    await bridge.close();
  }
  await assert.rejects(stat(socket), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(marker)), 'gateway');
});

test('LocalNode sends JSON on Core stdin with the configured tmux socket and surfaces Core errors', async (t) => {
  const path = await scratch(t);
  const core = join(path, 'core');
  await writeFile(core, `#!/bin/sh
case "$1" in
  web-kanban-bridge-info) printf '{"socket":"%s","marker":"/fixture/marker.json"}\\n' "$TMUX_AGENT_WORKBENCH_TMUX_SOCKET" ;;
  web-kanban-call)
    IFS= read -r input
    case "$input" in
      *reject*) printf 'tmux-agent-workbench: fixture Core error\\n' >&2; exit 1 ;;
      *) printf '%s\\n' "$input" ;;
    esac
    ;;
esac
`, { mode: 0o700 });
  const node = new LocalNode({ core, socket: join(path, 'tmux.sock') });
  assert.deepEqual(await node.kanbanBridgeInfo(), { socket: node.socket, marker: '/fixture/marker.json' });
  const input = { mode: 'assign', name: 'a "quoted" value\nwith a new line' };
  assert.deepEqual(await node.kanbanCall(input), input);
  await assert.rejects(node.kanbanCall({ mode: 'reject' }), { message: 'fixture Core error' });
});

test('gateway and connector bind paired identity, discover targets and deliver on reconnect', async (t) => {
  const path = await scratch(t);
  const store = new Store(join(path, 'web'));
  const config = store.enroll(store.issue('node', 'other'));
  const gatewayPath = join(path, 'gateway.sock');
  const connectorPath = join(path, 'connector.sock');
  const connectorMarker = join(path, 'connector.json');
  const calls = [];
  const remoteCalls = [];
  const pending = [];
  const delivery = {
    task: 1, key: 'e4bc7ace-6fbe-43ef-a695-f48de4008776', node: 'other', direction: 'remote-id',
    body: '[Workbench Task · 1 · revision 3]\nReview',
    envelope: {
      version: 1, id: 'e4bc7ace-6fbe-43ef-a695-f48de4008776', type: 'task.updated',
      sender: { role: 'executor', title: 'Gateway Worker' }, recipient: { node: 'other', direction: 'remote-id' },
      task: { id: 1, revision: 3, title: 'Review' }, body: '**Ready for review.**',
    },
  };
  let queueFailures = 1;
  const local = {
    cleanup() {},
    close() {},
    kanbanBridgeInfo: async () => ({ socket: gatewayPath, marker: join(path, 'gateway.json') }),
    async kanbanCall(input) {
      switch (input.mode) {
        case 'pending': return { deliveries: [...pending] };
        case 'ack':
          calls.push(input);
          pending.splice(pending.findIndex(({ key }) => key === input.key), 1);
          return { acked: true };
        case 'directions': return { directions: [{ direction: 'local-id', name: 'Gateway' }] };
        case 'owner': return { direction: input.direction, name: 'Gateway', node: 'spoofed' };
        case 'executor':
          calls.push(input);
          return { thread: 'l-thread', title: 'Gateway Worker', direction: 'local-id' };
        default:
          calls.push(input);
          if (input.command?.command === 'update') {
            pending.push(delivery);
          }
          return { accepted: true };
      }
    },
  };
  const remote = {
    cleanup() {},
    close() {},
    kanbanBridgeInfo: async () => ({ socket: connectorPath, marker: connectorMarker }),
    async kanbanCall(input) {
      remoteCalls.push(input);
      switch (input.mode) {
        case 'directions': return { directions: [{ direction: 'remote-id', name: 'Peer', node: 'spoofed' }] };
        case 'executors': return { executors: [{ direction: 'remote-id', thread: 'r-thread', title: 'Peer Worker', pane: '%3' }] };
        case 'owner': return { direction: input.direction, name: 'Peer', node: 'spoofed' };
        case 'dispatch-owner': return { thread: 'owner-thread', executorDefaults: { revision: 0, defaults: null } };
        case 'executor': return { direction: 'remote-id', thread: 'r-thread', title: 'Peer Worker', node: 'spoofed' };
        case 'queue':
          if (queueFailures-- > 0) throw new Failure(409, 'Target is temporarily unavailable.');
          return { queued: true };
        default: throw new Error('Unexpected Core operation ' + input.mode);
      }
    },
  };
  const server = await startServer({
    local, localName: 'gateway', store, sharedTasks: true, listen: '127.0.0.1:0', origin: 'http://localhost',
  });
  config.gateway = 'http://127.0.0.1:' + server.address.port;
  const actor = { role: 'owner', title: 'Fixture owner', thread: 'owner-thread', direction: 'remote-id', node: 'spoofed' };
  const run = (socket, command, fields = {}) => socketRequest(socket, JSON.stringify({ mode: 'run', actor, command, ...fields }) + '\n');
  const post = (input, extraHeaders = {}) => fetch(config.gateway + '/node/tasks', {
    method: 'POST',
    headers: {
      'x-workbench-node': config.id, 'x-workbench-protocol': nodeProtocol,
      authorization: 'Bearer ' + config.credential, 'content-type': 'application/json', ...extraHeaders,
    },
    body: JSON.stringify(input),
  });
  const controller = new AbortController();
  let connection;
  try {
    for (const mode of ['run', 'confirm', 'pending', 'ack']) assert.throws(() => requirePeerTaskCall({ mode }), /Unsupported/);
    assert.throws(() => requirePeerTaskCall({ mode: 'queue', notice: { node: 'spoofed' } }, 'other'), /another node/);
    const confirm = { mode: 'confirm', actor, task: 1 };
    assert.equal((await post(confirm, { origin: '' })).status, 403);
    assert.equal((await post(confirm, { 'x-workbench-protocol': 'wrong' })).status, 401);
    assert.equal((await post(confirm, { authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await post({ mode: 'pending', actor })).status, 400);
    assert.deepEqual(await (await post(confirm)).json(), { result: { accepted: true } });
    assert.equal(calls.at(-1).actor.node, 'other');

    assert.match((await run(gatewayPath, { command: 'assign', direction: 'remote-id', node: 'other' })).error, /offline/);
    assert.deepEqual(await run(gatewayPath, { command: 'update' }), { result: { accepted: true } });
    assert.equal(calls.at(-1).actor.node, undefined);
    assert.equal(pending.length, 1);
    connection = runConnector(config, remote, controller.signal, { sharedTasks: true });
    const directions = await eventually(async () => {
      const { result } = await run(gatewayPath, { command: 'directions' });
      return result?.directions.length === 2 && result.directions;
    });
    assert.deepEqual(directions, [
      { direction: 'local-id', name: 'Gateway', node: 'local' }, { direction: 'remote-id', name: 'Peer', node: 'other' },
    ]);
    assert.equal(JSON.parse(await readFile(connectorMarker)), 'connector');
    await eventually(() => remoteCalls.some(({ mode }) => mode === 'queue'));
    assert.equal(pending.length, 1);
    assert.deepEqual(await run(connectorPath, { command: 'assign', direction: 'remote-id' }, {
      owner: { direction: 'fake', name: 'fake' },
    }), { result: { accepted: true } });
    const assignment = calls.find(({ command }) => command?.command === 'assign');
    assert.equal(assignment.actor.node, 'other');
    assert.deepEqual(assignment.owner, { direction: 'remote-id', name: 'Peer', node: 'other' });
    await eventually(() => pending.length === 0);
    assert.deepEqual(remoteCalls.filter(({ mode }) => mode === 'queue').map(({ notice }) => notice),
      [delivery, delivery]);
    assert.equal(calls.filter(({ mode }) => mode === 'ack').length, 1);

    const own = { command: 'create', title: 'Direct intake', description: 'Verify the direction', node: 'local' };
    assert.deepEqual(await run(connectorPath, own, { owner: { direction: 'fake', name: 'fake' } }),
      { result: { accepted: true } });
    assert.equal(calls.at(-1).owner, undefined);
    assert.equal(calls.at(-1).executor, undefined);
    assert.deepEqual(await run(connectorPath, { ...own, executor: '%3' }), { result: { accepted: true } });
    assert.deepEqual(remoteCalls.findLast(({ mode }) => mode === 'executor'), { mode: 'executor', pane: '%3' });
    assert.deepEqual(calls.at(-1).executor, { direction: 'remote-id', thread: 'r-thread', title: 'Peer Worker', node: 'other' });

    const sameNode = await run(connectorPath, { command: 'delegate', pane: '%3', direction: 'ignored' });
    assert.deepEqual(sameNode, { result: { accepted: true } });
    assert.deepEqual(remoteCalls.find(({ mode }) => mode === 'executor'), { mode: 'executor', pane: '%3' });
    assert.deepEqual(calls.at(-1).executor,
      { direction: 'remote-id', thread: 'r-thread', title: 'Peer Worker', node: 'other' });
    await run(connectorPath, { command: 'delegate', pane: '%4', node: 'local' });
    assert.deepEqual(calls.at(-2), { mode: 'executor', pane: '%4' });
    assert.deepEqual(calls.at(-1).executor, { direction: 'local-id', thread: 'l-thread', title: 'Gateway Worker' });
    assert.deepEqual((await run(gatewayPath, { command: 'executors', node: 'other' })).result.executors, [
      { node: 'other', direction: 'remote-id', thread: 'r-thread', title: 'Peer Worker', pane: '%3' },
    ]);
    store.revokeNode('other');
    assert.equal((await post(confirm)).status, 401);
  } finally {
    controller.abort();
    try { await connection; } finally { await server.close(); }
  }
  await assert.rejects(stat(connectorPath), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(connectorMarker)), 'connector');
});

test('hosted subdirections validate the exact Owner and are included in its close preview', async (t) => {
  const path = await scratch(t);
  const store = new Store(join(path, 'web'));
  const config = store.enroll(store.issue('node', 'peer'));
  const webOrigin = 'https://workbench.example';
  store.writeKeys([{ id: 'user' }, { id: 'peer-only', grant: { role: 'operator', nodes: ['peer'] } }]);
  const auth = new Auth(store, new URL(webOrigin));
  const cookie = (id) => auth.issueSession(id).split(';')[0];
  const user = cookie('user');
  const peerOnly = cookie('peer-only');
  const direction = randomUUID();
  const ownerPane = { key: '1.2.3.4', session: '$1', pane: '%3', direction, directionExpert: true };
  const owner = { id: 'owner', title: 'Original direction', direction, expert: true, pane: ownerPane, state: 'idle' };
  const hostedPane = { key: '5.6.7.8', session: '$9', pane: '%7', direction, directionSubowner: true, directionHostOwner: 'local' };
  const executor = { id: 'executor', title: 'Hosted', direction, pane: hostedPane, state: 'idle' };
  const launches = [];
  const boot = (name) => ({ socket: join(path, name + '.sock'), marker: join(path, name + '.json') });
  let capable = false;
  let ownerSettings = { revision: 0, defaults: null };
  let sceneCatalog = true;
  const families = { gemini: { published: [], catalogs: [] } };
  const resolutions = [];
  const local = {
    cleanup() {}, close() {}, kanbanBridgeInfo: () => boot('gateway'), kanbanCall: (args) => args.mode === 'dispatch-owner'
      ? { thread: randomUUID(), executorDefaults: ownerSettings }
      : { deliveries: [] },
    request(method, args) {
      if (method === 'kanban-call') return this.kanbanCall(args);
      if (method === 'launch-options') {
        assert.equal(args.target, 'executor-defaults');
        return sceneCatalog ? { directionExecutorDefaults: true, agentTeamDispatch: { version: 1,
          scenes: [{ id: 'prescribed', label: '预设', label_en: 'Catalog preset' }],
          modelDial: { stale: true, scenes: { prescribed: [{ cli: 'antigravity', measured_pairs: 1 }] },
            families,
            unavailable_scenes: { prescribed: { code: 'desktop_evidence_insufficient' } } },
        } } : {};
      }
      if (method === 'executor-selection') {
        resolutions.push(args);
        if (args.scene === 'prescribed') throw new Failure(409, 'The selected scene has no current benchmark recommendation');
        return { profile: { cli: 'codex', model: 'resolved', effort: 'high', speed: 'fast' }, source: 'global' };
      }
      assert.equal(method, 'catalog');
      return { snapshotAvailable: true, agents: [owner] };
    },
  };
  const peer = {
    cleanup() {}, close() {}, kanbanBridgeInfo: () => boot('connector'), kanbanCall: () => ({}),
    request(method, args) {
      if (method === 'catalog') return { hostedSubdirectionCreation: capable, snapshotAvailable: true,
        agents: launches.length ? [executor] : [] };
      if (method === 'launch-options') return { executorLaunchProfile: true, directionExecutorDefaults: true, providers: [{ id: 'codex', managed: true }] };
      assert.equal(method, 'add-subdirection');
      launches.push(args);
      return { pane: hostedPane, paneId: hostedPane.pane };
    },
  };
  const server = await startServer({
    local, localName: 'gateway', store, sharedTasks: true, listen: '127.0.0.1:0', origin: webOrigin,
  });
  const origin = 'http://127.0.0.1:' + server.address.port;
  config.gateway = origin;
  const post = (route, payload, session = user) => fetch(origin + route, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: webOrigin, cookie: session }, body: JSON.stringify(payload),
  });
  const payload = { node: 'peer', name: 'Hosted', requestId: randomUUID(),
    owner: { node: 'local', direction, session: '$1', agent: owner.id, pane: ownerPane.key } };
  const controller = new AbortController();
  let connector;
  try {
    assert.equal((await post('/api/subdirections', payload)).status, 503);
    connector = runConnector(config, peer, controller.signal, { sharedTasks: true });
    await eventually(async () => (await (await fetch(origin + '/api/workspace', { headers: { cookie: user } })).json()).nodes
      ?.find((item) => item.id === 'peer' && item.state === 'online'));
    assert.equal((await post('/api/subdirections', payload)).status, 503);
    capable = true;
    assert.equal((await post('/api/subdirections', { node: 'peer', hostOwner: 'local', direction })).status, 400);
    assert.equal((await post('/api/subdirections', payload, peerOnly)).status, 403);
    assert.equal((await post('/api/subdirections', { ...payload, owner: { ...payload.owner, pane: '5.6.7.8' } })).status, 409);
    assert.deepEqual(launches, []);
    const settingsPath = '/api/direction-executor-defaults?node=local&direction=' + direction;
    assert.equal((await fetch(origin + settingsPath, { headers: { cookie: peerOnly } })).status, 403);
    assert.equal((await post('/api/direction-executor-defaults', { node: 'local', direction,
      revision: 0, defaults: null }, peerOnly)).status, 403);
    assert.deepEqual(await (await fetch(origin + settingsPath, { headers: { cookie: user } })).json(),
      { revision: 0, defaults: null });
    const overviewPath = settingsPath + '&role=executor&tier=sol';
    const get = (route, principal = user) => fetch(origin + route, { headers: { cookie: principal } });
    assert.equal((await get(overviewPath, peerOnly)).status, 403);
    assert.equal((await get(settingsPath + '&role=executor')).status, 400);
    assert.equal((await get(overviewPath.replace('node=local', 'node=peer'))).status, 409);
    ownerSettings = { revision: 5, defaults: { roles: { subdirection: { scenes: {
      'saved-review': { default: { cli: 'traex', model: 'saved' } },
    } } } } };
    const overview = await (await get(overviewPath)).json();
    assert.equal(overview.sceneCatalogAvailable, true);
    assert.deepEqual(overview.modelDialFamilies, families);
    assert.equal(overview.modelDialStale, true);
    assert.equal(overview.revision, 5);
    assert.deepEqual(overview.scenes.map(({ id }) => id), ['', 'prescribed', 'saved-review']);
    assert.deepEqual(overview.scenes[0].effective.profile, {
      cli: 'codex', model: 'resolved', effort: 'high', speed: 'fast',
    });
    assert.equal(overview.scenes[1].label_en, 'Catalog preset');
    assert.deepEqual(overview.scenes[1].modelDial, [{ cli: 'antigravity', measured_pairs: 1 }]);
    assert.equal(overview.scenes[1].modelDialStale, true);
    assert.equal(overview.scenes[1].modelDialIssue, 'desktop_evidence_insufficient');
    assert.match(overview.scenes[1].issue, /no current benchmark/);
    assert.equal(overview.scenes[2].saved, true);
    assert.deepEqual(resolutions, [undefined, 'prescribed', 'saved-review'].map((scene) => ({
      direction, role: 'executor', tier: 'sol', scene, settings: ownerSettings,
    })));
    sceneCatalog = false;
    const legacy = await (await get(overviewPath)).json();
    assert.deepEqual(legacy, { ...ownerSettings, sceneCatalogAvailable: false,
      scenes: [{ id: '' }, { id: 'saved-review', saved: true }] });
    ownerSettings = { revision: 0, defaults: null };
    const created = await post('/api/subdirections', payload);
    const response = await created.json();
    assert.equal(created.status, 201, JSON.stringify(response));
    assert.deepEqual(response.pane, hostedPane);
    assert.deepEqual(launches, [{ direction, name: 'Hosted', requestId: payload.requestId, hostOwner: 'local', executorDefaults: { revision: 0, defaults: null } }]);
    const preview = await post('/api/close', { node: 'local', scope: 'agent', agent: owner.id,
      pane: ownerPane.key, previewDirection: true });
    assert.equal(preview.status, 200);
    assert.equal((await preview.json()).executorCount, 1);
  } finally {
    controller.abort();
    try { await connector; } finally { await server.close(); }
  }
});

test('protected close requires acceptance, preserves browser input, and retains archived history', { timeout: 15_000 }, async (t) => {
  const path = await scratch(t);
  const store = new Store(join(path, 'web'));
  const since = Date.now() - 120_000;
  await writeFile(join(store.directory, 'executor-auto-close.json'),
    JSON.stringify({ version: 1, since, legacy: { '1.2.5.4': true }, views: {}, cases: {} }), { mode: 0o600 });
  const webOrigin = 'https://workbench.example';
  const ownerKey = { id: 'owner' };
  const operatorGrant = { role: 'operator', nodes: ['local'] };
  const keys = [ownerKey, { id: 'second-owner' }, { id: 'operator', grant: operatorGrant },
    { id: 'viewer', grant: { role: 'viewer', nodes: ['local'] } }];
  store.writeKeys(keys);
  const auth = new Auth(store, new URL(webOrigin));
  const session = (credential) => auth.issueSession(credential).split(';')[0];
  const cookie = session('owner');
  const secondDevice = session('second-owner');
  const operator = session('operator');
  const viewer = session('viewer');
  const direction = randomUUID();
  const member = (index, title, options = {}) => ({
    id: 'agent-' + String(index).padStart(24, '0'), thread: randomUUID(), title, kind: 'codex',
    direction, state: 'done', canClose: true, instanceStartedAt: since + 1000, chat: true, structured: true,
    pane: { key: '1.2.' + index + '.4', pane: '%' + index }, ...options,
  });
  const owner = member(1, 'Owner', { expert: true });
  const executor = member(2, 'Original Executor');
  const legacy = member(3, 'Older Executor', { instanceStartedAt: since - 1000 });
  const otherCli = member(4, 'Other CLI', { kind: 'claude' });
  const legacyBrowser = member(5, 'Legacy browser draft');
  const agents = new Map([owner, executor, legacy, otherCli, legacyBrowser].map((agent) => [agent.id, agent]));
  const accept = (agent, task) => ({
    task, revision: 3, acceptedAt: Date.now(), owner: { direction }, executor: { thread: agent.thread, direction },
  });
  const candidates = [accept(legacy, 2), accept(otherCli, 3), accept(legacyBrowser, 4)];
  const companion = { pid: 14, startTicks: 55, kind: 'botmux-mcp' };
  const childJob = { pid: 15, startTicks: 56, kind: 'work', name: 'test-worker' };
  const stopped = [];
  let active = false;
  let paused;
  let nativePause;
  let deliveryPause;
  const local = {
    cleanup() {}, close() {}, recoverExecutorClose() {},
    executorCloseCandidates: async () => candidates,
    directionAssignments: async () => candidates.map((card) => ({
      ownerNode: 'local', ownerDirection: direction, executorNode: 'local', executorThread: card.executor.thread, active,
    })),
    kanbanBridgeInfo: () => ({ socket: join(path, 'gateway.sock'), marker: join(path, 'gateway.json') }),
    kanbanCall: () => ({ deliveries: [] }),
    async reviewExecutorForce({ agent }) {
      assert.ok([executor.id, legacy.id].includes(agent));
      return { force: { children: [companion, childJob], otherPanes: ['%9'],
        interruptedTasks: active ? [{ task: 1, revision: 3, state: 'in-progress', title: 'Current task' }] : [],
        provider: { thread: active ? 'active' : 'idle', goalPending: active, terminal: 'empty' } } };
    },
    async autoCloseExecutor({ agent, key, task, thread, manual, force }) {
      const closing = force ? legacy : executor;
      assert.equal(agent, closing.id);
      assert.equal(key, closing.pane.key);
      assert.equal(task, force ? 2 : 1);
      assert.equal(thread, closing.thread);
      assert.equal(manual, true);
      const records = readJson(join(store.directory, 'direction-roster.json'), []);
      assert.ok(records.find(({ id }) => id === agent && thread === closing.thread));
      stopped.push(agent);
      if (nativePause) {
        agents.set(agent, { ...closing, exited: true, terminatedAt: Date.now() });
        nativePause.started.resolve();
        await nativePause.reply.promise;
      }
      agents.delete(agent);
      return { exited: true };
    },
    async request(method, args = {}) {
      switch (method) {
        case 'catalog': return { snapshotAvailable: true, agents: [...agents.values()] };
        case 'kanban':
          assert.equal(args.id, '2');
          return { id: 2, state: 'done', assignee: { thread: legacy.thread, direction } };
        case 'prompt':
          assert.equal(args.pane, executor.pane.key);
          assert.ok(deliveryPause);
          deliveryPause.started.resolve();
          await deliveryPause.reply.promise;
          return {};
        case 'history':
          assert.equal(args.archivedKind, 'codex');
          assert.ok([executor.thread, legacy.thread].includes(args.thread));
          if (paused) {
            paused.started.resolve();
            await paused.reply.promise;
          }
          return { messages: [{ role: 'assistant', id: 1, text: 'Recorded result' }] };
        case 'open': return { watch: 1, seq: 0, initial: '' };
        case 'read': return { seq: 0 };
        case 'close': return {};
        default: assert.fail('Unexpected request ' + method);
      }
    },
  };
  const server = await startServer({ local, localName: 'Fixture', store, sharedTasks: true, executorAutoClose: false,
    listen: '127.0.0.1:0', origin: webOrigin });
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address.port;
  const get = (route, protocol = '2') => fetch(origin + route, { headers: { cookie,
    ...(protocol && { 'x-workbench-executor-views': protocol }) } });
  const post = (route, body, grant = cookie) => fetch(origin + route, {
    method: 'POST', headers: { origin: webOrigin, cookie: grant, 'content-type': 'application/json' },
    body: JSON.stringify({ node: 'local', ...body }),
  });
  const close = ({ id: agent, pane }, grant) => post('/api/close', { scope: 'agent', agent, pane: pane.key, inactiveOnly: true }, grant);
  const reason = async (agent, pattern) => {
    const reply = await close(agent);
    assert.equal(reply.status, 409, agent.title);
    assert.match((await reply.json()).error, pattern);
  };
  await reason(owner, /acceptance/);
  await reason(executor, /acceptance/);
  await reason(otherCli, /live queue and input draft/);
  const workspace = async (protocol) => (await (await get('/api/workspace', protocol)).json()).nodes
    .find(({ id }) => id === 'local').agents.find(({ id }) => id === executor.id);
  const unsupported = await workspace(null);
  assert.equal(unsupported.chat, false);
  assert.equal(unsupported.structured, false);
  assert.equal(unsupported.executorViewGuard, undefined);
  const oldClient = await workspace('1');
  assert.equal(oldClient.chat, true);
  assert.equal(oldClient.executorViewGuard, true);
  assert.equal(oldClient.executorDraftReview, undefined);
  assert.equal((await workspace('2')).executorDraftReview, true);
  assert.deepEqual(readJson(join(store.directory, 'executor-auto-close.json')).legacy, { '1.2.5.4': true });
  for (const member of [legacy, legacyBrowser]) {
    const preview = await post('/api/executor-close-review', { scope: 'agent', agent: member.id, pane: member.pane.key });
    assert.equal(preview.status, 200);
    assert.deepEqual(await preview.json(), { blockers: [], historical: [], review: true });
  }
  candidates.push(accept(executor, 1));
  const protectedTarget = { scope: 'agent', agent: executor.id, pane: executor.pane.key };
  const forceReview = (grant, input = {}) => post('/api/executor-close-review', { ...protectedTarget, forceReview: true, ...input }, grant);
  const forceQuit = (forceConfirmation, grant) => post('/api/close', { ...protectedTarget, inactiveOnly: true, forceConfirmation }, grant);
  for (const unauthorized of [viewer, operator]) {
    assert.equal((await forceReview(unauthorized)).status, 403);
    assert.equal((await close(executor, unauthorized)).status, 403);
    assert.equal((await forceQuit(randomUUID(), unauthorized)).status, 403);
  }
  assert.equal((await forceReview(cookie, { node: 'peer' })).status, 400);
  assert.equal((await post('/api/close', { ...protectedTarget, forceConfirmation: randomUUID() })).status, 400);
  assert.equal((await forceQuit(randomUUID())).status, 409);
  const firstForce = (await (await forceReview(cookie)).json()).force;
  assert.deepEqual({ ...firstForce, confirmation: undefined }, { confirmation: undefined,
    processes: [{ kind: 'botmux-mcp' }, { kind: 'work', name: 'test-worker' }], otherPaneCount: 1,
    browserDrafts: 0, tasks: [], thread: 'idle', goalPending: false, terminal: 'empty' });
  assert.equal(JSON.stringify(firstForce).includes('startTicks'), false);
  assert.equal((await post('/api/close', { ...protectedTarget, node: 'peer', inactiveOnly: true,
    forceConfirmation: firstForce.confirmation })).status, 400);
  executor.instanceStartedAt += 100;
  assert.equal((await forceQuit(firstForce.confirmation)).status, 409);
  executor.instanceStartedAt -= 100;
  const beforeDraft = (await (await forceReview(cookie)).json()).force;
  const draft = { ...protectedTarget, view: randomUUID(), protocol: 2, evidence: 'draft', hold: true };
  assert.equal((await post('/api/executor-view', draft)).status, 200);
  const blockedForce = await (await forceReview(cookie)).json();
  assert.deepEqual(blockedForce.blockers, ['draft']);
  assert.equal(blockedForce.force.browserDrafts, 1);
  assert.equal((await forceQuit(beforeDraft.confirmation)).status, 409);
  await reason(executor, /unsent draft/);
  const saved = (await (await forceReview(cookie, { view: draft.view })).json()).force;
  assert.equal(saved.browserDrafts, 1);
  assert.equal((await post('/api/executor-view', { ...draft, evidence: 'unsaved', report: true })).status, 200);
  const unsafe = await (await forceReview(cookie, { view: draft.view })).json();
  assert.deepEqual(unsafe.blockers, ['unsaved']);
  assert.equal(unsafe.force, undefined);
  assert.equal((await forceQuit(saved.confirmation)).status, 409);
  assert.equal((await post('/api/executor-view', { ...draft, hold: false, evidence: 'clear' })).status, 200);
  active = true;
  await reason(executor, /unfinished work/);
  const working = (await (await forceReview(cookie)).json()).force;
  assert.equal(working.thread, 'active');
  assert.deepEqual(working.tasks, [{ task: 1, revision: 3, state: 'in-progress', title: 'Current task' }]);
  active = false;
  const view = { agent: executor.id, pane: executor.pane.key, view: randomUUID() };
  assert.equal((await post('/api/executor-view', { ...view, hold: true })).status, 200);
  const passive = await post('/api/executor-close-review', protectedTarget, secondDevice);
  assert.deepEqual((await passive.json()).blockers, []);
  deliveryPause = { started: Promise.withResolvers(), reply: Promise.withResolvers() };
  const sending = post('/api/prompt', { ...protectedTarget, thread: executor.thread, text: 'Send race' });
  await deliveryPause.started.promise;
  try {
    await reason(executor, /preparing or sending input/);
  } finally { deliveryPause.reply.resolve(); }
  assert.equal((await sending).status, 200);
  assert.deepEqual(stopped, []);
  assert.equal((await post('/api/executor-view', { ...view, hold: false })).status, 200);

  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/terminal?pane=' + executor.pane.key,
    { origin: webOrigin, headers: { cookie } });
  try {
    await once(socket, 'message');
    await reason(executor, /terminal is being viewed/);
  } finally {
    const closed = once(socket, 'close');
    socket.terminate();
    await closed;
  }
  await eventually(async () => {
    const reply = await get('/api/workspace');
    const { nodes } = await reply.json();
    return nodes[0]?.agents.some(({ id, executorViewGuard }) => id === executor.id && executorViewGuard);
  });
  const reviewedForce = (await (await forceReview(cookie)).json()).force;
  paused = { started: Promise.withResolvers(), reply: Promise.withResolvers() };
  const revoked = forceQuit(reviewedForce.confirmation);
  try {
    await paused.started.promise;
    store.writeKeys([{ ...ownerKey, grant: operatorGrant }, ...keys.slice(1)]);
  } finally { paused.reply.resolve(); }
  assert.equal((await revoked).status, 403);
  assert.deepEqual(stopped, []);
  store.writeKeys(keys);
  assert.equal((await forceQuit(reviewedForce.confirmation)).status, 409);
  paused = { started: Promise.withResolvers(), reply: Promise.withResolvers() };
  const manual = close(executor);
  try {
    await paused.started.promise;
    const late = await post('/api/executor-view', { ...view, hold: true });
    assert.equal(late.status, 409);
    const lastSend = await post('/api/prompt', { ...protectedTarget, thread: executor.thread, text: 'Close won' });
    assert.equal(lastSend.status, 409);
    assert.deepEqual(stopped, []);
  } finally { paused.reply.resolve(); }
  const result = await manual;
  assert.equal(result.status, 200, JSON.stringify(await result.json()));
  assert.deepEqual(stopped, [executor.id]);
  assert.equal((await close(executor)).status, 409);
  paused = null;

  const { nodes } = await (await get('/api/workspace')).json();
  assert.equal(nodes[0].endedDirectionCounts[owner.id], 1);
  const archived = directionForest(nodes, [], () => false)[0].children.find(({ agent }) => agent.id === executor.id).agent;
  const archive = await (await get('/api/history?' + new URLSearchParams({
    agent: archived.thread, thread: archived.thread, terminatedAt: String(archived.terminatedAt),
  }))).json();
  assert.equal(archive.messages[0].text, 'Recorded result');
  assert.equal((await post('/api/direction-roster/dismiss', { agent: archived.thread, terminatedAt: archived.terminatedAt })).status, 200);

  const legacyTarget = { scope: 'agent', agent: legacy.id, pane: legacy.pane.key };
  const force = (await (await post('/api/executor-close-review', { ...legacyTarget, forceReview: true })).json()).force;
  const submitForce = () => post('/api/close', { ...legacyTarget, inactiveOnly: true, forceConfirmation: force.confirmation });
  nativePause = { started: Promise.withResolvers(), reply: Promise.withResolvers() };
  const forcing = submitForce();
  await nativePause.started.promise;
  const noEndedEntry = async () => {
    for (const credential of [cookie, secondDevice]) {
      const res = await fetch(origin + '/api/workspace', { headers: { cookie: credential, 'x-workbench-executor-views': '2' } });
      const { nodes } = await res.json();
      assert.ok(nodes.find(({ id }) => id === 'local'));
      assert.ok(!directionForest(nodes, [], () => false).some(({ children }) =>
        children.some(({ agent }) => agent.id === legacy.id && agent.terminatedAt)));
    }
  };
  try {
    await noEndedEntry();
    assert.equal((await submitForce()).status, 409);
  } finally { nativePause.reply.resolve(); }
  assert.equal((await forcing).status, 200);
  await noEndedEntry();
  const taskArchive = await get('/api/history?' + new URLSearchParams({ task: '2', agent: legacy.thread, thread: legacy.thread }));
  assert.equal(taskArchive.status, 200);
  assert.equal((await taskArchive.json()).messages[0].text, 'Recorded result');
  assert.equal((await get('/healthz')).status, 200);
});

test('bulk dismissal rechecks Owner scope and exits without modifying tasks or retrying completed removals', async (t) => {
  const path = await scratch(t);
  const store = new Store(join(path, 'web'));
  const peerConfig = store.enroll(store.issue('node', 'peer'));
  store.enroll(store.issue('node', 'offline'));
  store.markConnected(store.enrolled('offline'));
  store.enroll(store.issue('node', 'revoked'));
  store.markConnected(store.enrolled('revoked'));
  const webOrigin = 'https://workbench.example';
  store.writeKeys([
    { id: 'user' },
    { id: 'local-only', grant: { role: 'operator', nodes: ['local'] } },
    { id: 'peer-only', grant: { role: 'operator', nodes: ['peer'] } },
    { id: 'viewer', grant: { role: 'viewer', nodes: ['local'] } },
    { id: 'revoked-key' },
  ]);
  const auth = new Auth(store, new URL(webOrigin));
  const cookies = new Map(store.keys().map(({ id }) => [id, auth.issueSession(id).split(';')[0]]));
  const owner = { id: 'owner', title: 'Owner', direction: 'direction', expert: true };
  const other = { ...owner, id: 'other', title: 'Other Owner', direction: 'other-direction' };
  const member = (id, extra) => ({ id, title: id, thread: id + '-thread', direction: owner.direction, ...extra });
  const working = member('working', { state: 'working' });
  const checking = member('checking', { state: 'unknown' });
  const ended = member('ended');
  const resumed = member('resumed');
  const unrelated = member('unrelated', { direction: other.direction });
  const close = (item) => ({ ...item, exited: true, terminatedAt: 2000 });
  const assigned = (executorNode, executorThread, terminatedAt) => ({
    ownerNode: 'local', ownerDirection: owner.direction, executorNode, executorThread,
    executorTitle: executorThread, terminatedAt,
  });
  const assignments = [
    assigned('peer', 'peer-ended', 2000), assigned('offline', 'offline-ended', 2000),
    assigned('offline', 'offline-unverified'), assigned('revoked', 'revoked-ended', 2000),
  ];
  const task = { id: 144, title: 'Archived task', owner: { direction: owner.direction }, history: [{ kind: 'done' }] };
  let archived = false;
  let restarted = false;
  let peerAvailable = false;
  let onFreshCatalog;
  const bridge = (name) => ({ socket: join(path, name + '.sock'), marker: join(path, name + '.json') });
  const local = {
    cleanup() {}, close() {}, kanbanBridgeInfo: () => bridge('gateway'), kanbanCall: () => ({ deliveries: [] }),
    async directionAssignments() { return assignments; },
    request(method, args) {
      if (method === 'kanban') return task;
      assert.equal(method, 'catalog');
      if (archived && args?.fresh) {
        restarted = true;
        const onRead = onFreshCatalog;
        onFreshCatalog = undefined;
        onRead?.();
      }
      const record = restarted ? { ...resumed, id: 'resumed-again', state: 'working' }
        : archived ? close(resumed) : resumed;
      return { snapshotAvailable: true, agents: [owner, other, working, checking,
        archived ? close(ended) : ended, archived ? close(unrelated) : unrelated, record] };
    },
  };
  const peer = {
    cleanup() {}, close() {}, kanbanBridgeInfo: () => bridge('peer'), kanbanCall: () => ({}),
    request(method, args) {
      assert.equal(method, 'catalog');
      return { snapshotAvailable: !args?.fresh || peerAvailable, agents: [] };
    },
  };
  const server = await startServer({
    local, localName: 'gateway', store, sharedTasks: true, listen: '127.0.0.1:0', origin: webOrigin,
  });
  const origin = 'http://127.0.0.1:' + server.address.port;
  peerConfig.gateway = origin;
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    try { await connector; } finally { await server.close(); }
  });
  const connector = runConnector(peerConfig, peer, controller.signal, { sharedTasks: true });
  const get = (route, user = 'user') => fetch(origin + route, { headers: { cookie: cookies.get(user) } })
    .then((response) => response.json());
  const dismiss = (agent = owner.id, user = 'user') => fetch(origin + '/api/direction-roster/dismiss-ended', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: webOrigin, cookie: cookies.get(user) },
    body: JSON.stringify({ node: 'local', agent }),
  });
  await eventually(async () => (await get('/api/workspace')).nodes.some(({ id, state }) => id === 'peer' && state === 'online'));
  archived = true;
  const before = await eventually(async () => {
    const { nodes } = await get('/api/workspace');
    const gateway = nodes.find(({ id }) => id === 'local');
    return gateway.terminatedAgents.some(({ id }) => id === resumed.id) && gateway;
  });
  assert.deepEqual(before.endedDirectionCounts, { [owner.id]: 5, [other.id]: 1 });
  const onlyLocal = await get('/api/workspace', 'local-only');
  assert.deepEqual(onlyLocal.nodes[0].endedDirectionCounts, { [owner.id]: 2, [other.id]: 1 });
  const dismissalPath = join(store.directory, 'direction-dismissals.json');
  assert.equal((await dismiss(owner.id, 'viewer')).status, 403);
  assert.equal((await dismiss(owner.id, 'peer-only')).status, 403);
  assert.equal((await dismiss(working.id)).status, 409);
  onFreshCatalog = () => store.writeKeys(store.keys().filter(({ id }) => id !== 'revoked-key'));
  assert.equal((await dismiss(owner.id, 'revoked-key')).status, 401);
  await assert.rejects(readFile(dismissalPath), { code: 'ENOENT' });

  assert.deepEqual(await (await dismiss(owner.id, 'local-only')).json(), { dismissed: 1, skipped: 1 });
  onFreshCatalog = () => assert.equal(store.revokeNode('revoked'), true);
  assert.deepEqual(await (await dismiss()).json(), { dismissed: 1, skipped: 1 });
  peerAvailable = true;
  const retries = await Promise.all([dismiss(), dismiss()].map(async (request) => (await request).json()));
  assert.deepEqual(retries.sort((a, b) => b.dismissed - a.dismissed), [
    { dismissed: 1, skipped: 0 }, { dismissed: 0, skipped: 0 },
  ]);
  assert.deepEqual(await (await dismiss()).json(), { dismissed: 0, skipped: 0 });

  const { nodes } = await get('/api/workspace');
  assert.deepEqual(nodes.find(({ id }) => id === 'local').endedDirectionCounts, { [other.id]: 1 });
  const dismissals = JSON.parse(await readFile(dismissalPath, 'utf8'));
  assert.deepEqual(dismissals.map(({ id }) => id).sort(), [ended.thread, 'offline-ended', 'peer-ended'].sort());
  const batch = (records, user = 'user') => fetch(origin + '/api/direction-roster/dismiss-ended', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: webOrigin, cookie: cookies.get(user) },
    body: JSON.stringify({ node: 'local', records }),
  });
  const target = { id: unrelated.thread, at: 2000 };
  assert.equal((await batch([target], 'viewer')).status, 403);
  assert.equal((await batch([target, target])).status, 400);
  assert.deepEqual(await (await batch([{ ...target, at: 1999 }])).json(), { dismissed: 0, skipped: 1 });
  assert.deepEqual(await (await batch([target, { id: resumed.thread, at: 2000 }])).json(), { dismissed: 1, skipped: 1 });
  assert.deepEqual(await (await batch([target])).json(), { dismissed: 0, skipped: 0 });
  assert.deepEqual(await get('/api/kanban/144'), task);
});

test('Web task APIs scope queues by node and route linked confirmations to their assigned node', async (t) => {
  const path = await scratch(t);
  const store = new Store(join(path, 'web'));
  const config = store.enroll(store.issue('node', 'peer'));
  store.enroll(store.issue('node', 'unassigned'));
  const origin = 'https://workbench.example';
  store.writeKeys([
    { id: 'owner' },
    { id: 'local', grant: { role: 'operator', nodes: ['local'] } },
    { id: 'peer', grant: { role: 'operator', nodes: ['peer'] } },
    { id: 'viewer', grant: { role: 'viewer', nodes: ['peer'] } },
    { id: 'unassigned', grant: { role: 'operator', nodes: ['unassigned'] } },
  ]);
  const auth = new Auth(store, new URL(origin));
  const cookies = new Map(store.keys().map(({ id }) => [id, auth.issueSession(id).split(';')[0]]));
  const localItem = { id: '01944000-1111-7777-aaaa-555555555555', taskId: 10, title: 'Local confirmation' };
  const remoteItem = { id: '01944000-1111-7777-aaaa-444444444444', taskId: 10, title: 'Peer confirmation' };
  const unrelated = { id: '01944000-1111-7777-aaaa-333333333333', taskId: 11, title: 'Unrelated confirmation' };
  const task = { id: 10, title: 'Mixed task', state: 'blocked', assignee: { node: 'peer', thread: 'executor' }, confirmations: [localItem] };
  const remoteTask = { id: 9, title: 'Peer task', state: 'todo', assignee: { node: 'peer', thread: 'second' } };
  const local = new LocalNode({ socket: '/fixture/tmux.sock' });
  const localArgs = [];
  local.coreCommand = async (args) => {
    switch (args[0]) {
      case 'web-kanban-bridge-info': return JSON.stringify({ socket: join(path, 'gw.sock'), marker: join(path, 'gw.json') });
      case 'web-kanban-call': return JSON.stringify({ deliveries: [] });
      case 'web-kanban':
        localArgs.push(args);
        if (args.includes('--id')) return JSON.stringify(args[2] === '10' ? task : remoteTask);
        return JSON.stringify(args.includes('--before')
          ? { tasks: [remoteTask], next: null } : { tasks: [task], next: 10 });
      case 'web-confirmations':
        if (args[1] === 'skip' && args[2] === '--help') return 'Usage: tmux-agent-workbench web-confirmations skip --thread <THREAD>';
        localArgs.push(args);
        if (args[5] === localItem.id) return JSON.stringify({ ...localItem, updated: 'local' });
        throw Object.assign(new Error(), { stderr: 'confirmation was not found for this task\n' });
      default: throw new Error('Unexpected Core call ' + args[0]);
    }
  };
  const peerArgs = [];
  const peer = new LocalNode({ socket: '/fixture/other-tmux.sock' });
  peer.coreCommand = async (args, options) => {
    if (args[0] === 'web-kanban-bridge-info') return JSON.stringify({ socket: join(path, 'peer.sock'), marker: join(path, 'peer.json') });
    assert.deepEqual(args, ['web-kanban-call']);
    const input = JSON.parse(options.input);
    if (input.mode === 'confirmations') {
      assert.deepEqual(input, { mode: 'confirmations', task: 10 });
      return JSON.stringify({ items: [{ ...remoteItem, node: 'spoofed' }, unrelated] });
    }
    assert.equal(input.mode, 'answer-confirmation');
    assert.equal(input.task, 10);
    assert.equal(input.id.toLowerCase(), remoteItem.id);
    peerArgs.push(input);
    if (input.message === 'Stale answer') {
      throw Object.assign(new Error(), { stderr: 'this confirmation has already been answered\n' });
    }
    return JSON.stringify({ ...remoteItem, updated: input.message ? 'resolve' : input.skip ? 'skip' : 'retry' });
  };
  const server = await startServer({ local, localName: 'gateway', store, sharedTasks: true, listen: '127.0.0.1:0', origin });
  config.gateway = 'http://127.0.0.1:' + server.address.port;
  const get = (path, principal = 'owner') => fetch(config.gateway + '/api/kanban' + path, {
    headers: { Cookie: cookies.get(principal) },
  });
  const post = (id, fields, principal = 'owner') => fetch(config.gateway + '/api/kanban/' + id + '/confirmations', {
    method: 'POST', headers: { Cookie: cookies.get(principal), Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  });
  const controller = new AbortController();
  const connection = runConnector(config, peer, controller.signal, { sharedTasks: true });
  try {
    await eventually(async () => {
      const data = await (await get('/10')).json();
      return data.confirmations?.length === 2;
    });
    assert.equal((await get('?node=peer', 'local')).status, 403);
    assert.equal((await get('?node=unknown')).status, 403);
    assert.equal((await get('/index?node=peer', 'unassigned')).status, 403);
    assert.equal((await get('', 'peer')).status, 403);
    assert.equal((await get('?node=peer&state=blocked&before=20', 'peer')).status, 200);
    assert.deepEqual(localArgs.at(-1), ['web-kanban', '--state', 'blocked', '--before', '20', '--node=peer']);
    assert.equal((await get('', 'local')).status, 200);
    assert.deepEqual(localArgs.at(-1), ['web-kanban', '--node=local']);
    assert.equal((await get('')).status, 200);
    assert.deepEqual(localArgs.at(-1), ['web-kanban']);
    assert.deepEqual(await (await get('/index?node=peer', 'viewer')).json(), {
      tasks: [task, remoteTask].map(({ id, title, state }) => ({ id, title, state })),
    });
    assert.deepEqual(localArgs.slice(-2), [
      ['web-kanban', '--node=peer'], ['web-kanban', '--before', '10', '--node=peer'],
    ]);
    const tagged = { ...remoteItem, node: 'peer' };
    assert.deepEqual((await (await get('/10')).json()).confirmations, [localItem, tagged]);
    assert.equal((await get('/10', 'local')).status, 403);
    assert.deepEqual((await (await get('/10', 'peer')).json()).confirmations, [tagged]);
    assert.equal((await get('/10', 'unassigned')).status, 403);
    assert.equal((await get('/9', 'local')).status, 403);
    assert.equal((await post(10, { id: remoteItem.id, skip: true }, 'viewer')).status, 403);
    assert.equal((await post(10, { id: remoteItem.id, skip: true }, 'local')).status, 403);
    assert.equal((await post(10, { id: unrelated.id, skip: true }, 'peer')).status, 404);
    assert.equal((await post(10, { id: remoteItem.id, node: 'peer', skip: true })).status, 400);
    assert.deepEqual(peerArgs, []);
    assert.deepEqual(await (await post(10, { id: localItem.id, message: 'Local answer' })).json(),
      { ...localItem, updated: 'local' });
    assert.deepEqual(await (await post(10, { id: remoteItem.id.toUpperCase(), message: 'Peer answer' }, 'peer')).json(),
      { ...tagged, updated: 'resolve' });
    assert.deepEqual(await (await post(10, { id: remoteItem.id, retry: true }, 'peer')).json(),
      { ...tagged, updated: 'retry' });
    assert.deepEqual(await (await post(10, { id: remoteItem.id, skip: true })).json(),
      { ...tagged, updated: 'skip' });
    assert.equal((await post(10, { id: remoteItem.id, message: 'Stale answer' }, 'peer')).status, 409);
    assert.equal(peerArgs[0].message, 'Peer answer');
    controller.abort();
    await connection;
    assert.deepEqual((await (await get('/10')).json()).confirmations, [localItem]);
    assert.equal((await post(10, { id: remoteItem.id, skip: true })).status, 503);
    assert.equal((await get('?node=peer', 'peer')).status, 200);
  } finally {
    controller.abort();
    try { await connection; } finally { await server.close(); }
  }
});

test('cross-node continuation checks the old node and resolves only the selected new Executor', async (t) => {
  const directory = await scratch(t);
  const direction = randomUUID();
  const oldThread = randomUUID();
  const nextThread = randomUUID();
  const nextDirection = randomUUID();
  const actor = { role: 'owner', direction, thread: randomUUID(), title: 'Owner' };
  const card = { id: 159, revision: 5, state: 'blocked',
    assignee: { thread: oldThread, node: 'old-node' } };
  const command = { command: 'reassign', id: card.id, revision: card.revision,
    pane: '%17', node: 'next-node', note: 'Use the new model for the remaining work' };
  const localCalls = [];
  const peerCalls = [];
  let oldConfirmation = { id: randomUUID(), resolution: null };
  let oldOnline = true;
  const shared = new SharedTasks({
    async kanbanCall(input) {
      localCalls.push(input);
      if (input.command?.command === 'show') return card;
      if (input.mode === 'pending') return { deliveries: [] };
      return { ...card, assignee: input.executor };
    },
  }, (node) => ({
    async request(method, input) {
      assert.equal(method, 'kanban-call');
      peerCalls.push({ node, ...input });
      if (node === 'old-node') {
        if (!oldOnline) throw new Failure(503, 'The previous Executor node is offline.');
        return { items: [oldConfirmation] };
      }
      return { thread: nextThread, direction: nextDirection, title: 'Neon Executor', node: 'ignored' };
    },
  }), () => ['old-node', 'next-node'], directory);
  t.after(() => shared.stop());
  const input = { mode: 'run', actor, command };
  await assert.rejects(shared.run({ ...input, actor: { ...actor, role: 'worker' } }), /pending confirmations/);
  await assert.rejects(shared.run(input), /pending confirmations/);
  assert.deepEqual(peerCalls.slice(1), [{ node: 'old-node', mode: 'confirmations', task: card.id }]);
  assert.ok(!localCalls.some((call) => call.command?.command === 'reassign'));

  const close = { ...input, command: { command: 'update', id: card.id, revision: card.revision,
    state: 'done', verification: 'E2E passed' } };
  await assert.rejects(shared.run(close), /pending confirmations/);
  oldOnline = false;
  await assert.rejects(shared.run(close), /previous Executor node is offline/);
  assert.ok(!localCalls.some((call) => call.command?.state === 'done'));
  await assert.rejects(shared.run(input), /previous Executor node is offline/);
  oldOnline = true;
  oldConfirmation = { ...oldConfirmation, resolution: { message: 'Approved', awaitingDelivery: [] } };
  const result = await shared.run(input);
  assert.equal(result.state, 'blocked');
  assert.deepEqual(result.assignee, {
    thread: nextThread, direction: nextDirection, title: 'Neon Executor', node: 'next-node',
  });
  assert.deepEqual(peerCalls.at(-1), { node: 'next-node', mode: 'executor', pane: '%17' });
  assert.equal(localCalls.find((call) => call.command?.command === 'reassign').previous_executor_checked, true);
});

test('graded routing checks the task ACL and obtains settings from the target connector', async (t) => {
  const directory = await scratch(t);
  const direction = randomUUID();
  const thread = randomUUID();
  const requestId = randomUUID();
  const observation = { executor: { thread, direction }, idle: true, models: [],
    actual: { cli: 'codex', model: 'gpt-6.1-terra', effort: 'high', speed: 'standard' } };
  const calls = [];
  let recorded = false;
  let deny = false;
  let old = false;
  let pumps = 0;
  const local = {
    async kanbanCall(input) {
      if (input.mode === 'pending') { pumps++; return { deliveries: [] }; }
      calls.push(['local', input]);
      if (input.mode === 'dispatch-authorize') {
        if (deny) throw new Failure(403, 'Only the Owner can route.');
        return { recorded };
      }
      return input;
    },
  };
  const gateway = new SharedTasks(local, (node) => ({
    request(method, input) {
      assert.equal(method, 'kanban-call');
      requirePeerTaskCall(input, node);
      calls.push([node, input]);
      if (input.mode === 'dispatch-owner') return { thread, executorDefaults: { revision: 0, defaults: null } };
      if (old) throw new Failure(400, 'Unsupported peer task operation.');
      return observation;
    },
  }), () => [], directory);
  t.after(() => gateway.stop());
  const identity = { role: 'owner', title: 'Owner', direction, thread };
  const command = { command: 'route', id: 123, revision: 8, node: 'next', pane: '%42',
    action: 'assign', expectedThread: thread, requestId, tier: 'terra', reason: 'Review the evidence.' };
  const input = { mode: 'run', actor: identity, command, dispatch: { actual: 'spoofed from caller' } };
  deny = true;
  await assert.rejects(gateway.run(input, 'source'), /Only the Owner/);
  assert.deepEqual(calls.splice(0).map(([node, call]) => [node, call.mode]), [['local', 'dispatch-authorize']]);
  old = true;
  deny = false;
  await assert.rejects(gateway.run(input, 'source'), /Update the target Workbench Connector and Core/);
  assert.equal(calls.splice(0).some(([, call]) => call.mode === 'run'), false);
  old = false;
  const result = await gateway.run(input, 'source');
  assert.deepEqual(result.dispatch, observation);
  assert.equal(result.actor.node, 'source');
  assert.deepEqual(calls.splice(0).map(([node, call]) => [node, call.mode]), [
    ['local', 'dispatch-authorize'], ['source', 'dispatch-owner'], ['next', 'dispatch-target'], ['local', 'run'],
  ]);
  recorded = true;
  const retry = await gateway.run(input, 'source');
  assert.equal(retry.dispatch, undefined);
  assert.deepEqual(calls.map(([node, call]) => [node, call.mode]), [['local', 'dispatch-authorize'], ['local', 'run']]);
  recorded = false;
  await eventually(() => pumps > 0);
  const beforeResume = pumps;
  await gateway.run({ ...input, command: { ...command, action: 'resume' } }, 'source');
  assert.equal(pumps, beforeResume);
});

test('historical follow-ups resolve the original node before considering any replacement', async (t) => {
  const directory = await scratch(t);
  const direction = randomUUID();
  const original = { thread: randomUUID(), node: 'executor-node', direction };
  const replacement = { thread: randomUUID(), direction, title: 'Fresh executor' };
  const command = { command: 'continue', id: 42, revision: 3, note: 'New work',
    requestId: randomUUID(), fallbackPane: '%31', fallbackThread: replacement.thread };
  const actor = { role: 'owner', title: 'Owner', direction, thread: randomUUID() };
  let recorded = false;
  let authorized = true;
  let online = true;
  let observation = { status: 'starting', pane: '%28' };
  const operations = [];
  const local = {
    async kanbanCall(input) {
      if (input.mode === 'pending') return { deliveries: [] };
      operations.push({ node: 'local', ...input });
      if (input.mode === 'continue-authorize') {
        if (!authorized) throw new Failure(403, 'Owner required');
        return { recorded, executor: original, owner: { direction }, executorDirection: direction };
      }
      if (input.mode === 'continue-fallback') return replacement;
      return input.continuation ?? {};
    },
  };
  const shared = new SharedTasks(local, (node) => ({
    async request(method, input) {
      assert.equal(method, 'kanban-call');
      requirePeerTaskCall(input, node);
      operations.push({ node, ...input });
      if (!online) throw new Failure(503, 'Original executor node is offline.');
      if (input.mode === 'confirmations') return { items: [] };
      assert.deepEqual(input, { mode: 'continue-target', executor: original, direction, launch: true, hostOwner: 'local' });
      return observation;
    },
  }), () => online ? ['executor-node'] : [], directory);
  t.after(() => shared.stop());
  const request = { mode: 'run', actor, command };
  authorized = false;
  await assert.rejects(shared.run(request), /Owner required/);
  assert.equal(operations.length, 1);
  authorized = true;
  online = false;
  await assert.rejects(shared.run(request), /offline/);
  assert.equal(operations.at(-1).mode, 'confirmations');
  online = true;
  assert.deepEqual(await shared.run(request), { original: observation, replacement: undefined });
  assert.ok(!operations.some(({ mode }) => mode === 'continue-fallback'));
  observation = { status: 'unavailable', reason: 'Missing session' };
  assert.deepEqual(await shared.run(request), { original: observation, replacement });
  assert.equal(operations.at(-2).mode, 'continue-fallback');
  recorded = true;
  operations.length = 0;
  await shared.run(request);
  assert.deepEqual(operations.map(({ mode }) => mode), ['continue-authorize', 'run']);
});

test('the gateway settles a pending recovery only on its recorded pane and without launching another', async (t) => {
  const directory = await scratch(t);
  const direction = randomUUID();
  const actor = { role: 'owner', title: 'Owner', direction, thread: randomUUID() };
  const original = { thread: randomUUID(), node: 'executor-node', direction };
  const job = { task: 42, revision: 3, actor, pane: '%28', expiresAt: Date.now() + 10_000,
    choice: { note: 'New work', requestId: randomUUID(), fallbackPane: '%31', fallbackThread: randomUUID() } };
  let observed = { status: 'ready', pane: '%29', resumed: true };
  let expireDuringObservation = false;
  let resumed = Promise.withResolvers();
  const applied = [];
  const settled = Promise.withResolvers();
  const shared = new SharedTasks({
    async kanbanCall(input) {
      if (input.mode === 'pending') return { deliveries: [], continuations: [job] };
      if (input.mode === 'continue-authorize') {
        return { executor: original, owner: { direction }, executorDirection: direction };
      }
      applied.push(input);
      settled.resolve();
      return {};
    },
  }, () => ({
    async request(method, input) {
      assert.equal(method, 'kanban-call');
      if (input.mode === 'confirmations') return { items: [] };
      assert.equal(input.mode, 'continue-target');
      assert.equal(input.launch, false);
      if (expireDuringObservation) job.expiresAt = Date.now() - 1;
      resumed.resolve();
      return observed;
    },
  }), () => ['executor-node'], directory);
  t.after(() => shared.stop());
  shared.schedule();
  await resumed.promise;
  await delay(0);
  assert.deepEqual(applied, []);

  observed = { status: 'ready', pane: '%28', resumed: false };
  resumed = Promise.withResolvers();
  shared.schedule();
  await resumed.promise;
  await delay(0);
  assert.deepEqual(applied, []);

  observed = { status: 'ready', pane: '%28', resumed: true };
  expireDuringObservation = true;
  resumed = Promise.withResolvers();
  shared.schedule();
  await resumed.promise;
  await delay(0);
  assert.deepEqual(applied, []);

  expireDuringObservation = false;
  job.expiresAt = Date.now() + 10_000;
  resumed = Promise.withResolvers();
  shared.schedule();
  await settled.promise;
  assert.equal(applied.length, 1);
  assert.deepEqual(applied[0].continuation.original, observed);
  assert.equal(applied[0].command.requestId, job.choice.requestId);
});

test('a slow paired recovery leaves the task outbox available on subsequent polls', { timeout: 2500 }, async (t) => {
  const direction = randomUUID();
  const actor = { role: 'owner', title: 'Owner', direction, thread: randomUUID() };
  const executor = { thread: randomUUID(), node: 'executor-node', direction };
  const job = { task: 42, revision: 3, actor, pane: '%28', expiresAt: Date.now() + 10_000,
    choice: { note: 'New work', requestId: randomUUID() } };
  const notice = { node: 'local', task: 51, key: randomUUID() };
  const started = Promise.withResolvers();
  const recovery = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  let observations = 0;
  let deliveries = [];
  const shared = new SharedTasks({
    async kanbanCall(input) {
      if (input.mode === 'pending') return { deliveries, continuations: [job] };
      if (input.mode === 'continue-authorize') return { executor, owner: { direction }, executorDirection: direction };
      assert.deepEqual(input, { mode: 'retry-local', task: notice.task, key: notice.key });
      delivered.resolve();
      return {};
    },
  }, () => ({
    async request(method, input) {
      assert.equal(method, 'kanban-call');
      if (input.mode === 'confirmations') return { items: [] };
      assert.equal(input.mode, 'continue-target');
      observations += 1;
      started.resolve();
      return recovery.promise;
    },
  }), () => ['executor-node'], await scratch(t));
  t.after(() => {
    shared.stop();
    recovery.resolve({ status: 'starting', pane: '%28' });
  });
  shared.schedule();
  await started.promise;
  deliveries = [notice];
  shared.schedule();
  await delivered.promise;
  assert.equal(observations, 1);
});

test('paired follow-ups retain their pane fence across connector upgrades', { timeout: 2500 }, async (t) => {
  const notice = { node: 'executor-node', task: 42, key: randomUUID(), follow_up: true, follow_up_pane: '%28' };
  const attempts = [];
  const acknowledged = [];
  let legacy = true;
  const shared = new SharedTasks({
    async kanbanCall(input) {
      if (input.mode === 'pending') return { deliveries: acknowledged.length ? [] : [notice] };
      acknowledged.push(input);
      return {};
    },
  }, (node) => ({
    async request(method, input) {
      assert.equal(method, 'kanban-call');
      requirePeerTaskCall(input, node);
      attempts.push(input);
      if (legacy && input.mode !== 'queue') throw new Failure(400, 'Unsupported peer task operation.');
      return { queued: true };
    },
  }), () => [notice.node], await scratch(t));
  t.after(() => shared.stop());
  assert.throws(() => requirePeerTaskCall({ mode: 'queue-follow-up', notice }, 'another-node'), /another node/);
  shared.schedule();
  await eventually(() => attempts.length > 0);
  assert.deepEqual(acknowledged, []);

  legacy = false;
  shared.schedule();
  await eventually(() => acknowledged.length > 0);
  const request = { mode: 'queue-follow-up', notice };
  assert.deepEqual(attempts, [request, request]);
  assert.deepEqual(acknowledged, [{ mode: 'ack', task: notice.task, key: notice.key }]);
});

test('paired Agent intake works without a session owner', async (t) => {
  const directory = await scratch(t);
  const direction = randomUUID();
  const actor = { role: 'owner', title: 'Owner', direction, thread: randomUUID() };
  const calls = [];
  const peer = [];
  const shared = new SharedTasks({
    async kanbanCall(input) {
      if (input.mode === 'pending') return { deliveries: [] };
      calls.push(input);
      return { status: 'review-history' };
    },
  }, (node) => ({
    async request(method, input) {
      peer.push({ node, method, input });
      return { direction, name: 'Verified Owner' };
    },
  }), () => ['owner-node'], directory);
  t.after(() => shared.stop());
  const command = { command: 'intake', title: 'Related task', description: 'New instructions',
    requestId: randomUUID(), preview: true };
  await shared.run({ mode: 'run', actor, command }, 'owner-node');
  assert.equal(peer.length, 0);
  assert.equal(calls.at(-1).actor.node, 'owner-node');
  assert.equal(calls.at(-1).owner, undefined);
  await shared.run({ mode: 'run', actor, command: { ...command, preview: false } }, 'owner-node');
  assert.deepEqual(peer, []);
  assert.equal(calls.at(-1).owner, undefined);
});

test('a paired Agent submits a review and only Web admins can accept or return it', {
  skip: !process.env.WORKBENCH_TEST_CORE, timeout: 30_000,
}, async (t) => {
  const path = await scratch(t);
  const local = new LocalNode({ core: process.env.WORKBENCH_TEST_CORE, socket: join(path, 'gateway.tmux.sock') });
  local.env.XDG_STATE_HOME = join(path, 'gateway', 'state');
  local.env.XDG_RUNTIME_DIR = join(path, 'gateway', 'runtime');
  local.env.XDG_CONFIG_HOME = join(path, 'gateway', 'config');
  await mkdir(local.env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
  const owner = { node: 'owner-host', direction: randomUUID(), name: 'Task Owner' };
  const executor = { node: 'executor-host', direction: randomUUID(), thread: randomUUID(), title: 'Assigned Executor' };
  const card = { id: 1, revision: 1, state: 'in-progress', title: 'Verify paired review', description: 'Check the review path',
    source: null, history: [], delivery: null, routing: owner, assignee: executor };
  const board = join(local.env.XDG_STATE_HOME, 'tmux-agent-workbench', 'kanban');
  local.taskBoardDirectory = board;
  await mkdir(board, { recursive: true, mode: 0o700 });
  await writeFile(join(board, 'tasks.json'), JSON.stringify({ schema: 'peer-v2', tasks: { 1: card }, reviews: [] }));

  const origin = 'https://workbench.example';
  const store = new Store(join(path, 'web'));
  store.writeKeys([{ id: 'admin' }, { id: 'operator', grant: { role: 'operator', nodes: [owner.node, executor.node] } },
    { id: 'viewer', grant: { role: 'viewer', nodes: [owner.node, executor.node] } }]);
  const auth = new Auth(store, new URL(origin));
  const cookies = Object.fromEntries(store.keys().map(({ id }) => [id, auth.issueSession(id).split(';')[0]]));
  const server = await startServer({ local, localName: 'gateway', store, sharedTasks: true, listen: '127.0.0.1:0', origin });
  const gateway = 'http://127.0.0.1:' + server.address.port;
  const controller = new AbortController();
  const deliveries = [];
  const previousConnector = process.env.WORKBENCH_TEST_LEGACY_WEB
    ? (await import(pathToFileURL(process.env.WORKBENCH_TEST_LEGACY_WEB))).runConnector
    : runConnector;
  const connect = (node, run = runConnector) => {
    const config = store.enroll(store.issue('node', node));
    config.gateway = gateway;
    const socket = join(path, node, 'bridge.sock');
    const connection = run(config, {
      cleanup() {}, close() {},
      kanbanBridgeInfo: async () => ({ socket, marker: join(path, node, 'bridge.json') }),
      async kanbanCall({ mode, notice }) {
        assert.equal(mode, 'queue');
        deliveries.push({ node, notice });
        return { queued: true };
      },
    }, controller.signal, { sharedTasks: true });
    return { socket, connection };
  };
  const ownerPeer = connect(owner.node);
  const executorPeer = connect(executor.node, previousConnector);
  const endpoint = gateway + '/api/kanban/1';
  const setStatus = (principal, revision, state) => fetch(endpoint + '/status', {
    method: 'POST', headers: { Origin: origin, Cookie: cookies[principal], 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision, state, note: 'Human task decision' }),
  });
  const readCard = () => local.kanban({ id: 1 });
  const update = (socket, revision, state = 'review', note) => socketRequest(socket, JSON.stringify({
    mode: 'run', actor: { ...executor, role: 'worker' }, command: { command: 'update', id: 1, revision, state, note },
  }) + '\n');
  try {
    await eventually(() => Promise.all([ownerPeer, executorPeer].map(({ socket }) => stat(socket))).catch(() => null));
    assert.match((await update(ownerPeer.socket, 0)).error, /current revision/);
    assert.equal((await readCard()).revision, 1);
    const concurrent = await Promise.all([update(executorPeer.socket, 1), update(executorPeer.socket, 1)]);
    assert.equal(concurrent.filter(({ result }) => result?.state === 'review' && result.revision === 2).length, 1,
      JSON.stringify(concurrent));
    assert.equal(concurrent.filter(({ error }) => /current revision/.test(error)).length, 1);
    await eventually(async () => (await readCard()).delivery?.queuedAt);
    assert.equal(deliveries.length, 1);
    const [{ node, notice }] = deliveries;
    assert.equal(node, owner.node);
    assert.equal(notice.direction, owner.direction);
    assert.equal(notice.envelope.sender.thread, executor.thread);
    assert.equal(notice.envelope.sender.node, executor.node);
    assert.equal(notice.envelope.task.id, 1);
    assert.equal(notice.envelope.task.revision, 2);
    assert.match(notice.envelope.body, /Status: .* → (In review|待验收)\.$/);
    assert.equal((await readCard()).history.at(-1).note, null);
    assert.equal((await update(executorPeer.socket, 2)).result.revision, 2);
    assert.match((await update(executorPeer.socket, 2, 'done')).error, /verification/);
    assert.equal(deliveries.length, 1);

    const viewed = await fetch(endpoint, { headers: { Cookie: cookies.viewer } });
    assert.equal(viewed.status, 200);
    assert.equal((await viewed.json()).state, 'review');
    assert.equal((await setStatus('operator', 2, 'done')).status, 403);
    assert.equal((await setStatus('viewer', 2, 'in-progress')).status, 403);
    assert.equal((await setStatus('admin', 1, 'in-progress')).status, 409);
    const returned = await setStatus('admin', 2, 'in-progress');
    assert.equal(returned.status, 200);
    assert.deepEqual(await returned.json(), { revision: 3, state: 'in-progress' });
    assert.equal((await update(executorPeer.socket, 3, 'review', 'Revised result')).result.state, 'review');
    const accepted = await setStatus('admin', 4, 'done');
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { revision: 5, state: 'done' });
    await eventually(async () => (await readCard()).delivery?.queuedAt);
    assert.equal(deliveries.length, 2);
    assert.equal(deliveries[1].node, owner.node);
    assert.match(deliveries[1].notice.envelope.body, /Revised result/);
    assert.match((await update(executorPeer.socket, 5)).error, /open task/);

    assert.equal((await setStatus('viewer', 5, 'cancelled')).status, 403);
    assert.equal((await setStatus('operator', 5, 'cancelled')).status, 403);
    const requests = await Promise.all([setStatus('admin', 5, 'cancelled'), setStatus('admin', 5, 'cancelled')]);
    assert.deepEqual(requests.map(({ status }) => status).sort(), [200, 409]);
    const cancelled = await readCard();
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.revision, 6);
    assert.equal('routing' in cancelled, false);
    assert.equal(cancelled.assignee.thread, executor.thread);
    assert.equal(cancelled.history.filter(({ state }) => state === 'cancelled').length, 1);
    const duplicate = await setStatus('admin', 6, 'cancelled');
    assert.deepEqual(await duplicate.json(), { revision: 6, state: 'cancelled' });

    await eventually(() => deliveries.length >= 4);
    const cancellationNotices = deliveries.slice(2);
    assert.deepEqual(cancellationNotices.map(({ node }) => node).sort(), [executor.node, owner.node]);
    for (const { notice: cancellation } of cancellationNotices) {
      assert.equal(cancellation.envelope.task.revision, 6);
      assert.match(cancellation.envelope.body, /Status: .* → (Cancelled|已取消)\./);
      assert.match(cancellation.envelope.body, /Human task decision/);
    }
    assert.match((await update(executorPeer.socket, 6, 'in-progress')).error, /reopen/);
    const legacyRead = await fetch(endpoint, { headers: { Cookie: cookies.admin } });
    assert.equal(legacyRead.status, 409);
    assert.equal((await legacyRead.json()).code, 'kanban_cancelled_client');
    const currentRead = await fetch(endpoint, { headers: { Cookie: cookies.viewer, 'X-Workbench-Task-States': '2' } });
    assert.equal(currentRead.status, 200);
    assert.equal((await currentRead.json()).state, 'cancelled');
    assert.deepEqual((await local.kanban({ state: 'cancelled' })).tasks.map(({ id }) => id), [1]);
    assert.deepEqual((await local.kanban({ state: 'done' })).tasks, []);
    assert.equal((await local.directionAssignments())[0].active, false);
    const peerRead = await socketRequest(executorPeer.socket, JSON.stringify({
      mode: 'run', actor: { ...executor, role: 'worker' }, command: { command: 'show', id: 1 },
    }) + '\n');
    assert.equal(peerRead.result.state, 'cancelled');
    assert.equal((await setStatus('admin', 6, 'done')).status, 400);
    const reopened = await setStatus('admin', 6, 'todo');
    assert.deepEqual(await reopened.json(), { revision: 7, state: 'todo' });
    const restored = await readCard();
    assert.equal(restored.history.at(-2).state, 'cancelled');
    assert.equal(restored.assignee.thread, executor.thread);
    assert.equal((await local.directionAssignments())[0].active, true);
  } finally {
    controller.abort();
    try { await Promise.all([ownerPeer.connection, executorPeer.connection]); }
    finally { await server.close(); }
  }
});

test('relations remain on the authoritative board across real connector versions', {
  skip: !process.env.WORKBENCH_TEST_CORE || !process.env.WORKBENCH_TEST_LEGACY_CORE || !process.env.WORKBENCH_TEST_LEGACY_WEB,
  timeout: 30_000,
}, async (t) => {
  const path = await scratch(t);
  const core = process.env.WORKBENCH_TEST_CORE;
  const legacy = process.env.WORKBENCH_TEST_LEGACY_CORE;
  const { runConnector: oldConnector } = await import(pathToFileURL(process.env.WORKBENCH_TEST_LEGACY_WEB));
  async function node(id, core) {
    const local = new LocalNode({ core, socket: join(path, id + '.tmux.sock') });
    local.env.XDG_STATE_HOME = join(path, id, 'state');
    local.env.XDG_RUNTIME_DIR = join(path, id, 'runtime');
    local.env.XDG_CONFIG_HOME = join(path, id, 'config');
    await mkdir(local.env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
    return local;
  }
  const local = await node('gateway', core);
  const legacyLocal = await node('gateway', legacy);
  const peer = await node('peer', core);
  const legacyPeer = await node('peer', legacy);
  const direction = randomUUID();
  const actor = { role: 'owner', direction, thread: randomUUID(), title: 'Peer Owner' };
  const task = (id, title, state, owner = null) => ({
    id, title, state, owner, revision: 1, description: 'Existing card', source: null,
    executor: null, history: [], delivery: null,
  });
  const owner = { direction, name: 'Peer Owner', session: '$2', node: 'peer' };
  const tasks = [
    task(1, 'Local source card', 'backlog'),
    task(2, 'Peer historical card', 'done', owner),
    task(3, 'Peer active card', 'todo', owner),
  ];
  const boardPath = join(local.env.XDG_STATE_HOME, 'tmux-agent-workbench', 'kanban');
  await mkdir(boardPath, { recursive: true, mode: 0o700 });
  await writeFile(join(boardPath, 'tasks.json'), JSON.stringify({
    tasks: Object.fromEntries(tasks.map((task) => [task.id, task])), retrospectives: [],
  }));
  const store = new Store(join(path, 'web'));
  const config = store.enroll(store.issue('node', 'peer'));
  const origin = 'https://workbench.example';
  store.writeKeys([
    { id: 'owner' },
    { id: 'local', grant: { role: 'operator', nodes: ['local'] } },
    { id: 'viewer', grant: { role: 'viewer', nodes: ['peer'] } },
  ]);
  const auth = new Auth(store, new URL(origin));
  const cookies = new Map(store.keys().map(({ id }) => [id, auth.issueSession(id).split(';')[0]]));
  const server = await startServer({ local, localName: 'gateway', store, sharedTasks: true, listen: '127.0.0.1:0', origin });
  config.gateway = 'http://127.0.0.1:' + server.address.port;
  const request = (path, principal = 'owner', method = 'GET', requestOrigin = origin) =>
    fetch(config.gateway + '/api/kanban' + path, {
      method, headers: { Cookie: cookies.get(principal), ...(requestOrigin && { Origin: requestOrigin }) },
    });
  const related = async (id, principal) => {
    const response = await request('/' + id, principal);
    assert.equal(response.status, 200);
    return (await response.json()).relatedTasks;
  };
  const startPeer = (run, node) => {
    const controller = new AbortController();
    const connection = run(config, node, controller.signal, { sharedTasks: true });
    return async () => { controller.abort(); await connection; };
  };
  let stopPeer = startPeer(oldConnector, legacyPeer);
  try {
    assert.equal((await request('/1/relations/1', 'owner', 'POST')).status, 400);
    assert.equal((await request('/1/relations/999', 'owner', 'POST')).status, 404);
    assert.equal((await request('/1/relations/2', 'local', 'POST')).status, 403);
    assert.equal((await request('/2/relations/1', 'viewer', 'DELETE')).status, 403);
    assert.equal((await request('/1/relations/2', 'owner', 'POST', null)).status, 403);
    assert.equal((await request('/1/relations/2', 'owner', 'POST')).status, 200);
    await eventually(async () => (await related(1))[0]?.offline !== true);
    assert.deepEqual(await related(1), [{ id: 2, title: 'Peer historical card', state: 'done' }]);
    assert.deepEqual(await related(1, 'local'), []);
    assert.deepEqual(await related(2, 'viewer'), []);
    assert.equal((await request('/2', 'local')).status, 403);
    const { socket: legacySocket } = await legacyPeer.kanbanBridgeInfo();
    const oldView = await socketRequest(legacySocket, JSON.stringify({
      mode: 'run', actor: { role: 'observer', title: 'Legacy operator' }, command: { command: 'show', id: 2 },
    }) + '\n');
    assert.equal(oldView.result.title, 'Peer historical card');
    const oldRead = await legacyLocal.kanban({ id: 1 });
    assert.equal(oldRead.relatedTasks, undefined);

    // Rewrite the old board concurrently with a new relation. The old write
    // still applies, and the independently stored relation remains visible.
    const updateStatus = legacyLocal.kanbanCall({
      mode: 'set-status', task: 3, revision: 1, state: 'in-progress', actor: 'Old Core', note: 'Continue work',
    });
    const change = request('/2/relations/3', 'owner', 'POST');
    assert.equal((await updateStatus).state, 'in-progress');
    assert.equal((await change).status, 200);
    assert.deepEqual(await related(2, 'viewer'), [{ id: 3, title: 'Peer active card', state: 'in-progress' }]);
    await stopPeer();
    assert.deepEqual(await related(1), [{ id: 2, title: 'Peer historical card', state: 'done', offline: true }]);

    stopPeer = startPeer(runConnector, peer);
    const { socket } = await peer.kanbanBridgeInfo();
    await eventually(() => stat(socket).catch(() => null));
    const run = (command) => socketRequest(socket, JSON.stringify({ mode: 'run', actor, command }) + '\n');
    assert.deepEqual((await run({ command: 'relate', id: 3, target: 2 })).result, { changed: false });
    assert.equal((await run({ command: 'relate', id: 3, target: 1 })).result.changed, true);
    assert.equal((await run({ command: 'relate', id: 3, target: 1, remove: true })).result.changed, true);
    assert.deepEqual((await run({ command: 'relate', id: 3, target: 2, remove: true })).result, { changed: true });
    assert.deepEqual(await related(2, 'viewer'), []);

    await legacyLocal.coreCommand(['web-task-delete', '2'], { useTmux: false });
    assert.deepEqual(await related(1), [{ id: 2, missing: true }]);
    assert.equal((await request('/1/relations/2', 'owner', 'DELETE')).status, 200);
    assert.deepEqual(await related(1), []);
  } finally {
    try { await stopPeer(); }
    finally { await server.close(); }
  }
});
