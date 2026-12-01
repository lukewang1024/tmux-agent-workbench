import assert from 'node:assert/strict';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import ece from 'http_ece';
import { Auth } from '../auth.mjs';
import { loadLocale } from '../i18n.mjs';
import { completionFromHash, completionHref, findCompletionAgent } from '../public/push-route.js';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';
import { LocalNode } from '../tmux.mjs';

function browser(endpoint) {
  const privateKey = createECDH('prime256v1');
  const keys = { p256dh: privateKey.generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') };
  return { device: randomUUID(), subscription: { endpoint, keys },
    decode(body) { return JSON.parse(ece.decrypt(body, { privateKey, authSecret: keys.auth, version: 'aes128gcm' })); } };
}

const finished = {
  id: 'agent-' + 'a'.repeat(24), state: 'done', title: 'Review a task',
  pane: { key: '1.2.3.4' }, thread: '12345678-7890-4321-8123-123456789abc',
};

test('notification routing keeps the original conversation even when it resumes', () => {
  const href = completionHref('node-a', finished);
  const target = completionFromHash(href.slice(1));
  assert.deepEqual(target, { node: 'node-a', id: finished.id, pane: finished.pane.key, thread: finished.thread });
  const machine = { id: 'node-a', state: 'online', snapshotAvailable: true,
    agents: [{ ...finished, thread: randomUUID() }, { ...finished, pane: { key: '1.2.3.5' } }, finished] };
  assert.equal(findCompletionAgent(machine, target), finished);
  assert.equal(findCompletionAgent({ ...machine, agents: machine.agents.slice(0, 1) }, target), undefined);
  assert.equal(findCompletionAgent({ ...machine, agents: machine.agents.slice(0, 2) }, target), machine.agents[1]);
  const resumed = { ...finished, id: 'agent-' + 'b'.repeat(24), pane: { key: '2.3.4.5' } };
  assert.equal(findCompletionAgent({ ...machine, agents: [resumed] }, target), resumed);
  assert.equal(findCompletionAgent({ ...machine, agents: [resumed, machine.agents[1]] }, target), undefined);
  assert.equal(findCompletionAgent(machine, { ...target, thread: null }), machine.agents[0]);
  assert.equal(findCompletionAgent({ ...machine, id: 'other-node' }, target), undefined);
  assert.equal(findCompletionAgent({ ...machine, state: 'offline' }, target), undefined);
  assert.equal(completionFromHash('#completion=%'), undefined);
  assert.equal(completionHref('//untrusted.example', finished), undefined);
});

test('gateway sends encrypted Done push independently of browser requests and keeps subscriptions private', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-push-'));
  const store = new Store(directory);
  const origin = 'https://workbench.example';
  store.enroll(store.issue('node', 'other-machine'));
  store.writeKeys([{ id: 'first-key' }, { id: 'second-key' },
    { id: 'scoped-key', grant: { role: 'viewer', nodes: ['other-machine'] } }]);
  const auth = new Auth(store, new URL(origin));
  const firstCookie = auth.issueSession('first-key').split(';')[0];
  const secondCookie = auth.issueSession('second-key').split(';')[0];
  const scopedCookie = auth.issueSession('scoped-key').split(';')[0];
  const anotherFirstCookie = auth.issueSession('first-key').split(';')[0];
  const first = browser('https://fcm.googleapis.com/wp/first');
  const second = browser('https://wns2-test.notify.windows.com/w/?token=test-second');
  const scoped = browser('https://fcm.googleapis.com/wp/scoped');
  const completion = randomUUID();
  const done = (sequence, completionAt = Date.now()) => ({
    ...finished, completion: completion + '.' + sequence, completionAt, transcript: 'Never include this.',
  });
  let agents = [done(1, Date.now() - 1000)];
  let expectedCompletion = () => {};
  let scopedNotices = 0;
  const notices = [];
  const requests = [];
  const tmux = new LocalNode({});
  tmux.coreCommand = async (args) => {
    assert.deepEqual(args, ['snapshot', '--json']);
    return JSON.stringify({ schema_version: 1, agents: agents.map(({ state, stale, exited, completion, completionAt }) => ({
      display_state: state, stale, exited, attention: { id: completion, kind: 'done', since_unix_ms: completionAt },
    })) });
  };
  const local = { cleanup() {}, close() {}, request(operation, { after }) {
    requests.push(operation);
    if (operation === 'completion-candidates') {
      return tmux.completionCandidates({ after });
    }
    assert.equal(operation, 'catalog');
    return { snapshotAvailable: true, agents };
  } };
  const options = { local, localName: 'Fixture', store, origin, listen: '127.0.0.1:0',
    pushRequest: async (endpoint, request) => {
      if (endpoint === scoped.subscription.endpoint) {
        scopedNotices++;
        return new Response(null, { status: 201 });
      }
      const receiver = endpoint === first.subscription.endpoint ? first : second;
      notices.push({ endpoint, headers: request.headers, method: request.method, redirect: request.redirect,
        payload: receiver.decode(request.body) });
      if (endpoint === first.subscription.endpoint) expectedCompletion();
      return new Response(null, { status: endpoint === second.subscription.endpoint ? 410 : 201 });
    } };
  let gateway;
  t.after(async () => {
    await gateway?.close();
    await rm(directory, { recursive: true, force: true });
  });
  gateway = await startServer(options);
  const api = (method, input, { cookie = firstCookie, site = origin, query = '' } = {}) =>
    fetch('http://127.0.0.1:' + gateway.address.port + '/api/push' + query, {
      method, headers: { cookie, origin: site, 'content-type': 'application/json' }, body: JSON.stringify(input),
    });
  const status = async ({ device }, cookie = firstCookie) => {
    const response = await api('GET', undefined, { cookie, query: '?device=' + device });
    assert.equal(response.status, 200);
    return response.json();
  };
  const subscribe = ({ device, subscription }) => api('POST', { device, subscription });

  assert.equal((await api('GET', undefined, { cookie: '' })).status, 401);
  assert.equal((await api('POST', first, { site: 'https://other.example' })).status, 403);
  for (const endpoint of [
    'http://fcm.googleapis.com/wp/first', 'https://127.0.0.1/wp/first', 'https://[::1]/wp/first',
    'https://fcm.googleapis.com.attacker.example/wp/first', 'https://fcm.googleapis.com@attacker.example/wp/first',
    'https://example@fcm.googleapis.com/wp/first', 'https://fcm.googleapis.com:8443/wp/first',
    'https://fcm.googleapis.com/unknown/first', 'https://fcm.googleapis.com/wp/first#fragment',
  ]) {
    assert.equal((await subscribe({ ...first, subscription: { ...first.subscription, endpoint } })).status, 400, endpoint);
  }
  assert.equal((await subscribe({ ...first, subscription: { ...first.subscription,
    keys: { ...first.subscription.keys, p256dh: Buffer.alloc(65, 4).toString('base64url') } } })).status, 400);
  assert.equal((await subscribe({ ...first, subscription: { ...first.subscription, expirationTime: Date.now() - 1 } })).status, 400);
  const initial = await status(first);
  assert.deepEqual(Object.keys(initial).sort(), ['enabled', 'publicKey']);
  assert.equal(initial.enabled, false);
  assert.equal((await subscribe(first)).status, 200);
  assert.equal((await subscribe(first)).status, 200);
  assert.equal((await subscribe(second)).status, 200);
  assert.equal((await api('POST', scoped, { cookie: scopedCookie })).status, 200);
  assert.equal((await api('POST', first, { cookie: secondCookie })).status, 409);
  assert.equal((await status(first, secondCookie)).enabled, false);
  assert.equal((await api('DELETE', { device: first.device }, { cookie: secondCookie })).status, 200);
  assert.equal((await status(first)).enabled, true);

  await delay(3100);
  assert.deepEqual(notices, []);
  const pushed = new Promise((resolve) => { expectedCompletion = resolve; });
  agents = [done(1, Date.now() - 600_000), done(2), { ...done(3), state: 'blocked' },
    { ...done(4), completionAt: undefined }, { ...done(5), stale: true }, { ...done(6), exited: true }];
  await Promise.race([pushed, delay(4500, undefined, { ref: false }).then(() => assert.fail('no background push'))]);
  assert.equal(notices.length, 2);
  const { payload, headers, method, redirect } = notices[0];
  assert.equal(method, 'POST');
  assert.equal(redirect, 'error');
  assert.equal(headers['Content-Encoding'], 'aes128gcm');
  assert.match(headers.Authorization, new RegExp('^vapid t=.+, k=' + initial.publicKey + '$'));
  const { messages } = await loadLocale();
  assert.deepEqual(payload, { title: messages.agentFinished.replace('{agent}', finished.title),
    url: completionHref('local', finished) });
  assert.equal(notices[1].headers['X-WNS-Type'], 'wns/raw');

  await delay(3100);
  assert.equal(notices.length, 2);
  assert.equal((await status(second)).enabled, false);
  const privateFile = (await readdir(directory)).find((name) => name.startsWith('web-push-'));
  assert.equal((await stat(join(directory, privateFile))).mode & 0o777, 0o600);

  await gateway.close();
  gateway = await startServer(options);
  assert.equal((await status(first)).enabled, true);
  assert.equal((await status(first)).publicKey, initial.publicKey);
  const reads = requests.length;
  await delay(3100);
  assert.equal(notices.length, 2);
  assert.ok(requests.length > reads);
  assert.ok(requests.slice(reads).every((operation) => operation === 'completion-candidates'));
  await gateway.close();
  agents = [done(6)];
  gateway = await startServer(options);
  for (let tries = 0; tries < 40 && notices.length === 2; tries++) await delay(100);
  assert.equal(notices.length, 3, 'a completion observed after a gateway restart is still new to the device');
  assert.equal((await api('DELETE', { device: first.device })).status, 200);
  agents = [done(7)];
  await delay(3100);
  assert.equal(notices.length, 3);
  assert.equal((await status(first)).enabled, false);
  assert.equal((await subscribe(first)).status, 200);
  assert.equal((await fetch('http://127.0.0.1:' + gateway.address.port + '/api/logout', {
    method: 'POST', headers: { cookie: firstCookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ pushDevice: first.device }),
  })).status, 200);
  assert.equal((await status(first, anotherFirstCookie)).enabled, false);
  assert.equal(scopedNotices, 0, 'a different machine must not receive the title');
});
