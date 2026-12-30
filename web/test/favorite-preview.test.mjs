import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer as createHTTPServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import tar from 'tar-stream';
import { WebSocket } from 'ws';
import { Auth } from '../auth.mjs';
import { nodeProtocol, runConnector } from '../connector.mjs';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';
import { LocalNode } from '../tmux.mjs';

const require = createRequire(import.meta.url);
let playwright;
if (process.platform !== 'android') try { playwright = require('playwright'); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

test('favorite files use the source node without a running Agent and retain owner-only access', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-favorite-preview-'));
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  const origin = 'http://localhost:' + port;
  const store = new Store(directory);
  store.writeKeys([{ id: 'owner' },
    { id: 'viewer', grant: { role: 'viewer', nodes: ['local', 'source'] } },
    { id: 'operator', grant: { role: 'operator', nodes: ['source'] } }]);
  const auth = new Auth(store, new URL(origin));
  const cookies = Object.fromEntries(store.keys().map(({ id }) => [id, auth.issueSession(id).split(';')[0]]));
  const nodeRequests = [];
  let sourceAgents = [];
  const node = new LocalNode({ socket: join(directory, 'unused.sock') });
  node.catalog = async () => ({ agents: sourceAgents, sessions: [], snapshotAvailable: true });
  // The source Agent can disappear after its path was resolved.
  node.conversationDirectory = async () => directory;
  const gatewayNode = { cleanup() {}, close() {}, request(method, args) {
    nodeRequests.push(['local', method, args]);
    return method === 'catalog' ? { agents: [], sessions: [], snapshotAvailable: true } : node.request(method, args);
  } };
  const previousLocale = process.env.LOCALE;
  process.env.LOCALE = 'en-US';
  let gateway;
  try {
    gateway = await startServer({ local: gatewayNode, localName: 'Gateway', store, origin,
      listen: '127.0.0.1:' + port, loopbackAuth: false });
  } finally {
    if (previousLocale === undefined) delete process.env.LOCALE;
    else process.env.LOCALE = previousLocale;
  }
  const configuration = { ...store.enroll(store.issue('node', 'source')), gateway: origin };
  const peer = { cleanup() {}, close() {}, request(method, args) {
    nodeRequests.push(['source', method, args]);
    return node.request(method, args);
  } };
  let controller;
  let connection;
  function connect() {
    controller = new AbortController();
    connection = runConnector(configuration, peer, controller.signal);
  }
  async function disconnect() {
    controller?.abort();
    await connection;
  }
  t.after(async () => {
    try { await disconnect(); await gateway.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  connect();
  async function call(endpoint, input, owner = 'owner') {
    const headers = { Origin: origin, ...(owner && { Cookie: cookies[owner] }),
      ...(input && { 'Content-Type': 'application/json' }) };
    const response = await fetch(origin + '/api/' + endpoint, { headers, signal: AbortSignal.timeout(6000),
      ...(input && { method: 'POST', body: JSON.stringify(input) }) });
    return { status: response.status, data: await response.json() };
  }
  async function waitForSource() {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const { data } = await call('workspace');
      if (data.nodes?.some(({ id, state }) => id === 'source' && state === 'online')) return;
      await delay(30);
    }
    assert.fail('Source connector did not come online');
  }
  await waitForSource();
  async function relayStatus(headers) {
    return new Promise((resolve, reject) => {
      const relay = new WebSocket(origin.replace('http:', 'ws:') + '/node/control', { headers, handshakeTimeout: 3000 });
      relay.once('error', reject);
      relay.once('unexpected-response', (_, response) => {
        response.resume();
        resolve(response.statusCode);
      });
      relay.once('open', () => {
        relay.terminate();
        resolve(101);
      });
    });
  }
  const handshake = { 'x-workbench-node': 'source', 'x-workbench-protocol': nodeProtocol };
  for (const role of ['viewer', 'operator']) {
    assert.equal(await relayStatus({ ...handshake, Cookie: cookies[role] }), 403);
    assert.equal(await relayStatus({ ...handshake, Cookie: cookies[role], Origin: origin }), 403);
  }
  assert.equal(await relayStatus({ ...handshake, Origin: origin, Authorization: 'Bearer ' + configuration.credential }), 403);
  const file = join(directory, '中文 report.md');
  await writeFile(file, '# Private source report\n');
  const source = { node: 'source', agent: 'source-agent', thread: '01944000-1111-7777-aaaa-555555555555', pane: '1.2.3.4' };
  sourceAgents = [{ id: source.agent, thread: source.thread, pane: { key: source.pane }, chat: true }];
  const resolve = { ...source, resolveFavorite: true, path: '中文 report.md' };
  assert.deepEqual(await call('file-preview', resolve), { status: 200, data: { path: file } });
  assert.deepEqual((await call('file-preview', { ...resolve, path: 'future.md' })).data, { path: join(directory, 'future.md') });
  assert.equal((await call('file-preview', { ...resolve, pane: '1.2.3.5' })).status, 409);
  sourceAgents = [];
  assert.equal((await call('file-preview', resolve)).status, 409);

  const preview = { favorite: true, node: 'source', path: file };
  assert.equal((await call('file-preview', preview, '')).status, 401);
  const beforeDenied = nodeRequests.filter(([, method]) => method.startsWith('favorite-file-')).length;
  for (const role of ['viewer', 'operator']) {
    assert.equal((await call('file-preview', preview, role)).status, 403);
    assert.equal((await call('file-preview', resolve, role)).status, 403);
    assert.equal((await call('file-download', preview, role)).status, 403);
  }
  assert.equal(nodeRequests.filter(([, method]) => method.startsWith('favorite-file-')).length, beforeDenied);
  assert.equal((await call('file-preview', { ...preview, path: 'report.md' })).status, 400);
  assert.equal((await call('file-preview', { ...preview, node: 'local' })).status, 200);
  const opened = await call('file-preview', preview);
  assert.equal(opened.status, 200);
  assert.equal(Buffer.from(opened.data.content, 'base64').toString(), '# Private source report\n');
  const downloaded = await call('file-download', preview);
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.data.content, opened.data.content);
  assert.deepEqual(nodeRequests.filter(([, method]) => method === 'favorite-file-preview'), [
    ['local', 'favorite-file-preview', { path: file }],
    ['source', 'favorite-file-preview', { path: file }],
  ]);
  if (process.getuid?.() > 0) {
    const unreadable = join(directory, 'unreadable.txt');
    await writeFile(unreadable, 'Fixture content', { mode: 0 });
    const denied = await call('file-preview', { ...preview, path: unreadable });
    assert.equal(denied.status, 403);
    assert.equal(denied.data.code, 'file_preview_access_denied');
  }

  const archivePath = join(directory, 'reports.tar');
  async function writeArchive(name, text) {
    const pack = tar.pack();
    const archiveParts = [];
    pack.on('data', (chunk) => archiveParts.push(chunk));
    pack.entry({ name }, text);
    pack.finalize();
    await once(pack, 'end');
    await writeFile(archivePath, Buffer.concat(archiveParts));
  }
  await writeArchive('notes/summary.md', 'Archive entry');
  const archiveTarget = { ...preview, path: archivePath };
  const { data: { archive } } = await call('file-preview', archiveTarget);
  assert.equal((await call('file-preview', { ...archiveTarget, archiveEntry: 'notes/summary.md', archiveVersion: 'old' })).status, 409);
  const memberTarget = { ...archiveTarget, archiveEntry: 'notes/summary.md', archiveVersion: archive.version };
  const member = await call('file-preview', memberTarget);
  assert.equal(member.data.entry, 'notes/summary.md');
  assert.equal(Buffer.from(member.data.content, 'base64').toString(), 'Archive entry');
  assert.equal((await call('file-preview', { ...memberTarget, archiveEntry: 'missing.md' })).data.code, 'archive_entry_missing');

  await disconnect();
  assert.equal((await call('file-preview', preview)).status, 503);
  if (!playwright) {
    connect();
    await waitForSource();
    assert.equal((await call('file-preview', preview)).data.content, opened.data.content);
    return;
  }
  assert.equal((await call('favorites', { kind: 'file', node: 'source', path: archivePath, name: 'Source archive' })).status, 200);
  const browser = await playwright.chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 820 } });
  const [name, value] = cookies.owner.split('=');
  await context.addCookies([{ name, value, url: origin }]);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(origin + '/favorites');
  const main = page.locator('#favorite-rows');
  const menu = page.locator('#overlay');
  await page.locator('#home-bar').getByRole('button', { name: 'Add link' }).click();
  await menu.getByText('Absolute paths refer to the Workbench gateway (local).', { exact: true }).waitFor();
  const address = 'file://' + file.split('/').map(encodeURIComponent).join('/') + '#L1';
  await menu.getByLabel('Link URL or absolute file path').fill(address);
  await menu.getByLabel('Name (optional)').fill('Gateway report');
  await menu.getByRole('button', { name: 'Save link' }).click();
  await main.getByRole('button', { name: 'Gateway report', exact: true }).click();
  const previewPane = page.locator('#link-panel');
  const report = previewPane.getByRole('tabpanel').getByRole('heading', { name: 'Private source report' });
  await report.waitFor();
  assert.equal(await report.getAttribute('data-file-line'), '1');
  assert.equal(await page.locator('#chat').isVisible(), false);
  await main.getByRole('button', { name: 'Source archive', exact: true }).click();
  await previewPane.getByText('The source machine is offline or did not respond.').waitFor();
  connect();
  await waitForSource();
  await previewPane.getByRole('button', { name: 'Retry', exact: false }).click();
  await previewPane.getByRole('button', { name: 'summary.md', exact: true }).click();
  await previewPane.getByRole('tabpanel').getByText('Archive entry', { exact: true }).waitFor();
  await previewPane.getByRole('tab', { name: 'summary.md', exact: true }).click({ button: 'right' });
  await menu.getByRole('button', { name: 'Add to Favorites', exact: true }).click();
  await previewPane.getByRole('button', { name: 'Close summary.md', exact: true }).click();
  await writeArchive('notes/summary.md', 'Updated archive entry');
  await main.getByRole('button', { name: 'summary.md', exact: true }).click();
  await previewPane.getByRole('tabpanel').getByText('Updated archive entry', { exact: true }).waitFor();
  assert.equal(await previewPane.getByRole('tab').count(), 3);
  assert.equal(await previewPane.getByRole('button', { name: 'Download archive', exact: true }).count(), 0);
  await previewPane.getByRole('tab', { name: 'Gateway report' }).click();
  await report.waitFor();
  assert.equal((await call('file-preview', preview)).data.content, opened.data.content);

  const fixture = createHTTPServer((req, res) => {
    if (req.url === '/denied') res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><title>Fixture</title><h1>Embeddable fixture</h1>');
  }).listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  t.after(() => new Promise((resolve) => fixture.close(resolve)));
  const fixtureOrigin = 'http://127.0.0.1:' + fixture.address().port;
  for (const [path, name] of [['/allowed', 'Allowed fixture'], ['/denied', 'Denied fixture']]) {
    assert.equal((await call('favorites', { url: fixtureOrigin + path, name })).status, 200);
  }
  for (const touch of [false, true]) {
    const view = await browser.newContext({ serviceWorkers: 'block', hasTouch: touch, isMobile: touch,
      viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 820 } });
    await view.addCookies([{ name, value, url: origin }]);
    await view.addInitScript(() => localStorage.setItem('workbench.link-opening', 'iframe'));
    const screen = await view.newPage();
    screen.setDefaultTimeout(5000);
    const consoleErrors = [];
    screen.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    await screen.goto(origin + '/favorites');
    for (const [path, label] of [['/allowed', 'Allowed fixture'], ['/denied', 'Denied fixture']]) {
      const open = screen.locator('#favorite-rows').getByRole('link', { name: label, exact: true });
      if (touch) await open.tap(); else await open.click();
      const load = screen.getByRole('button', { name: /Load external page from/ });
      if (touch) await load.tap(); else await load.click();
      const panel = screen.locator('#link-panel [role="tabpanel"]:visible');
      const fallback = panel.locator('.favorite-frame-fallback a');
      await fallback.waitFor({ state: 'visible' });
      assert.equal(await fallback.getAttribute('href'), fixtureOrigin + path);
      assert.equal(await fallback.getAttribute('rel'), 'noopener noreferrer');
      if (path === '/allowed') await panel.frameLocator('iframe.link-frame').getByRole('heading', { name: 'Embeddable fixture' }).waitFor();
      else {
        const deadline = Date.now() + 5000;
        while (!consoleErrors.some((message) => /X-Frame-Options/i.test(message)) && Date.now() < deadline) await delay(20);
        assert.ok(consoleErrors.some((message) => /X-Frame-Options/i.test(message)), 'browser rejected the denied fixture');
      }
      if (touch) await screen.locator('#back-link-panel').click();
    }
    await view.close();
  }
});
