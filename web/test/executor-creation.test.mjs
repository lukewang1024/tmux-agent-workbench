import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';

const require = createRequire(import.meta.url);
let playwright;
if (process.platform !== 'android') try { playwright = require('playwright'); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

const direction = 'c5a27de3-936f-446e-9de1-797eaa1cfc10';
const session = '$2';
const ownerPane = { key: '1.2.3.4', pane: '%4', window: '@3', session, direction, directionExpert: true };
const executorPane = { key: '1.2.5.6', pane: '%6', window: '@5', session, direction, directionSubowner: true };
const owner = { id: 'owner', title: 'Fixture direction', kind: 'codex', state: 'idle', chat: true,
  session: 'Fixture direction', direction, pane: ownerPane, expert: true };
const executor = { ...owner, id: 'executor', title: 'Review', expert: false, pane: executorPane };

test('Add Agent waits for a usable conversation and opens the matching Executor or hook review',
  { skip: !playwright, timeout: 30_000 }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'wb-executor-creation-'));
    let gateway;
    t.after(async () => {
      try { await gateway?.close(); }
      finally { await rm(directory, { recursive: true, force: true }); }
    });
    const port = await new Promise((resolve, reject) => {
      const socket = createServer();
      socket.on('error', reject);
      socket.listen(0, '127.0.0.1', () => {
        const { port } = socket.address();
        socket.close((error) => error ? reject(error) : resolve(port));
      });
    });
    const origin = 'http://localhost:' + port;
    const local = { cleanup() {}, close() {}, request() { return {}; } };
    const previousLocale = process.env.LOCALE;
    process.env.LOCALE = 'en-US';
    try {
      gateway = await startServer({ local, localName: 'Fixture', store: new Store(directory), origin,
        listen: '127.0.0.1:' + port });
    } finally {
      if (previousLocale === undefined) delete process.env.LOCALE;
      else process.env.LOCALE = previousLocale;
    }
    const browser = await playwright.chromium.launch({
      ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
    });
    t.after(() => browser.close());

    for (const hookReview of [false, true]) {
      const context = await browser.newContext({
        viewport: hookReview ? { width: 390, height: 844 } : { width: 1440, height: 900 },
        serviceWorkers: 'block',
      });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(7000);
        let created = false;
        let ready = false;
        let writes = 0;
        let requestId;
        let release;
        const responseDelay = new Promise((resolve) => { release = resolve; });
        await page.route('**/api/**', async (route) => {
          const { pathname } = new URL(route.request().url());
          if (pathname === '/api/workspace') {
            const windows = [{ id: ownerPane.window, index: 1, panes: [ownerPane] }];
            if (created) windows.push({ id: executorPane.window, index: 2, panes: [executorPane] });
            const record = hookReview
              ? { ...executor, kind: 'trae', conversation: 'terminal', state: 'blocked', blockedReason: 'hook_review' }
              : executor;
            return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online',
              snapshotAvailable: true, directionSubdirectionCreation: true,
              agentSessionCreation: true, agentGoalCreation: true, sidebar: { directionLaunch: true },
              sessions: [{ id: session, title: owner.title, pane: ownerPane, windows }],
              agents: ready ? [owner, record] : [owner] }] } });
          }
          if (pathname === '/api/subdirections') {
            writes++;
            const { requestId: actualId, ...payload } = route.request().postDataJSON();
            assert.match(actualId, /^[0-9a-f-]{36}$/);
            if (requestId) assert.equal(actualId, requestId);
            requestId = actualId;
            assert.deepEqual(payload, { node: 'local', name: 'Review', message: 'Review',
              owner: { node: 'local', session, direction, agent: owner.id, pane: ownerPane.key } });
            if (!hookReview && writes === 1) return route.fulfill({ status: 409, json: { error: 'Creation failed' } });
            await responseDelay;
            created = true;
            return route.fulfill({ status: 201, json: { pane: hookReview ? null : executorPane, paneId: executorPane.pane } });
          }
          if (pathname === '/api/session') return route.continue();
          return route.fulfill({ json: {} });
        });
        await page.goto(origin);
        if (hookReview) {
          await page.locator('#new-agent').click();
          await page.locator('#sheet-body').getByRole('button', { name: 'Add to existing session', exact: true }).click();
          const target = page.locator('#sheet-body').getByRole('button', { name: 'Session · Select a session' });
          assert.equal(await target.textContent(), 'Select a session');
          assert.equal(await page.locator('#sheet-body').getByRole('button', { name: 'Add Agent', exact: true }).isDisabled(), true);
          await target.click();
          await page.locator('#picker-options').getByRole('button', { name: owner.title, exact: true }).click();
        } else {
          await page.locator('#groups').getByText(owner.title, { exact: true }).click();
          await page.locator('#new-agent').click();
          await page.locator('#sheet-body').getByRole('button', { name: 'Add to existing session', exact: true }).click();
          await page.locator('#sheet-body').getByRole('button', { name: 'Session · ' + owner.title }).waitFor();
          await page.keyboard.press('Escape');
          await page.locator('#detail-direction').click();
        }
        const sheet = page.locator('#sheet-body');
        await sheet.getByRole('button', { name: 'Add Agent', exact: true }).click();
        assert.equal(await page.locator('#sheet-title').textContent(), 'Add Agent');
        await sheet.getByRole('textbox', { name: 'What should this Agent work on?', exact: true }).fill('Review');
        const submit = sheet.getByRole('button', { name: 'Add Agent', exact: true });
        const progress = page.locator('.creation-progress:popover-open');
        if (!hookReview) {
          await submit.click();
          await sheet.getByRole('alert').getByText('Creation failed').waitFor();
          assert.equal(await progress.count(), 0);
          assert.equal(await sheet.getByRole('textbox', { name: 'What should this Agent work on?', exact: true }).inputValue(), 'Review');
        }
        const response = page.waitForResponse((response) => response.status() === 201
          && new URL(response.url()).pathname === '/api/subdirections');
        await submit.click();
        await progress.getByText('Starting Agent Review…').waitFor();
        assert.equal(await sheet.getByRole('textbox', { name: 'What should this Agent work on?', exact: true }).isDisabled(), true);
        release();
        await response;
        assert.equal(await progress.isVisible(), true);
        assert.equal(await page.locator('#link-panel .side-terminal').isVisible(), false);
        assert.notEqual(await page.locator('#detail-name').textContent(), 'Review');
        ready = true;
        if (hookReview) {
          await page.locator('#link-panel .side-terminal[data-target="local/1.2.5.6"]').waitFor();
        } else {
          await page.locator('#detail-name').getByText('Review', { exact: true }).waitFor();
          assert.equal(await page.locator('#chat').isVisible(), true);
        }
        await progress.waitFor({ state: 'hidden' });
        assert.equal(writes, hookReview ? 1 : 2);
      } finally {
        await context.close();
      }
    }
  });
