import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Auth } from '../auth.mjs';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';
import { favoriteFile } from '../public/favorite-url.js';

const require = createRequire(import.meta.url);
let playwright;
if (process.platform !== 'android') try { playwright = require('playwright'); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

const agent = {
  id: 'favorites-fixture', title: 'Favorites fixture', kind: 'codex', chat: true, state: 'idle',
  thread: '01944000-1111-7777-aaaa-555555555555', pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2', cols: 80, rows: 24 },
};
const first = 'https://favorites-fixture.test/alpha?keep=1#section';
const second = 'https://favorites-fixture.test/beta';
async function switchView(page, label = 'Favorites') {
  await page.locator('#modules').click();
  await page.locator('#overlay').getByRole('button', { name: label, exact: true }).click();
}
const message = 'Message actions fixture\n\n[Desktop source](' + first + ')\n\n[Mobile source](' + second
  + ')\n\n[Local file](./fixture.md#L3)';

test('file favorites parse absolute local paths and reject remote or relative locations', () => {
  assert.deepEqual(favoriteFile('/tmp/中文 file.md:42', 'remote'),
    { kind: 'file', node: 'remote', path: '/tmp/中文 file.md', line: 42 });
  assert.deepEqual(favoriteFile('file:///tmp/%E4%B8%AD%E6%96%87%20file.md#L42'),
    { kind: 'file', node: 'local', path: '/tmp/中文 file.md', line: 42 });
  for (const path of ['file://remote/tmp/a', 'file://localhost/tmp/a', 'relative/a', '//remote/a', 'file:///tmp/a?x']) {
    assert.equal(favoriteFile(path), null);
  }
});

test('file favorites persist and deduplicate by node, path and line', async (t) => {
  const { call, start } = await fixture(t);
  const item = { kind: 'file', node: 'remote', path: '/tmp/中文 file.md', line: 42, name: 'File' };
  const added = await call('owner-a', 'POST', item);
  assert.equal(added.status, 200);
  assert.deepEqual(added.data.links[0], { id: added.data.links[0].id, ...item });
  assert.equal((await call('owner-a', 'POST', item)).data.added, false);
  assert.equal((await call('owner-a', 'POST', { ...item, node: 'local' })).data.added, true);
  assert.equal((await call('owner-a', 'POST', { ...item, entry: 'docs/readme.md' })).data.added, true);
  assert.equal((await call('owner-a', 'POST', { ...item, entry: '../secret' })).status, 400);
  assert.equal((await call('owner-a', 'POST', { ...item, path: 'relative' })).status, 400);
  assert.equal((await call('viewer', 'POST', item)).status, 403);
  await start();
  assert.equal((await call('owner-a')).data.links.length, 3);
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'wb-favorites-'));
  let gateway;
  t.after(async () => {
    try { await gateway?.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const port = await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close((error) => error ? reject(error) : resolve(port));
    });
  });
  const origin = 'http://localhost:' + port;
  const store = new Store(directory);
  store.writeKeys([{ id: 'owner-a' }, { id: 'owner-b', grant: { role: 'owner', nodes: [] } },
    { id: 'viewer', grant: { role: 'viewer', nodes: ['local'] } },
    { id: 'operator', grant: { role: 'operator', nodes: ['local'] } }]);
  const auth = new Auth(store, new URL(origin));
  const cookies = Object.fromEntries(store.keys().map(({ id }) => [id, auth.issueSession(id).split(';')[0]]));
  const local = { close() {}, cleanup() {}, request(method, args) {
    if (method === 'catalog') return { snapshotAvailable: true, agents: [agent], sessions: [] };
    if (method === 'history') return { thread: agent.thread, before: null, latest: 1, messages: [
      { id: 1, role: 'assistant', text: message, time: '2026-11-01T12:00:00Z' },
    ] };
    if (method === 'favorite-file-resolve') {
      assert.deepEqual(args, { agent: agent.id, thread: agent.thread, pane: agent.pane.key, path: './fixture.md', message: 1 });
      return { path: '/fixture/fixture.md' };
    }
    if (method === 'file-preview' || method === 'favorite-file-preview') {
      if (args.path === '/fixture/index.html') return {
        path: args.path, name: 'index.html', mime: 'text/html',
        content: Buffer.from('<h1 id="top">Local HTML preview</h1><a href="#top">Top of preview</a>').toString('base64'),
      };
      return {
        path: '/fixture/fixture.md', name: 'fixture.md', mime: 'text/markdown', content: Buffer.from('# One\n\nFixture file').toString('base64'),
      };
    }
    return {};
  } };
  async function start({ loopbackAuth = false, locale = 'en-US' } = {}) {
    await gateway?.close();
    const original = process.env.LOCALE;
    process.env.LOCALE = locale;
    try {
      gateway = await startServer({ origin, listen: '127.0.0.1:' + port, loopbackAuth,
        local, localName: 'Fixture', store: new Store(directory) });
    } finally {
      if (original === undefined) delete process.env.LOCALE;
      else process.env.LOCALE = original;
    }
  }
  await start();
  const call = async (id, method = 'GET', data, requestOrigin = origin, path = '/api/favorites') => {
    const headers = { Origin: requestOrigin, ...(id && { Cookie: cookies[id] }),
      ...(data && { 'Content-Type': 'application/json' }) };
    const response = await fetch(origin + path, { method, headers, ...(data && { body: JSON.stringify(data) }) });
    return { status: response.status, cache: response.headers.get('cache-control'), data: await response.json() };
  };
  return { origin, directory, cookies, start, call };
}

test('Favorites uses the same link preference and browser-only domains as chat', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, cookies, call } = await fixture(t);
  for (const [name, url] of [
    ['Feishu', 'https://team.feishuapp.cn/baseapp/example'],
    ['Cloud', 'https://team.larkoffice.com/channel/example'],
    ['Unknown', 'https://preview-fixture.test/page'],
  ]) assert.equal((await call('owner-a', 'POST', { name, url })).status, 200);
  const browser = await playwright.chromium.launch();
  t.after(() => browser.close());
  const [name, value] = cookies['owner-a'].split('=');
  for (const [mode, touch] of [['balanced', false], ['balanced', true], ['browser', false], ['iframe', false]]) {
    const context = await browser.newContext({ serviceWorkers: 'block', hasTouch: touch, isMobile: touch,
      viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 820 } });
    await context.addCookies([{ name, value, url: origin }]);
    await context.addInitScript((preference) => localStorage.setItem('workbench.link-opening', preference), mode);
    await context.route('https://**/*', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Destination</h1>' }));
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(origin + '/favorites');
    for (const label of mode !== 'iframe' ? ['Feishu', 'Cloud', 'Unknown'] : ['Feishu', 'Cloud']) {
      const link = page.locator('#favorite-rows').getByRole('link', { name: label, exact: true });
      const popup = page.waitForEvent('popup');
      if (touch) await link.tap(); else await link.click();
      const destination = await popup;
      await destination.waitForLoadState();
      assert.equal(destination.url(), await link.getAttribute('href'));
      await destination.close();
      assert.equal(await page.locator('#link-panel iframe').count(), 0);
    }
    if (mode === 'iframe') {
      await page.locator('#favorite-rows').getByRole('link', { name: 'Unknown', exact: true }).click();
      await page.getByRole('button', { name: /Load external page/ }).waitFor();
    }
    await context.close();
  }
});

