import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readlink, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chatFeatures } from '../public/chat-state.js';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';
import { LocalNode } from '../tmux.mjs';

const require = createRequire(import.meta.url);
let chromium;
if (process.platform !== 'android') try { ({ chromium } = require('playwright')); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

function browserTest(name, options, callback) {
  test(name, { ...options, skip: options.skip ?? (!chromium && 'Playwright is unavailable on this platform') }, callback);
}

const fullAgyFeatures = Object.freeze({
  model: true, permission: true, interrupt: true, interruptRequiresTurn: true, images: true,
});

const agyAgent = (overrides = {}) => ({
  id: 'agent-agy-1',
  title: 'Pinned AGY',
  kind: 'antigravity',
  state: 'done',
  thread: '11111111-2222-4333-8444-555555555555',
  structured: true,
  chat: true,
  conversation: 'terminal',
  pane: { key: '100.200.2133.1394935', pane: '%2133', session: '$1', window: '@882', inMode: false },
  exited: false,
  stale: false,
  ...overrides,
});

test('chatFeatures preserves pinned terminal capabilities and falls back only on verified same-machine identity', () => {
  const live = agyAgent({ chatFeatures: fullAgyFeatures });
  const upgradedPin = agyAgent({ chatFeatures: fullAgyFeatures });
  const legacyPin = agyAgent();
  const machine = { id: 'local', agents: [live] };

  assert.deepEqual(chatFeatures(upgradedPin, machine), fullAgyFeatures);
  assert.deepEqual(chatFeatures(legacyPin, machine), fullAgyFeatures);

  // Strict identity boundaries: never leak or fabricate capabilities across pane, thread, kind, id, state, or missing data.
  assert.deepEqual(chatFeatures(agyAgent({ pane: { ...legacyPin.pane, key: '100.200.9999.1394935' } }), machine), {});
  assert.deepEqual(chatFeatures(agyAgent({ pane: null }), machine), {});
  assert.deepEqual(chatFeatures(agyAgent({ thread: '99999999-2222-4333-8444-555555555555' }), machine), {});
  assert.deepEqual(chatFeatures(agyAgent({ kind: 'trae' }), machine), {});
  assert.deepEqual(chatFeatures(agyAgent({ id: 'agent-other' }), machine), {});
  assert.deepEqual(chatFeatures(agyAgent({ exited: true }), machine), {});
  assert.deepEqual(chatFeatures(agyAgent({ stale: true }), machine), {});
  assert.deepEqual(chatFeatures(legacyPin, { id: 'local', agents: [{ ...live, exited: true }] }), {});
  assert.deepEqual(chatFeatures(legacyPin, { id: 'local', agents: [{ ...live, stale: true }] }), {});
  assert.deepEqual(chatFeatures(legacyPin, { id: 'local', agents: [agyAgent()] }), {});
  assert.deepEqual(chatFeatures(legacyPin, { id: 'local', agents: [live, { ...live }] }), {});
  assert.deepEqual(chatFeatures(legacyPin, { id: 'other', agents: [] }), {});
  assert.deepEqual(chatFeatures({ ...legacyPin, chat: false, structured: false }, machine), {});
});

test('LocalNode catalog preserves chatFeatures on pinnedAgents without fabricating features for shell pins', async () => {
  const node = new LocalNode({});
  const pane = {
    pane: '%2133', session: '$1', window: '@882', cols: 120, rows: 40, x: 0, y: 0,
    key: '100.200.2133.1394935', owned: false, resizable: false, inMode: false, sidebar: false,
    windowIndex: 1, index: 0, windowName: 'Pinned AGY',
  };
  const shellPane = {
    ...pane, pane: '%2134', window: '@883', key: '100.200.2134.1394999', owned: true, windowName: 'Shell',
  };
  node.panes = async () => [pane, shellPane];
  node.tmux = async () => '';
  node.supportsSubdirectionCreation = async () => false;
  node.supportsAgentMove = async () => false;
  node.confirmationCounts = async () => null;
  node.supportsConfirmationSkip = async () => false;
  node.supportsGroupClose = async () => false;
  node.supportsExecutorHandoff = async () => false;
  node.coreCapabilities = {
    supports: async () => false,
    supportStatus: async () => false,
  };
  node.snapshot = async () => ({
    agents: [{
      instance_id: 'agent-agy-1',
      kind: 'antigravity',
      label: 'Pinned AGY',
      display_state: 'background', background_tasks: 2,
      exited: false,
      stale: false,
      process: { pid: 1394935, started_at_ticks: 1798013514 },
      target: { session_id: '$1', session_name: 'Work', window_id: '@882', pane_id: '%2133', window_name: 'Pinned AGY' },
    }],
    sessions: [{ session_id: '$1', session_name: 'Work', rollup_state: 'done', agent_count: 1, attention_count: 0, last_active_pane_id: '%2133' }],
    sidebar: {
      pinnedAgents: [
        { agent: 'agent-agy-1', session: '$1', window: '@882', pane: '%2133', title: 'Pinned AGY', state: 'done', assistant: false },
        { agent: null, session: '$1', window: '@883', pane: '%2134', title: 'Shell', state: 'idle', assistant: false },
      ],
    },
  });

  const catalog = await node.catalog(true);
  const pinnedAgy = catalog.pinnedAgents.find((item) => item.id === 'agent-agy-1');
  const pinnedShell = catalog.pinnedAgents.find((item) => item.id === '@883');
  assert.ok(pinnedAgy);
  assert.equal(pinnedAgy.state, 'background');
  assert.equal(catalog.agents[0].backgroundTasks, 2);
  assert.equal(pinnedAgy.backgroundTasks, 2);
  assert.deepEqual(pinnedAgy.chatFeatures, catalog.agents[0].chatFeatures);
  assert.equal(pinnedAgy.chatFeatures.model, true);
  assert.equal(pinnedAgy.chatFeatures.permission, true);
  assert.equal(pinnedShell.chatFeatures, undefined);
});

test('changeLocalSessionSettings returns real readback effort and label after cross-model switch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-agy-settings-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socketPath = join(dir, 'agent.sock');
  const thread = '11111111-2222-4333-8444-555555555555';
  let currentModel = 'gemini-4-neon';
  let currentEffort = 'high';
  const server = createServer((stream) => {
    let data = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      data += chunk;
      if (!data.endsWith('\n')) return;
      const req = JSON.parse(data);
      if (req.thread !== thread) { stream.end('{"error":"session_changed"}\n'); return; }
      if (req.method === 'models') {
        stream.end(JSON.stringify({
          models: [
            { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: currentModel === 'gemini-4-neon' ? ['low', 'medium', 'high', 'xhigh'] : [] },
            { id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: currentModel === 'gemini-4-carbon' ? ['low', 'medium', 'high'] : [] },
            { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [] },
          ],
        }) + '\n');
        return;
      }
      if (req.method === 'settings') {
        currentModel = req.model;
        if (req.model === 'gemini-pro-orchestrator-neon') currentEffort = undefined;
        else currentEffort = req.effort || 'high';
        const labels = {
          'gemini-4-neon': 'Gemini Neon',
          'gemini-4-carbon': 'Gemini Carbon',
          'gemini-pro-orchestrator-neon': 'Orchestrator (Neon)',
        };
        stream.end(JSON.stringify({
          inputReady: true,
          model: currentModel,
          label: labels[currentModel],
          ...(currentEffort && { effort: currentEffort }),
        }) + '\n');
      }
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => server.close());

  const node = new LocalNode({});
  const entry = agyAgent();
  node.agentHistories.set(entry, { id: thread, socket: socketPath });

  const carbon = await node.changeLocalSessionSettings(entry, { model: 'gemini-4-carbon', effort: null });
  assert.deepEqual(carbon, { model: 'gemini-4-carbon', effort: 'high', label: 'Gemini Carbon' });

  const orchestrator = await node.changeLocalSessionSettings(entry, { model: 'gemini-pro-orchestrator-neon', effort: null });
  assert.deepEqual(orchestrator, { model: 'gemini-pro-orchestrator-neon', effort: null, label: 'Orchestrator (Neon)' });

  await assert.rejects(
    node.changeLocalSessionSettings(entry, { model: 'gemini-pro-orchestrator-neon', effort: 'high' }),
    { status: 400 },
  );
});

test('antigravityConversationModels accepts agy.real executable and rejects unrelated binaries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-agy-real-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fakeAgy = join(dir, 'agy.real');
  await writeFile(fakeAgy, '#!/bin/sh\necho "gemini-4-neon-high\tGemini Neon (High)"\necho "gemini-4-neon-low\tGemini Neon (Low)"\n');
  await chmod(fakeAgy, 0o755);

  const { readAntigravityConversationModels } = await import('../launch-adapters.mjs');
  const parsed = await readAntigravityConversationModels({ ...process.env, PATH: dir }, fakeAgy);
  assert.deepEqual(parsed, [{
    id: 'gemini-4-neon',
    label: 'Gemini Neon',
    presets: { high: 'gemini-4-neon-high', low: 'gemini-4-neon-low' },
    effortLabelKey: 'thinkingLevel',
    efforts: ['low', 'high'],
    defaultEffort: 'high',
  }]);

  const { isAntigravityExecutable, matchesAntigravityInvocation } = await import('../antigravity-session.mjs');
  for (const name of ['agy', 'agy.real', 'agy-beta', 'agy.real.1798104838806767986.old', 'agy.123.old']) {
    assert.equal(isAntigravityExecutable(join(dir, name)), true, name);
  }
  for (const name of ['node', 'agy.evil', 'agy.real.x123.old', 'agy.real.old', 'agy.real.123.old.exe']) {
    assert.equal(isAntigravityExecutable(join(dir, name)), false, name);
  }
  assert.equal(isAntigravityExecutable('agy.real'), false);
  assert.equal(matchesAntigravityInvocation(join(dir, 'agy.real.123.old (deleted)'), '/opt/agy.real'), true);
  assert.equal(matchesAntigravityInvocation(join(dir, 'agy.real.123.old'), '/opt/other'), false);
});

