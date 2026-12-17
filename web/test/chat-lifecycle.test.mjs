import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { ChatSession } from '../public/chat-session.js';
import { ChatState } from '../public/chat-state.js';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';

const require = createRequire(import.meta.url);
let chromium;
if (process.platform !== 'android') try { ({ chromium } = require('playwright')); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

function browserTest(name, options, callback) {
  test(name, { ...options, skip: options.skip ?? (!chromium && 'Playwright is unavailable on this platform') }, callback);
}

const agent = (id, thread, extra = {}) => ({
  id, title: id.toUpperCase(), kind: 'claude', thread, state: 'idle', chat: true, conversation: 'terminal',
  pane: { key: id === 'alpha' ? '1.2.3.4' : '1.2.5.6', session: '$1', window: '@2' },
  ...extra,
});
const models = ['current', 'late', 'replacement', 'next'].map((id) => ({ id, label: id, efforts: [] }));
const permissions = [{ id: 'default', mode: 'default', label: 'Provider default' }, { id: 'plan', mode: 'plan', label: 'Plan' }];
const prompt = '/api/prompt';
const command = '/api/chat-command';
const model = '/api/chat-settings';
const permission = '/api/chat-permission';

test('chat operations keep their target through view changes, trusted aliases and account reset', () => {
  const session = new ChatSession();
  const target = { node: 'local', agent: 'alpha', pane: '1.2.3.4', thread: 'alias' };
  const first = session.select('local/thread/alias', target);
  assert.equal(session.select(first.key, { ...target }), first);
  const pending = session.begin(first);
  assert.equal(session.select('', null), null);
  assert.equal(session.transcript, null);
  assert.equal(session.owns(pending), true);
  const moved = session.select(first.key, { ...target, pane: '1.2.5.6' });
  assert.notEqual(moved.transcript, first.transcript);
  assert.equal(session.isCurrent(pending), false);
  assert.equal(session.begin(moved), null);
  const real = { ...target, thread: 'real' };
  session.promote(first.key, 'local/thread/real', { ...real, pane: moved.target.pane }, 'alias');
  assert.equal(pending.target, target);
  session.promote(first.key, 'local/thread/real', real, 'alias');
  const promoted = session.select('local/thread/real', real);
  assert.equal(session.isCurrent(pending), true);
  session.reset();
  const next = session.begin(session.select(promoted.key, real));
  assert.equal(session.owns(pending), false);
  assert.equal(session.finish(pending), false);
  assert.equal(session.isCurrent(next), true);
  assert.equal(session.busy, true);
});

test('settings receipts only consume the queued fields they captured, including across promotion', () => {
  const state = new ChatState(() => undefined);
  state.queueSettings('temporary', { model: 'current', effort: 'max' });
  state.queueSettings('temporary', { permission: 'default' });
  const { pendingVersion } = state.settings('temporary');
  state.queueSettings('permanent', { permission: 'plan' });
  state.promote('temporary', 'permanent');
  state.applySettings('permanent', { model: 'current', effort: 'max', permission: 'default' }, pendingVersion);
  assert.equal(state.settings('permanent').pending.model, undefined);
  assert.equal(state.settings('permanent').pending.permission, 'plan');

  const empty = state.settings('empty').pendingVersion;
  state.queueSettings('empty', { model: 'next' });
  state.applySettings('empty', { model: 'current' }, empty);
  assert.equal(state.settings('empty').pending.model, 'next');
});

async function fixture(t, mobile, initialAgents) {
  const directory = await mkdtemp(join(tmpdir(), 'wb-chat-lifecycle-'));
  const requests = [];
  const deferred = [];
  let gateway;
  let browser;
  let scenario = { agents: initialAgents, authenticated: true, modelForThread: () => 'current' };
  t.after(async () => {
    for (const { reply } of deferred) reply.resolve({ json: {} });
    try { await browser?.close(); }
    finally {
      try { await gateway?.close(); }
      finally { await rm(directory, { recursive: true, force: true }); }
    }
  });
  const local = { cleanup() {}, close() {}, request() { return {}; } };
  const previousLocale = process.env.LOCALE;
  process.env.LOCALE = 'en-US';
  try {
    gateway = await startServer({ local, localName: 'Fixture', store: new Store(directory),
      origin: 'http://localhost', listen: '127.0.0.1:0' });
  } finally {
    if (previousLocale === undefined) delete process.env.LOCALE;
    else process.env.LOCALE = previousLocale;
  }
  browser = await chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
  });
  page.setDefaultTimeout(8500);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === '/api/session') return route.fulfill({ json: { authenticated: scenario.authenticated, loopback: true } });
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [
      { id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: scenario.chatInputReadiness, agents: scenario.agents },
    ] } });
    if (pathname === '/api/history') return route.fulfill({ json: { messages: scenario.messages || [], stopped: [], before: null } });
    if (pathname === '/api/chat-capabilities') return route.fulfill({ json: { profiles: permissions } });
    if (pathname === '/api/chat-commands') return route.fulfill({ json: { suggestions: [] } });
    if (pathname === model && request.method() === 'GET') {
      const body = { model: scenario.modelForThread(searchParams.get('thread')), models, permission: permissions[0] };
      if (searchParams.has('summary')) {
        if (scenario.holdSummary) await scenario.holdSummary.promise;
        if (scenario.summaryError) return route.fulfill({ status: 409, json: { error: scenario.summaryError } });
        body.inputReady = true;
      }
      return route.fulfill({ json: body });
    }
    if (![prompt, command, model, permission].includes(pathname)) return route.fulfill({ json: {} });
    const body = request.postDataJSON();
    requests.push({ pathname, body });
    const pending = deferred.find((item) => item.path === pathname && !item.used);
    if (!pending) return route.fulfill({ json: { submittedAt: Date.now() } });
    pending.used = true;
    pending.start.resolve(body);
    await route.fulfill(await pending.reply.promise);
  });
  await page.goto('http://127.0.0.1:' + gateway.address.port + '/agents');
  const groups = page.locator('#groups');
  const send = page.locator('#send');
  const input = page.locator('#chat-input');
  return {
    page, requests, send, input,
    update(fields) { scenario = { ...scenario, ...fields }; },
    hold(path) {
      const pending = { path, start: Promise.withResolvers(), reply: Promise.withResolvers() };
      deferred.push(pending);
      return {
        started: pending.start.promise,
        resolve(json = { submittedAt: Date.now() }, status = 200) { pending.reply.resolve({ json, status }); },
      };
    },
    async open(title) {
      const mobileDetail = page.locator('#workspace[data-module="agents"][data-mobile-view="detail"]');
      if (mobile && await mobileDetail.isVisible()) await page.locator('#back').click();
      await groups.getByText(title, { exact: true }).click();
      await page.locator('#detail-name').getByText(title, { exact: true }).waitFor();
    },
    async writable() {
      await page.waitForFunction(() => !document.querySelector('#send').disabled);
    },
    async typeAndSend(text) {
      await input.fill(text);
      await send.click();
    },
    duplicate() {
      return page.locator('#chat-form').evaluate((form) => {
        form.requestSubmit();
        form.requestSubmit();
      });
    },
    pendingSettings(thread) {
      return page.evaluate((key) => JSON.parse(localStorage.getItem(key)), 'workbench-chat-v1/settings/local/thread/' + thread);
    },
    async changeSetting(trigger, option) {
      await page.locator(trigger).click();
      const form = page.locator('#sheet-body form');
      await form.locator('.picker-button').first().click();
      await page.locator('#picker-options').getByRole('button', { name: option, exact: true }).click();
      await form.locator('button[type="submit"]').click();
    },
  };
}