test('message file and preview tab actions save node-bound favorites through the gateway', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, cookies, call } = await fixture(t);
  const browser = await playwright.chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
  t.after(() => context.close());
  const [name, value] = cookies['owner-a'].split('=');
  await context.addCookies([{ name, value, url: origin }]);
  await context.addInitScript(() => localStorage.setItem('workbench.link-opening', 'iframe'));
  await context.route('https://favorites-fixture.test/**', (route) => route.abort());
  const page = await context.newPage();
  const requests = [];
  page.on('request', (request) => { if (request.url().includes('/api/favorites')) requests.push(request.method()); });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(5500);
  await page.goto(origin + '/agents');
  await page.locator('#groups').getByText(agent.title, { exact: true }).click();
  const link = page.locator('#messages').getByRole('link', { name: 'Local file' });
  const save = () => page.locator('#overlay').getByRole('button', { name: 'Add to Favorites', exact: true });
  await link.click({ button: 'right' });
  await save().click();
  await page.getByText('Link added to Favorites.', { exact: true }).waitFor();
  let links = (await call('owner-a')).data.links;
  assert.deepEqual({ ...links[0], id: undefined }, {
    id: undefined, kind: 'file', node: 'local', path: '/fixture/fixture.md', line: 3, name: 'Local file',
  });
  await link.click();
  const tab = page.locator('#link-tabs').getByRole('tab', { name: 'Local file' });
  assert.equal(await tab.locator('use').getAttribute('href'), '#icon-file');
  await tab.click({ button: 'right' });
  const duplicate = page.waitForResponse((response) => response.url().endsWith('/api/favorites')
    && response.request().method() === 'POST');
  await save().click();
  assert.equal((await (await duplicate).json()).added, false);
  links = (await call('owner-a')).data.links;
  assert.equal(links.length, 1, JSON.stringify(links));
  assert.deepEqual(errors, []);
  assert.equal(requests.filter((method) => method === 'POST').length, 2, JSON.stringify(requests));
  await switchView(page);
  await page.locator('#favorite-rows').getByRole('button', { name: 'Local file', exact: true }).click();
  const preview = page.locator('#link-panel');
  await preview.getByRole('tabpanel').getByText('Fixture file', { exact: true }).waitFor();
  assert.equal(await preview.getByRole('tab', { name: 'Local file', exact: true }).count(), 1);
  await switchView(page, 'Agents');
  await page.locator('#groups').getByText(agent.title, { exact: true }).click();
  await page.locator('#toggle-link-panel').click();
  await preview.getByRole('tabpanel').getByText('Fixture file', { exact: true }).waitFor();
  assert.equal(await preview.getByRole('tab').count(), 1);
  assert.equal(await page.locator('#favorite-rows').isVisible(), false);

  const mobile = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 },
    isMobile: true, hasTouch: true });
  t.after(() => mobile.close());
  await mobile.addCookies([{ name, value, url: origin }]);
  const phone = await mobile.newPage();
  phone.setDefaultTimeout(5500);
  await phone.goto(origin + '/agents');
  await switchView(phone);
  const add = phone.locator('#home-bar').getByRole('button', { name: 'Add link', exact: true });
  await add.tap();
  assert.equal(await phone.getByLabel('Link URL or absolute file path').evaluate((input) => document.activeElement === input), true);
  await phone.getByLabel('Link URL or absolute file path').fill('file:///tmp/%E4%B8%AD%E6%96%87%20file.md#L7');
  const manual = phone.waitForResponse((response) => response.url().endsWith('/api/favorites')
    && response.request().method() === 'POST');
  await phone.getByRole('button', { name: 'Save link', exact: true }).click();
  assert.equal((await (await manual).json()).added, true);
  links = (await call('owner-a')).data.links;
  assert.equal(links[0].node, 'local');
  assert.equal(links[0].path, '/tmp/中文 file.md');
  assert.equal(links[0].line, 7);
  await phone.getByLabel('Link URL or absolute file path').waitFor({ state: 'hidden' });
  assert.equal(await add.getAttribute('aria-expanded'), 'false');
  assert.ok(await add.evaluate((button) => document.activeElement === button));
  await switchView(phone, 'Agents');
  await phone.locator('#groups').getByText(agent.title, { exact: true }).click();
  const phoneLink = phone.locator('#messages').getByRole('link', { name: 'Local file' });
  const bounds = await phoneLink.boundingBox();
  const touch = await mobile.newCDPSession(phone);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart',
    touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }] });
  const phoneSave = phone.locator('#overlay').getByRole('button', { name: 'Add to Favorites', exact: true });
  await phoneSave.waitFor();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const phoneDuplicate = phone.waitForResponse((response) => response.url().endsWith('/api/favorites')
    && response.request().method() === 'POST');
  await phoneSave.click();
  assert.equal((await (await phoneDuplicate).json()).added, false);
});