test('AGY model discovery binds the live process executable even after replacement and deletion',
  { skip: process.platform !== 'linux' }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-agy-bound-model-'));
    const executable = join(dir, 'agy.real');
    const backup = join(dir, 'agy.real.123.old');
    await copyFile('/bin/cat', executable);
    await chmod(executable, 0o755);
    await writeFile(join(dir, 'models'), 'gemini-4-neon-high\tGemini Neon (High)\n');
    const child = spawn(executable, [], { cwd: dir, env: { ...process.env, HOME: dir }, stdio: ['pipe', 'ignore', 'ignore'] });
    const exited = once(child, 'exit');
    t.after(async () => { child.stdin.end(); await exited; await rm(dir, { recursive: true, force: true }); });
    const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], {
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8',
    });
    const identity = { pid: child.pid, started_at_ticks: Date.parse(started.trim() + ' UTC') / 1000 };
    const node = new LocalNode({});
    node.terminalCatalog = (_key, load) => load();
    const entry = {};
    node.agentProcesses.set(entry, identity);
    const getModels = async () => {
      identity.executable = await readlink(`/proc/${child.pid}/exe`);
      return node.antigravityConversationModels(entry);
    };
    assert.equal((await getModels())[0]?.id, 'gemini-4-neon');
    await chmod(executable, 0o777);
    assert.deepEqual(await getModels(), []);
    await chmod(executable, 0o755);
    await rename(executable, backup);
    assert.equal((await getModels())[0]?.id, 'gemini-4-neon');
    await unlink(backup);
    await writeFile(backup, 'not the running executable');
    assert.equal((await getModels())[0]?.id, 'gemini-4-neon');
    const { managedAntigravityAgent } = await import('../antigravity-session.mjs');
    const stat = await readFile(`/proc/${child.pid}/stat`, 'utf8');
    const procStart = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
    const state = join(dir, 'state');
    await mkdir(join(state, 'agy-live'), { recursive: true });
    await writeFile(join(state, 'agy-live', `${child.pid}.json`), JSON.stringify({
      product: 'antigravity', managed: true, pid: child.pid, started_at_ticks: identity.started_at_ticks,
      proc_start_ticks: procStart, pane: '%9', cycle_mode: 'auto', agent_state: 'idle',
    }));
    assert.equal((await managedAntigravityAgent(state, child.pid, '%9'))?.live.status.permission.id, 'auto');
    identity.executable = executable;
    assert.deepEqual(await node.antigravityConversationModels(entry), []);
    identity.started_at_ticks += 60;
    assert.deepEqual(await node.antigravityConversationModels(entry), []);
    assert.deepEqual(await node.antigravityConversationModels({}), []);
  });