for (const mobile of [false, true]) {
  const viewport = mobile ? 'mobile' : 'desktop';
  browserTest(viewport + ' serializes a conversation and lets another send while its prompt is still pending', { timeout: 30_000 }, async (t) => {
    const a = agent('alpha', 'thread-a');
    const b = agent('beta', 'thread-b', { chatFeatures: { commands: true } });
    const chat = await fixture(t, mobile, [a, b]);
    const { page, input, send, requests } = chat;
    const pendingA = chat.hold(prompt);
    const betaPrompt = chat.hold(prompt);
    const betaCommand = chat.hold(command);
    await chat.open('ALPHA');
    await chat.typeAndSend('Alpha text');
    assert.equal((await pendingA.started).agent, 'alpha');
    await chat.duplicate();
    await chat.open('BETA');
    await chat.writable();
    await chat.typeAndSend('Beta text');
    assert.equal((await betaPrompt.started).agent, 'beta');
    await chat.duplicate();
    betaPrompt.resolve();
    await chat.writable();
    await chat.typeAndSend('/status beta');
    assert.equal((await betaCommand.started).agent, 'beta');
    await chat.duplicate();
    pendingA.resolve({ error: 'Alpha failed' }, 409);
    await chat.open('ALPHA');
    await page.locator('#notification-title').getByText('Alpha failed', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), 'Alpha text');
    await chat.open('BETA');
    assert.equal(await send.isDisabled(), true);
    assert.equal(await input.inputValue(), '/status beta');
    betaCommand.resolve({ output: 'Beta command result' });
    await page.locator('#command-result-text').getByText('Beta command result', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), '');
    assert.deepEqual(requests.map(({ pathname, body }) => [pathname, body.agent]),
      [[prompt, 'alpha'], [prompt, 'beta'], [command, 'beta']]);
  });

  browserTest(viewport + ' discards a prior thread’s model response and preserves newer queued settings', { timeout: 30_000 }, async (t) => {
    const a = agent('alpha', 'old-thread', { chatFeatures: { model: true } });
    const chat = await fixture(t, mobile, [a]);
    const { page, send } = chat;
    const oldSave = chat.hold(model);
    await chat.open('ALPHA');
    const badge = page.locator('#chat-settings-label');
    await badge.getByText('current', { exact: true }).waitFor();
    await chat.changeSetting('#chat-settings', 'late');
    assert.equal((await oldSave.started).thread, 'old-thread');
    chat.update({
      agents: [{ ...a, thread: 'new-thread', state: 'working' }],
      modelForThread: (thread) => thread === 'new-thread' ? 'replacement' : 'current',
    });
    await badge.getByText('replacement', { exact: true }).waitFor();
    assert.equal(await send.isDisabled(), true);
    await chat.changeSetting('#chat-settings', 'next');
    assert.equal((await chat.pendingSettings('new-thread')).model, 'next');

    const holdSummary = Promise.withResolvers();
    chat.update({ holdSummary });
    try {
      await page.locator('#chat-settings-label').evaluate((badge) => {
        badge.dataset.lateModel = 'false';
        new MutationObserver(() => {
          if (badge.textContent === 'late') badge.dataset.lateModel = 'true';
        }).observe(badge, { childList: true, subtree: true, characterData: true });
      });
      oldSave.resolve({ model: 'late' });
      chat.update({ agents: [{ ...a, thread: 'new-thread' }] });
      await chat.writable();
      assert.equal(await badge.textContent(), 'replacement');
      assert.equal(await badge.getAttribute('data-late-model'), 'false');
      assert.equal((await chat.pendingSettings('new-thread')).model, 'next');
    } finally { holdSummary.resolve(); }
  });

  browserTest(viewport + ' protects a replacement pane’s queued permission from an old receipt', { timeout: 30_000 }, async (t) => {
    const a = agent('alpha', 'same-thread', { chatFeatures: { permission: true } });
    const chat = await fixture(t, mobile, [a]);
    const { page, send } = chat;
    const oldSave = chat.hold(permission);
    await chat.open('ALPHA');
    await chat.changeSetting('#chat-permission', 'Plan');
    const oldTarget = await oldSave.started;
    const replacement = { ...a, state: 'working', pane: { ...a.pane, key: '1.2.7.8' } };
    assert.notEqual(oldTarget.pane, replacement.pane.key);
    chat.update({ agents: [replacement] });
    await page.locator('#chat').waitFor({ state: 'hidden' });
    await chat.open('ALPHA');
    assert.equal(await send.isDisabled(), true);
    await chat.changeSetting('#chat-permission', 'Plan');
    assert.equal((await chat.pendingSettings('same-thread')).permission, 'plan');
    oldSave.resolve({});
    chat.update({ agents: [{ ...replacement, state: 'idle' }] });
    await chat.writable();
    assert.equal((await chat.pendingSettings('same-thread')).permission, 'plan');
  });

  browserTest(viewport + ' migrates a pending delivery with a temporary conversation key', { timeout: 30_000 }, async (t) => {
    const a = agent('alpha', null);
    const chat = await fixture(t, mobile, [a]);
    const { page, input, send } = chat;
    const pending = chat.hold(prompt);
    await chat.open('ALPHA');
    await chat.typeAndSend('Draft to keep');
    const original = await pending.started;
    assert.equal(original.thread, null);
    chat.update({ agents: [{ ...a, thread: 'permanent' }] });
    await page.locator('#chat-input[data-thread="local/thread/permanent"]').waitFor();
    assert.equal(await send.isDisabled(), true);
    await page.locator('#outgoing-messages [data-delivery-state="sending"]').getByText('Draft to keep').waitFor();
    await chat.duplicate();
    pending.resolve({ error: 'Try again' }, 409);
    await page.locator('#notification-title').getByText('Try again', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), 'Draft to keep');
    const retry = chat.hold(prompt);
    await page.locator('#notification-action').click();
    const request = await retry.started;
    assert.equal(request.thread, 'permanent');
    assert.equal(request.requestId, original.requestId);
    retry.resolve();
    await page.locator('#outgoing-messages [data-delivery-state="sent"]').getByText('Draft to keep').waitFor();
  });

  browserTest(viewport + ' drops a late response across account reset while a new delivery is in flight', { timeout: 30_000 }, async (t) => {
    const chat = await fixture(t, mobile, [agent('alpha', 'thread')]);
    const { page, input, send } = chat;
    const old = chat.hold(prompt);
    await chat.open('ALPHA');
    await chat.typeAndSend('Previous account text');
    await old.started;
    chat.update({ authenticated: false });
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.locator('#login').waitFor();
    assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('workbench-chat-v1/'))), []);

    chat.update({ authenticated: true });
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await chat.open('ALPHA');
    assert.equal(await input.inputValue(), '');
    const fresh = chat.hold(prompt);
    await chat.typeAndSend('New account text');
    const request = await fresh.started;
    old.resolve({ error: 'Late error' }, 409);
    assert.equal(await send.isDisabled(), true);
    fresh.resolve();
    await page.locator('#outgoing-messages [data-delivery-state="sent"]').getByText('New account text').waitFor();
    const deliveries = await page.evaluate(() =>
      Object.keys(localStorage).filter((key) => key.startsWith('workbench-chat-v1/delivery/')));
    assert.deepEqual(deliveries, ['workbench-chat-v1/delivery/' + request.requestId]);
    assert.equal(await page.getByText('Late error', { exact: true }).count(), 0);
  });
}