test('Favorites close shortcut works from the list and previews with standalone window protection', {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const { origin, cookies, call } = await fixture(t);
  const browser = await playwright.chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  t.after(() => browser.close());
  for (const item of [
    { url: first, name: 'First preview' },
    { kind: 'file', node: 'local', path: '/fixture/index.html', name: 'Middle preview' },
    { url: second, name: 'Last preview' },
  ]) assert.equal((await call('owner-a', 'POST', item)).status, 200);

  const [name, value] = cookies['owner-a'].split('=');
  async function client({ apple, installed, ...options }) {
    const context = await browser.newContext({ serviceWorkers: 'block', ...options });
    await context.addCookies([{ name, value, url: origin }]);
    await context.addInitScript(({ apple, installed }) => {
      if (window !== window.top) return;
      localStorage.setItem('workbench.link-opening', 'iframe');
      Object.defineProperty(navigator, 'userAgentData', { value: { platform: apple ? 'macOS' : 'Linux' } });
      Object.defineProperty(navigator, 'standalone', { value: Boolean(installed) });
    }, { apple, installed });
    await context.route('https://favorites-fixture.test/**', (route) => route.fulfill({
      contentType: 'text/html', body: '<button>Inside external preview</button>',
    }));
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(origin + '/favorites');
    return page;
  }
  const favorites = (page) => page.locator('#favorite-rows');
  const panel = (page) => page.locator('#link-panel');
  const openTab = (page, title) => {
    const list = favorites(page);
    return title === 'Middle preview' ? list.getByRole('button', { name: title, exact: true })
      : list.getByRole('link', { name: title, exact: true });
  };
  const selected = (page, title) => panel(page).locator('[role="tab"][aria-selected="true"]').filter({ hasText: title });
  const defaultAllowed = (page, key) => page.evaluate((key) => {
    const event = new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true });
    return document.activeElement.dispatchEvent(event);
  }, key);

  const desktop = await client({ apple: true, viewport: { width: 1440, height: 900 } });
  for (const title of ['First preview', 'Middle preview', 'Last preview']) await openTab(desktop, title).click();
  const add = desktop.locator('#new-agent');
  await add.click();
  const address = desktop.locator('#overlay').getByLabel('Link URL or absolute file path');
  await address.fill('https://favorites-fixture.test/unsaved');
  await desktop.keyboard.press('Meta+w');
  assert.equal(await address.inputValue(), 'https://favorites-fixture.test/unsaved');
  assert.equal(await panel(desktop).getByRole('tab').count(), 3);
  await desktop.keyboard.press('Escape');
  await address.waitFor({ state: 'hidden' });

  await panel(desktop).getByRole('tab', { name: 'Middle preview' }).click();
  const localFrame = panel(desktop).frameLocator('iframe');
  await localFrame.getByRole('heading', { name: 'Local HTML preview' }).waitFor();
  await localFrame.getByRole('link', { name: 'Top of preview' }).focus();
  await desktop.keyboard.press('Meta+w');
  await selected(desktop, 'Last preview').waitFor();
  assert.equal(await panel(desktop).getByRole('tab').count(), 2);

  await panel(desktop).getByRole('button', { name: /Load external page/ }).click();
  const externalFrame = panel(desktop).frameLocator('iframe');
  const externalButton = externalFrame.getByRole('button', { name: 'Inside external preview' });
  await externalButton.evaluate((button) => {
    button.addEventListener('keydown', (event) => { button.dataset.key = event.key; });
    button.focus();
  });
  await desktop.keyboard.press('Meta+w');
  assert.equal(await externalButton.getAttribute('data-key'), 'w');
  assert.equal(await panel(desktop).getByRole('tab').count(), 2);

  await openTab(desktop, 'First preview').focus();
  await desktop.keyboard.press('Meta+w');
  await selected(desktop, 'First preview').waitFor();
  assert.equal(await panel(desktop).getByRole('tab').count(), 1);
  await desktop.keyboard.press('Meta+w');
  await panel(desktop).locator('#workspace-welcome').waitFor();
  assert.equal(new URL(desktop.url()).pathname, '/favorites');
  assert.equal(await favorites(desktop).isVisible(), true);
  assert.equal(await defaultAllowed(desktop, 'w'), true);
  await switchView(desktop, 'Agents');
  await desktop.locator('#groups').getByText(agent.title, { exact: true }).click();
  await desktop.locator('#list-heading').focus();
  await desktop.keyboard.press('Meta+w');
  await desktop.locator('#workspace-welcome').waitFor();
  assert.equal(await defaultAllowed(desktop, 'w'), true);
  await desktop.context().close();

  const standalone = await client({ apple: true, installed: true, viewport: { width: 1440, height: 900 } });
  await favorites(standalone).getByRole('link', { name: 'First preview' }).waitFor();
  assert.equal(await defaultAllowed(standalone, 'w'), false);
  assert.equal(await defaultAllowed(standalone, 'q'), true);
  await standalone.locator('#new-agent').click();
  const unsaved = standalone.locator('#overlay').getByLabel('Link URL or absolute file path');
  await unsaved.fill('https://favorites-fixture.test/standalone-draft');
  await standalone.keyboard.press('Meta+w');
  assert.equal(await unsaved.inputValue(), 'https://favorites-fixture.test/standalone-draft');
  await standalone.keyboard.press('Escape');
  await unsaved.waitFor({ state: 'hidden' });
  await openTab(standalone, 'First preview').click();
  await openTab(standalone, 'Last preview').focus();
  await standalone.keyboard.press('Meta+w');
  await panel(standalone).locator('#workspace-welcome').waitFor();
  await switchView(standalone, 'Sessions');
  assert.equal(await defaultAllowed(standalone, 'w'), false);
  assert.equal(await defaultAllowed(standalone, 'q'), true);
  await switchView(standalone, 'Agents');
  await standalone.locator('#groups').getByText(agent.title, { exact: true }).click();
  const draft = standalone.locator('#chat-input');
  await draft.fill('Keep the active conversation draft');
  await standalone.routeWebSocket('**/api/terminal?*', (socket) => {
    socket.send(JSON.stringify({ initial: '', cols: 80, rows: 24, writable: false }));
  });
  await standalone.locator('#chat-header-terminal').click();
  const terminal = panel(standalone).locator('.terminal-screen');
  await terminal.focus();
  await standalone.keyboard.press('Meta+w');
  assert.equal(await terminal.isVisible(), true);
  assert.equal(await draft.inputValue(), 'Keep the active conversation draft');
  await panel(standalone).getByRole('tab').focus();
  await standalone.keyboard.press('Meta+w');
  await terminal.waitFor({ state: 'detached' });
  assert.equal(await draft.inputValue(), 'Keep the active conversation draft');
  await standalone.context().close();

  const phone = await client({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await openTab(phone, 'First preview').tap();
  await panel(phone).getByRole('button', { name: 'Back to Favorites' }).tap();
  await openTab(phone, 'Last preview').tap();
  await phone.keyboard.press('Control+w');
  await selected(phone, 'First preview').waitFor();
  await phone.keyboard.press('Control+w');
  await favorites(phone).waitFor();
  assert.equal(await phone.locator('#toggle-link-panel').isVisible(), false);
  assert.equal(new URL(phone.url()).pathname, '/favorites');
  await phone.context().close();
});