test('non-Linux AGY model discovery retains the installed CLI catalog', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-agy-other-platform-'));
  const executable = join(dir, 'agy');
  await writeFile(executable, '#!/bin/sh\nprintf "gemini-4-neon-high\\tGemini Neon (High)\\n"\n');
  await chmod(executable, 0o755);
  const child = spawn('/bin/cat', [], { env: { ...process.env, HOME: dir }, stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(child, 'exit');
  t.after(async () => { child.stdin.end(); await exited; await rm(dir, { recursive: true, force: true }); });
  const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], {
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8',
  });
  const identity = { pid: child.pid, started_at_ticks: Date.parse(started.trim() + ' UTC') / 1000 };
  const node = new LocalNode({});
  node.env.PATH = `${dir}:${process.env.PATH || ''}`;
  node.terminalCatalog = (_key, load) => load();
  const entry = {};
  node.agentProcesses.set(entry, identity);
  assert.equal((await node.antigravityConversationModels(entry, 'darwin'))[0]?.id, 'gemini-4-neon');
  identity.started_at_ticks += 60;
  assert.deepEqual(await node.antigravityConversationModels(entry, 'darwin'), []);
});

test('AGY model discovery discards a result if the source process exits during the query',
  { skip: process.platform !== 'linux', timeout: 10_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-agy-model-race-'));
    const executable = join(dir, 'agy.real');
    await copyFile('/bin/sh', executable);
    await chmod(executable, 0o755);
    await writeFile(join(dir, 'models'), ': > started\nsleep 1\nprintf "gemini-4-neon-high\\tGemini Neon (High)\\n"\n');
    const child = spawn(executable, ['-c', 'read line'], { cwd: dir, env: { ...process.env, HOME: dir }, stdio: ['pipe', 'ignore', 'ignore'] });
    const exited = once(child, 'exit');
    t.after(async () => { child.stdin.end(); await exited; await rm(dir, { recursive: true, force: true }); });
    const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], {
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8',
    });
    const identity = { pid: child.pid, started_at_ticks: Date.parse(started.trim() + ' UTC') / 1000,
      executable: await readlink(`/proc/${child.pid}/exe`) };
    const node = new LocalNode({});
    const entry = {};
    node.agentProcesses.set(entry, identity);
    const pending = node.antigravityConversationModels(entry);
    await t.waitFor(async () => assert.ok(await stat(join(dir, 'started')).catch(() => null)), { timeout: 4000 });
    child.stdin.end();
    await exited;
    assert.deepEqual(await pending, []);
  });

