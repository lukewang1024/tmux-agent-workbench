import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { Auth } from '../auth.mjs';
import { nodeProtocol } from '../connector.mjs';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';

async function fixture(t, origin, listen = '127.0.0.1:0', options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'wb-loopback-'));
  const store = new Store(directory);
  const { keys = [], nodes = [], onAnswer, ...serverOptions } = options;
  for (const id of nodes) store.enroll(store.issue('node', id));
  store.writeKeys([{ id: 'browser-key' }, { id: 'backup-key' }, ...keys]);
  const auth = new Auth(store, new URL(origin));
  const cookieFor = (id) => auth.issueSession(id).split(';')[0];
  const cookie = cookieFor('browser-key');
  const cookies = Object.fromEntries(keys.map(({ id }) => [id, cookieFor(id)]));
  const requests = [];
  const local = {
    kanbanCall(args) {
      requests.push({ method: 'kanban-call', args });
      return { revision: args.revision + 1, state: args.state };
    },
    cleanup() {}, close() {}, request(method, args) {
      if (method === 'launch-options') return { executorLaunchProfile: true };
      requests.push({ method, args });
      if (method === 'open') return { watch: 'fixture', initial: 'QQ==', seq: 0, rows: 24, cols: 80 };
      if (method === 'read') return { seq: args.after };
      if (method === 'answer-chat-question') return onAnswer?.(args);
      return {};
    },
  };
  try {
    const gateway = await startServer({ store, local, localName: 'fixture', origin, listen, ...serverOptions });
    t.after(async () => { await gateway.close(); await rm(directory, { recursive: true, force: true }); });
    return { port: gateway.address.port, store, cookie, cookies, requests };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

function http(port, path, { headers, method = 'GET', input } = {}) {
  return new Promise((resolve, reject) => {
    const data = input === undefined ? undefined : JSON.stringify(input);
    if (data !== undefined) headers = { ...headers, 'Content-Length': Buffer.byteLength(data) };
    const req = request({ hostname: '127.0.0.1', port, path, headers, method, agent: false }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (part) => { text += part; });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, headers: res.headers, data: text ? JSON.parse(text) : null }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('HTTP test timed out')));
    req.end(data);
  });
}

function upgrade(port, path, options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + path, { ...options, handshakeTimeout: 2000 });
    const initial = once(ws, 'message', { signal: AbortSignal.timeout(3000) }).then(([packet]) => packet);
    initial.catch(() => {});
    ws.once('open', () => resolve({ ws, initial }));
    ws.once('error', reject);
    ws.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode);
      ws.terminate();
    });
  });
}

async function useTerminal(result) {
  assert.ok(result.ws instanceof WebSocket);
  assert.equal(JSON.parse(await result.initial).initial, 'QQ==');
  const reply = once(result.ws, 'message', { signal: AbortSignal.timeout(2000) });
  result.ws.send(JSON.stringify({ type: 'take' }));
  const [message] = await reply;
  assert.deepEqual(JSON.parse(message), { writable: true });
}

const terminalPath = '/api/terminal?pane=1.2.3.4';
const json = { 'Content-Type': 'application/json' };