test('favorites share the owner workspace with bounded private storage and retry-safe writes', async (t) => {
  const { start, directory, call } = await fixture(t);
  assert.deepEqual((await call('owner-a')).data, { revision: 0, links: [] });
  for (const [method, data] of [['GET'], ['POST', { url: first }], ['DELETE', { id: 'invalid' }]]) {
    assert.equal((await call(undefined, method, data)).status, 401);
    for (const role of ['viewer', 'operator']) assert.equal((await call(role, method, data)).status, 403);
  }
  assert.equal((await call('owner-a', 'POST', { url: first }, 'https://other.test')).status, 403);
  for (const url of ['javascript:alert(1)', 'file:///tmp/example', '/relative', '//example.test/', 'https://user:pass@example.test/',
    'https://example.test/\nz', 'https://example.test/' + 'x'.repeat(4100)]) {
    assert.equal((await call('owner-a', 'POST', { url })).data.code, 'invalid_favorite_url');
  }
  const initial = await call('owner-a', 'POST', { url: 'https://FAVORITES-FIXTURE.test:443/alpha?keep=1#section', name: 'First link' });
  assert.equal(initial.status, 200);
  assert.equal(initial.cache, 'no-store');
  assert.equal(initial.data.added, true);
  const link = initial.data.links[0];
  assert.deepEqual(link, { id: link.id, url: first, name: 'First link' });
  const duplicate = await call('owner-b', 'POST', { url: first, name: 'Ignored duplicate title' });
  assert.deepEqual(duplicate.data, { ...initial.data, added: false });
  await Promise.all([
    call('owner-a', 'POST', { url: second }),
    call('owner-b', 'POST', { url: first.replace('#section', '#other') }),
  ]);
  let snapshot = (await call('owner-b')).data;
  assert.equal(snapshot.revision, 3);
  assert.equal(snapshot.links.length, 3);
  const path = join(directory, 'favorites.json');
  assert.equal((await stat(path)).mode & 0o777, 0o600);

  await start({ loopbackAuth: true });
  assert.deepEqual((await call('owner-a')).data, snapshot);
  assert.deepEqual((await call(undefined)).data, snapshot);
  const removed = await call('owner-b', 'DELETE', { id: link.id });
  assert.equal(removed.data.links.some(({ url }) => url === first), false);
  assert.deepEqual((await call('owner-a', 'DELETE', { id: link.id })).data, removed.data);
  await call('owner-a', 'POST', { url: first });
  snapshot = (await call('owner-b')).data;
  assert.notEqual(snapshot.links.find(({ url }) => url === first).id, link.id);
  assert.deepEqual((await call('owner-a', 'DELETE', { id: link.id })).data, snapshot);
  const audit = await readFile(join(directory, 'access-audit.jsonl'), 'utf8');
  assert.doesNotMatch(audit, /favorites-fixture\.test|First link/);
});

test('favorite pins and batch removal are owner-shared, atomic and compatible with existing records', async (t) => {
  const { start, call } = await fixture(t);
  const file = { kind: 'file', node: 'source', path: '/fixture/报告.tar', entry: 'docs/readme.md', line: 4, name: 'Source file' };
  const added = await call('owner-a', 'POST', { url: first, name: 'Website' });
  const addedFile = await call('owner-a', 'POST', file);
  const [source, website] = addedFile.data.links;
  const ids = [source.id, website.id];
  const pin = { ids, pinned: true };
  const setPin = (owner, data, requestOrigin) => call(owner, 'POST', data, requestOrigin, '/api/favorites/pin');
  const remove = (owner, data, requestOrigin) => call(owner, 'DELETE', data, requestOrigin);
  for (const [update, input] of [[setPin, pin], [remove, { ids }]]) {
    assert.equal((await update(undefined, input)).status, 401);
    for (const role of ['viewer', 'operator']) assert.equal((await update(role, input)).status, 403);
    assert.equal((await update('owner-a', input, 'https://other.test')).status, 403);
    assert.equal((await update('owner-a', { ...input, ids: [source.id, '../invalid'] })).status, 400);
  }
  assert.equal((await setPin('owner-a', { ids: [], pinned: true })).status, 400);
  assert.equal((await setPin('owner-a', { ids, pinned: 'true' })).status, 400);
  assert.deepEqual((await call('owner-b')).data.links, addedFile.data.links);

  const pinned = await setPin('owner-b', pin);
  assert.equal(pinned.status, 200);
  assert.equal(pinned.data.revision, addedFile.data.revision + 1);
  assert.deepEqual(pinned.data.links, [{ ...source, pinned: true }, { ...website, pinned: true }]);
  assert.deepEqual((await setPin('owner-a', pin)).data, pinned.data);
  assert.equal((await call('owner-a', 'POST', { url: first })).data.added, false);
  await start();
  assert.deepEqual((await call('owner-a')).data, pinned.data);

  const unpinned = await setPin('owner-a', { ids: [source.id], pinned: false });
  assert.deepEqual(unpinned.data.links, [source, { ...website, pinned: true }]);
  assert.equal(website.id, added.data.links[0].id);
  const removed = await call('owner-b', 'DELETE', { ids: [source.id, website.id, source.id] });
  assert.deepEqual(removed.data, { revision: unpinned.data.revision + 1, links: [] });
  assert.deepEqual((await setPin('owner-a', pin)).data, removed.data);
  assert.deepEqual((await call('owner-a', 'DELETE', { id: website.id })).data, removed.data);
});

