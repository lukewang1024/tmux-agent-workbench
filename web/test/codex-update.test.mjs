import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { readPicker } from '../cli-actions.mjs';
import { Auth } from '../auth.mjs';
import { codexInputBlock, codexUpdatePrompt } from '../codex.mjs';
import { CodexUpdates } from '../codex-update.mjs';
import { runConnector } from '../connector.mjs';
import { unsupportedNodeOperation } from '../node-compat.mjs';
import { startServer } from '../server.mjs';
import { Failure, secret, Store } from '../state.mjs';

const require = createRequire(import.meta.url);
let playwright;
if (process.platform !== 'android') try { playwright = require('playwright'); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

const text = [
  '  Update available · 0.178.0 → 0.179.0',
  '  Release notes: https://github.com/openai/codex/releases/latest',
  '',
  '› 1. Update now (runs `sh -c \'s=$(curl -fsSL',
  '     https://chatgpt.com/codex/install.sh) && CODEX_NON_INTERACTIVE=1 eval "$s"\'`)',
  '  2. Skip',
  '  3. Skip until next version',
  '  enter continue · esc skip',
].join('\n');
const screen = { text, cursorVisible: false };

test('Codex startup update requires the complete active picker with bounded versions', async () => {
  assert.deepEqual(codexUpdatePrompt(screen), { current: '0.178.0', target: '0.179.0', standalone: true });
  assert.equal(codexInputBlock(screen), 'codex_update');
  const picker = readPicker('codex', screen);
  assert.equal(picker.kind, 'update');
  assert.deepEqual(picker.options.slice(1), ['Skip', 'Skip until next version']);
  assert.equal(codexUpdatePrompt({ ...screen, cursorVisible: true }), null);
  assert.equal(codexUpdatePrompt({ ...screen, text: 'Earlier assistant reply\n' + text }), null);
  assert.equal(codexUpdatePrompt({ ...screen, text: text.replace('0.179.0', '0.177.0') }), null);
  assert.equal(codexUpdatePrompt({ ...screen, text: 'Sign in with ChatGPT\n  enter continue · esc skip' }), null);
  assert.equal(codexUpdatePrompt({ ...screen, text: 'Trust this folder\n  enter continue · esc skip' }), null);
  assert.equal(codexUpdatePrompt({ ...screen, text: text.replace('CODEX_NON_INTERACTIVE=1', 'ALTERED=1') })?.standalone, false);

  const updates = new CodexUpdates();
  assert.equal(await updates.observe('different CLI', { entry: { kind: 'claude' }, screen }), null);
  assert.equal(await updates.observe('existing conversation', { entry: { kind: 'codex', thread: 'live' }, screen }), null);
  assert.deepEqual(await updates.observe('unknown install', { entry: { kind: 'codex' }, screen }),
    { current: '0.178.0', target: '0.179.0', phase: 'manual' });
  await assert.rejects(updates.change('unknown install', secret(), 'start', () => assert.fail('no action')),
    { status: 409, code: 'codex_update_changed' });
});

test('only the Owner can act on a Codex update and the paired node receives only the verified target', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-update-gateway-'));
  const store = new Store(directory);
  const webOrigin = 'http://localhost:7080';
  const pane = '12.345.6.789';
  const ticket = secret();
  const supported = store.enroll(store.issue('node', 'supported'));
  const legacy = store.enroll(store.issue('node', 'older'));
  store.writeKeys([{ id: 'owner' }, { id: 'viewer', grant: { role: 'viewer', nodes: [supported.id] } }]);
  const auth = new Auth(store, new URL(webOrigin));
  const cookie = (id) => auth.issueSession(id).split(';')[0];
  const owner = cookie('owner');
  const viewer = cookie('viewer');
  const received = [];
  const local = { cleanup() {}, close() {}, request(method) {
    if (method === 'codex-update') throw new Failure(409, 'Unknown local update', 'codex_update_changed');
    return { snapshotAvailable: true, agents: [] };
  } };
  const gateway = await startServer({ local, localName: 'Local', store, origin: webOrigin, listen: '127.0.0.1:0' });
  const origin = 'http://127.0.0.1:' + gateway.address.port;
  const controller = new AbortController();
  function peer(modern) {
    return { close() {}, request(method, args) {
      if (method === 'catalog') return { snapshotAvailable: true, agents: [] };
      if (method === 'chat-settings') return modern ? { codexUpdate: { ticket, phase: 'available' } } : { inputReady: false };
      if (!modern || method !== 'codex-update') throw unsupportedNodeOperation();
      received.push(args);
      if (args.ticket !== ticket || args.pane !== pane) throw new Failure(409, 'Update target changed', 'codex_update_changed');
      return { phase: 'checking', ticket };
    } };
  }
  const connectors = [runConnector({ ...supported, gateway: origin }, peer(true), controller.signal),
    runConnector({ ...legacy, gateway: origin }, peer(false), controller.signal)];
  const input = { node: supported.id, agent: 'agent', pane, ticket, action: 'start' };
  const post = (body, session = owner) => fetch(origin + '/api/codex-update', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: webOrigin, cookie: session },
    body: JSON.stringify(body),
  });
  try {
    let online;
    for (let retry = 0; retry < 50; retry++) {
      const workspace = await (await fetch(origin + '/api/workspace', { headers: { cookie: owner } })).json();
      online = workspace.nodes?.filter(({ state }) => state === 'online').length;
      if (online === 3) break;
      await delay(80);
    }
    assert.equal(online, 3);
    assert.equal((await post(input, viewer)).status, 403);
    const denied = await fetch(origin + '/api/choose-picker', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: webOrigin, cookie: viewer },
      body: JSON.stringify({ ...input, action: 'confirm' }),
    });
    assert.equal(denied.status, 403);
    assert.equal((await post({ ...input, node: 'local' })).status, 409);
    const old = await post({ ...input, node: legacy.id });
    assert.equal((await old.json()).code, 'codex_update_unsupported');
    assert.equal((await post({ ...input, action: 'other' })).status, 400);
    assert.deepEqual(received, []);
    const reply = await post({ ...input, command: 'ignored', thread: 'ignored' });
    assert.deepEqual(await reply.json(), { phase: 'checking', ticket });
    assert.deepEqual(received, [{ agent: 'agent', pane, ticket, action: 'start', thread: null }]);
    const settings = new URL('/api/chat-settings?agent=agent&pane=' + pane + '&node=' + legacy.id, origin);
    assert.deepEqual(await (await fetch(settings, { headers: { cookie: owner } })).json(), { inputReady: false });
  } finally {
    controller.abort();
    await Promise.all(connectors);
    await gateway.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the startup card can cancel a check and recovers a lost receipt without retrying the install', {
  skip: !playwright, timeout: 25_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-update-browser-'));
  const listener = createServer();
  const port = await new Promise((resolve, reject) => {
    listener.on('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const { port } = listener.address();
      listener.close((error) => error ? reject(error) : resolve(port));
    });
  });
  const origin = 'http://localhost:' + port;
  const pane = { key: '1.2.3.4', pane: '%3', window: '@2', session: '$1', cols: 80, rows: 24 };
  const agent = { id: 'startup-agent', title: 'Startup Agent', kind: 'codex', state: 'idle', chat: true, pane };
  const current = '0.178.0';
  const target = '0.179.0';
  let ticket = secret();
  let phase = 'available';
  const actions = [];
  const local = { cleanup() {}, close() {}, request(method, args) {
    if (method === 'catalog') return { agents: [agent], snapshotAvailable: true, chatInputReadiness: true };
    if (method === 'chat-settings') return { inputBlock: 'codex_update', codexUpdate: { current, target, phase, ticket }, inputReady: false };
    if (method === 'codex-update') {
      assert.equal(args.ticket, ticket);
      actions.push(args.action);
      if (args.action === 'cancel') { phase = 'cancelled'; ticket = secret(); }
      else phase = phase === 'available' ? 'checking' : 'unconfirmed';
      return { current, target, phase, ticket };
    }
    assert.notEqual(method, 'prompt');
    return {};
  } };
  let gateway;
  let browser;
  try {
    gateway = await startServer({ local, localName: 'Fixture machine', store: new Store(directory), origin, listen: '127.0.0.1:' + port });
    browser = await playwright.chromium.launch({
      ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
    });
    const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
    await page.route('**/api/codex-update', async (route) => {
      await route.fetch();
      await route.abort();
    }, { times: 1 });
    await page.goto(origin + '/agents');
    await page.locator('#groups .record-open').first().click();
    const card = page.locator('#codex-update');
    await card.getByRole('button', { name: 'Install latest' }).click();
    await card.getByRole('button', { name: 'Cancel check' }).click();
    await card.getByText('Update cancelled before installation started.').waitFor();
    assert.deepEqual(actions, ['start', 'cancel']);
    await card.getByRole('button', { name: 'Install latest' }).click();
    await card.getByText(/installed version could not be confirmed/).waitFor();
    assert.equal(await card.locator('#codex-update-start').isHidden(), true);
    assert.deepEqual(actions, ['start', 'cancel', 'start']);
    await page.close();
  } finally {
    await browser?.close();
    await gateway?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
