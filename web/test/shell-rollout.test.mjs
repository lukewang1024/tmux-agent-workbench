import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';

const require = createRequire(import.meta.url);
let chromium;
if (process.platform !== 'android') try { ({ chromium } = require('playwright')); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

const appVersion = (page) => page.evaluate(() => (
  new URL(document.querySelector('script[type=module]').src).searchParams.get('v')
));

const updateWorker = (page) => page.evaluate(async () => {
  const registration = await navigator.serviceWorker.ready;
  const state = new Promise((resolve) => registration.addEventListener('updatefound', () => {
    const worker = registration.installing;
    worker.addEventListener('statechange', () => {
      if (['activated', 'redundant'].includes(worker.state)) resolve(worker.state);
    });
  }, { once: true }));
  await registration.update();
  return state;
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'wb-shell-rollout-'));
  const gateways = [];
  let proxy;
  let browser;
  t.after(async () => {
    try {
      await browser?.close();
      if (proxy) await new Promise((resolve) => { proxy.close(resolve); proxy.closeAllConnections(); });
      await Promise.all(gateways.map((gateway) => gateway.close()));
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const local = { cleanup() {}, close() {}, request: () => ({}) };
  const start = async (appName) => {
    const gateway = await startServer({ local, localName: 'Fixture', appName,
      store: new Store(join(directory, appName)), origin: 'http://localhost', listen: '127.0.0.1:0' });
    gateways.push(gateway);
    const port = gateway.address.port;
    const response = await fetch('http://127.0.0.1:' + port + '/');
    assert.equal(response.status, 200);
    await response.body.cancel();
    const version = response.headers.get('x-workbench-asset-version');
    assert.match(version, /^[a-f0-9]{16}$/);
    return { port, version };
  };
  const initial = await start('Initial shell');
  const updated = await start('Updated shell');
  assert.notEqual(initial.version, updated.version);

  const rollout = { document: initial, worker: initial, assets: initial, legacyEntry: null,
    legacyDocument: false, navigations: 0 };
  proxy = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const navigation = req.headers['sec-fetch-mode'] === 'navigate';
    if (navigation) rollout.navigations++;
    const legacyDocument = navigation && rollout.legacyDocument;
    const legacy = rollout.legacyEntry?.(url.pathname, rollout.navigations);
    const target = legacyDocument || legacy ? initial : url.pathname === '/sw.js' ? rollout.worker
      : req.headers.accept?.includes('text/html') ? rollout.document : rollout.assets;
    // A production gateway predating version checks can return old bytes with HTTP 200.
    const upstream = request({ host: '127.0.0.1', port: target.port, method: req.method,
      path: legacy ? url.pathname : req.url,
      headers: { ...req.headers, host: 'localhost' } }, (response) => {
      if (legacyDocument) {
        // Simulate an HTML response that was generated before either recovery path existed.
        delete response.headers['content-length'];
        response.setEncoding('utf8');
        let body = '';
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => {
          res.writeHead(response.statusCode, response.headers);
          res.end(body.replace(/<script>[\s\S]*?<\/script>/, '')
            .replace(/<dialog id="shell-recovery"[\s\S]*?<\/dialog>/, '')
            .replace(' id="workbench-entry"', '').replace(/ integrity="sha256-[^"]+"/, ''));
        });
        return;
      }
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const origin = 'http://localhost:' + proxy.address().port;

  browser = await chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  return { initial, updated, rollout, origin, browser };
}

test('a mixed rollout keeps installed desktop and mobile shells usable until the new shell is complete', {
  skip: !chromium, timeout: 45_000,
}, async (t) => {
  const { initial, updated, rollout, origin, browser } = await fixture(t);
  const before = initial.version;
  const after = updated.version;
  const agent = { id: 'alpha', title: 'Fixture Alpha', kind: 'claude', state: 'idle', chat: true, conversation: 'terminal',
    thread: '11111111-2222-4333-8444-555555555555', pane: { key: '1.2.3.4', session: '$1', window: '@2' } };

  for (const mobile of [false, true]) {
    rollout.document = rollout.worker = rollout.assets = initial;
    const context = await browser.newContext({ viewport: { width: mobile ? 390 : 1440, height: 844 },
      isMobile: mobile, hasTouch: mobile });
    try {
      await context.route('**/api/workspace', (route) => route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent],
      }] } }));
      await context.route('**/api/history**', (route) => route.fulfill({ json: { messages: [], stopped: [], before: null } }));
      const errors = [];
      const openAgents = async () => {
        const page = await context.newPage();
        page.setDefaultTimeout(8500);
        page.on('pageerror', (error) => errors.push(error));
        await page.goto(origin + '/agents');
        await page.locator('#groups').getByText(agent.title, { exact: true }).waitFor();
        return page;
      };
      const page = await openAgents();
      await page.waitForFunction(() => navigator.serviceWorker.controller);
      assert.equal(await appVersion(page), before);
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      const draft = page.locator('#chat-input');
      await draft.fill('Keep this draft');
      const chatUrl = page.url();
      const timeOrigin = await page.evaluate(() => performance.timeOrigin);

      rollout.document = rollout.worker = updated;
      assert.equal(await updateWorker(page), 'redundant');
      assert.deepEqual(await page.evaluate(() => caches.keys()), ['workbench-shell-' + before]);
      // Serve the installed worker script while opening a new tab with mixed shell assets.
      rollout.worker = initial;
      const mixed = await openAgents();
      assert.equal(await appVersion(mixed), before);
      await mixed.close();

      rollout.worker = rollout.assets = updated;
      assert.equal(await updateWorker(page), 'activated');
      await page.waitForFunction(() => document.querySelector('#navigation-update-badge')?.hidden === false);
      assert.equal(await page.evaluate(() => performance.timeOrigin), timeOrigin);
      assert.equal(await draft.inputValue(), 'Keep this draft');
      assert.equal(page.url(), chatUrl);
      assert.equal(await page.locator('#connection-overlay').isVisible(), false);
      const priorModule = await page.evaluate(async (version) => (await (await fetch('/app.js?v=' + version)).text())
        .includes("const appVersion = '" + version + "'"), before);
      assert.equal(priorModule, true);

      const latest = await openAgents();
      assert.equal(await appVersion(latest), after);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

test('fresh desktop and mobile tabs retry a transient mismatch once and offer recovery for a sustained mismatch', {
  skip: !chromium, timeout: 45_000,
}, async (t) => {
  const { initial, updated, rollout, origin, browser } = await fixture(t);
  rollout.document = rollout.worker = rollout.assets = updated;
  const conflict = await fetch(origin + '/dom.js?v=' + initial.version);
  assert.equal(conflict.status, 409);
  await conflict.body.cancel();

  for (const mobile of [false, true]) {
    for (const scenario of ['first-visit', 'browser-only', 'browser-sign-in', 'legacy-document']) {
      rollout.navigations = 0;
      const signIn = scenario === 'browser-sign-in';
      const legacyDocument = scenario === 'legacy-document';
      const entry = signIn ? '/browser-sign-in.js' : '/app.js';
      const pagePath = signIn ? '/browser-sign-in#ticket=fixture-ticket' : '/agents?source=fixture';
      rollout.legacyEntry = (path, attempt) => !legacyDocument && path === entry && (signIn || attempt === 1);
      rollout.legacyDocument = legacyDocument;
      const context = await browser.newContext({ viewport: { width: mobile ? 390 : 1440, height: 844 },
        isMobile: mobile, hasTouch: mobile, serviceWorkers: scenario === 'first-visit' ? 'allow' : 'block' });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(8500);
        const requests = [];
        let oldEntry;
        page.on('response', (response) => {
          const url = new URL(response.url());
          if (url.pathname === entry && (legacyDocument ? url.searchParams.get('v') === initial.version
            : response.headers()['x-workbench-asset-version'] === initial.version)) oldEntry = response.status();
        });
        await page.route('**/api/auth/login/options', (route) => {
          requests.push(route.request().postDataJSON());
          return route.fulfill({ status: 400, json: { error: 'Fixture sign-in check' } });
        });
        await page.goto(origin + pagePath, { waitUntil: 'commit' });
        if (signIn || legacyDocument) {
          const recovery = page.locator('#shell-recovery');
          await recovery.waitFor();
          assert.equal(await recovery.evaluate((dialog) => dialog.matches(':modal')), true);
          const retry = recovery.getByRole('button');
          assert.equal(await retry.evaluate((button) => button === document.activeElement), true);
          await page.keyboard.press('Escape');
          assert.equal(await recovery.isVisible(), true);
          assert.equal(page.url(), origin + pagePath);
          assert.equal(rollout.navigations, 2);
          assert.deepEqual(requests, []);
          rollout.legacyEntry = null;
          rollout.legacyDocument = false;
          await retry.click();
        }
        if (signIn) {
          await page.bringToFront();
          await page.locator('#sign-in-error').filter({ hasText: 'Fixture sign-in check' }).waitFor();
          assert.deepEqual(requests.map(({ browserTicket }) => browserTicket), ['fixture-ticket']);
          assert.equal(page.url(), origin + '/browser-sign-in');
        } else {
          await page.waitForFunction(() => document.querySelector('#app')?.dataset.route === 'agents');
          assert.equal(new URL(page.url()).searchParams.get('source'), 'fixture');
        }
        assert.equal(oldEntry, 200);
        assert.equal(rollout.navigations, signIn || legacyDocument ? 3 : 2);
        assert.equal(await appVersion(page), updated.version);
        assert.equal(await page.evaluate(() => sessionStorage.getItem('workbench-shell-retry')), null);
        const started = await page.evaluate(() => performance.timeOrigin);
        await page.evaluate(() => window.dispatchEvent(new ErrorEvent('error', { filename: location.origin + '/app.js' })));
        assert.equal(await page.evaluate(() => performance.timeOrigin), started);
        assert.equal(await page.locator('#shell-recovery').isVisible(), false);
      } finally { await context.close(); }
    }
  }
});