for (const node of ['local', 'fixture-peer']) test(`TraeX answers use existing chat and terminal leases for ${node}`, async (t) => {
  const origin = 'http://localhost:17080';
  const Host = 'localhost:17080';
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  t.after(() => finish.resolve({ answered: true }));
  const dispatched = [];
  const onAnswer = (args) => {
    dispatched.push(args);
    started.resolve();
    return finish.promise;
  };
  const { port, store } = await fixture(t, origin, undefined, { onAnswer });
  if (node !== 'local') {
    const { credential } = store.enroll(store.issue('node', node));
    const { ws } = await upgrade(port, '/node/control', { headers: {
      Host, 'x-workbench-node': node, 'x-workbench-protocol': nodeProtocol, Authorization: 'Bearer ' + credential,
    } });
    t.after(() => ws.terminate());
    ws.on('message', async (data) => {
      const { id, method, args } = JSON.parse(data);
      const result = method === 'open' ? { watch: 'fixture', initial: 'QQ==', seq: 0, rows: 24, cols: 80 }
        : method === 'read' ? { seq: args.after } : method === 'answer-chat-question' ? await onAnswer(args) : {};
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, result }));
    });
  }
  const terminal = await upgrade(port, terminalPath + '&node=' + node, { headers: { Host }, origin });
  t.after(() => terminal.ws.terminate());
  await useTerminal(terminal);
  const payload = { node, agent: 'trae', pane: '1.2.3.4', thread: 'c5a27de3-936f-446e-9de1-797eaa1cfc00',
    question: 'a'.repeat(64), answers: [[1]] };
  const post = () => http(port, '/api/chat-question', { method: 'POST', headers: { ...json, Host, Origin: origin }, input: payload });
  const held = await post();
  assert.equal(held.status, 409);
  assert.equal(held.data.code, 'terminal_input_busy');
  assert.deepEqual(dispatched, []);

  const release = once(terminal.ws, 'message', { signal: AbortSignal.timeout(2000) });
  terminal.ws.send(JSON.stringify({ type: 'release' }));
  assert.deepEqual(JSON.parse((await release)[0]), { writable: false });
  const first = post();
  try {
    await Promise.race([started.promise, first.then(() => assert.fail('The answer never acquired the chat lease.'))]);
    const second = await post();
    assert.equal(second.status, 409);
    assert.equal(second.data.code, 'chat_operation_busy');
    assert.deepEqual(dispatched, [payload]);
  } finally {
    finish.resolve({ answered: true });
    assert.equal((await first).status, 200);
  }
});

test('direct localhost and IPv4 loopback share workspace access at the configured browser port', async (t) => {
  const testPort = 17080;
  const origin = 'http://localhost:' + testPort;
  const { port, requests, cookie, store } = await fixture(t, origin);
  const same = { Host: 'localhost:' + testPort, Origin: origin };
  const ip = { Host: '127.0.0.1:' + testPort, Origin: 'http://127.0.0.1:' + testPort };
  for (const { Host, Origin } of [same, ip]) {
    const session = await http(port, '/api/session', { headers: { Host, 'Sec-Fetch-Site': 'same-origin' } });
    assert.deepEqual(session.data, { authenticated: true, loopback: true });
    assert.equal(session.headers['set-cookie'], undefined);
    assert.equal((await http(port, '/api/workspace', { headers: { Host } })).status, 200);
    assert.equal((await http(port, '/api/usage', { method: 'POST', headers: { Host, Origin } })).status, 200);
    assert.equal((await http(port, '/api/file-preview', {
      method: 'POST', headers: { Host, Origin, ...json }, input: { node: 'local', path: '/outside.md' },
    })).status, 200);
    assert.equal(requests.at(-1).args.allowOutsideWorkspace, true);
    assert.equal((await http(port, '/api/passkeys', { headers: { Host } })).status, 401);
    assert.equal((await http(port, '/api/usage', { method: 'POST', headers: { Host } })).status, 403);
  }
  for (const [path, method] of [['/api/passkeys', 'DELETE'], ['/api/passkeys/invitations', 'POST'], ['/api/logout', 'POST']]) {
    assert.equal((await http(port, path, { method, headers: same })).status, 401);
  }
  const registration = '/api/auth/register/options';
  assert.equal((await http(port, registration, { method: 'POST', headers: { ...same, ...json }, input: {} })).status, 403);
  const invite = store.issue('passkey');
  assert.equal((await http(port, registration, { method: 'POST', headers: { ...same, ...json }, input: { invite } })).status, 200);
  const signed = (await http(port, '/api/session', { headers: { ...same, Cookie: cookie } })).data;
  assert.equal(signed.authenticated, true);
  assert.match(signed.viewId, /^[a-f0-9]{24}$/);
  assert.equal((await http(port, '/api/passkeys', { headers: { ...same, Cookie: cookie } })).status, 200);
  const terminal = await upgrade(port, terminalPath, { headers: { Host: ip.Host }, origin: ip.Origin });
  const socket = terminal.ws;
  t.after(() => socket?.terminate());
  await useTerminal(terminal);
  const revoked = await http(port, '/api/passkeys', { method: 'DELETE', headers: { ...same, Cookie: cookie, ...json },
    input: { id: 'browser-key' } });
  assert.equal(revoked.status, 200);
  const released = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'release' }));
  const [message] = await released;
  assert.deepEqual(JSON.parse(message), { writable: false });
  const closed = once(socket, 'close');
  socket.close();
  await closed;
  assert.ok(requests.some(({ method }) => method === 'open'));
});

