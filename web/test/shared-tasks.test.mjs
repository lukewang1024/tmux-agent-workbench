import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { nodeProtocol, runConnector } from '../connector.mjs';
import { startServer } from '../server.mjs';
import { requirePeerTaskCall, startTaskBridge, taskRequestLimit } from '../shared-tasks.mjs';
import { Failure, Store } from '../state.mjs';
import { LocalNode } from '../tmux.mjs';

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
            pending.push({ task: 1, key: 'review:1:3', node: 'other', direction: 'remote-id', body: 'Review' });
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
  const actor = { role: 'owner', title: 'Fixture owner', direction: 'remote-id', node: 'spoofed' };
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
    assert.equal(remoteCalls.filter(({ mode }) => mode === 'queue').length, 2);
    assert.equal(calls.filter(({ mode }) => mode === 'ack').length, 1);

    const sameNode = await run(connectorPath, { command: 'delegate', pane: '%3', direction: 'ignored' });
    assert.deepEqual(sameNode, { result: { accepted: true } });
    assert.deepEqual(remoteCalls.find(({ mode }) => mode === 'executor'), { mode: 'executor', pane: '%3', direction: 'remote-id' });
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