browserTest('shows conversation status errors and preserves the draft on retry', { timeout: 30_000 }, async (t) => {
  const chat = await fixture(t, false, [agent('alpha', 'thread')]);
  chat.update({ chatInputReadiness: true, summaryError: 'The Agent is no longer running.' });
  await chat.open('ALPHA');
  const notice = chat.page.locator('#toast');
  await notice.getByText('Could not load conversation status. The Agent is no longer running.').waitFor();
  assert.equal(await chat.send.isDisabled(), true);
  await chat.input.fill('Keep this draft');
  await notice.getByRole('button', { name: 'Agent terminal', exact: true }).click();
  await chat.page.locator('#link-panel .side-terminal[data-target="local/1.2.3.4"]').waitFor();
  await chat.page.locator('#close-link-panel').click();
  chat.update({ summaryError: null });
  await notice.getByRole('button', { name: 'Retry', exact: true }).click();
  await notice.waitFor({ state: 'hidden' });
  await chat.writable();
  assert.equal(await chat.input.inputValue(), 'Keep this draft');
  assert.deepEqual(chat.requests, []);
});

browserTest('retry keeps the original settings payload and preserves a newer selection', { timeout: 30_000 }, async (t) => {
  const chat = await fixture(t, false, [
    agent('alpha', 'thread', { state: 'working', chatFeatures: { model: true, sendWhileWorking: true } }),
  ]);
  const first = chat.hold(prompt);
  await chat.open('ALPHA');
  await chat.changeSetting('#chat-settings', 'late');
  await chat.typeAndSend('Keep the original request');
  const original = await first.started;
  assert.equal(original.settings.model, 'late');
  first.resolve({ error: 'Terminal input is busy' }, 409);
  await chat.page.locator('#notification-title').getByText('Terminal input is busy').waitFor();

  await chat.changeSetting('#chat-settings', 'next');
  const retry = chat.hold(prompt);
  await chat.page.locator('#notification-action').click();
  const replayed = await retry.started;
  assert.equal(replayed.requestId, original.requestId);
  assert.deepEqual(replayed.settings, original.settings);
  retry.resolve({ settingsApplied: true, submittedAt: Date.now() });
  await chat.page.locator('#outgoing-messages [data-delivery-state="sent"]').getByText('Keep the original request').waitFor();
  assert.equal((await chat.pendingSettings('thread')).model, 'next');
});