test('favorite row menus support selection, shared pins and batch removal on desktop and touch', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const { origin, cookies, call } = await fixture(t);
  const browser = await playwright.chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  t.after(() => browser.close());
  for (const entry of [
    { url: first, name: 'Website' }, { kind: 'file', node: 'source', path: '/fixture/报告.md', name: 'Source file' },
    { url: second, name: 'Keep this link' },
  ]) assert.equal((await call('owner-a', 'POST', entry)).status, 200);

  async function client(owner, mobile = false) {
    const context = await browser.newContext({ serviceWorkers: 'block', hasTouch: mobile, isMobile: mobile,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 850 } });
    const [name, value] = cookies[owner].split('=');
    await context.addCookies([{ name, value, url: origin }]);
    await context.route('https://favorites-fixture.test/**', (route) => route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(5500);
    await page.goto(origin + '/favorites');
    return page;
  }
  const rows = (page) => page.locator('#favorite-rows');
  const row = (page, title) => rows(page).getByRole('listitem').filter({ hasText: title });
  const pinned = (page) => rows(page).locator('.pinned-records');
  const menu = (page, name) => page.locator('#overlay').getByRole('button', { name, exact: true });
  const trigger = (page, title) => row(page, title).getByRole('button', { name: 'More actions' });
  const selection = (page) => rows(page).getByRole('button', { name: 'Selected favorites actions' });

  const desktop = await client('owner-a');
  await trigger(desktop, 'Website').waitFor();
  assert.equal(await rows(desktop).getByText('Shared by Workbench owners.', { exact: true }).count(), 0);
  assert.equal(await row(desktop, 'Website').getByRole('button', { name: /Remove/ }).count(), 0);
  await trigger(desktop, 'Website').press('Enter');
  await menu(desktop, 'Pin').click();
  await pinned(desktop).getByRole('link', { name: 'Website', exact: true }).waitFor();
  assert.equal(await row(desktop, 'Website').count(), 1);

  await row(desktop, 'Source file').getByRole('button', { name: 'Source file', exact: true }).click({ button: 'right' });
  assert.deepEqual(await desktop.locator('#sheet-body .sheet-row').evaluateAll((rows) => rows.map((row) => row.dataset.menuPurpose)), ['pin', 'organize', 'close']);
  await menu(desktop, 'Select favorites').click();
  const sourcePick = rows(desktop).getByRole('checkbox', { name: 'Select Source file' });
  assert.equal(await sourcePick.isChecked(), true);
  assert.ok(await sourcePick.evaluate((input) => input === document.activeElement));
  const websitePick = rows(desktop).getByRole('checkbox', { name: 'Select Website' });
  await websitePick.press('Space');
  await rows(desktop).getByText('Selected 2', { exact: true }).waitFor();
  assert.equal(await websitePick.isChecked(), true);
  assert.equal(await desktop.locator('#link-panel').getByRole('tab').count(), 0);
  await selection(desktop).click();
  await menu(desktop, 'Pin').click();
  await pinned(desktop).getByRole('button', { name: 'Source file', exact: true }).waitFor();
  assert.equal(await pinned(desktop).getByRole('listitem').count(), 2);
  assert.equal(await rows(desktop).getByRole('checkbox').count(), 0);

  await trigger(desktop, 'Source file').click();
  await menu(desktop, 'Select favorites').click();
  await desktop.keyboard.press('Escape');
  assert.equal(await rows(desktop).getByRole('checkbox').count(), 0);
  assert.ok(await trigger(desktop, 'Source file').evaluate((button) => button === document.activeElement));

  const phone = await client('owner-b', true);
  await pinned(phone).getByRole('link', { name: 'Website', exact: true }).waitFor();
  await trigger(phone, 'Website').tap();
  await menu(phone, 'Unpin').waitFor();
  assert.equal(await phone.locator('#overlay').getAttribute('data-presentation'), 'bottom');
  await menu(phone, 'Unpin').tap();
  await pinned(phone).getByRole('link', { name: 'Website', exact: true }).waitFor({ state: 'detached' });
  await row(phone, 'Website').getByRole('link', { name: 'Website', exact: true }).waitFor();

  const box = await row(phone, 'Keep this link').getByRole('link', { name: 'Keep this link' }).boundingBox();
  const touch = await phone.context().newCDPSession(phone);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart',
    touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
  await menu(phone, 'Select favorites').waitFor();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.equal(await phone.locator('#link-panel').isVisible(), false);
  await menu(phone, 'Select favorites').tap();
  await selection(phone).tap();
  await menu(phone, 'Select all favorites').tap();
  await rows(phone).getByText('Selected 3', { exact: true }).waitFor();
  await row(phone, 'Keep this link').getByRole('button', { name: 'Keep this link', exact: true }).tap();
  assert.equal(await rows(phone).getByRole('checkbox', { name: 'Select Keep this link' }).isChecked(), false);
  await selection(phone).tap();
  const deleted = phone.waitForResponse((response) => response.url().endsWith('/api/favorites') && response.request().method() === 'DELETE');
  await menu(phone, 'Remove selected favorites (2)').tap();
  assert.equal((await deleted).request().postDataJSON().ids.length, 2);
  await row(phone, 'Source file').waitFor({ state: 'detached' });
  assert.equal(await rows(phone).getByRole('checkbox').count(), 0);
  assert.deepEqual((await call('owner-a')).data.links.map(({ name }) => name), ['Keep this link']);
  await desktop.reload();
  await row(desktop, 'Keep this link').waitFor();
  assert.equal(await rows(desktop).getByRole('listitem').count(), 1);
});