test('untrusted host, origin, fetch metadata and forwarding signals never grant loopback access', async (t) => {
  const origin = 'http://localhost:17080';
  const { port } = await fixture(t, origin);
  const Host = 'localhost:17080';
  const headers = [
    { Host: 'workbench.example.net', Origin: origin },
    { Host: 'localhost.evil.example:17080', Origin: origin },
    { Host: 'localhost:17081', Origin: origin },
    { Host, Origin: 'https://workbench.example.net' },
    { Host, Origin: 'http://127.0.0.1:17080' },
    { Host, Origin: 'http://localhost:17081' },
    { Host, Origin: 'null' },
    { Host, 'Sec-Fetch-Site': 'cross-site' },
    { Host, 'Sec-Fetch-Site': 'same-site' },
    { Host, Forwarded: 'for=127.0.0.1' },
    { Host, 'X-Forwarded-Prefix': '/workbench' },
    { Host, 'X-Forwarded-Proto': 'http' },
    { Host, 'X-Real-IP': '127.0.0.1' },
    { Host, Via: '1.1 localhost' },
  ];
  for (const requestHeaders of headers) {
    const session = await http(port, '/api/session', { headers: requestHeaders });
    assert.deepEqual(session.data, { authenticated: false }, JSON.stringify(requestHeaders));
    assert.equal((await http(port, '/api/workspace', { headers: requestHeaders })).status, 401);
  }
  assert.equal((await http(port, '/api/workspace', {
    headers: ['Host', Host, 'Host', 'workbench.example.net'],
  })).status, 401);
  assert.equal((await http(port, '/api/workspace', {
    headers: ['Host', Host, 'Origin', origin, 'Origin', 'https://workbench.example.net'],
  })).status, 401);
  assert.equal((await http(port, 'http://localhost:17080/api/workspace', { headers: { Host } })).status, 401);
  assert.equal(await upgrade(port, terminalPath, { headers: { Host } }), 403);
  for (const { Origin, ...other } of headers) {
    assert.equal(await upgrade(port, terminalPath, { headers: other, origin: Origin || origin }), 403);
  }
});

test('adding a subdirection uses the existing same-origin Workbench access', async (t) => {
  const origin = 'http://localhost:17080';
  const { port, requests, cookie } = await fixture(t, origin);
  const input = { node: 'local', session: '$1', direction: 'c5a27de3-936f-446e-9de1-797eaa1cfc00',
    name: 'Review', message: 'Check the result' };
  const post = (headers) => http(port, '/api/subdirections', { method: 'POST', headers: { ...json,
    Host: 'localhost:17080', ...headers }, input });
  assert.equal((await post({ Origin: 'https://unrelated.example' })).status, 403);
  assert.equal((await post({ Origin: 'https://unrelated.example', Cookie: cookie })).status, 403);
  assert.deepEqual(requests, []);
  assert.equal((await post({ Origin: origin })).status, 201);
  assert.deepEqual(requests, [{ method: 'add-subdirection', args: input }]);
});

test('an HTTP upstream cannot get direct loopback access for a configured HTTPS origin', async (t) => {
  const origin = 'https://localhost:17080';
  const { port } = await fixture(t, origin);
  const headers = { Host: 'localhost:17080', Origin: origin };
  assert.deepEqual((await http(port, '/api/session', { headers })).data, { authenticated: false });
  assert.equal((await http(port, '/api/workspace', { headers })).status, 401);
  assert.equal(await upgrade(port, terminalPath, { headers }), 403);
});

test('a byte-for-byte local TCP forward works with an IPv4 browser origin', async (t) => {
  let backendPort;
  const forward = createServer((client) => {
    const gateway = createConnection(backendPort, '127.0.0.1');
    client.on('error', () => gateway.destroy());
    gateway.on('error', () => client.destroy());
    client.pipe(gateway).pipe(client);
  });
  forward.listen(0, '127.0.0.1');
  await once(forward, 'listening');
  t.after(() => new Promise((resolve) => forward.close(resolve)));
  const { port } = forward.address();
  const origin = 'http://127.0.0.1:' + port;
  ({ port: backendPort } = await fixture(t, origin));
  assert.notEqual(port, backendPort);
  assert.deepEqual((await http(port, '/api/session')).data, { authenticated: true, loopback: true });
  assert.equal((await http(port, '/api/workspace')).status, 200);
  assert.equal((await http(backendPort, '/api/workspace')).status, 401);
  const terminal = await upgrade(port, terminalPath, { origin });
  const socket = terminal.ws;
  t.after(() => socket?.terminate());
  await useTerminal(terminal);
  const closed = once(socket, 'close');
  socket.close();
  await closed;
});

