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
try { playwright = require('playwright'); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'wb-workspace-navigation-'));
  let gateway;
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await gateway?.close(); }
      finally { await rm(directory, { recursive: true, force: true }); }
    }
  });
  const probe = createServer();
  const port = await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close((error) => error ? reject(error) : resolve(port));
    });
  });
  const origin = 'http://localhost:' + port;
  const local = { cleanup() {}, close() {}, request() { return {}; } };
  const previousLocale = process.env.LOCALE;
  process.env.LOCALE = 'en-US';
  try {
    gateway = await startServer({ local, localName: 'Fixture', store: new Store(directory), origin, listen: '127.0.0.1:' + port });
  } finally {
    if (previousLocale === undefined) delete process.env.LOCALE;
    else process.env.LOCALE = previousLocale;
  }
  browser = await playwright.chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  return { origin, browser };
}

test('mobile Kanban skips empty lanes while state filters stay on the Agents toolbar',
  { skip: !playwright, timeout: 30_000 }, async (t) => {
    const { origin, browser } = await fixture(t);
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5500);
    let tasks = [
      { id: 10, state: 'blocked', title: 'Blocked card' },
      { id: 9, state: 'in-progress', title: 'Working card' },
      { id: 8, state: 'done', title: 'Done card' },
      { id: 7, state: 'review', title: 'Older review card' },
    ];
    const errors = [];
    const reads = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.route('**/api/**', async (route) => {
      const url = new URL(route.request().url());
      const state = url.searchParams.get('state');
      const before = Number(url.searchParams.get('before')) || Infinity;
      if (url.pathname === '/api/kanban') {
        reads.push({ state, before });
        const results = tasks.filter((task) => (!state || task.state === state) && task.id < before);
        return route.fulfill({ json: { tasks: results.slice(0, 3), next: results.length > 3 ? results[2].id : null } });
      }
      if (url.pathname === '/api/workspace') {
        const working = { id: 'work', title: 'Working agent', kind: 'codex', state: 'working',
          pane: { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4' } };
        return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online',
          snapshotAvailable: true, agents: [working] }] } });
      }
      if (url.pathname === '/api/session') return route.continue();
      return route.fulfill({ json: {} });
    });

    await page.goto(origin);
    await page.locator('#groups').getByText('Working agent', { exact: true }).waitFor();
    const filterSlot = page.locator('#workspace-actions #state-filter-slot');
    const filterTrigger = filterSlot.locator('#state-filter-trigger');
    if (await filterTrigger.isVisible()) await filterTrigger.tap();
    const filter = filterSlot.locator('[data-filter="working"]:visible');
    assert.equal(await filter.getAttribute('aria-pressed'), 'true');
    const filtered = page.waitForRequest((request) => new URL(request.url()).searchParams.get('hide') === 'working');
    await filter.tap();
    await filtered;
    assert.equal(await filter.getAttribute('aria-pressed'), 'false');
    if (await filterTrigger.getAttribute('aria-expanded') === 'true') await filterTrigger.tap();

    await page.locator('#modules').tap();
    const menu = page.locator('#sheet-body');
    assert.deepEqual(await menu.locator('.navigation-option').evaluateAll((rows) =>
      rows.map((row) => getComputedStyle(row).borderBottomWidth)), ['0px', '0px', '0px']);
    const gear = page.locator('#overlay .sheet-head #settings-trigger');
    await gear.waitFor();
    assert.equal(await page.locator('#overlay #close').isVisible(), false);
    assert.equal(await menu.locator('button').count(), 3);
    await page.touchscreen.tap(380, 800);
    await gear.waitFor({ state: 'hidden' });
    await page.locator('#modules').tap();
    await menu.locator('.sheet-row').nth(1).tap();

    const laneNames = () => page.locator('.kanban-lane:not([hidden])').evaluateAll((lanes) => lanes.map((lane) => lane.dataset.state));
    const activeLane = (state) => page.locator('.kanban-lane[data-state="' + state + '"]:not([inert]):not([hidden])');
    await activeLane('blocked').getByText('Blocked card').waitFor();
    assert.equal(await filterSlot.isVisible(), false);
    assert.deepEqual(await laneNames(), ['in-progress', 'blocked', 'review', 'done']);
    assert.deepEqual(reads.filter(({ state }) => state === 'review'), [{ state: 'review', before: 8 }]);
    const columns = page.locator('.kanban-columns');
    const dots = page.locator('.kanban-lane-navigation button:not([hidden])');
    const cdp = await context.newCDPSession(page);
    async function swipe(right) {
      const box = await columns.boundingBox();
      for (const [index, position] of [.12, .24, .4, .56, .73, .86].entries()) {
        const x = Math.round(box.x + box.width * (right ? position : 1 - position));
        const y = Math.round(box.y + box.height * .54);
        await cdp.send('Input.dispatchTouchEvent', { type: index ? 'touchMove' : 'touchStart', touchPoints: [{ x, y }] });
        await new Promise((resolve) => setTimeout(resolve, 35));
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
    await swipe(false);
    await activeLane('review').getByText('Older review card').waitFor();
    await dots.nth(2).and(page.locator('[aria-current="true"]')).waitFor();
    await columns.evaluate((el) => new Promise((resolve) => {
      if (Math.abs(el.scrollLeft - el.clientWidth * 2) < 1) return resolve();
      el.addEventListener('scrollend', resolve, { once: true });
    }));
    await dots.nth(1).tap();
    await activeLane('blocked').waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector('.kanban-columns');
      return Math.abs(el.scrollLeft - el.clientWidth) < 1;
    });
    await swipe(true);
    await activeLane('in-progress').getByText('Working card').waitFor();
    await dots.nth(0).and(page.locator('[aria-current="true"]')).waitFor();

    await page.locator('#modules').tap();
    assert.equal(await menu.locator('[data-filter]').count(), 0);
    await gear.tap();
    const showEmpty = page.locator('#kanban-empty-lanes');
    assert.equal(await showEmpty.isChecked(), false);
    await showEmpty.check();
    await page.locator('#settings-close').tap();
    assert.deepEqual(await laneNames(), ['backlog', 'todo', 'in-progress', 'blocked', 'review', 'done']);
    await activeLane('in-progress').waitFor();
    await page.reload();
    await activeLane('blocked').waitFor();
    assert.equal(await laneNames().then((lanes) => lanes.length), 6);

    tasks = [{ id: 7, state: 'review', title: 'Review only' }];
    await page.locator('#modules').tap();
    await gear.tap();
    await page.locator('#kanban-empty-lanes').uncheck();
    await page.locator('#settings-close').tap();
    await page.reload();
    await activeLane('review').getByText('Review only').waitFor();
    assert.deepEqual(await laneNames(), ['review']);
    tasks = [];
    await page.reload();
    await page.locator('.kanban-board-empty').waitFor();
    assert.deepEqual(await laneNames(), []);
    await page.locator('#modules').tap();
    await menu.getByRole('button', { name: 'Sessions', exact: true }).tap();
    assert.equal(await filterSlot.isVisible(), false);
    assert.deepEqual(errors, []);
  });