test('desktop and mobile owners add, open, remove, and resync favorites through the gateway', {
  skip: !playwright, timeout: 55_000,
}, async (t) => {
  const { origin, cookies, start, call } = await fixture(t);
  const browser = await playwright.chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  t.after(() => browser.close());
  const external = [];
  const pageErrors = [];
  async function client(id, options = {}) {
    const context = await browser.newContext({ serviceWorkers: 'block', ...options });
    const [name, value] = cookies[id].split('=');
    await context.addCookies([{ name, value, url: origin }]);
    await context.route('https://favorites-fixture.test/**', (route) => {
      external.push(route.request().url());
      return route.fulfill({ contentType: 'text/html', body: '<title>Fixture destination</title>Destination' });
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => {
      // Playwright's serviceWorkers: 'block' script also runs in the sandboxed fixture iframe.
      if (error.name === 'SecurityError' && error.message.includes('Service worker is disabled because the context is sandboxed')) return;
      pageErrors.push(error);
    });
    page.setDefaultTimeout(5500);
    await page.goto(origin + '/agents');
    return { page, context };
  }
  const a = await client('owner-a', { viewport: { width: 1440, height: 900 } });
  const b = await client('owner-b', { viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true });
  const popup = (page) => page.locator('#overlay');
  const main = (page) => page.locator('#favorite-rows');
  const toolbar = (page) => page.locator('#home-bar');
  const add = (page) => toolbar(page).getByRole('button', { name: 'Add link', exact: true });
  const toggle = (page) => toolbar(page).locator('#toggle-link-panel');
  const open = (page) => switchView(page);
  const favorite = (page, name) => page.locator('.favorites-panel').getByRole('link', { name, exact: true });
  const chat = (page) => page.locator('#groups').getByText(agent.title, { exact: true }).click();
  const source = (page, label) => page.locator('#messages').getByRole('link', { name: label, exact: true });

  const welcome = a.page.locator('#workspace-welcome');
  let originalWelcome = await a.page.locator('#detail #workspace-welcome').elementHandle();
  await open(a.page);
  await main(a.page).getByText('No favorites yet.', { exact: true }).waitFor();
  assert.equal(new URL(a.page.url()).pathname, '/favorites');
  assert.equal(await a.page.locator('#groups').isVisible(), false);
  assert.equal(await a.page.locator('#list-heading').evaluate((heading) => document.activeElement === heading), true);
  assert.ok((await a.page.locator('#list').boundingBox()).width <= 480);
  await welcome.waitFor();
  assert.ok(await welcome.evaluate((node, original) => node === original && node.parentElement.id === 'link-panel', originalWelcome));
  const logo = welcome.locator('img');
  await logo.evaluate((img) => img.decode());
  const welcomeBox = await welcome.boundingBox();
  const logoBox = await logo.boundingBox();
  assert.equal(logoBox.width, 80);
  assert.ok(Math.abs(welcomeBox.x + welcomeBox.width / 2 - logoBox.x - logoBox.width / 2) <= 1);
  assert.equal(await toggle(a.page).isVisible(), false);
  assert.equal(await add(a.page).getAttribute('aria-expanded'), 'false');
  assert.equal(await add(a.page).getAttribute('aria-haspopup'), 'dialog');
  assert.equal(await add(a.page).getAttribute('aria-controls'), 'overlay');
  assert.ok(await add(a.page).evaluate((button) => button.parentElement.lastElementChild === button));
  assert.equal(await main(a.page).locator('form').count(), 0);
  const colors = (page) => toolbar(page).locator('#new-agent, #kanban-trigger, #search-trigger')
    .evaluateAll((buttons) => buttons.map((button) => getComputedStyle(button).color));
  assert.equal(new Set(await colors(a.page)).size, 1);
  const anchor = await add(a.page).boundingBox();
  const listBeforeAdd = await a.page.locator('#list').boundingBox();
  await add(a.page).press('Enter');
  await popup(a.page).getByLabel('Link URL or absolute file path').waitFor();
  assert.equal(await add(a.page).getAttribute('aria-expanded'), 'true');
  assert.ok(await popup(a.page).evaluate((dialog) => dialog.matches(':popover-open')));
  await popup(a.page).evaluate((dialog) => Promise.all(dialog.getAnimations().map((animation) => animation.finished)));
  const floating = await popup(a.page).boundingBox();
  assert.ok(floating.y >= anchor.y + anchor.height);
  assert.ok(Math.abs(floating.x + floating.width - anchor.x - anchor.width) <= 8);
  assert.deepEqual(await a.page.locator('#list').boundingBox(), listBeforeAdd);
  assert.ok(await popup(a.page).getByLabel('Link URL or absolute file path').evaluate((field) => document.activeElement === field));
  await popup(a.page).getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await add(a.page).getAttribute('aria-expanded'), 'false');
  assert.ok(await add(a.page).evaluate((button) => document.activeElement === button));
  await a.page.goBack();
  assert.equal(new URL(a.page.url()).pathname, '/agents');
  await a.page.goForward();
  await main(a.page).getByText('No favorites yet.', { exact: true }).waitFor();
  assert.equal(await a.page.locator('#list-heading').evaluate((heading) => document.activeElement === heading), true);
  await a.page.goBack();
  await chat(a.page);
  assert.equal(await a.page.locator('#toggle-link-panel').isVisible(), false);
  assert.equal(await a.page.locator('#link-panel').isVisible(), false);
  assert.equal(await a.page.locator('#link-panel #workspace-welcome').count(), 0);
  await source(a.page, 'Desktop source').click({ button: 'right' });
  await popup(a.page).getByRole('button', { name: 'Copy link', exact: true }).waitFor();
  await popup(a.page).getByRole('link', { name: 'Open in browser', exact: true }).waitFor();
  await popup(a.page).getByRole('button', { name: 'Add to Favorites', exact: true }).click();
  await a.page.getByText('Link added to Favorites.', { exact: true }).waitFor();
  assert.deepEqual(external, []);

  await a.page.locator('#messages').getByText('Message actions fixture', { exact: true }).click({ button: 'right' });
  await popup(a.page).getByRole('button', { name: 'Copy Markdown', exact: true }).waitFor();
  await a.page.keyboard.press('Escape');
  const ordinary = a.page.waitForEvent('popup');
  await source(a.page, 'Desktop source').click();
  const ordinaryTab = await ordinary;
  await ordinaryTab.waitForLoadState();
  assert.equal(new URL(ordinaryTab.url()).hash, '#section');
  await ordinaryTab.close();
  assert.equal(external.length, 1);

  for (const client of [a, b]) {
    await client.page.evaluate(() => localStorage.setItem('workbench.link-opening', 'iframe'));
    await client.page.reload();
  }
  originalWelcome = await a.page.locator('#detail #workspace-welcome').elementHandle();

  const reads = [];
  a.page.on('request', (request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/favorites') reads.push(request);
  });
  await a.page.clock.install();
  await open(a.page);
  await favorite(a.page, 'Desktop source').waitFor();
  await open(b.page);
  await favorite(b.page, 'Desktop source').waitFor();
  assert.equal(await toggle(b.page).isVisible(), false);
  assert.ok(await add(b.page).evaluate((button) => button.parentElement.lastElementChild === button));
  const toolbarBeforePreview = await add(b.page).boundingBox();
  const kanbanBeforePreview = await toolbar(b.page).locator('#kanban-trigger').boundingBox();
  assert.equal(await toggle(b.page).evaluate((button) => button.getClientRects().length), 0);
  await add(b.page).tap();
  assert.equal(await add(b.page).getAttribute('aria-expanded'), 'true');
  assert.equal(await popup(b.page).getAttribute('data-presentation'), 'bottom');
  assert.ok(await popup(b.page).evaluate((dialog) => dialog.open && !dialog.matches(':popover-open')));
  const bottomSheet = await popup(b.page).locator('.sheet').boundingBox();
  assert.ok(bottomSheet.y + bottomSheet.height >= 739);
  const manual = 'Long favorite ' + 'x'.repeat(120);
  await popup(b.page).getByLabel('Link URL or absolute file path').fill('https://favorites-fixture.test/manual');
  await popup(b.page).getByLabel('Name (optional)', { exact: true }).fill(manual);
  let deniedWrite = false;
  await b.page.route('**/api/favorites', (route) => {
    if (route.request().method() !== 'POST' || deniedWrite) return route.continue();
    deniedWrite = true;
    return route.fulfill({ status: 503, json: { error: 'Fixture write unavailable' } });
  });
  const save = popup(b.page).getByRole('button', { name: 'Save link', exact: true });
  await save.click();
  await popup(b.page).getByText('Couldn’t update favorites. Try again.').waitFor();
  assert.equal(await popup(b.page).getByLabel('Name (optional)').inputValue(), manual);
  assert.ok(await save.evaluate((button) => document.activeElement === button));
  await add(a.page).press('Enter');
  const draft = popup(a.page).getByLabel('Link URL or absolute file path');
  await draft.fill('https://favorites-fixture.test/draft');
  await save.click();
  await favorite(b.page, manual).waitFor();
  assert.ok(await add(b.page).evaluate((button) => document.activeElement === button));
  assert.equal(external.length, 1);
  assert.ok(await main(b.page).locator('.favorites-panel').evaluate((panel) =>
    panel.scrollWidth <= panel.clientWidth && panel.getBoundingClientRect().right <= innerWidth));
  await a.page.clock.fastForward(7_501);
  await favorite(a.page, manual).waitFor();
  assert.equal(await draft.inputValue(), 'https://favorites-fixture.test/draft');
  assert.ok(await draft.evaluate((field) => document.activeElement === field));
  await a.page.keyboard.press('Escape');
  await popup(a.page).waitFor({ state: 'hidden' });
  assert.ok(await add(a.page).evaluate((button) => document.activeElement === button));

  let deniedRead = false;
  await a.page.route('**/api/favorites', (route) => {
    if (route.request().method() !== 'GET' || deniedRead) return route.continue();
    deniedRead = true;
    return route.fulfill({ status: 503, json: { error: 'Fixture read unavailable' } });
  });
  const visibility = (hidden) => a.page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  await visibility(true);
  const beforeHidden = reads.length;
  await a.page.clock.fastForward(15_001);
  assert.equal(reads.length, beforeHidden);
  await visibility(false);
  await favorite(a.page, 'Desktop source').waitFor();
  await main(a.page).getByRole('button', { name: 'Retry loading favorites' }).click();
  await main(a.page).getByRole('button', { name: 'Retry loading favorites' }).waitFor({ state: 'hidden' });

  const preview = (page) => page.locator('#link-panel');
  const tab = (page, name) => preview(page).getByRole('tab', { name, exact: true });
  const wideListWidth = await a.page.locator('[data-resize-panel="list"]').getAttribute('aria-valuenow');
  await a.page.setViewportSize({ width: 1000, height: 900 });
  // Both widths use the same layout. Wait for ResizeObserver to update the separator.
  await a.page.waitForFunction((previousWidth) => {
    const separator = document.querySelector('#workspace[data-layout="list-preview"] [data-resize-panel="list"]');
    const width = separator?.getAttribute('aria-valuenow');
    return width != null && width !== previousWidth;
  }, wideListWidth);
  const sidebar = await a.page.locator('#list').boundingBox();
  const right = await preview(a.page).boundingBox();
  assert.ok(sidebar.x + sidebar.width <= right.x);
  await favorite(a.page, 'Desktop source').click();
  await tab(a.page, 'Desktop source').waitFor();
  assert.equal(await welcome.isVisible(), false);
  assert.equal((await tab(a.page, 'Desktop source').boundingBox()).height, 31);
  assert.equal(await toggle(a.page).isVisible(), false);
  assert.equal(await preview(a.page).getByRole('button', { name: 'Close right panel' }).isVisible(), false);
  assert.deepEqual(await a.page.locator('#list').boundingBox(), sidebar);
  assert.deepEqual(await preview(a.page).boundingBox(), right);
  assert.equal(await popup(a.page).isVisible(), false);
  assert.equal(await favorite(a.page, 'Desktop source').getAttribute('aria-current'), 'true');
  assert.equal(external.length, 1);
  await favorite(a.page, manual).click();
  assert.equal(await tab(a.page, 'Desktop source').getAttribute('aria-selected'), 'false');
  assert.equal(await tab(a.page, manual).getAttribute('aria-selected'), 'true');
  assert.equal(await favorite(a.page, manual).getAttribute('aria-current'), 'true');
  await a.page.keyboard.press('ArrowLeft');
  assert.equal(await tab(a.page, 'Desktop source').getAttribute('aria-selected'), 'true');
  assert.equal(await favorite(a.page, 'Desktop source').getAttribute('aria-current'), 'true');
  await favorite(a.page, 'Desktop source').click();
  assert.equal(await preview(a.page).getByRole('tab').count(), 2);
  await a.page.setViewportSize({ width: 767, height: 900 });
  await toggle(a.page).waitFor();
  assert.equal(await preview(a.page).isVisible(), false);
  await a.page.setViewportSize({ width: 1000, height: 900 });
  await tab(a.page, 'Desktop source').waitFor();
  assert.equal(await toggle(a.page).isVisible(), false);
  assert.equal(await preview(a.page).getByRole('tab').count(), 2);
  assert.deepEqual(await preview(a.page).boundingBox(), right);
  const externalTab = a.page.waitForEvent('popup');
  await preview(a.page).getByRole('link', { name: 'Open in browser', exact: true }).click();
  const destination = await externalTab;
  await destination.waitForLoadState();
  assert.equal(destination.url(), first);
  await destination.close();
  assert.equal(external.length, 2);
  await preview(a.page).getByRole('button', { name: /Load external page/i }).press('Enter');
  await preview(a.page).frameLocator('iframe').getByText('Destination', { exact: true }).waitFor();
  assert.equal(await preview(a.page).locator('iframe').getAttribute('sandbox'), 'allow-scripts allow-forms');
  assert.equal(external.length, 3);
  assert.equal(await favorite(a.page, manual).isVisible(), true);
  assert.equal(await preview(a.page).getByRole('tab').count(), 2);
  await preview(a.page).getByRole('button', { name: 'Close ' + manual, exact: false }).click();
  assert.equal(await preview(a.page).getByRole('tab').count(), 1);
  assert.equal(await toggle(a.page).isVisible(), false);
  await switchView(a.page, 'Sessions');
  assert.equal(await preview(a.page).isVisible(), false);
  assert.ok(await welcome.evaluate((node, original) => node === original && node.parentElement.id === 'detail', originalWelcome));
  assert.equal(await toggle(a.page).count(), 0);
  assert.equal(await a.page.locator('#detail #toggle-link-panel').count(), 1);
  const afterClose = reads.length;
  await a.page.clock.fastForward(15_001);
  assert.equal(reads.length, afterClose);
  await a.page.goBack();
  await tab(a.page, 'Desktop source').waitFor();
  assert.equal(await favorite(a.page, 'Desktop source').isVisible(), true);
  await tab(a.page, 'Desktop source').press('ControlOrMeta+w');
  await preview(a.page).locator('#workspace-welcome').waitFor();
  assert.ok(await welcome.evaluate((node, original) => node === original, originalWelcome));
  assert.deepEqual(await preview(a.page).boundingBox(), right);
  assert.equal(await favorite(a.page, 'Desktop source').getAttribute('aria-current'), null);
  assert.equal(await toggle(a.page).isVisible(), false);

  await switchView(b.page, 'Agents');
  await chat(b.page);
  const touch = await b.context.newCDPSession(b.page);
  const bounds = await source(b.page, 'Mobile source').boundingBox();
  assert.ok(bounds);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart',
    touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }] });
  const mobileSave = popup(b.page).getByRole('button', { name: 'Add to Favorites', exact: true });
  await mobileSave.waitFor();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await mobileSave.click();
  await b.page.getByText('Link added to Favorites.', { exact: true }).waitFor();
  assert.equal(external.length, 3);
  await b.page.locator('#back').tap();
  await open(b.page);
  await favorite(b.page, 'Desktop source').tap();
  assert.equal(await main(b.page).isVisible(), false);
  assert.equal(await toggle(b.page).getAttribute('aria-expanded'), 'true');
  assert.equal(await toggle(b.page).getAttribute('aria-label'), 'Close right panel');
  assert.equal(await toggle(b.page).evaluate((button) => getComputedStyle(button).color), (await colors(a.page))[0]);
  assert.equal((await tab(b.page, 'Desktop source').boundingBox()).height, 36);
  await preview(b.page).getByRole('button', { name: 'Back to Favorites', exact: true }).tap();
  await favorite(b.page, 'Desktop source').waitFor();
  assert.equal(await favorite(b.page, 'Desktop source').evaluate((link) => document.activeElement === link), true);
  assert.equal(await toggle(b.page).getAttribute('aria-expanded'), 'false');
  assert.equal(await toggle(b.page).getAttribute('aria-label'), 'Open right panel');
  assert.deepEqual(await add(b.page).boundingBox(), toolbarBeforePreview);
  const kanbanWithPreview = await toolbar(b.page).locator('#kanban-trigger').boundingBox();
  const previewToggle = await toggle(b.page).boundingBox();
  const actionGap = await toggle(b.page).evaluate((button) => parseFloat(getComputedStyle(button.parentElement).columnGap));
  assert.ok(Math.abs(kanbanBeforePreview.x - kanbanWithPreview.x - previewToggle.width - actionGap) < 1);
  await favorite(b.page, manual).tap();
  await b.page.goBack();
  await favorite(b.page, manual).waitFor();
  await b.page.goForward();
  const compact = preview(b.page).locator('.link-tab-trigger');
  await compact.waitFor();
  await compact.tap();
  const tabPicker = preview(b.page).locator('.link-tab-picker');
  await tabPicker.getByRole('button', { name: 'Desktop source', exact: true }).tap();
  const previewBounds = await preview(b.page).boundingBox();
  assert.equal(previewBounds.width, 320);
  const tabBounds = await compact.boundingBox();
  assert.equal(tabBounds.height, 36);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart',
    touchPoints: [{ x: tabBounds.x + tabBounds.width / 2, y: tabBounds.y + tabBounds.height / 2 }] });
  await popup(b.page).getByRole('button', { name: 'Close tab', exact: true }).waitFor();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await tabPicker.waitFor({ state: 'hidden' });
  await popup(b.page).getByRole('button', { name: 'Close tab', exact: true }).tap();
  assert.ok((await compact.textContent()).includes(manual) || await tab(b.page, manual).isVisible());
  await preview(b.page).getByRole('button', { name: 'Back to Favorites', exact: true }).tap();
  await favorite(b.page, manual).waitFor();
  await toolbar(b.page).getByRole('button', { name: 'Open right panel' }).tap();
  await preview(b.page).waitFor();
  const closeLast = preview(b.page).getByRole('button', { name: 'Close ' + manual, exact: true });
  assert.equal((await closeLast.boundingBox()).height, 36);
  await closeLast.tap();
  await favorite(b.page, manual).waitFor();
  assert.equal(await b.page.locator('#workspace-welcome').isVisible(), false);
  assert.equal(await preview(b.page).isVisible(), false);
  assert.equal(await toggle(b.page).isVisible(), false);
  assert.equal(await toggle(b.page).getAttribute('aria-expanded'), 'false');
  assert.deepEqual(await add(b.page).boundingBox(), toolbarBeforePreview);
  assert.deepEqual(await toolbar(b.page).locator('#kanban-trigger').boundingBox(), kanbanBeforePreview);
  assert.ok(await add(b.page).evaluate((button) => document.activeElement === button));

  await open(a.page);
  await favorite(a.page, 'Mobile source').waitFor();
  await main(a.page).locator('.favorite-row').filter({ hasText: manual }).getByRole('button', { name: 'More actions' }).click();
  await popup(a.page).getByRole('button', { name: 'Remove ' + manual + ' from Favorites', exact: true }).click();
  await favorite(a.page, manual).waitFor({ state: 'detached' });
  assert.equal(await main(a.page).evaluate((list) => list.contains(document.activeElement)), true);

  const desktopMenu = main(a.page).locator('.favorite-row').filter({ hasText: 'Desktop source' })
    .getByRole('button', { name: 'More actions' });
  await desktopMenu.focus();
  const oldControl = await desktopMenu.elementHandle();
  const synced = await call('owner-b', 'POST', { url: 'https://favorites-fixture.test/synced', name: 'Synced favorite' });
  assert.equal(synced.status, 200);
  await a.page.clock.fastForward(7_501);
  await favorite(a.page, 'Synced favorite').waitFor();
  assert.ok(await desktopMenu.evaluate((button, previous) => button !== previous && button === document.activeElement, oldControl));
  const saved = synced.data.links.find((item) => item.name === 'Synced favorite');
  assert.equal((await call('owner-b', 'DELETE', { id: saved.id })).status, 200);

  const browserTab = a.context.waitForEvent('page', { timeout: 5500 });
  await favorite(a.page, 'Desktop source').click({ modifiers: ['ControlOrMeta'] });
  const modifiedClick = await browserTab;
  await modifiedClick.waitForURL(first, { timeout: 5500 });
  assert.equal(await modifiedClick.evaluate(() => window.opener), null);
  assert.equal(await preview(a.page).getByRole('tab').count(), 0);
  await modifiedClick.close();

  const viewer = await client('viewer');
  await viewer.page.locator('#groups').getByText(agent.title, { exact: true }).waitFor();
  await viewer.page.goto(origin + '/favorites');
  await viewer.page.locator('#groups').getByText(agent.title, { exact: true }).waitFor();
  assert.equal(new URL(viewer.page.url()).pathname, '/agents');
  await viewer.page.locator('#modules').click();
  assert.equal(await popup(viewer.page).getByRole('button', { name: 'Favorites', exact: true }).count(), 0);
  await viewer.page.keyboard.press('Escape');
  await chat(viewer.page);
  await source(viewer.page, 'Desktop source').click({ button: 'right' });
  await popup(viewer.page).getByRole('button', { name: 'Copy link', exact: true }).waitFor();
  assert.equal(await popup(viewer.page).getByRole('button', { name: 'Add to Favorites' }).count(), 0);
  assert.equal((await call('viewer')).status, 403);

  await start({ locale: 'zh-CN' });
  await b.page.reload();
  await favorite(b.page, 'Mobile source').waitFor();
  assert.equal(new URL(b.page.url()).pathname, '/favorites');
  assert.equal(await favorite(b.page, manual).count(), 0);
  const downgraded = await a.context.request.post(origin + '/api/passkeys/access', {
    headers: { Origin: origin }, data: { id: 'owner-b', grant: { role: 'viewer', nodes: ['local'] } },
  });
  assert.equal(downgraded.status(), 200);
  await b.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await b.page.locator('#login').waitFor();
  assert.equal(await b.page.locator('.favorite-row').count(), 0);
  assert.equal(await main(b.page).isVisible(), false);
  assert.deepEqual(pageErrors, []);
});
