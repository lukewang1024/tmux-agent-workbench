import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import jsQR from 'jsqr';
import { History } from '../history.mjs';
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

async function fixture(t, mobile, initialAgents, { colorScheme = 'light', history } = {}) {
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
  const local = { cleanup() {}, close() {}, request(method, args) { return method === 'history' && history ? history(args) : {}; } };
  const probe = createServer();
  const port = await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close((error) => error ? reject(error) : resolve(port));
    });
  });
  const origin = 'http://localhost:' + port;
  const previousLocale = process.env.LOCALE;
  process.env.LOCALE = 'en-US';
  try {
    gateway = await startServer({ local, localName: 'Fixture', store: new Store(directory),
      origin, listen: '127.0.0.1:' + port });
  } finally {
    if (previousLocale === undefined) delete process.env.LOCALE;
    else process.env.LOCALE = previousLocale;
  }
  browser = await chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile, colorScheme, serviceWorkers: 'block',
  });
  page.setDefaultTimeout(8500);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/healthz', (route) => scenario.gatewayOffline ? route.abort('internetdisconnected') : route.continue());
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === '/api/session') return scenario.gatewayOffline ? route.abort('internetdisconnected')
      : route.fulfill({ json: { authenticated: scenario.authenticated, loopback: true } });
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [
      { id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: scenario.chatInputReadiness, agents: scenario.agents },
    ] } });
    if (pathname === '/api/history') {
      if (history) return route.continue();
      return route.fulfill({ json: { messages: scenario.messages || [], stopped: [], before: null } });
    }
    if (pathname === '/api/chat-capabilities') return route.fulfill({ json: { profiles: permissions } });
    if (pathname === '/api/chat-commands') return route.fulfill({ json: { suggestions: [] } });
    if (pathname === model && request.method() === 'GET') {
      const body = { model: scenario.modelForThread(searchParams.get('thread')), models, permission: permissions[0] };
      if (!searchParams.has('summary') && 'lastRoute' in scenario) body.lastRoute = scenario.lastRoute;
      if (searchParams.has('summary')) {
        if (scenario.holdSummary) await scenario.holdSummary.promise;
        if (scenario.summaryError) return route.fulfill({ status: 409, json: { error: scenario.summaryError } });
        body.inputReady = true;
        if (Object.hasOwn(scenario, 'inputBlock')) {
          body.inputBlock = scenario.inputBlock;
          body.inputReady = !scenario.inputBlock;
        }
        if (Object.hasOwn(scenario, 'terminalDialog')) body.terminalDialog = scenario.terminalDialog;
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
  await page.goto(origin + '/agents');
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
  browserTest(viewport + ' keeps a terminal dialog current and clears uncertain contents', { timeout: 30_000 }, async (t) => {
    const a = agent('alpha', 'thread-a', { kind: 'codex', chatFeatures: { commands: true, model: true } });
    const chat = await fixture(t, mobile, [a]);
    const { page, send, requests } = chat;
    chat.update({ chatInputReadiness: true });
    await chat.open('ALPHA');
    await chat.writable();
    const commandResult = chat.hold(command);
    await chat.typeAndSend('/goal sample');
    await commandResult.started;
    const first = { kind: 'replace_goal', objective: 'sample', text: 'Replace goal?\nNew objective: sample\n› 1. Replace current goal\n2. Cancel\nenter select · esc back' };
    const second = { ...first, text: first.text.replace('› 1.', '1.').replace('2. Cancel', '› 2. Cancel') };
    chat.update({ terminalDialog: first, inputBlock: 'codex_interaction' });
    commandResult.resolve({ terminalDialog: first });
    const result = page.locator('#command-result-text');
    await result.getByText('Replace goal?', { exact: false }).waitFor();
    assert.match(await result.textContent(), /› 1\. Replace current goal/u);
    await page.waitForFunction(() => document.querySelector('#send').disabled);
    chat.update({ terminalDialog: second });
    await page.waitForFunction(() => document.querySelector('#command-result-text').textContent.includes('› 2. Cancel'));
    chat.update({ terminalDialog: { ...second, objective: 's ample' } });
    await result.getByText('This terminal interaction changed or cannot be read safely. Open the Agent terminal to check it.', { exact: true }).waitFor();
    chat.update({ terminalDialog: second });
    await page.waitForFunction(() => document.querySelector('#command-result-text').textContent.includes('› 2. Cancel'));
    chat.update({ terminalDialog: { ...second, objective: 'truncated' } });
    await result.getByText('This terminal interaction changed or cannot be read safely. Open the Agent terminal to check it.', { exact: true }).waitFor();
    chat.update({ terminalDialog: second });
    await page.waitForFunction(() => document.querySelector('#command-result-text').textContent.includes('› 2. Cancel'));
    chat.update({ terminalDialog: { kind: 'unknown' } });
    await result.getByText('This terminal interaction changed or cannot be read safely. Open the Agent terminal to check it.', { exact: true }).waitFor();
    assert.doesNotMatch(await result.textContent(), /Replace goal|Cancel/u);
    chat.update({ terminalDialog: null, inputBlock: null });
    if (mobile) await page.locator('#command-dismiss').tap();
    else await page.locator('#command-dismiss').click();
    assert.equal(await page.locator('#command-result').isVisible(), false);
    assert.deepEqual(requests.map(({ pathname }) => pathname), [command]);
    await chat.writable();
    assert.equal(await send.isDisabled(), false);

    // A pre-upgrade paired connector can only return a mixed screen diff.
    const legacyResult = chat.hold(command);
    await chat.typeAndSend('/goal sample');
    await legacyResult.started;
    legacyResult.resolve({ output: 'private background command    Replace goal?\n1. Replace current goal' });
    await result.getByText('This terminal interaction changed or cannot be read safely. Open the Agent terminal to check it.', { exact: true }).waitFor();
    assert.doesNotMatch(await result.textContent(), /private background|Replace goal/u);
    if (mobile) await page.locator('#command-dismiss').tap();
    else await page.locator('#command-dismiss').click();

    const supportedResult = chat.hold(command);
    await chat.typeAndSend('/goal sample');
    await supportedResult.started;
    supportedResult.resolve({ output: 'Goal set', terminalDialogVersion: 1 });
    await result.getByText('Goal set', { exact: true }).waitFor();
  });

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
    await page.locator('#notification-reason').getByText('Alpha failed', { exact: true }).waitFor();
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
    await page.locator('#notification-reason').getByText('Try again', { exact: true }).waitFor();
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

browserTest('retires temporary pane status errors when the permanent thread arrives', { timeout: 30_000 }, async (t) => {
  const a = agent('alpha', null);
  const chat = await fixture(t, false, [a]);
  chat.update({ chatInputReadiness: true, summaryError: 'The active thread changed. Reopen the agent.' });
  await chat.open('ALPHA');
  const notice = chat.page.locator('#toast').getByText('Conversation status unavailable', { exact: true });
  await notice.waitFor();
  await chat.input.fill('Draft during startup');
  chat.update({ agents: [{ ...a, thread: 'permanent' }], summaryError: null });
  await chat.page.locator('#chat-input[data-thread="local/thread/permanent"]').waitFor();
  await chat.writable();
  await notice.waitFor({ state: 'hidden', timeout: 3000 });
  assert.equal(await chat.input.inputValue(), 'Draft during startup');
  assert.deepEqual(chat.requests, []);
});

browserTest('shows conversation status errors and preserves the draft on retry', { timeout: 30_000 }, async (t) => {
  const chat = await fixture(t, false, [agent('alpha', 'thread')]);
  chat.update({ chatInputReadiness: true, summaryError: 'The Agent is no longer running.' });
  await chat.open('ALPHA');
  const notice = chat.page.locator('#toast');
  await notice.getByText('Conversation status unavailable', { exact: true }).waitFor();
  await notice.getByText('The Agent is no longer running.', { exact: true }).waitFor();
  assert.equal(await notice.locator('blockquote').isHidden(), true);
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
  await chat.page.locator('#notification-reason').getByText('Terminal input is busy').waitFor();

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
  timeout: 45_000,
}, async (t) => {
  const chat = await fixture(t, mobile, [agent('alpha', 'thread-alpha'), agent('beta', 'thread-beta')]);
  const { page, input, requests } = chat;
  const toast = page.locator('#toast[data-issue]');
  const center = page.locator('#notification-center');
  const centerTrigger = page.locator('#notification-trigger');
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
  if (mobile) await toast.getByRole('button', { name: 'Dismiss notification' }).tap();
  await chat.open('BETA');
  const betaText = 'Beta may be delivered\nThis line belongs to the original message.';
  await fail(betaText, 'Gateway lost the reply', 502);
  await toast.getByText('Delivery unconfirmed', { exact: true }).waitFor();
  await toast.getByText(/Gateway lost the reply/).waitFor();
  await toast.getByText(/Check the conversation or Agent terminal before sending again/).waitFor();
  assert.equal(await toast.locator('blockquote').textContent(), betaText);
  assert.equal(await toast.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
  await chat.send.click();
  assert.equal(requests.length, 3);
  assert.equal(await input.inputValue(), betaText);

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

  await toast.getByRole('button', { name: 'Dismiss notification' }).press(mobile ? 'Enter' : 'Escape');
  await toast.waitFor({ state: 'hidden' });
  assert.equal(await centerTrigger.evaluate((control) => document.activeElement === control), true);
  chat.update({ gatewayOffline: true });
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  const connection = page.locator('#connection-overlay');
  await connection.waitFor({ timeout: 12_000 });
  chat.update({ gatewayOffline: false });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await connection.waitFor({ state: 'hidden' });
  assert.equal(await toast.isHidden(), true);
  assert.equal(await centerTrigger.getAttribute('aria-label'), '3 notifications');
  await centerTrigger.press('Enter');
  await issue('BETA').getByRole('button', { name: 'Check history', exact: true }).waitFor();
  assert.equal(await issue('BETA').locator('blockquote').textContent(), betaText);
  await issue('BETA').getByRole('button', { name: 'Show notice', exact: true }).press('Enter');
  await center.waitFor({ state: 'hidden' });
  await toast.waitFor();
  assert.equal(await toast.locator('blockquote').textContent(), betaText);
  assert.equal(await toast.locator('#notification-dismiss').evaluate((control) => document.activeElement === control), true);
  await showIssues();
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
  await showIssues();
  await issue('BETA').getByRole('button', { name: 'Open', exact: true }).click();
  await page.locator('#detail-name').getByText('BETA', { exact: true }).waitFor();
  const matching = { id: 1, role: 'user', text: betaText, time: new Date().toISOString() };
  chat.update({ messages: [matching] });
  await showIssues();
  await issue('BETA').getByRole('button', { name: 'Check history', exact: true }).click();
  await page.locator('#messages').getByText('This line belongs to the original message.').waitFor();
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

async function scanQR(page, image) {
  await image.evaluate(async (element) => {
    await element.decode();
    // A newly appended batch may still be scrolling to its last message.
    // Center the code in the transcript before sampling the visible pixels.
    if (element.closest('#messages')) {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      element.scrollIntoView({ block: 'center', behavior: 'instant' });
    }
  });
  const screenshot = await image.screenshot({ animations: 'disabled' });
  const { width, height, rgba } = await page.evaluate(async (base64) => {
    const png = Uint8Array.fromBase64(base64);
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    const { width, height } = bitmap;
    const context = new OffscreenCanvas(width, height).getContext('2d');
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const pixels = context.getImageData(0, 0, width, height).data;
    return { width, height, rgba: new Uint8Array(pixels.buffer).toBase64() };
  }, screenshot.toString('base64'));
  assert.ok(Math.abs(width - height) <= 1);
  const pixels = Uint8ClampedArray.from(Buffer.from(rgba, 'base64'));
  assert.equal(jsQR(pixels, width, height, { inversionAttempts: 'dontInvert' })?.data,
    'https://qr.example.invalid/workbench/fixture?ref=local%3Cscript%3E');
  // The 37-module fixture is rendered with four white modules on each side.
  // A fractional CSS position can include an extra background pixel at the edge of the capture.
  const quiet = Math.floor(Math.min(width, height) * 4 / 45) - 2;
  for (let x = 2; x < width - 2; x++) {
    for (const y of [quiet, height - quiet - 1]) assert.equal(pixels[(y * width + x) * 4], 255);
  }
  for (let y = 2; y < height - 2; y++) {
    for (const x of [quiet, width - quiet - 1]) assert.equal(pixels[(y * width + x) * 4], 255);
  }
}

for (const mobile of [false, true]) {
  browserTest((mobile ? 'mobile' : 'desktop') + ' chat QR decodes from history and new messages', { timeout: 45_000 }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'wb-chat-qr-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const filename = join(directory, 'fixture.jsonl');
    const thread = '01944000-1111-7777-aaaa-555555555555';
    const history = new History(directory, join(directory, 'images'));
    const terminal = await readFile(new URL('fixtures/chat-qr-utf8.txt', import.meta.url), 'utf8');
    const markdown = 'Scan the fixed fixture\n\n[Nearby link](https://unrelated.example.invalid/elsewhere)\n\n```text\n' + terminal + '```';
    const row = (text) => JSON.stringify({ timestamp: '2026-12-16T12:00:00Z', type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } }) + '\n';
    await writeFile(filename, JSON.stringify({ type: 'session_meta', payload: { id: thread } }) + '\n' + row(markdown));

    const colorScheme = mobile ? 'dark' : 'light';
    const chat = await fixture(t, mobile, [agent('alpha', thread, { kind: 'codex' })], {
      colorScheme, history: ({ thread, before }) => history.page(thread, before, { filename, format: 'codex' }),
    });
    const { page } = chat;
    const external = [];
    await page.route('https://**', (route) => {
      external.push(route.request().url());
      return route.abort();
    });
    await chat.open('ALPHA');
    await page.locator('html[data-theme="' + colorScheme + '"]').waitFor();
    const transcript = page.locator('#messages');
    const recorded = transcript.locator('article.message').filter({ hasText: 'Scan the fixed fixture' });
    const picture = recorded.getByRole('img', { name: 'QR code', exact: true });
    await scanQR(page, picture);
    const original = recorded.getByText('View original QR text', { exact: true });
    if (mobile) await original.tap(); else await original.press('Enter');
    assert.equal(await recorded.locator('details[open] code').textContent(), terminal);
    if (mobile) await original.tap(); else await original.press('Enter');

    const zoom = recorded.getByRole('button', { name: 'Enlarge QR code', exact: true });
    if (mobile) await zoom.tap(); else await zoom.click();
    const viewer = page.getByRole('dialog', { name: 'QR code', exact: true });
    await viewer.waitFor();
    const scale = viewer.locator('.image-viewer-scale');
    const fitted = await scale.textContent();
    await viewer.getByRole('button', { name: 'Zoom in', exact: true }).click();
    await page.waitForFunction((fit) => document.querySelector('.image-viewer-scale').value !== fit, fitted);
    await viewer.getByRole('button', { name: 'Fit to view', exact: true }).click();
    await page.waitForFunction((fit) => document.querySelector('.image-viewer-scale').value === fit, fitted);
    await scanQR(page, viewer.getByRole('img', { name: 'QR code', exact: true }));
    await viewer.getByRole('button', { name: 'Close image viewer' }).click();
    await viewer.waitFor({ state: 'hidden' });

    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const heading = recorded.getByText('Scan the fixed fixture', { exact: true });
    const copy = page.getByRole('button', { name: 'Copy Markdown', exact: true });
    if (mobile) {
      await heading.scrollIntoViewIfNeeded();
      const { x, y, width, height } = await heading.boundingBox();
      const device = await page.context().newCDPSession(page);
      await device.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x + width / 2, y: y + height / 2 }] });
      try { await copy.waitFor(); }
      finally {
        await device.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await device.detach();
      }
      await copy.tap();
    } else {
      await heading.click({ button: 'right' });
      await copy.click();
    }
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), markdown);

    const code = 'const terminal = `\n' + terminal + '`;\n';
    const truncated = terminal.split('\n').slice(0, -2).join('\n') + '\n';
    const fresh = row('New QR message\n\n' + terminal) + row('JavaScript example\n\n```js\n' + code + '```')
      + row('Truncated QR\n\n```text\n' + truncated + '```');
    // The provider can still be writing a rollout record during a history poll.
    await appendFile(filename, fresh.slice(0, 100));
    await page.waitForResponse((response) => new URL(response.url()).pathname === '/api/history' && response.ok());
    assert.equal(await transcript.getByText('New QR message', { exact: true }).count(), 0);
    await appendFile(filename, fresh.slice(100));
    const latest = transcript.locator('article.message').filter({ hasText: 'New QR message' });
    assert.equal(await transcript.locator('pre code.language-js').textContent(), code);
    assert.equal(await transcript.locator('pre code.language-text').last().textContent(), truncated);
    await scanQR(page, latest.getByRole('img', { name: 'QR code', exact: true }));
    assert.deepEqual(external, []);
  });
}