test('an external browser origin on a loopback backend keeps Passkey and node authentication', async (t) => {
  const origin = 'https://workbench.example.net';
  const { port, store, cookie } = await fixture(t, origin);
  const forwarded = { Host: 'workbench.example.net', Origin: origin, 'X-Forwarded-Proto': 'https' };
  const other = { Host: 'localhost:17080', Origin: 'http://localhost:17080' };
  for (const headers of [forwarded, other]) {
    assert.deepEqual((await http(port, '/api/session', { headers })).data, { authenticated: false });
    assert.equal((await http(port, '/api/workspace', { headers })).status, 401);
  }
  assert.equal((await http(port, '/api/usage', { method: 'POST', headers: forwarded })).status, 401);
  const signed = { ...forwarded, Cookie: cookie };
  assert.equal((await http(port, '/api/session', { headers: signed })).data.authenticated, true);
  assert.equal((await http(port, '/api/workspace', { headers: signed })).status, 200);
  assert.equal((await http(port, '/api/usage', { method: 'POST', headers: signed })).status, 200);
  assert.equal((await http(port, '/api/passkeys', { headers: signed })).status, 200);
  const crossOrigin = { ...signed, Origin: other.Origin };
  assert.equal((await http(port, '/api/usage', { method: 'POST', headers: crossOrigin })).status, 403);
  assert.equal(await upgrade(port, terminalPath, { headers: crossOrigin }), 403);
  assert.equal(await upgrade(port, terminalPath, { headers: forwarded }), 403);
  const terminal = await upgrade(port, terminalPath, { headers: signed });
  const socket = terminal.ws;
  t.after(() => socket?.terminate());
  await useTerminal(terminal);
  const closed = once(socket, 'close');
  assert.equal((await http(port, '/api/logout', { method: 'POST', headers: signed })).status, 200);
  assert.equal((await closed)[0], 4001);

  const local = { Host: 'localhost:17080' };
  const node = { ...local, 'x-workbench-node': 'fixture-node', 'x-workbench-protocol': nodeProtocol };
  const invite = store.issue('node', 'fixture-node');
  const enrollment = { method: 'POST', headers: { ...local, ...json }, input: { invite } };
  assert.equal((await http(port, '/node/enroll', {
    ...enrollment, headers: { ...enrollment.headers, Origin: other.Origin },
  })).status, 403);
  const receipt = await http(port, '/node/enroll', enrollment);
  assert.equal(receipt.status, 201);
  assert.equal(await upgrade(port, '/node/control', { headers: node }), 403);
  assert.equal(await upgrade(port, '/node/control', { headers: {
    ...node, Authorization: 'Bearer ' + 'a'.repeat(43),
  } }), 403);
  const credentials = { ...node, Authorization: 'Bearer ' + receipt.data.credential };
  assert.equal(await upgrade(port, '/node/control', { headers: credentials, origin: other.Origin }), 403);
  const { ws: peer } = await upgrade(port, '/node/control', { headers: credentials });
  assert.ok(peer instanceof WebSocket);
  const disconnected = once(peer, 'close');
  peer.close();
  await disconnected;
});