test('chat activity shows both lists and refresh inserts late history in recorded order',
  { skip: !playwright, timeout: 30_000 }, async (t) => {
    const { origin, browser } = await fixture(t);
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    const thread = '01944000-1111-7777-aaaa-555555555555';
    const agent = { id: 'agent-fixture', title: 'Office研发', kind: 'codex', state: 'working', chat: true, thread,
      confirmationThread: thread, pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
    const person = { title: 'Owner', thread };
    const confirmation = { id: 'fixture-confirmation', title: 'Check delivery', message: 'Can we proceed?', participants: [person] };
    const user = (id, text) => ({ id, role: 'user', text });
    let confirmations = [confirmation];
    let history = [user(40, 'Second input')];
    let resolvedReads = 0;
    let delayNextRead;
    const errors = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.addInitScript(({ thread }) => {
      const id = 'older-request';
      localStorage.setItem('workbench-chat-v1/delivery/' + id, JSON.stringify({
        id, key: 'local/thread/' + thread, text: 'Old local preview', match: 'Old local preview', state: 'sent', after: 10,
      }));
    }, { thread });
    await page.route('**/api/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/session') return route.continue();
      if (url.pathname === '/api/workspace') return route.fulfill({ json: { nodes: [
        { id: 'local', name: 'MacBook-Pro', state: 'online', snapshotAvailable: true, chatQueue: true,
          agents: [{ ...agent, confirmationCount: confirmations.length }] },
      ] } });
      if (url.pathname === '/api/chat-settings') {
        return route.fulfill({ json: { model: 'fixture-model', permission: { mode: 'yolo' } } });
      }
      if (url.pathname === '/api/history') return route.fulfill({ json: { messages: history, before: null } });
      if (url.pathname === '/api/chat-queue') return route.fulfill({ json: { thread, items: [{ text: 'Queued separately' }] } });
      if (url.pathname === '/api/confirmations') {
        if (route.request().method() === 'GET') {
          if (url.searchParams.get('resolved') === '1') resolvedReads++;
          const delay = delayNextRead;
          delayNextRead = undefined;
          if (delay) await delay;
          return route.fulfill({ json: { items: confirmations, next: null } });
        }
        const payload = route.request().postDataJSON();
        assert.equal(payload.id, confirmation.id);
        const resolution = { from: person, message: 'Proceed', awaitingDelivery: payload.retry ? [] : [person] };
        const item = { ...confirmation, resolution };
        confirmations = payload.retry ? [] : [item];
        return route.fulfill({ json: item });
      }
      return route.fulfill({ json: {} });
    });
    await page.goto(origin);
    const settings = page.locator('#overlay .sheet-head #settings-trigger');
    await page.locator('#modules').click();
    await settings.waitFor();
    assert.equal(await page.locator('#overlay #close').isVisible(), false);
    await page.mouse.click(1300, 150);
    await settings.waitFor({ state: 'hidden' });
    const agentTitle = page.locator('#groups .record-copy b').getByText(agent.title, { exact: true });
    await agentTitle.click();
    await page.locator('#messages').getByText('Second input').waitFor();
    const tooltip = page.locator('#workbench-tooltip:popover-open');
    const activityTrigger = page.locator('#chat-activity');
    await page.locator('#chat-permission-label').getByText('YOLO', { exact: true }).waitFor();
    for (const label of [page.locator('.group-name').getByText('MacBook-Pro', { exact: true }),
      agentTitle, page.locator('#chat-status'), page.locator('#chat-permission')]) {
      await label.hover();
      await page.waitForTimeout(180);
      assert.equal(await tooltip.count(), 0, await label.innerText());
    }
    await agentTitle.evaluate((element) => { element.style.maxInlineSize = '20px'; });
    await agentTitle.hover();
    await tooltip.getByText(agent.title, { exact: true }).waitFor();
    await agentTitle.evaluate((element) => { element.style.removeProperty('max-inline-size'); });
    await activityTrigger.hover();
    await tooltip.getByText(/^Conversation activity/).waitFor();
    assert.equal(await page.locator('#outgoing-messages').isVisible(), false);
    history = [user(20, 'Authoritative text that includes Old local preview'), ...history, { id: 50, role: 'assistant', text: 'Response' }];
    await page.locator('[data-history-id="50"]').waitFor();
    assert.deepEqual(await page.locator('#messages > [data-history-id]').evaluateAll((rows) => rows.map((el) => el.dataset.historyId)),
      ['20', '40', '50']);

    await activityTrigger.click();
    assert.equal(await page.locator('#overlay #close').isVisible(), true);
    assert.equal(await settings.isVisible(), false);
    const activity = page.locator('.chat-activity-panel');
    const pending = activity.locator('.confirmation-board');
    const queue = activity.locator('.chat-queue-panel');
    const isConfirmationRead = (request) => request.method() === 'GET' && new URL(request.url()).pathname === '/api/confirmations';
    async function reopenWhileRefreshing(cached) {
      await page.keyboard.press('Escape');
      await activity.waitFor({ state: 'hidden' });
      const started = page.waitForRequest(isConfirmationRead);
      const refreshed = page.waitForResponse((response) => isConfirmationRead(response.request()));
      let resume;
      delayNextRead = new Promise((resolve) => { resume = resolve; });
      try {
        await activityTrigger.click();
        await started;
        assert.equal(await cached.isVisible(), true);
        assert.equal(await pending.getByText('Loading confirmations…').isVisible(), false);
      } finally { resume(); }
      await refreshed;
    }
    const card = pending.getByText(confirmation.title);
    await card.waitFor();
    await reopenWhileRefreshing(card);
    await card.click();
    await queue.getByText('Queued separately').waitFor();
    assert.equal(await activity.locator('.chat-activity-heading').count(), 2);
    assert.equal(await activity.getByRole('button', { name: 'Resolved' }).count(), 0);
    await pending.getByRole('textbox').fill('Proceed');
    await pending.getByRole('button', { name: 'Submit answer' }).click();
    const refreshed = page.waitForResponse((response) => isConfirmationRead(response.request()) && !confirmations.length);
    await pending.getByRole('button', { name: 'Retry delivery' }).click();
    const empty = pending.getByText('Nothing needs confirmation.');
    await empty.waitFor();
    await refreshed;
    await reopenWhileRefreshing(empty);
    assert.equal(await queue.getByText('Queued separately').isVisible(), true);
    assert.equal(resolvedReads, 0);
    await page.keyboard.press('Escape');
    history = [...history, user(60, 'Third input'), user(70, 'Latest input'),
      { id: 80, role: 'assistant', text: 'Recent answer\n\n'.repeat(55) }];
    const scroller = page.locator('#history');
    const previous = page.getByRole('button', { name: 'Previous user message' });
    const bottom = page.getByRole('button', { name: 'Scroll to bottom' });
    await page.locator('[data-history-id="80"]').waitFor();
    await previous.waitFor();
    assert.equal(await page.locator('.detail-bar .chat-scroll-button').count(), 0);
    assert.equal(await previous.evaluate((element) => getComputedStyle(element).position), 'absolute');
    assert.equal(await bottom.isVisible(), false);
    const position = () => scroller.evaluate((element) => element.scrollTop);
    const end = await position();
    await previous.click();
    await bottom.waitFor();
    const latest = await position();
    assert.ok(latest < end);
    await previous.click();
    assert.ok(await position() < latest);
    await bottom.click();
    await bottom.waitFor({ state: 'hidden' });
    assert.ok(Math.abs(await position() - end) < 2);

    const distanceToTop = (id) => scroller.evaluate((element, id) =>
      element.querySelector('[data-history-id="' + id + '"]').getBoundingClientRect().top - element.getBoundingClientRect().top, id);
    await scroller.evaluate((element) => {
      const row = element.querySelector('[data-history-id="70"]').getBoundingClientRect();
      element.scrollTop += row.top - element.getBoundingClientRect().top + row.height / 2;
    });
    const partiallyVisible = page.locator('[data-history-id="70"]');
    const beforeJump = await distanceToTop(70);
    assert.ok(beforeJump < 0 && beforeJump + (await partiallyVisible.boundingBox()).height > 0);
    await previous.click();
    assert.ok(Math.abs(await distanceToTop(60) - 8) < 2);
    assert.deepEqual(errors, []);
  });