for (const mobile of [false, true]) {
  browserTest((mobile ? 'mobile' : 'desktop') + ' pinned AGY controls work for upgraded and legacy connectors across idle, working, unavailable, reconnect, keyboard, and viewer access', { timeout: 60_000 }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'wb-agy-ui-'));
    let gateway;
    let browser;
    t.after(async () => {
      try { await browser?.close(); }
      finally {
        try { await gateway?.close(); }
        finally { await rm(directory, { recursive: true, force: true }); }
      }
    });

    const thread = '11111111-2222-4333-8444-555555555555';
    const permissions = [
      { id: 'default', mode: 'default', label: 'Default' },
      { id: 'accept-edits', mode: 'accept-edits', label: 'Accept edits' },
      { id: 'auto', mode: 'auto', label: 'Auto' },
      { id: 'plan', mode: 'plan', label: 'Plan' },
    ];
    const labels = { 'gemini-4-neon': 'Gemini Neon', 'gemini-4-carbon': 'Gemini Carbon' };
    let state = {
      role: 'owner',
      offline: false,
      legacyPin: true,
      agentState: 'done',
      model: 'gemini-4-neon',
      effort: 'high',
      permission: permissions[2],
      modelWritable: true,
      permissionWritable: true,
    };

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
      gateway = await startServer({
        local: { cleanup() {}, close() {}, request() { return {}; } },
        localName: 'Fixture',
        store: new Store(directory),
        origin,
        listen: '127.0.0.1:' + port,
      });
    } finally {
      if (previousLocale === undefined) delete process.env.LOCALE;
      else process.env.LOCALE = previousLocale;
    }

    browser = await chromium.launch({
      ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
    });
    const page = await browser.newPage({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, colorScheme: 'dark', serviceWorkers: 'block',
    });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error));
    t.after(() => assert.deepEqual(errors, []));

    const modelsPayload = () => [
      { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: state.model === 'gemini-4-neon' ? ['low', 'medium', 'high', 'xhigh'] : [] },
      { id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: state.model === 'gemini-4-carbon' ? ['low', 'medium', 'high'] : [] },
    ];

    await page.route('**/healthz', (route) => state.offline ? route.abort('internetdisconnected') : route.continue());
    await page.route('**/api/**', async (route) => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      if (state.offline) return route.abort('internetdisconnected');
      if (pathname === '/api/session') {
        return route.fulfill({ json: { authenticated: true, loopback: true, role: state.role } });
      }
      if (pathname === '/api/workspace') {
        const live = agyAgent({ state: state.agentState, chatFeatures: fullAgyFeatures });
        const pin = state.legacyPin ? agyAgent({ state: state.agentState }) : { ...live };
        return route.fulfill({ json: { nodes: [{
          id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true,
          agents: [live], pinnedAgents: [pin],
          sidebar: { pinnedSessions: [], stats: [{ state: state.agentState, count: 1 }] },
        }] } });
      }
      if (pathname === '/api/history') return route.fulfill({ json: { messages: [], stopped: [], before: null } });
      if (pathname === '/api/chat-capabilities') return route.fulfill({ json: { profiles: permissions } });
      if (pathname === '/api/chat-settings' && request.method() === 'GET') {
        return route.fulfill({ json: {
          inputReady: state.agentState !== 'working',
          interruptTurnId: state.agentState === 'working' ? 'turn-1' : null,
          model: state.model,
          label: labels[state.model],
          effort: state.effort,
          permission: state.permission,
          modelWritable: state.modelWritable,
          permissionWritable: state.permissionWritable,
          ...(searchParams.has('summary') ? {} : { models: modelsPayload() }),
        } });
      }
      if (pathname === '/api/chat-settings' && request.method() === 'POST') {
        if (state.role !== 'owner') return route.fulfill({ status: 403, json: { error: 'Forbidden' } });
        const body = request.postDataJSON();
        state.model = body.model;
        state.effort = body.effort || 'high';
        return route.fulfill({ json: { model: state.model, effort: state.effort, label: labels[state.model] } });
      }
      if (pathname === '/api/chat-permission' && request.method() === 'POST') {
        if (state.role !== 'owner') return route.fulfill({ status: 403, json: { error: 'Forbidden' } });
        const body = request.postDataJSON();
        state.permission = permissions.find((item) => item.id === body.permission) || state.permission;
        return route.fulfill({ json: { permission: state.permission.id } });
      }
      return route.fulfill({ json: {} });
    });

    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText('Pinned AGY', { exact: true }).click();
    await page.locator('#detail-name').getByText('Pinned AGY', { exact: true }).waitFor();

    const modelBtn = page.locator('#chat-settings');
    const permBtn = page.locator('#chat-permission');
    const attachBtn = page.locator('#attach-image');
    await modelBtn.waitFor({ state: 'visible' });
    await permBtn.waitFor({ state: 'visible' });
    await attachBtn.waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('#chat-settings-label')?.textContent.includes('gemini neon'));
    await page.waitForFunction(() => document.querySelector('#chat-permission-label')?.textContent === 'Auto');

    // Keyboard open + switch model and verify real readback effort/label.
    await modelBtn.press('Enter');
    const sheet = page.locator('#overlay:is([open], :popover-open)');
    await sheet.waitFor();
    await sheet.locator('.picker-button').first().click();
    await page.locator('#picker-options').getByText('gemini carbon', { exact: true }).click();
    await sheet.getByRole('button', { name: 'Apply', exact: true }).click();
    await sheet.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('#chat-settings-label')?.textContent === 'gemini carbon · high');

    // Switch permission and verify real readback.
    await permBtn.click();
    await sheet.waitFor();
    await sheet.locator('.picker-button').first().click();
    await page.locator('#picker-options').getByText('Accept edits', { exact: true }).click();
    await sheet.getByRole('button', { name: 'Apply', exact: true }).click();
    await sheet.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('#chat-permission-label')?.textContent === 'Accept edits');

    // Working state: queue permission change and verify persistence across reload.
    state.legacyPin = false;
    state.agentState = 'working';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(() => document.querySelector('#chat-status')?.textContent === 'Working');
    await permBtn.click();
    await sheet.waitFor();
    await sheet.locator('.picker-button').first().click();
    await page.locator('#picker-options').getByText('Plan', { exact: true }).click();
    await sheet.getByRole('button', { name: 'Queue change', exact: true }).click();
    await sheet.waitFor({ state: 'hidden' });
    const stored = await page.evaluate((k) => JSON.parse(localStorage.getItem(k)), 'workbench-chat-v1/settings/local/thread/' + thread);
    assert.equal(stored?.permission, 'plan');

    await page.reload();
    await page.waitForFunction(() => {
      const detail = document.querySelector('#detail-name');
      const groups = document.querySelector('#groups');
      return detail?.offsetParent !== null && detail.textContent.includes('Pinned AGY')
        || groups?.offsetParent !== null && groups.textContent.includes('Pinned AGY');
    });
    if (!await page.locator('#detail-name').isVisible()) {
      await page.locator('#groups').getByText('Pinned AGY', { exact: true }).click();
    }
    await page.locator('#detail-name').getByText('Pinned AGY', { exact: true }).waitFor();
    await page.locator('#chat-next-turn').waitFor({ state: 'visible' });

    // Unavailable / read-only ACP session disables controls without hiding or fabricating write ability.
    state.agentState = 'done';
    state.modelWritable = false;
    state.permissionWritable = false;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(() => document.querySelector('#chat-settings')?.disabled === true);
    assert.equal(await permBtn.isDisabled(), true);

    // Re-enable on recovery, then verify disconnect/reconnect disables and recovers cleanly.
    state.modelWritable = true;
    state.permissionWritable = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(() => document.querySelector('#chat-settings')?.disabled === false);
    state.offline = true;
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await page.waitForFunction(() => document.querySelector('#chat-settings')?.disabled === true);
    assert.equal(await permBtn.isDisabled(), true);
    state.offline = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForFunction(() => document.querySelector('#chat-settings')?.disabled === false);
    assert.equal(await permBtn.isDisabled(), false);

    // Viewer role hides composer controls completely.
    state.role = 'viewer';
    await page.reload();
    await page.waitForFunction(() => {
      const detail = document.querySelector('#detail-name');
      const groups = document.querySelector('#groups');
      return detail?.offsetParent !== null && detail.textContent.includes('Pinned AGY')
        || groups?.offsetParent !== null && groups.textContent.includes('Pinned AGY');
    });
    if (!await page.locator('#detail-name').isVisible()) {
      await page.locator('#groups').getByText('Pinned AGY', { exact: true }).click();
    }
    await page.locator('#detail-name').getByText('Pinned AGY', { exact: true }).waitFor();
    assert.equal(await modelBtn.isVisible(), false);
    assert.equal(await permBtn.isVisible(), false);
  });
}
