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
const message = 'Message actions fixture\n\n[Desktop source](' + first + ')\n\n[Mobile source](' + second + ')';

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
  const local = { close() {}, cleanup() {}, request(method) {
    if (method === 'catalog') return { snapshotAvailable: true, agents: [agent], sessions: [] };
    if (method === 'history') return { thread: agent.thread, before: null, latest: 1, messages: [
      { id: 1, role: 'assistant', text: message, time: '2026-11-01T12:00:00Z' },
    ] };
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
  const call = async (id, method = 'GET', data, requestOrigin = origin) => {
    const headers = { Origin: requestOrigin, ...(id && { Cookie: cookies[id] }),
      ...(data && { 'Content-Type': 'application/json' }) };
    const response = await fetch(origin + '/api/favorites', { method, headers, ...(data && { body: JSON.stringify(data) }) });
    return { status: response.status, cache: response.headers.get('cache-control'), data: await response.json() };
  };
  return { origin, directory, cookies, start, call };
}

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
    page.on('pageerror', (error) => pageErrors.push(error));
    page.setDefaultTimeout(5500);
    await page.goto(origin + '/agents');
    return { page, context };
  }
  const a = await client('owner-a', { viewport: { width: 1440, height: 900 } });
  const b = await client('owner-b', { viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true });
  const popup = (page) => page.locator('#overlay');
  const entry = (page) => page.getByRole('button', { name: 'Favorites', exact: true });
  const open = (page) => entry(page).click();
  const close = (page) => popup(page).getByRole('button', { name: 'Close dialog', exact: true }).click();
  const favorite = (page, name) => popup(page).getByRole('link', { name, exact: true });
  const chat = (page) => page.locator('#groups').getByText(agent.title, { exact: true }).click();
  const source = (page, label) => page.locator('#messages').getByRole('link', { name: label, exact: true });

  await chat(a.page);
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

  const reads = [];
  a.page.on('request', (request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/favorites') reads.push(request);
  });
  await a.page.clock.install();
  await open(a.page);
  await favorite(a.page, 'Desktop source').waitFor();
  await open(b.page);
  await favorite(b.page, 'Desktop source').waitFor();
  await popup(b.page).getByRole('button', { name: 'Add link', exact: true }).click();
  const manual = 'Long favorite ' + 'x'.repeat(120);
  await popup(b.page).getByLabel('Link URL').fill('https://favorites-fixture.test/manual');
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
  await save.click();
  await favorite(b.page, manual).waitFor();
  assert.equal(external.length, 1);
  assert.ok(await popup(b.page).locator('.favorites-panel').evaluate((panel) =>
    panel.scrollWidth <= panel.clientWidth && panel.getBoundingClientRect().right <= innerWidth));
  await a.page.clock.fastForward(7_501);
  await favorite(a.page, manual).waitFor();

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
  await popup(a.page).getByRole('button', { name: 'Retry loading favorites' }).click();
  await popup(a.page).getByRole('button', { name: 'Retry loading favorites' }).waitFor({ state: 'hidden' });

  const externalTab = a.page.waitForEvent('popup');
  await favorite(a.page, 'Desktop source').click();
  const destination = await externalTab;
  await destination.waitForLoadState();
  assert.equal(destination.url(), first);
  await destination.close();
  assert.equal(external.length, 2);
  await popup(a.page).waitFor({ state: 'hidden' });
  const afterClose = reads.length;
  await a.page.clock.fastForward(15_001);
  assert.equal(reads.length, afterClose);

  await close(b.page);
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
  assert.equal(external.length, 2);

  await open(a.page);
  await favorite(a.page, 'Mobile source').waitFor();
  await popup(a.page).getByRole('button', { name: 'Remove ' + manual + ' from Favorites', exact: true }).click();
  await favorite(a.page, manual).waitFor({ state: 'detached' });
  const viewer = await client('viewer');
  await viewer.page.locator('#groups').getByText(agent.title, { exact: true }).waitFor();
  assert.equal(await entry(viewer.page).isVisible(), false);
  await chat(viewer.page);
  await source(viewer.page, 'Desktop source').click({ button: 'right' });
  await popup(viewer.page).getByRole('button', { name: 'Copy link', exact: true }).waitFor();
  assert.equal(await popup(viewer.page).getByRole('button', { name: 'Add to Favorites' }).count(), 0);
  assert.equal((await call('viewer')).status, 403);

  await start({ locale: 'zh-CN' });
  await b.page.reload();
  await b.page.locator('#back').click();
  await b.page.getByRole('button', { name: '收藏', exact: true }).click();
  await favorite(b.page, 'Mobile source').waitFor();
  assert.equal(await favorite(b.page, manual).count(), 0);
  const downgraded = await a.context.request.post(origin + '/api/passkeys/access', {
    headers: { Origin: origin }, data: { id: 'owner-b', grant: { role: 'viewer', nodes: ['local'] } },
  });
  assert.equal(downgraded.status(), 200);
  await b.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await b.page.locator('#login').waitFor();
  assert.equal(await b.page.locator('.favorite-row').count(), 0);
  assert.equal(await b.page.locator('#favorites-trigger').isVisible(), false);
  assert.deepEqual(pageErrors, []);
});