for (const mobile of [false, true]) browserTest(`global chat issues preserve their source on ${mobile ? 'mobile' : 'desktop'}`, {
  timeout: 30_000,
}, async (t) => {
  const chat = await fixture(t, mobile, [agent('alpha', 'thread-alpha'), agent('beta', 'thread-beta')]);
  const { page, input, requests } = chat;
  const toast = page.locator('#toast[data-issue]');
  const center = page.locator('#notification-center');
  const issue = (text) => center.locator('.notification-issue').filter({ hasText: text });
  const showIssues = () => toast.getByRole('button', { name: /^View \d+ issues?$/ }).click();
  async function fail(text, error, status) {
    const pending = chat.hold(prompt);
    await chat.typeAndSend(text);
    const original = await pending.started;
    pending.resolve({ error }, status);
    return original;
  }
  await chat.open('ALPHA');
  const original = await fail('Alpha first', 'Terminal input is busy', 409);
  await toast.getByText('Terminal input is busy', { exact: true }).waitFor();
  const second = await fail('Alpha second', 'Agent is busy', 409);
  await toast.getByRole('button', { name: 'View 2 issues' }).waitFor();
  await chat.open('BETA');
  await fail('Beta may be delivered', 'Gateway lost the reply', 502);
  await toast.getByText(/Delivery could not be confirmed/).waitFor();
  assert.equal(await toast.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
  await chat.send.click();
  assert.equal(requests.length, 3);
  assert.equal(await input.inputValue(), 'Beta may be delivered');

  if (mobile) await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { value: 505, configurable: true });
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await toast.evaluate((notice, phone) => {
    const composer = document.querySelector('.composer-wrap').getBoundingClientRect();
    const bounds = notice.getBoundingClientRect();
    if (bounds.bottom > composer.top || (phone && (bounds.bottom > 505 || composer.bottom > 505))) {
      throw new Error('The notification or composer overlaps the input area');
    }
  }, mobile);
  if (mobile) await page.evaluate(() => { delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize')); });

  await toast.getByRole('button', { name: 'Minimize chat notice' }).press('Enter');
  await toast.getByText('Chat needs attention', { exact: true }).waitFor();
  await showIssues();
  await issue('BETA').getByRole('button', { name: 'Check history', exact: true }).waitFor();
  await issue('Alpha first').getByRole('button', { name: 'Open', exact: true }).click();
  await page.locator('#detail-name').getByText('ALPHA', { exact: true }).waitFor();
  assert.equal(requests.length, 3);
  await showIssues();
  const replay = chat.hold(prompt);
  await issue('Alpha first').getByRole('button', { name: 'Retry', exact: true }).press('Enter');
  assert.deepEqual(await replay.started, original);
  replay.resolve();
  await toast.getByRole('button', { name: 'View 2 issues' }).waitFor();
  const failed = page.locator('[data-delivery="' + second.requestId + '"]');
  await failed.getByRole('button', { name: 'Delete', exact: true }).click();
  await toast.getByRole('button', { name: 'View 1 issue' }).waitFor();

  await page.reload();
  await toast.getByRole('button', { name: 'View 1 issue' }).waitFor();
  await chat.open('BETA');
  const matching = { id: 1, role: 'user', text: 'Beta may be delivered', time: new Date().toISOString() };
  chat.update({ messages: [matching] });
  await showIssues();
  await issue('BETA').getByRole('button', { name: 'Check history', exact: true }).click();
  await page.locator('#messages').getByText('Beta may be delivered', { exact: true }).waitFor();
  await toast.waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), '');
  assert.equal(requests.length, 4);
});


browserTest('math survives submission and a live history refresh', { timeout: 30000 }, async (t) => {
  const chat = await fixture(t, false, [agent('alpha', 'thread-a')]);
  await chat.open('ALPHA');
  const text = String.raw`Send \(x^2\) and \[\frac{1}{2}\]`;
  const pending = chat.hold(prompt);
  await chat.typeAndSend(text);
  const request = await pending.started;
  assert.equal(request.text, text);
  pending.resolve();
  chat.update({ messages: [{ id: 1, role: 'assistant', text: String.raw`Live \(x^2\)`, time: '2026-12-16T12:00:00Z' }] });
  await chat.page.locator('#messages .katex').waitFor({ timeout: 12000 });
});