test('the local bypass can be turned off and trusted proxy clients have independent login budgets', async (t) => {
  const loopbackOrigin = 'http://localhost:17095';
  const { port: localPort } = await fixture(t, loopbackOrigin, '127.0.0.1:0', { loopbackAuth: false });
  const response = await http(localPort, '/api/session', { headers: { Host: 'localhost:17095' } });
  assert.deepEqual(response.data, { authenticated: false });
  assert.equal(await upgrade(localPort, terminalPath, { origin: loopbackOrigin, headers: { Host: 'localhost:17095' } }), 403);

  const origin = 'https://workbench.example';
  const { port } = await fixture(t, origin, '127.0.0.1:0', { trustedProxy: true });
  const headers = { Host: 'workbench.example', 'X-Forwarded-Proto': 'https', 'X-Real-IP': '192.0.2.1', Origin: origin };
  assert.equal((await http(port, '/api/session')).status, 403);
  assert.equal((await http(port, '/api/session', { headers: { ...headers, Host: 'other.example' } })).status, 403);
  assert.equal((await http(port, '/api/session', { headers: { ...headers, 'X-Real-IP': '192.0.2.1, 192.0.2.2' } })).status, 403);
  const attempt = (values) => http(port, '/api/auth/browser/start', { headers: values, method: 'POST' });
  for (let count = 0; count < 35; count++) assert.equal((await attempt(headers)).status, 200);
  const limited = await attempt(headers);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers['retry-after']) > 0);
  assert.equal((await attempt({ ...headers, 'X-Real-IP': '192.0.2.2' })).status, 200);
  assert.equal((await http(port, '/api/workspace', { headers })).status, 401);
});

test('cold assets and background reads do not exhaust the close action budget', async (t) => {
  const { port, requests } = await fixture(t, 'http://localhost:17097');
  const headers = { Host: 'localhost:17097' };
  // On the old shared client limit, 600 shell requests also blocked the next action.
  for (let count = 0; count < 620; count += 20) {
    const replies = await Promise.all(Array.from({ length: 20 }, () => http(port, '/manifest.webmanifest', { headers })));
    assert.ok(replies.every((response) => response.status === 200));
  }
  for (let count = 0; count < 240; count += 20) {
    const replies = await Promise.all(Array.from({ length: 20 }, () => http(port, '/api/session', { headers })));
    assert.ok(replies.every((response) => response.status === 200));
  }
  const close = await http(port, '/api/close', {
    method: 'POST', headers: { ...headers, Origin: 'http://localhost:17097', 'Content-Type': 'application/json' },
    input: { node: 'local', scope: 'agent', agent: 'agent-123456789012345678901234', pane: '1.2.3.4' },
  });
  assert.equal(close.status, 200);
  assert.equal(requests.at(-1).method, 'close-target');
});