for (const mobile of [false, true]) {
  const width = mobile ? 'mobile' : 'desktop';
  browserTest(width + ' shows the last observed route independently of configured model', { timeout: 30000 }, async (t) => {
    const chat = await fixture(t, mobile, [agent('alpha', 'one', { chatFeatures: { model: true } })]);
    chat.update({ lastRoute: { provider: 'astergate', served: 'actual-astra', requested: 'requested-sol', time: Date.now() } });
    await chat.open('ALPHA');
    const { page } = chat;
    await page.locator('#chat-settings').click();
    const note = page.locator('.model-route');
    await note.waitFor();
    assert.match(await note.innerText(), /astergate.*actual-astra.*requested-sol/s);
    assert.equal(await page.locator('#chat-settings-label').textContent(), 'current');
    assert.equal(await note.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    if (process.env.ROUTE_EVIDENCE) await page.screenshot({path: join(process.env.ROUTE_EVIDENCE, width + '.png')});
  });

  browserTest(width + ' retains the draft when the same thread moves and reviews changed settings before sending', { timeout: 30000 }, async (t) => {
    const original = agent('alpha', 'same-thread', { chatFeatures: { model: true } });
    const chat = await fixture(t, mobile, [original]);
    const { page, input, send } = chat;
    await chat.open('ALPHA');
    await page.locator('#chat-settings-label').getByText('current').waitFor();
    await input.fill('Unsent browser draft');
    const replacement = { ...original, pane: { ...original.pane, key: '1.2.7.8' } };
    chat.update({ agents: [replacement], modelForThread: () => 'replacement' });
    await page.locator('#chat').waitFor({ state: 'hidden' });
    await chat.open('ALPHA');
    await page.locator('#chat-settings-label').getByText('replacement').waitFor();
    assert.equal(await input.inputValue(), 'Unsent browser draft');
    await send.click();
    await page.getByText('Review restored settings', {exact:true}).waitFor();
    assert.deepEqual(chat.requests, []);
    await page.getByRole('button', {name:'Keep editing'}).click();
    assert.equal(await input.inputValue(), 'Unsent browser draft');
    const pending = chat.hold(prompt);
    await send.click();
    assert.equal((await pending.started).pane, replacement.pane.key);
    pending.resolve();
  });
}
