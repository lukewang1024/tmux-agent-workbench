import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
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

async function fixture(t, origin, listen = '127.0.0.1:0') {
  const directory = await mkdtemp(join(tmpdir(), 'wb-loopback-'));
  const store = new Store(directory);
  store.writeKeys([{ id: 'browser-key' }, { id: 'backup-key' }]);
  const cookie = new Auth(store, new URL(origin)).issueSession('browser-key').split(';')[0];
  const requests = [];
  const local = {
    cleanup() {}, close() {}, request(method, args) {
      requests.push({ method, args });
      if (method === 'open') return { watch: 'fixture', initial: 'QQ==', seq: 0, rows: 24, cols: 80 };
      if (method === 'read') return { seq: args.after };
      return {};
    },
  };
  try {
    const gateway = await startServer({ store, local, localName: 'fixture', origin, listen });
    t.after(async () => { await gateway.close(); await rm(directory, { recursive: true, force: true }); });
    return { port: gateway.address.port, store, cookie, requests };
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
  assert.deepEqual((await http(port, '/api/session', { headers: { ...same, Cookie: cookie } })).data, { authenticated: true });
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
  assert.deepEqual((await http(port, '/api/session', { headers: signed })).data, { authenticated: true });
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