test('scoped passkeys limit HTTP and terminal access, and changing a grant ends the session', async (t) => {
  const origin = 'https://workbench.example';
  const keys = [
    { id: 'viewer-key', grant: { role: 'viewer', nodes: ['local'] } },
    { id: 'operator-key', grant: { role: 'operator', nodes: ['paired-1'] } },
    { id: 'local-operator-key', grant: { role: 'operator', nodes: ['local'] } },
  ];
  const { port, store, cookie, cookies, requests } = await fixture(t, origin, '127.0.0.1:0',
    { keys, nodes: ['paired-1'], onAnswer: () => ({ question: null }) });
  const view = { Cookie: cookies['viewer-key'], Origin: origin };
  const operate = { Cookie: cookies['operator-key'], Origin: origin };
  const { viewId, ...session } = (await http(port, '/api/session', { headers: view })).data;
  assert.match(viewId, /^[a-f0-9]{24}$/);
  assert.equal((await http(port, '/api/session', { headers: view })).data.viewId, viewId);
  assert.notEqual((await http(port, '/api/session', { headers: operate })).data.viewId, viewId);
  assert.deepEqual(session, { authenticated: true, role: 'viewer', nodes: ['local'] });
  const catalog = await http(port, '/api/workspace', { headers: view });
  assert.deepEqual(catalog.data.nodes.map(({ id }) => id), ['local']);
  assert.deepEqual((await http(port, '/api/workspace', { headers: operate })).data.nodes.map(({ id }) => id), ['paired-1']);
  assert.equal((await http(port, '/api/history?node=paired-1', { headers: view })).status, 403);
  assert.equal((await http(port, '/api/kanban', { headers: operate })).status, 403);
  assert.equal((await http(port, '/api/kanban/index', { headers: operate })).status, 403);
  assert.equal((await http(port, '/api/passkeys', { headers: operate })).status, 403);
  const post = (path, headers, input) => http(port, path, { method: 'POST', headers: { ...headers, ...json }, input });
  for (const [node, headers] of [['local', view], ['paired-1', operate]]) {
    assert.equal((await http(port, '/api/dispatch-models?node=' + node, { headers })).status, 403);
    assert.equal((await post('/api/dispatch-models', headers, { node, revision: 0, cli: 'codex', tier: 'terra', profile: null })).status, 403);
    assert.equal((await http(port, '/api/direction-cli-defaults?node=' + node, { headers })).status, 403);
    assert.equal((await post('/api/direction-cli-defaults', headers, { node, role: 'owner', revision: 0, cli: 'codex' })).status, 403);
  }
  const answer = { node: 'local', agent: 'agy', pane: '1.2.3.4', thread: 'c5a27de3-936f-446e-9de1-797eaa1cfc00',
    question: 'a'.repeat(64), revision: 'b'.repeat(64), action: { kind: 'review', answer: { kind: 'skip' } } };
  assert.equal((await post('/api/chat-question', view, answer)).status, 403);
  assert.equal((await post('/api/chat-question', operate, answer)).status, 403);
  const localOperator = { Cookie: cookies['local-operator-key'], Origin: origin };
  assert.equal((await post('/api/chat-question', localOperator, answer)).status, 200);
  assert.deepEqual(requests.filter(({ method }) => method === 'answer-chat-question'),
    [{ method: 'answer-chat-question', args: answer }]);
  assert.equal((await http(port, '/api/usage', { headers: view })).status, 200);
  assert.equal((await post('/api/usage', view, {})).status, 403);
  assert.equal((await post('/api/usage?automatic=1', view, {})).status, 403);
  assert.equal((await http(port, '/api/usage', { headers: operate })).status, 403);
  assert.equal((await post('/api/usage?automatic=1', { Cookie: cookies['local-operator-key'], Origin: origin }, {})).status, 200);
  assert.equal((await post('/api/usage?provider=agy', view, {})).status, 403);
  assert.equal((await post('/api/usage?provider=traex', operate, {})).status, 403);
  assert.equal((await post('/api/usage?provider=unknown', { Cookie: cookies['local-operator-key'], Origin: origin }, {})).status, 400);
  assert.equal((await post('/api/usage?provider=agy&node=paired-1&automatic=1', { Cookie: cookies['local-operator-key'], Origin: origin }, {})).status, 200);
  assert.deepEqual(requests.filter(({ method }) => method === 'usage'), [
    { method: 'usage', args: { refresh: false } },
    { method: 'usage', args: { refresh: true, automatic: true } },
    { method: 'usage', args: { refresh: true, automatic: true, provider: 'agy' } },
  ]);
  const sensitive = 'private test data';
  const correction = { revision: 3, state: 'done', note: 'Verified the result' };
  const statusRoute = '/api/kanban/17/status';
  for (const headers of [view, operate, { Cookie: cookies['local-operator-key'], Origin: origin }]) {
    assert.equal((await post(statusRoute, headers, correction)).status, 403);
  }
  assert.equal(requests.some(({ method }) => method === 'kanban-call'), false);
  const administrator = { Cookie: cookie, Origin: origin };
  assert.equal((await post(statusRoute, administrator, { ...correction, note: '' })).status, 400);
  assert.equal((await post(statusRoute, administrator, { ...correction, actor: 'impersonated' })).status, 400);
  assert.deepEqual((await post(statusRoute, administrator, correction)).data, { revision: 4, state: 'done' });
  assert.deepEqual(requests.at(-1), { method: 'kanban-call', args: {
    ...correction, mode: 'set-status', task: 17, actor: requests.at(-1).args.actor,
  } });
  assert.match(requests.at(-1).args.actor, /^Workbench administrator \(passkey:[a-f0-9]+\)$/);
  const preview = { node: 'local', path: sensitive, allowOutsideWorkspace: true };
  for (const headers of [view, { Cookie: cookies['local-operator-key'], Origin: origin }]) {
    assert.equal((await post('/api/file-preview', headers, preview)).status, 200);
    assert.equal(requests.at(-1).args.allowOutsideWorkspace, undefined);
    assert.equal((await post('/api/file-download', headers, { ...preview, offset: 0 })).status, 200);
    assert.equal(requests.at(-1).method, 'file-download');
    assert.equal(requests.at(-1).args.allowOutsideWorkspace, undefined);
  }
  assert.equal((await post('/api/file-preview', operate, preview)).status, 403);
  assert.equal((await post('/api/file-download', operate, preview)).status, 403);
  assert.equal((await post('/api/panes', view, { node: 'local' })).status, 403);
  assert.equal((await post('/api/prompt', view, { node: 'local', pane: '1.2.3.4', text: sensitive })).status, 403);
  assert.equal((await post('/api/passkeys/invitations', view, {})).status, 403);
  assert.equal((await post('/api/auth/register/options', view, {})).status, 403);

  const denied = await upgrade(port, terminalPath + '&node=paired-1', { origin, headers: view });
  assert.equal(denied, 403);
  const controller = await upgrade(port, terminalPath, { origin, headers: administrator });
  const terminal = await upgrade(port, terminalPath + '&control=1', { origin, headers: view });
  t.after(() => { controller.ws.terminate(); terminal.ws.terminate(); });
  assert.ok(terminal.ws instanceof WebSocket);
  const initial = JSON.parse(await terminal.initial);
  assert.equal(initial.canControl, false);
  assert.equal(initial.control, null);
  const occupied = once(terminal.ws, 'message', { signal: AbortSignal.timeout(2000) });
  await useTerminal(controller);
  const { control } = JSON.parse((await occupied)[0]);
  assert.match(control, /^[0-9a-f-]{36}$/);
  const receipt = once(terminal.ws, 'message', { signal: AbortSignal.timeout(2000) });
  terminal.ws.send(JSON.stringify({ type: 'take', takeover: control }));
  assert.match(JSON.parse((await receipt)[0]).error, /passkey/);

  const operator = await upgrade(port, terminalPath + '&control=1', {
    origin, headers: { Cookie: cookies['local-operator-key'], Origin: origin },
  });
  t.after(() => operator.ws.terminate());
  assert.equal(JSON.parse(await operator.initial).control, control);
  async function take(fields) {
    const response = once(operator.ws, 'message', { signal: AbortSignal.timeout(2000) });
    operator.ws.send(JSON.stringify({ type: 'take', ...fields }));
    return JSON.parse((await response)[0]);
  }
  assert.equal((await take({})).code, 'terminal_input_busy');
  assert.equal((await take({ takeover: 'stale control' })).code, 'terminal_control_changed');
  const revoked = once(controller.ws, 'message', { signal: AbortSignal.timeout(2000) });
  const next = await take({ takeover: control });
  assert.equal(next.writable, true);
  assert.notEqual(next.control, control);
  assert.deepEqual(JSON.parse((await revoked)[0]), { writable: false });

  const closed = once(terminal.ws, 'close', { signal: AbortSignal.timeout(2000) });
  const result = await post('/api/passkeys/access', { Cookie: cookie, Origin: origin }, {
    id: 'viewer-key', grant: { role: 'operator', nodes: ['local'] },
  });
  assert.equal(result.status, 200);
  assert.equal((await closed)[0], 4001);
  assert.equal((await http(port, '/api/workspace', { headers: view })).status, 401);
  assert.ok(!requests.some(({ method }) => ['input', 'prompt', 'create'].includes(method)));

  const auditPath = join(store.directory, 'access-audit.jsonl');
  const raw = await readFile(auditPath, 'utf8');
  assert.ok(!raw.includes(sensitive));
  assert.ok(!raw.includes('viewer-key'));
  assert.ok(!raw.includes(cookies['viewer-key']));
  assert.equal((await stat(auditPath)).mode & 0o777, 0o600);
  const events = raw.trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(events.some(({ event, status, actor }) => event === 'http.file-preview' && status === 200 && /^passkey:[a-f0-9]+$/.test(actor)));
  assert.ok(events.some(({ event, status }) => event === 'terminal.input-denied' && status === 403));
});

test('connector connection metadata is separate from credential generations', async (t) => {
  const { store } = await fixture(t, 'https://workbench.example');
  const id = 'renewal-test';
  store.enroll(store.issue('node', id));
  const prior = store.enrolled(id);
  store.markConnected(prior);
  assert.ok(store.listNodes().find((node) => node.id === id).connected);
  assert.ok(store.revokeNode(id));
  store.markConnected(prior);
  assert.equal(store.enrolled(id), null);
  store.enroll(store.issue('node', id));
  const next = store.enrolled(id);
  assert.notEqual(next.digest, prior.digest);
  store.markConnected(prior);
  assert.equal(store.listNodes().find((node) => node.id === id).connected, undefined);
  store.markConnected(next);
  assert.ok(store.listNodes().find((node) => node.id === id).connected);
});
