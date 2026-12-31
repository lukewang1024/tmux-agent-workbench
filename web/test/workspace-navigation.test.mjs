import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import registerTest from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { readAntigravityHistory } from '../antigravity-session.mjs';
import { runConnector } from '../connector.mjs';
import { conversationAdapter } from '../conversation-adapters.mjs';
import { History, workbenchHistoryMessages } from '../history.mjs';
import { startServer } from '../server.mjs';
import { Failure, Store } from '../state.mjs';
import { LocalNode } from '../tmux.mjs';
import { terminalPalettes } from '../theme.mjs';
import { createChangelog } from '../changelog.mjs';

// Node shards by file. Partition the long navigation suite by top-level case
// so a browser fixture and all its subtests stay together. Local runs use all.
const suite = process.env.WORKBENCH_NAV_SUITE;
if (suite !== undefined) assert.match(suite, /^(other|[1-4])$/);
let caseIndex = 0;
function test(...args) {
  if (suite === undefined || String(caseIndex++ % 4 + 1) === suite) return registerTest(...args);
}

const require = createRequire(import.meta.url);
let playwright;
if (process.platform !== 'android') try { playwright = require('playwright'); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

async function fixture(t, request = () => ({}), options = {}) {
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
  const local = { cleanup() {}, close() {}, request, ...(options.sharedTasks && {
    kanbanBridgeInfo: () => ({ socket: join(directory, 'tasks.sock'), marker: join(directory, 'tasks.json') }),
    kanbanCall: () => ({ deliveries: [] }),
    directionAssignments: options.directionAssignments,
  }), ...options.localOverrides };
  const previousLocale = process.env.LOCALE;
  const store = new Store(directory);
  process.env.LOCALE = options.locale || 'en-US';
  try {
    gateway = await startServer({ local, localName: 'Fixture', store, origin, listen: '127.0.0.1:' + port, ...options });
  } finally {
    if (previousLocale === undefined) delete process.env.LOCALE;
    else process.env.LOCALE = previousLocale;
  }
  browser = await playwright.chromium.launch({
    ...(options.showScrollbars && { ignoreDefaultArgs: ['--hide-scrollbars'] }),
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  return { origin, browser, store };
}

const previewActions = (page) => page.locator('#link-tab-actions .terminal-actions');
const sessionActions = (page) => page.locator('#detail-terminal-actions .terminal-actions');

test('terminal falls back to a shared view and keeps input when another tmux client attaches', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 100, rows: 35,
    windowName: 'Shared terminal', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'Shared terminal', pane,
    windows: [{ id: pane.window, index: 1, title: pane.windowName, panes: [pane] }] };
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const sockets = [];
  const packets = [];
  await page.routeWebSocket('**/api/terminal?*', (socket) => {
    const index = sockets.push(socket) - 1;
    socket.send(JSON.stringify({ initial: Buffer.from('Shared terminal ready').toString('base64'),
      cols: 100, rows: 35, resizable: true, panelResizable: index === 1, canControl: true,
      ...(index === 0 ? { exclusiveView: true } : { control: 'busy' }) }));
    socket.onMessage((message) => {
      const packet = JSON.parse(message);
      packets.push({ index, ...packet });
      if (packet.type === 'take') socket.send(JSON.stringify({ writable: true, control: 'self' }));
    });
  });
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture',
    state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
  await page.goto(origin + '/sessions');
  await page.locator('#groups').getByText(session.title, { exact: true }).click();
  await page.locator('#groups .pane-row').click();
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).click();
  await sessionActions(page).getByRole('button', { name: 'Release input', exact: true }).waitFor();
  sockets[0].send(JSON.stringify({ error: 'Another client attached', code: 'terminal_view_busy', action: 'input' }));
  await page.getByText('Terminal input may not have been delivered. Check the terminal before trying again.').waitFor();
  await t.waitFor(() => assert.equal(sockets.length, 2));
  await page.waitForTimeout(200);
  assert.equal(packets.some((packet) => packet.index === 1 && packet.type === 'take'), false);
  sockets[1].send(JSON.stringify({ control: null }));
  await t.waitFor(() => assert.ok(packets.some((packet) => packet.index === 1 && packet.type === 'take')));
  assert.equal(packets.some((packet) => packet.index === 1 && packet.type === 'input'), false);
  await sessionActions(page).getByRole('button', { name: 'Release input', exact: true }).waitFor();
  await page.waitForTimeout(200);
  assert.equal(packets.some((packet) => packet.index === 1 && packet.type === 'resize'), false);
  assert.equal(await page.getByText(/already open on another client/i).count(), 0);
  await page.close();
});

test('an explicit input release wins over shared-view reconnection', { skip: !playwright, timeout: 30_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 100, rows: 35,
    windowName: 'Releasing terminal', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'Releasing terminal', pane,
    windows: [{ id: pane.window, index: 1, title: pane.windowName, panes: [pane] }] };
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const sockets = [];
  const packets = [];
  await page.routeWebSocket('**/api/terminal?*', (socket) => {
    const index = sockets.push(socket) - 1;
    socket.send(JSON.stringify({ initial: Buffer.from('Ready').toString('base64'), cols: 100, rows: 35,
      resizable: true, panelResizable: false, canControl: true, ...(index === 0 && { exclusiveView: true }) }));
    socket.onMessage((message) => {
      const packet = JSON.parse(message);
      packets.push({ index, ...packet });
      if (packet.type === 'take') socket.send(JSON.stringify({ writable: true, control: 'self' }));
      // Deliberately delay the release acknowledgement until after disconnect.
    });
  });
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture',
    state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
  await page.goto(origin + '/sessions');
  await page.locator('#groups').getByText(session.title, { exact: true }).click();
  await page.locator('#groups .pane-row').click();
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).click();
  await sessionActions(page).getByRole('button', { name: 'Release input', exact: true }).click();
  await t.waitFor(() => assert.ok(packets.some((packet) => packet.type === 'release')));
  sockets[0].send(JSON.stringify({ error: 'Another client attached', code: 'terminal_view_busy' }));
  await t.waitFor(() => assert.equal(sockets.length, 2));
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
  await page.waitForTimeout(250);
  assert.equal(packets.some((packet) => packet.index === 1 && packet.type === 'take'), false);
  await page.close();
});

test('two web terminals share a real tmux pane without excluding either viewer', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-shared-terminal-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const id = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'shared', '-x', '100', '-y', '35', '/bin/sh', '-i');
  const pane = (await local.panes()).find((item) => item.pane === id);
  const session = { id: pane.session, title: 'Shared tmux', pane,
    windows: [{ id: pane.window, index: pane.windowIndex, title: 'Shared tmux', panes: [pane] }] };
  const original = local.request.bind(local);
  local.request = (method, args) => ['open', 'read', 'resize', 'close', 'input', 'scroll'].includes(method) ? original(method, args) : {};
  const { origin, browser } = await fixture(t, undefined, { local });
  const open = async () => {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture',
      state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
    await page.goto(origin + '/sessions');
    await page.locator('#groups').getByText(session.title, { exact: true }).click();
    await page.locator('#groups .pane-row').click();
    await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
    return page;
  };
  const first = await open();
  const second = await open();
  await sessionActions(first).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
  await sessionActions(second).getByRole('button', { name: 'Enable input', exact: true }).click();
  await sessionActions(second).getByRole('button', { name: 'Release input', exact: true }).waitFor();
  await second.locator('#term-screen .xterm-helper-textarea').focus();
  await second.keyboard.type('echo WORKBENCH_SHARED_OK');
  await second.keyboard.press('Enter');
  await t.waitFor(async () => assert.match(await tmux('capture-pane', '-p', '-t', id), /WORKBENCH_SHARED_OK/));
  await first.locator('#term-screen').getByText('WORKBENCH_SHARED_OK', { exact: false }).last().waitFor();
  assert.equal(await first.getByText(/already open on another client/i).count(), 0);
  assert.equal(await second.getByText(/already open on another client/i).count(), 0);
  await first.close();
  await second.close();
});

test('a browser draft keeps the assigned Agent guarded across navigation and reload', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const direction = randomUUID();
  const owner = { id: 'agent-' + '1'.repeat(24), title: 'Fixture Owner', kind: 'codex', direction, expert: true,
    state: 'idle', thread: randomUUID(), chat: true,
    pane: { key: '1.2.3.4', pane: '%3', session: '$5', window: '@2', direction, directionExpert: true } };
  const executor = { ...owner, id: 'agent-' + '2'.repeat(24), title: 'Draft Executor', thread: randomUUID(),
    expert: false, state: 'done', canClose: true, structured: true,
    pane: { key: '1.2.4.5', pane: '%4', session: '$5', window: '@3', direction } };
  const candidate = { task: 1, revision: 3, owner: { direction }, executor: { direction, thread: executor.thread } };
  const { origin, browser, store } = await fixture(t, (method) => {
    if (method === 'catalog') return { snapshotAvailable: true, agents: [owner, executor] };
    if (method === 'history') return { messages: [{ role: 'assistant', id: 2, text: 'Archived answer' }] };
    return {};
  }, {
    sharedTasks: true, executorAutoClose: false,
    directionAssignments: async () => [{ ownerNode: 'local', ownerDirection: direction,
      executorNode: 'local', executorThread: executor.thread, executorDirection: direction, task: 1, active: false }],
    localOverrides: { executorCloseCandidates: async () => [candidate], recoverExecutorClose() {} },
  });
  const closeState = JSON.parse(await readFile(join(store.directory, 'executor-auto-close.json'), 'utf8'));
  executor.instanceStartedAt = closeState.since + 1000;
  candidate.acceptedAt = closeState.since + 3000;
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  try {
    await page.goto(origin + '/agents');
    const record = (name) => page.locator('#groups .record-open').filter({ hasText: name });
    await record(executor.title).click();
    const input = page.locator('#chat-input');
    await input.fill('Unsubmitted fixture draft');
    await record(owner.title).click();
    await page.reload();
    const protectedClose = await page.request.post(origin + '/api/close', { headers: { origin }, data: {
      node: 'local', scope: 'agent', agent: executor.id, pane: executor.pane.key, inactiveOnly: true,
    } });
    assert.equal(protectedClose.status(), 409);
    assert.match((await protectedClose.json()).error, /browser.*draft/);
    await record(executor.title).click();
    assert.equal(await input.inputValue(), 'Unsubmitted fixture draft');
  } finally { await page.close(); }
});

test('browsers can close an Agent across devices and retain local input in read-only history', {
  skip: !playwright, timeout: 65_000,
}, async (t) => {
  const direction = randomUUID();
  const member = (slot, title, expert = false) => ({
    id: 'agent-' + String(slot).repeat(24), title, kind: 'codex', direction, expert, thread: randomUUID(),
    state: expert ? 'idle' : 'done', canClose: !expert, chat: true, structured: true,
    pane: { key: '1.2.' + slot + '.5', pane: '%' + slot, session: '$5', window: '@' + slot, direction, directionExpert: expert },
  });
  const owner = member(1, 'Recovery Owner', true);
  const clean = member(2, 'Clean Executor');
  const older = member(3, 'Older Executor');
  let agents = [owner, clean, older];
  const candidates = [clean, older].map((agent, index) => ({
    task: index + 1, revision: 3, owner: { direction }, executor: { direction, thread: agent.thread },
  }));
  const native = [];
  const sendStarted = Promise.withResolvers();
  const finishSend = Promise.withResolvers();
  let delivered;
  const { origin, browser, store } = await fixture(t, (method, args) => {
    if (method === 'catalog') return { snapshotAvailable: true, agents };
    if (method === 'history') return { messages: [{ role: 'assistant', id: 2, text: 'Accepted answer' },
      ...(args.thread === older.thread && delivered ? [delivered] : [])] };
    if (method === 'prompt') {
      sendStarted.resolve(args);
      return finishSend.promise.then(() => {
        delivered = { role: 'user', id: 3, text: args.text, time: new Date().toISOString() };
        return { submittedAt: Date.now(), after: delivered.id };
      });
    }
    if (method === 'kanban') return { id: Number(args.id), state: 'done', assignee: candidates[Number(args.id) - 1].executor };
    return {};
  }, {
    sharedTasks: true, executorAutoClose: false,
    directionAssignments: async () => candidates.map((card) => ({ ownerNode: 'local', ownerDirection: direction,
      executorNode: 'local', executorThread: card.executor.thread, executorDirection: direction, task: card.task, active: false })),
    localOverrides: {
      executorCloseCandidates: async (since) => candidates.filter((card) => card.acceptedAt >= since),
      recoverExecutorClose() {},
      async reviewExecutorForce() {
        return { ordinary: true, force: { children: [], otherPanes: [], interruptedTasks: [],
          provider: { thread: 'idle', terminal: 'empty', goalPending: false } } };
      },
      async autoCloseExecutor(request) {
        native.push(request);
        agents = agents.filter((agent) => agent.id !== request.agent);
        return { exited: true };
      },
    },
  });
  const stateFile = join(store.directory, 'executor-auto-close.json');
  const { since } = JSON.parse(await readFile(stateFile, 'utf8'));
  clean.instanceStartedAt = since + 1000;
  older.instanceStartedAt = since - 1000;
  candidates[0].acceptedAt = candidates[1].acceptedAt = since + 3000;
  const otherBrowser = await playwright.chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  t.after(() => otherBrowser.close());
  const settings = { viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' };
  const profile = await browser.newContext(settings);
  const remote = await otherBrowser.newPage(settings);
  const record = (page, agent) => page.locator('#groups .record-open').filter({ hasText: agent.title });
  async function openList(page) {
    page.setDefaultTimeout(7000);
    await page.goto(origin + '/agents');
    await page.locator('#groups .record-open').first().waitFor();
  }
  const target = (agent) => ({ node: 'local', scope: 'agent', agent: agent.id, pane: agent.pane.key });
  async function reviewFromDevice(agent) {
    const response = await remote.request.post(origin + '/api/executor-close-review', { headers: { origin }, data: target(agent) });
    assert.equal(response.status(), 200);
    return response.json();
  }
  async function waitForEvidence(agent, blocker) {
    const deadline = Date.now() + 8000;
    let blockers;
    do {
      ({ blockers } = await reviewFromDevice(agent));
      if (blocker ? blockers.includes(blocker) : blockers.length === 0) return;
      await delay(250);
    } while (Date.now() < deadline);
    assert.fail('Expected ' + (blocker || 'a clear view') + ' for ' + agent.title + ', received ' + blockers.join(', '));
  }
  async function crash(page) {
    const connection = await profile.newCDPSession(page);
    const crashed = page.waitForEvent('crash');
    void connection.send('Page.crash').catch(() => {});
    await crashed;
    await page.close();
  }
  async function showClose(agent) {
    await remote.locator('#groups .record-row').filter({
      has: remote.locator('.record-open').filter({ hasText: agent.title }),
    }).locator('.item-menu').press('Enter');
    const sheet = remote.locator('#sheet-body');
    await sheet.getByRole('button', { name: 'Close Agent', exact: true }).click();
    return sheet;
  }

  let original = await profile.newPage();
  await openList(original);
  await openList(remote);
  const registered = original.waitForResponse((response) => response.url().endsWith('/api/executor-view') && response.ok());
  await record(original, clean).press('Enter');
  await registered;
  await waitForEvidence(clean, null);
  const secondTab = await profile.newPage();
  await openList(secondTab);
  assert.deepEqual((await reviewFromDevice(clean)).blockers, []);
  await secondTab.close();
  await crash(original);
  await remote.reload();
  assert.deepEqual((await reviewFromDevice(clean)).blockers, []);
  original = await profile.newPage();
  await openList(original);
  await waitForEvidence(clean, null);

  await record(original, older).press('Enter');
  await original.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (window.fixtureRefuseDraft && key.startsWith('workbench-chat-v1/draft/')) throw new DOMException('Full', 'QuotaExceededError');
      return set.call(this, key, value);
    };
    window.fixtureRefuseDraft = true;
  });
  await original.locator('#chat-input').fill('Input not yet saved');
  await waitForEvidence(older, 'unsaved');
  await original.evaluate(() => { window.fixtureRefuseDraft = false; });
  await original.locator('#chat-input').fill('Unsent input stored on the original device');
  await waitForEvidence(older, 'draft');
  await crash(original);
  let sheet = await showClose(older);
  await sheet.getByRole('button', { name: 'Force quit Agent', exact: true }).click();
  await sheet.getByText(/Saved web drafts stay/).waitFor();
  assert.equal(await sheet.getByRole('checkbox').count(), 0);
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  original = await profile.newPage();
  await openList(original);
  await record(original, older).press('Enter');
  const input = original.locator('#chat-input');
  assert.equal(await input.inputValue(), 'Unsent input stored on the original device');
  await input.fill('');
  const previousConversation = original.url();
  await waitForEvidence(older, null);
  assert.deepEqual(native, []);
  await input.fill('Do not close while this message is sending');
  const sent = original.waitForResponse((response) => response.url().endsWith('/api/prompt'));
  await original.locator('#send').click();
  try {
    assert.equal((await sendStarted.promise).text, 'Do not close while this message is sending');
    await waitForEvidence(older, 'busy');
    const pending = await remote.request.post(origin + '/api/close', { headers: { origin },
      data: { ...target(older), inactiveOnly: true } });
    assert.equal(pending.status(), 409);
    assert.equal(native.length, 0);
  } finally { finishSend.resolve(); }
  assert.equal((await sent).status(), 200);
  await waitForEvidence(older, null);
  await record(remote, older).press('Enter');
  await waitForEvidence(older, null);
  sheet = await showClose(older);
  const close = sheet.getByRole('button', { name: 'Close Agent', exact: true });
  await close.waitFor();
  assert.equal(await sheet.getByRole('checkbox').count(), 0);
  const submitted = remote.waitForResponse((response) => response.url().endsWith('/api/close') && response.request().method() === 'POST');
  await close.click();
  const result = await submitted;
  assert.equal(result.status(), 200, JSON.stringify(await result.json()));
  assert.equal(native.length, 1);
  assert.equal(native[0].agent, older.id);
  assert.equal(native[0].manual, true);
  await original.locator('.archived-transcript').getByText('Accepted answer').waitFor();
  await original.locator('.archived-transcript').getByText('Do not close while this message is sending').waitFor();
  assert.equal(await original.locator('#chat-input').isVisible(), false);
  await original.goto(previousConversation);
  await original.locator('.archived-transcript').getByText('Accepted answer').waitFor();
  const workspace = await remote.request.get(origin + '/api/workspace', { headers: { 'x-workbench-executor-views': '2' } });
  const local = (await workspace.json()).nodes.find(({ id }) => id === 'local');
  const ended = local.terminatedAgents.find(({ thread }) => thread === older.thread);
  assert.ok(ended);
  const archive = await remote.request.get(origin + '/api/history?' + new URLSearchParams({
    agent: ended.thread, thread: ended.thread, terminatedAt: String(ended.terminatedAt),
  }));
  assert.equal((await archive.json()).messages[0].text, 'Accepted answer');

  await openList(original);
  await openList(remote);
  await record(original, clean).press('Enter');
  await original.locator('#chat-input').fill('Saved draft from the watching device');
  await waitForEvidence(clean, 'draft');
  sheet = await showClose(clean);
  await sheet.getByRole('button', { name: 'Force quit Agent', exact: true }).click();
  await sheet.getByText(/Saved web drafts stay/).waitFor();
  await sheet.getByRole('button', { name: 'Force quit Agent', exact: true }).click();
  await original.locator('.archived-transcript').getByText('Accepted answer').waitFor();
  const recovery = original.getByRole('textbox', { name: /Unsent input on this device/ });
  assert.equal(await recovery.inputValue(), 'Saved draft from the watching device');
  assert.equal(await recovery.getAttribute('readonly'), '');
  assert.equal(native.length, 2);
  assert.ok(native[1].force);
  const afterForce = (await (await remote.request.get(origin + '/api/workspace')).json()).nodes.find(({ id }) => id === 'local');
  assert.ok(!afterForce.terminatedAgents.some(({ thread }) => thread === clean.thread));
});

test('Force quit previews the affected processes and requires confirmation on desktop and touch', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const direction = randomUUID();
  const member = (slot, title, expert = false) => ({
    id: 'agent-' + String(slot).repeat(24), title, kind: 'codex', direction, expert, thread: randomUUID(),
    state: expert ? 'idle' : 'done', canClose: !expert, chat: true, structured: true, instanceStartedAt: Date.now(),
    pane: { key: '1.2.' + slot + '.5', pane: '%' + slot, session: '$5', window: '@' + slot, direction, directionExpert: expert },
  });
  const owner = member(1, 'Fixture Owner', true);
  const desktop = member(2, 'Desktop Executor');
  const mobile = { ...member(3, 'Touch Executor'), state: 'working' };
  let agents = [owner, desktop, mobile];
  const candidates = [desktop, mobile].map((item, index) => ({ task: index + 1, revision: 3, owner: { direction }, acceptedAt: index ? 0 : Date.now(),
    executor: { direction, thread: item.thread } }));
  const children = [{ pid: 11, startTicks: 20, kind: 'botmux-mcp' },
    { pid: 12, startTicks: 21, kind: 'playwright-mcp' }, { pid: 13, startTicks: 22, kind: 'work', name: 'worker' }];
  const force = { children, otherPanes: ['%9'], interruptedTasks: [],
    provider: { thread: 'unloaded', goalPending: false, terminal: 'empty' } };
  const activeForce = { ...force, interruptedTasks: [{ task: 2, revision: 3, state: 'in-progress', title: 'Active build' }],
    provider: { thread: 'active', goalPending: true, terminal: 'draft', draftFingerprint: 'fixture-not-sent-to-browser' } };
  const native = [];
  const { browser, origin } = await fixture(t, (method, args) => {
    if (method === 'catalog') return { snapshotAvailable: true, agents };
    if (method === 'history') return { messages: [{ role: 'assistant', text: 'Saved fixture transcript' }] };
    if (method === 'kanban') return { id: Number(args.id), assignee: candidates[Number(args.id) - 1].executor };
    return {};
  }, {
    sharedTasks: true, executorAutoClose: false,
    directionAssignments: async () => candidates.map(({ task, executor }) => ({ ownerNode: 'local', ownerDirection: direction,
      executorNode: 'local', executorDirection: direction, executorThread: executor.thread, task, active: task === 2 })),
    localOverrides: {
      executorCloseCandidates: async () => candidates, recoverExecutorClose() {},
      reviewExecutorForce: async ({ agent }) => ({ force: agent === mobile.id ? activeForce : force }),
      async autoCloseExecutor(request) {
        native.push(request);
        agents = agents.filter(({ id }) => id !== request.agent);
        return { exited: true };
      },
    },
  });
  for (const [index, item] of [desktop, mobile].entries()) {
    const page = await browser.newPage({ viewport: { width: index ? 390 : 1280, height: 880 },
      isMobile: Boolean(index), hasTouch: Boolean(index), serviceWorkers: 'block' });
    const act = (element) => index ? element.tap() : element.click();
    page.setDefaultTimeout(6000);
    const draftKey = 'workbench-chat-v1/draft/local/thread/' + item.thread;
    try {
      if (index) await page.addInitScript((key) => {
        localStorage.setItem(key, JSON.stringify({ text: 'Keep this browser draft' }));
      }, draftKey);
      await page.goto(origin + '/agents');
      const row = page.locator('#groups .record-row').filter({ hasText: item.title });
      const sheet = page.locator('#sheet-body');
      const forceButton = sheet.getByRole('button', { name: 'Force quit Agent', exact: true });
      const begin = async () => {
        await act(row.locator('.item-menu'));
        await act(sheet.getByRole('button', { name: 'Close Agent', exact: true }));
        if (index) await sheet.getByText(/Review what would be interrupted/).waitFor();
        else await sheet.getByText(/cannot verify this Codex process/).waitFor();
        assert.equal(await sheet.getByRole('button', { name: 'Open terminal', exact: true }).count(), 0);
        await act(forceButton);
        await sheet.getByText('BotMux MCP', { exact: true }).waitFor();
        await sheet.getByText('Playwright MCP', { exact: true }).waitFor();
        await sheet.getByText('worker · child process that may be doing work', { exact: true }).waitFor();
        await sheet.getByText(/Other panes in this window \(1\)/).waitFor();
        await sheet.getByText(/immediately stops the Agent/).waitFor();
        if (index) {
          await sheet.getByText(/Codex is running a turn/).waitFor();
          await sheet.getByText(/#2 Active build/).waitFor();
          await sheet.getByText(/The terminal has unsent input/).waitFor();
          await sheet.getByText(/Saved web drafts stay/).waitFor();
        } else {
          await sheet.getByText(/queried Codex service has not loaded this thread/).waitFor();
          assert.equal(await sheet.getByText(/queue is empty/i).count(), 0);
        }
        await sheet.getByText(/discard messages queued inside the terminal process/).waitFor();
        assert.equal(native.length, index);
      };
      await begin();
      await act(sheet.getByRole('button', { name: 'Cancel', exact: true }));
      assert.equal(native.length, index);
      await row.waitFor();
      await begin();
      const submitted = page.waitForResponse((response) => response.url().endsWith('/api/close')
        && response.request().method() === 'POST');
      await act(forceButton);
      const result = await submitted;
      assert.equal(result.status(), 200, JSON.stringify(await result.json()));
      assert.equal(native.length, index + 1);
      assert.equal(native[index].agent, item.id);
      assert.deepEqual(native[index].force, index ? activeForce : force);
      if (index) assert.equal(await page.evaluate((key) => JSON.parse(localStorage.getItem(key))?.text, draftKey),
        'Keep this browser draft');
      const response = await page.request.get(origin + '/api/workspace');
      const machine = (await response.json()).nodes[0];
      assert.ok(!machine.terminatedAgents.some(({ thread }) => thread === item.thread));
      assert.deepEqual(machine.executorExits.find(({ agent }) => agent === item.id),
        { agent: item.id, pane: item.pane.key, thread: item.thread, task: index + 1 });
      const archive = await page.request.get(origin + '/api/history?' + new URLSearchParams({
        agent: item.thread, thread: item.thread, task: String(index + 1),
      }));
      assert.equal((await archive.json()).messages[0].text, 'Saved fixture transcript');
    } finally { await page.close(); }
  }
});

async function openAgentTerminal(page) {
  await page.locator('#chat-header-terminal').click();
}

async function openSideTerminal(page) {
  await page.locator('#chat-menu').click();
  await page.locator('#overlay').getByRole('button', { name: /^(Side terminal|侧边终端)$/ }).click();
}

test('Owner and Executor menus rename by keyboard and touch without dropping conversation input', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const direction = randomUUID();
  const agent = (slot, title, expert = false) => ({
    id: 'agent-' + String(slot).repeat(24), title, direction, expert, kind: 'codex',
    state: expert ? 'done' : 'working', chat: true, structured: true, canRename: true, thread: randomUUID(),
    pane: { pane: '%' + slot, key: '1.2.' + slot + '.' + (slot + 20), session: '$2', window: '@' + slot,
      windowName: expert ? 'Owner' : title, direction, directionExpert: expert },
  });
  const owner = agent(1, 'Fixture direction', true);
  const executor = agent(2, 'Fixture Executor');
  const older = agent(3, 'Older Owner', true);
  let supported = true;
  let rejectEdit = true;
  const revisions = [];
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'catalog') return {
      agents: supported ? [owner, executor] : [older], agentRename: supported, snapshotAvailable: true,
      sessions: [{ id: '$2', title: 'Fixture direction', pane: owner.pane, windows: [] }],
    };
    if (method === 'history') return { messages: [{ id: 1, role: 'assistant', text: 'Original conversation history' }] };
    if (method !== 'rename-agent') return {};
    revisions.push(args);
    const item = args.agent === owner.id ? owner : executor;
    assert.equal(args.pane, item.pane.pane);
    assert.equal(args.key, item.pane.key);
    assert.equal(args.windowName, item.pane.windowName);
    assert.equal(args.direction, direction);
    if (rejectEdit) {
      rejectEdit = false;
      throw new Failure(409, 'The Agent or its name changed.', 'rename_conflict');
    }
    item.title = item.manualTitle = item.pane.windowName = args.title;
    item.pane.renameRevision = randomUUID();
    return { title: args.title };
  });

  const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  try {
    await desktop.goto(origin);
    await desktop.locator('#groups .record-open').filter({ hasText: owner.title }).click();
    await desktop.getByText('Original conversation history', { exact: true }).waitFor();
    await desktop.locator('#chat-input').fill('Unsent conversation text');
    const menu = desktop.locator('#chat-menu');
    const open = async () => {
      await menu.focus();
      await desktop.keyboard.press('Enter');
      const rename = desktop.getByRole('button', { name: 'Rename', exact: true });
      await rename.waitFor();
      await desktop.keyboard.press('Home');
      assert.equal(await desktop.locator('#sheet-body .sheet-row').first().evaluate((element) => element === document.activeElement), true);
      await rename.focus();
      await desktop.keyboard.press('Enter');
      return desktop.getByRole('textbox', { name: 'Agent name' });
    };
    let name = await open();
    assert.equal(await name.inputValue(), owner.title);
    for (const invalid of [' ', 'x'.repeat(65), '#{window_name}']) {
      await name.fill(invalid);
      await desktop.keyboard.press('Enter');
      await desktop.getByText(/Enter 1–64 characters/).waitFor();
      assert.equal(await name.getAttribute('aria-invalid'), 'true');
    }
    assert.equal(revisions.length, 0);
    await name.fill('Kept in the editor');
    await desktop.keyboard.press('Enter');
    await desktop.getByText('The Agent or its name changed. Refresh and reopen Rename.').waitFor();
    assert.equal(await name.inputValue(), 'Kept in the editor');
    await desktop.keyboard.press('Escape');
    await name.waitFor({ state: 'hidden' });
    name = await open();
    await desktop.keyboard.press('Enter');
    await name.waitFor({ state: 'hidden' });
    assert.equal(revisions.length, 1, 'saving the same name issues no mutation');
    name = await open();
    await name.fill('Renamed Owner’s 文档');
    await desktop.keyboard.press('Enter');
    await desktop.locator('#detail-name').getByText('Renamed Owner’s 文档', { exact: true }).waitFor();
    assert.equal(await desktop.locator('#chat-input').inputValue(), 'Unsent conversation text');
    await desktop.reload();
    await desktop.locator('#groups').getByText('Renamed Owner’s 文档', { exact: true }).waitFor();
  } finally { await desktop.close(); }

  const mobile = await browser.newPage({ viewport: { width: 320, height: 852 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  try {
    const row = mobile.locator('#groups .record-row').filter({ hasText: executor.title });
    await mobile.goto(origin);
    await row.locator('.item-menu').tap();
    await mobile.getByRole('button', { name: 'Rename', exact: true }).tap();
    const input = mobile.getByRole('textbox', { name: 'Agent name' });
    assert.equal(await input.inputValue(), executor.title);
    await input.fill('Touch cancel');
    await mobile.getByRole('button', { name: 'Cancel', exact: true }).tap();
    await input.waitFor({ state: 'hidden' });
    await row.locator('.item-menu').tap();
    await mobile.getByRole('button', { name: 'Rename', exact: true }).tap();
    await input.fill('Renamed working Executor');
    await mobile.getByRole('button', { name: 'Save name', exact: true }).tap();
    await mobile.locator('#groups').getByText('Renamed working Executor', { exact: true }).waitFor();
    assert.equal(revisions.length, 3);
    supported = false;
    await mobile.reload();
    await mobile.locator('#groups .record-row').filter({ hasText: older.title }).locator('.item-menu').tap();
    const oldRename = mobile.getByRole('button', { name: 'Rename', exact: true });
    await oldRename.waitFor();
    assert.equal(await oldRename.isDisabled(), true);
    assert.equal(await oldRename.getAttribute('aria-describedby'), 'agent-rename-reason');
    await oldRename.getByText('Update Workbench on this Agent’s node to rename it.').waitFor();
  } finally { await mobile.close(); }
});

test('Rename explains unavailable active Agent states at desktop and 320px without a tooltip', {
  skip: !playwright, timeout: 60_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const direction = randomUUID();
  const pane = { pane: '%7', key: '1.2.7.30', session: '$2', window: '@7', windowName: 'Owner', direction, directionExpert: true };
  const owner = { id: 'agent-' + '7'.repeat(24), title: 'Current fixture Owner', direction, expert: true, kind: 'codex',
    state: 'done', chat: true, thread: randomUUID(), canRename: true, pane };
  const variants = [
    { node: { agentRename: false }, reason: 'Update Workbench on this Agent’s node to rename it.' },
    { node: { agentRename: null }, reason: 'Workbench could not verify rename support on this node. Try again shortly.' },
    { node: { state: 'offline' }, reason: 'Reconnect this Agent’s node to rename it.' },
    { node: { catalogStale: true }, reason: 'Wait for Workbench to verify this Agent.' },
    { agent: { canRename: false, pane: { ...pane, launchPending: true } }, reason: 'Wait for this Agent to finish starting.' },
    { agent: { canRename: false }, reason: 'Wait for Workbench to verify this Agent.' },
    { viewer: true, reason: 'Your Workbench access cannot rename this Agent.' },
  ];
  for (const width of [1280, 320]) {
    const phone = width === 320;
    const page = await browser.newPage({ viewport: { width, height: 760 }, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' });
    page.setDefaultTimeout(6_000);
    let fixtureState;
    let writes = 0;
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/session') return fixtureState.viewer
        ? route.fulfill({ json: { authenticated: true, role: 'viewer', nodes: ['local'], viewId: 'rename-viewer' } })
        : route.continue();
      if (path === '/api/agents/rename') writes++;
      if (path === '/api/workspace') {
        const entry = { ...owner, ...fixtureState.agent };
        return route.fulfill({ json: { sharedTasks: true, nodes: [{ id: 'local', name: 'Fixture', state: 'online', agentRename: true,
          snapshotAvailable: true, agents: fixtureState.ended ? [] : [entry],
          ...(fixtureState.ended && { terminatedAgents: [{ ...entry, pane: undefined, terminatedAt: 12345 }] }),
          ...fixtureState.node,
        }] } });
      }
      return route.fulfill({ json: {} });
    });
    try {
      for (const variant of variants) {
        fixtureState = variant;
        await page.goto(origin);
        const menu = page.locator('#groups .record-row').filter({ hasText: owner.title }).locator('.item-menu');
        try {
          if (phone) await menu.tap();
          else await menu.press('Enter');
        } catch (error) {
          throw new Error(`Could not open the ${width}px menu for: ${variant.reason}`, { cause: error });
        }
        const rename = page.getByRole('button', { name: 'Rename', exact: true });
        const reason = rename.getByText(variant.reason, { exact: true });
        await reason.waitFor();
        assert.equal(await rename.getAttribute('aria-disabled'), 'true');
        assert.equal(await rename.getAttribute('aria-describedby'), await reason.getAttribute('id'));
        assert(await reason.evaluate((detail) => {
          const bounds = detail.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(detail);
          return getComputedStyle(detail).whiteSpace === 'normal' && [...range.getClientRects()].every((rect) =>
            rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 && rect.bottom <= bounds.bottom + 1);
        }), `${width}px: ${variant.reason}`);
        await rename.focus();
        assert(await rename.evaluate((button) => document.activeElement === button));
        await page.keyboard.press('Enter');
        assert.equal(await page.getByRole('textbox', { name: 'Agent name' }).count(), 0);
      }
      assert.equal(writes, 0);
    } finally { await page.close(); }
  }
});

async function setToolbarSafeArea(page) {
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 26, left: 10, right: 14, bottom: 15 } });
}

function terminalHeaderGeometry(header) {
  return header.evaluate((element) => {
    const { y, height } = element.getBoundingClientRect();
    const buttons = Array.from(element.querySelectorAll('.terminal-actions button:not(.terminal-width-hint)')).filter((button) => !button.hidden);
    return { y, height, buttons: buttons.map((button) => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return [x, y, width, height].map((value) => Math.round(value * 10) / 10);
    }) };
  });
}

test('task details expose research for an active task, preserve its Agent link, and let an administrator adjust status', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const executor = { title: 'Stopped Agent', thread: randomUUID(), node: 'local' };
  let task = { id: 72, title: 'Count rows', revision: 3, state: 'in-progress',
    assignee: executor, history: [{ kind: 'progress', actor: 'Executor', state: 'in-progress', note: 'Routine progress' }] };
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/session') return route.continue();
    if (url.pathname === '/api/workspace') return route.fulfill({ json: {
      nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [] }],
    } });
    if (url.pathname === '/api/tasks') return route.fulfill({ json: { tasks: [task] } });
    if (url.pathname === '/api/kanban/72') return route.fulfill({ json: task });
    if (url.pathname === '/api/history') {
      assert.equal(url.searchParams.get('thread'), executor.thread);
      assert.equal(url.searchParams.get('task'), '72');
      return route.fulfill({ json: { messages: [{ id: 1, role: 'assistant', text: 'Archived acceptance evidence' }] } });
    }
    if (url.pathname === '/api/kanban/72/status') {
      const data = route.request().postDataJSON();
      assert.deepEqual(data, { revision: 3, state: 'done', note: 'Accepted the verified count' });
      task = { ...task, revision: 4, state: 'done',
        history: [{ kind: 'status-corrected', actor: 'Administrator', state: 'done', note: data.note }] };
      return route.fulfill({ json: { revision: 4, state: 'done' } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto(origin + '/kanban/72');
  const taskDialog = page.locator('#kanban-task-dialog');
  await taskDialog.locator('.kanban-latest-update').getByText('Routine progress', { exact: true }).waitFor();
  const help = taskDialog.getByText('TraeX read-only research', { exact: true });
  await help.focus();
  await help.press('Enter');
  await taskDialog.getByText('agent-team direction research options --task 72', { exact: true }).waitFor();
  await taskDialog.getByRole('button', { name: 'Copy research command' }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await taskDialog.locator('.kanban-task-research').evaluate((node) => node.scrollWidth <= node.clientWidth));
  await taskDialog.getByRole('link', { name: /Stopped Agent/ }).click();
  const overlay = page.locator('#overlay');
  await overlay.getByText('Archived acceptance evidence', { exact: true }).waitFor();
  await overlay.locator('#close').click();
  await taskDialog.getByRole('button', { name: 'Adjust status' }).click();
  await overlay.getByRole('button', { name: /Task status.*In progress/ }).click();
  await page.locator('#picker-options').getByRole('button', { name: 'Done', exact: true }).click();
  assert.equal(await overlay.getByRole('button', { name: 'Save status' }).isEnabled(), true);
  assert.equal(await overlay.getByRole('textbox').getAttribute('placeholder'), 'Manually changed status from In progress to Done.');
  await overlay.getByRole('textbox', { name: 'Reason for the change' }).fill('Accepted the verified count');
  await overlay.getByRole('button', { name: 'Save status' }).click();
  await taskDialog.getByText('Status adjusted', { exact: true }).waitFor();
  await taskDialog.getByRole('link', { name: /Stopped Agent/ }).waitFor();
  assert.equal(await help.count(), 0);
});

test('Cancelled tasks remain visible and can be reopened in desktop and phone browsers', {
  skip: !playwright || !process.env.WORKBENCH_TEST_CORE, timeout: 65_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-cancelled-browser-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const title = 'Rotate the fixture service';
  for (const mobile of [false, true]) {
    const mode = mobile ? 'mobile' : 'desktop';
    await t.test(mode, async (t) => {
      const local = new LocalNode({ core: process.env.WORKBENCH_TEST_CORE, socket: join(directory, mode + '.sock') });
      for (const kind of ['STATE_HOME', 'RUNTIME_DIR', 'CONFIG_HOME', 'CACHE_HOME', 'DATA_HOME']) {
        local.env['XDG_' + kind] = join(directory, mode, kind);
      }
      await mkdir(local.env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
      const card = await local.createTask({ title, description: 'Retain the original description', requestId: randomUUID() });
      const states = mobile
        ? { adjust: '调整状态', cancelled: '已取消', reopen: '重新开启任务', save: '保存状态', backlog: '待分派' }
        : { adjust: 'Adjust status', cancelled: 'Cancelled', reopen: 'Reopen task', save: 'Save status', backlog: 'Backlog' };
      const { origin, browser } = await fixture(t, undefined, { local, locale: mobile ? 'zh-CN' : 'en-US' });
      const page = await browser.newPage({
        viewport: mobile ? { width: 360, height: 800 } : { width: 1440, height: 900 },
        isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
      });
      page.setDefaultTimeout(6000);
      const details = page.locator('#kanban-task-dialog');
      const editor = page.locator('#overlay');
      async function changeStatus(currentAction, next, note) {
        await details.getByRole('button', { name: currentAction, exact: true }).click();
        await editor.locator('form .picker-button').click();
        await page.locator('#picker-options').getByRole('button', { name: next, exact: true }).click();
        const save = editor.getByRole('button', { name: states.save, exact: true });
        assert.equal(await save.isEnabled(), true);
        const reason = editor.getByRole('textbox');
        const placeholder = await reason.getAttribute('placeholder');
        assert.ok(placeholder.includes(next));
        if (note) await reason.fill(note);
        await save.click();
        await details.getByText(note?.trim() || placeholder, { exact: true }).first().waitFor();
      }
      await page.goto(origin + '/kanban/' + card.id);
      await changeStatus(states.adjust, states.cancelled, 'Scheduling conflict in the fixture');
      assert.equal((await local.kanban({ id: card.id })).state, 'cancelled');

      await page.goto(origin + '/tasks');
      const row = page.locator('.task-row').filter({ hasText: title });
      await row.getByText(new RegExp(states.cancelled)).waitFor();
      await page.locator('#state-filter-trigger').click();
      const filter = page.locator('#workspace-actions [data-filter="cancelled"]:visible');
      await filter.click();
      assert.equal(await filter.getAttribute('aria-pressed'), 'true');
      await page.keyboard.press('Escape');
      await page.locator('#kanban-trigger').click();
      const lane = page.locator('.kanban-lane[data-state="cancelled"]');
      await lane.getByText(title, { exact: true }).waitFor();
      assert.equal(await lane.getByRole('heading', { name: states.cancelled, exact: true }).count(), 1);
      assert.equal(await lane.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
      await page.locator('#kanban-close').click();
      await page.locator('#search-trigger').click();
      await page.locator('#workspace-search input').fill(title);
      const results = page.locator('#workspace-search-results');
      await results.getByText(title, { exact: true }).waitFor();
      assert.match(await results.innerText(), new RegExp(states.cancelled));

      await page.goto(origin + '/kanban/' + card.id);
      await changeStatus(states.reopen, states.backlog, mobile ? '   ' : '');
      const restored = await local.kanban({ id: card.id });
      assert.equal(restored.state, 'backlog');
      assert.equal(restored.description, 'Retain the original description');
      assert.deepEqual(restored.history.map(({ state }) => state), ['backlog', 'cancelled', 'backlog']);
      await page.close();
    });
  }
});

test('graded task routing checks the target before enabling confirmation', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 960, height: 900 } });
  page.setDefaultTimeout(5000);
  const profile = { cli: 'codex', model: 'gpt-6.2-sol', effort: 'high', speed: 'standard' };
  const direction = randomUUID();
  const executor = { title: 'Fixture Executor', thread: randomUUID(), pane: '%9', direction };
  let task = { id: 72, title: 'Route a fixed task', revision: 3, state: 'todo', owner: { name: 'Owner', direction }, history: [] };
  const decisions = [];
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session') return route.continue();
    if (path === '/api/workspace') return route.fulfill({ json: { nodes: [] } });
    if (path === '/api/kanban/72') return route.fulfill({ json: task });
    if (path === '/api/tasks') return route.fulfill({ json: { tasks: [task] } });
    if (path !== '/api/kanban/72/dispatch') return route.fulfill({ json: {} });
    if (route.request().method() === 'GET') return route.fulfill({ json: { executors: [executor] } });
    const decision = route.request().postDataJSON();
    decisions.push(decision);
    if (decision.preview) return route.fulfill({ json: {
      ready: true, actual: profile, models: [{ id: profile.model, label: 'Sol', efforts: ['high'] }],
      plan: { recommended: profile }, queuesAssignment: true,
    } });
    task = { ...task, revision: 4, assignee: executor,
      history: [{ kind: 'dispatch-routed', actor: 'Administrator', state: 'todo',
        dispatch: { tier: decision.tier, reason: decision.reason, actual: profile, recommended: profile } }] };
    return route.fulfill({ json: task });
  });
  await page.goto(origin + '/tasks/72');
  await page.getByRole('button', { name: 'Route task', exact: true }).click();
  const overlay = page.locator('#overlay');
  const executorField = overlay.getByLabel('Assignee', { exact: true });
  assert.equal(await overlay.isVisible(), true, await page.locator('body').innerText());
  await executorField.selectOption(executor.thread, { timeout: 5000 });
  const tier = overlay.getByRole('button', { name: /^Next-stage tier/ });
  const picker = page.locator('#picker-dialog');
  const pick = (label) => picker.getByRole('button', { name: label, exact: true });
  const panel = overlay.locator(':scope > .sheet');
  await panel.evaluate((element) => { element.style.maxHeight = '280px'; });
  await tier.focus();
  await page.keyboard.press('Enter');
  assert.equal(await pick('Terra').getAttribute('aria-current'), 'true');
  assert.equal(await pick('Terra').evaluate((row) => row === document.activeElement), true);
  const above = await picker.evaluate((dialog) => dialog.style.getPropertyValue('--menu-y'));
  const scrolled = await panel.evaluate((element) => {
    const previous = element.scrollTop;
    element.scrollTop += 26;
    return element.scrollTop - previous;
  });
  assert.ok(scrolled > 0);
  await page.waitForFunction((position) =>
    document.querySelector('#picker-dialog').style.getPropertyValue('--menu-y') !== position, above, { timeout: 4000 });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await tier.evaluate((element) => element === document.activeElement), true);
  assert.equal(await tier.getAttribute('aria-expanded'), 'false');
  assert.equal(await tier.evaluate((element) => element.value), 'terra');
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  assert.equal(await pick('Sol').evaluate((row) => row === document.activeElement), true);
  await page.keyboard.press('Enter');
  assert.equal(await tier.evaluate((element) => element.value), 'sol');
  assert.deepEqual(decisions, []);
  await overlay.getByLabel('Reason for the tier', { exact: true }).fill('Review a cross-system decision.');
  assert.equal(await overlay.getByRole('button', { name: 'Confirm dispatch' }).isDisabled(), true);
  await overlay.getByRole('button', { name: 'Check target' }).click();
  await overlay.getByText('Live profile · codex · gpt-6.2-sol · high · standard').waitFor();
  await overlay.getByText('Confirmation queues a new assignment notice.').waitFor();
  await tier.click();
  await pick('Luna').click();
  assert.equal(await overlay.getByRole('button', { name: 'Assign task', exact: true }).isDisabled(), true);
  await tier.click();
  await pick('Sol').click();
  await overlay.getByRole('button', { name: 'Check target' }).click();
  await overlay.getByText('Live profile · codex · gpt-6.2-sol · high · standard').waitFor();
  await overlay.getByRole('button', { name: 'Assign task' }).click();
  await page.getByText('Dispatch decision', { exact: true }).waitFor();
  assert.deepEqual(decisions.map(({ preview }) => preview), [true, true, false]);
  assert.notEqual(decisions[0].requestId, decisions[1].requestId);
  assert.equal(decisions[1].requestId, decisions[2].requestId);
  assert.equal(decisions[2].expectedThread, executor.thread);
  assert.equal(decisions[2].tier, 'sol');
});

test('settings action text fits and larger touch buttons are opt-in', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t, (method) => method === 'catalog' ? { agents: [], snapshotAvailable: true } : {});
  async function openSettings(page) {
    await page.locator('#modules').click();
    await page.locator('#settings-trigger').click();
    await page.locator('#push-toggle').waitFor();
  }
  function buttonSize(page) {
    return page.locator('#push-toggle').evaluate((button) => {
      button.textContent = 'Disable';
      const range = document.createRange();
      range.selectNodeContents(button);
      const box = button.getBoundingClientRect();
      return { height: box.height, fits: range.getBoundingClientRect().right < box.right };
    });
  }
  const desktop = await browser.newPage({ viewport: { width: 1100, height: 840 }, serviceWorkers: 'block' });
  await desktop.goto(origin);
  await openSettings(desktop);
  const standard = await buttonSize(desktop);
  assert.equal(standard.fits, true);
  const mobile = await browser.newPage({ viewport: { width: 320, height: 715 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  await mobile.goto(origin);
  await openSettings(mobile);
  const preference = mobile.getByRole('checkbox', { name: 'Larger touch buttons' });
  assert.equal(await preference.isChecked(), false);
  assert.deepEqual(await buttonSize(mobile), standard);
  await preference.check();
  const large = await buttonSize(mobile);
  assert.equal(large.fits, true);
  assert.ok(large.height > standard.height);
  await mobile.reload();
  await openSettings(mobile);
  assert.equal(await preference.isChecked(), true);
  assert.deepEqual(await buttonSize(mobile), large);
});

test('mobile Kanban skips empty lanes and shares a header filter with Agents',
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
      if (url.pathname === '/api/tasks') return route.fulfill({ json: { tasks } });
      if (url.pathname === '/api/kanban') {
        reads.push({ state, before });
        const results = tasks.filter((task) => (!state || task.state === state) && task.id < before);
        return route.fulfill({ json: { tasks: results.slice(0, 3), next: results.length > 3 ? results[2].id : null } });
      }
      if (url.pathname === '/api/kanban/10') {
        return route.fulfill({ json: { id: 10, state: 'blocked', title: 'Blocked card', description: 'Blocked example' } });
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
    const closeFilter = filterSlot.getByRole('button', { name: 'Close dialog', exact: true });
    await filterTrigger.tap();
    const filter = filterSlot.locator('[data-filter="working"]:visible');
    assert.equal(await filter.getAttribute('aria-pressed'), 'false');
    const filtered = page.waitForRequest((request) => {
      const hidden = new URL(request.url()).searchParams.getAll('hide');
      return hidden.includes('idle') && !hidden.includes('working');
    });
    await filter.tap();
    await filtered;
    assert.equal(await filter.getAttribute('aria-pressed'), 'true');
    await closeFilter.tap();

    await page.locator('#modules').tap();
    const menu = page.locator('#sheet-body');
    assert.deepEqual(await menu.locator('.navigation-option').evaluateAll((rows) =>
      rows.map((row) => [row.getAttribute('aria-label'), getComputedStyle(row).borderBottomWidth])),
    ['Agents', 'Tasks', 'Sessions', 'Favorites'].map((name) => [name, '0px']));
    const gear = page.locator('#overlay .sheet-head #settings-trigger');
    await gear.waitFor();
    assert.equal(await page.locator('#overlay .sheet-head #machine').count(), 0);
    assert.equal(await page.locator('#overlay #close').isVisible(), false);
    await page.touchscreen.tap(195, 100);
    await gear.waitFor({ state: 'hidden' });
    await page.locator('#modules').tap();
    await menu.getByRole('button', { name: 'Tasks', exact: true }).tap();
    assert.equal(new URL(page.url()).pathname, '/tasks');
    assert.equal(await page.locator('#module-label').textContent(), 'Tasks');
    const openBoard = page.locator('#home-bar #kanban-trigger');
    const closeBoard = page.locator('#kanban-close');
    await filterTrigger.tap();
    await filterSlot.getByRole('group', { name: 'Task status', exact: true }).waitFor();
    assert.equal(await filterSlot.locator('[data-filter="working"]').count(), 0);
    const review = filterSlot.locator('[data-filter="review"]:visible');
    await review.tap();
    assert.equal(await review.getAttribute('aria-pressed'), 'true');
    await review.tap();
    await closeFilter.tap();
    await openBoard.tap();

    const laneNames = () => page.locator('.kanban-lane:not([hidden])').evaluateAll((lanes) => lanes.map((lane) => lane.dataset.state));
    const activeLane = (state) => page.locator('.kanban-lane[data-state="' + state + '"]:not([inert]):not([hidden])');
    await activeLane('blocked').getByText('Blocked card').waitFor();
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

    await closeBoard.tap();
    await page.locator('#modules').tap();
    assert.equal(await menu.locator('[data-filter]').count(), 0);
    await gear.tap();
    const showEmpty = page.locator('#kanban-empty-lanes');
    assert.equal(await showEmpty.isChecked(), false);
    await showEmpty.check();
    await page.locator('#settings-close').tap();
    await openBoard.tap();
    await activeLane('blocked').waitFor();
    assert.deepEqual(await laneNames(), ['backlog', 'todo', 'in-progress', 'blocked', 'review', 'done', 'cancelled', 'archived']);
    await page.reload();
    await activeLane('blocked').waitFor();
    assert.equal(await laneNames().then((lanes) => lanes.length), 8);
    await activeLane('blocked').getByText('Blocked card').tap();
    assert.equal(new URL(page.url()).pathname, '/tasks');
    assert.equal(new URL(page.url()).searchParams.get('task'), '10');
    await page.reload();
    await page.locator('#kanban-task-dialog').getByText('Blocked example').waitFor();
    await page.locator('#kanban-task-close').tap();
    await page.waitForURL('**/tasks?board=1');
    await closeBoard.tap();
    await filterTrigger.tap();
    await filterSlot.getByRole('group', { name: 'Machines', exact: true })
      .getByRole('button', { name: 'Fixture', exact: true }).tap();
    await closeFilter.tap();
    await page.reload();
    await filterTrigger.tap();
    assert.equal(await filterSlot.getByRole('button', { name: 'Fixture', exact: true }).getAttribute('aria-pressed'), 'true');
    await filterSlot.getByRole('button', { name: 'Fixture', exact: true }).tap();
    await closeFilter.tap();

    tasks = [{ id: 7, state: 'review', title: 'Review only' }];
    await page.locator('#modules').tap();
    await gear.tap();
    await page.locator('#kanban-empty-lanes').uncheck();
    await page.locator('#settings-close').tap();
    await openBoard.tap();
    await page.reload();
    await activeLane('review').getByText('Review only').waitFor();
    assert.deepEqual(await laneNames(), ['review']);
    tasks = [];
    await page.reload();
    await page.locator('.kanban-board-empty').waitFor();
    assert.deepEqual(await laneNames(), []);
    await closeBoard.tap();
    await page.locator('#modules').tap();
    await menu.getByRole('button', { name: 'Sessions', exact: true }).tap();
    await filterTrigger.tap();
    await filterSlot.getByRole('group', { name: 'Session states', exact: true }).waitFor();
    await filterSlot.getByRole('group', { name: 'Machines', exact: true }).waitFor();
    assert.deepEqual(errors, []);
  });

for (const mobile of [false, true]) {
  test(`workspace filters compose and reset each dimension on ${mobile ? 'Chinese touch' : 'English desktop'}`, {
    skip: !playwright, timeout: 40_000,
  }, async (t) => {
    const { origin, browser } = await fixture(t, undefined, { locale: mobile ? 'zh-CN' : 'en-US' });
    const page = await browser.newPage({ viewport: { width: mobile ? 320 : 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    const agent = (id, title, state) => ({ id, title, state, kind: 'codex', thread: randomUUID(),
      pane: { key: '1.2.3.' + id, session: '$2', window: '@3', pane: '%' + id } });
    const lead = { ...agent('1', 'Quiet lead', 'idle'), expert: true, direction: 'release' };
    const working = { ...agent('2', 'Working Executor', 'working'), direction: 'release' };
    const done = agent('3', 'Pinned result', 'done');
    const nodes = [
      { id: 'local', name: 'Local fixture', agents: [lead, working],
        sessions: [{ id: '$2', title: 'Local session', state: 'idle' }] },
      { id: 'peer', name: 'Peer fixture', agents: [done], pinnedAgents: [done],
        sessions: [{ id: '$3', title: 'Peer session', state: 'working' }] },
    ].map((node) => ({ ...node, state: 'online', snapshotAvailable: true }));
    const tasks = [
      { id: 11, title: 'Local review', node: 'local', state: 'review' },
      { id: 12, title: 'Peer todo', node: 'peer', state: 'todo' },
    ];
    await page.addInitScript((thread) => {
      localStorage.setItem('workbench-chat-v1/draft/local/thread/' + thread, JSON.stringify({ text: 'Local draft' }));
    }, working.thread);
    await page.route('**/api/**', (intercept) => {
      const { pathname } = new URL(intercept.request().url());
      if (pathname === '/api/session') return intercept.continue();
      if (pathname === '/api/workspace') return intercept.fulfill({ json: { nodes, sharedTasks: true } });
      if (pathname === '/api/tasks') return intercept.fulfill({ json: { tasks } });
      return intercept.fulfill({ json: {} });
    });
    const act = (control) => mobile ? control.tap() : control.click();
    const trigger = page.locator('#state-filter-trigger');
    const popover = page.locator('#state-filter-popover');
    const closeFilter = () => mobile ? act(popover.getByRole('button', { name: '关闭弹窗', exact: true }))
      : page.keyboard.press('Escape');
    const option = (key) => popover.locator('[data-filter-key="' + key + '"]');
    const reset = (group) => popover.locator('[data-filter-reset="' + group + '"]');
    const chosen = () => popover.locator('.filter-option[aria-pressed="true"]').evaluateAll((items) =>
      items.map(({ dataset }) => dataset.filterKey));
    const agentRows = page.locator('#groups .record-row');
    const taskRows = page.locator('#task-rows .record-row');
    const row = (name) => agentRows.getByText(name, { exact: true });
    const visibleTasks = () => taskRows.evaluateAll((rows) => rows.map(({ dataset }) => dataset.task));
    async function switchTo(name) {
      if (await popover.isVisible()) await closeFilter();
      await act(page.locator('#modules'));
      await act(page.locator('#sheet-body').getByRole('button', { name, exact: true }));
      await act(trigger);
    }
    async function expectResetLayout(height) {
      const bounds = await popover.locator('.sheet').boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= (mobile ? 320 : 1440));
      for (const group of ['machine', 'state', 'message']) {
        const button = reset(group);
        await button.scrollIntoViewIfNeeded();
        const heading = await button.locator('..').boundingBox();
        const box = await button.boundingBox();
        assert.ok(Math.abs(box.x + box.width - heading.x - heading.width) < 1);
        assert.equal(box.height, height);
      }
    }

    await page.goto(origin + '/agents');
    await row(lead.title).waitFor();
    assert.equal(await trigger.getAttribute('data-filtered'), null);
    if (mobile) await act(trigger);
    else await trigger.press('Enter');
    assert.equal(await popover.getAttribute('data-presentation'), mobile ? 'bottom' : 'anchored');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
    if (mobile) {
      assert.equal(await popover.evaluate((dialog) => dialog.matches(':modal')), true);
      await popover.locator('.sheet').evaluate((sheet) =>
        Promise.all(sheet.getAnimations().map((animation) => animation.finished)));
      const box = await popover.locator('.sheet').boundingBox();
      assert.ok(Math.abs(box.y + box.height - 900) < 1);
    } else {
      assert.equal(await popover.evaluate((dialog) => dialog.matches(':popover-open')), true);
      await page.keyboard.press('End');
      assert.equal(await option('message/unsent').evaluate((button) => button === document.activeElement), true);
      await act(trigger);
      await popover.waitFor({ state: 'hidden' });
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
      await trigger.press('Enter');
    }
    assert.match(await option('state/background').innerText(), mobile ? /后台运行/ : /Background/);
    await act(option('state/background'));
    await row(lead.title).waitFor({ state: 'hidden' });
    await act(reset('state'));
    await row(lead.title).waitFor();
    assert.deepEqual(await chosen(), []);
    assert.equal(await reset('state').textContent(), mobile ? '显示全部' : 'Show all');
    assert.equal(await reset('state').getAttribute('aria-disabled'), 'true');
    await expectResetLayout(34);
    if (mobile) {
      await closeFilter();
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
      await act(page.locator('#modules'));
      await act(page.locator('#settings-trigger'));
      const preference = page.getByRole('checkbox', { name: '放大触屏按钮' });
      assert.equal(await preference.isChecked(), false);
      await preference.check();
      await act(page.locator('#settings-close'));
      await act(trigger);
      await expectResetLayout(44);
    }

    if (mobile) await act(option('state/working'));
    else await option('state/working').press('Space');
    await row(working.title).waitFor();
    assert.equal(await row(lead.title).count(), 0);
    assert.equal(await row(done.title).count(), 0);
    assert.deepEqual(await chosen(), ['state/working']);
    await act(option('state/done'));
    await row(done.title).waitFor();
    assert.deepEqual(await chosen(), ['state/done', 'state/working']);
    await act(option('message/unsent'));
    await row(done.title).waitFor({ state: 'hidden' });
    await act(option('machine/peer'));
    await row(working.title).waitFor({ state: 'hidden' });
    assert.equal(await agentRows.count(), 0);
    assert.deepEqual(await chosen(), ['machine/peer', 'state/done', 'state/working', 'message/unsent']);
    await act(reset('message'));
    await row(done.title).waitFor();
    assert.deepEqual(await chosen(), ['machine/peer', 'state/done', 'state/working']);
    if (mobile) await act(reset('state'));
    else {
      await reset('state').press('Enter');
      assert.equal(await reset('state').evaluate((button) => document.activeElement === button), true);
    }
    assert.deepEqual(await chosen(), ['machine/peer']);

    await switchTo(mobile ? '任务' : 'Tasks');
    await taskRows.getByText('Peer todo', { exact: true }).waitFor();
    assert.deepEqual(await visibleTasks(), ['12']);
    await act(option('state/review'));
    await page.locator('#task-rows .empty').waitFor();
    assert.deepEqual(await visibleTasks(), []);
    assert.equal(await option('state/review').locator('.filter-count').textContent(), '0');
    await act(reset('machine'));
    assert.deepEqual(await visibleTasks(), ['11']);
    assert.equal(await option('state/review').locator('.filter-count').textContent(), '1');
    await page.reload();
    await taskRows.getByText('Local review', { exact: true }).waitFor();
    assert.deepEqual(await visibleTasks(), ['11']);
    await act(trigger);
    assert.deepEqual(await chosen(), ['state/review']);
    assert.notEqual(await trigger.getAttribute('data-filtered'), null);

    await switchTo(mobile ? '会话' : 'Sessions');
    await row('Local session').waitFor();
    assert.deepEqual(await chosen(), []);
    await act(option('state/working'));
    await row('Local session').waitFor({ state: 'hidden' });
    await row('Peer session').waitFor();
    await switchTo(mobile ? '任务' : 'Tasks');
    assert.deepEqual(await chosen(), ['state/review']);
    await switchTo(mobile ? '会话' : 'Sessions');
    assert.deepEqual(await chosen(), ['state/working']);
    await act(option('state/working'));
    await row('Local session').waitFor();
    assert.deepEqual(await chosen(), []);
    assert.equal(await trigger.getAttribute('data-filtered'), null);
  });
}

test('old per-tab machine exclusions survive refresh until an explicit selection replaces them', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const nodes = ['local', 'peer'].map((id) => ({ id, name: id, agents: [], state: 'online', snapshotAvailable: true }));
  await page.addInitScript(() => {
    const key = 'workbench.navigation-v1/options';
    if (!sessionStorage.getItem(key)) sessionStorage.setItem(key, JSON.stringify({ access: 'loopback',
      options: { hiddenMachines: ['local', 'peer'], onlyUnsent: true, agentTreeMode: 'machines' } }));
  });
  await page.route('**/api/workspace*', (request) => request.fulfill({ json: { nodes } }));
  const trigger = page.locator('#state-filter-trigger');
  const empty = page.getByText('No machines match these filters.', { exact: true });
  const local = page.locator('[data-filter-key="machine/local"]');
  const peer = page.locator('[data-filter-key="machine/peer"]');
  const message = page.locator('[data-filter-key="message/unsent"]');
  await page.goto(origin + '/agents');
  await empty.waitFor();
  await page.reload();
  await empty.waitFor();
  await trigger.click();
  assert.equal(await local.getAttribute('aria-pressed'), 'false');
  assert.equal(await peer.getAttribute('aria-pressed'), 'false');
  assert.equal(await message.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('[data-filter-reset="machine"]').getAttribute('aria-disabled'), 'false');
  await peer.click();
  await page.locator('#groups .group-name').getByText('peer', { exact: true }).waitFor();
  await page.reload();
  await page.locator('#groups .group-name').getByText('peer', { exact: true }).waitFor();
  assert.equal(await page.locator('#groups .group-name').getByText('local', { exact: true }).count(), 0);
  await trigger.click();
  assert.equal(await peer.getAttribute('aria-pressed'), 'true');
  assert.equal(await message.getAttribute('aria-pressed'), 'true');
});

test('Tasks header filters independently, shares pin state, and restores a detail path', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1920, height: 850 }, serviceWorkers: 'block' });
  const tasks = [
    { id: 13, title: 'Review the patch', state: 'review', pinned: false },
    { id: 12, title: 'Completed delivery', state: 'done', pinned: true },
    { id: 11, title: 'Continue work', state: 'in-progress', pinned: false },
  ];
  const confirmMove = Promise.withResolvers();
  let waitForMove = false;
  await page.route('**/api/**', async (request) => {
    const url = new URL(request.request().url());
    if (url.pathname === '/api/session') return request.continue();
    if (url.pathname === '/api/workspace') return request.fulfill({ json: { nodes: [] } });
    if (url.pathname === '/api/tasks') return request.fulfill({ json: { tasks } });
    if (url.pathname === '/api/tasks/pin-order') {
      const { source, target, before } = request.request().postDataJSON();
      if (waitForMove) await confirmMove.promise;
      const [task] = tasks.splice(tasks.findIndex(({ id }) => id === Number(source)), 1);
      tasks.splice(tasks.findIndex(({ id }) => id === Number(target)) + Number(!before), 0, task);
      if (waitForMove) tasks.find(({ id }) => id === 12).title = 'Completed delivery (confirmed)';
      return request.fulfill({ json: {} });
    }
    if (url.pathname === '/api/tasks/13/pin') {
      tasks[0].pinned = request.request().postDataJSON().pinned;
      return request.fulfill({ json: { pinned: tasks[0].pinned } });
    }
    if (url.pathname === '/api/tasks/13' && request.request().method() === 'DELETE') {
      tasks.splice(tasks.findIndex(({ id }) => id === 13), 1);
      return request.fulfill({ json: {} });
    }
    if (url.pathname === '/api/kanban/13') return request.fulfill({ json: { ...tasks[0], description: 'Validate the result' } });
    return request.fulfill({ json: {} });
  });

  await page.goto(origin + '/tasks');
  const list = page.locator('#workspace #list');
  await list.locator('.task-pinned [data-task="12"]').waitFor();
  const taskIds = () => list.locator('[data-task]').evaluateAll((rows) => rows.map((row) => row.dataset.task));
  assert.deepEqual(await taskIds(), ['12', '13', '11']);
  const colors = await list.locator('.task-row .state-dot').evaluateAll((dots) => dots.map((dot) => getComputedStyle(dot).backgroundColor));
  assert.equal(new Set(colors).size, 3);
  const review = list.locator('[data-task="13"]');
  const reviewLink = review.getByRole('link');
  const reviewMenu = review.getByRole('button', { name: 'More actions', exact: true });
  assert.equal(await reviewMenu.getAttribute('data-tooltip'), 'More actions');
  const actions = page.locator('#sheet-body');
  await list.locator('[data-task="12"]').getByRole('button', { name: 'More actions' }).focus();
  await page.keyboard.press('Tab');
  assert.equal(await reviewLink.evaluate((link) => link.matches(':focus-visible')), true);
  assert.equal(await reviewLink.evaluate((link) => getComputedStyle(link).outlineStyle), 'none');
  assert.equal(await review.evaluate((row) => getComputedStyle(row).outlineStyle), 'solid');
  await page.keyboard.press('Tab');
  assert.equal(await reviewMenu.evaluate((menu) => menu.matches(':focus-visible') && getComputedStyle(menu).outlineStyle === 'solid'), true);
  assert.equal(await review.evaluate((row) => getComputedStyle(row).outlineStyle), 'none');
  await reviewMenu.click();
  await actions.getByRole('button', { name: 'Pin', exact: true }).click();
  await list.locator('.task-pinned [data-task="13"]').waitFor();
  assert.deepEqual(await taskIds(), ['13', '12', '11']);
  const rowActions = await review.locator('.record-actions > *').evaluateAll((items) =>
    items.map((item) => ['pin-grip', 'record-state', 'item-menu'].find((name) => item.classList.contains(name))));
  assert.deepEqual(rowActions, ['pin-grip', 'record-state', 'item-menu']);
  const reviewGrip = review.getByRole('button', { name: 'Reorder Review the patch' });
  const reviewGripBox = await reviewGrip.boundingBox();
  const completed = list.locator('[data-task="12"]');
  const completedBox = await completed.boundingBox();
  await page.mouse.move(reviewGripBox.x + reviewGripBox.width / 2, reviewGripBox.y + reviewGripBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(reviewGripBox.x + reviewGripBox.width / 2 + 3, reviewGripBox.y + reviewGripBox.height / 2);
  assert.equal(await page.locator('.pin-drag-preview').count(), 0);
  await page.mouse.move(completedBox.x + completedBox.width / 2, completedBox.y + completedBox.height * .8, { steps: 5 });
  await completed.and(list.locator('[data-pin-drop="after"]')).waitFor();
  await Promise.all([page.waitForResponse('**/api/tasks/pin-order'), page.mouse.up()]);
  await page.reload();
  await completed.waitFor();
  assert.deepEqual(await taskIds(), ['12', '13', '11']);
  waitForMove = true;
  await reviewGrip.focus();
  const gripFocused = () => page.evaluate(() =>
    document.activeElement?.matches('[data-task="13"] .pin-grip'));
  try {
    await Promise.all([page.waitForRequest('**/api/tasks/pin-order'), page.keyboard.press('ArrowUp')]);
    assert.deepEqual(await taskIds(), ['13', '12', '11']);
    assert.equal(await gripFocused(), true);
  } finally {
    confirmMove.resolve();
  }
  await completed.getByText('Completed delivery (confirmed)').waitFor();
  assert.deepEqual(await taskIds(), ['13', '12', '11']);
  assert.equal(await gripFocused(), true);
  const header = list.locator('#home-bar');
  const filterSlot = header.locator('#state-filter-slot');
  const filter = filterSlot.locator('[data-filter="review"]:visible');
  const board = header.locator('#kanban-trigger');
  const search = header.locator('#search-trigger');
  assert.ok((await filterSlot.boundingBox()).x < (await search.boundingBox()).x);
  assert.ok((await search.boundingBox()).x < (await board.boundingBox()).x);
  await filterSlot.locator('#state-filter-trigger').click();
  await filter.click();
  assert.deepEqual(await taskIds(), ['13']);
  await page.setViewportSize({ width: 1024, height: 850 });
  await filter.click();
  assert.deepEqual(await taskIds(), ['13', '12', '11']);
  await page.keyboard.press('Escape');
  await list.getByRole('link', { name: /Review the patch/ }).click();
  await page.locator('#task-view').getByText('Validate the result').waitFor();
  assert.equal(new URL(page.url()).pathname, '/tasks/13');
  await page.reload();
  await page.locator('#task-view').getByText('Validate the result').waitFor();
  await list.locator('.task-pinned [data-task="13"]').waitFor();
  const detailAction = page.locator('#detail #back');
  assert.equal(await detailAction.getAttribute('aria-label'), 'Close details');
  await list.getByRole('link', { name: /Continue work/ }).click();
  await page.waitForURL('**/tasks/11');
  assert.equal(await detailAction.getAttribute('aria-label'), 'Back to previous detail');
  await detailAction.click();
  await page.waitForURL('**/tasks/13');
  await page.locator('#task-view').getByText('Validate the result').waitFor();
  await reviewMenu.click();
  await actions.getByRole('button', { name: 'Unpin', exact: true }).click();
  await list.locator('.task-pinned [data-task="13"]').waitFor({ state: 'detached' });
  assert.equal(await review.count(), 1);
  await reviewMenu.click();
  await actions.getByRole('button', { name: 'Delete task', exact: true }).click();
  await actions.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await review.count(), 1);
  await reviewMenu.click();
  await actions.getByRole('button', { name: 'Delete task', exact: true }).click();
  await Promise.all([page.waitForResponse('**/api/tasks/13'),
    actions.getByRole('button', { name: 'Delete task', exact: true }).click()]);
  await review.waitFor({ state: 'detached' });
  await page.waitForURL('**/tasks');
  await page.locator('#workspace-welcome').waitFor();
});

test('Tasks shares the resizable Workspace sidebar and follows Core sort receipts', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 850 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5500);
  const cards = ['blocked', 'review', 'done', 'in-progress', 'todo', 'backlog', 'review']
    .map((state, index) => ({ id: index + 1, state, title: 'Task ' + (index + 1), pinned: index === 5 }));
  const orders = {
    'number-asc': [6, 1, 2, 3, 4, 5, 7],
    'number-desc': [6, 7, 5, 4, 3, 2, 1],
    priority: [6, 1, 7, 2, 3, 4, 5],
  };
  let sort = 'number-desc';
  const changes = [];
  await page.route('**/api/**', (request) => {
    const url = new URL(request.request().url());
    if (url.pathname === '/api/session') return request.continue();
    if (url.pathname === '/api/workspace') return request.fulfill({ json: { nodes: [] } });
    if (url.pathname === '/api/tasks') {
      return request.fulfill({ json: { sort, tasks: orders[sort].map((id) => cards[id - 1]) } });
    }
    if (url.pathname === '/api/tasks/sort') {
      sort = request.request().postDataJSON().sort;
      changes.push(sort);
      return request.fulfill({ json: { sort } });
    }
    return request.fulfill({ json: {} });
  });

  await page.goto(origin + '/agents');
  const sidebar = page.locator('#workspace #list');
  await sidebar.waitFor();
  await sidebar.evaluate((element) => { element.dataset.testSidebar = 'shared'; });
  const separator = page.locator('[data-resize-panel="list"]');
  await separator.press('ArrowRight');
  const width = (await sidebar.boundingBox()).width;
  await page.locator('#modules').click();
  await page.locator('#sheet-body').getByRole('button', { name: 'Tasks', exact: true }).click();
  assert.equal(await sidebar.getAttribute('data-test-sidebar'), 'shared');
  assert.equal((await sidebar.boundingBox()).width, width);
  await sidebar.locator('[data-task="6"]').waitFor();
  const visibleIds = () => sidebar.locator('[data-task]').evaluateAll((rows) => rows.map((row) => Number(row.dataset.task)));
  assert.deepEqual(await visibleIds(), orders['number-desc']);

  const trigger = sidebar.locator('#workspace-sort-trigger');
  const choices = page.locator('#sheet-body');
  for (const [label, mode] of [['Task number · Ascending', 'number-asc'], ['Status priority', 'priority'], ['Task number · Descending', 'number-desc']]) {
    await trigger.click();
    const selected = choices.locator('[aria-current="true"]');
    assert.equal(await selected.count(), 1);
    await choices.getByRole('button', { name: label, exact: true }).click();
    await trigger.and(page.getByRole('button', { name: 'View options · ' + label, exact: true })).waitFor();
    assert.deepEqual(await visibleIds(), orders[mode]);
  }
  assert.deepEqual(changes, ['number-asc', 'priority', 'number-desc']);

  sort = 'priority';
  await trigger.and(page.getByRole('button', { name: 'View options · Status priority', exact: true })).waitFor();
  assert.deepEqual(await visibleIds(), orders.priority);
  await page.reload();
  await sidebar.locator('[data-task="6"]').waitFor();
  assert.equal((await sidebar.boundingBox()).width, width);
  assert.deepEqual(await visibleIds(), orders.priority);
});

test('the shared toolbar opens Kanban on every page, sorts Agents, and creates a task', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 850 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6500);
  const direction = '01944000-1111-7777-aaaa-555555555555';
  const node = { id: 'local', name: 'Local machine', state: 'online',
    snapshotAvailable: true, agentSessionCreation: true, agentGoalCreation: true, terminalSessionCreation: true, directionSubdirectionCreation: true,
    sidebar: { sort: 'grouped', directionLaunch: true, agentRows: [] },
    sessions: [{ id: '$2', title: 'Delivery', pane: { key: '1.2.3.4', direction } }], agents: [] };
  const remote = { id: 'peer', name: 'Remote machine', state: 'online', snapshotAvailable: true,
    sidebar: { sort: 'grouped', agentRows: [] }, sessions: [], agents: [] };
  const nodes = [node, remote, { id: 'offline', name: 'Offline machine', state: 'offline' }];
  let task;
  let releaseTask;
  const taskDelay = new Promise((resolve) => { releaseTask = resolve; });
  const agentSortWrites = [];
  await page.route('**/api/**', async (request) => {
    const { pathname } = new URL(request.request().url());
    if (pathname === '/api/session') return request.continue();
    if (pathname === '/api/workspace') return request.fulfill({ json: { nodes } });
    if (pathname === '/api/sidebar-sort') {
      const { node, sort } = request.request().postDataJSON();
      assert.ok(['local', 'peer'].includes(node));
      assert.equal(sort, 'prioritized');
      agentSortWrites.push(node);
      nodes.find(({ id }) => id === node).sidebar.sort = sort;
      return request.fulfill({ json: {} });
    }
    if (pathname === '/api/tasks' && request.request().method() === 'POST') {
      const { title, description, requestId } = request.request().postDataJSON();
      assert.match(requestId, /^[0-9a-f-]{36}$/);
      await taskDelay;
      task = { id: 42, title, description, state: 'backlog', history: [] };
      return request.fulfill({ status: 201, json: { id: task.id, title } });
    }
    if (pathname === '/api/tasks' || pathname === '/api/kanban') {
      return request.fulfill({ json: { tasks: task ? [task] : [] } });
    }
    if (pathname === '/api/kanban/42') return request.fulfill({ json: task });
    return request.fulfill({ json: {} });
  });

  await page.goto(origin + '/agents');
  const header = page.locator('#home-bar');
  const sort = header.locator('#workspace-sort-trigger');
  await sort.waitFor();
  assert.deepEqual(await header.locator('#workspace-actions > :not([hidden])').evaluateAll((items) => items.map((item) => item.id)),
    ['state-filter-slot', 'workspace-sort-trigger', 'search-trigger', 'notification-trigger', 'kanban-trigger', 'new-agent']);
  await sort.click();
  assert.deepEqual(await page.getByRole('group', { name: 'Sort', exact: true }).locator('.choice').allTextContents(), ['By Tag', 'By Priority']);
  assert.deepEqual(await page.getByRole('group', { name: 'Tree layout', exact: true }).locator('.choice').allTextContents(), ['One tree across machines', 'Separate tree for each machine']);
  await page.locator('#sheet-body').getByRole('button', { name: 'By Priority', exact: true }).click();
  await page.getByRole('button', { name: 'View options · By Priority', exact: true }).waitFor();
  assert.deepEqual(agentSortWrites.sort(), ['local', 'peer']);
  assert.equal(await page.locator('#groups .group-sort').count(), 0);

  const board = page.locator('#kanban-board-dialog');
  for (const [key, path] of [['2', 'tasks'], ['3', 'sessions'], ['1', 'agents']]) {
    await page.keyboard.press('ControlOrMeta+' + key);
    await page.waitForURL((url) => url.pathname.split('/')[1] === path);
    await header.locator('#kanban-trigger').click();
    await board.waitFor();
    assert.equal(new URL(page.url()).pathname.split('/')[1], path);
    if (path === 'tasks') {
      await board.getByRole('button', { name: 'Filter by task status · All statuses' }).click();
      await page.locator('#picker-options').getByRole('button', { name: 'Blocked', exact: true }).click();
      await board.getByRole('button', { name: 'Filter by task status · Blocked' }).waitFor();
      assert.equal(await board.locator('.kanban-lane').count(), 1);
    }
    await board.locator('#kanban-close').click();
    await board.waitFor({ state: 'hidden' });
  }

  await header.locator('#new-agent').click();
  const menu = page.locator('#sheet-body');
  assert.deepEqual(await menu.locator('.choice').allTextContents(), ['New Agent', 'Add to existing session']);
  await menu.getByRole('button', { name: 'New Agent', exact: true }).click();
  await page.locator('#sheet-title').filter({ hasText: 'New Agent' }).waitFor();
  await menu.getByRole('button', { name: 'New Agent', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+3');
  await page.waitForURL('**/sessions');
  await header.locator('#new-agent').click();
  assert.deepEqual(await menu.locator('.choice').allTextContents(), ['Session', 'Window', 'Pane']);
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+2');
  await page.waitForURL('**/tasks');
  await header.locator('#new-agent').click();
  assert.deepEqual(await menu.locator('.choice').allTextContents(), ['Task']);
  assert.ok((await page.locator('#overlay > .sheet').boundingBox()).width < 160);
  await menu.getByRole('button', { name: 'Task', exact: true }).click();
  await menu.getByRole('textbox', { name: 'Task title' }).fill('Verify the new toolbar');
  await menu.getByRole('textbox', { name: 'Task brief' }).fill('Confirm all the creation paths.');
  await menu.getByRole('button', { name: 'Create task', exact: true }).click();
  const progress = page.locator('.creation-progress:popover-open');
  await progress.getByText('Creating task…').waitFor();
  releaseTask();
  await progress.waitFor({ state: 'hidden' });
  await page.waitForURL('**/tasks/42');
  await page.locator('#task-view').getByText('Confirm all the creation paths.').waitFor();
  assert.equal(task.state, 'backlog');
});

test('Favorites uses the same record rows as Agents, Sessions and Tasks on desktop and touch screens', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const pane = { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2', index: 0 };
  const agent = { id: 'fixture', title: 'Agent fixture', kind: 'codex', state: 'idle', chat: true,
    thread: '01944000-1111-7777-aaaa-555555555555', pane };
  const session = { id: '$2', title: 'Session fixture', pane, windows: [{ id: '@3', index: 0, panes: [pane] }] };
  const task = { id: 42, title: 'Task fixture', state: 'todo' };
  const favorite = { kind: 'file', node: 'local', path: '/fixture/report.md', name: 'Favorite fixture' };
  const { origin, browser } = await fixture(t, (method) => {
    if (method === 'catalog') return { snapshotAvailable: true, agents: [agent], sessions: [session] };
    if (method === 'favorite-file-preview') return {
      name: 'report.md', path: favorite.path, mime: 'text/markdown', content: Buffer.from('# Favorite report').toString('base64'),
    };
    return {};
  });
  const saved = await fetch(origin + '/api/favorites', { method: 'POST', headers: {
    Origin: origin, 'Content-Type': 'application/json',
  }, body: JSON.stringify(favorite) });
  assert.equal(saved.status, 200);

  for (const mobile of [false, true]) await t.test(mobile ? '390px touch' : 'desktop', async () => {
    const page = await browser.newPage({ serviceWorkers: 'block', isMobile: mobile, hasTouch: mobile,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 850 } });
    try {
      page.setDefaultTimeout(5000);
      await page.route('**/api/tasks', (route) => route.fulfill({ json: { tasks: [task] } }));
      const click = (locator) => mobile ? locator.tap() : locator.click();
      const styles = [];
      await page.goto(origin + '/agents');
      for (const [module, title] of [['Agents', agent.title], ['Sessions', session.title],
        ['Tasks', task.title], ['Favorites', favorite.name]]) {
        if (module !== 'Agents') {
          await click(page.locator('#modules'));
          await click(page.locator('#overlay').getByRole('button', { name: module, exact: true }));
        }
        const titleElement = page.locator('#list').getByText(title, { exact: true });
        await titleElement.waitFor();
        styles.push(await titleElement.evaluate((text) => {
          const row = text.closest('.record-row');
          if (!row) return null;
          const open = row.querySelector('.record-open');
          const icon = open.querySelector('.agent-tag');
          return [getComputedStyle(row).borderRadius, getComputedStyle(open).minHeight,
            getComputedStyle(text).fontWeight, getComputedStyle(icon).width, getComputedStyle(icon).height];
        }));
      }
      assert.ok(styles[0]);
      assert.deepEqual(styles[3], styles[0], 'Favorites row styles match Agents');
      assert.deepEqual(styles[3], styles[1], 'Favorites row styles match Sessions');
      assert.deepEqual(styles[3], styles[2], 'Favorites row styles match Tasks');

      const list = page.locator('#favorite-rows').getByRole('list');
      const row = list.getByRole('listitem');
      const open = row.getByRole('button', { name: favorite.name, exact: true });
      const menu = row.getByRole('button', { name: 'More actions', exact: true });
      assert.equal(await row.locator('.record-actions').getByRole('button').count(), 1);
      assert.equal(await row.getByRole('button', { name: 'Remove Favorite fixture from Favorites' }).count(), 0);
      assert.equal(await open.getAttribute('aria-current'), null);
      if (mobile) {
        const size = await menu.boundingBox();
        assert.ok(size.width >= 40 && size.height >= 44);
        await open.tap();
      } else {
        await open.press('Enter');
      }
      const panel = page.locator('#link-panel');
      await panel.getByRole('heading', { name: 'Favorite report' }).waitFor();
      assert.equal(await page.locator('#favorite-rows .record-open').getAttribute('aria-current'), 'true');
      if (mobile) {
        await panel.getByRole('button', { name: 'Back to Favorites' }).tap();
        assert.ok(await open.evaluate((button) => button === document.activeElement));
        assert.equal(await open.getAttribute('aria-current'), null);
      }
    } finally { await page.close(); }
  });
});

test('page paths restore the same Agent, browser history, and expanded Sessions after refresh',
  { skip: !playwright, timeout: 30_000 }, async (t) => {
    const { origin, browser } = await fixture(t);
    const record = (id, title, part, thread) => ({
      id, title, thread, kind: 'codex', state: 'idle', chat: true,
      pane: { key: '1.2.' + part + '.4', pane: '%' + part, window: '@' + part, session: '$2', index: 0 },
    });
    const first = record('one', 'First conversation', 5, '01944000-1111-7777-aaaa-555555555555');
    let second = record('two', 'Second conversation', 6, '01944000-1111-7777-aaaa-666666666666');
    const testPage = async (viewport, mobile = false) => {
      const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
      page.setDefaultTimeout(6500);
      await page.route('**/api/**', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/api/session') return route.continue();
        if (url.pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
          id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true,
          agents: [first, second], pinnedAgents: [second], sessions: [{
            id: '$2', title: 'Test session', pane: first.pane,
            windows: [
              { id: first.pane.window, index: 1, title: 'Test window', panes: [first.pane] },
              { id: second.pane.window, index: 2, title: 'Other window', panes: [second.pane] },
            ],
          }],
        }] } });
        if (url.pathname === '/api/history') return route.fulfill({ json: {
          before: null, messages: [{ id: 1, role: 'user', text: url.searchParams.get('thread') === first.thread ? 'First history' : 'Second history' }],
        } });
        return route.fulfill({ json: {} });
      });
      await page.goto(origin);
      return page;
    };
    const desktop = await testPage({ width: 1440, height: 900 });
    const group = desktop.locator('#groups');
    const desktopInput = desktop.locator('#chat-input');
    const detail = (page, title) => page.locator('#detail-name').getByText(title, { exact: true }).waitFor();
    const welcome = desktop.locator('#workspace-welcome img');
    await welcome.waitFor();
    const welcomePosition = await welcome.boundingBox();
    assert.equal(await group.locator('.group-header > h3 button').count(), 0);
    await group.getByText(first.title, { exact: true }).click();
    assert.equal(await desktopInput.evaluate((field) => field === document.activeElement), true);
    await desktop.keyboard.insertText('Typed on open');
    assert.equal(await desktopInput.inputValue(), 'Typed on open');
    const firstPath = new URL(desktop.url()).pathname;
    assert.match(firstPath, /^\/agents\/[a-f0-9-]{36}$/);
    await group.getByText(second.title, { exact: true }).click();
    const secondPath = new URL(desktop.url()).pathname;
    assert.notEqual(secondPath, firstPath);
    assert.ok(!secondPath.includes(second.thread));
    assert.match(await desktop.locator('#back').getAttribute('aria-label'), /First conversation/);
    second = record('resumed', second.title, 7, second.thread);
    await desktop.reload();
    await detail(desktop, second.title);
    await desktop.locator('#messages').getByText('Second history').waitFor();
    assert.equal(new URL(desktop.url()).pathname, secondPath);
    await desktop.goBack();
    await detail(desktop, first.title);
    await desktop.goForward();
    await detail(desktop, second.title);

    await desktop.locator('#modules').click();
    await desktop.locator('#sheet-body').getByRole('button', { name: 'Sessions', exact: true }).click();
    assert.equal(new URL(desktop.url()).pathname, '/sessions');
    assert.deepEqual(await welcome.boundingBox(), welcomePosition);
    const session = group.getByText('Test session', { exact: true });
    await session.click();
    assert.equal(await group.locator('.session-window').count(), 2);
    assert.equal(await group.locator('.pane-row').count(), 0);
    const window = group.getByRole('button', { name: '1: Test window', exact: true });
    await window.click();
    await group.locator('.pane-row').waitFor();
    const firstPane = group.locator('.session-pane .record-copy').first();
    const horizontal = async (locator) => (await locator.boundingBox()).x;
    assert.equal(await horizontal(window.locator('.record-copy')) - await horizontal(session), 8);
    assert.equal(await horizontal(firstPane) - await horizontal(window.locator('.record-copy')), 8);
    await group.locator('.pane-row').click();
    assert.equal(await desktop.locator('#back').getAttribute('aria-label'), 'Close details');
    const sessionPath = new URL(desktop.url()).pathname;
    assert.match(sessionPath, /^\/sessions\/[a-f0-9-]{36}$/);
    await desktop.reload();
    await group.locator('.pane-row').waitFor();
    assert.equal(new URL(desktop.url()).pathname, sessionPath);
    await desktop.locator('#back').click();
    await welcome.waitFor();
    assert.equal(await desktop.locator('#back').isVisible(), false);
    assert.deepEqual(await welcome.boundingBox(), welcomePosition);
    await desktop.locator('#modules').click();
    await desktop.locator('#sheet-body').getByRole('button', { name: 'Tasks', exact: true }).click();
    assert.deepEqual(await welcome.boundingBox(), welcomePosition);
    await desktop.close();

    const mobile = await testPage({ width: 390, height: 844 }, true);
    await mobile.locator('#groups').getByText(first.title, { exact: true }).tap();
    await detail(mobile, first.title);
    assert.equal(await mobile.locator('#chat-input').evaluate((field) => field === document.activeElement), true);
    await mobile.reload();
    await detail(mobile, first.title);
    assert.equal(await mobile.locator('#detail').isVisible(), true);
    assert.equal(await mobile.locator('#list').isVisible(), false);
    await mobile.close();
  });

test('pinned Sessions share pointer and keyboard sorting while expanded descendants stay with their session', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const sessions = ['Alpha', 'Bravo', 'Unpinned'].map((title, index) => {
    const pane = { key: '1.2.' + index + '.4', pane: '%' + index, window: '@' + index, session: '$' + index, index: 0 };
    return { id: pane.session, title, state: 'idle', agentCount: 0, pane,
      windows: [{ id: pane.window, index: 0, title: title + ' window', panes: [pane] }] };
  });
  const ids = sessions.map(({ id }) => id);
  const { origin, browser } = await fixture(t, (method) => method === 'catalog' ? {
    snapshotAvailable: true, sessions, sidebar: { sort: 'grouped', sessionRows: ids, pinnedSessions: ids.slice(0, 2) },
  } : {});
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1440, height: 844 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    try {
      await page.goto(origin + '/sessions');
      const pinned = page.locator('.pinned-records');
      const alpha = pinned.locator('.session-record .record-open').filter({ hasText: 'Alpha' });
      await alpha.waitFor();
      const titles = () => pinned.locator('.session-record .record-copy b').allTextContents();
      assert.deepEqual(await titles(), ['Alpha', 'Bravo']);
      assert.equal(await page.locator('.group > .session-record .pin-grip').count(), 0);
      const rejected = await page.evaluate(() => fetch('/api/pinned-session-order', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ node: 'local', source: 'session/1.2/$2', target: 'session/1.2/$0', before: true }),
      }).then((res) => res.status));
      assert.equal(rejected, 409);
      await pinned.locator('.session-record .record-open').filter({ hasText: 'Bravo' }).click();
      const tree = pinned.locator('.pane-tree');
      const grip = await alpha.boundingBox();
      const target = await tree.boundingBox();
      const start = [Math.round(grip.x + grip.width / 2), Math.round(grip.y + grip.height / 2)];
      const end = [Math.round(target.x + target.width / 2), Math.round(target.y + target.height / 2)];
      let release;
      if (mobile) {
        const cdp = await page.context().newCDPSession(page);
        const touch = (type, point) => cdp.send('Input.dispatchTouchEvent', {
          type, touchPoints: point ? [{ x: point[0], y: point[1] }] : [],
        });
        await touch('touchStart', start);
        await page.locator('.pin-drag-preview').waitFor();
        await touch('touchMove', end);
        release = () => touch('touchEnd');
      } else {
        await page.mouse.move(...start);
        await page.mouse.down();
        await page.mouse.move(...end, { steps: 5 });
        release = () => page.mouse.up();
      }
      await pinned.locator('.pane-tree[data-pin-drop="after"]').waitFor();
      const saved = () => page.waitForResponse((res) => res.url().endsWith('/api/pinned-session-order') && res.ok());
      await Promise.all([saved(), release()]);
      assert.deepEqual(await titles(), ['Bravo', 'Alpha']);
      assert.equal(await tree.evaluate((element) => element.previousElementSibling.querySelector('b').textContent), 'Bravo');
      await page.reload();
      await alpha.waitFor();
      assert.deepEqual(await titles(), ['Bravo', 'Alpha']);
      await alpha.focus();
      await Promise.all([saved(), page.keyboard.press('Alt+ArrowUp')]);
      assert.deepEqual(await titles(), ['Alpha', 'Bravo']);
      await page.waitForFunction(() => document.activeElement?.querySelector('b')?.textContent === 'Alpha');
    } finally {
      await page.close();
    }
  }
});

for (const touch of [false, true]) test('Pinned divider resizes, persists and resets with ' + (touch ? 'touch' : 'mouse'), {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const agents = Array.from({ length: 28 }, (_, index) => ({
    id: 'agent-' + index, title: 'Agent ' + index, session: 'Workbench', kind: 'codex', state: 'idle',
    pane: { key: '1.2.3.' + index, pane: '%' + index, window: '@' + index, session: '$0' },
  }));
  const { origin, browser } = await fixture(t, (method) => method === 'catalog' ? {
    agents, pinnedAgents: agents.slice(0, 15),
  } : {}, { showScrollbars: true });
  const page = await browser.newPage({ serviceWorkers: 'block', hasTouch: touch, isMobile: touch,
    viewport: { width: touch ? 390 : 1280, height: 800 } });
  page.setDefaultTimeout(4500);
  try {
    const rail = page.locator('#agent-pins');
    const divider = page.locator('#groups .pin-divider');
    await page.goto(origin + '/agents');
    await divider.waitFor();
    const initial = (await rail.boundingBox()).height;
    const check = (height) => page.waitForFunction((expected) =>
      Math.abs(document.querySelector('#agent-pins').offsetHeight - expected) <= 1, height);
    const grip = await divider.boundingBox();
    const x = grip.x + grip.width / 2;
    const y = grip.y + grip.height / 2;
    if (touch) {
      const cdp = await page.context().newCDPSession(page);
      for (const [type, delta] of [['touchStart', 0], ['touchMove', 140], ['touchEnd', null]]) {
        await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: delta === null ? [] : [{ x, y: y + delta }] });
      }
    } else {
      for (const direction of ['ltr', 'rtl']) {
        await page.evaluate((dir) => { document.documentElement.dir = dir; }, direction);
        const bounds = await divider.boundingBox();
        const center = bounds.x + bounds.width / 2;
        await page.mouse.move(center, y + 32);
        await page.locator('#groups:not([data-pin-scroll])').waitFor();
        const outer = await divider.boundingBox();
        await page.mouse.move(center, y - 32);
        await page.locator('#groups[data-pin-scroll]').waitFor();
        assert.deepEqual(await divider.boundingBox(), outer, direction);
        await page.mouse.move(center, y);
        await page.locator('#groups:not([data-pin-scroll])').waitFor();
        assert.deepEqual(await divider.boundingBox(), outer, direction);
      }
      await page.evaluate(() => { document.documentElement.dir = 'ltr'; });
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + 140, { steps: 4 });
      await page.mouse.up();
    }
    await check(initial + 140);
    await page.reload();
    await check(initial + 140);
    await page.locator('#groups').evaluate((list) => { list.scrollTop = 120; });
    const bottom = await rail.boundingBox();
    assert.ok(Math.abs((await divider.boundingBox()).y - bottom.y - bottom.height) < 1);
    await divider.press('ArrowUp');
    await check(initial + 128);
    await divider.press('End');
    await page.waitForFunction(() => {
      const pins = document.querySelector('#agent-pins');
      const remaining = pins.parentElement.clientHeight - pins.offsetHeight;
      return remaining >= 112 && remaining < 150;
    });
    if (touch) await divider.press('Enter');
    else await divider.dblclick();
    await check(initial);
    assert.equal(await rail.locator('.record-row').count(), 15);
  } finally { await page.close(); }
});

test('many Agent pins leave ordinary rows visible and the last pin reachable after resize', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const agents = Array.from({ length: 28 }, (_, index) => ({
    id: 'agent-' + index, title: 'Agent ' + index, session: 'Workbench', kind: 'codex', state: 'idle',
    pane: { key: '1.2.3.' + index, pane: '%' + index, window: '@' + index, session: '$0' },
  }));
  const { origin, browser } = await fixture(t, (method) => method === 'catalog' ? {
    agents, pinnedAgents: agents.slice(0, 15),
  } : {});
  const page = await browser.newPage({ serviceWorkers: 'block' });
  try {
    await page.goto(origin + '/agents');
    const rail = page.locator('#agent-pins');
    const rows = rail.locator('.record-row');
    await rows.nth(14).waitFor();
    for (const [width, height] of [[1280, 900], [390, 600]]) {
      await page.setViewportSize({ width, height });
      await page.waitForFunction(() => {
        const panel = document.querySelector('#agent-pins');
        return panel.clientHeight > 0 && panel.tabIndex === 0 && panel.clientHeight <= panel.parentElement.clientHeight / 3 + 1;
      });
      await page.locator('#agent-rows .record-row').first().waitFor();
      await page.evaluate(() => document.fonts.ready);
      await settleLayoutFrames(page);
      await rail.press('End');
      // A responsive layout change can replace the rows between separate
      // Playwright calls. Check the entire visible layout in one frame.
      await page.waitForFunction((height) => {
        const panel = document.querySelector('#agent-pins');
        const pins = panel.querySelectorAll('.record-row');
        const last = pins[14];
        const ordinary = document.querySelector('#agent-rows .record-row');
        return pins.length === 15 && last.getClientRects().length && ordinary?.getClientRects().length
          && panel.scrollHeight > panel.clientHeight
          && panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 1
          && last.getBoundingClientRect().top >= panel.getBoundingClientRect().top
          && ordinary.getBoundingClientRect().top < height;
      }, height);
    }
  } finally { await page.close(); }
});

test('touch can scroll from an Agent row, then lift, move, or cancel a pinned Agent', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const pins = Array.from({ length: 14 }, (_, index) => ({
    id: 'agent-' + index, title: 'Agent ' + index, session: 'Workbench', kind: 'codex', state: 'idle',
    pane: { key: '1.2.3.' + index, pane: '%' + index, window: '@' + index, session: '$0' },
  }));
  pins[0] = { ...pins[0], title: 'Inbox', session: 'Inbox', expert: true, direction: 'inbox' };
  let snapshotMissing = false;
  const { origin, browser, store } = await fixture(t, (method, args) => method === 'catalog' ? {
    snapshotAvailable: !(snapshotMissing && args.fresh), agents: pins, pinnedAgents: pins,
  } : {});
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, point) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
  const center = async (locator, fraction = .5) => {
    const { x, y, width, height } = await locator.boundingBox();
    return { x: Math.round(x + width / 2), y: Math.round(y + height * fraction) };
  };
  const pinned = page.locator('.pinned-records');
  const pinScroll = page.locator('#agent-pins');
  const heading = pinned.locator(':scope > .subheading');
  const row = (title) => pinned.locator('.record-row').filter({ has: page.getByText(title, { exact: true }) });
  const titles = () => pinned.locator('.record-copy b').allTextContents();
  const first = row('Agent 1');
  const second = row('Agent 2');
  const grip = first.locator('.record-open');
  const preview = page.locator('.pin-drag-preview');
  await page.goto(origin + '/agents');
  await grip.waitFor();
  assert.equal(await row('Inbox').locator('.pin-grip').count(), 0);
  await first.locator('.record-open').tap();
  await page.locator('#workspace[data-mobile-view="detail"]').waitFor();
  await page.goBack();
  await grip.waitFor();

  const swipeStart = await center(row('Agent 4').locator('.record-open'));
  await touch('touchStart', swipeStart);
  for (const delta of [25, 50, 75, 110]) {
    await touch('touchMove', { x: swipeStart.x, y: swipeStart.y - delta });
  }
  assert.equal(await pinned.locator('[data-pin-dragging]').count(), 0, 'a quick swipe must not lift a pin');
  await touch('touchEnd');
  await page.waitForFunction(() => document.querySelector('#agent-pins').scrollTop > 30);
  assert.ok(Math.abs((await heading.boundingBox()).y - (await pinScroll.boundingBox()).y) <= 1);
  assert.deepEqual(store.pinnedOrders('agent'), {});

  // Reload also stops native scroll momentum before testing a second gesture.
  await page.reload();
  await grip.waitFor();
  let start = await center(grip);
  const initialBox = await first.boundingBox();
  await touch('touchStart', start);
  assert.equal(await preview.count(), 0);
  await preview.waitFor();
  assert.equal(await preview.locator('.record-copy b').textContent(), 'Agent 1');
  assert.equal(await preview.evaluate((element) => element.inert && getComputedStyle(element).transitionDuration === '0s'), true);
  assert.deepEqual(await first.boundingBox(), initialBox);
  assert.equal(await first.locator('.record-title-group').evaluate((element) => getComputedStyle(element).opacity), '0');
  const initialPreview = await preview.boundingBox();
  const edge = await center(pinScroll, .98);
  await touch('touchMove', edge);
  await page.waitForFunction(() => document.querySelector('#agent-pins').scrollTop > 40);
  assert.ok(Math.abs((await preview.boundingBox()).y - initialPreview.y - (edge.y - start.y)) <= 1);
  await touch('touchMove', await center(heading));
  await page.waitForFunction(() => document.querySelector('#agent-pins').scrollTop === 0);
  await page.locator('.pin-drop-line').waitFor({ state: 'hidden' });
  // A catalog refresh may update the data, but must leave the drag's elements in place.
  pins[3] = { ...pins[3], title: 'Updated Agent 3' };
  await page.waitForResponse(async (res) => res.url().endsWith('/api/workspace') && res.ok()
    && (await res.json()).nodes[0].pinnedAgents.some((pin) => pin.title === 'Updated Agent 3'));
  assert.equal(await preview.locator('.record-copy b').textContent(), 'Agent 1');
  assert.equal(await row('Updated Agent 3').count(), 0);
  await touch('touchCancel');
  await preview.waitFor({ state: 'detached' });
  await row('Updated Agent 3').waitFor({ state: 'attached' });
  assert.equal(await pinned.locator('[data-pin-dragging], [data-pin-drop]').count(), 0);
  assert.deepEqual(store.pinnedOrders('agent'), {});

  await pinScroll.evaluate((element) => { element.scrollTop = 0; });
  start = await center(grip);
  await touch('touchStart', start);
  await preview.waitFor();
  await touch('touchMove', await center(second, .8));
  await second.and(pinned.locator('[data-pin-drop="after"]')).waitFor();
  assert.equal(await page.locator('.pin-drop-line').isVisible(), true);
  snapshotMissing = true;
  await Promise.all([page.waitForResponse((res) => res.url().endsWith('/api/pinned-agent-order') && res.status() === 503),
    touch('touchEnd')]);
  await page.getByText('The node snapshot is unavailable.', { exact: true }).waitFor();
  assert.deepEqual((await titles()).slice(0, 3), ['Inbox', 'Agent 1', 'Agent 2']);
  assert.deepEqual(store.pinnedOrders('agent'), {});

  snapshotMissing = false;
  await touch('touchStart', await center(grip));
  await preview.waitFor();
  await touch('touchMove', await center(second, .8));
  await second.and(pinned.locator('[data-pin-drop="after"]')).waitFor();
  const saved = () => page.waitForResponse((res) => res.url().endsWith('/api/pinned-agent-order') && res.ok());
  await Promise.all([saved(), touch('touchEnd')]);
  await preview.waitFor({ state: 'detached' });
  await page.reload();
  await grip.waitFor();
  assert.deepEqual((await titles()).slice(0, 3), ['Inbox', 'Agent 2', 'Agent 1']);
  await grip.focus();
  await Promise.all([saved(), page.keyboard.press('Alt+ArrowUp')]);
  assert.deepEqual((await titles()).slice(0, 3), ['Inbox', 'Agent 1', 'Agent 2']);
});

async function assertPinnedColumns(page, pinnedSelector, ordinarySelector, includeIcon = true) {
  await page.waitForFunction(({ pinnedSelector, ordinarySelector, includeIcon }) => {
    const pin = document.querySelector(pinnedSelector);
    const regular = document.querySelector(ordinarySelector);
    const columns = ['.item-menu', '.state-dot'];
    if (includeIcon) columns.push('.agent-tag');
    const rail = pin?.closest('.pinned-list')?.getBoundingClientRect();
    const row = regular?.getBoundingClientRect();
    return rail && row && rail.left <= row.left && rail.right >= row.right
      && columns.every((column) => {
      const a = pin?.querySelector(column)?.getBoundingClientRect();
      const b = regular?.querySelector(column)?.getBoundingClientRect();
      return a?.width > 0 && b?.width > 0 && Math.abs(a.left - b.left) <= .25 && Math.abs(a.right - b.right) <= .25;
    });
  }, { pinnedSelector, ordinarySelector, includeIcon });
}

test('the whole Pinned area stays sticky inside the full-height task list', {
  skip: !playwright, timeout: 38_000,
}, async (t) => {
  const cards = Array.from({ length: 54 }, (_, index) => ({
    id: index + 1, title: 'Test task ' + (index + 1), state: 'todo',
  }));
  let count = 0;
  let empty = false;
  const { origin, browser } = await fixture(t, (method) => method === 'tasks' ? {
    tasks: empty ? [] : cards.map((card, index) => ({ ...card, pinned: index < count })),
  } : {});
  for (const mobile of [false, true]) {
    count = 0;
    empty = false;
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1440, height: 780 }, hasTouch: mobile,
      isMobile: mobile, colorScheme: mobile ? 'dark' : 'light', serviceWorkers: 'block' });
    try {
      page.setDefaultTimeout(6500);
      if (mobile) await setToolbarSafeArea(page);
      await page.goto(origin + '/tasks');
      const rail = page.locator('#task-pins');
      const rack = page.locator('.task-pinned');
      const heading = rack.getByRole('heading', { name: 'Pinned' });
      const list = page.locator('#task-rows');
      const regular = page.locator('#regular-task-rows');
      await page.locator('.task-row').first().waitFor();
      assert.equal(await rail.isVisible(), false);
      assert.equal((await regular.boundingBox()).y, (await list.boundingBox()).y);
      assert.equal(await regular.evaluate((el) => getComputedStyle(el).paddingInlineEnd), '0px');
      assert.equal(await regular.locator('.record-open').first().evaluate((el) => getComputedStyle(el).scrollMarginTop), '0px');
      const viewport = await list.boundingBox();
      const toolbar = await page.locator('#home-bar').boundingBox();
      const sidebar = await page.locator('#list').boundingBox();
      assert.equal(viewport.y, toolbar.y + toolbar.height);
      assert.equal(viewport.y + viewport.height, sidebar.y + sidebar.height);
      assert.equal(await regular.evaluate((el, overlay) => {
        const scroller = el.parentElement;
        return scroller.classList.contains('list-content') && scroller.firstElementChild.id === 'task-pins'
          && scroller.scrollHeight > scroller.clientHeight && getComputedStyle(scroller).overflowY === 'auto'
          && (overlay || scroller.offsetWidth > scroller.clientWidth) && getComputedStyle(el).overflowY === 'visible';
      }, mobile), true);
      count = 1;
      await heading.waitFor();
      assert.equal(await rail.evaluate((element) => element.scrollHeight === element.clientHeight), true);
      await assertPinnedColumns(page, '#task-pins .task-row', '#regular-task-rows .task-row');
      const cdp = mobile && await page.context().newCDPSession(page);
      const scroll = async (target, distance = 130) => {
        const box = await target.boundingBox();
        const x = Math.round(box.x + box.width / 2);
        const y = Math.round(box.y + box.height - 12);
        if (cdp) {
          const touch = (type, point) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
          await touch('touchStart', { x, y });
          for (const fraction of [.27, .54, 1]) await touch('touchMove', { x, y: y - Math.round(fraction * distance) });
          await touch('touchEnd');
        } else {
          await page.mouse.move(x, y);
          await page.mouse.wheel(0, distance);
        }
      };
      await scroll(rail);
      await page.waitForFunction(() => document.querySelector('#task-rows').scrollTop > 50);

      count = 24;
      await rack.locator('.task-row').nth(23).waitFor({ state: 'attached' });
      await page.waitForFunction(() => document.querySelector('#task-pins').tabIndex === 0);
      await assertPinnedColumns(page, '#task-pins .task-row', '#regular-task-rows .task-row');
      await list.evaluate((el) => { el.scrollTop = 0; });
      // The scrollbar changes containers, but the content stays anchored.
      const contentBox = () => rail.evaluate((el) => {
        const { x, y, height } = el.getBoundingClientRect();
        return { x: x + el.clientLeft, y, height, width: el.clientWidth };
      });
      const anchored = await contentBox();
      assert.ok(anchored.height <= viewport.height * .65 + 1 && anchored.height > Math.min(viewport.height * .4, 360));
      assert.equal(anchored.y, viewport.y);
      assert.deepEqual(await list.boundingBox(), viewport);
      await scroll(list);
      await page.waitForFunction(() => document.querySelector('#task-rows').scrollTop > 90);
      assert.deepEqual(await contentBox(), anchored);
      assert.equal(await rail.evaluate((el) => el.scrollTop), 0);

      if (mobile) await list.evaluate((el) => new Promise((resolve) => {
        let previous = el.scrollTop;
        let stillFrames = 0;
        const settle = () => {
          stillFrames = el.scrollTop === previous ? stillFrames + 1 : 0;
          previous = el.scrollTop;
          if (stillFrames === 5) resolve();
          else requestAnimationFrame(settle);
        };
        requestAnimationFrame(settle);
      }));
      const regularLinks = regular.locator('.record-open');
      for (const control of [regularLinks.first(), regularLinks.last()]) {
        await control.focus();
        const focused = await control.evaluate((el) => {
          const { top, bottom } = el.getBoundingClientRect();
          const list = el.closest('.list-content');
          return { active: el === document.activeElement, top, bottom, end: list.getBoundingClientRect().bottom,
            pinsEnd: list.firstElementChild.getBoundingClientRect().bottom, scroll: list.scrollTop };
        });
        assert.ok(focused.active && focused.bottom <= focused.end && focused.top >= focused.pinsEnd - 1,
          JSON.stringify({ mobile, ...focused }));
      }
      assert.deepEqual(await contentBox(), anchored);
      const regularScroll = await list.evaluate((el) => el.scrollTop);
      await rail.press('End');
      await page.waitForFunction(() => {
        const e = document.querySelector('#task-pins');
        return e.scrollHeight - e.clientHeight - e.scrollTop < 2;
      });
      assert.equal(await list.evaluate((el) => el.scrollTop), regularScroll);
      await rack.locator('button:not([disabled]), a[href]').last().focus();
      await page.keyboard.press('Tab');
      assert.ok(await list.locator('.pin-divider').evaluate((el) => document.activeElement === el));
      await page.keyboard.press('Tab');
      assert.equal(await regularLinks.first().evaluate((el) => el === document.activeElement
        && el.getBoundingClientRect().top >= el.closest('.list-content').firstElementChild.getBoundingClientRect().bottom - 1), true);
      await rail.press('Home');
      await page.waitForFunction(() => document.querySelector('#task-pins').scrollTop <= 1);
      await scroll(rail);
      await page.waitForFunction(() => document.querySelector('#task-pins').scrollTop > 75);
      if (mobile) {
        await page.evaluate(() => {
          Object.defineProperty(visualViewport, 'height', { value: 300, configurable: true });
          visualViewport.dispatchEvent(new Event('resize'));
        });
        await page.locator('#app[data-ime]').waitFor();
        const shortRail = await rail.boundingBox();
        const shortList = await list.boundingBox();
        assert.equal(shortRail.y, shortList.y);
        assert.ok(shortRail.height <= shortList.height * .65 + 1
          && shortList.height - shortRail.height >= 112 && shortList.y + shortList.height <= 301);
        await assertPinnedColumns(page, '#task-pins .task-row', '#regular-task-rows .task-row');
      }
      assert.equal(await heading.evaluate((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        const list = element.closest('.pinned-list');
        return Math.abs(y - list.getBoundingClientRect().top) <= 1
          && document.elementFromPoint(x + width / 2, y + height / 2) === element
          && getComputedStyle(element).backgroundColor === getComputedStyle(element.parentElement).backgroundColor
          && getComputedStyle(element).backgroundColor !== 'rgba(0, 0, 0, 0)';
      }), true);
      empty = true;
      await regular.locator('.empty').waitFor();
      assert.equal(await rail.isVisible(), false);
      assert.equal((await regular.boundingBox()).y, (await list.boundingBox()).y);
    } finally { await page.close(); }
  }
});

test('the Pinned row preference counts actual rows and puts the inner scrollbar on its background', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const cards = Array.from({ length: 60 }, (_, index) => ({
    id: index + 1, title: 'Pinned layout task ' + (index + 1), state: 'todo', pinned: index < 35,
  }));
  const { origin, browser } = await fixture(t, (method) => method === 'tasks' ? { tasks: cards } : {}, { showScrollbars: true });
  const key = 'workbench.appearance.pinned-visible-rows';
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block',
    storageState: { cookies: [], origins: [{ origin, localStorage: [
      { name: 'workbench.chat.unfolded-turns', value: '7' }, { name: 'workbench.appearance.theme', value: 'off' },
    ] }] } });
  let page = await context.newPage();
  const rail = () => page.locator('#task-pins');
  const openSettings = async () => {
    await page.locator('#modules').click();
    await page.locator('#settings-trigger').click();
    return page.getByRole('spinbutton', { name: 'Visible rows in Pinned' });
  };
  const change = async (input, value) => {
    await input.fill(String(value));
    await input.press('Tab');
  };
  const fits = async (count) => {
    await page.waitForFunction((n) => {
      const panel = document.querySelector('#task-pins');
      const rows = panel.querySelectorAll('.record-row');
      const end = panel.getBoundingClientRect().bottom;
      return rows.length > n && Math.abs(rows[n - 1].getBoundingClientRect().bottom - end) <= 1
        && rows[n].getBoundingClientRect().bottom > end;
    }, count);
  };
  try {
    await page.goto(origin + '/tasks');
    await rail().locator('.record-row').last().waitFor({ state: 'attached' });
    await fits(10);
    assert.equal(await page.evaluate((setting) => localStorage.getItem(setting), key), null);
    const input = await openSettings();
    assert.equal(await input.inputValue(), '10');
    assert.equal(await input.getAttribute('min'), '1');
    assert.equal(await input.getAttribute('max'), '30');
    assert.match(await page.locator('#pinned-visible-rows-help').textContent(), /Expanded rows/);
    await change(input, 1);
    await fits(1);
    await change(input, 4);
    await page.locator('#settings-close').click();
    await fits(4);

    const before = (await rail().boundingBox()).height;
    await page.addStyleTag({ content: '#task-pins .record-row:nth-child(3) { min-block-size: 88px; }' });
    await page.waitForFunction((height) => document.querySelector('#task-pins').getBoundingClientRect().height > height + 25, before);
    await fits(4);

    for (const dark of [false, true]) {
      await page.evaluate(() => document.activeElement.blur());
      await page.mouse.move(1, 1);
      await page.waitForTimeout(700);
      if (dark) await page.evaluate(() => workbenchAppearance.set('theme', 'on'));
      // Theme changes can start a new transition; sample the settled transparent state.
      await page.waitForFunction(() => getComputedStyle(document.querySelector('#task-pins')).scrollbarColor
        .startsWith('rgba(0, 0, 0, 0)'));
      const geometry = await rail().evaluate((panel) => {
        const rect = panel.getBoundingClientRect();
        const style = getComputedStyle(panel);
        const inset = parseFloat(style.borderRightWidth);
        const gutter = panel.offsetWidth - panel.clientWidth - inset;
        const outer = panel.parentElement.getBoundingClientRect();
        const x = rect.right - 18;
        const y = rect.top + rect.height * .7;
        const pixel = document.createElement('canvas').getContext('2d');
        const toRGB = (color) => {
          pixel.clearRect(0, 0, 1, 1);
          pixel.fillStyle = color;
          pixel.fillRect(0, 0, 1, 1);
          return pixel.getImageData(0, 0, 1, 1).data;
        };
        const track = style.scrollbarColor;
        const background = toRGB(style.backgroundColor);
        return { x, y, inside: panel.contains(document.elementFromPoint(x, y)), gutter, inset,
          pinRight: rect.right, outerRight: outer.right, track, background: Array.from(background),
          color: document.documentElement.dataset.theme };
      });
      assert.ok(geometry.inside && geometry.gutter === 0 && geometry.inset === 0 && geometry.track.includes('rgba(0, 0, 0, 0)'),
        JSON.stringify(geometry));
      assert.ok(geometry.x < geometry.pinRight && geometry.pinRight < geometry.outerRight);
      assert.equal(geometry.color, dark ? 'dark' : 'light');
      const rows = await rail().evaluate((panel) => {
        const row = panel.querySelector('.record-row');
        const next = row.nextElementSibling;
        const css = getComputedStyle(row);
        const r = row.getBoundingClientRect();
        const content = panel.firstElementChild.getBoundingClientRect();
        return { radius: css.borderRadius, border: css.borderBottomStyle, gap: next.getBoundingClientRect().top - r.bottom,
          left: r.left - content.left, right: content.right - r.right,
          panelBackground: getComputedStyle(panel).backgroundColor, groupBackground: getComputedStyle(panel.firstElementChild).backgroundColor };
      });
      assert.deepEqual(rows, { radius: '0px', border: 'solid', gap: 2, left: 0, right: 0,
        panelBackground: rows.groupBackground, groupBackground: rows.groupBackground });
      await page.mouse.move(geometry.x, geometry.y);
      await page.waitForFunction(() => document.querySelector('#task-pins').getAnimations()
        .some((animation) => animation.transitionProperty === 'scrollbar-color' && animation.playState === 'running'));
      await page.waitForTimeout(250);
      assert.notEqual(await rail().evaluate((el) => getComputedStyle(el).scrollbarColor), geometry.track);
      await page.mouse.move(1, 1);
      await page.waitForFunction(() => document.querySelector('#task-pins').getAnimations()
        .some((animation) => animation.transitionProperty === 'scrollbar-color' && animation.playState === 'running'));
      await page.waitForFunction((expected) => getComputedStyle(document.querySelector('#task-pins')).scrollbarColor === expected, geometry.track, { timeout: 4000 });

      await assertPinnedColumns(page, '#task-pins .task-row', '#regular-task-rows .task-row');
      await page.mouse.move(geometry.x, geometry.y);
      await page.mouse.wheel(0, 110);
      await page.waitForFunction(() => document.querySelector('#task-pins').scrollTop > 50);
      assert.equal(await page.locator('#task-rows').evaluate((el) => el.scrollTop), 0);
      await rail().press('Home');
      await page.evaluate(() => document.activeElement.blur());
      const box = await rail().boundingBox();
      assert.equal(box.x + box.width, geometry.outerRight);
      const thumbX = geometry.outerRight - 5;
      await page.mouse.move(thumbX, box.y + 20);
      await page.waitForTimeout(200);
      await page.mouse.down();
      await page.mouse.move(thumbX, box.y + box.height - 10, { steps: 8 });
      await page.mouse.up();
      const dragged = await rail().evaluate((el) => el.scrollTop);
      assert.ok(dragged > 20, JSON.stringify({ dragged, box, geometry, details: await rail().evaluate((el) => ({ height: el.scrollHeight, client: el.clientHeight, scroll: el.scrollTop })) }));
      await page.mouse.move(thumbX, box.y + box.height - 20);
      await page.mouse.down();
      await page.mouse.move(thumbX, box.y + 20, { steps: 8 });
      await page.mouse.up();
      assert.ok(await rail().evaluate((el) => el.scrollTop) < dragged, JSON.stringify({ dragged, after: await rail().evaluate((el) => el.scrollTop), box }));
    }

    await page.reload();
    await fits(4);
    assert.equal(await page.evaluate(() => localStorage.getItem('workbench.chat.unfolded-turns')), '7');
    const saved = await context.storageState();
    await context.close();
    const reopened = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block', storageState: saved });
    try {
      page = await reopened.newPage();
      await page.goto(origin + '/tasks');
      await fits(4);
      assert.equal(await (await openSettings()).inputValue(), '4');
      const savedInput = page.locator('#pinned-visible-rows');
      await change(savedInput, 99);
      assert.equal(await savedInput.inputValue(), '30');
      await change(savedInput, 2.5);
      assert.equal(await savedInput.inputValue(), '30');
      await change(savedInput, 0);
      assert.equal(await savedInput.inputValue(), '1');
      await page.locator('#settings-close').click();
      await fits(1);
      await page.evaluate((setting) => localStorage.setItem(setting, 'invalid'), key);
      await page.reload();
      await fits(10);
      assert.equal(await (await openSettings()).inputValue(), '10');
    } finally { await reopened.close(); }
  } finally { await context.close(); }
});

test('Pinned background fills the sidebar and columns align with classic and overlay scrollbars', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const cards = Array.from({ length: 22 }, (_, index) => ({
    id: index + 1, title: 'Alignment task ' + (index + 1), state: 'todo', pinned: index < 4,
  }));
  const { origin, browser } = await fixture(t, (method) => method === 'tasks' ? { tasks: cards } : {});
  const key = 'workbench.appearance.pinned-visible-rows';
  for (const mobile of [false, true]) for (const rtl of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 320 : 1280, height: mobile ? 460 : 800 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    try {
      page.setDefaultTimeout(5000);
      if (rtl) await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => { document.documentElement.dir = 'rtl'; }));
      const rail = page.locator('#task-pins');
      await page.goto(origin + '/tasks');
      for (const limit of [1, 30]) {
        await page.evaluate(({ key, limit }) => localStorage.setItem(key, String(limit)), { key, limit });
        await page.reload();
        await rail.locator('.task-row').last().waitFor({ state: 'attached' });
        await assertPinnedColumns(page, '#task-pins .task-row', '#regular-task-rows .task-row');
        const geometry = await rail.evaluate((panel) => {
          const { left, right } = panel.getBoundingClientRect();
          const content = panel.firstElementChild.getBoundingClientRect();
          const css = getComputedStyle(panel);
          const inset = parseFloat(css.borderLeftWidth);
          return { inset, trackWidth: content.left - left - inset, rightGap: right - content.right,
            overflow: panel.scrollHeight > panel.clientHeight, direction: css.direction };
        });
        assert.deepEqual(geometry, { inset: 0, trackWidth: 0, rightGap: 0, overflow: limit === 1, direction: rtl ? 'rtl' : 'ltr' });
        for (const scrollTop of [0, 120]) {
        await page.locator('#task-rows').evaluate((el, top) => { el.scrollTop = top; }, scrollTop);
        const screenshot = await page.screenshot({ scale: 'css' });
        const pixels = await page.evaluate(async (encoded) => {
          const list = document.querySelector('#task-rows').getBoundingClientRect();
          const pinned = document.querySelector('#task-pins').getBoundingClientRect();
          const image = new Image();
          image.src = 'data:image/png;base64,' + encoded;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = image.width; canvas.height = image.height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(image, 0, 0);
          const pixel = (x, y) => Array.from(ctx.getImageData(Math.floor(x), Math.floor(y), 1, 1).data);
          const y = pinned.top + 2;
          return { left: pixel(list.left + 1, y), right: pixel(list.right - 2, y), center: pixel(pinned.left + pinned.width / 2, y) };
        }, screenshot.toString('base64'));
        for (const edge of [pixels.left, pixels.right]) {
          assert.ok(edge.every((value, i) => Math.abs(value - pixels.center[i]) <= 2), JSON.stringify({ mobile, rtl, limit, scrollTop, pixels }));
        }
        }
      }
    } finally { await page.close(); }
  }
});

test('machine pin groups share one bounded viewport without sharing sort targets', {
  skip: !playwright, timeout: 18_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const nodes = ['local', 'peer'].map((id, node) => {
    const sessions = Array.from({ length: 12 }, (_, index) => ({
      id: '$' + index, title: id + ' session ' + index, state: 'idle', agentCount: 0,
      pane: { key: `${node + 1}.2.3.${index}`, pane: '%' + index, window: '@' + index, session: '$' + index },
    }));
    return { id, name: node ? 'Second machine' : 'First machine', state: 'online', snapshotAvailable: true, sessions,
      sidebar: { pinnedSessions: sessions.slice(0, 8).map(({ id }) => id), sessionRows: sessions.map(({ id }) => id) } };
  });
  const writes = [];
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes } }));
  await page.route('**/api/pinned-session-order', (route) => {
    const edit = route.request().postDataJSON();
    writes.push(edit);
    const order = nodes.find(({ id }) => id === edit.node).sidebar.pinnedSessions;
    const source = edit.source.split('/').at(-1);
    const target = edit.target.split('/').at(-1);
    order.splice(order.indexOf(source), 1);
    order.splice(order.indexOf(target) + Number(!edit.before), 0, source);
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/sessions');
    const rail = page.locator('#agent-pins');
    const local = rail.locator('[data-pinned-for="sessions/local"]');
    const peer = rail.locator('[data-pinned-for="sessions/peer"]');
    const grip = local.locator('[data-pin-key] .record-open').last();
    const remoteTarget = peer.locator('[data-pin-key]').first();
    await grip.waitFor();
    assert.equal(await rail.locator('.pinned-records').count(), 2);
    await page.waitForFunction(() => document.querySelector('#agent-pins').tabIndex === 0);
    await assertPinnedColumns(page, '[data-pinned-for="sessions/local"] .record-row', '#agent-rows .group:nth-child(1) .record-row');
    await assertPinnedColumns(page, '[data-pinned-for="sessions/peer"] .record-row', '#agent-rows .group:nth-child(2) .record-row');
    assert.ok((await rail.boundingBox()).height <= (await page.locator('#groups').boundingBox()).height * .65 + 1);
    assert.equal(await rail.evaluate((panel) => {
      const rows = panel.querySelectorAll('.record-row');
      return Math.abs(rows[9].getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom) <= 1;
    }), true);
    await grip.scrollIntoViewIfNeeded();
    await remoteTarget.scrollIntoViewIfNeeded();
    const source = await grip.boundingBox();
    const target = await remoteTarget.boundingBox();
    const clip = await rail.boundingBox();
    assert.ok(source.y >= clip.y && target.y + target.height <= clip.y + clip.height);
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + target.width / 2, target.y + target.height * .8, { steps: 5 });
    await page.locator('.pin-drag-preview').waitFor();
    await page.locator('.pin-drop-line').waitFor({ state: 'hidden' });
    await page.mouse.up();
    assert.deepEqual(writes, []);

    const lastLocal = local.locator('[data-pin-key] .record-open').filter({hasText: 'local session 7'});
    await lastLocal.focus();
    await Promise.all([page.waitForResponse('**/api/pinned-session-order'), page.keyboard.press('Alt+ArrowUp')]);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], { node: 'local', source: 'session/1.2/$7', target: 'session/1.2/$6', before: true });
    assert.deepEqual(await local.locator('[data-pin-key]').evaluateAll((rows) => rows.slice(-2).map((row) => row.dataset.pinKey)),
      ['session/1.2/$7', 'session/1.2/$6']);
    assert.deepEqual(await peer.locator('[data-pin-key]').evaluateAll((rows) => rows.map((row) => row.dataset.pinKey)),
      Array.from({ length: 8 }, (_, n) => `session/2.2/$${n}`));
  } finally { await page.close(); }
});

test('Sidebar expansion and collapse survive reopening the app, reload, and switching views', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const pane = (n, session, window) => ({ key: '1.2.' + n + '.4', pane: '%' + n, session, window, index: 0 });
  const owner = { id: 'direction', title: 'Sidebar owner', expert: true, kind: 'codex', state: 'idle',
    pane: pane(1, '$1', '@1') };
  const executor = { id: 'executor', title: 'Sidebar executor', kind: 'codex', state: 'idle', pane: pane(2, '$1', '@2') };
  const ordinary = { id: 'ordinary', title: 'Ordinary Agent with a longer title', kind: 'codex', state: 'idle', pane: pane(8, '$8', '@8') };
  const sessions = ['Pinned session', 'Regular session'].map((title, index) => {
    const session = '$' + (index + 2);
    const windows = [0, 1].map((number) => {
      const id = '@' + (index * 2 + number + 3);
      return { id, index: number, title: title + ' window ' + number, panes: [pane(index * 2 + number + 3, session, id)] };
    });
    return { id: session, title, state: 'idle', agentCount: 0, windows, pane: windows[0].panes[0] };
  });
  const { origin, browser } = await fixture(t, (method) => method === 'catalog' ? {
    snapshotAvailable: true, agents: [owner, executor, ordinary], pinnedAgents: [owner], sessions,
    sidebar: {
      agentRows: [{ id: owner.id, team: { direction: true, workers: 1, blocked: 0, done: 0 } },
        { id: executor.id, worker: { direction: true, title: executor.title } }, { id: ordinary.id }],
      sessionRows: sessions.map(({ id }) => id), pinnedSessions: [sessions[0].id],
    },
  } : {});
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block',
    storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: 'workbench.appearance.pinned-visible-rows', value: '1' }] }] } });
  context.setDefaultTimeout(5000);
  let page = await context.newPage();
  const groups = () => page.locator('#groups');
  const toggleOwner = () => groups().locator('.direction-toggle');
  const executorRow = () => groups().getByText(executor.title, { exact: true });
  const reopen = async (route) => {
    await page.close();
    page = await context.newPage();
    await page.goto(origin + route);
  };
  try {
    await page.goto(origin + '/agents');
    await toggleOwner().press('Enter');
    await executorRow().waitFor();
    await page.waitForFunction(() => {
      const panel = document.querySelector('#agent-pins');
      const [owner, executor] = panel.querySelectorAll('.record-row');
      return executor && owner.getBoundingClientRect().bottom === panel.getBoundingClientRect().bottom
        && executor.getBoundingClientRect().bottom > panel.getBoundingClientRect().bottom && panel.tabIndex === 0;
    });
    await assertPinnedColumns(page, '#agent-pins .record-row', '#agent-rows .record-row');
    await assertPinnedColumns(page, '#agent-pins .worker-row', '#agent-rows .record-row', false);
    await reopen('/agents');
    await executorRow().waitFor();

    await page.goto(origin + '/sessions');
    const sessionButton = (title) => groups().locator('.session-record .record-open').filter({ hasText: title });
    const windowButton = (title) => groups().locator('.session-window .record-open').filter({ hasText: title });
    await groups().locator('.pinned-records .session-record .record-open').filter({ hasText: 'Pinned session' }).click();
    await sessionButton('Regular session').click();
    const pinnedWindow = () => windowButton('Pinned session window 0');
    await pinnedWindow().click();
    const pinnedPane = () => groups().locator('.pinned-records .session-pane');
    await pinnedPane().waitFor();
    await reopen('/sessions');
    await pinnedPane().waitFor();
    await windowButton('Regular session window 0').waitFor();
    await pinnedWindow().click();
    await sessionButton('Regular session').click();
    await page.reload();
    await pinnedWindow().waitFor();
    assert.equal(await pinnedPane().count(), 0);
    assert.equal(await windowButton('Regular session window 0').count(), 0);

    await page.goto(origin + '/agents');
    await executorRow().waitFor();
    await toggleOwner().press('Enter');
    await reopen('/agents');
    await toggleOwner().waitFor();
    assert.equal(await executorRow().count(), 0);
  } finally { await context.close(); }
});

async function assertSheetAction(button, height) {
  await button.waitFor();
  const { minHeight, fontSize, width, rowWidth } = await button.evaluate((element) => {
    const style = getComputedStyle(element);
    return { minHeight: parseFloat(style.minHeight), fontSize: parseFloat(style.fontSize),
      width: element.offsetWidth, rowWidth: element.closest('.sheet-actions').clientWidth };
  });
  assert.equal(minHeight, height);
  assert.equal(fontSize, 13);
  assert.ok(width < rowWidth);
  if (height === 44) assert.ok(width >= 44);
}

test('Agents see only their current assignments on desktop and mobile', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const agent = (index, title, direction, expert = false) => ({
    id: 'agent-' + String(index).padStart(24, '0'), thread: 'thread-' + index, title, direction, expert,
    state: 'idle', kind: 'codex', canClose: true, structured: true, chat: true,
    pane: { key: '1.2.' + index + '.4', pane: '%' + index, session: '$2', window: '@' + index },
  });
  const owner = agent(3, 'Workbench Owner', 'direction', true);
  const executor = agent(4, 'Review Executor', 'direction');
  const other = agent(5, 'Different owner', 'other', true);
  const assignment = { thread: owner.thread, title: owner.title };
  const cards = [
    { id: 1, title: 'Review cleanup', state: 'review', assignee: assignment, revision: 2,
      latestUpdate: { text: 'Verification passed.', state: 'review' }, description: 'Review the earlier verification.' },
    { id: 2, title: 'Owner follow-up', state: 'todo', assignee: assignment, revision: 1, description: 'Follow up.' },
    { id: 3, title: 'Finished task', state: 'done', assignee: assignment, revision: 2 },
    { id: 4, title: 'Another direction task', state: 'blocked', owner: { direction: 'other', name: other.title } },
  ];
  const reads = [];
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'catalog') return { snapshotAvailable: true, agents: [owner, executor, other], sidebar: {} };
    if (method === 'kanban' && args.id) return cards.find((task) => task.id === Number(args.id));
    if (method === 'kanban') { reads.push(args); return { tasks: cards }; }
    if (method === 'history') return { messages: [] };
    return {};
  });
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1440, height: 844 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(5500);
    page.on('pageerror', (error) => t.diagnostic(error.message));
    try {
      const current = owner;
      const link = '/#completion=' + encodeURIComponent(JSON.stringify(['local', current.id, current.pane.key, current.thread]));
      const before = reads.length;
      await page.goto(origin + link);
      const trigger = page.getByRole('button', { name: 'Current tasks', exact: true });
      await trigger.waitFor();
      assert.equal(await page.locator('#chat-tasks').isVisible(), true);
      assert.equal(reads.length, before);
      if (mobile) await trigger.tap();
      else { await trigger.focus(); await page.keyboard.press('Enter'); }
      const activities = page.locator('#overlay').getByRole('heading', { name: 'Current tasks', exact: true }).first();
      await activities.waitFor();
      const panel = page.locator('#overlay .chat-activity-tasks');
      const review = panel.locator('.kanban-card').filter({ hasText: 'Review cleanup' });
      await review.waitFor();
      assert.equal(await panel.locator('.kanban-card').count(), 2);
      assert.match(await review.locator('.kanban-card-state').textContent(), /review/i);
      assert.match(await review.textContent(), /Verification passed/);
      assert.equal(await panel.getByText('Finished task', { exact: true }).count(), 0);
      assert.equal(await panel.getByText('Another direction task', { exact: true }).count(), 0);
      await review.getByRole('link', { name: /Review cleanup/ }).click();
      await page.locator('#kanban-task-body .kanban-task-details').getByText('Review the earlier verification.').waitFor();
    } finally { await page.close(); }
  }
  const stale = await fetch(origin + '/api/agent-tasks?' + new URLSearchParams({ agent: owner.id,
    pane: owner.pane.key, thread: executor.thread }));
  assert.equal(stale.status, 409);
});

test('closing a pinned Agent never flashes its Terminal fallback', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const pane = { key: '1.2.3.4', pane: '%3', session: '$2', window: '@6' };
  const agent = { id: 'agent-123456789012345678901234', title: 'Closing agent', kind: 'codex', state: 'idle', pane, canClose: true };
  const terminal = { id: '@6', title: 'Transient terminal', kind: 'shell', pane };
  const other = { id: '@7', title: 'Other terminal', kind: 'shell',
    pane: { ...pane, key: '1.2.5.4', pane: '%5', window: '@7' } };
  let stage = 'live';
  let resumed = false;
  const { origin, browser } = await fixture(t, (method, input) => {
    if (method === 'catalog') {
      const agents = stage === 'live' ? [resumed && input.fresh ? { ...agent, state: 'working' } : agent] : [];
      const checkpoint = { ...other, title: other.title + ' ' + stage };
      const pinnedAgents = stage === 'live' ? [agent, checkpoint]
        : stage === 'closing' ? [terminal, checkpoint] : [checkpoint];
      return { snapshotAvailable: true, agents, pinnedAgents, sidebar: {} };
    }
    assert.equal(method, 'close-target');
    assert.deepEqual(input, { node: 'local', scope: 'agent', agent: agent.id, pane: pane.key, window: pane.window });
    stage = 'closing';
    return {};
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  try {
    await page.goto(origin);
    const pinned = page.locator('.pinned-records');
    const first = pinned.locator('.record-row').filter({ hasText: agent.title });
    await first.locator('.item-menu').click();
    const sheet = page.locator('#overlay');
    const close = sheet.getByRole('button', { name: 'Close Agent', exact: true });
    const confirm = sheet.locator('.sheet-actions').getByRole('button', { name: 'Close Agent', exact: true });
    await close.click();
    await confirm.and(sheet.locator('button:enabled')).waitFor();
    resumed = true;
    const [stale] = await Promise.all([page.waitForResponse('**/api/close'), confirm.click()]);
    assert.equal(stale.status(), 409);
    assert.equal(stage, 'live');
    await first.waitFor();
    resumed = false;
    await first.locator('.item-menu').click();
    await close.click();
    await confirm.and(sheet.locator('button:enabled')).waitFor();
    const [closed] = await Promise.all([page.waitForResponse('**/api/close'), confirm.click()]);
    assert.ok(closed.ok());
    await page.locator('#overlay .sheet-actions').waitFor({ state: 'hidden' });
    await pinned.getByText('Other terminal closing', { exact: true }).waitFor();
    assert.equal(await pinned.getByText(agent.title, { exact: true }).count(), 0);
    assert.equal(await pinned.getByText(terminal.title, { exact: true }).count(), 0);
    stage = 'closed';
    await pinned.getByText('Other terminal closed', { exact: true }).waitFor();
    assert.equal(await pinned.getByText(terminal.title, { exact: true }).count(), 0);
  } finally {
    await page.close();
  }
});

test('each Agent closes after one compact mobile confirmation with task and state warnings', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const states = ['idle', 'unknown', 'working', 'blocked', 'done'];
  const agents = states.map((state, index) => ({ id: 'agent-' + String(index).padStart(24, '0'),
    title: 'Agent ' + state, state, kind: state === 'unknown' ? 'antigravity' : 'codex',
    thread: 'thread-' + index, canClose: true,
    pane: { key: '1.2.' + (3 + index) + '.4', pane: '%' + (3 + index), session: '$2', window: '@6' },
  }));
  const requests = [];
  const { origin, browser } = await fixture(t, (method, input) => {
    if (method === 'catalog') return { snapshotAvailable: true, agents: agents.filter((agent) =>
      !requests.some((request) => request.agent === agent.id)), sidebar: {} };
    if (method === 'kanban') return { tasks: [
      { id: 47, title: 'Waiting for review', state: 'review', assignee: { thread: agents[0].thread } },
      { id: 48, title: 'Old completed task', state: 'done', assignee: { thread: agents[0].thread } },
      ...Array.from({ length: 14 }, (_, index) => ({ id: 60 + index, title: 'Open card ' + index,
        state: 'todo', assignee: { thread: agents[0].thread } })),
    ] };
    assert.equal(method, 'close-target');
    requests.push(input);
    return {};
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    serviceWorkers: 'block' });
  const preview = Promise.withResolvers();
  await page.route('**/api/close', async (route) => {
    const data = route.request().postDataJSON();
    if (data.previewAgent && data.agent === agents[0].id) await preview.promise;
    return route.continue();
  });
  try {
    await page.goto(origin + '/agents');
    const modal = page.locator('#overlay');
    const close = modal.getByRole('button', { name: 'Close Agent', exact: true });
    const confirm = modal.locator('.sheet-actions').getByRole('button', { name: 'Close Agent', exact: true });
    for (const current of agents) {
      const row = page.locator('#groups .record-row').filter({ hasText: current.title });
      const open = async () => {
        await row.locator('.item-menu').tap();
        await close.tap();
        await assertSheetAction(confirm, 34);
      };
      const before = requests.length;
      await open();
      assert.equal(requests.length, before);
      if (current.state === 'idle') {
        assert.equal(await confirm.isDisabled(), true);
        const details = modal.locator('.close-agent-review');
        const pendingHeight = (await details.boundingBox()).height;
        preview.resolve();
        await modal.getByText('#47 Waiting for review', { exact: true }).waitFor();
        await confirm.and(modal.locator('button:enabled')).waitFor();
        assert.ok((await details.boundingBox()).height > pendingHeight);
        assert.match(await modal.locator('#close-agent-tasks-heading').textContent(), /Review 1.*To do 14/i);
        const list = modal.locator('.close-agent-tasks');
        assert.equal(await list.locator('li').count(), 15);
        assert.ok(await modal.locator('.close-agent-review').evaluate((element) => element.scrollHeight > element.clientHeight));
        await list.getByText('#60 Open card 0', { exact: true }).scrollIntoViewIfNeeded();
        assert.equal(await list.getByText('#60 Open card 0', { exact: true }).isVisible(), true);
        assert.equal(await modal.getByText('Old completed task', { exact: false }).count(), 0);
        await modal.getByRole('button', { name: 'Cancel', exact: true }).tap();
        assert.equal(requests.length, before);
        await open();
      }
      const warning = {
        idle: /This ends the running Agent/,
        done: /This ends the running Agent/,
        working: /interrupts the current work/,
        blocked: /an unresolved prompt or error/,
        unknown: /current state is unverified/,
      }[current.state];
      await confirm.and(modal.locator('button:enabled')).waitFor();
      assert.match(await modal.locator('.sheet-copy').first().textContent(), warning);
      const [response] = await Promise.all([page.waitForResponse('**/api/close'), confirm.tap()]);
      assert.ok(response.ok());
      assert.equal(requests.length, before + 1);
      assert.equal(requests.at(-1).agent, current.id);
      assert.equal(requests.at(-1).pane, current.pane.key);
    }
  } finally { await page.close(); }
});

test('Close Agent grows from one loading line to fit its review on desktop and touch', {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const member = { id: 'agent-123456789012345678901234', title: 'Review Agent', state: 'idle',
    direction: 'fixture-direction', kind: 'codex', canClose: true,
    pane: { key: '1.2.3.4', pane: '%3', session: '$2', window: '@6' } };
  const { origin, browser } = await fixture(t, (method) => method === 'catalog'
    ? { snapshotAvailable: true, agents: [member], sidebar: {} } : {});
  const empty = { token: 'review-token', state: 'idle', taskCount: 0, executorCount: 0 };
  const task = (id) => ({ id, state: 'todo', title: 'Open card ' + id });
  for (const width of [1440, 320, 390]) {
    const mobile = width < 768;
    const page = await browser.newPage({ viewport: { width, height: mobile ? 600 : 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block', reducedMotion: 'reduce' });
    page.setDefaultTimeout(5500);
    const responses = [];
    await page.route('**/api/close', async (route) => {
      assert.equal(route.request().postDataJSON().previewAgent, true);
      const response = await responses.shift().promise;
      return route.fulfill(response);
    });
    const sheet = page.locator('#overlay');
    const trigger = page.locator('#groups .record-row .item-menu');
    const details = sheet.locator('.close-agent-review');
    const pending = details.getByRole('status');
    const actions = sheet.locator('.sheet-actions');
    const cancel = actions.getByRole('button', { name: 'Cancel', exact: true });
    const close = actions.getByRole('button', { name: 'Close Agent', exact: true });
    const act = (control) => mobile ? control.tap() : control.press('Enter');
    const measure = () => details.evaluate((review) => {
      const panel = review.closest('.sheet');
      return { height: review.clientHeight, content: review.scrollHeight, panel: panel.clientHeight,
        bottom: panel.getBoundingClientRect().bottom, viewport: innerHeight };
    });
    async function openReview() {
      const response = Promise.withResolvers();
      responses.push(response);
      const request = page.waitForRequest('**/api/close');
      await act(trigger);
      await act(sheet.getByRole('button', { name: 'Close Agent', exact: true }));
      await request;
      await pending.getByText('Checking Agent and tasks…').waitFor();
      assert.equal(await close.isDisabled(), true);
      assert.ok(await cancel.evaluate((button) => document.activeElement === button));
      return response;
    }
    const ready = () => close.and(actions.locator(':enabled')).waitFor();
    const dismiss = async () => {
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement?.matches('#groups .record-row .item-menu'));
    };
    try {
      await page.goto(origin + '/agents');
      let response = await openReview();
      const loading = await measure();
      assert.equal(loading.height, Math.round((await pending.boundingBox()).height));
      assert.ok(loading.height < 30);
      response.resolve({ json: empty });
      await ready();
      const short = await measure();
      assert.equal(short.height, short.content);
      assert.ok(short.panel < loading.panel + 50);
      assert.ok(await cancel.evaluate((button) => document.activeElement === button));
      await dismiss();

      response = await openReview();
      response.resolve({ json: { ...empty, taskCount: undefined } });
      await details.getByText('The task board is unavailable.', { exact: true }).waitFor();
      assert.ok((await measure()).height > short.height);
      await dismiss();

      response = await openReview();
      response.resolve({ json: { ...empty, taskCount: 1, tasks: [task(1)] } });
      await details.getByText('#1 Open card 1', { exact: true }).waitFor();
      const single = await measure();
      assert.ok(single.height > short.height);
      assert.equal(single.height, single.content);
      await dismiss();

      response = await openReview();
      const cards = Array.from({ length: 18 }, (_, index) => task(index + 1));
      response.resolve({ json: { ...empty, taskCount: cards.length, tasks: cards } });
      await details.getByText('#18 Open card 18', { exact: true }).waitFor();
      const long = await measure();
      assert.ok(long.height > single.height && long.height < long.content);
      assert.ok(long.bottom <= long.viewport + 1);
      await details.press('End');
      await page.waitForFunction(() => document.querySelector('.close-agent-review').scrollTop > 0);
      await dismiss();

      const late = await openReview();
      await dismiss();
      response = await openReview();
      const oldResponse = page.waitForResponse('**/api/close');
      late.resolve({ json: { ...empty, taskCount: cards.length, tasks: cards } });
      await oldResponse;
      assert.equal(await close.isDisabled(), true);
      const error = 'Could not check the Agent. ' + 'Try again later. '.repeat(7).trimEnd();
      response.resolve({ status: 503, json: { error } });
      await details.getByText('Could not close. ' + error, { exact: true }).waitFor();
      assert.ok((await measure()).height > loading.height);
      assert.equal(await close.isDisabled(), true);
      await dismiss();
    } finally {
      for (const response of responses) response.resolve({ json: empty });
      await page.close();
    }
  }
});

test('closing an old Session with a transferred Executor uses the Owner action and preserves its Window', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const rootPane = { key: '1.2.3.4', pane: '%3', session: '$2', window: '@3', index: 0, canClose: true };
  const childPane = { ...rootPane, key: '1.2.4.4', pane: '%4', window: '@4' };
  const agent = (n, title, direction, pane, expert = false) => ({
    id: 'agent-' + String(n).padStart(24, '0'), thread: 'thread-' + n, title, direction, expert,
    state: 'idle', canClose: true, kind: 'codex', pane,
  });
  const owner = agent(3, 'Source direction', 'source', rootPane, true);
  const executor = agent(4, 'Handed-off Executor', 'source', childPane);
  const destination = agent(5, 'Destination direction', 'destination',
    { ...rootPane, key: '1.2.5.4', pane: '%5', session: '$3', window: '@5' }, true);
  const session = { id: '$2', title: owner.title, pane: rootPane, canClose: true,
    windows: [
      { id: '@3', title: owner.title, canClose: true, panes: [rootPane] },
      { id: '@4', title: executor.title, canClose: true, panes: [childPane] },
    ] };
  const assignments = [{
    ownerNode: 'local', ownerDirection: destination.direction, executorNode: 'local',
    executorThread: executor.thread, executorDirection: owner.direction, task: null, active: false,
  }];
  const requests = [];
  const { origin, browser } = await fixture(t, (method, input) => {
    if (method === 'catalog') return { snapshotAvailable: true, sessions: [session],
      agents: [owner, executor, destination], sidebar: { sessionRows: [session.id] } };
    assert.equal(method, 'close-target');
    requests.push(input);
    return {};
  }, { sharedTasks: true, directionAssignments: async () => assignments });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  t.after(() => page.close());
  await page.goto(origin + '/sessions');
  const row = page.locator('#groups .session-record').filter({ hasText: session.title });
  await row.locator('.item-menu').click();
  const sheet = page.locator('#overlay');
  const close = sheet.getByRole('button', { name: 'Close Agent', exact: true });
  await close.click();
  const accepted = page.waitForResponse((r) => r.url().endsWith('/api/close')
    && r.ok() && r.request().postDataJSON().agentConfirmation);
  await close.click();
  await accepted;
  assert.deepEqual(requests, [{ node: 'local', scope: 'agent', agent: owner.id, pane: rootPane.key }]);

  for (const extra of [{ scope: 'session', pane: rootPane.key },
    { scope: 'window', window: childPane.window, pane: childPane.key, linked: false }]) {
    const blocked = await fetch(origin + '/api/close', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ node: 'local', session: session.id, ...extra }),
    });
    assert.equal(blocked.status, 409);
    assert.match((await blocked.json()).error, /hosts Executors assigned elsewhere/);
  }
  assert.equal(requests.length, 1);
});

test('Session, Window, and Pane close menus confirm and send the scoped target', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const pane = { key: '1.2.3.4', pane: '%3', session: '$2', window: '@6', index: 0, canClose: true, linked: true };
  const session = { id: '$2', title: 'Close fixture', agentCount: 0, canClose: true, pane,
    windows: [{ id: '@6', title: 'Shell', index: 0, canClose: true, panes: [pane] }] };
  const retained = { id: '$3', title: 'Retained fixture', agentCount: 0, canClose: true, closeKey: '1.2.9.4', windows: [] };
  const requests = [];
  const { origin, browser } = await fixture(t, (method, input) => {
    if (method === 'catalog') return { snapshotAvailable: true, sessions: [session, retained], sidebar: { sessionRows: ['$2', '$3'] } };
    assert.equal(method, 'close-target');
    requests.push(input);
    return {};
  });
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1440, height: 844 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    try {
      await page.goto(origin + '/sessions');
      const tree = page.locator('#groups');
      const sessionRow = tree.locator('.session-record').filter({ hasText: session.title });
      await sessionRow.locator('.record-open').click();
      const menu = page.locator('#overlay');
      for (const [kind, row, expected] of [
        ['Window', tree.locator('.session-window'), { session: '$2', window: '@6', linked: true }],
        ['Session', sessionRow, { session: '$2' }],
        ['Pane', tree.locator('.session-pane'), {}],
      ]) {
        await row.locator('.item-menu').click();
        const close = menu.getByRole('button', { name: 'Close ' + kind, exact: true });
        await close.click();
        if (kind === 'Window') assert.match(await menu.locator('.sheet-copy').innerText(), /stays open in the other Sessions/);
        const before = requests.length;
        await menu.getByRole('button', { name: 'Cancel', exact: true }).click();
        assert.equal(requests.length, before);
        await row.locator('.item-menu').click();
        await close.click();
        const response = page.waitForResponse((res) => res.url().endsWith('/api/close') && res.ok());
        await close.click();
        await response;
        assert.deepEqual(requests.at(-1), { scope: kind.toLowerCase(), node: 'local', pane: pane.key, ...expected });
      }
      assert.equal(await tree.locator('.session-record').filter({ hasText: retained.title }).count(), 0);
      await page.reload();
      await sessionRow.waitFor();
      assert.equal(await tree.locator('.session-record').filter({ hasText: retained.title }).count(), 0);
    } finally {
      await page.close();
    }
  }
});

for (const mobile of [false, true]) {
  test('task confirmations handle replies, retries, and viewer access on ' + (mobile ? 'mobile' : 'desktop'),
    { skip: !playwright, timeout: 30_000 }, async (t) => {
      const { origin, browser } = await fixture(t);
      const id = '01944000-1111-7777-aaaa-555555555555';
      const requester = { title: 'Task owner ' + 'long-name'.repeat(20), thread: id };
      const confirmation = { id, title: 'Check the source', message: 'Can we proceed?', participants: [requester],
        createdAt: Date.parse('2026-01-01T12:00:03Z') };
      const task = { id: 10, state: 'blocked', title: 'Review the task' };
      const options = {
        viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
        isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
      };
      let item = confirmation;
      let fail = true;
      const writes = [];
      const errors = [];
      async function openPage(viewer) {
        const page = await browser.newPage(options);
        page.setDefaultTimeout(5000);
        page.on('pageerror', (error) => errors.push(error));
        await page.route('**/api/**', async (route) => {
          const { pathname } = new URL(route.request().url());
          if (pathname === '/api/session') {
            return route.fulfill({ json: viewer ? { authenticated: true, role: 'viewer', nodes: ['local'], viewId: 'fixture-viewer' }
              : { authenticated: true, loopback: true } });
          }
          if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [
            { id: 'local', name: 'Fixture', state: 'online', agents: [] },
          ] } });
          if (pathname === '/api/kanban') return route.fulfill({ json: { tasks: [task], next: null } });
          if (pathname === '/api/kanban/10') return route.fulfill({ json: { ...task, confirmations: [item], confirmationSkip: true } });
          if (pathname === '/api/kanban/11') return route.fulfill({ json: { ...task, id: 11, title: 'Unrelated', confirmations: [] } });
          if (pathname === '/api/kanban/12') return route.fulfill({ json: { ...task, id: 12, title: 'Legacy task' } });
          if (pathname === '/api/kanban/10/confirmations') {
            const input = route.request().postDataJSON();
            writes.push(input);
            if (fail) {
              fail = false;
              return route.fulfill({ status: 502, json: { error: 'Could not read or update confirmations.' } });
            }
            item = input.skip ? { ...confirmation, skippedAt: 10 }
              : { ...confirmation, resolution: { from: requester, message: 'Proceed', via: 'kanban',
                awaitingDelivery: input.retry ? [] : [requester] } };
            return route.fulfill({ json: item });
          }
          return route.fulfill({ json: {} });
        });
        return page;
      }
      const taskSection = (page) => page.getByRole('region', { name: 'Task confirmations' });
      const page = await openPage(false);
      const dialog = page.locator('#kanban-task-dialog');
      const section = taskSection(page);
      const row = section.locator('.confirmation-item');
      for (const [taskId, title] of [[11, 'Unrelated'], [12, 'Legacy task']]) {
        await page.goto(origin + '/kanban/' + taskId);
        await dialog.getByRole('heading', { name: title }).waitFor();
        await dialog.getByText('#' + taskId, { exact: true }).waitFor();
        assert.equal(await section.count(), 0);
      }

      await page.goto(origin + '/kanban/10');
      const summary = row.locator('summary');
      await summary.getByText('Awaiting answer').waitFor();
      assert.equal(await summary.locator('time').getAttribute('datetime'), '2026-01-01T12:00:03.000Z');
      assert.equal(await summary.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
      if (mobile) await summary.tap();
      else await summary.press('Enter');
      const input = row.getByRole('textbox', { name: 'Your answer' });
      const send = row.getByRole('button', { name: 'Submit answer' });
      await input.fill('  Proceed');
      await input.dispatchEvent('compositionstart');
      await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, cancelable: true });
      await input.dispatchEvent('compositionend');
      const modifiers = mobile ? ['Shift'] : ['Control', 'Alt', 'Meta', 'Shift'];
      for (const modifier of modifiers) await input.press(modifier + '+Enter');
      await input.pressSequentially('with changes  ');
      const message = 'Proceed' + '\n'.repeat(modifiers.length) + 'with changes';
      assert.equal(await input.inputValue(), '  ' + message + '  ');
      assert.deepEqual(writes, []);
      if (mobile) {
        const nativeEdit = await input.evaluate(async (element) => {
          // Model a separate phone keyboard action after the Shift+Enter task.
          await new Promise((resolve) => setTimeout(resolve, 0));
          return element.dispatchEvent(new InputEvent('beforeinput', {
            inputType: 'insertLineBreak', cancelable: true,
          }));
        });
        assert.equal(nativeEdit, false);
      }
      else await input.press('Enter');
      await section.getByRole('status').getByText('Could not read or update confirmations.').waitFor();
      assert.equal(await input.inputValue(), '  ' + message + '  ');
      if (!mobile) assert.equal(await input.evaluate((element) => document.activeElement === element), true);

      await send.click();
      await summary.getByText('Awaiting delivery').waitFor();
      await row.getByText('Answered from Kanban').waitFor();
      await row.getByText('Proceed', { exact: true }).waitFor();
      await row.getByRole('button', { name: 'Retry delivery' }).click();
      await summary.getByText('Answered', { exact: true }).waitFor();
      assert.equal(await row.getByRole('button', { name: 'Retry delivery' }).count(), 0);
      assert.equal(await row.getByText('Proceed', { exact: true }).isVisible(), true);
      assert.deepEqual(writes, [{ id, message }, { id, message }, { id, retry: true }]);

      await page.reload();
      await summary.getByText('Answered', { exact: true }).waitFor();
      assert.equal(await summary.locator('time').getAttribute('datetime'), '2026-01-01T12:00:03.000Z');
      await summary.click();
      await row.getByText('Proceed', { exact: true }).waitFor();
      assert.equal(await dialog.locator('#kanban-task-body').evaluate((body) => body.scrollWidth <= body.clientWidth), true);

      item = confirmation;
      await page.reload();
      await summary.getByText('Awaiting answer').waitFor();
      await summary.click();
      await row.getByRole('button', { name: 'Skip', exact: true }).click();
      await summary.getByText('Skipped', { exact: true }).waitFor();
      assert.deepEqual(writes.at(-1), { id, skip: true });
      await page.reload();
      await summary.getByText('Skipped', { exact: true }).waitFor();
      assert.equal(await row.getByRole('button', { name: 'Submit answer' }).count(), 0);

      await page.close();
      const viewer = await openPage(true);
      const viewerRow = taskSection(viewer).locator('.confirmation-item');
      const viewerSummary = viewerRow.locator('summary');
      item = confirmation;
      await viewer.goto(origin + '/kanban/10');
      await viewerSummary.getByText('Awaiting answer').waitFor();
      await viewerSummary.click();
      assert.equal(await viewerRow.getByRole('textbox', { name: 'Your answer' }).count(), 0);
      assert.equal(await viewerRow.getByRole('button', { name: 'Submit answer' }).count(), 0);
      assert.equal(await viewerRow.getByRole('button', { name: 'Skip', exact: true }).count(), 0);
      item = { ...confirmation, resolution: { from: requester, message: 'Proceed', via: 'kanban', awaitingDelivery: [requester] } };
      await viewer.reload();
      await viewerSummary.getByText('Awaiting delivery').waitFor();
      await viewerSummary.click();
      await viewerRow.getByText('Proceed', { exact: true }).waitFor();
      assert.equal(await viewerRow.getByRole('button', { name: 'Retry delivery' }).count(), 0);
      assert.equal(writes.length, 4);
      assert.deepEqual(errors, []);
      await viewer.close();
    });
}

test('Markdown code toolbar copies only its own full block on desktop and phone',
  { skip: !playwright, timeout: 30_000 }, async (t) => {
    const agent = { id: 'agent-fixture', title: 'Code fixture', kind: 'codex', state: 'idle', chat: true, thread: randomUUID(),
      pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
    const source = '  <span>你好 & world</span>\n\n    ' + 'abc '.repeat(120) + '\n';
    const messages = [{ id: 1, role: 'assistant', text: 'Inline `example`\n\n```html\n' + source + '```\n\n```\nsecond\n```' }];
    const { origin, browser } = await fixture(t, (method) => {
      if (method === 'catalog') return { agents: [agent], snapshotAvailable: true };
      if (method === 'history') return { messages, before: null };
      return {};
    });
    for (const mobile of [false, true]) {
      const page = await browser.newPage({ viewport: { width: mobile ? 360 : 1280, height: 790 },
        isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
      page.setDefaultTimeout(6000);
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) {
          if (window.denyCopy) throw new Error('Denied');
          window.copied = text;
        } } });
      });
      await page.goto(origin + '/agents');
      await page.locator('#groups .record-copy b').getByText(agent.title, { exact: true }).click();
      const buttons = page.locator('#messages .code-copy');
      await buttons.first().waitFor();
      assert.equal(await buttons.count(), 2);
      const pre = page.locator('#messages .code-block pre').first();
      const x = (await buttons.first().boundingBox()).x;
      assert.ok(await pre.evaluate((el) => (el.scrollLeft = el.scrollWidth, el.scrollLeft > 0)));
      assert.equal((await buttons.first().boundingBox()).x, x);
      if (mobile) await buttons.first().tap();
      else await buttons.first().press('Enter');
      assert.equal(await page.evaluate(() => window.copied), source);
      assert.equal(await buttons.first().getAttribute('aria-label'), 'Copied');
      await page.evaluate(() => { window.denyCopy = true; });
      await buttons.last().click();
      assert.equal(await page.evaluate(() => window.getSelection().getRangeAt(0).toString()), 'second\n');
      await page.close();
    }
  });

test('chat shows message times and one elapsed footer per completed or stopped turn',
  { skip: !playwright, timeout: 30_000 }, async (t) => {
    const { origin, browser } = await fixture(t);
    const thread = '01944000-1111-7777-aaaa-555555555555';
    const agent = { id: 'agent-fixture', title: 'Timing fixture', kind: 'codex', state: 'idle', chat: true, thread,
      pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
    const time = '2026-12-01T12:04:05.123Z';
    const checkingMarkdown = 'Checking now.\n\n[Report](https://example.test/report)';
    const messages = [
      { id: 1, role: 'user', text: 'When did this start?', time },
      { id: 2, role: 'assistant', text: checkingMarkdown, time },
      { id: 3, role: 'assistant', text: 'Here is the result.', time },
      { id: 5, role: 'workbench', text: 'Confirmed by the executor.', time, workbench: { kind: 'report', title: 'Verifier' } },
      { id: 7, role: 'user', text: 'An older message without timing' },
    ];
    const turnTimings = [{ id: 4, time: Date.parse(time), durationMs: 134120 }, { id: 6, time: Date.parse(time), durationMs: 820 },
      { id: 8, time: Date.parse(time), durationMs: 1000 }, { id: 9, time: Date.parse(time), durationMs: 2000 }];
    for (const mobile of [false, true]) {
      const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1440, height: 850 },
        isMobile: mobile, hasTouch: mobile, timezoneId: 'UTC', serviceWorkers: 'block' });
      page.setDefaultTimeout(6500);

      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) {
          if (window.fixtureClipboardFails) throw new Error('Clipboard unavailable');
          window.fixtureClipboard = text;
        } } });
      });      await page.route('**/api/**', (route) => {
        switch (new URL(route.request().url()).pathname) {
          case '/api/session': return route.continue();
          case '/api/workspace': return route.fulfill({ json: { nodes: [
            { id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent] },
          ] } });
          case '/api/history': return route.fulfill({ json: { messages, before: null, stopped: [6], turnTimings } });
          default: return route.fulfill({ json: {} });
        }
      });
      await page.goto(origin + '/agents');
      await page.locator('#groups .record-copy b').getByText(agent.title, { exact: true }).click();
      const rows = page.locator('#messages > [data-history-id]');
      const row = (id) => page.locator('#messages > [data-history-id="' + id + '"]');
      await row(7).waitFor();
      assert.deepEqual(await rows.evaluateAll((items) => items.map((item) => item.dataset.historyId)), ['1', '2', '3', '4', '5', '6', '7', '8', '9']);
      assert.equal(await row(8).isHidden(), true);
      assert.equal(await row(9).isHidden(), true);
      assert.equal(await row(1).locator('time').getAttribute('datetime'), time);
      assert.equal(await row(5).locator('.message-meta > time').getAttribute('datetime'), time);
      assert.equal(await row(7).locator('time').count(), 0);
      assert.match(await row(4).innerText(), /Worked for 2m 14s/);
      assert.match(await row(6).innerText(), /Stopped\s*Worked for <1s/);
      assert.equal(await page.locator('#messages .turn-timing:visible').count(), 2);
      assert.equal(await row(2).locator('time').count(), 0);
      const overlay = page.locator('#overlay');
      const drawer = overlay.locator(':scope[data-drawer][open] > .sheet');
      const toast = page.locator('#toast');
      const checkingParagraph = row(2).locator('.message-content > p').first();
      async function holdMessage() {
        await checkingParagraph.scrollIntoViewIfNeeded();
        const { x, y, width, height } = await checkingParagraph.boundingBox();
        const device = await page.context().newCDPSession(page);
        await device.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x + width / 2, y: y + height / 2 }] });
        try {
          await drawer.waitFor();
          assert.deepEqual(await drawer.evaluate((sheet) => {
            const { left, right } = sheet.getBoundingClientRect();
            return [left, innerWidth - right, document.activeElement === sheet];
          }), [12, 12, true]);
        } finally {
          await device.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await device.detach();
        }
      }
      if (mobile) {
        await holdMessage();
        assert.equal(await drawer.evaluate((sheet) => document.activeElement === sheet), true);
        assert.equal(await drawer.locator('.sheet-row:is(:focus, :active)').count(), 0);
        assert.equal(await page.locator('#messages.selecting').count(), 0);
      } else {
        await checkingParagraph.click({ button: 'right' });
        await page.locator('#overlay:popover-open .message-menu-time').waitFor();
      }
      const exact = page.locator('#overlay .message-menu-time');
      assert.match(await exact.innerText(), /12:04:05\s*PM UTC/);
      assert.equal(await exact.getAttribute('datetime'), time);
      if (mobile) {
        const selection = () => page.evaluate(() => window.getSelection().toString());
        assert.equal(await selection(), '');
        const { left, right, centerY } = await exact.evaluate((time) => {
          const range = document.createRange();
          range.selectNodeContents(time);
          const { left, right, top, height } = range.getBoundingClientRect();
          return { left, right, centerY: top + height / 2 };
        });
        await page.mouse.move(left + 1, centerY);
        await page.mouse.down();
        await page.mouse.move(right + 1, centerY, { steps: 8 });
        await page.mouse.up();
        assert.equal(await selection(), '');
        await page.keyboard.press('ArrowDown');
        const reply = page.locator('#overlay').getByRole('button', { name: 'Reply with quote' });
        assert.equal(await reply.evaluate((button) => document.activeElement === button), true);
        await reply.tap();
        await page.locator('#overlay').waitFor({ state: 'hidden' });
        await page.locator('#draft-quote').getByText('Checking now.').waitFor();
        await holdMessage();
        await drawer.getByRole('button', { name: 'Select text', exact: true }).tap();
        const selectable = overlay.locator('.message-text-selection');
        await selectable.getByText('Checking now.', { exact: true }).waitFor();
        assert.equal(await drawer.count(), 0);
        assert.equal(await selectable.evaluate((region) => getComputedStyle(region).userSelect), 'text');
        const word = await selectable.locator('p').first().evaluate((paragraph) => {
          const range = document.createRange();
          range.setStart(paragraph.firstChild, 0);
          range.setEnd(paragraph.firstChild, 'Checking'.length);
          const { left, right, top, height } = range.getBoundingClientRect();
          return { start: left + 1, end: right - 1, y: top + height / 2 };
        });
        await page.mouse.move(word.start, word.y);
        await page.mouse.down();
        await page.mouse.move(word.end, word.y, { steps: 8 });
        await page.mouse.up();
        assert.equal(await selection(), 'Checking');
        await overlay.locator('#close').tap();
        await overlay.waitFor({ state: 'hidden' });
        await page.waitForFunction(() => !window.getSelection().toString());
        assert.equal(await page.locator('#messages.selecting').count(), 0);
        await holdMessage();
      }
      await overlay.getByRole('button', { name: 'Copy Markdown', exact: true }).click();
      await toast.getByText('Message copied', { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.fixtureClipboard), checkingMarkdown);
      assert.equal(await page.locator('#messages.selecting').count(), 0);
      if (!mobile) {
        await toast.locator('#notification-dismiss').click();
        await checkingParagraph.click({ button: 'right' });
        await overlay.getByRole('button', { name: 'Select messages' }).click();
        await row(3).locator('.message-pick').check();
        const selectionReference = await page.evaluate(() => history.state.workbench);
        const copy = page.locator('#copy-selection');
        await page.evaluate(() => { window.fixtureClipboardFails = true; });
        await copy.click();
        await toast.getByText('Couldn’t copy the selected text.').waitFor();
        assert.equal(await page.locator('#messages .message-pick:checked').count(), 2);
        await toast.locator('#notification-dismiss').click();
        await page.evaluate(() => { window.fixtureClipboardFails = false; });
        await copy.click();
        await toast.getByText('2 messages copied', { exact: true }).waitFor();
        await copy.waitFor({ state: 'hidden' });
        await page.waitForFunction((reference) => history.state.workbench !== reference, selectionReference);
        assert.equal(await page.locator('#messages .message-pick:checked').count(), 0);
        assert.equal(await page.evaluate(() => window.fixtureClipboard), checkingMarkdown + '\n\nHere is the result.');
        assert.equal(await page.locator('#notification-count').isVisible(), false);
        await page.locator('#notification-trigger').click();
        assert.equal(await page.locator('#notification-list .notification-row').count(), 0);
      }
      await page.close();
    }
  });

test('mobile chat reconnects its focused composer after a suspended IME or keyboard dismissal',
  { skip: !playwright, timeout: 30_000 }, async (t) => {
    const { origin, browser } = await fixture(t);
    const thread = '01944000-1111-7777-aaaa-555555555555';
    const agent = { id: 'composer-fixture', title: 'Composer fixture', kind: 'codex', state: 'idle', chat: true, thread,
      pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
    const page = await browser.newPage({ viewport: { width: 390, height: 850 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    await page.route('**/api/**', (route) => {
      switch (new URL(route.request().url()).pathname) {
        case '/api/session': return route.continue();
        case '/api/workspace': return route.fulfill({ json: { nodes: [
          { id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent] },
        ] } });
        case '/api/history': return route.fulfill({ json: { messages: [], before: null } });
        default: return route.fulfill({ json: {} });
      }
    });
    await page.goto(origin + '/agents');
    await page.locator('#groups .record-copy b').getByText(agent.title, { exact: true }).tap();
    const input = page.locator('#chat-input');
    await input.fill('Keep this draft');
    await input.evaluate((field) => {
      field.addEventListener('blur', () => { field.dataset.blurs = String(Number(field.dataset.blurs || 0) + 1); });
      field.dispatchEvent(new CompositionEvent('compositionstart'));
    });
    await input.tap();
    assert.equal(await input.getAttribute('data-blurs'), null, 'an active composition can keep its focus');

    await input.evaluate((field) => {
      // The browser can restore the page before ending the old IME session.
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      field.setSelectionRange(0, 4, 'forward');
      field.addEventListener('mousedown', (event) => event.preventDefault(), { once: true });
    });
    await input.tap();
    assert.deepEqual(await input.evaluate((field) => [document.activeElement === field, field.dataset.blurs,
      field.value, field.selectionStart, field.selectionEnd]), [true, '1', 'Keep this draft', 0, 4]);

    await input.evaluate((field) => {
      const viewport = window.visualViewport;
      for (const height of [window.innerHeight - 270, window.innerHeight]) {
        Object.defineProperty(viewport, 'height', { configurable: true, value: height });
        viewport.dispatchEvent(new Event('resize'));
      }
      delete viewport.height;
      field.setSelectionRange(field.value.length, field.value.length);
    });
    await input.tap();
    assert.equal(await input.getAttribute('data-blurs'), '2', 'dismissed keyboard can be reopened on the next tap');
    await page.keyboard.insertText(' now');
    const draft = await input.inputValue();
    assert.match(draft, /now/);
    await page.reload();
    await input.waitFor();
    assert.equal(await input.inputValue(), draft);
    await page.close();
  });

test('Activities shows confirmations, queued messages, and tasks while late history keeps its recorded order',
  { skip: !playwright, timeout: 30_000 }, async (t) => {
    const { origin, browser } = await fixture(t);
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    const thread = '01944000-1111-7777-aaaa-555555555555';
    const agent = { id: 'agent-fixture', title: 'Office研发', kind: 'codex', state: 'working', chat: true, thread,
      confirmationThread: thread, pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
    const person = { title: 'Agent', thread };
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
      if (url.pathname === '/api/agent-tasks') return route.fulfill({ json: { tasks: [
        { id: 12, title: 'Finish the rollout', state: 'in-progress', description: 'Check the release.' },
      ] } });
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
    await tooltip.getByText(/^Activities/).waitFor();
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
    await activity.locator('.confirmation-item[data-card-variant="attention"]').waitFor();
    assert.deepEqual(await activity.locator('.chat-activity-heading:visible > span:first-of-type').allTextContents(),
      ['Confirmations', 'Message queue']);
    assert.equal(await page.locator('#chat-tasks').isVisible(), true);
    assert.equal(await activity.getByRole('button', { name: 'Resolved' }).count(), 0);
    await pending.getByRole('textbox').fill('Proceed');
    await pending.getByRole('textbox').press('Enter');
    const refreshed = page.waitForResponse((response) => isConfirmationRead(response.request()) && !confirmations.length);
    await pending.getByRole('button', { name: 'Retry delivery' }).click();
    const empty = pending.getByText('Nothing needs confirmation.');
    await empty.waitFor();
    await refreshed;
    await reopenWhileRefreshing(empty);
    assert.equal(await queue.getByText('Queued separately').isVisible(), true);
    assert.equal(resolvedReads, 0);
    await page.keyboard.press('Escape');
    await page.locator('#chat-tasks').click();
    await activity.getByRole('link', { name: /Finish the rollout/ }).waitFor();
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

test('Activities shows cached current tasks while revalidating on desktop and mobile', {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = { id: 'current-agent', kind: 'codex', state: 'idle', chat: true, thread: randomUUID(),
    title: 'Current Agent', pane: { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4' } };
  const other = { ...agent, id: 'other-agent', title: 'Other Agent', thread: randomUUID(),
    pane: { ...agent.pane, key: '1.2.5.6', window: '@5', pane: '%6' } };
  const peer = { ...agent, title: 'Same Agent on another machine' };
  const machine = { name: 'Fixture', state: 'online', snapshotAvailable: true };
  const nodes = [{ ...machine, id: 'local', agents: [agent, other] },
    { ...machine, id: 'peer', name: 'Peer', agents: [peer] }];
  const task = { id: 42, title: 'Review ' + 'a-very-long-task-title-'.repeat(12), state: 'review',
    owner: { direction: randomUUID(), name: 'Release direction' },
    assignee: { thread: agent.thread, title: agent.title },
    latestUpdate: { text: 'Ready for **review**.', at: Date.parse('2026-12-10T04:30:00Z'), state: 'review' } };
  const updated = { ...task, title: 'Updated task' };

  for (const [label, width, height, isMobile] of [['desktop', 1440, 900, false], ['phone', 390, 844, true]]) {
    await t.test(label + ' ' + width + '×' + height, async () => {
      const page = await browser.newPage({ viewport: { width, height }, isMobile, hasTouch: isMobile, serviceWorkers: 'block' });
      page.setDefaultTimeout(6500);
      let session = { authenticated: true, viewId: 'fixture-session', role: 'operator', nodes: ['local', 'peer'] };
      let nextRead;
      function holdRead(tasks, status = 200) {
        assert.equal(nextRead, undefined);
        const started = Promise.withResolvers();
        const ready = Promise.withResolvers();
        const complete = Promise.withResolvers();
        nextRead = async (route, params) => {
          started.resolve(params);
          await ready.promise;
          try { await route.fulfill({ status, json: status === 200 ? { tasks } : { error: 'Read failed' } }); }
          finally { complete.resolve(); }
        };
        return { started: started.promise, finish() { ready.resolve(); return complete.promise; } };
      }
      await page.route('**/api/**', (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/api/session') return route.fulfill({ json: session });
        if (url.pathname === '/api/workspace') return route.fulfill({ json: { nodes, sharedTasks: true } });
        if (url.pathname === '/api/kanban/42') return route.fulfill({ json: { ...updated, history: [
          { kind: 'updated', at: task.latestUpdate.at, state: task.state, note: task.latestUpdate.text },
        ] } });
        if (url.pathname === '/api/kanban') return route.fulfill({ json: { tasks: [task], next: null } });
        if (url.pathname === '/api/agent-tasks') {
          const reader = nextRead;
          nextRead = undefined;
          if (reader) return reader(route, url.searchParams);
          return route.fulfill({ json: { tasks: [] } });
        }
        return route.fulfill({ json: { messages: [], items: [] } });
      });

      const panel = page.locator('.chat-activity-tasks');
      const loading = panel.getByText('Loading tasks…', { exact: true });
      const empty = panel.getByText('No unfinished tasks are assigned to this Agent.', { exact: true });
      const taskLink = panel.getByRole('link', { name: /Review a-very-long-task-title/ });
      const updatedLink = panel.getByRole('link', { name: /Updated task/ });
      const close = () => page.locator('#overlay #close').click();
      const open = () => page.locator('#chat-tasks').click();
      async function select(target) {
        const row = page.locator('#groups').getByText(target.title, { exact: true });
        const back = page.locator('#back');
        if (isMobile && await back.isVisible()) await back.click();
        await row.click();
        await page.locator('#detail-name').getByText(target.title, { exact: true }).waitFor();
      }
      try {
        await page.goto(origin + '/agents');
        await page.locator('#kanban-trigger').click();
        const laneCard = page.locator('.kanban-lane[data-state="review"] .kanban-card');
        await laneCard.waitFor();
        assert.equal(await laneCard.locator('.kanban-card-title small').textContent(), '#42');
        assert.equal(await laneCard.locator('.kanban-card-state').count(), 0);
        assert.equal(await laneCard.locator('.kanban-open-task > .glyph').count(), 1);
        await page.locator('#kanban-close').click();

        await select(agent);
        const initial = holdRead([task]);
        await open();
        await loading.waitFor();
        await initial.started;
        await initial.finish();
        await taskLink.waitFor();

        await close();
        const stale = holdRead([{ ...task, title: 'Stale response' }]);
        await open();
        await stale.started;
        assert.equal(await taskLink.isVisible(), true);
        assert.equal(await loading.isVisible(), false);
        assert.deepEqual(await taskLink.evaluate((link) => {
          const heading = link.querySelector('.kanban-card-title');
          const number = link.querySelector('small').getBoundingClientRect();
          const badge = link.querySelector('.kanban-card-state').getBoundingClientRect();
          const meta = link.querySelector('.kanban-card-meta').getBoundingClientRect();
          const title = heading.getBoundingClientRect();
          return {
            fullWidth: Math.abs(title.width - meta.width) < 1,
            singleLine: getComputedStyle(heading).whiteSpace === 'nowrap' && heading.scrollHeight === heading.clientHeight,
            ellipsis: getComputedStyle(heading).textOverflow === 'ellipsis' && heading.scrollWidth > heading.clientWidth,
            secondRow: title.bottom < badge.top && number.right < badge.left && Math.abs(badge.right - meta.right) < 1,
          };
        }), { fullWidth: true, singleLine: true, ellipsis: true, secondRow: true });
        await panel.getByRole('link', { name: /Current Agent/ }).waitFor();
        await panel.getByText('Ready for review.', { exact: true }).waitFor();

        await close();
        await select(peer);
        const peerRead = holdRead([]);
        await open();
        assert.equal((await peerRead.started).get('node'), 'peer');
        assert.equal(await taskLink.isVisible(), false);
        await loading.waitFor();
        await peerRead.finish();
        await empty.waitFor();
        await close();
        await select(other);
        const otherRead = holdRead([]);
        await open();
        assert.equal((await otherRead.started).get('agent'), other.id);
        await loading.waitFor();
        await otherRead.finish();
        await empty.waitFor();

        await close();
        const failure = holdRead([], 502);
        await open();
        await failure.started;
        assert.equal(await empty.isVisible(), true);
        await failure.finish();
        await close();

        await select(agent);
        const refreshed = holdRead([updated]);
        await open();
        await refreshed.started;
        assert.equal(await taskLink.isVisible(), true);
        await refreshed.finish();
        await updatedLink.waitFor();
        await stale.finish();
        await close();

        const taskFailure = holdRead([], 502);
        await open();
        await taskFailure.started;
        assert.equal(await updatedLink.isVisible(), true);
        await taskFailure.finish();
        await updatedLink.click();
        const details = page.locator('#kanban-task-dialog');
        await details.getByRole('heading', { name: updated.title, exact: true }).waitFor();
        assert.equal(await details.locator('.kanban-latest-update time').getAttribute('datetime'), '2026-12-10T04:30:00.000Z');
        await page.locator('#kanban-task-close').click();

        const denial = holdRead([], 403);
        await open();
        await denial.started;
        assert.equal(await updatedLink.isVisible(), true);
        await denial.finish();
        await panel.getByText('Could not load the task board.', { exact: true }).waitFor();
        assert.equal(await updatedLink.count(), 0);
        await close();

        const recovered = holdRead([updated]);
        await open();
        await recovered.started;
        await loading.waitFor();
        await recovered.finish();
        await updatedLink.waitFor();
        await close();

        session = { ...session, role: 'viewer' };
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.locator('html[data-workbench-access="viewer"]').waitFor();
        const changedGrant = holdRead([updated]);
        await open();
        await changedGrant.started;
        await loading.waitFor();
        await changedGrant.finish();
        await updatedLink.waitFor();
        await close();

        const expired = holdRead([], 401);
        await open();
        await expired.started;
        assert.equal(await updatedLink.isVisible(), true);
        session = { authenticated: false };
        await expired.finish();
        await page.locator('#passkey').waitFor();
        assert.equal(await panel.locator('.kanban-card').count(), 0);
        assert.equal((await page.locator('#groups').textContent()).trim(), '');
        assert.equal(await page.locator('#agent-pins').count(), 1);
        assert.equal(await page.locator('#agent-rows').count(), 1);

        session = { authenticated: true, loopback: true };
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await select(agent);
        const newLogin = holdRead([]);
        await open();
        await newLogin.started;
        await loading.waitFor();
        await newLogin.finish();
        await empty.waitFor();
      } finally { await page.close(); }
    });
  }
});

test('Activities keeps its async groups in place and only reuses confirmed data in the same grant', {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = (title, pane) => {
    const thread = randomUUID();
    return { id: title.toLowerCase(), title, thread, kind: 'codex', state: 'idle', chat: true,
      confirmationThread: thread, confirmationCount: 1,
      pane: { key: '1.2.' + pane + '.' + pane, session: '$2', window: '@' + pane, pane: '%' + pane } };
  };
  const first = agent('First', 4);
  const second = { ...agent('Second', 6), kind: 'trae', conversation: 'terminal', chatFeatures: { queue: true } };
  const groups = [
    { path: 'confirmations', label: 'Confirmations', loading: 'Loading confirmations…', empty: 'Nothing needs confirmation.',
      error: 'Confirmation read failed', row: 'Check delivery', data: [{ id: randomUUID(), title: 'Check delivery',
        message: 'Can we proceed?', participants: [{ title: first.title, thread: first.thread }] }] },
    { path: 'chat-queue', label: 'Message queue', loading: 'Reading the message queue…', empty: 'No queued messages.',
      error: 'Could not read this conversation’s queue.', row: 'Queued separately', data: [{ text: 'Queued separately' }] },
  ];
  const endpoint = (thread, items) => ({ items, thread });
  for (const [label, viewport, isMobile] of [['desktop', { width: 1440, height: 900 }, false],
    ['phone', { width: 390, height: 844 }, true]]) {
    await t.test(label, async () => {
      const page = await browser.newPage({ viewport, isMobile, hasTouch: isMobile, serviceWorkers: 'block', reducedMotion: 'reduce' });
      page.setDefaultTimeout(6500);
      let session = { authenticated: true, viewId: 'activity-fixture', role: 'operator', nodes: ['local'] };
      let firstConfirmationCount = 1;
      const plans = new Map();
      const data = new Map();
      const key = (path, target) => path + '/' + target.id;
      function hold(target, content, status = 200) {
        return groups.map((group) => {
          const id = key(group.path, target);
          assert.equal(plans.has(id), false);
          const started = Promise.withResolvers();
          const ready = Promise.withResolvers();
          const complete = Promise.withResolvers();
          const items = content(group);
          const code = typeof status === 'function' ? status(group) : status;
          plans.set(id, async (route) => {
            started.resolve();
            await ready.promise;
            try { await route.fulfill({ status: code, json: code === 200
              ? endpoint(target.thread, items) : { error: group.error } }); }
            catch {}
            finally { complete.resolve(); }
          });
          return { started: started.promise, finish({ remember = true } = {}) {
            if (remember && code === 200) data.set(id, items);
            ready.resolve();
            return complete.promise;
          } };
        });
      }
      await page.route('**/api/**', (route) => {
        const url = new URL(route.request().url());
        const path = url.pathname.slice('/api/'.length);
        if (path === 'session') return route.fulfill({ json: session });
        if (path === 'workspace') return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online',
          snapshotAvailable: true, chatQueue: true,
          agents: [{ ...first, confirmationCount: firstConfirmationCount }, second] }], sharedTasks: true } });
        const target = [first, second].find(({ id }) => id === url.searchParams.get('agent'));
        if (target && groups.some((group) => group.path === path)) {
          const id = key(path, target);
          const plan = plans.get(id);
          plans.delete(id);
          if (plan) return plan(route);
          return route.fulfill({ json: endpoint(target.thread, data.get(id) || []) });
        }
        return route.fulfill({ json: { messages: [] } });
      });
      const panel = page.locator('.chat-activity-panel');
      const section = (group) => panel.locator('.chat-activity-section').filter({ has: page.getByRole('heading', { name: group.label }) });
      const open = () => page.locator('#chat-activity').click();
      const close = () => page.locator('#overlay #close').click();
      const select = async (target) => {
        if (isMobile && await page.locator('#back').isVisible()) await page.locator('#back').click();
        await page.locator('#groups').getByText(target.title, { exact: true }).click();
      };
      const started = (reads) => Promise.all(reads.map((read) => read.started));
      const show = async (state) => {
        for (const group of groups) await section(group).getByText(group[state], { exact: true }).waitFor();
      };
      const geometry = () => panel.locator('.chat-activity-section:not([hidden])').evaluateAll((sections) =>
        sections.map((section) => {
          const { y, height } = section.getBoundingClientRect();
          return { y: Math.round(y), height: Math.round(height) };
        }));
      async function sameGeometry(expected) {
        const actual = await geometry();
        assert.equal(actual.length, expected.length);
        for (const [index, size] of actual.entries()) {
          assert.equal(size.height, expected[index].height);
          assert.ok(Math.abs(size.y - expected[index].y) <= 1, JSON.stringify({ size, expected: expected[index] }));
        }
      }
      try {
        await page.goto(origin + '/agents');
        const cold = hold(first, () => []);
        await select(first);
        await open();
        await started(cold);
        await show('loading');
        for (const group of groups) {
          assert.equal(await section(group).getByRole('status').textContent(), group.loading);
          assert.equal(await section(group).getByText(group.empty, { exact: true }).count(), 0);
        }
        const coldSize = await geometry();
        for (const read of cold) await read.finish();
        await show('empty');
        await sameGeometry(coldSize);
        await close();

        const nonEmpty = hold(first, (group) => group.data);
        await open();
        await started(nonEmpty);
        await show('empty');
        await sameGeometry(coldSize);
        await Promise.all(nonEmpty.map((read) => read.finish()));
        await show('row');
        const fullSize = await geometry();
        await sameGeometry(coldSize);
        await close();
        firstConfirmationCount = 3;
        await page.getByRole('button', { name: 'Activities (4)', exact: true }).waitFor();

        const backgroundError = hold(first, () => [], 502);
        await open();
        await started(backgroundError);
        await show('row');
        await Promise.all(backgroundError.map((read) => read.finish()));
        await sameGeometry(fullSize);
        for (const group of groups) assert.equal(await section(group).locator('.chat-activity-count').textContent(), '1');
        await close();

        const stale = hold(first, () => []);
        await open();
        await started(stale);
        await close();
        const failed = hold(second, () => [], 502);
        await select(second);
        await open();
        await started(failed);
        await show('loading');
        await Promise.all(stale.map((read) => read.finish({ remember: false })));
        await sameGeometry(coldSize);
        for (const read of failed) await read.finish();
        await show('error');
        await sameGeometry(coldSize);
        const recovered = hold(second, () => []);
        for (const group of groups) await section(group).getByRole('button', { name: 'Refresh', exact: true }).click();
        await started(recovered);
        await show('loading');
        await Promise.all(recovered.map((read) => read.finish()));
        await show('empty');
        await close();

        const queueGroup = groups.find(({ path }) => path === 'chat-queue');
        const queued = hold(second, (group) => group === queueGroup ? group.data : []);
        await open();
        await started(queued);
        await Promise.all(queued.map((read) => read.finish()));
        const queueSection = section(queueGroup);
        await queueSection.getByText(queueGroup.row, { exact: true }).waitFor();
        await close();
        const queueUnavailable = hold(second, () => [], (group) => group === queueGroup ? 503 : 200);
        await open();
        await started(queueUnavailable);
        await Promise.all(queueUnavailable.map((read) => read.finish()));
        await queueSection.getByText(queueGroup.error, { exact: true }).waitFor();
        assert.equal(await queueSection.getByText(queueGroup.row, { exact: true }).count(), 0);
        assert.equal(await queueSection.locator('.chat-activity-count').isHidden(), true);
        await close();

        await select(first);
        const denied = hold(first, () => [], 403);
        await open();
        await started(denied);
        await show('row');
        await Promise.all(denied.map((read) => read.finish()));
        await show('error');
        for (const group of groups) {
          assert.equal(await section(group).getByText(group.row, { exact: true }).count(), 0);
          assert.equal(await section(group).locator('.chat-activity-count').isHidden(), true);
        }
        await close();
        const restore = hold(first, (group) => group.data);
        await open();
        await started(restore);
        await show('loading');
        await Promise.all(restore.map((read) => read.finish()));
        await show('row');
        await close();

        const beforeGrant = hold(first, (group) => group.data);
        await open();
        await started(beforeGrant);
        await show('row');
        session = { ...session, role: 'viewer' };
        const afterGrant = hold(first, () => []);
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.locator('html[data-workbench-access="viewer"]').waitFor();
        assert.equal(await panel.count(), 0);
        await open();
        await started(afterGrant);
        await show('loading');
        await Promise.all(beforeGrant.map((read) => read.finish({ remember: false })));
        await show('loading');
        await Promise.all(afterGrant.map((read) => read.finish()));
        await show('empty');
        await close();

        const beforeLogout = hold(first, (group) => group.data);
        await open();
        await started(beforeLogout);
        session = { authenticated: false };
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.locator('#passkey').waitFor();
        await Promise.all(beforeLogout.map((read) => read.finish({ remember: false })));
        assert.equal(await panel.count(), 0);

        const afterLogin = hold(first, () => [], (group) => group === queueGroup ? 502 : 200);
        session = { authenticated: true, loopback: true };
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await select(first);
        await open();
        await started(afterLogin);
        await show('loading');
        await Promise.all(afterLogin.map((read) => read.finish()));
        await section(queueGroup).getByText(queueGroup.error, { exact: true }).waitFor();
        await close();
        data.set(key(queueGroup.path, first), queueGroup.data);
        await page.getByRole('button', { name: 'Activities (4)', exact: true }).waitFor();
      } finally {
        await page.close();
      }
    });
  }
});

test('original confirmation messages load older context and Back restores the same open confirmation', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const id = '01944000-1111-7777-aaaa-555555555555';
  const thread = '01944000-1111-7777-aaaa-555555555556';
  const pane = { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4' };
  const agent = { id: 'requester', title: 'Build requester', kind: 'codex', state: 'idle', pane, chat: true,
    thread, confirmationThread: thread, confirmationCount: 1, direction: 'scope' };
  const confirmation = { id, title: 'Approve scope', message: 'Use the wider scope?', participants: [{ title: agent.title, thread }],
    createdAt: Date.parse('2026-01-01T12:00:03Z'), taskId: 10 };
  const task = { id: 10, title: 'Review scope', state: 'blocked', confirmations: [confirmation],
    assignee: { thread: agent.thread, title: agent.title } };
  let listedConfirmation = confirmation;
  let showReceipt = true;
  let showAnnouncement = true;
  const message = (id, role, text, time, extras) => ({ id, role, text, time: '2026-01-01T12:' + time + 'Z', ...extras });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6500);
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/session') return route.continue();
    if (url.pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent],
    }] } });
    if (url.pathname === '/api/history') return route.fulfill({ json: url.searchParams.has('before')
      ? { before: null, messages: [
        message(3, 'user', 'The original scope question', '00:00'),
        message(4, 'assistant', 'I will review the draft and packaging artifacts.', '00:02',
          { tools: [{ id: 5, name: 'exec', state: 'finished', confirmationRequestAt: confirmation.createdAt,
            ...(showReceipt ? { confirmationRequests: [id] } : { invocation: confirmation.title + '\n' + confirmation.message }) }] }),
        message(6, 'assistant', showAnnouncement ? 'Please choose an option in confirmation ' + id + '.' : 'Waiting for the decision', '00:04'),
      ] } : { before: 100, messages: [message(100, 'assistant', 'Later discussion\n\n'.repeat(45), '30:00')] } });
    if (url.pathname === '/api/confirmations') return route.fulfill({ json: { items: [listedConfirmation] } });
    if (url.pathname === '/api/kanban') return route.fulfill({ json: { tasks: [task] } });
    if (url.pathname === '/api/kanban/10') return route.fulfill({ json: task });
    return route.fulfill({ json: {} });
  });
  const activity = page.locator('.chat-activity-panel');
  const kanban = page.locator('#kanban-task-dialog');
  const openAndReturn = async (panel, useBrowserBack, sourceId) => {
    const summary = panel.locator('.confirmation-item summary');
    await summary.getByText(confirmation.title).waitFor();
    assert.equal(await summary.locator('time').getAttribute('datetime'), '2026-01-01T12:00:03.000Z');
    if (await panel.locator('.confirmation-item').getAttribute('open') === null) await summary.click();
    const draft = panel.getByRole('textbox', { name: 'Your answer' });
    await draft.fill('Draft answer to keep');
    await panel.getByRole('button', { name: 'Open original message', exact: true }).click();
    await panel.waitFor({ state: 'hidden' });
    const original = page.locator('[data-history-id="' + sourceId + '"]');
    const request = original.locator('.confirmation-context-card');
    await request.getByRole('heading', { name: confirmation.title }).waitFor();
    assert.equal(await request.getByText(confirmation.message, { exact: true }).isVisible(), true);
    assert.equal(await request.locator('time').getAttribute('datetime'), '2026-01-01T12:00:03.000Z');
    assert.equal(await request.evaluate((element) => document.activeElement === element), true);
    await request.getByRole('button', { name: 'Open task #10', exact: true }).click();
    await kanban.getByRole('heading', { name: task.title, exact: true }).waitFor();
    await kanban.locator('#kanban-task-close').click();
    await kanban.waitFor({ state: 'hidden' });
    if (!showAnnouncement) assert.equal(await original.locator('.message-tools[open]').count(), 1);
    assert.equal(await page.locator('.confirmation-context-card').count(), 1);
    assert.equal(await page.locator('#messages').getByText('The original scope question').count(), 1);
    assert.equal(await original.evaluate((element) => {
      const area = document.querySelector('#history').getBoundingClientRect();
      const row = element.getBoundingClientRect();
      return row.bottom > area.top && row.top < area.bottom;
    }), true);
    if (useBrowserBack) await page.goBack();
    else await page.getByRole('button', { name: 'Back to Confirmations', exact: true }).click();
    await panel.waitFor();
    assert.equal(await page.locator('.confirmation-context-card').count(), 0);
    assert.equal(await panel.locator('.confirmation-item').getAttribute('open'), '');
    assert.equal(await draft.inputValue(), 'Draft answer to keep');
  };
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await page.locator('#chat-activity').click();
    await activity.locator('.confirmation-item summary').getByText(confirmation.title).click();
    const draft = activity.getByRole('textbox', { name: 'Your answer' });
    await draft.fill('Preserved across the task modal');
    await activity.getByRole('button', { name: 'Open task #10', exact: true }).click();
    await kanban.getByRole('heading', { name: task.title, exact: true }).waitFor();
    await kanban.locator('#kanban-task-close').click();
    await draft.waitFor();
    assert.equal(await draft.inputValue(), 'Preserved across the task modal');
    await openAndReturn(activity, false, 6);
    listedConfirmation = { ...confirmation, taskId: undefined, title: '#10 Approve scope' };
    await page.reload();
    await page.locator('#chat-activity').click();
    await activity.locator('.confirmation-item summary').getByText(listedConfirmation.title).click();
    await activity.getByRole('button', { name: 'Open task #10', exact: true }).click();
    await kanban.getByRole('heading', { name: task.title, exact: true }).waitFor();
    await kanban.locator('#kanban-task-close').click();
    await activity.getByRole('button', { name: 'Open original message', exact: true }).waitFor();
    assert.equal(await page.locator('#kanban-task-dialog').isVisible(), false);

    showReceipt = false;
    showAnnouncement = false;
    await page.goto(origin + '/kanban/10');
    await openAndReturn(kanban, true, 4);
    assert.equal(new URL(page.url()).pathname, '/kanban/10');
  } finally {
    await page.close();
  }
});

test('Activities tracks live blocked Executors and opens their terminal', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = (id, parent) => ({
    key: '1.2.3.' + id, pane: '%' + id, window: '@' + id, session: '$2', direction: 'build',
    ...(parent && { directionParent: '%' + parent }),
  });
  const owner = { id: 'owner', title: 'Build direction', kind: 'codex', state: 'idle', pane: pane(4),
    direction: 'build', expert: true, chat: true, thread: '01944000-1111-7777-aaaa-555555555555',
    confirmationThread: '01944000-1111-7777-aaaa-555555555555' };
  const executor = { id: 'executor', title: 'Compile Executor', kind: 'codex', pane: pane(5, 4), chat: true,
    direction: 'build', directionMemberKind: 'subowner', thread: '01944000-1111-7777-aaaa-555555555556' };
  const other = { ...executor, id: 'other', title: 'Unrelated Executor', state: 'blocked', direction: 'elsewhere',
    pane: { ...pane(6), session: '$6', direction: 'elsewhere' } };
  const session = { id: '$2', title: owner.title, windows: [{ panes: [owner.pane, executor.pane] }] };
  let blocked = true;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6500);
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatQueue: true,
      agents: [owner, { ...executor, state: blocked ? 'blocked' : 'idle',
        ...(blocked && { blockedReason: 'hook_review' }) }, other], sessions: [session],
    }] } });
    if (pathname === '/api/history') return route.fulfill({ json: { messages: [{ id: 1, role: 'user', text: 'Build it.' }] } });
    if (pathname === '/api/chat-queue') return route.fulfill({ json: { thread: owner.thread, items: [] } });
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(owner.title, { exact: true }).click();
    const trigger = page.locator('#chat-activity');
    const prompt = page.getByRole('button', { name: 'Compile Executor Blocked · Hook review' });
    await trigger.click();
    await page.getByRole('heading', { name: /Agents need attention/ }).waitFor();
    assert.equal(await page.locator('#chat-tasks').isVisible(), true);
    assert.deepEqual(await page.locator('.chat-activity-heading:visible > span:first-of-type').allTextContents(),
      ['Agents need attention', 'Confirmations', 'Message queue']);
    assert.equal(await trigger.getAttribute('aria-label'), 'Activities (1)');
    assert.equal(await page.locator('#messages').getByText('Build it.').count(), 1);
    assert.equal(await page.locator('#messages').getByText('Compile Executor').count(), 0);
    assert.equal(await page.locator('.chat-activity-panel').getByText(other.title).count(), 0);
    await prompt.click();
    await page.locator('#link-panel').getByRole('tab', { name: executor.title }).waitFor();
    await page.locator('#close-link-panel:visible, #back-link-panel:visible').click();
    await page.locator('#link-panel .side-terminal').waitFor({ state: 'hidden' });
    assert.equal(await trigger.evaluate((element) => element === document.activeElement), true);
    await trigger.click();
    await prompt.waitFor();
    blocked = false;
    await prompt.waitFor({ state: 'hidden' });
    assert.equal(await trigger.getAttribute('aria-label'), 'Activities');
    blocked = true;
    await prompt.waitFor();
    assert.equal(await trigger.getAttribute('aria-label'), 'Activities (1)');
    assert.equal(await prompt.count(), 1);
  } finally {
    await page.close();
  }
});

test('workspace search groups records and opens Kanban tasks from every page', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4', windowIndex: 1, index: 0 };
  const agent = { id: 'release-agent', title: 'Release agent', kind: 'codex', state: 'working', pane, chat: true,
    thread: '01944000-1111-7777-aaaa-555555555555' };
  const session = { id: '$2', title: 'Release session', pane, windows: [{ id: '@3', index: 1, title: 'Release window', panes: [pane] }] };
  const task = { id: 18, title: 'Release checklist', state: 'done' };
  const remote = { id: 'remote', name: 'Remote machine', state: 'online', snapshotAvailable: true,
    agents: [{ ...agent, title: 'Release remote agent' }] };
  for (const mobile of [false, true]) {
    const page = await browser.newPage({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
    });
    page.setDefaultTimeout(6500);
    let indexReads = 0;
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/session') return route.continue();
      if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent], sessions: [session],
      }, remote] } });
      if (pathname === '/api/history') return route.fulfill({ json: { messages: [] } });
      if (pathname === '/api/kanban/index') {
        indexReads++;
        return route.fulfill({ json: { tasks: new URL(route.request().url()).searchParams.has('node') ? [] : [task] } });
      }
      if (pathname === '/api/kanban') return route.fulfill({ json: { tasks: [], next: null } });
      if (pathname === '/api/kanban/18') return route.fulfill({ json: { ...task, description: 'Ship the changes' } });
      return route.fulfill({ json: {} });
    });
    try {
      const resultList = page.locator('#workspace-search-results');
      const input = page.locator('#workspace-search input');
      const trigger = page.locator('#search-trigger');
      const card = page.locator('#task-view');
      for (const view of ['agents', 'sessions', 'tasks']) {
        await page.goto(origin + '/' + view);
        await trigger.click();
        await input.fill('release');
        assert.match(await resultList.getByRole('group', { name: 'Agents', exact: true }).innerText(), /Release agent/);
        assert.match(await resultList.getByRole('group', { name: 'Sessions', exact: true }).innerText(), /Release session/);
        assert.match(await resultList.getByRole('group', { name: 'Tasks', exact: true }).innerText(), /Release checklist\s+#18 · Done/);
        if (view === 'agents' && !mobile) {
          await input.press('ArrowDown');
          await input.press('ArrowDown');
          const selected = resultList.locator('[aria-selected="true"]');
          assert.match(await selected.innerText(), /Release session/);
        }
        await input.fill(mobile ? '＃１８' : '18');
        assert.match(await resultList.locator('[aria-selected="true"]').innerText(), /Release checklist/);
        if (mobile) await resultList.getByText(task.title, { exact: true }).tap();
        else await input.press('Enter');
        await page.locator('#task-view-title').getByText(task.title, { exact: true }).waitFor();
        await card.getByText('Ship the changes').waitFor();
        assert.equal(new URL(page.url()).pathname, '/tasks/18');
      }
      assert.equal(indexReads, 3);

      await page.goto(origin + '/agents');
      await trigger.click();
      const dialog = page.locator('#workspace-search');
      const clear = dialog.getByRole('button', { name: 'Clear', exact: true });
      assert.equal(await clear.isVisible(), false);
      assert.equal(await dialog.getByRole('button', { name: 'Close', exact: true }).count(), 0);
      await input.fill('#18');
      await resultList.getByText(task.title, { exact: true }).waitFor();
      if (mobile) await clear.tap();
      else {
        await input.press('Tab');
        assert.equal(await clear.evaluate((button) => document.activeElement === button), true);
        await clear.press('Enter');
      }
      assert.equal(await input.inputValue(), '');
      assert.equal(await input.evaluate((field) => document.activeElement === field), true);
      assert.equal(await clear.isVisible(), false);
      assert.equal(await dialog.isVisible(), true);
      assert.equal(await resultList.getByText(task.title, { exact: true }).count(), 0);
      if (mobile) {
        await dialog.evaluate((element) => element.style.setProperty('--ime-height', '280px'));
        assert.ok((await dialog.locator('.sheet').boundingBox()).y >= 24);
        await page.touchscreen.tap(180, 12);
      } else await input.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
      assert.equal(indexReads, 4);

      await page.locator('#state-filter-trigger').click();
      await page.locator('#state-filter-popover [data-filter-key="machine/remote"]').click();
      await page.keyboard.press('Escape');
      const scopedIndex = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === '/api/kanban/index' && url.searchParams.get('node') === 'remote';
      });
      await trigger.click();
      await scopedIndex;
      await input.fill('release');
      await resultList.getByText('Release remote agent', { exact: true }).waitFor();
      assert.equal(await resultList.getByText('Release agent', { exact: true }).count(), 0);
      assert.equal(await resultList.getByRole('group', { name: 'Tasks', exact: true }).count(), 0);
      assert.equal(indexReads, 5);
    } finally {
      await page.close();
    }
  }
});

for (const mobile of [false, true]) {
  test('shared Tasks use machine scope and resolve assignees and requesters on ' + (mobile ? 'mobile' : 'desktop'), {
    skip: !playwright, timeout: 50_000,
  }, async (t) => {
    const { origin, browser } = await fixture(t);
    const id = (suffix) => '01944000-1111-7777-aaaa-55555555555' + suffix;
    const direction = id(1), executorThread = id(2);
    const agent = (number, thread, props = {}) => ({
      id: 'agent-' + number, title: 'Same Agent', kind: 'codex', chat: true, state: 'idle',
      direction, thread, confirmationThread: thread, ...props,
      pane: { key: '1.2.3.' + number, session: '$2', window: '@3', pane: '%' + number },
    });
    const localOwner = agent(1, id(3), { expert: true });
    const localRequester = agent(2, executorThread);
    const owner = agent(3, id(4), { expert: true });
    const executor = agent(4, executorThread, { direction: id(5), confirmationCount: 3 });
    const alias = agent(5, id(6), { threadAlias: executorThread });
    const nodes = [
      { id: 'local', name: 'Fixture', agents: [localOwner, localRequester] },
      { id: 'owner-node', name: 'Coordination', agents: [owner] },
      { id: 'executor-node', name: 'Compute', agents: [executor, alias] },
    ].map((node) => ({ ...node, state: 'online', snapshotAvailable: true }));
    const requester = { thread: executorThread, title: 'Same Agent' };
    const confirmation = (confirmationId, title) => ({
      id: confirmationId, title, message: 'Please verify the input.', taskId: 21, participants: [requester],
    });
    const remoteRequest = { ...confirmation(id(7), 'Remote request'), node: 'executor-node',
      createdAt: Date.parse('2026-01-01T12:00:03Z') };
    const localRequest = confirmation(id(8), 'Legacy request');
    const sharedActivity = { ...confirmation(id(9), 'Shared remote activity'), sharedTask: true };
    const legacyActivity = confirmation(id('a'), 'Legacy remote activity');
    const incompleteActivity = { ...confirmation(id('b'), '#21 Older request'), sharedTask: true, taskId: undefined };
    const crossTask = {
      id: 21, title: 'Release cross-machine', state: 'blocked', node: 'executor-node',
      assignee: { thread: executorThread, title: 'Same Agent', node: 'executor-node' },
      delivery: { queuedAt: null },
    };
    const oldTask = { id: 22, title: 'Release legacy local', state: 'blocked', assignee: { thread: localOwner.thread, title: localOwner.title } };
    const unassigned = { id: 23, title: 'Release unassigned', state: 'blocked', node: null };
    const ownerTask = { id: 24, title: 'Release coordination', state: 'blocked', node: 'owner-node' };
    const tasks = [crossTask, oldTask, unassigned, ownerTask];
    const writes = [];
    const reads = [];
    const page = await browser.newPage({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
    });
    page.setDefaultTimeout(6500);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.route('**/api/**', (request) => {
      const url = new URL(request.request().url());
      const node = url.searchParams.get('node');
      if (url.pathname === '/api/session') return request.continue();
      if (url.pathname === '/api/workspace') return request.fulfill({ json: { nodes } });
      if (url.pathname === '/api/tasks') return request.fulfill({ json: { tasks, sort: 'number-desc' } });
      if (['/api/kanban', '/api/kanban/index'].includes(url.pathname)) {
        reads.push([url.pathname, node]);
        const visible = tasks.filter(({ node: taskNode = 'local' }) => !node || taskNode === null || taskNode === node);
        const results = url.pathname === '/api/kanban/index'
          ? visible.map(({ id, title, state }) => ({ id, title, state })) : visible;
        return request.fulfill({ json: { tasks: results, next: null } });
      }
      if (url.pathname === '/api/kanban/21') return request.fulfill({ json: { ...crossTask, confirmations: [remoteRequest, localRequest] } });
      if (url.pathname === '/api/kanban/22') return request.fulfill({ json: oldTask });
      if (url.pathname === '/api/kanban/21/confirmations') {
        writes.push(request.request().postDataJSON());
        return request.fulfill({ json: { ...confirmation(id(7), 'Remote request'),
          resolution: { from: requester, message: 'Approved', via: 'kanban', awaitingDelivery: [] } } });
      }
      if (url.pathname === '/api/confirmations') {
        return request.fulfill({ json: { items: node === 'executor-node'
          ? [sharedActivity, legacyActivity, incompleteActivity] : [] } });
      }
      if (url.pathname === '/api/history') return request.fulfill({ json: { messages: [] } });
      return request.fulfill({ json: {} });
    });
    const taskRows = page.locator('#task-rows');
    const board = page.locator('#kanban-board-dialog');
    const detail = page.locator('#task-view');
    const searchResults = page.locator('#workspace-search-results');
    const chooseMachine = async (name) => {
      await page.locator('#state-filter-trigger').click();
      const machines = page.locator('#state-filter-popover').getByRole('group', { name: 'Machines', exact: true });
      await machines.getByRole('button', { name, exact: true }).click();
      await page.keyboard.press('Escape');
    };
    const openAgent = async (node, target, action) => {
      const history = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname === '/api/history' && url.searchParams.get('node') === node
          && url.searchParams.get('agent') === target.id && url.searchParams.get('thread') === target.thread;
      });
      await action();
      await history;
      await page.locator('#detail-name').getByText(target.title, { exact: true }).waitFor();
    };
    try {
      await page.goto(origin + '/tasks');
      for (const task of tasks) await taskRows.getByText(task.title, { exact: true }).waitFor();
      await taskRows.locator('[data-task="21"]').getByText(/Awaiting delivery/).waitFor();
      await page.locator('#kanban-trigger').click();
      await board.locator('.kanban-scope').getByText('All machines', { exact: true }).waitFor();
      await board.getByText(oldTask.title, { exact: true }).waitFor();
      assert.ok(reads.some(([path, node]) => path === '/api/kanban' && node === null));
      await page.locator('#kanban-close').click();

      await chooseMachine('Compute');
      await taskRows.getByText(unassigned.title, { exact: true }).waitFor();
      assert.equal(await taskRows.getByText(oldTask.title, { exact: true }).count(), 0);
      assert.equal(await taskRows.getByText(ownerTask.title, { exact: true }).count(), 0);
      await page.locator('#kanban-trigger').click();
      await board.locator('.kanban-scope').getByText('Compute', { exact: true }).waitFor();
      await board.getByText(unassigned.title, { exact: true }).waitFor();
      const card = board.locator('.kanban-card').filter({ hasText: crossTask.title });
      await card.getByText('Awaiting delivery', { exact: true }).waitFor();
      assert.equal(await board.getByText(oldTask.title, { exact: true }).count(), 0);
      assert.ok(reads.some(([path, node]) => path === '/api/kanban' && node === 'executor-node'));
      const executorHref = await card.getByRole('link', { name: 'Open Agent Same Agent · Compute' }).getAttribute('href');
      assert.equal(new URL(executorHref, origin).searchParams.get('node'), 'executor-node');
      await page.locator('#kanban-close').click();

      await page.locator('#search-trigger').click();
      await page.locator('#workspace-search input').fill('release');
      await searchResults.getByText(unassigned.title, { exact: true }).waitFor();
      assert.equal(await searchResults.getByText(oldTask.title, { exact: true }).count(), 0);
      assert.ok(reads.some(([path, node]) => path === '/api/kanban/index' && node === 'executor-node'));
      await searchResults.getByText(crossTask.title, { exact: true }).click();
      await detail.getByText('Awaiting delivery', { exact: true }).waitFor();
      assert.equal(new URL(page.url()).pathname, '/tasks/21');
      const executorLink = detail.getByRole('link', { name: 'Open Agent Same Agent · Compute' });
      await openAgent('executor-node', executor, () => executorLink.click());
      await page.locator('#chat-activity').click();
      const activity = page.locator('.chat-activity-panel');
      const sharedRow = activity.locator('.confirmation-item').filter({ hasText: sharedActivity.title });
      await sharedRow.locator('summary').click();
      await sharedRow.getByRole('button', { name: 'Open task #21', exact: true }).click();
      const taskDialog = page.locator('#kanban-task-dialog');
      await taskDialog.getByRole('heading', { name: crossTask.title, exact: true }).waitFor();
      await page.locator('#kanban-task-close').click();

      for (const item of [legacyActivity, incompleteActivity]) {
        const row = activity.locator('.confirmation-item').filter({ hasText: item.title });
        await row.locator('summary').click();
        assert.equal(await row.getByRole('button', { name: 'Open task #21', exact: true }).count(), 0);
      }
      const legacyRow = activity.locator('.confirmation-item').filter({ hasText: legacyActivity.title });
      await legacyRow.getByRole('button', { name: 'Open original message' }).click();
      const requestContext = page.locator('.confirmation-context-card');
      await requestContext.getByText(legacyActivity.title, { exact: true }).waitFor();
      assert.equal(await requestContext.getByRole('button', { name: 'Open task #21', exact: true }).count(), 0);

      await openAgent('executor-node', executor, () => page.goto(origin + executorHref));

      await page.goto(origin + '/tasks/22');
      const legacyLink = detail.getByRole('link', { name: 'Open Agent Same Agent', exact: true });
      assert.equal(new URL(await legacyLink.getAttribute('href'), origin).searchParams.has('node'), false);
      await openAgent('local', localOwner, () => legacyLink.click());

      await page.goto(origin + '/tasks/21');
      const remoteItem = detail.locator('.confirmation-item').filter({ hasText: 'Remote request' });
      assert.equal(await remoteItem.locator('time').getAttribute('datetime'), '2026-01-01T12:00:03.000Z');
      await remoteItem.locator('summary').click();
      await remoteItem.getByRole('textbox', { name: 'Your answer' }).fill('Approved');
      await remoteItem.getByRole('button', { name: 'Submit answer' }).click();
      await remoteItem.getByText('Answered from Kanban').waitFor();
      assert.deepEqual(writes, [{ id: id(7), message: 'Approved' }]);
      await openAgent('executor-node', executor, () => remoteItem.getByRole('button', { name: 'Open original message' }).click());
      await page.locator('.confirmation-context-card').getByText('Remote request', { exact: true }).waitFor();
      await page.locator('.confirmation-context-card').getByRole('button', { name: 'Open task #21', exact: true }).waitFor();
      await page.goBack();
      await detail.locator('.confirmation-item[open]').getByText('Remote request', { exact: true }).waitFor();
      assert.equal(new URL(page.url()).pathname, '/tasks/21');
      const legacyItem = detail.locator('.confirmation-item').filter({ hasText: 'Legacy request' });
      assert.equal(await legacyItem.locator('time').count(), 0);
      await legacyItem.locator('summary').click();
      await openAgent('local', localRequester, () => legacyItem.getByRole('button', { name: 'Open original message' }).click());
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });
}

test('New and existing sessions expand Agent launch fields inline with independent saved configurations', {
  skip: !playwright, timeout: 70_000,
}, async (t) => {
  const direction = '01944000-1111-7777-aaaa-555555555555';
  const pane = { key: '1.2.4.5', session: '$2', window: '@3', pane: '%4', direction, windowIndex: 1, index: 0 };
  const managed = { id: '$2', title: 'Managed fixture', pane, windows: [] };
  const node = {
    id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true,
    agentSessionCreation: true, agentGoalCreation: true, directionSubdirectionCreation: true,
    sidebar: { launchProfiles: true, launchTool: 'codex', directionLaunch: true },
    sessions: [managed], agents: [],
  };
  const lastDirection = { tool: 'codex', preset: 'single', model: 'gpt-6.2-sol', effort: 'high', yolo: true, speed: 'ultrafast' };
  const lastAgent = { tool: 'codex', preset: 'single', model: 'gpt-6.2-sol', effort: 'xhigh', no_fast: true };
  const expectedExecutor = { tool: 'claude', preset: 'single', model: 'sonnet', effort: 'high' };
  const providers = [
    { id: 'codex', name: 'Codex', efforts: ['high', 'xhigh'], scenes: [], team: true, managed: true, explicitLaunchSpeed: true },
    { id: 'claude', name: 'Claude Code', managed: true, controls: ['speed'],
      models: [{ id: 'sonnet', label: 'Sonnet', efforts: ['low', 'high'] }] },
    { id: 'claude-trae', name: 'Claude Code (Trae)', managed: true },
    { id: 'opencode-trae', name: 'OpenCode (Trae)', managed: true },
    { id: 'pi-trae', name: 'Pi (Trae)', managed: true },
    { id: 'traex', name: 'Trae', managed: true, executorPermission: true },
    { id: 'antigravity', name: 'Antigravity', managed: true, executorPermission: true,
      models: [{ id: 'gemini-high', label: 'Gemini (High)', efforts: [] },
        { id: 'gemini-low', label: 'Gemini (Low)', efforts: [] }] },
  ];
  const writes = [];
  const createdPane = { ...pane, key: '1.2.5.6', session: '$3', window: '@5', pane: '%6', directionExpert: true };
  const title = 'A new direction';
  let publish = false;
  const options = { providers, lastDirection, lastAgent, models: [{ id: 'gpt-6.2-sol', label: 'gpt-6.2-sol', efforts: ['high', 'xhigh', 'ultra'] },
    { id: 'gpt-6-luna', label: 'gpt-6-luna', efforts: ['low', 'max'] }] };
  const { origin, browser } = await fixture(t, (method) => method === 'launch-options' ? options : {});
  const installRoutes = (page) => page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') {
      const machines = publish ? { ...node, sessions: [...node.sessions, { id: '$3', title, pane: createdPane, windows: [] }],
        agents: [{ id: 'new-owner', title, kind: 'codex', chat: true, state: 'idle', pane: createdPane }] } : node;
      return route.fulfill({ json: { nodes: [machines] } });
    }
    if (pathname === '/api/agent-launch-options') return route.continue();
    if (['/api/agents', '/api/subdirections'].includes(pathname)) {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ status: 201, json: pathname === '/api/agents' ? { pane: createdPane } : {} });
    }
    return route.fulfill({ json: {} });
  });

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  await installRoutes(page);
  const sheet = page.locator('#sheet-body');
  const editor = sheet.locator('.launch-profile-editor');
  const choose = sheet.getByRole('button', { name: 'Choose configuration…', exact: true });
  const pick = async (name, value) => {
    await editor.getByRole('button', { name }).click();
    await page.locator('#picker-options').getByRole('button', { name: value, exact: true }).click();
  };
  try {
    await page.goto(origin + '/agents');
    await page.locator('#new-agent').click();
    assert.deepEqual(await sheet.locator('.choice').allTextContents(), ['New Agent', 'Add to existing session']);
    await sheet.getByRole('button', { name: 'New Agent', exact: true }).click();
    await sheet.getByText(/Last used · Codex · gpt-6.2-sol · high · YOLO/).waitFor();
    const machinePicker = sheet.getByRole('button', { name: 'Machine · Fixture', exact: true });
    await machinePicker.click();
    const fieldBounds = await machinePicker.boundingBox();
    const menuBounds = await page.locator('#picker-dialog:popover-open').boundingBox();
    assert.ok(Math.abs(menuBounds.width - fieldBounds.width) < 1, 'form picker must match its field width');
    assert.ok(Math.abs(menuBounds.x - fieldBounds.x) < 1, 'form picker must align with its field');
    await page.keyboard.press('Escape');
    await page.evaluate(() => { document.documentElement.dir = 'rtl'; });
    await machinePicker.focus();
    await page.keyboard.press('Enter');
    const rtlField = await machinePicker.boundingBox();
    const rtlMenu = await page.locator('#picker-dialog:popover-open').boundingBox();
    assert.ok(Math.abs(rtlMenu.width - rtlField.width) < 1 && Math.abs(rtlMenu.x - rtlField.x) < 1,
      'RTL form picker matches and aligns with its field');
    await page.keyboard.press('Escape');
    await page.evaluate(() => { document.documentElement.dir = 'ltr'; });
    assert.equal(await choose.locator('svg').count(), 1);
    assert.equal(await choose.textContent(), '');
    await choose.click();
    await editor.locator('button[aria-label^="Model"]').waitFor();
    assert.equal(await editor.evaluate((el) => el.closest('dialog').id), 'overlay');
    assert.equal(await choose.getAttribute('aria-expanded'), 'true');
    assert.equal(await editor.locator('select, datalist').count(), 0);
    await pick(/^Model · /, 'Custom model');
    await editor.getByRole('textbox', { name: 'Custom model' }).fill('my-codex-model');
    assert.equal(await editor.getByRole('button', { name: 'Reasoning effort · CLI default for this model' }).isDisabled(), true);
    await assertSheetAction(editor.getByRole('button', { name: 'Cancel', exact: true }), 34);
    await assertSheetAction(editor.getByRole('button', { name: 'Use this configuration' }), 34);
    await editor.getByRole('button', { name: 'Use this configuration' }).click();
    assert.equal(await choose.getAttribute('aria-expanded'), 'false');
    await sheet.getByText(/Custom · Codex · my-codex-model · YOLO/).waitFor();
    await sheet.getByRole('button', { name: 'Use last configuration' }).click();
    await choose.click();
    await pick(/^Model · /, 'gpt-6-luna');
    await editor.getByRole('button', { name: 'Reasoning effort · CLI default' }).click();
    assert.deepEqual(await page.locator('#picker-options .choice').allTextContents(), ['CLI default', 'low', 'max']);
    await page.locator('#picker-options').getByRole('button', { name: 'max', exact: true }).click();
    await editor.getByRole('button', { name: 'Reasoning effort · max' }).press('Escape');
    await editor.waitFor({ state: 'hidden' });
    await sheet.getByText(/Last used · Codex · gpt-6.2-sol · high · YOLO/).waitFor();
    await choose.click();
    await editor.getByRole('button', { name: 'Speed · Ultra Fast' }).click();
    assert.deepEqual(await page.locator('#picker-options .choice').allTextContents(), ['Default', 'Fast', 'Ultra Fast']);
    await page.locator('#picker-options').getByRole('button', { name: 'Default', exact: true }).click();
    await editor.getByRole('button', { name: 'Use this configuration' }).click();
    await sheet.getByText(/Custom · Codex · gpt-6.2-sol · high · YOLO · Default/).waitFor();

    await sheet.getByRole('textbox', { name: 'What should this Agent work on?' }).fill(title + '\nKeep the original scope.');
    if (process.env.WORKBENCH_STEER_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.WORKBENCH_STEER_SCREENSHOTS, 'new-agent-goal.png') });
    }
    await assertSheetAction(sheet.getByRole('button', { name: 'New Agent', exact: true }), 34);
    await sheet.getByRole('button', { name: 'New Agent', exact: true }).click();
    const progress = page.locator('.creation-progress:popover-open');
    await progress.getByText('Starting Agent on Fixture…').waitFor();
    assert.equal((await page.locator('#groups').textContent()).includes(title), false);
    publish = true;
    await page.locator('#detail-name').getByText(title, { exact: true }).waitFor();
    await progress.waitFor({ state: 'hidden' });
    assert.deepEqual(writes[0], { node: 'local', newSession: title, goal: title + '\nKeep the original scope.', role: 'direction',
      profile: { tool: 'codex', preset: 'single', model: 'gpt-6.2-sol', effort: 'high', yolo: true, no_fast: true } });

    await page.locator('#new-agent').click();
    await sheet.getByRole('button', { name: 'Add to existing session', exact: true }).click();
    await sheet.getByRole('button', { name: 'Session · ' + title }).click();
    await page.locator('#picker-options').getByRole('button', { name: managed.title, exact: true }).click();
    await sheet.getByRole('button', { name: 'Add Agent', exact: true }).click();
    await sheet.getByText(/Last Quick Agent configuration · Codex · gpt-6.2-sol · xhigh · CLI permissions · Default/).waitFor();
    await sheet.locator('textarea[name="subdirection-goal"]').fill('A new executor');
    await choose.click();
    await editor.getByRole('button', { name: /^Model · / }).waitFor();
    const submit = sheet.getByRole('button', { name: 'Add Agent', exact: true });
    assert.equal(await submit.isDisabled(), true);
    await editor.getByRole('button', { name: /^CLI · / }).click();
    assert.deepEqual(await page.locator('#picker-options .choice').allTextContents(), ['Codex', 'Claude Code', 'Trae', 'Antigravity']);
    await page.locator('#picker-options').getByRole('button', { name: 'Antigravity', exact: true }).click();
    assert.equal(await editor.locator('button[aria-label^="Speed · "]').isVisible(), false);
    assert.equal(await editor.getByRole('button', { name: 'Permissions · CLI default', exact: true }).isVisible(), true);
    await pick(/^Model · /, 'Gemini');
    if (process.env.WORKBENCH_STEER_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.WORKBENCH_STEER_SCREENSHOTS, 'agy-launch.png') });
    }
    await pick(/^Reasoning effort · /, 'low');
    await editor.getByRole('button', { name: 'Use this configuration' }).click();
    await sheet.getByText(/Custom · Antigravity · Gemini · low/).waitFor();
    await choose.click();
    await editor.getByRole('button', { name: 'Reasoning effort · low', exact: true }).waitFor();
    await pick(/^Permissions · /, 'YOLO');
    assert.equal(await editor.getByRole('button', { name: 'Permissions · YOLO', exact: true }).isVisible(), true);
    await pick(/^CLI · /, 'Codex');
    assert.equal(await editor.getByRole('button', { name: 'Speed · Default', exact: true }).isVisible(), true);
    await pick(/^CLI · /, 'Trae');
    assert.equal(await editor.getByRole('button', { name: 'Permissions · YOLO', exact: true }).isVisible(), true);
    await pick(/^Permissions · /, 'CLI default');
    await editor.getByRole('button', { name: 'Use this configuration' }).click();
    await sheet.getByText(/Custom · Trae · CLI default · CLI permissions/).waitFor();
    await choose.click();
    assert.equal(await editor.getByRole('button', { name: 'Permissions · CLI default', exact: true }).isVisible(), true);
    await pick(/^CLI · /, 'Claude Code');
    assert.equal(await editor.locator('button[aria-label^="Speed · "]').isVisible(), false);
    await pick(/^Model · /, 'Sonnet');
    assert.equal(await editor.getByRole('button', { name: /^Permissions · / }).isVisible(), false);
    await pick(/^Reasoning effort · /, 'high');
    await editor.getByRole('button', { name: 'Use this configuration' }).click();
    const response = page.waitForResponse('**/api/subdirections');
    await submit.click();
    await response;
    const { requestId: executorRequestId, ...executorRequest } = writes[1];
    assert.match(executorRequestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(executorRequest, { node: 'local', session: '$2', direction, name: 'A new executor', message: 'A new executor', profile: expectedExecutor });
  } finally {
    await page.close();
  }

  for (const { width, height, expected } of [{ width: 390, height: 844, expected: 'bottom' },
    { width: 800, height: 1024, expected: 'centered' }]) for (const rtl of [false, true]) {
    options.lastDirection = { tool: 'codex', preset: 'single', model: 'gpt-6.2-sol' };
    const touch = await browser.newPage({ viewport: { width, height }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
    if (rtl) await touch.addInitScript(() => document.addEventListener('DOMContentLoaded', () => { document.documentElement.dir = 'rtl'; }));
    const largeButtons = expected === 'centered';
    if (largeButtons) await touch.addInitScript(() => localStorage.setItem('workbench.appearance.large-touch-buttons', 'true'));
    touch.setDefaultTimeout(6000);
    try {
      await installRoutes(touch);
      await touch.goto(origin + '/agents');
      await touch.locator('#new-agent').tap();
      const parent = touch.locator('#overlay[open][data-presentation="' + expected + '"]');
      await parent.getByRole('button', { name: 'New Agent', exact: true }).tap();
      await parent.getByRole('button', { name: 'Choose configuration…', exact: true }).tap();
      const form = parent.locator('.launch-profile-editor');
      await form.waitFor();
      await form.getByRole('button', { name: 'Speed · Default', exact: true }).waitFor();
      await assertSheetAction(form.getByRole('button', { name: 'Use this configuration' }), largeButtons ? 44 : 34);
      await assertSheetAction(parent.getByRole('button', { name: 'New Agent', exact: true }), largeButtons ? 44 : 34);
      const bounds = await parent.locator('.sheet').first().boundingBox();
      if (expected === 'bottom') assert.ok(Math.abs(bounds.y + bounds.height - height) < 2);
      else assert.ok(Math.abs(bounds.y + bounds.height / 2 - height / 2) < 2);
      const modelField = form.getByRole('button', { name: /^Model · / });
      const modelBounds = await modelField.boundingBox();
      await modelField.tap();
      const picker = touch.locator('#picker-dialog[open][data-presentation="' + expected + '"]');
      const pickerBounds = await picker.locator(':scope > .sheet').boundingBox();
      if (expected === 'bottom') {
        assert.equal(pickerBounds.x, 12);
        assert.equal(pickerBounds.width, touch.viewportSize().width - 24);
      } else assert.ok(Math.abs(pickerBounds.width - modelBounds.width) < 1, 'floating picker must match its form field');
      await picker.getByRole('button', { name: 'CLI default', exact: true }).tap();
      assert.equal(await form.getByRole('button', { name: 'Reasoning effort · Select a model first' }).isDisabled(), true);
      await form.getByRole('button', { name: 'Use this configuration' }).tap();
      await parent.getByText(/Custom · Codex · CLI default/).waitFor();
      options.lastDirection = { tool: 'claude-trae', preset: 'single', model: 'DeepSeek-V4.1-Flash', effort: 'high' };
      await touch.goto(origin + '/agents');
      await touch.locator('#new-agent').tap();
      await parent.getByRole('button', { name: 'New Agent', exact: true }).tap();
      await parent.getByText(/Last used · Claude Code · CLI default/).waitFor();
      await parent.getByRole('button', { name: 'Choose configuration…', exact: true }).tap();
      await form.getByRole('button', { name: 'CLI · Claude Code', exact: true }).tap();
      assert.deepEqual(await picker.locator('.choice').allTextContents(), ['Codex', 'Claude Code', 'Trae', 'Antigravity']);
    } finally { await touch.close(); }
  }
});

test('machine permission defaults save independently and survive reload', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  let permission = { revision: 0, mode: 'yolo' };
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'launch-options') return { providers: [], machineCliDefaultsProtocol: 1,
      machineCliDefaults: { permission, agent: { revision: 0, cli: null } } };
    if (method === 'set-machine-cli-default') {
      assert.deepEqual(args, { role: 'permission', revision: permission.revision,
        mode: permission.mode === 'yolo' ? 'default' : 'yolo' });
      permission = { revision: permission.revision + 1, mode: args.mode };
      return permission;
    }
    return {};
  });
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 360 : 1280, height: 810 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    try {
      page.setDefaultTimeout(5500);
      await page.goto(origin + '/agents');
      const picker = page.locator('#machine-permission-default-cli');
      const open = async () => {
        await page.locator('#modules').click();
        await page.locator('#settings-trigger').click();
        await page.locator('.settings-nav [aria-controls="dispatch-models-section"]').click();
        await page.locator('#dispatch-defaults').click();
        await picker.waitFor();
      };
      await open();
      const label = mobile ? 'YOLO' : 'CLI default';
      assert.equal(await picker.innerText(), mobile ? 'CLI default' : 'YOLO');
      await picker.click();
      assert.deepEqual(await page.locator('#picker-options .choice').allTextContents(),
        ['CLI default', 'Ask when needed', 'Auto approval', 'YOLO']);
      await page.locator('#picker-options').getByRole('button', { name: label, exact: true }).click();
      await page.locator('#machine-permission-default-save').click();
      await page.locator('#machine-permission-default-status').filter({ hasText: 'Default permissions saved' }).waitFor();
      await page.reload();
      await open();
      assert.equal(await picker.innerText(), label);
    } finally { await page.close(); }
  }
  assert.equal(permission.revision, 2);
});

test('one machine CLI applies to new Agents from Settings on desktop and mobile', {
  skip: !playwright, timeout: 48_000,
}, async (t) => {
  for (const mobile of [false, true]) await t.test(mobile ? 'Chinese phone' : 'English desktop', async (t) => {
    const words = mobile ? { heading: 'Agent 默认设置', saved: '已保存默认 CLI' }
      : { heading: 'Agent defaults', saved: 'CLI default saved' };
    const providers = [{ id: 'codex', name: 'Codex', managed: true },
      { id: 'traex', name: 'Trae', managed: true }, { id: 'antigravity', name: 'Antigravity', managed: true }];
    const machine = { id: 'local', name: 'Test machine', agentSessionCreation: true, agentGoalCreation: true,
      directionSubdirectionCreation: true, sidebar: { directionLaunch: true, launchProfiles: true },
      sessions: [], agents: [], snapshotAvailable: true };
    let ownerDefault = { revision: 0, cli: null, profile: { tool: 'codex', preset: 'single' }, source: 'installed' };
    const { origin, browser } = await fixture(t, (method, args) => {
      if (method === 'catalog') return machine;
      if (method === 'launch-options') return { directionOwnerDefaults: true, ownerDefault, providers,
        machineCliDefaultsProtocol: 1, machineCliDefaults: { agent: ownerDefault } };
      if (method === 'set-machine-cli-default') {
        assert.deepEqual(args, { role: 'agent', revision: 0, cli: 'traex' });
        ownerDefault = { revision: 1, cli: 'traex', profile: { tool: 'traex', preset: 'single' }, source: 'machine' };
        return ownerDefault;
      }
      return {};
    }, { locale: mobile ? 'zh-CN' : 'en-US' });
    const page = await browser.newPage({
      viewport: mobile ? { width: 320, height: 715 } : { width: 1250, height: 840 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
    });
    let allowCatalog;
    if (mobile) {
      const ready = new Promise((resolve) => { allowCatalog = resolve; });
      await page.route('**/api/workspace**', async (route) => {
        await ready;
        await route.continue();
      });
    }
    t.after(() => { allowCatalog?.(); return page.close(); });
    page.setDefaultTimeout(6000);
    async function openSettings() {
      await page.locator('#modules').click();
      await page.locator('#settings-trigger').click();
      const toc = page.locator('.settings-nav [aria-controls="dispatch-models-section"]');
      await toc.click();
      if (mobile && allowCatalog) {
        assert.equal(await page.locator('#dispatch-defaults').isDisabled(), true);
        allowCatalog();
        allowCatalog = undefined;
      }
      await page.locator('#dispatch-defaults').click();
      return page.locator('#machine-cli-defaults-section');
    }
    await page.goto(origin);
    const section = await openSettings();
    await section.locator('#machine-agent-default-cli').click();
    const picker = page.locator('#picker-dialog:is([open], :popover-open)');
    if (!mobile) {
      await page.keyboard.press('Escape');
      assert.equal(await section.locator('#machine-agent-default-cli').evaluate((element) =>
        document.activeElement === element), true);
      await page.keyboard.press('Enter');
    }
    await picker.getByRole('button', { name: 'Trae', exact: true }).click();
    await section.locator('#machine-agent-default-save').click();
    await section.locator('#machine-agent-default-status').filter({ hasText: words.saved }).waitFor();
    assert.equal(await section.evaluate((element) => element.scrollWidth <= element.clientWidth + 1), true);
    await page.reload();
    await openSettings();
    await section.locator('#machine-agent-default-cli').filter({ hasText: 'Trae' }).waitFor();
    assert.equal(await section.locator('form:visible').count(), 1);
  });
});

test('Chinese creation labels use goals for new and existing sessions', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const direction = randomUUID();
  const pane = { key: '1.2.3.4', session: '$2', window: '@3', pane: '%3', direction, directionExpert: true };
  const owner = { id: 'fixture-owner', title: '试点方向', direction, kind: 'claude', expert: true, state: 'idle', chat: true, pane };
  const node = { id: 'local', name: '测试机器', state: 'online', snapshotAvailable: true, agentSessionCreation: true, agentGoalCreation: true,
    directionSubdirectionCreation: true, sidebar: { launchProfiles: true }, agents: [owner],
    sessions: [{ id: pane.session, title: owner.title, pane, windows: [] }] };
  const { origin, browser } = await fixture(t, () => ({}), { locale: 'zh-CN' });
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      serviceWorkers: 'block', hasTouch: mobile, isMobile: mobile });
    const act = (element) => mobile ? element.tap() : element.click();
    const sheet = page.locator('#sheet-body');
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/session') return route.continue();
      if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [node] } });
      if (pathname === '/api/agent-launch-options') return route.fulfill({ json: {
        providers: [{ id: 'claude', name: 'Claude Code', controls: [], models: [], managed: true }],
      } });
      return route.fulfill({ json: { messages: [] } });
    });
    try {
      await page.goto(origin + '/agents');
      await act(page.locator('#new-agent'));
      assert.deepEqual(await sheet.locator('.choice').allTextContents(), ['新建 Agent', '添加到已有会话']);
      await act(sheet.getByRole('button', { name: '新建 Agent', exact: true }));
      await page.getByRole('heading', { name: '新建 Agent', exact: true }).waitFor();
      await sheet.getByRole('textbox', { name: '要做什么？', exact: true }).waitFor();
      await sheet.getByRole('button', { name: '新建 Agent', exact: true }).waitFor();
      const goal = sheet.locator('textarea[name="agent-goal"]');
      await goal.fill('整理 2.0 的变更记录，核对测试结果');
      assert.equal(await sheet.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
      if (process.env.WORKBENCH_STEER_SCREENSHOTS) {
        await page.screenshot({ path: join(process.env.WORKBENCH_STEER_SCREENSHOTS, mobile ? 'goal-phone.png' : 'goal-desktop.png') });
      }
      await page.keyboard.press('Escape');

      await act(page.locator('#new-agent'));
      await act(sheet.getByRole('button', { name: '添加到已有会话', exact: true }));
      await act(sheet.getByRole('button', { name: '会话 · 选择会话', exact: true }));
      await act(page.locator('#picker-options').getByRole('button', { name: owner.title, exact: true }));
      await act(sheet.getByRole('button', { name: '添加 Agent', exact: true }));
      await page.getByRole('heading', { name: '添加 Agent', exact: true }).waitFor();
      await sheet.getByText('移至会话 · 试点方向', { exact: true }).waitFor();
      await sheet.getByRole('button', { name: '执行机器 · 测试机器', exact: true }).waitFor();
      await sheet.getByRole('textbox', { name: '要做什么？', exact: true }).waitFor();
    } finally { await page.close(); }
  }
});

test('a standalone CLI in a new Session window uses its own model and effort catalog', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const anchor = { key: '1.2.3.14', pane: '%3', window: '@4', session: '$5', windowName: 'Shell', index: 0 };
  const created = { ...anchor, key: '1.2.8.17', pane: '%8', window: '@9', windowName: 'Claude Code' };
  const models = [
    { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium', 'high'], loadPercent: 156 },
    { id: 'opus', label: 'Opus', efforts: ['low', 'high', 'max'] },
  ];
  const providers = [
    { id: 'codex', name: 'Codex', managed: true, controls: ['permission', 'speed'], models: [], explicitLaunchSpeed: true },
    { id: 'opencode', name: 'OpenCode', managed: false, controls: [], modelWritable: false,
      models: [{ id: 'fixture/readonly', label: 'Read-only model' }] },
    { id: 'claude', name: 'Claude Code', managed: false, controls: [], models },
    { id: 'unavailable', name: 'Unavailable CLI', available: false },
  ];
  let legacy = false;
  const { origin, browser } = await fixture(t, (method) => {
    if (method !== 'launch-options') return {};
    if (!legacy) return { providers };
    return { providers: providers.map(({ explicitLaunchSpeed, ...provider }) => provider),
      lastAgent: { tool: 'codex', preset: 'single', no_fast: true } };
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  let launched;
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/session') return route.continue();
    if (url.pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sidebar: { launchProfiles: true },
      sessions: [{ id: anchor.session, title: 'Launch tools', pane: anchor, agentCount: 0,
        windows: (launched ? [anchor, created] : [anchor]).map((pane, index) => ({ id: pane.window, title: pane.windowName, panes: [pane], index })) }],
      agents: [],
    }] } });
    if (url.pathname === '/api/agent-launch-options') {
      assert.equal(url.searchParams.get('target'), 'agent');
      return route.continue();
    }
    if (url.pathname === '/api/agents') {
      launched = route.request().postDataJSON();
      return route.fulfill({ status: 201, json: { pane: created } });
    }
    return route.fulfill({ json: {} });
  });
  const select = async (scope, control, option) => {
    await scope.getByRole('button', { name: control }).click();
    await page.locator('#picker-options').getByRole('button', { name: option, exact: true }).click();
  };
  try {
    await page.goto(origin + '/sessions');
    await page.locator('#new-agent').click();
    const form = page.locator('#sheet-body');
    await form.getByRole('button', { name: 'Window', exact: true }).click();
    await select(form, 'Open in window · Terminal', 'Agent');
    await form.getByText(/Defaults · Codex · CLI default/).waitFor();
    await form.getByRole('button', { name: 'Choose configuration…' }).click();
    const editor = form.locator('.launch-profile-editor');
    const speed = editor.getByRole('button', { name: /^Speed · / });
    assert.equal(await speed.getAttribute('aria-label'), 'Speed · Fast');
    await speed.click();
    assert.deepEqual(await page.locator('#picker-options .choice').allTextContents(), ['Default', 'Fast', 'Ultra Fast']);
    await page.locator('#picker-options').getByRole('button', { name: 'Ultra Fast', exact: true }).click();
    await select(editor, 'Model · CLI default', 'Custom model');
    await editor.getByRole('textbox', { name: 'Custom model' }).fill('fixture-codex');
    assert.equal(await speed.getAttribute('aria-label'), 'Speed · Ultra Fast');
    await select(editor, /^Speed · /, 'Fast');
    await select(editor, 'Model · Custom model', 'CLI default');
    assert.equal(await speed.getAttribute('aria-label'), 'Speed · Fast');
    await editor.getByRole('button', { name: 'CLI · Codex' }).click();
    assert.equal(await page.locator('#picker-options').getByRole('button', { name: 'Unavailable CLI' }).count(), 0);
    await page.locator('#picker-options').getByRole('button', { name: 'OpenCode', exact: true }).click();
    assert.equal(await editor.getByRole('button', { name: 'Model · CLI default' }).isDisabled(), true);
    await select(editor, 'CLI · OpenCode', 'Claude Code');
    assert.equal(await editor.getByRole('button', { name: 'Reasoning effort · Select a model first' }).isDisabled(), true);
    assert.equal(await editor.getByRole('button', { name: /^Permission · / }).isVisible(), false);
    await select(editor, 'Model · CLI default', 'Opus');
    await select(editor, 'Reasoning effort · CLI default', 'max');
    await select(editor, 'Model · Opus', 'Sonnet Load 156%');
    await editor.getByRole('button', { name: 'Reasoning effort · CLI default' }).click();
    assert.deepEqual(await page.locator('#picker-options .choice').allTextContents(), ['CLI default', 'low', 'medium', 'high']);
    await page.locator('#picker-options').getByRole('button', { name: 'high', exact: true }).click();
    await editor.getByRole('button', { name: 'Use this configuration' }).click();
    await form.getByRole('button', { name: 'Create Window', exact: true }).click();
    await page.locator('#term').waitFor();
    assert.equal(await page.locator('#detail-session-pane').evaluate((button) => button.value), created.key);
    assert.deepEqual(launched, { node: 'local', session: anchor.session, pane: anchor.key,
      profile: { tool: 'claude', preset: 'single', model: 'sonnet', effort: 'high' } });
    legacy = true;
    launched = null;
    await page.goto(origin + '/sessions');
    await page.locator('#new-agent').click();
    await form.getByRole('button', { name: 'Window', exact: true }).click();
    await select(form, 'Open in window · Terminal', 'Agent');
    await form.getByText(/Last Quick Agent configuration · Codex.*Fast off/).waitFor();
    await form.getByRole('button', { name: 'Choose configuration…' }).click();
    await speed.click();
    assert.deepEqual(await page.locator('#picker-options .choice').allTextContents(), ['CLI default', 'Fast off']);
    await page.locator('#picker-options').getByRole('button', { name: 'Fast off', exact: true }).click();
    await editor.getByRole('button', { name: 'Use this configuration' }).click();
    await form.getByRole('button', { name: 'Create Window', exact: true }).click();
    await page.locator('#term').waitFor();
    assert.deepEqual(launched.profile, { tool: 'codex', preset: 'single', yolo: false, no_fast: true });
  } finally { await page.close(); }
});

test('a created Terminal opens the authoritative pane once its Session appears', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  const pane = { key: '1.2.3.14', pane: '%3', window: '@4', session: '$5',
    windowName: 'Shell', windowIndex: 1, index: 0, owned: true };
  const shell = { id: pane.session, title: 'Fixture terminal', pane, agentCount: 0,
    windows: [{ id: pane.window, index: 1, title: pane.windowName, panes: [pane] }] };
  let publish = false;
  let writes = 0;
  const taken = Promise.withResolvers();
  await page.routeWebSocket('**/api/terminal?*', (socket) => {
    socket.onMessage((message) => {
      const packet = JSON.parse(message);
      if (packet.type === 'take') { taken.resolve(packet); socket.send(JSON.stringify({ writable: true })); }
    });
    socket.send(JSON.stringify({ initial: '', cols: 80, rows: 24, control: null, canControl: true }));
  });
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, terminalSessionCreation: true,
      sessions: publish ? [shell] : [], agents: [],
    }] } });
    if (pathname === '/api/sessions') {
      writes++;
      assert.deepEqual(route.request().postDataJSON(), { node: 'local', name: shell.title });
      return route.fulfill({ status: 201, json: pane });
    }
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/sessions');
    await page.locator('#new-agent').click();
    const form = page.locator('#sheet-body');
    await form.getByRole('button', { name: 'Session', exact: true }).click();
    await form.getByRole('textbox', { name: 'Session name' }).fill(shell.title);
    await form.getByRole('button', { name: 'Create Session', exact: true }).click();
    const progress = page.locator('.creation-progress:popover-open');
    await progress.getByText('Create Session…').waitFor();
    assert.equal(await page.locator('#term').isVisible(), false);
    assert.equal((await page.locator('#groups').textContent()).includes(shell.title), false);
    publish = true;
    await page.locator('#detail-name').getByText(shell.title, { exact: true }).waitFor();
    await page.locator('#term').waitFor();
    assert.deepEqual(await taken.promise, { type: 'take' });
    await sessionActions(page).getByRole('button', { name: 'Release input' }).waitFor();
    assert.equal(await page.locator('#term-screen').getAttribute('data-history'), null, 'no history does not force a scrollbar');
    assert.equal(await page.locator('#detail-session-pane').evaluate((button) => button.value), pane.key);
    await progress.waitFor({ state: 'hidden' });
    assert.equal(writes, 1);
  } finally { await page.close(); }
});

test('creating a real tmux session immediately acquires its input lease', { skip: !playwright, timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-create-terminal-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const { origin, browser } = await fixture(t, undefined, { local });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  await page.route('**/api/workspace*', async (route) => {
    const panes = await local.panes().catch(() => []);
    const sessions = panes.map((pane) => ({ id: pane.session, title: 'Created shell', pane, agentCount: 0,
      windows: [{ id: pane.window, index: pane.windowIndex, title: pane.windowName, panes: [pane] }] }));
    await route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true,
      terminalSessionCreation: true, sessions, agents: [] }] } });
  });
  try {
    await page.goto(origin + '/sessions');
    await page.locator('#new-agent').click();
    const form = page.locator('#sheet-body');
    await form.getByRole('button', { name: 'Session', exact: true }).click();
    await form.getByRole('textbox', { name: 'Session name' }).fill('Created shell');
    await form.getByRole('button', { name: 'Create Session', exact: true }).click();
    await sessionActions(page).getByRole('button', { name: 'Release input' }).waitFor();
    const panes = await local.panes();
    assert.equal(panes.length, 1);
    await page.locator('#term-screen .xterm-helper-textarea').fill('echo verified-created-shell');
    await page.keyboard.press('Enter');
    await t.waitFor(async () => assert.match(await tmux('capture-pane', '-p', '-t', panes[0].pane), /verified-created-shell/), { timeout: 5000, interval: 100 });
  } finally { await page.close(); }
});

test('new terminal never takes an occupied or view-only lease', { skip: !playwright, timeout: 30_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.14', pane: '%3', window: '@4', session: '$5', cols: 80, rows: 24,
    windowName: 'Shell', windowIndex: 1, index: 0, owned: true };
  const shell = { id: pane.session, title: 'Lease fixture', pane, agentCount: 0,
    windows: [{ id: pane.window, index: 1, title: pane.windowName, panes: [pane] }] };
  for (const [control, canControl, label] of [['busy', true, 'Input busy'], [null, false, 'You have view-only access to this terminal']]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    let publish = false;
    const takes = [];
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/session') return route.continue();
      if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true,
        terminalSessionCreation: true, sessions: publish ? [shell] : [], agents: [] }] } });
      if (pathname === '/api/sessions') { publish = true; return route.fulfill({ status: 201, json: pane }); }
      return route.fulfill({ json: {} });
    });
    await page.routeWebSocket('**/api/terminal?*', (socket) => {
      socket.onMessage((message) => { if (JSON.parse(message).type === 'take') takes.push(message); });
      socket.send(JSON.stringify({ initial: '', cols: 80, rows: 24, control, canControl }));
    });
    try {
      await page.goto(origin + '/sessions');
      await page.locator('#new-agent').click();
      const form = page.locator('#sheet-body');
      await form.getByRole('button', { name: 'Session', exact: true }).click();
      await form.getByRole('textbox', { name: 'Session name' }).fill(shell.title);
      await form.getByRole('button', { name: 'Create Session', exact: true }).click();
      const controlButton = sessionActions(page).locator('[data-terminal-control]');
      await controlButton.waitFor();
      await t.waitFor(async () => assert.equal(await controlButton.getAttribute('aria-label'), label), { timeout: 6000, interval: 50 });
      assert.equal(await controlButton.isDisabled(), true);
      assert.deepEqual(takes, []);
    } finally { await page.close(); }
  }
});

test('workspace shortcuts escape the focused terminal without entering the pane', { skip: !playwright, timeout: 40_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-shortcuts-'));
  const socketPath = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socketPath, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket: socketPath });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const id = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'fixture', '-x', '100', '-y', '35', '/bin/sh', '-i');
  const pane = (await local.panes()).find((item) => item.pane === id);
  const session = { id: pane.session, title: 'Shortcut shell', pane,
    windows: [{ id: pane.window, index: pane.windowIndex, title: 'Shell', panes: [pane] }] };
  const original = local.request.bind(local);
  local.request = (method, args) => ['open', 'read', 'resize', 'close', 'input', 'scroll'].includes(method) ? original(method, args) : {};
  const { origin, browser } = await fixture(t, undefined, { local });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
    Object.defineProperty(navigator, 'userAgentData', { value: undefined });
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      if (String(this.url).includes('/api/terminal') && JSON.parse(data).type === 'input') throw new Error('Unexpected terminal input');
      return send.call(this, data);
    };
  });
  const agent = { id: 'shortcut-agent', title: 'Shortcut agent', kind: 'codex', state: 'idle', chat: true, conversation: 'terminal', pane };
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [agent] }] } }));
  try {
    for (const [key, destination] of [['1', 'agents'], ['2', 'kanban'], ['3', 'sessions'], ['4', 'favorites']]) {
      await page.goto(origin + '/sessions');
      await page.locator('#groups').getByText(session.title, { exact: true }).click();
      if (!await page.locator('#groups .pane-row').count()) await page.locator('#groups .session-toggle').click();
      await page.locator('#groups .pane-row').click();
      await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).click();
      await sessionActions(page).getByRole('button', { name: 'Release input' }).waitFor();
      await page.locator('#term-screen .terminal-initial').waitFor({ state: 'detached' });
      await page.locator('#term-screen .xterm-helper-textarea').focus();
      assert.equal(await page.locator('#term-screen .xterm-helper-textarea').evaluate((element) => element === document.activeElement), true);
      assert.equal(await page.evaluate((digit) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
        { key: digit, metaKey: true, repeat: true, bubbles: true, cancelable: true })), key), false, 'repeated shortcut is consumed without typing');
      await page.keyboard.press('Meta+' + key);
      await page.waitForFunction((expected) => document.querySelector('.workspace')?.dataset.module === expected, destination);
    }
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    if (await page.locator('#chat-header-terminal').isVisible()) await openAgentTerminal(page);
    else {
      await page.locator('#chat-menu').filter({ visible: true }).first().click();
      await page.getByText('Agent terminal', { exact: true }).filter({ visible: true }).last().click();
    }
    await previewActions(page).getByRole('button', { name: 'Release input' }).waitFor();
    await page.locator('#link-panel .terminal-initial').waitFor({ state: 'detached' });
    await page.locator('#link-panel .xterm-helper-textarea:focus').waitFor({ state: 'attached' });
    assert.equal(await page.locator('#link-panel .xterm-helper-textarea').evaluate((element) => element === document.activeElement), true);
    await page.keyboard.press('Meta+3');
    await page.waitForFunction(() => document.querySelector('.workspace')?.dataset.module === 'sessions');
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test('terminal tab actions are compact and borderless and follow the pane agent color', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 80, rows: 24 };
  const agent = { id: 'toolbar-agent', title: 'Toolbar fixture', kind: 'claude', state: 'idle',
    chat: true, conversation: 'terminal', pane };
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ serviceWorkers: 'block', colorScheme: 'dark', viewport: { width: mobile ? 320 : 1200, height: 800 },
      isMobile: mobile, hasTouch: mobile });
    if (mobile) await setToolbarSafeArea(page);
    page.setDefaultTimeout(6500);
    const opened = Promise.withResolvers();
    const received = { take: Promise.withResolvers(), release: Promise.withResolvers() };
    agent.state = 'idle';
    await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent],
      palette: { appearance: 'dark', full: true, roles: { accent: '#176733', warning: '#b46d19' } },
    }] } }));
    await page.routeWebSocket('**/api/terminal?*', (socket) => {
      socket.onMessage((message) => received[JSON.parse(message).type]?.resolve());
      opened.resolve(socket);
    });
    const click = (button) => mobile ? button.tap() : button.click();
    try {
      await page.goto(origin + '/agents');
      await click(page.locator('#groups').getByText(agent.title, { exact: true }));
      if (await page.locator('#chat-header-terminal').isVisible()) await openAgentTerminal(page);
      else {
        await click(page.locator('#chat-menu').filter({ visible: true }).first());
        await click(page.getByText('Agent terminal', { exact: true }).filter({ visible: true }).last());
      }
      const socket = await opened.promise;
      const send = (packet) => socket.send(JSON.stringify(packet));
      const toolbar = previewActions(page);
      const toggle = toolbar.locator('[data-terminal-control]');
      const dot = toggle.locator('.state-dot');
      await page.locator('#link-panel').evaluate((panel) => Promise.all(panel.getAnimations().map((animation) => animation.finished)));
      assert.equal(await page.locator('#link-panel .side-terminal .terminal-actions').count(), 0);
      assert.ok(await toolbar.locator('button').evaluateAll((buttons) => buttons.every((button) => getComputedStyle(button).borderTopWidth === '0px')));
      const bounds = () => toolbar.locator('[data-terminal-links], [data-terminal-fullscreen], [data-terminal-control]')
        .evaluateAll((buttons) => buttons.map((button) => ({ key: Object.keys(button.dataset).find((key) => key.startsWith('terminal')),
          x: button.getBoundingClientRect().x, width: button.getBoundingClientRect().width })));
      const header = page.locator('#link-panel .link-bar');
      async function checkAlignment() {
        const positions = await bounds();
        assert.deepEqual(positions.map(({ key }) => key), ['terminalLinks', 'terminalFullscreen', 'terminalControl']);
        assert.ok(positions[0].x < positions[1].x && positions[1].x < positions[2].x);
        const right = await header.evaluate((bar) => bar.getBoundingClientRect().right - parseFloat(getComputedStyle(bar).paddingRight));
        assert.ok(Math.abs(right - positions[2].x - positions[2].width) < 1);
        return positions[2].width;
      }
      await checkAlignment();
      assert.equal(await toggle.evaluate((button) => button.style.getPropertyValue('--state-color')), '');

      send({ initial: '', cols: pane.cols, rows: pane.rows, control: null });
      await received.take.promise;
      send({ writable: true, control: 'holder' });
      await toolbar.getByRole('button', { name: 'Release input' }).waitFor();
      assert.equal(await dot.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(23, 103, 51)');
      const viewingWidth = await checkAlignment();
      assert.ok(viewingWidth >= 84 && viewingWidth <= 109);
      const dockedHeader = await terminalHeaderGeometry(header);
      await click(toolbar.getByRole('button', { name: 'Full screen', exact: true }));
      assert.deepEqual(await terminalHeaderGeometry(header), dockedHeader);
      const fullscreenGlyph = toolbar.getByRole('button', { name: 'Exit full screen', exact: true }).locator('use');
      const fitGlyph = toolbar.locator('[data-terminal-fit] use');
      assert.equal(await fullscreenGlyph.getAttribute('href'), '#icon-collapse-diagram');
      assert.equal(await fitGlyph.getAttribute('href'), '#icon-fit-diagram');
      await click(toolbar.getByRole('button', { name: 'Exit full screen', exact: true }));
      assert.deepEqual(await terminalHeaderGeometry(header), dockedHeader);
      assert.equal(await toolbar.getByRole('button', { name: 'Full screen', exact: true }).locator('use').getAttribute('href'), '#icon-expand-diagram');
      agent.state = 'working';
      await page.waitForFunction(() => {
        const dot = document.querySelector('#link-tab-actions [data-terminal-control] .state-dot');
        return dot && getComputedStyle(dot).backgroundColor === 'rgb(180, 109, 25)';
      });
      assert.equal(await checkAlignment(), viewingWidth);
      await click(toolbar.getByRole('button', { name: 'Release input' }));
      await received.release.promise;
      await checkAlignment();
      send({ writable: false, control: 'other' });
      await toolbar.getByRole('button', { name: 'Take control', exact: true }).waitFor();
      await checkAlignment();
      assert.equal(await dot.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(180, 109, 25)');
    } finally { await page.close(); }
  }
});

test('terminal warnings and touch controls follow live input mode', { skip: !playwright, timeout: 30000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 140, rows: 35,
    windowName: 'Shell', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'Input modes', pane,
    windows: [{ id: pane.window, index: 1, title: pane.windowName, panes: [pane] }] };
  async function open(options) {
    const page = await browser.newPage({ serviceWorkers: 'block', ...options });
    let socket;
    const writes = [];
    await page.routeWebSocket('**/api/terminal?*', (connection) => {
      socket = connection;
      connection.send(JSON.stringify({ initial: Buffer.from('fixture output').toString('base64'),
        cols: 140, rows: 35, resizable: false, panelResizable: false, canControl: true }));
      connection.onMessage((message) => {
        const packet = JSON.parse(message);
        if (packet.type === 'take') connection.send(JSON.stringify({ writable: true, control: 'self' }));
        if (packet.type === 'input') writes.push(packet);
      });
    });
    await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local',
      name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
    await page.goto(origin + '/sessions');
    await page.locator('#groups').getByText(session.title, { exact: true }).click();
    await page.locator('#groups .pane-row').click();
    await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).click();
    await sessionActions(page).getByRole('button', { name: 'Release input', exact: true }).waitFor();
    return { page, socket, writes, terminal: page.locator('#term'), actions: sessionActions(page) };
  }
  const desktop = await open({ viewport: { width: 1000, height: 700 } });
  assert.equal(await desktop.terminal.locator('.keys').isVisible(), false);
  assert.equal(await desktop.terminal.locator('.terminal-input-row').isVisible(), false);
  assert.equal(await desktop.actions.locator('.terminal-aux-toggle').isVisible(), false);
  const warning = desktop.actions.locator('.terminal-width-hint');
  await warning.waitFor();
  assert.equal(await warning.textContent(), '!');
  assert.equal(await desktop.terminal.locator('.terminal .terminal-width-hint').count(), 0);
  const before = await warning.getAttribute('aria-label');
  await desktop.page.keyboard.press('Tab');
  await warning.focus();
  await t.waitFor(async () => assert.equal(await desktop.page.locator('#workbench-tooltip:popover-open').textContent(), before));
  desktop.socket.send(JSON.stringify({ control: 'other-device', writable: false, panelResizable: true }));
  await t.waitFor(async () => assert.notEqual(await warning.getAttribute('aria-label'), before));
  await t.waitFor(async () => assert.equal(await desktop.page.locator('#workbench-tooltip:popover-open').textContent(), await warning.getAttribute('aria-label')));
  await desktop.page.setViewportSize({ width: 1600, height: 1000 });
  desktop.socket.send(JSON.stringify({ control: 'self', writable: true, panelResizable: true }));
  await t.waitFor(async () => assert.equal(await warning.isVisible(), false));
  const phone = await open({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
  assert.equal(await phone.terminal.locator('.keys').isVisible(), true);
  assert.equal(await phone.terminal.locator('.terminal-input-row').isVisible(), true);
  const phoneWarning = phone.actions.locator('.terminal-width-hint');
  await phoneWarning.tap();
  await t.waitFor(async () => assert.equal(await phone.page.locator('#workbench-tooltip:popover-open').textContent(), await phoneWarning.getAttribute('aria-label')));
  const screen = phone.terminal.locator('.terminal-screen');
  await screen.evaluate((element) => { element.scrollLeft = 50; });
  assert.ok(await screen.evaluate((element) => element.scrollLeft) > 0);
  await screen.locator('textarea').focus();
  await phone.page.keyboard.type('x');
  await t.waitFor(async () => assert.equal(await phone.terminal.locator('.keys').isVisible(), false));
  await t.waitFor(() => assert.ok(phone.writes.some((packet) => packet.data === 'x')));
  // Simulate the visual viewport shrinking when the software keyboard opens.
  await phone.page.evaluate(() => {
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: innerHeight - 240 });
    window.visualViewport.dispatchEvent(new Event('resize'));
  });
  await t.waitFor(async () => assert.equal(await phone.terminal.locator('.keys').isVisible(), true));
  await phone.actions.getByRole('button', { name: 'Hide touch keyboard controls' }).tap();
  assert.equal(await phone.terminal.locator('.keys').isVisible(), false);
  await phone.actions.getByRole('button', { name: 'Show touch keyboard controls' }).tap();
  assert.equal(await phone.terminal.locator('.keys').isVisible(), true);
  await phone.terminal.locator('[data-terminal-form] input').fill('touch input');
  await phone.terminal.locator('[data-terminal-form] button').tap();
  await t.waitFor(() => assert.ok(phone.writes.some((packet) => packet.data.includes('touch input'))));
});

test('terminal input across devices reports ownership and waits for an admitted write on takeover', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5',
    windowName: 'Shell', windowIndex: 1, index: 0, cols: 160, rows: 56 };
  const session = { id: pane.session, title: 'Shared shell', pane, agentCount: 0,
    windows: [{ id: pane.window, index: 1, title: pane.windowName, panes: [pane] }] };
  const admitted = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const newWrite = Promise.withResolvers();
  const completeNewWrite = Promise.withResolvers();
  let watches = 0;
  const { origin, browser } = await fixture(t, async (method, args) => {
    if (method === 'open') return { watch: ++watches, initial: '', seq: 0, cols: pane.cols, rows: pane.rows };
    if (method === 'read') return { seq: args.after };
    if (method === 'input') {
      if (args.watch === 1) {
        admitted.resolve(args.data);
        await complete.promise;
      } else {
        newWrite.resolve(args.data);
        await completeNewWrite.promise;
      }
    }
    return {};
  });
  async function open(options = {}) {
    const page = await browser.newPage({ serviceWorkers: 'block', ...options });
    page.setDefaultTimeout(5500);
    await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [],
    }] } }));
    await page.goto(origin + '/sessions');
    await page.locator('#groups').getByText(session.title, { exact: true }).click();
    await page.locator('#groups .pane-row').click();
    return page.locator('#term');
  }
  const desktop = await open({ viewport: { width: 1280, height: 800 } });
  const phone = await open({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const control = (terminal, name) => sessionActions(terminal.page()).getByRole('button', { name, exact: true });
  const send = async (terminal, text) => {
    if (terminal === desktop) {
      await terminal.locator('.xterm-helper-textarea').focus();
      await terminal.page().keyboard.insertText(text);
    } else {
      await terminal.locator('[data-terminal-form] input').fill(text);
      await terminal.getByRole('button', { name: 'Send', exact: true }).click();
    }
  };
  try {
    await control(phone, 'Enable input').waitFor();
    assert.equal(await control(phone, 'Enable input').evaluate((button) => button.style.getPropertyValue('--state-color')), '');
    const screen = phone.locator('.terminal-screen');
    await settleLayoutFrames(screen.page());
    assert.equal(await screen.evaluate((element) => {
      const terminal = element.querySelector('.xterm');
      return parseFloat(terminal.style.fontSize) >= 13 && element.scrollWidth > element.clientWidth;
    }), true);
    assert.equal(await screen.evaluate((element) => element.scrollLeft), 0);
    await control(desktop, 'Enable input').click();
    await control(desktop, 'Release input').waitFor();
    await control(phone, 'Take control').waitFor();
    assert.equal(await control(phone, 'Enable input').count(), 0);
    assert.equal(await sessionActions(phone.page()).locator('[data-terminal-state]').textContent(), 'Viewing');
    await send(desktop, 'old write');
    assert.equal(await admitted.promise, 'old write');

    await control(phone, 'Take control').tap();
    assert.equal(await control(phone, 'Enabling input…').isDisabled(), true);
    await control(desktop, 'Input busy').waitFor();
    for (const terminal of [desktop, phone]) assert.equal(await terminal.locator('.terminal-input-row').isVisible(), false);
    complete.resolve();
    await control(phone, 'Release input').waitFor();
    await control(desktop, 'Take control').waitFor();
    await send(phone, 'new write');
    assert.equal(await newWrite.promise, 'new write\r');
    await control(phone, 'Release input').tap();
    assert.equal(await control(phone, 'Releasing input…').isDisabled(), true);
    assert.equal(await phone.locator('.terminal-input-row').isVisible(), false);
    completeNewWrite.resolve();
    await control(desktop, 'Enable input').waitFor();
    await control(phone, 'Enable input').waitFor();
  } finally {
    complete.resolve();
    completeNewWrite.resolve();
  }
});

test('the two-row Terminal shortcuts send Termux keys and respect the input lease', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5',
    windowName: 'Shell', windowIndex: 1, index: 0, cols: 80, rows: 24 };
  const shell = { id: pane.session, title: 'Shell session', pane, agentCount: 0,
    windows: [{ id: pane.window, index: 1, title: pane.windowName, panes: [pane] }] };
  const agent = { id: 'fixture', title: 'Fixture terminal', kind: 'claude', state: 'idle', chat: true,
    conversation: 'terminal', pane };
  const events = new EventEmitter();
  const writes = [];
  const sideClosed = Promise.withResolvers();
  let watches = 0;
  let applicationCursor = false;
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'open') return { watch: ++watches, initial: '', seq: 0, rows: pane.rows, cols: pane.cols };
    if (method === 'read') {
      if (applicationCursor && args.watch === 1 && args.after === 0) {
        return { seq: 1, data: Buffer.from('\x1b[?1h\x1b[?2004hApplication cursor').toString('base64') };
      }
      return { seq: args.after };
    }
    if (method === 'input') {
      writes.push(args);
      events.emit('input');
    }
    if (method === 'close' && args.watch === 2) sideClosed.resolve();
    return {};
  });
  const phone = await browser.newPage({
    serviceWorkers: 'block', viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true,
  });
  const desktop = await browser.newPage({ serviceWorkers: 'block', hasTouch: true, viewport: { width: 1280, height: 800 } });
  await phone.addInitScript(() => {
    window.clipboardFixture = { read: async () => 'fixture paste' };
    Object.defineProperty(navigator, 'clipboard', { value: { readText: () => window.clipboardFixture.read() } });
  });
  await desktop.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { async readText() {
      throw new DOMException('Clipboard access denied', 'NotAllowedError');
    } } });
  });
  for (const page of [phone, desktop]) {
    page.setDefaultTimeout(5000);
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/session') return route.continue();
      if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [shell], agents: [agent],
      }] } });
      return route.fulfill({ json: {} });
    });
  }
  const waitForWrites = async (total) => {
    const signal = AbortSignal.timeout(4500);
    while (writes.length < total) await once(events, 'input', { signal });
  };
  const key = (terminal, name) => terminal.locator('[data-key=' + JSON.stringify(name) + ']');
  const primary = phone.locator('#term');
  const primaryActions = sessionActions(phone);
  const side = desktop.locator('#link-panel .side-terminal');
  const sideActions = previewActions(desktop);
  const enable = (terminal) => terminal.getByRole('button', { name: 'Enable input', exact: true });
  const release = (terminal) => terminal.getByRole('button', { name: 'Release input' });
  const checkInputLayout = async (terminal, writable, actions, occupied = false) => {
    const row = terminal.locator('.terminal-input-row');
    const keyboard = terminal.locator('.keys');
    const toggle = actions.locator('[data-terminal-control]');
    assert.equal(await toggle.count(), 1);
    assert.equal(await terminal.locator('.terminal-input-row [data-terminal-control]').count(), 0);
    const label = writable ? 'Controlling' : 'Viewing';
    assert.equal(await toggle.locator('[data-terminal-state]').textContent(), label);
    assert.equal(await keyboard.isVisible(), writable);
    assert.equal(await row.isVisible(), writable);
    if (writable) {
      // Read together so a pending panel resize cannot invalidate the comparison.
      const layout = await terminal.evaluate((element) => {
        const bounds = (selector) => element.querySelector(selector).getBoundingClientRect().toJSON();
        return { row: bounds('.terminal-input-row'), keyboard: bounds('.keys'), send: bounds('.term-entry button') };
      });
      assert.ok(layout.keyboard.bottom <= layout.row.top);
      assert.equal(layout.send.right, layout.row.right);
    }
  };
  const touch = await phone.context().newCDPSession(phone);
  const sendTouch = (type, point, modifiers = 0) =>
    touch.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [], modifiers });
  const center = async (name) => {
    const box = await key(primary, name).boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const start = async (name) => {
    const point = await center(name);
    await sendTouch('touchStart', point);
    return point;
  };
  const swipeUp = ({ x, y }) => sendTouch('touchMove', { x, y: y - 30 });
  try {
    await phone.clock.install();
    await desktop.clock.install();
    await phone.goto(origin + '/sessions');
    await phone.locator('#groups').getByText(shell.title, { exact: true }).tap();
    await phone.locator('#groups .pane-row').tap();
    await enable(primaryActions).waitFor();
    assert.equal(await phone.locator('#toggle-link-panel').isVisible(), false);
    await checkInputLayout(primary, false, primaryActions);
    await enable(primaryActions).tap();
    await release(primaryActions).waitFor();
    await checkInputLayout(primary, true, primaryActions);
    await desktop.goto(origin + '/agents');
    await desktop.locator('#groups').getByText(agent.title, { exact: true }).click();
    assert.equal(await desktop.locator('#toggle-link-panel').isVisible(), false);
    await openAgentTerminal(desktop);
    await sideActions.getByRole('button', { name: 'Take control' }).waitFor();
    await desktop.locator('#link-panel').evaluate((panel) => Promise.all(panel.getAnimations().map((animation) => animation.finished)));
    await checkInputLayout(side, false, sideActions, true);

    const expected = [
      ['Esc', '\x1b', '\x03'], ['Tab', '\t', '\x19'], ['`', '`', '~'], ['$', '$', '%'], ['\\', '\\', '|'],
      ['[', '[', '{'], ['↑', '\x1b[A', '\x12'], [']', ']', '}'], ['Backspace', '\x7f', '\x1b[3~'],
      ['PageUp', '\x1b[5~', '\x1a'], ['Ctrl', null, '\x04'], ['Alt', null, '\x0b'], ['Shift', null, '\x15'],
      ['-', '-', '_'], ['/', '/', '?'],
      ['←', '\x1b[D', '\x1b[H'], ['↓', '\x1b[B', '\x0c'], ['→', '\x1b[C', '\x1b[F'],
      ['Enter', '\r', ' '], ['PageDown', '\x1b[6~', 'fixture paste'],
    ];
    const boxes = await primary.locator('.keys button').evaluateAll((buttons) => buttons.map((button) => {
      const { x, y, right } = button.getBoundingClientRect();
      return { key: button.dataset.key, x, y, fits: right <= innerWidth && button.scrollWidth <= button.clientWidth };
    }));
    assert.deepEqual(boxes.map((box) => box.key), expected.map(([name]) => name));
    assert.deepEqual(boxes.map((box) => box.y === boxes[0].y), [
      ...Array(10).fill(true), ...Array(10).fill(false),
    ]);
    assert.equal(new Set(boxes.map((box) => box.y)).size, 2);
    assert.ok(boxes.every((box) => box.x >= 0 && box.fits));
    assert.equal(boxes[0].x, boxes[10].x);
    assert.equal(boxes.find((box) => box.key === '↑').x, boxes.find((box) => box.key === '↓').x);
    assert.equal(await side.locator('.keys button').count(), expected.length);
    assert.equal(await key(side, 'Esc').isDisabled(), true);
    assert.equal(await key(primary, 'Tab').locator('.key-popup').textContent(), '^y');
    assert.equal(await key(primary, 'PageUp').locator('.key-popup').textContent(), '^z');
    assert.equal(await key(primary, 'PageDown').locator('.key-popup').textContent(), '📋');

    const want = [];
    for (const [name, data, popup] of expected) {
      if (data) {
        await key(primary, name).tap();
        want.push(data);
      }
      await swipeUp(await start(name));
      await sendTouch('touchEnd');
      want.push(popup);
    }
    await key(primary, 'Ctrl').tap();
    await key(primary, 'Alt').tap();
    await key(primary, '[').tap();
    await key(primary, 'Shift').tap();
    await key(primary, 'Tab').tap();
    await key(primary, 'Ctrl').tap();
    await key(primary, 'Shift').tap();
    await key(primary, '↓').tap();
    const textarea = primary.locator('.xterm-helper-textarea');
    await key(primary, 'Ctrl').tap();
    await textarea.press('s');
    await primaryActions.getByRole('button', { name: 'Show touch keyboard controls' }).tap();
    await key(primary, 'Shift').tap();
    await textarea.press('a');
    await primaryActions.getByRole('button', { name: 'Show touch keyboard controls' }).tap();
    await key(primary, 'Ctrl').tap();
    await textarea.press('ArrowLeft');
    await textarea.press('ArrowLeft');
    await primaryActions.getByRole('button', { name: 'Show touch keyboard controls' }).tap();
    want.push('\x1b\x1b', '\x1b[Z', '\x1b[1;6B', '\x13', 'A', '\x1b[1;5D', '\x1b[D');
    await key(primary, 'Shift').tap();
    await textarea.focus();
    await phone.keyboard.insertText('g');
    await key(primary, 'Alt').tap();
    await textarea.press('Delete');
    await primaryActions.getByRole('button', { name: 'Show touch keyboard controls' }).tap();
    await start('-');
    await sendTouch('touchEnd', undefined, 8);
    want.push('G', '\x1b[3;3~', '_');
    await textarea.evaluate((field) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', '\x03');
      field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    want.push('\x03');
    applicationCursor = true;
    await primary.getByText('Application cursor', { exact: true }).waitFor();
    await key(primary, '↑').tap();
    want.push('\x1bOA');
    await phone.evaluate(() => { window.clipboardFixture.read = async () => 'first line\nsecond line'; });
    await key(primary, 'Alt').tap();
    await swipeUp(await start('PageDown'));
    await sendTouch('touchEnd');
    want.push('\x1b[200~first line\rsecond line\x1b[201~');
    await waitForWrites(want.length);
    assert.deepEqual(writes.map(({ data }) => data), want);
    assert.deepEqual(writes.filter(({ literal }) => literal).map(({ data }) => data),
      ['fixture paste', '\x03', '\x1b[200~first line\rsecond line\x1b[201~']);
    assert.equal(await key(primary, 'Ctrl').getAttribute('aria-pressed'), 'false');

    const now = await phone.evaluate(() => Date.now());
    await phone.clock.pauseAt(now + 1000);
    await swipeUp(await start('Backspace'));
    await phone.clock.runFor(600);
    await sendTouch('touchEnd');
    want.push('\x1b[3~');
    const fast = await start('Esc');
    await sendTouch('touchMove', { x: fast.x + 29, y: fast.y - 26 });
    await sendTouch('touchEnd');
    want.push('\x03');
    const crossed = await start('Backspace');
    await sendTouch('touchMove', { x: crossed.x + 27, y: crossed.y });
    await phone.clock.runFor(600);
    await sendTouch('touchMove', { x: crossed.x + 27, y: crossed.y - 25 });
    await sendTouch('touchEnd');
    want.push('\x1b[3~');
    const held = await start('Backspace');
    await phone.clock.runFor(600);
    await swipeUp(held);
    await phone.clock.runFor(600);
    await sendTouch('touchEnd');
    want.push('\x7f', '\x7f', '\x7f');
    for (const [name, data] of expected) {
      if (data === null) continue;
      await start(name);
      await phone.clock.runFor(600);
      await sendTouch('touchEnd');
      const inApplicationMode = data.replace(/^\x1b\[([A-D])$/, '\x1bO$1');
      want.push(...Array(3).fill(inApplicationMode));
    }
    const firstTouch = { ...await center('/'), id: 1 };
    const secondTouch = { ...await center(']'), id: 2 };
    await sendTouch('touchStart', firstTouch);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [firstTouch, secondTouch] });
    await phone.clock.runFor(600);
    await sendTouch('touchEnd');
    want.push('/', '/', '/');
    await swipeUp(await start('PageUp'));
    await phone.clock.runFor(600);
    await sendTouch('touchEnd');
    want.push('\x1a');
    await start('PageDown');
    await sendTouch('touchCancel');
    await phone.clock.runFor(600);
    await start('/');
    await phone.clock.runFor(450);
    await phone.evaluate(() => window.dispatchEvent(new Event('blur')));
    await phone.clock.runFor(600);
    await sendTouch('touchEnd');
    want.push('/');
    await start('[');
    await phone.clock.runFor(450);
    await phone.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await phone.clock.runFor(600);
    await sendTouch('touchEnd');
    await phone.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
    await enable(primaryActions).waitFor();
    await enable(primaryActions).click();
    await release(primaryActions).waitFor();
    want.push('[');
    for (const modifier of ['Ctrl', 'Alt', 'Shift']) {
      await start(modifier);
      await phone.clock.runFor(600);
      await sendTouch('touchEnd');
      assert.equal(await key(primary, modifier).getAttribute('aria-pressed'), 'true');
      assert.equal(await key(primary, modifier).getAttribute('data-locked'), '');
    }
    await textarea.press('ArrowUp');
    await textarea.press('ArrowRight');
    await textarea.press('w');
    await textarea.press('x');
    await primaryActions.getByRole('button', { name: 'Show touch keyboard controls' }).tap();
    await start('Alt');
    await sendTouch('touchEnd');
    assert.equal(await key(primary, 'Alt').getAttribute('aria-pressed'), 'false');
    await textarea.press('ArrowDown');
    await textarea.press('Alt+ArrowRight');
    await primaryActions.getByRole('button', { name: 'Show touch keyboard controls' }).tap();
    want.push('\x1b[1;8A', '\x1b[1;8C', '\x1b\x17', '\x1b\x18', '\x1b[1;6B', '\x1b[1;8C');
    await waitForWrites(want.length);
    assert.deepEqual(writes.map(({ data }) => data), want);
    await phone.clock.resume();

    await phone.evaluate(() => {
      window.clipboardFixture.read = () => new Promise((resolve) => { window.clipboardFixture.resolve = resolve; });
    });
    await swipeUp(await start('PageDown'));
    await sendTouch('touchEnd');
    await phone.waitForFunction(() => Boolean(window.clipboardFixture.resolve));
    const shift = key(primary, 'Shift');
    assert.equal(await shift.getAttribute('aria-pressed'), 'true');
    await start('Backspace');
    // Release while a touch is still down to test cancellation across lease owners.
    await release(primaryActions).evaluate((button) => button.click());
    await enable(primaryActions).waitFor();
    await checkInputLayout(primary, false, primaryActions);
    await enable(sideActions).click();
    await release(sideActions).waitFor();
    await checkInputLayout(side, true, sideActions);
    await sendTouch('touchEnd');
    assert.equal(await shift.getAttribute('aria-pressed'), 'false');
    assert.equal(await shift.getAttribute('data-locked'), null);
    await key(side, '↑').press('ArrowUp');
    await key(side, 'Enter').press('Space');
    await key(side, 'PageDown').press('ArrowUp');
    await side.getByText('Clipboard unavailable.', { exact: false }).waitFor();
    await waitForWrites(want.length + 2);
    assert.deepEqual(writes.slice(-2).map(({ watch, data }) => [watch, data]), [[2, '\x12'], [2, '\r']]);

    const desktopTime = await desktop.evaluate(() => Date.now());
    await desktop.clock.pauseAt(desktopTime + 1000);
    const slash = await key(side, '/').boundingBox();
    await desktop.mouse.move(slash.x + slash.width / 2, slash.y + slash.height / 2);
    await desktop.mouse.down();
    await desktop.clock.runFor(450);
    await waitForWrites(want.length + 3);
    await desktop.locator('#close-link-panel').evaluate((button) => button.click());
    await sideClosed.promise;
    await desktop.clock.runFor(600);
    await desktop.mouse.up();
    await enable(primaryActions).tap();
    await release(primaryActions).waitFor();
    const resumedWatch = watches;
    await phone.evaluate(() => window.clipboardFixture.resolve('stale clipboard'));
    await key(primary, '/').tap();
    await waitForWrites(want.length + 4);
    assert.deepEqual(writes.map(({ data }) => data), [...want, '\x12', '\r', '/', '/']);
    assert.equal(writes.at(-1).watch, resumedWatch);
  } finally {
    await phone.close();
    await desktop.close();
  }
});

test('the Web terminal leaves cursor position replies to tmux and still sends keyboard input', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5500);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5',
    windowName: 'Shell', windowIndex: 1, index: 0, cols: 80, rows: 24 };
  const agent = { id: 'fixture', title: 'Fixture terminal', kind: 'claude', state: 'idle', chat: true,
    conversation: 'terminal', pane };
  const input = [];
  let resizeRequests = 0;
  const typed = Promise.withResolvers();
  await page.routeWebSocket('**/api/terminal?*', (socket) => {
    socket.onMessage((message) => {
      const packet = JSON.parse(message);
      if (packet.type === 'resize') resizeRequests++; // Simulate a missing acknowledgement.
      if (packet.type === 'input') {
        input.push(packet.data);
        if (packet.data === 'x') typed.resolve();
      }
      if (packet.type === 'take') {
        socket.send(JSON.stringify({ writable: true }));
        socket.send(JSON.stringify({ data: Buffer.from('\x1b[').toString('base64') }));
        socket.send(JSON.stringify({ data: Buffer.from('6nProbe rendered').toString('base64') }));
      }
    });
    socket.send(JSON.stringify({ initial: '', cols: 80, rows: 24, writable: false, panelResizable: true, exclusiveView: true }));
  });
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [], agents: [agent],
    }] } });
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await openAgentTerminal(page);
    await page.locator('#link-panel .terminal-initial').waitFor({ state: 'detached' });
    assert.ok(resizeRequests > 0);
    await page.locator('#link-panel .terminal-screen .xterm-helper-textarea:focus').waitFor({ state: 'attached' });
    await page.locator('#link-panel .terminal-screen').getByText('Probe rendered', { exact: true }).waitFor();
    await page.locator('#link-panel .terminal-screen .xterm-helper-textarea').press('x');
    await typed.promise;
    const terminal = page.locator('#link-panel .terminal-screen .xterm-helper-textarea');
    await terminal.press('Escape');
    await t.waitFor(() => assert.deepEqual(input, ['x', '\x1b']));
    assert.ok(await terminal.evaluate((el) => el === document.activeElement));
  } finally { await page.close(); }
});

test('terminal minimum contrast keeps ANSI and truecolor text readable without changing cell data', {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-terminal-contrast-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const custom = structuredClone(await terminalPalettes());
  custom.dark.ansi[4] = '#183968'; custom.dark.ansi[6] = '#1b5159';
  custom.light.ansi[4] = '#bdccef'; custom.light.ansi[6] = '#b6d9dc';
  const palettePath = join(directory, 'palette.json');
  await writeFile(palettePath, JSON.stringify(custom));
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 60, rows: 24,
    windowName: 'ANSI contrast', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'ANSI contrast fixture', pane,
    windows: [{ id: pane.window, index: 1, title: pane.windowName, panes: [pane] }] };
  const samples = [
    ...Array.from({ length: 16 }, (_, index) => ({ text: 'ANSI' + String(index).padStart(2, '0'), sgr: '38;5;' + index })),
    { text: 'INDEXED', sgr: '38;5;17' },
    { text: 'TRUECOLOR', sgr: '38;2;15;45;85' },
    { text: 'AGYFOOTER', sgr: '38;2;101;123;131' },
    { text: 'AGYLINK', sgr: '38;2;7;54;66' },
    { text: 'PAIREDBG', sgr: '48;2;35;45;55;38;2;40;65;80' },
    { text: 'INVERSE', sgr: '7;38;2;15;45;85;48;2;35;45;55' },
    { text: 'DIMBLUE', sgr: '2;34', dim: true },
  ];
  const content = samples.map(({ text, sgr }) => `\x1b[0;${sgr}m${text}\x1b[0m`).join('\r\n') + '\r\nCURSOR';
  for (const useCustom of [false, true]) {
    await t.test(useCustom ? 'custom palette' : 'default palette', async (t) => {
      const { origin, browser } = await fixture(t, undefined, useCustom ? { terminalTheme: palettePath } : {});
      for (const mode of ['dark', 'light']) for (const mobile of [false, true]) {
        const page = await browser.newPage({ colorScheme: mode, serviceWorkers: 'block',
          viewport: { width: mobile ? 390 : 1200, height: 850 }, hasTouch: mobile, isMobile: mobile });
        try {
          await page.addInitScript(() => Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
            Object.defineProperty(window, 'Terminal', { value: class extends Terminal {
              constructor(options) { super(options); window.testTerminal = this; }
            } });
          } }));
          await page.routeWebSocket('**/api/terminal?*', (socket) => socket.send(JSON.stringify({
            initial: Buffer.from(content).toString('base64'), cols: pane.cols, rows: pane.rows,
            panelResizable: false, resizable: false, writable: false,
          })));
          await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local',
            name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
          await page.goto(origin + '/sessions');
          await page.locator('#groups').getByText(session.title, { exact: true }).click();
          await page.locator('#groups .pane-row').click();
          const screen = page.locator('#term-screen');
          await screen.getByText('TRUECOLOR', { exact: true }).waitFor();
          if (process.env.WORKBENCH_CONTRAST_EVIDENCE) {
            await page.evaluate(async () => {
              window.testTerminal.options.minimumContrastRatio = 1;
              await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            });
            await page.screenshot({ path: join(process.env.WORKBENCH_CONTRAST_EVIDENCE,
              `${useCustom ? 'custom' : 'default'}-${mode}-${mobile ? 'phone' : 'desktop'}-before.png`) });
            await page.evaluate(async () => {
              window.testTerminal.options.minimumContrastRatio = 4.5;
              await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            });
          }
          const values = await screen.evaluate((element, { samples }) => {
            const channels = (value) => (value.match(/[\d.]+/g) || []).map(Number);
            const luminance = (values) => values.slice(0, 3).map((n) => {
              const x = n / 255; return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4;
            }).reduce((sum, n, index) => sum + n * [.2126, .7152, .0722][index], 0);
            const background = getComputedStyle(document.querySelector('.terminal')).backgroundColor;
            const rows = [...document.querySelectorAll('#term-screen .xterm-rows > div')];
            return { ratioOption: window.testTerminal.options.minimumContrastRatio,
              theme: window.testTerminal.options.theme,
              cells: samples.map(({ text }, index) => {
                const row = rows.find((item) => item.textContent.includes(text));
                const span = row.querySelector('span');
                const style = getComputedStyle(span);
                const bg = style.backgroundColor === 'rgba(0, 0, 0, 0)' ? background : style.backgroundColor;
                const foreground = channels(style.color), backgroundChannels = channels(bg);
                const alpha = foreground.length > 3 ? foreground[3] : 1;
                const blended = foreground.slice(0, 3).map((value, i) => value * alpha + backgroundChannels[i] * (1 - alpha));
                const [a, b] = [luminance(blended), luminance(backgroundChannels)].sort((x, y) => y - x);
                const line = window.testTerminal.buffer.active.getLine(index);
                const cell = line.getCell(0);
                return { text: line.translateToString(true), ratio: (a + .05) / (b + .05),
                  foreground: cell.getFgColor(), mode: cell.getFgColorMode(), color: style.color, bg };
              }) };
          }, { samples });
          assert.equal(values.ratioOption, 4.5);
          for (const [index, cell] of values.cells.entries()) {
            assert.equal(cell.text, samples[index].text);
            if (samples[index].dim) { assert.ok(cell.ratio > 1); t.diagnostic(JSON.stringify({ mode, mobile, useCustom, dim: cell })); }
            else assert.ok(cell.ratio >= 4.45, JSON.stringify({ mode, mobile, useCustom, cell }));
          }
          assert.equal(values.cells[16].foreground, 17);
          assert.equal(values.cells[17].foreground, (15 << 16) | (45 << 8) | 85);
          if (useCustom) assert.equal(values.theme.blue.toLowerCase(), custom[mode].ansi[4]);
          const unchanged = mode === 'dark' ? 2 : 0;
          const original = values.theme[mode === 'dark' ? 'green' : 'black'];
          const components = original.match(/[0-9a-f]{2}/gi).map((part) => parseInt(part, 16));
          assert.deepEqual(values.cells[unchanged].color.match(/\d+/g).slice(0, 3).map(Number), components);
          await page.evaluate(() => window.testTerminal.select(0, 0, 6));
          assert.equal(await page.evaluate(() => window.testTerminal.getSelection()), 'ANSI00');
          await screen.locator('.xterm-selection div').first().waitFor();
          const selectedAppearance = await screen.evaluate((element) => {
            const row = [...element.querySelectorAll('.xterm-rows > div')].find((item) => item.textContent.includes('ANSI00'));
            return { foreground: getComputedStyle(row.querySelector('span')).color,
              selection: getComputedStyle(element.querySelector('.xterm-selection div')).backgroundColor,
              background: getComputedStyle(element.closest('.terminal')).backgroundColor };
          });
          const colorRatio = (first, second) => {
            const luminance = (value) => value.match(/\d+/g).slice(0, 3).map(Number).map((n) => {
              const x = n / 255; return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4;
            }).reduce((sum, n, index) => sum + n * [.2126, .7152, .0722][index], 0);
            const [a, b] = [luminance(first), luminance(second)].sort((x, y) => y - x);
            return (a + .05) / (b + .05);
          };
          assert.ok(colorRatio(selectedAppearance.foreground, selectedAppearance.selection) >= 4.45,
            JSON.stringify({ mode, mobile, useCustom, selectedAppearance }));
          assert.ok(colorRatio(selectedAppearance.selection, selectedAppearance.background) >= 1.3,
            JSON.stringify({ mode, mobile, useCustom, selectedAppearance }));
          if (process.env.WORKBENCH_CONTRAST_EVIDENCE) {
            await page.screenshot({ path: join(process.env.WORKBENCH_CONTRAST_EVIDENCE,
              `${useCustom ? 'custom' : 'default'}-${mode}-${mobile ? 'phone' : 'desktop'}-selection.png`) });
          }
          await page.evaluate(() => { window.testTerminal.clearSelection(); window.testTerminal.focus(); });
          await page.waitForFunction(() => {
            const cursor = document.querySelector('#term-screen .xterm-cursor');
            if (!cursor) return false;
            const style = getComputedStyle(cursor);
            return style.color && style.backgroundColor && style.backgroundColor !== 'rgba(0, 0, 0, 0)'
              && style.color !== style.backgroundColor;
          });
          assert.ok(values.theme.cursor && values.theme.cursorAccent);
          if (process.env.WORKBENCH_CONTRAST_EVIDENCE) {
            await page.screenshot({ path: join(process.env.WORKBENCH_CONTRAST_EVIDENCE,
              `${useCustom ? 'custom' : 'default'}-${mode}-${mobile ? 'phone' : 'desktop'}.png`) });
          }
        } finally { await page.close(); }
      }
    });
  }
});

test('a short watched terminal fills the unused area with its theme background', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5',
    windowName: 'Shell', windowIndex: 1, index: 0, cols: 40, rows: 8 };
  const agent = { id: 'fixture', title: 'Short terminal', kind: 'claude', state: 'idle', chat: true,
    conversation: 'terminal', pane };
  for (const mobile of [false, true]) {
    const theme = mobile ? 'dark' : 'light';
    const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      hasTouch: mobile, isMobile: mobile, colorScheme: theme, serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    if (mobile) await setToolbarSafeArea(page);
    await page.routeWebSocket('**/api/terminal?*', (socket) => socket.send(JSON.stringify({
      initial: Buffer.from('Short shell').toString('base64'), cols: pane.cols, rows: pane.rows, writable: false,
    })));
    await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [], agents: [agent],
    }] } }));
    try {
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      await openAgentTerminal(page);
      const screen = page.locator('#link-panel .terminal-screen');
      await screen.getByText('Short shell', { exact: true }).waitFor();
      const surface = await screen.evaluate((panel) => {
        const viewport = panel.querySelector('.xterm-viewport');
        const grid = panel.querySelector('.xterm-screen');
        return {
          spareHeight: viewport.getBoundingClientRect().bottom - grid.getBoundingClientRect().bottom,
          background: getComputedStyle(viewport).backgroundColor,
          themedBackground: getComputedStyle(panel.closest('.terminal')).backgroundColor,
        };
      });
      assert.ok(surface.spareHeight > 30, 'the watched grid must be shorter than the viewport');
      assert.equal(surface.background, surface.themedBackground);
      const assertFlush = async () => {
        const geometry = await screen.evaluate((element) => {
          const panel = element.closest('.terminal-panel');
          const terminal = element.closest('.terminal');
          const bounds = (node) => { const r = node.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; };
          const style = (node) => { const s = getComputedStyle(node); return [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft]; };
          return { panel: bounds(panel), terminal: bounds(terminal), screen: bounds(element), host: bounds(element.closest('.link-panel')),
            panelPadding: style(panel), screenPadding: style(element), radius: getComputedStyle(terminal).borderRadius };
        });
        assert.deepEqual(geometry.panelPadding, ['0px', '0px', '0px', '0px']);
        assert.deepEqual(geometry.screenPadding, ['0px', '0px', '0px', '0px']);
        assert.equal(geometry.radius, '0px');
        assert.deepEqual(geometry.terminal, geometry.screen);
        assert.deepEqual(geometry.panel, geometry.terminal);
        assert.equal(geometry.screen[3], geometry.host[3]);
      };
      await assertFlush();
      await previewActions(page).getByRole('button', { name: 'Full screen', exact: true }).click();
      await assertFlush();
    } finally { await page.close(); }
  }
});

function lastVisibleTerminalRow(screen) {
  const terminal = window.testTerminal;
  const buffer = terminal.buffer.active;
  const grid = terminal.element.querySelector('.xterm-screen').getBoundingClientRect();
  const bottom = Math.min(grid.bottom, screen.getBoundingClientRect().top + screen.clientTop + screen.clientHeight);
  const visibleRows = Math.floor((bottom - grid.top) / (grid.height / terminal.rows) + 0.001);
  return buffer.getLine(buffer.viewportY + Math.max(0, visibleRows - 1))?.translateToString(true);
}

function settleLayoutFrames(page) {
  return page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
}

async function waitForFittedTerminal(t, screen, tmux, pane) {
  await t.waitFor(async () => {
    const grid = await screen.evaluate((element) => ({
      responsive: element.hasAttribute('data-responsive'),
      pending: element.hasAttribute('data-resize-pending'),
      cols: window.testTerminal.cols,
      rows: window.testTerminal.rows,
      hint: element.closest('.terminal').querySelector('.terminal-width-hint')?.textContent,
    }));
    assert.ok(grid.responsive && !grid.pending && grid.cols < 80, JSON.stringify(grid));
    assert.equal(await tmux('display-message', '-p', '-t', pane, '#{pane_width} #{pane_height}'), `${grid.cols} ${grid.rows}`);
  }, { timeout: 10000, interval: 100 });
}

test('the main Terminal keeps a wrapped history line through resize snapshots', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 85, rows: 36,
    windowName: 'Fixture shell', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'Terminal fixture', pane,
    windows: [{ id: pane.window, index: 1, title: pane.windowName, panes: [pane] }] };
  const page = await browser.newPage({ viewport: { width: 1350, height: 840 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5500);
  const base64 = (data) => Buffer.from(data).toString('base64');
  const output = Array.from({ length: 200 }, (_, i) => ('row-' + String(i + 1).padStart(3, '0') + ' ').repeat(15));
  try {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
        Object.defineProperty(window, 'Terminal', { value: class extends Terminal {
          constructor(options) { super(options); window.testTerminal = this; }
        } });
      } });
    });
    let terminalSocket;
    let resizeCount = 0;
    await page.routeWebSocket('**/api/terminal?*', (socket) => {
      terminalSocket = socket;
      socket.send(JSON.stringify({ initial: '', cols: pane.cols, rows: pane.rows, resizable: true }));
      socket.onMessage((message) => {
        const { type, cols, rows } = JSON.parse(message);
        if (type === 'take') socket.send(JSON.stringify({ writable: true }));
        if (type === 'resize') socket.send(JSON.stringify({
          initial: base64('\x1b[2J\x1b[HRepaint ' + ++resizeCount + '\x1b[' + rows + ';1H'),
          resizable: true, cols, rows,
        }));
      });
    });
    await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [],
    }] } }));
    await page.goto(origin + '/sessions');
    await page.locator('#groups').getByText(session.title, { exact: true }).click();
    await page.locator('#groups .pane-row').click();
    await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).click();
    const screen = page.locator('#term-screen');
    const waitForRepaint = (count) => page.waitForFunction((label) => {
      const buffer = window.testTerminal?.buffer.active;
      return buffer?.getLine(buffer.baseY)?.translateToString(true) === label;
    }, 'Repaint ' + count);
    await waitForRepaint(1);
    await page.waitForFunction(() => !document.querySelector('#term-screen').hasAttribute('data-resize-pending'));
    await settleLayoutFrames(page);
    terminalSocket.send(JSON.stringify({ data: base64('\x1b[2J\x1b[H' + output.join('\r\n') + '\r\nHistory ready') }));
    await page.waitForFunction(() => {
      const buffer = window.testTerminal.buffer.active;
      return buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true) === 'History ready';
    });
    await settleLayoutFrames(page);
    await screen.hover();
    await page.mouse.wheel(0, -120);
    const anchor = await t.waitFor(async () => {
      await page.evaluate(() => {
        const terminal = window.testTerminal;
        terminal.scrollToLine(Math.floor(terminal.buffer.active.baseY / 2));
      });
      await settleLayoutFrames(page);
      assert.ok(await page.evaluate(() => {
        const buffer = window.testTerminal.buffer.active;
        return buffer.viewportY < buffer.baseY - 40;
      }), 'expected a viewport well above the live grid');
      const row = await screen.evaluate(lastVisibleTerminalRow);
      assert.match(row || '', /row-\d{3}/);
      return row.match(/row-\d{3}/)[0];
    }, { timeout: 4000, interval: 50 });
    for (const dimensions of [{ width: 920, height: 680 }, { width: 1600, height: 930 }]) {
      const nextRepaint = resizeCount + 1;
      await page.setViewportSize(dimensions);
      await waitForRepaint(nextRepaint);
      await t.waitFor(async () => assert.match(await screen.evaluate(lastVisibleTerminalRow), new RegExp(anchor)),
        { timeout: 4000, interval: 50 });
      assert.ok(await page.evaluate(() => window.testTerminal.buffer.active.baseY > 100));
    }
  } finally { await page.close(); }
});

test('a fixed side Terminal keeps the bottom visible line and follows new output at the live edge', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 90, rows: 58 };
  const agent = { id: 'fixture', title: 'Terminal history', kind: 'claude', state: 'idle', chat: true,
    conversation: 'terminal', pane };
  const line = (index) => 'Terminal history ' + String(index).padStart(3, '0');
  const base64 = (data) => Buffer.from(data).toString('base64');
  for (const mobile of [false, true]) {
    const width = mobile ? 390 : 1440;
    const page = await browser.newPage({ viewport: { width, height: 690 }, isMobile: mobile, hasTouch: mobile,
      serviceWorkers: 'block' });
    page.setDefaultTimeout(5500);
    try {
      await page.addInitScript(() => {
        Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
          Object.defineProperty(window, 'Terminal', { value: class extends Terminal {
            constructor(options) { super(options); window.testTerminal = this; }
          } });
        } });
      });
      let terminalSocket;
      const sent = [];
      await page.routeWebSocket('**/api/terminal?*', (socket) => {
        terminalSocket = socket;
        socket.onMessage((message) => {
          const { type } = JSON.parse(message);
          sent.push(type);
          if (type === 'take' || type === 'release') socket.send(JSON.stringify({ writable: type === 'take' }));
        });
        socket.send(JSON.stringify({
          initial: base64(Array.from({ length: 240 }, (_, i) => line(i + 1)).join('\r\n')),
          writable: false, cols: pane.cols, rows: pane.rows, panelResizable: false,
        }));
      });
      await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent],
      }] } }));
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      if (await page.locator('#chat-header-terminal').isVisible()) await openAgentTerminal(page);
      else {
        await page.locator('#chat-menu').filter({ visible: true }).first().click();
        await page.getByText('Agent terminal', { exact: true }).filter({ visible: true }).last().click();
      }
      const panel = page.locator('#link-panel .side-terminal');
      const screen = panel.locator('.terminal-screen');
      const actions = previewActions(page);
      await actions.getByRole('button', { name: 'Release input' }).click();
      await page.waitForFunction(() => window.testTerminal?.buffer.active.baseY > 170);
      await screen.evaluate(() => window.testTerminal.scrollToLine(60));
      await settleLayoutFrames(page);
      const anchor = await screen.evaluate(lastVisibleTerminalRow);
      assert.match(anchor, /^Terminal history \d{3}$/);
      for (const change of [
        () => page.setViewportSize({ width, height: 540 }),
        () => page.setViewportSize({ width, height: 740 }),
        async () => {
          await actions.getByRole('button', { name: 'Enable input', exact: true }).click();
          await actions.getByRole('button', { name: 'Release input' }).waitFor();
        },
        async () => {
          await actions.getByRole('button', { name: 'Release input' }).click();
          await actions.getByRole('button', { name: 'Enable input', exact: true }).waitFor();
        },
      ]) {
        await change();
        await settleLayoutFrames(page);
        await t.waitFor(async () => assert.equal(await screen.evaluate(lastVisibleTerminalRow), anchor), { timeout: 3000, interval: 25 });
      }
      if (mobile) {
        const initialHeight = await screen.evaluate((element) => element.clientHeight);
        const keyboard = (height) => page.evaluate((height) => {
          if (height) Object.defineProperty(visualViewport, 'height', { value: height, configurable: true });
          else delete visualViewport.height;
          visualViewport.dispatchEvent(new Event('resize'));
        }, height);
        await keyboard(520);
        await settleLayoutFrames(page);
        assert.ok(await screen.evaluate((element) => element.clientHeight) < initialHeight);
        await t.waitFor(async () => assert.equal(await screen.evaluate(lastVisibleTerminalRow), anchor), { timeout: 3000, interval: 25 });
        await keyboard(0);
        await settleLayoutFrames(page);
        await t.waitFor(async () => assert.equal(await screen.evaluate(lastVisibleTerminalRow), anchor), { timeout: 3000, interval: 25 });
      }
      await screen.evaluate((element) => { element.scrollTop = element.scrollHeight; window.testTerminal.scrollToBottom(); });
      if (mobile) {
        // Finish a real pan at the bottom so the fixed-grid viewport records
        // the user's visible row before the next layout change.
        const box = await screen.boundingBox();
        const touch = await page.context().newCDPSession(page);
        const point = { x: box.x + box.width / 2, y: box.y + box.height / 2, id: 1 };
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, y: point.y - 10 }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      }
      await settleLayoutFrames(page);
      await page.setViewportSize({ width, height: 620 });
      await settleLayoutFrames(page);
      assert.equal(await screen.evaluate(lastVisibleTerminalRow), line(240));
      terminalSocket.send(JSON.stringify({ data: base64('\r\n' + line(241)) }));
      await screen.getByText(line(241), { exact: true }).waitFor();
      assert.equal(await screen.evaluate(lastVisibleTerminalRow), line(241));

      const toolbar = page.locator('#link-panel .link-bar');
      const controls = await toolbar.boundingBox();
      const size = await screen.evaluate((element) => ({
        font: window.testTerminal.options.fontSize, cols: window.testTerminal.cols, rows: window.testTerminal.rows,
        gridFraction: element.querySelector('.xterm-screen').clientHeight / element.clientHeight,
      }));
      assert.ok(size.gridFraction > .7, 'the fixed grid should use the available height');
      const region = await screen.boundingBox();
      const x = region.x + region.width / 2;
      const y = region.y + region.height / 2;
      let touchInput;
      if (mobile) {
        const devtools = await page.context().newCDPSession(page);
        touchInput = (type, touchPoints = []) => devtools.send('Input.dispatchTouchEvent', { type, touchPoints });
        await touchInput('touchStart', [{ x: x - 25, y, id: 1 }, { x: x + 25, y, id: 2 }]);
        await touchInput('touchMove', [{ x: x - 100, y, id: 1 }, { x: x + 100, y, id: 2 }]);
        await touchInput('touchEnd');
        assert.equal(await page.evaluate(() => visualViewport.scale), 1);
      } else {
        await page.mouse.move(x, y);
        await page.keyboard.down('Control');
        await page.mouse.wheel(0, -570);
        await page.keyboard.up('Control');
      }
      await screen.locator('.xterm-screen').waitFor();
      const fit = actions.getByRole('button', { name: 'Fit terminal to view' });
      await fit.waitFor();
      assert.deepEqual(await toolbar.boundingBox(), controls);
      assert.deepEqual(await page.evaluate(() => [window.testTerminal.cols, window.testTerminal.rows]), [size.cols, size.rows]);
      assert.ok(await page.evaluate(() => window.testTerminal.options.fontSize) > size.font);
      assert.ok(await screen.evaluate((element) => {
        const overflowX = element.scrollWidth > element.clientWidth;
        const overflowY = element.scrollHeight > element.clientHeight;
        element.scrollLeft = element.scrollWidth;
        element.scrollTop = element.scrollHeight;
        return (overflowX || overflowY) && (!overflowX || element.scrollLeft > 0) && (!overflowY || element.scrollTop > 0);
      }));
      if (mobile) {
        await screen.evaluate((element) => element.scrollTo(0, 0));
        await touchInput('touchStart', [{ x, y, id: 1 }]);
        await touchInput('touchMove', [{ x: x - 55, y: y - 65, id: 1 }]);
        await touchInput('touchEnd');
        assert.ok(await screen.evaluate((element) => element.scrollLeft >= 50 && element.scrollTop >= 60));
      }
      if (mobile) await fit.tap(); else await fit.click();
      await fit.waitFor({ state: 'hidden' });
      assert.equal(await screen.evaluate((element) => element.scrollLeft), 0);
      if (!mobile && await screen.getAttribute('data-fixed-grid') === null) assert.equal(await screen.evaluate((element) => element.scrollTop), 0);
      assert.equal(await page.evaluate(() => window.testTerminal.options.fontSize), size.font);

      const alternate = Array.from({ length: pane.rows }, (_, i) => 'Alternate row ' + (i + 1));
      terminalSocket.send(JSON.stringify({ data: base64('\x1b[?1049h\x1b[H' + alternate.join('\r\n')) }));
      await page.waitForFunction(() => {
        const buffer = window.testTerminal.buffer.active;
        return buffer.type === 'alternate' && buffer.cursorY === 57;
      });
      const alternateRow = await screen.evaluate(lastVisibleTerminalRow);
      assert.equal(alternateRow, 'Alternate row 58');
      await page.setViewportSize({ width, height: 545 });
      await settleLayoutFrames(page);
      assert.equal(await screen.evaluate(lastVisibleTerminalRow), alternateRow);
      assert.deepEqual(sent, ['take', 'release', 'take', 'release']);
    } finally { await page.close(); }
  }
});

test('Preview Terminal opens wrapped web links and preserves terminal selection and mouse reporting', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-terminal-links-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout;
  const local = new LocalNode({ socket });
  t.after(async () => {
    local.close();
    await tmux('kill-server').catch(() => {});
    await rm(directory, { recursive: true, force: true });
  });
  const preview = 'https://docs.github.com/en/get-started/getting-started-with-git/about-git';
  const external = 'http://example.test/search?q=one(two)&mode=fast#fragment';
  const localized = 'http://localized.test/path';
  const hardBreak = 'https://hard.test/left';
  const shell = String.raw`stty -echo
    printf '界 (\033[36m%s\033[0m).\r\n(%s),\r\n地址%s。下一句\r\n%48s\r\nright/path\r\n%s\r\n%s\r\n' "$1" "$2" "$3" "$4" "$5" "$6"
    printf '│界🎉 e\314\201│\r\n└───────┘\r\n'
    printf '│👩‍💻🇨🇳☑️│\r\n└──────┘\r\n'
    printf '%47s宽末列\r\n' 'right-edge'
    printf '%s界\r\n' 'WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW'
    while IFS= read -r line; do
      case "$line" in
        mouse) printf '\033[?1000h\033[?1006h' ;;
        legacy) printf '\033[?1006l\r\nlegacy mode ready\r\n' ;;
        *) printf '%s' "$line" | od -An -tx1 >> "$7" ;;
      esac
    done`;
  await tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'sandbox', '-n', 'Sandbox links', '-x', '48', '-y', '24',
    '/bin/sh', '-c', shell, 'fixture', preview, external, localized, hardBreak,
    'javascript:alert(1) data:text/html,demo ftp://x file:///tmp/x', 'https://u:p@example.test/private', join(directory, 'mouse'));
  await tmux('set-option', '-t', 'sandbox', 'mouse', 'on');
  await tmux('split-window', '-d', '-v', '-l', '4', '-t', 'sandbox:0', 'sleep 120');
  const [pane] = (await local.panes()).filter((item) => item.index === 0);
  const agent = { id: 'fixture', title: 'Terminal links fixture', kind: 'claude', state: 'idle', chat: true,
    conversation: 'terminal', pane };
  const sent = [];
  let liveWatch;
  const request = local.request.bind(local);
  local.request = (method, args) => {
    if (method === 'input') {
      sent.push(args.data);
      liveWatch = args.watch;
    }
    return ['open', 'read', 'close', 'input'].includes(method) ? request(method, args) : {};
  };
  const { origin, browser } = await fixture(t, undefined, { local });

  async function openTerminal(page) {
    page.setDefaultTimeout(6500);
    await page.addInitScript(() => {
      Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
        Object.defineProperty(window, 'Terminal', { value: class extends Terminal {
          constructor(options) { super(options); window.testTerminal = this; }
        } });
      } });
    });
    await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent],
    }] } }));
    await page.route('https://docs.github.com/api/article/body?*', (route) => route.fulfill({
      contentType: 'text/markdown', body: '# Git link fixture', headers: { 'access-control-allow-origin': '*' },
    }));
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    if (await page.locator('#chat-header-terminal').isVisible()) await openAgentTerminal(page);
    else {
      await page.locator('#chat-menu').filter({ visible: true }).first().click();
      await page.getByText('Agent terminal', { exact: true }).filter({ visible: true }).last().click();
    }
    const terminal = page.locator('#link-panel .side-terminal');
    const actions = previewActions(page);
    const links = actions.getByRole('button', { name: 'Links', exact: true });
    await actions.getByRole('button', { name: 'Release input' }).click();
    await page.waitForFunction(() => window.testTerminal?.buffer.active.getLine(0)?.translateToString().includes('docs.github.com'));
    return { terminal, actions, links, sheet: page.locator('#overlay') };
  }

  const page = await browser.newPage({ viewport: { width: 1560, height: 900 }, serviceWorkers: 'block',
    permissions: ['clipboard-read', 'clipboard-write'] });
  await page.context().route('http://example.test/**', (route) => route.fulfill({ body: 'External link fixture' }));
  const { terminal, actions, links, sheet } = await openTerminal(page);
  assert.equal(await links.textContent(), '');
  assert.equal(await links.locator('svg use').getAttribute('href'), '#icon-terminal-chain-link');
  assert.equal(await links.getAttribute('aria-label'), 'Links');
  assert.equal(await links.getAttribute('data-tooltip'), 'Links');
  await links.hover();
  const tooltip = page.locator('#workbench-tooltip');
  await tooltip.waitFor();
  assert.equal(await tooltip.getAttribute('data-wide'), null);
  assert.equal(await tooltip.textContent(), 'Links');
  const tooltipBounds = await tooltip.boundingBox();
  assert.ok(tooltipBounds.width < 180 && tooltipBounds.x + tooltipBounds.width <= 1560);
  await terminal.locator('.terminal-screen').evaluate((screen) => { screen.scrollLeft = screen.scrollWidth; });
  assert.equal(await terminal.locator('.xterm-rows > div').filter({ hasText: /WWW界$/ }).evaluate((row) => {
    const cell = row.lastElementChild.getBoundingClientRect();
    const right = Math.min(row.getBoundingClientRect().right, row.closest('.terminal-screen').getBoundingClientRect().right);
    return cell.right <= right + 0.5;
  }), true);
  await terminal.locator('.terminal-screen').evaluate((screen) => { screen.scrollLeft = 0; });
  const nativeScreen = (await tmux('capture-pane', '-p', '-t', pane.pane)).trimEnd().split('\n');
  const webScreen = await page.evaluate(() => {
    const term = window.testTerminal;
    return Array.from({ length: term.rows }, (_, row) => term.buffer.active.getLine(row).translateToString(true));
  });
  assert.deepEqual(webScreen.slice(0, nativeScreen.length).map((row) => row.trimEnd()),
    nativeScreen.map((row) => row.trimEnd()));
  assert.deepEqual(await page.evaluate(() => {
    const line = Array.from({ length: window.testTerminal.rows }, (_, row) => window.testTerminal.buffer.active.getLine(row))
      .find((row) => row.translateToString(true).startsWith('│界'));
    const joined = Array.from({ length: window.testTerminal.rows }, (_, row) => window.testTerminal.buffer.active.getLine(row))
      .find((row) => row.translateToString(true).startsWith('│👩'));
    return [line.getCell(1).getWidth(), line.getCell(3).getWidth(), line.getCell(7).getChars(), joined.getCell(7).getChars()];
  }), [2, 2, '│', '│']);
  const terminalTab = page.locator('#link-panel [role="tab"][id="' + await terminal.getAttribute('aria-labelledby') + '"]');
  assert.equal(await terminalTab.locator('use').getAttribute('href'), '#icon-terminal');
  function point(col, row, columnOffset = .5) {
    return terminal.locator('.xterm-screen').evaluate((element, { col, row, columnOffset }) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return [x + (col + columnOffset) * width / window.testTerminal.cols, y + (row + .5) * height / window.testTerminal.rows];
    }, { col, row, columnOffset });
  }
  const continuation = await point(5, 1);
  await page.mouse.move(...continuation);
  await terminal.locator('.xterm[title*="click to open"]').waitFor();
  await page.mouse.click(...continuation);
  assert.equal(await terminal.isVisible(), true);

  // A plain drag across a URL still selects text for the browser's copy command.
  // xterm selects the next character when the pointer enters the right half of a cell.
  await page.mouse.move(...await point(4, 0, .25));
  await page.mouse.down();
  await page.mouse.move(...await point(14, 0), { steps: 5 });
  await page.mouse.up();
  const selected = await page.evaluate(() => window.testTerminal.getSelection());
  assert.match(selected, /^https:\/\//);
  await page.evaluate(() => {
    document.addEventListener('copy', (event) => { window.copiedTerminalText = window.testTerminal.getSelection(); event.preventDefault(); }, { capture: true, once: true });
    document.execCommand('copy');
  });
  assert.equal(await page.evaluate(() => window.copiedTerminalText), selected);
  assert.equal(await terminal.isVisible(), true);

  await page.keyboard.down('Control');
  await page.mouse.click(...continuation);
  await page.keyboard.up('Control');
  const previewTab = page.getByRole('tab', { name: 'docs.github.com' });
  await previewTab.waitFor();
  assert.equal(await previewTab.locator('use').getAttribute('href'), '#icon-link');
  assert.equal(await previewTab.getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#open-link-browser').getAttribute('href'), preview);
  assert.equal(await actions.isVisible(), false);
  await terminalTab.click();

  await page.waitForFunction(() => !document.querySelector('#link-tab-actions [data-terminal-links]')?.disabled);
  await links.focus();
  await links.press('Enter');
  await sheet.getByRole('link', { name: preview, exact: true }).waitFor();
  assert.deepEqual(await sheet.getByRole('link').evaluateAll((items) => items.map((item) => item.href)),
    [preview, external, localized, hardBreak]);
  assert.equal(await sheet.getByRole('link', { name: preview, exact: true }).evaluate((link) => link === document.activeElement), true);
  await page.keyboard.press('ArrowDown');
  const popupReady = page.waitForEvent('popup');
  await page.keyboard.press('Enter');
  const popup = await popupReady;
  await popup.waitForURL(external);
  assert.equal(await popup.evaluate(() => window.opener), null);
  await popup.close();

  await actions.getByRole('button', { name: 'Enable input', exact: true }).click();
  await actions.getByRole('button', { name: 'Release input' }).waitFor();
  await tmux('send-keys', '-t', pane.pane, 'mouse', 'Enter');
  await page.waitForFunction(() => window.testTerminal.modes.mouseTrackingMode === 'vt200');
  const zoom = await page.context().newCDPSession(page);
  await zoom.send('Emulation.setDeviceMetricsOverride', { width: 1248, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await settleLayoutFrames(page);
  await page.keyboard.down('Control');
  await page.mouse.click(...await point(7, 0));
  await page.keyboard.up('Control');
  assert.equal(await terminal.isVisible(), true);
  await t.waitFor(() => assert.ok(sent.includes('\x1b[<16;8;1M')));
  await links.click();
  await sheet.getByRole('link', { name: preview, exact: true }).waitFor();
  await page.close();

  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2.75,
    isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const mobile = await openTerminal(phone);
  await mobile.actions.getByRole('button', { name: 'Full screen', exact: true }).tap();
  assert.deepEqual(await phone.locator('#link-panel').boundingBox(), { x: 0, y: 0, width: 390, height: 844 });
  await phone.waitForFunction(() => window.testTerminal.modes.mouseTrackingMode === 'vt200');
  await mobile.actions.getByRole('button', { name: 'Enable input', exact: true }).tap();
  await mobile.actions.getByRole('button', { name: 'Release input' }).waitFor();
  const tapCell = () => mobile.terminal.locator('.xterm-screen').tap({ position: { x: 31, y: 8 } });
  await tapCell();
  await t.waitFor(() => assert.ok(sent.some((data) => /^\x1b\[<0;\d+;1M$/.test(data))));
  await tmux('send-keys', '-t', pane.pane, 'Enter', 'legacy', 'Enter');
  await t.waitFor(async () => {
    assert.match(await readFile(join(directory, 'mouse'), 'utf8'), /1b 5b 3c 31 36 3b 38 3b 31 4d/);
  });
  await mobile.terminal.getByText('legacy mode ready', { exact: true }).waitFor();
  await tapCell();
  await t.waitFor(() => assert.ok(sent.some((data) => data.startsWith('\x1b[M'))));
  // The synthetic direct request bypasses the browser's ordered WebSocket
  // queue, so wait for the preceding tap's mouse-up to release the pane.
  await t.waitFor(() => request('input', { watch: liveWatch, data: '\x1b[M \xbf!', binary: true }));
  await tmux('send-keys', '-t', pane.pane, 'Enter');
  await t.waitFor(async () => {
    const bytes = (await readFile(join(directory, 'mouse'), 'utf8')).trim().replace(/\s+/g, ' ');
    assert.match(bytes, /1b 5b 4d 20 bf 21/);
  });
  await mobile.links.tap();
  await mobile.sheet.getByRole('link', { name: preview, exact: true }).tap();
  const compact = phone.locator('#link-tab-trigger');
  if (await compact.isVisible()) {
    await compact.getByText('docs.github.com', { exact: true }).waitFor();
    assert.equal(await compact.locator('.link-tab-kind use').getAttribute('href'), '#icon-link');
  } else await phone.getByRole('tab', { name: 'docs.github.com', selected: true }).waitFor();
  assert.equal(await phone.locator('#open-link-browser').getAttribute('href'), preview);
  await phone.close();
});

test('the side Terminal fits an independent tmux window and preserves a shared window', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-side-terminal-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => {
    local.close();
    await tmux('kill-server').catch(() => {});
    await rm(directory, { recursive: true, force: true });
  });
  // Keep the cursor over a real cell. tmux reflow can collapse a cursor
  // positioned beyond the end of an empty row back to column zero.
  const shell = 'stty -echo; while :; do printf "\\033[2J\\033[H%s\\r\\n%s\\r\\ncursor\\033[3;6H" "$1" "$(stty size)";'
    + ' IFS= read -r line || exit; if [ "$line" = history ]; then i=0; while [ "$i" -lt 160 ]; do'
    + ' i=$((i + 1)); printf "\\r\\nHistory line %03d" "$i"; done; fi; done';
  await tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'sandbox', '-n', 'First', '-x', '90', '-y', '34',
    '/bin/sh', '-c', shell, 'fixture', 'First pane');
  await tmux('new-window', '-d', '-t', 'sandbox:1', '-n', 'Second', '/bin/sh', '-c', shell, 'fixture', 'Second pane');
  await tmux('set-option', '-p', '-t', 'sandbox:1.0', '@workbench-web-pane', 'window');
  await tmux('set-option', '-w', '-t', 'sandbox:1', 'window-size', 'smallest');
  const [first, second] = (await local.panes()).sort((a, b) => a.windowIndex - b.windowIndex);
  const agent = { id: 'fixture', title: 'Fixture terminal', kind: 'claude', state: 'idle', chat: true,
    conversation: 'terminal', pane: first };
  const session = { id: first.session, title: 'Sandbox', pane: first, agentCount: 1,
    windows: [first, second].map((pane) => ({ id: pane.window, index: pane.windowIndex, title: pane.windowName, panes: [pane] })) };
  const requests = [];
  const request = local.request.bind(local);
  local.request = (method, args) => {
    if (method === 'resize') requests.push([args.cols, args.rows]);
    return ['open', 'read', 'resize', 'close', 'input'].includes(method) ? request(method, args) : {};
  };
  const { origin, browser } = await fixture(t, undefined, { local });
  const page = await browser.newPage({ viewport: { width: 1560, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6500);
  await page.addInitScript(() => {
    Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
      Object.defineProperty(window, 'Terminal', { value: class extends Terminal {
        constructor(options) {
          super(options);
          window.testTerminal = this;
        }
      } });
    } });
  });
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: {
    nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [agent, { ...agent, id: 'second', title: 'Second', blockedReason: 'hook_review', pane: second }] }],
  } }));
  const geometry = async (pane = first) =>
    (await tmux('display-message', '-p', '-t', pane.pane, '#{pane_width} #{pane_height}')).split(' ').map(Number);
  const webGeometry = () => page.evaluate(() => [window.testTerminal.cols, window.testTerminal.rows]);
  const waitForGeometry = (pane) => t.waitFor(async () =>
    assert.deepEqual(await webGeometry(), await geometry(pane)), { timeout: 5000, interval: 50 });
  const waitForGrid = (expected) => page.waitForFunction(([cols, rows]) =>
    window.testTerminal?.cols === cols && window.testTerminal?.rows === rows, expected);
  const waitForFit = () => page.waitForFunction(() => {
    const term = window.testTerminal;
    const surface = term?.element?.parentElement;
    const grid = surface?.querySelector('.xterm-screen');
    if (!grid || term.options.fontSize > 14) return false;
    const spareWidth = surface.clientWidth - grid.offsetWidth;
    const spareHeight = surface.clientHeight - grid.offsetHeight;
    const glyphAllowance = parseFloat(getComputedStyle(term.element).paddingRight);
    const fitsWidth = spareWidth >= glyphAllowance - 1
      && (term.cols === 24 || spareWidth <= glyphAllowance + 15 + grid.offsetWidth / term.cols);
    return fitsWidth && spareHeight >= 0 && spareHeight <= grid.offsetHeight / term.rows;
  });
  const checkScreen = async (label, size) => {
    await page.waitForFunction(({ label, size }) => {
      const buffer = window.testTerminal?.buffer.active;
      return buffer?.getLine(buffer.baseY)?.translateToString(true) === label && buffer.cursorX === 5 && buffer.cursorY === 2
        && (!size || buffer.getLine(buffer.baseY + 1)?.translateToString(true) === size);
    }, { label, size });
  };
  const terminal = page.locator('#link-panel .side-terminal');
  const screen = terminal.locator('.terminal-screen');
  const actions = previewActions(page);
  async function checkFixedGrid() {
    await page.waitForFunction(() => {
      const surface = window.testTerminal?.element.parentElement;
      const grid = surface?.querySelector('.xterm-screen');
      return grid && grid.offsetWidth <= surface.clientWidth && grid.offsetHeight <= surface.clientHeight;
    });
    assert.deepEqual(await screen.evaluate((element) => {
      element.scrollTo(element.scrollWidth, element.scrollHeight);
      return [element.scrollLeft, element.scrollTop, getComputedStyle(element).overflow];
    }), [0, 0, 'clip']);
  }
  const separator = page.locator('[data-resize-panel="preview"]');
  const open = async () => {
    await openAgentTerminal(page);
    // Control can be granted before xterm has written the initial frame.
    // Let both clients finish the first resize before relinquishing control.
    await actions.getByRole('button', { name: 'Release input' }).waitFor();
    await terminal.locator('.terminal-screen:not([data-initializing])').waitFor();
    await waitForFit();
    await waitForGeometry(first);
    await actions.getByRole('button', { name: 'Release input' }).click();
    await actions.getByRole('button', { name: 'Enable input', exact: true }).waitFor();
  };
  const enable = () => actions.getByRole('button', { name: 'Enable input', exact: true }).click();
  const drag = async (delta) => {
    const { x, y, width, height } = await separator.boundingBox();
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + delta, y + height / 2, { steps: 8 });
    await page.mouse.up();
  };
  await page.goto(origin + '/agents');
  await page.locator('#groups').getByText(agent.title, { exact: true }).click();
  await open();
  await checkScreen('First pane');
  await separator.press('Home');
  await drag(-200);
  await page.waitForFunction(() => window.testTerminal.cols < 90);
  await enable();
  await waitForFit();
  // xterm can already fit while tmux is still applying the last drag event.
  await settleLayoutFrames(page);
  await t.waitFor(async () => assert.deepEqual(await webGeometry(), await geometry()));
  const narrow = await geometry();
  const enterFullScreen = actions.getByRole('button', { name: 'Full screen', exact: true });
  await enterFullScreen.click();
  await page.waitForFunction((cols) => window.testTerminal.cols > cols, narrow[0]);
  await waitForFit();
  assert.deepEqual(await page.locator('#link-panel').boundingBox(), { x: 0, y: 0, width: 1560, height: 900 });
  await t.waitFor(async () => assert.deepEqual(await webGeometry(), await geometry()));
  const fullscreenCols = await page.evaluate(() => window.testTerminal.cols);
  await actions.getByRole('button', { name: 'Exit full screen' }).click();
  await page.waitForFunction((cols) => window.testTerminal.cols < cols, fullscreenCols);
  await waitForFit();
  await t.waitFor(async () => assert.deepEqual(await webGeometry(), await geometry()));
  assert.equal(await tmux('show-options', '-wqv', '-t', first.window, 'window-size'), '');
  await terminal.locator('.xterm-helper-textarea').pressSequentially('history');
  await terminal.locator('.xterm-helper-textarea').press('Enter');
  await page.waitForFunction(() => window.testTerminal.buffer.active.baseY > 75);
  await page.evaluate(() => window.testTerminal.scrollToLine(25));
  const anchor = await screen.evaluate(lastVisibleTerminalRow);
  assert.match(anchor, /^History line \d{3}$/);
  await drag(-270);
  await page.waitForFunction((cols) => window.testTerminal.cols > cols, narrow[0]);
  await waitForFit();
  const wide = await geometry();
  await settleLayoutFrames(page);
  assert.equal(await screen.evaluate(lastVisibleTerminalRow), anchor);
  assert.deepEqual(await webGeometry(), wide);
  assert.ok(wide[0] > narrow[0]);
  await page.setViewportSize({ width: 390, height: 710 });
  await page.waitForFunction((cols) => window.testTerminal.cols < cols, wide[0]);
  await waitForFit();
  const phone = await geometry();
  await settleLayoutFrames(page);
  assert.equal(await screen.evaluate(lastVisibleTerminalRow), anchor);
  assert.deepEqual(await webGeometry(), phone);
  assert.ok(phone[0] < wide[0] && phone[1] < wide[1]);
  await page.evaluate(() => window.testTerminal.scrollToBottom());
  await terminal.locator('.xterm-helper-textarea').press('Enter');
  await checkScreen('First pane', phone[1] + ' ' + phone[0]);

  await actions.getByRole('button', { name: 'Release input' }).click();
  await actions.getByRole('button', { name: 'Enable input', exact: true }).waitFor();
  await page.evaluate(() => window.testTerminal.scrollToTop());
  await page.setViewportSize({ width: 1560, height: 900 });
  await page.locator('#close-link-panel').click();
  await t.waitFor(async () => assert.deepEqual(await geometry(), [90, 34]));
  await open();
  await waitForFit();
  assert.deepEqual(await webGeometry(), await geometry());
  await page.locator('#detail-direction').click();
  await page.locator('#overlay .record-row').getByRole('button', { name: /Second/ }).click();
  await page.waitForFunction(() => window.testTerminal?.buffer.active.getLine(window.testTerminal.buffer.active.baseY)?.translateToString(true) === 'Second pane');
  assert.deepEqual(await screen.evaluate((element) => [window.testTerminal.buffer.active.viewportY, element.scrollTop]), [0, 0]);
  await enable();
  await waitForFit();
  // tmux acknowledges the new client size asynchronously. Verify convergence,
  // not the transient gap between the browser fit and the tmux response.
  await waitForGeometry(second);
  assert.equal(await tmux('show-options', '-wqv', '-t', second.window, 'window-size'), 'smallest');

  await tmux('select-window', '-t', second.window);
  const external = spawn('tmux', ['-S', socket, '-C', 'attach-session', '-t', first.session], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  const exited = once(external, 'exit');
  try {
    // The server checks exclusive ownership every 1.2 s. The default
    // one-second polling deadline can expire before that check runs.
    external.stdin.write('refresh-client -C 110x31\n');
    await t.waitFor(async () => assert.deepEqual(await geometry(second), [110, 31]), { timeout: 5000, interval: 50 });
    await actions.getByRole('button', { name: 'Release input' }).waitFor();
  } finally {
    external.stdin.end();
    await exited;
  }
  await page.locator('#close-link-panel').click();
  await open();
  await page.locator('#detail-direction').click();
  await page.locator('#overlay .record-row').getByRole('button', { name: /Second/ }).click();
  await enable();
  await waitForFit();
  await waitForGeometry(second);

});

test('the Codex composer waits for native input and Terminal adapts to the available header width', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' };
  const agent = { id: 'codex-starting', kind: 'codex', title: 'Starting Codex', pane, state: 'idle', chat: true };
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: mobile ? { width: 320, height: 844 } : { width: 1440, height: 900 },
      hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(7000);
    let ready = false;
    const firstRead = Promise.withResolvers();
    const writes = [];
    await page.routeWebSocket('**/api/terminal?*', (socket) => {
      assert.equal(new URL(socket.url()).searchParams.get('pane'), pane.key);
      socket.send(JSON.stringify({ initial: '', cols: 80, rows: 24, writable: false }));
    });
    await page.route('**/api/**', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/session') return route.continue();
      if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true, agents: [agent],
      }] } });
      if (pathname === '/api/chat-settings') {
        await route.fulfill({ json: { inputReady: ready } });
        firstRead.resolve();
        return;
      }
      if (pathname === '/api/prompt') {
        writes.push(route.request().postDataJSON().text);
        return route.fulfill({ json: { submittedAt: Date.now() } });
      }
      return route.fulfill({ json: {} });
    });
    try {
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      const chatPath = new URL(page.url()).pathname;
      const header = page.locator('#detail > header');
      const menu = header.locator('#chat-menu');
      const dialog = page.locator('#link-panel .side-terminal');
      const input = page.locator('#chat-input');
      const send = page.locator('#send');
      await menu.waitFor();
      assert.equal(await menu.getAttribute('aria-label'), 'More actions');
      assert.equal(await menu.getAttribute('data-tooltip'), 'More actions');
      const terminal = header.getByRole('button', { name: 'Agent terminal', exact: true });
      await terminal.waitFor();
      await menu.click();
      const overflowTerminal = page.locator('#overlay').getByRole('button', { name: 'Side terminal', exact: true });
      await overflowTerminal.waitFor();
      await page.keyboard.press('Escape');
      await input.fill('Saved while initializing');
      await firstRead.promise;
      assert.equal(await send.isDisabled(), true);
      await page.locator('#chat-blocked-message').getByText(/Codex message input is unavailable/).waitFor();
      await input.press('Enter');
      assert.deepEqual(writes, []);
      await terminal.click();
      await dialog.waitFor();
      ready = true;
      await page.locator('#close-link-panel:visible, #back-link-panel:visible').click();
      await dialog.waitFor({ state: 'hidden' });
      await page.locator('#chat-blocked').waitFor({ state: 'hidden' });
      assert.equal(new URL(page.url()).pathname, chatPath);
      assert.equal(await terminal.evaluate((button) => document.activeElement === button), true);
      assert.equal(await input.inputValue(), 'Saved while initializing');
      await send.click();
      await page.locator('#outgoing-messages [data-delivery-state="sent"]').waitFor();
      assert.deepEqual(writes, ['Saved while initializing']);
    } finally { await page.close(); }
  }
});

test('the composer explains the paused-goal decision and preserves a draft when returning from Terminal', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(7000);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' };
  const thread = '01944000-1111-7777-aaaa-555555555555';
  const agent = { id: 'codex-goal', kind: 'codex', title: 'Goal fixture', pane, state: 'idle', chat: true, thread,
    chatFeatures: { goal: true } };
  let goal = { status: 'paused', objective: 'Check the current conversation' };
  let pending = true;
  const writes = [];
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session') return route.continue();
    if (path === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true, agents: [agent],
    }] } });
    if (path === '/api/history') return route.fulfill({ json: { messages: [], before: null } });
    if (path === '/api/chat-settings') {
      assert.equal(new URL(route.request().url()).searchParams.get('thread'), thread);
      return route.fulfill({ json: { inputBlock: pending ? 'goal_resume' : null, inputReady: !pending, goal } });
    }
    if (path === '/api/prompt') {
      writes.push(route.request().postDataJSON().text);
      return route.fulfill({ json: { submittedAt: Date.now() } });
    }
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).tap();
    await page.locator('#chat-status').getByText('Blocked', { exact: true }).waitFor();
    await page.locator('#chat-blocked-message').getByText(/resume a paused goal/).waitFor();
    await page.locator('#chat-goal-status').getByText('Goal · Paused', { exact: true }).waitFor();
    assert.equal(await page.locator('#chat-goal-objective').textContent(), goal.objective);
    assert.ok((await page.locator('#chat-goal').boundingBox()).y < (await page.locator('#chat-input').boundingBox()).y);
    const input = page.locator('#chat-input');
    const send = page.locator('#send');
    await input.fill('Keep the draft');
    assert.equal(await send.isDisabled(), true);
    assert.deepEqual(writes, []);
    await page.locator('#chat-open-terminal').tap();
    await page.locator('#link-panel .side-terminal').waitFor();
    pending = false;
    goal = { ...goal, status: 'active' };
    await page.locator('#close-link-panel:visible, #back-link-panel:visible').tap();
    await page.locator('#chat-status').getByText('Idle', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), 'Keep the draft');
    await send.tap();
    await page.locator('#outgoing-messages [data-delivery-state="sent"]').waitFor();
    assert.deepEqual(writes, ['Keep the draft']);
    await page.locator('#chat-goal-status').getByText('Goal · Active', { exact: true }).waitFor();
    goal = null;
    await page.locator('#chat-goal').waitFor({ state: 'hidden' });
  } finally { await page.close(); }
});

test('paired TraeX chat follows the visible sign-in picker on desktop and mobile', {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-trae-sign-in-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const peer = new LocalNode({ socket });
  const controller = new AbortController();
  let connection;
  t.after(async () => {
    controller.abort();
    try { await connection; }
    finally {
      peer.close();
      await tmux('kill-server').catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });
  const picker = await readFile(new URL('./fixtures/trae-sign-in.txt', import.meta.url), 'utf8');
  const wrapped = picker.replace('TRAE CLI', 'TRAE\n CLI').replace('ByteDance Employee', 'ByteDance\n Employee')
    .replace('a custom domain,', 'a custom\n domain,').replace('Enter to continue', 'Enter to\n continue');
  // Keep the fixture's composer frame within the 24-column mobile minimum.
  const border = '────────────────────';
  const composer = (text) => [border, '❯ ' + text, border, 'GPT · Context 100% left', ''].join('\n');
  const cursor = (row, column) => `\x1b[${row};${column}H`;
  const scenes = {
    picker, wrapped: 'Session expired.\n\n' + wrapped,
    ready: picker + composer('') + '\x1b[3A\x1b[3G',
    draft: composer('A native draft') + cursor(2, 16),
    hooks: 'Hooks need review\n❯ 1. Review hooks\n2. Trust all and continue\nenter confirm | esc go back\n',
  };
  await Promise.all(Object.entries(scenes).map(([name, contents]) => writeFile(join(directory, name), contents)));
  const shell = 'stty -echo; cd "$1" || exit; state=picker; '
    + 'while :; do case "$state" in picker|wrapped|ready|draft|hooks) '
    + 'printf "\\033[2J\\033[H"; cat "$state";; esac; IFS= read -r state || exit; done';
  await tmux('-f', '/dev/null', 'new-session', '-d', '-x', '90', '-y', '34', '/bin/sh', '-c', shell, 'fixture', directory);
  const [pane] = await peer.panes();
  const agent = { id: 'traex-fixture', kind: 'trae', title: 'TraeX fixture', pane,
    state: 'idle', chat: true, thread: null, conversation: 'terminal', chatFeatures: conversationAdapter('trae').features };
  peer.catalog = async () => ({ agents: [agent], snapshotAvailable: true, chatInputReadiness: true });
  peer.traeConversationModels = async () => [];
  const { origin, browser, store } = await fixture(t,
    (method) => method === 'catalog' ? { agents: [], snapshotAvailable: true } : {});
  const config = { ...store.enroll(store.issue('node', 'traex-peer')), gateway: origin };
  const input = [];
  const request = peer.request.bind(peer);
  peer.request = (method, args) => {
    if (method === 'input' || method === 'prompt') input.push(method);
    return request(method, args);
  };
  connection = runConnector(config, peer, controller.signal);
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1240, height: 840 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(7000);
    const show = (name) => tmux('send-keys', '-t', pane.pane, name, 'Enter');
    const status = (name) => page.locator('#chat-status').getByText(name, { exact: true }).waitFor({ timeout: 11_000 });
    const signIn = () => page.getByText('Sign in to TraeX in the terminal to continue.', { exact: true }).waitFor();
    const send = page.locator('#send');
    try {
      agent.state = 'idle';
      delete agent.blockedReason;
      // A side Terminal can resize the detached tmux window during the
      // previous viewport's run. Start each viewport with the same fixture.
      await tmux('resize-window', '-t', pane.window, '-x', '90', '-y', '34');
      await tmux('set-option', '-wu', '-t', pane.window, 'window-size');
      await show('picker');
      const deadline = Date.now() + 2_000;
      let screen;
      do {
        screen = await tmux('capture-pane', '-t', pane.pane, '-p');
        if (screen === picker.trim()) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      } while (Date.now() < deadline);
      assert.equal(screen, picker.trim(), 'The fixture should render the complete sign-in picker');
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      await status('Blocked');
      await signIn();
      await page.locator('#chat-input').fill('Keep the web draft');
      assert.equal(await send.isDisabled(), true);
      const terminal = page.locator('#chat-blocked').getByRole('button', { name: 'Agent terminal', exact: true });
      await terminal.click();
      await page.locator('#link-panel .side-terminal .xterm').waitFor();
      await t.waitFor(async () => {
        assert.ok(Number(await tmux('display-message', '-p', '-t', pane.pane, '#{pane_width}')) < pane.cols);
      });
      await show('ready');
      await page.locator('#close-link-panel:visible, #back-link-panel:visible').click();
      await status('Idle');
      await page.locator('#chat-blocked').waitFor({ state: 'hidden' });
      await page.waitForFunction(() => !document.querySelector('#send').disabled);
      assert.equal(await page.locator('#chat-input').inputValue(), 'Keep the web draft');
      await show('draft');
      await status('Idle');
      await page.locator('#chat-blocked').waitFor({ state: 'hidden' });
      await show('wrapped');
      await status('Blocked');
      await signIn();
      assert.equal(await send.isDisabled(), true);
      if (mobile) {
        await show('hooks');
        agent.state = 'blocked';
        agent.blockedReason = 'hook_review';
        await page.locator('#chat-blocked-message').getByText(/hooks/i).waitFor();
      }
    } finally { await page.close(); }
  }
  assert.deepEqual(input, []);
});

test('the composer explains file preview focus, including a focus change during send', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' };
  const agent = { id: 'codex-preview', kind: 'codex', title: 'Preview fixture', pane, state: 'idle', chat: true };
  const draft = 'Send this after returning to chat';
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(7000);
    let focused = !mobile;
    let rejectSend = mobile;
    const delivered = [];
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/session') return route.continue();
      if (path === '/api/workspace') return route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true, agents: [agent],
      }] } });
      if (path === '/api/chat-settings') return route.fulfill({ json: { inputBlock: focused ? 'preview_focus' : null, inputReady: !focused } });
      if (path === '/api/prompt') {
        if (rejectSend) {
          focused = true;
          rejectSend = false;
          return route.fulfill({ status: 409, json: { code: 'codex_preview_focused', error: 'The Codex file preview had focus.' } });
        }
        delivered.push(route.request().postDataJSON().text);
        return route.fulfill({ json: { submittedAt: Date.now() } });
      }
      return route.fulfill({ json: {} });
    });
    try {
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      const input = page.locator('#chat-input');
      const send = page.locator('#send');
      await input.fill(draft);
      if (mobile) {
        await send.click();
        await page.locator('#notification-reason').getByText(/file preview had focus/).waitFor();
        await page.locator('#chat-status').getByText('Blocked', { exact: true }).waitFor();
        assert.equal(await page.locator('#chat-blocked').isHidden(), true);
      } else {
        await page.locator('#chat-blocked-message').getByText(/file preview has focus.*Left Arrow/).waitFor();
        await input.press('Enter');
      }
      assert.equal(await send.isDisabled(), true);
      assert.deepEqual(delivered, []);
      await page.locator(mobile ? '#notification-secondary' : '#chat-open-terminal').click();
      await page.locator('#link-panel .side-terminal').waitFor();
      focused = false;
      await page.locator('#close-link-panel:visible, #back-link-panel:visible').click();
      assert.equal(await input.inputValue(), draft);
      await send.click();
      await page.locator('#outgoing-messages [data-delivery-state="sent"]').waitFor();
      assert.deepEqual(delivered, [draft]);
    } finally { await page.close(); }
  }
});

test('a Goal preview opens the full objective on desktop and touch screens', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const thread = '01944000-1111-7777-aaaa-555555555555';
  const agents = [
    { id: 'first', title: 'Blocked Goal', thread, pane: { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' } },
    { id: 'second', title: 'Other conversation', thread: '01944000-1111-7777-aaaa-555555555556',
      pane: { key: '1.2.4.5', pane: '%4', window: '@3', session: '$6' } },
  ].map((agent) => ({ ...agent, kind: 'codex', state: 'idle', chat: true, chatFeatures: { goal: true } }));
  const objective = ['Check the deployment', '', ...Array(55).fill('Verify the state before continuing.'),
    '<mark>Preserve the complete objective</mark>', 'End of the Goal'].join('\n');
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(7000);
    await page.route('**/api/**', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/session') return route.continue();
      if (url.pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents,
      }] } });
      if (url.pathname === '/api/history') return route.fulfill({ json: { messages: [], before: null } });
      if (url.pathname === '/api/chat-settings') return route.fulfill({ json: {
        goal: url.searchParams.get('thread') === thread ? { status: 'blocked', objective } : null,
      } });
      return route.fulfill({ json: {} });
    });
    try {
      await page.goto(origin + '/agents');
      const first = page.locator('#groups').getByText(agents[0].title, { exact: true });
      if (mobile) await first.tap(); else await first.click();
      const draft = page.locator('#chat-input');
      await draft.fill('Keep this draft');
      if (mobile) await draft.blur();
      const trigger = page.getByRole('button', { name: 'Goal · Blocked' });
      const preview = trigger.locator('#chat-goal-objective');
      assert.equal(await preview.evaluate((element) => element.scrollWidth > element.clientWidth), true);
      if (mobile) await trigger.tap(); else await trigger.click();
      const dialog = page.getByRole('dialog', { name: 'Goal · Blocked' });
      const details = dialog.locator('#chat-goal-detail');
      await dialog.waitFor();
      assert.equal(await dialog.getAttribute('data-presentation'), mobile ? 'bottom' : 'centered');
      assert.equal(await details.textContent(), objective);
      assert.equal(await details.locator('mark').count(), 0);
      assert.ok(await details.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        return element.scrollTop > 0 && element.scrollWidth === element.clientWidth
          && getComputedStyle(element).whiteSpace === 'pre-wrap';
      }));
      const close = dialog.getByRole('button', { name: 'Close dialog', exact: true });
      if (mobile) await close.tap(); else await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await trigger.evaluate((element) => element === document.activeElement), true);
      assert.equal(await draft.inputValue(), 'Keep this draft');

      if (mobile) await trigger.tap(); else await trigger.press('Enter');
      await dialog.waitFor();
      await page.goBack();
      await dialog.waitFor({ state: 'hidden' });
      const other = page.locator('#groups').getByText(agents[1].title, { exact: true });
      if (mobile) await other.tap(); else await other.click();
      await page.locator('#chat-goal').waitFor({ state: 'hidden' });
    } finally { await page.close(); }
  }
});

test('recorded skills open in the side panel on demand on desktop and touch', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const agent = { id: 'skills', kind: 'codex', title: 'Skill history', state: 'idle', chat: true,
    thread: '01944000-1111-7777-aaaa-555555555555', pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
  const reads = [];
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'history-skill') {
      reads.push(args);
      return { name: 'example', text: '# Recorded instructions\n\nKeep **this original version**.' };
    }
    return {};
  });
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1440, height: 844 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/session' || pathname === '/api/history-skill') return route.continue();
      if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent],
      }] } });
      if (pathname === '/api/history') return route.fulfill({ json: { before: null, messages: [
        { id: 10, role: 'user', text: 'Use $example to run the original check.' },
        { id: 15, role: 'skill', skills: [{ name: 'example', index: 2 }] },
        { id: 20, role: 'assistant', text: 'Finished.' },
      ] } });
      return route.fulfill({ json: {} });
    });
    try {
      const before = reads.length;
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      const messages = page.locator('#messages');
      const open = messages.getByRole('button', { name: 'Open instructions for $example' });
      await open.waitFor();
      assert.equal(await messages.locator('.human').count(), 1);
      assert.equal(await messages.getByText('Recorded instructions').count(), 0);
      assert.equal(reads.length, before);
      if (mobile) await open.tap(); else await open.press('Enter');
      const panel = page.locator('#link-panel');
      await panel.getByRole('heading', { name: 'Recorded instructions' }).waitFor();
      assert.equal(await panel.locator('strong').innerText(), 'this original version');
      assert.equal(await messages.getByText('Recorded instructions').count(), 0);
      assert.deepEqual(reads.slice(before), [{ agent: agent.id, thread: agent.thread, message: '15', index: '2' }]);
      if (mobile) await panel.locator('#back-link-panel').tap();
      else await panel.locator('#close-link-panel').click();
      await panel.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement?.classList.contains('history-skill-link'));
      await messages.getByText('Use $example to run the original check.').waitFor();
    } finally { await page.close(); }
  }
});

for (const kind of ['codex', 'antigravity', 'claude', 'trae']) test(`${kind} sign-in stays inside its confirmed job`, {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const previous = process.env.WORKBENCH_TRAEX_LOGIN_HOSTS;
  process.env.WORKBENCH_TRAEX_LOGIN_HOSTS = 'login.example.test';
  t.after(() => {
    if (previous === undefined) delete process.env.WORKBENCH_TRAEX_LOGIN_HOSTS;
    else process.env.WORKBENCH_TRAEX_LOGIN_HOSTS = previous;
  });
  const command = { codex: 'codex', antigravity: 'agy', claude: 'claude', trae: 'traex' }[kind];
  const link = { claude: 'https://claude.ai/oauth/authorize?client_id=test',
    antigravity: 'https://accounts.google.com/oauth/authorize?client_id=test', trae: 'https://login.example.test/device' }[kind];
  const agent = { id: 'login', kind, title: 'Login fixture', chat: true, state: 'idle',
    thread: randomUUID(), chatFeatures: { cliLifecycle: true },
    pane: { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' } };
  const calls = [];
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method !== 'cli-lifecycle') return {};
    calls.push(args.operation);
    if (args.operation === 'inspect') return { command, version: '0.180.0', auth: 'disconnected',
      login: true, capabilities: { transport: 'native' }, ticket: 'fake' };
    if (args.operation === 'login' && args.ticket === 'fake') return { job: 'test' };
    assert.equal(args.job, 'test');
    if (args.operation === 'authorize') assert.equal(args.answer, 'fixture-only');
    if (calls.includes('authorize')) return { phase: 'finished' };
    if (['claude', 'antigravity'].includes(kind)) return { phase: 'authorization', link };
    return args.operation === 'cancel' ? { phase: 'cancelled' } : { phase: 'device', link, code: 'ABCD-1234' };
  });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (['/api/session', '/api/cli-lifecycle'].includes(pathname)) return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent],
    }] } });
    if (pathname === '/api/history') return route.fulfill({ json: { messages: [], before: null } });
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await page.locator('#chat-menu').filter({ visible: true }).first().click();
    await page.getByText('CLI and account', { exact: true }).first().click();
    const overlay = page.locator('#overlay');
    await overlay.getByText(kind === 'codex' ? 'Sign in to Codex' : kind === 'trae' ? 'ByteCloud SSO' : 'Sign in', { exact: true }).click();
    assert.deepEqual(calls, ['inspect']);
    await overlay.getByText('Confirm choice').click();
    if (['antigravity', 'claude'].includes(kind)) {
      const field = overlay.getByPlaceholder('Authorization code');
      await field.fill('fixture-only');
      assert.equal(await overlay.getByRole('link').getAttribute('href'), link);
      await overlay.getByText('Submit code').click();
      await overlay.getByText('Check again').waitFor();
      assert.equal(calls.filter((op) => op === 'authorize').length, 1);
      assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('fixture-only')), false);
      return;
    }
    await overlay.getByText('ABCD-1234').waitFor();
    assert.equal(await overlay.getByRole('link').getAttribute('href'), link || 'https://auth.openai.com/codex/device');
    await overlay.getByText('Cancel', { exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    assert.equal(calls.at(-1), 'cancel');
    assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('ABCD-1234')), false);
  } finally { await page.close(); }
});

for (const mobile of [false, true]) test(`Pi submits a follow-up and stops the same turn on ${mobile ? 'mobile' : 'desktop'}`, {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const agent = { id: 'picker', kind: 'pi', title: 'Picker fixture', chat: true, state: 'working',
    thread: randomUUID(), conversation: 'terminal', chatFeatures: { cliLifecycle: true, interrupt: true },
    pane: { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' } };
  const calls = [];
  const turn = randomUUID();
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'steer-prompt' || method === 'interrupt') calls.push(args);
    return { steered: true, turnId: turn, followUp: args.followUp, localAdmission: true, submittedAt: Date.now() };
  });
  const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 },
    isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (['/api/session', '/api/interrupt', '/api/cli-lifecycle', '/api/steer-prompt'].includes(pathname)) return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true, agents: [agent],
    }] } });
    if (pathname === '/api/chat-settings') return route.fulfill({ json: { inputReady: false, steerReady: true,
      followUpReady: true, steerTurnId: turn, interruptTurnId: turn } });
    if (pathname === '/api/history') return route.fulfill({ json: { messages: [], before: null } });
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    const input = page.locator('#chat-input');
    await input.fill('after this turn');
    const response = page.waitForResponse('**/api/steer-prompt');
    await page.getByRole('button', { name: 'Send after this turn' }).click();
    assert.equal((await response).ok(), true);
    assert.ok(calls[0].followUp);
    assert.equal(calls[0].turnId, turn);
    const stopped = page.waitForResponse('**/api/interrupt');
    await page.locator('#stop-agent').click();
    assert.equal((await stopped).ok(), true);
    assert.equal(calls[1].turnId, turn);
  } finally { await page.close(); }
});

for (const mobile of [false, true]) test(`ACP Chat handles forms, permissions, steering and CLI inspection on ${mobile ? 'mobile' : 'desktop'}`, {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const agent = { id: 'picker', kind: 'antigravity', title: 'Picker fixture', chat: true, state: 'working',
    thread: randomUUID(), conversation: 'terminal', chatFeatures: { cliLifecycle: true, interrupt: true },
    pane: { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' } };
  const calls = [];
  const turn = randomUUID();
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'cli-lifecycle') {
      if (args.operation === 'update') {
        assert.equal(args.ticket, 'fixture-ticket');
        calls.push(args);
        return { job: 'fixture-job' };
      }
      if (args.operation === 'poll') {
        assert.equal(args.job, 'fixture-job');
        return { phase: 'finished' };
      }
      assert.equal(args.operation, 'inspect');
      return { command: 'agy', version: '1.5.29', update: true, ticket: 'fixture-ticket', capabilities: { transport: 'acp', questions: true, steering: true } };
    }
    if (method === 'acp-decision' || method === 'steer-prompt') calls.push(args);
    return { answered: true, steered: true, turnId: turn, submittedAt: Date.now(), localAdmission: true };
  });
  const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 },
    isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (['/api/session', '/api/acp-decision', '/api/cli-lifecycle', '/api/steer-prompt'].includes(pathname)) return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true, agents: [agent],
    }] } });
    if (pathname === '/api/chat-settings') {
      const decision = calls.length === 0
        ? { kind: 'form', key: 'form', turn, title: 'Select input', fields: [
          { type: 'array', label: 'Files', required: true, labels: ['One', 'Two'] }, { type: 'string', label: 'Note' }] }
        : { kind: 'permission', key: 'read', turn, title: 'Read fixture', detail: 'example.txt', options: ['Allow once', 'Deny'] };
      return route.fulfill({ json: calls.length < 2 ? { inputReady: false, inputBlock: 'picker', decision }
        : { inputReady: false, steerReady: true, steerTurnId: turn } });
    }
    if (pathname === '/api/history') return route.fulfill({ json: { messages: [], before: null } });
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    const card = page.locator('#chat-picker');
    await card.waitFor();
    const submit = card.getByText('Submit answers');
    assert.equal(await submit.isDisabled(), true);
    for (const label of ['One', 'Two']) await card.getByText(label, { exact: true }).click();
    await card.getByLabel('Note').fill('both');
    if (process.env.WORKBENCH_STEER_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.WORKBENCH_STEER_SCREENSHOTS, mobile ? 'acp-mobile.png' : 'acp-desktop.png') });
    }
    assert.equal(await card.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    await submit.click();
    await card.getByText('Allow once').click();
    assert.deepEqual(calls[0].answers, [[0, 1], 'both']);
    await card.getByText('Review decision').click();
    assert.equal(calls.length, 1);
    await page.locator('#overlay').getByText('Confirm choice').click();
    await card.waitFor({ state: 'hidden' });
    assert.equal(calls[1].index, 0);
    await page.locator('#chat-input').fill('adjust current turn');
    const response = page.waitForResponse('**/api/steer-prompt');
    await page.getByRole('button', { name: 'Steer current turn' }).click();
    assert.equal((await response).ok(), true);
    assert.equal(calls[2].turnId, turn);
    await page.locator('#chat-menu').filter({ visible: true }).first().click();
    await page.getByText('CLI and account', { exact: true }).first().click();
    await page.locator('#overlay').getByText(/1\.5\.29/).waitFor();
    const overlay = page.locator('#overlay');
    await overlay.getByText('Check and install updates').click();
    await overlay.getByText('Confirm choice').waitFor();
    assert.equal(calls.length, 3);
    await overlay.getByText('Confirm choice').click();
    await overlay.getByText('Check again').waitFor();
    assert.equal(calls[3].operation, 'update');
  } finally { await page.close(); }
});

test('Agent terminal keyboard focus stays in xterm until explicit release', { skip: !playwright, timeout: 20000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const agent = { id: 'focus', kind: 'codex', title: 'Focus fixture', state: 'working', chat: true, thread: randomUUID(),
    pane: { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4', cols: 80, rows: 24 } };
  const packets = [];
  await page.routeWebSocket('**/api/terminal?*', (socket) => {
    socket.send(JSON.stringify({ initial: '', cols: 80, rows: 24, canControl: true }));
    socket.onMessage((message) => {
      const packet = JSON.parse(message);
      packets.push(packet);
      if (packet.type === 'take') socket.send(JSON.stringify({ writable: true, control: 'self' }));
      if (packet.type === 'release') socket.send(JSON.stringify({ writable: false, control: null }));
    });
  });
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture',
    state: 'online', snapshotAvailable: true, agents: [agent] }] } }));
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await page.locator('#chat-header-terminal').click();
    await page.locator('.side-terminal .xterm-helper-textarea:focus').waitFor({ state: 'attached' });
    for (const key of ['ArrowDown', 'Escape', 'Tab']) await page.keyboard.press(key);
    await t.waitFor(() => assert.ok(packets.filter((p) => p.type === 'input').length >= 3));
    await page.keyboard.press('Control+Shift+F6');
    await t.waitFor(() => assert.ok(packets.some((p) => p.type === 'release')));
    assert.equal(await page.locator('#link-panel [role="tab"]:focus').count(), 1);
  } finally { await page.close(); }
});

test('Codex question yields to a new chat message without submitting the selected answer', {
  skip: !playwright, timeout: 20000,
}, async (t) => {
  const agent = { id: 'question', kind: 'codex', title: 'Question fixture', state: 'blocked', chat: true,
    thread: randomUUID(), pane: { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4' } };
  const calls = [];
  let ticket = 1;
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'choose-picker') calls.push([args.action, args.issued]);
    if (method === 'prompt') calls.push(args.text);
    return { changed: true, after: 0 };
  });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true, agents: [agent],
    }] } });
    if (pathname === '/api/chat-settings') return route.fulfill({ json: calls.length ? { inputReady: true }
      : { inputReady: false, inputBlock: 'picker', picker: { kind: 'choice', canCompose: true, prompt: 'Choose?',
        selected: 0, options: ['One', 'Two', 'Other'], key: 'q', issued: ticket } } });
    if (pathname === '/api/history') return route.fulfill({ json: { messages: [] } });
    return route.continue();
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await page.locator('#chat-picker').getByText('Confirm · One').waitFor();
    ticket = 2;
    await page.locator('#chat-input').fill('Another message');
    await page.locator('#send').click();
    await t.waitFor(() => assert.deepEqual(calls, [['main-prompt', 2], 'Another message']));
  } finally { await page.close(); }
});

test('TraeX picker releases its own terminal input before confirming and preserves drafts', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const pane = { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4', cols: 80, rows: 24 };
  const agent = { id: 'trae-picker', kind: 'trae', title: 'TraeX fixture', state: 'blocked', chat: true,
    conversation: 'terminal', pane, thread: randomUUID() };
  const calls = [];
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'open') return { watch: 1, initial: '', seq: 0, rows: pane.rows, cols: pane.cols };
    if (method === 'read') return { seq: args.after };
    if (method === 'choose-picker') calls.push(args);
    return { changed: true };
  });
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true, agents: [agent],
    }] } });
    if (pathname === '/api/chat-settings') return route.fulfill({ json: calls.length ? { inputReady: true }
      : { inputReady: false, inputBlock: 'picker', picker: { kind: 'choice', cwd: '/work', context: '请选择？',
        selected: 0, options: ['允许', '拒绝', 'Other'], key: 'v1', issued: 5 } } });
    if (pathname === '/api/history') return route.fulfill({ json: { messages: [] } });
    return route.continue();
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await openAgentTerminal(page);
    const enable = previewActions(page).getByRole('button', { name: 'Enable input', exact: true });
    await previewActions(page).getByRole('button', { name: /^(Enable|Release) input$/ }).waitFor();
    if (await enable.isVisible()) await enable.click();
    await previewActions(page).getByRole('button', { name: 'Release input' }).waitFor();
    const draft = page.locator('#link-panel .side-terminal [data-terminal-form] input');
    await draft.fill('unsent text');
    const response = page.waitForResponse((r) => r.url().endsWith('/api/choose-picker'));
    await page.locator('#chat-picker').getByText('Confirm · 允许').click();
    assert.equal((await response).status(), 200);
    assert.deepEqual(calls.map((args) => args.action), ['confirm']);
    await previewActions(page).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
    assert.equal(await draft.inputValue(), 'unsent text');
  } finally { await page.close(); }
});

for (const mobile of [false, true]) test(`Chat handles a directory decision and numbered choices on ${mobile ? 'mobile' : 'desktop'}`, {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const agent = { id: 'picker', kind: 'codex', title: 'Picker fixture', chat: true, state: 'blocked', thread: null,
    pane: { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' } };
  const calls = [];
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'choose-picker') calls.push(args);
    return { changed: true };
  });
  const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 },
    isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (['/api/session', '/api/choose-picker'].includes(pathname)) return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true, agents: [agent],
    }] } });
    if (pathname === '/api/chat-settings') {
      if (calls.length === 1) return route.fulfill({ json: { inputReady: true,
        picker: { kind: 'queued-question', count: 2, options: [], issued: 5, key: 'v1' } } });
      const picker = calls.length === 0
        ? { kind: 'trust', cwd: '/work/example', prompt: '/work/example', context: 'Trust this directory?\n/work/example\n› 1. Yes\n  2. No', selected: 0, options: ['Yes', 'No'] }
        : { kind: 'choice', cwd: '/work/example', context: 'Which file?\n1. One\n2. Two', selected: calls.length - 2, options: ['One', 'Two'] };
      return route.fulfill({ json: calls.length >= 4 ? { inputReady: true }
        : { inputReady: false, inputBlock: 'picker', picker: { ...picker, issued: 5, key: 'v' + calls.length } } });
    }
    if (pathname === '/api/history') return route.fulfill({ json: { messages: [], before: null } });
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    const card = page.locator('#chat-picker');
    await card.waitFor();
    assert.equal(await page.locator('#send').isDisabled(), true);
    assert.equal(await card.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    if (process.env.WORKBENCH_STEER_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.WORKBENCH_STEER_SCREENSHOTS, mobile ? 'trust-mobile.png' : 'trust-desktop.png') });
    }
    await card.getByText('Confirm · Yes').click();
    await page.locator('#overlay').getByText('/work/example').waitFor();
    assert.equal(calls.length, 0);
    await page.locator('#overlay').getByText('Confirm choice').click();
    await card.getByText('Pending questions · 2').waitFor();
    assert.equal(calls.length, 1);
    await card.getByRole('button', { name: 'Review questions' }).click();
    await card.getByText('Confirm · One').waitFor();
    await card.getByRole('button', { name: 'Two', exact: true }).click();
    await card.getByText('Confirm · Two').click();
    await card.waitFor({ state: 'hidden' });
    assert.deepEqual(calls.map(({ key, action }) => [key, action]), [['v0', 'confirm'], ['v1', 'open-question'], ['v2', 'select'], ['v3', 'confirm']]);
    assert.ok(calls.every(({ thread, pane }) => thread === null && pane === agent.pane.key));
  } finally { await page.close(); }
});

for (const kind of ['trae', 'codex']) for (const mobile of [false, true]) test(`${kind} steers only the active turn on ${mobile ? 'mobile' : 'desktop'}`, {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const pane = { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' };
  const agent = { id: 'trae-runtime', kind, title: 'Native steering fixture', chat: true, conversation: 'terminal',
    chatFeatures: { interrupt: true }, thread: randomUUID(), pane };
  const turn = { id: randomUUID(), state: 'running', offset: 10 };
  const calls = [];
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method.endsWith('prompt')) calls.push({ method, args });
    return { steered: true, turnId: turn.id, submittedAt: Date.now() };
  });
  const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 },
    isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (['/api/session', '/api/steer-prompt', '/api/interrupt', '/api/queue-prompt', '/api/prompt'].includes(path)) return route.continue();
    if (path === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true,
      agents: [{ ...agent, state: turn.state === 'running' ? 'working' : 'done' }],
    }] } });
    if (path === '/api/history') {
      const row = (id) => ({ id, role: 'assistant', text: 'history row ' + id });
      const batch = !calls.length ? { messages: [row(2)], before: null }
        : url.searchParams.has('before') ? { messages: [row(2), row(4)], before: null }
        : { messages: [row(6)], before: 6 };
      return route.fulfill({ json: { ...batch, turn } });
    }
    if (path === '/api/chat-settings') return route.fulfill({ json: { inputReady: true, interruptReady: true, steerReady: true, queueReady: true,
      ...(kind === 'codex' && turn.state === 'running' && { picker: { kind: 'queued-question', count: 1, options: [], issued: 5, key: 'queued' } }) } });
    return route.fulfill({ json: {} });
  });
  const input = page.locator('#chat-input');
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await page.getByText('history row 2', { exact: true }).waitFor();
    if (kind === 'codex') await page.locator('#chat-picker').getByText('Pending questions · 1').waitFor();
    await input.fill('adjust current turn');
    const send = page.getByRole('button', { name: 'Steer current turn' });
    await send.waitFor();
    assert.equal(await send.evaluate((el) => el.getBoundingClientRect().right <= innerWidth), true);
    if (process.env.WORKBENCH_STEER_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.WORKBENCH_STEER_SCREENSHOTS, kind + (mobile ? '-mobile.png' : '-desktop.png')) });
    }
    const response = page.waitForResponse('**/api/steer-prompt');
    if (mobile) await send.tap();
    else await input.press('Enter');
    assert.equal((await response).ok(), true);
    assert.deepEqual(calls.map(({ method }) => method), ['steer-prompt']);
    assert.equal(calls[0].args.turnId, turn.id);
    assert.equal(calls[0].args.thread, agent.thread);
    assert.equal(calls[0].args.text, 'adjust current turn');
    assert.equal(calls[0].args.settings, undefined);
    await page.getByText('history row 6', { exact: true }).waitFor();
    for (const id of [2, 4, 6]) assert.equal(await page.getByText('history row ' + id, { exact: true }).count(), 1);
  } finally { await page.close(); }
});

for (const mobile of [false, true]) test(`TraeX keeps Stop and safely queues or resends a draft on ${mobile ? 'mobile' : 'desktop'}`, {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const pane = { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' };
  const agent = { id: 'trae-runtime', kind: 'trae', title: 'Trae runtime fixture', chat: true, conversation: 'terminal',
    chatFeatures: { interrupt: true }, thread: randomUUID(), pane };
  let turn = { id: randomUUID(), state: 'running', offset: 10 };
  let interruptReady = false;
  let queueReady = true;
  let queueFailure = 'trae_queue_unconfirmed';
  let queuedHistory = [];
  let stopFailure = true;
  let terminalDraft = false;
  const queues = [];
  const stops = [];
  const sends = [];
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'queue-prompt') {
      queues.push(args);
      if (queueFailure) throw new Failure(503, 'Queue was not confirmed', queueFailure);
      return { queued: true, submittedAt: Date.now() };
    }
    if (method === 'interrupt') {
      stops.push(args);
      if (stopFailure) throw new Failure(409, 'Check the Agent terminal before stopping', 'trae_stop_unavailable');
      const interrupted = turn;
      turn = { ...turn, state: 'stopped', offset: turn.offset + 1 };
      terminalDraft = mobile;
      return { turn: interrupted };
    }
    if (method === 'prompt') {
      sends.push(args);
      return { submittedAt: Date.now() };
    }
    return {};
  });
  const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 },
    isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (['/api/session', '/api/interrupt', '/api/queue-prompt', '/api/prompt'].includes(path)) return route.continue();
    if (path === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true,
      agents: [{ ...agent, state: turn.state === 'running' ? 'working' : 'done' }],
    }] } });
    if (path === '/api/history') return route.fulfill({ json: { messages: queuedHistory, before: null, turn } });
    if (path === '/api/chat-settings') return route.fulfill({ json: { inputReady: !terminalDraft, interruptReady, queueReady, terminalDraft } });
    return route.fulfill({ json: {} });
  });
  const input = page.locator('#chat-input');
  const stop = page.locator('#stop-agent');
  const send = page.locator('#send');
  const click = (button) => mobile ? button.tap() : button.click();
  const open = async () => {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
  };
  try {
    await open();
    await stop.waitFor();
    assert.equal(await send.isVisible(), false);
    await input.fill('Queue me once');
    await page.locator('#send:enabled').waitFor();
    assert.equal(await send.getAttribute('aria-label'), 'Queue for the next turn');
    assert.equal(await stop.isEnabled(), false);
    await click(send);
    await page.locator('#notification-title').getByText('Queue unconfirmed', { exact: true }).waitFor();
    await page.locator('#notification-reason').getByText(/Queue was not confirmed/).waitFor();
    assert.equal(await input.inputValue(), 'Queue me once');

    turn = { ...turn, state: 'finished', offset: 11 };
    queueReady = false;
    await open();
    await page.locator('#send:enabled').waitFor();
    queueFailure = '';
    const toast = page.locator('#toast[data-issue]');
    await toast.locator('#notification-reason').getByText(/Queue was not confirmed/).waitFor();
    assert.equal(await toast.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
    await click(send);
    assert.equal(queues.length, 1);
    assert.deepEqual(sends, []);
    queuedHistory = [{ id: 11, role: 'user', text: 'Queue me once', time: new Date().toISOString() }];
    await click(toast.getByRole('button', { name: 'Check history', exact: true }));
    await toast.waitFor({ state: 'hidden' });
    assert.equal(await input.inputValue(), '');
    assert.equal(queues[0].queueTurnId, turn.id);
    assert.equal(sends.length, 0);

    turn = { id: randomUUID(), state: 'running', offset: 18 };
    interruptReady = true;
    await open();
    await page.locator('#stop-agent:enabled').waitFor();
    await input.fill('Continue after Stop');
    assert.equal(await send.isDisabled(), true);
    await page.getByText('Wait for this TraeX turn to finish, or stop it to send your draft.').waitFor();
    await click(stop);
    await page.locator('#notification-title').getByText('Check the Agent terminal before stopping', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), 'Continue after Stop');
    assert.equal(await send.isDisabled(), true);
    stopFailure = false;
    await click(stop);
    if (mobile) {
      await page.getByText('TraeX has a draft in Terminal. Save or clear it there, then send your chat draft.').waitFor();
      assert.equal(await page.locator('#chat-open-terminal').isVisible(), true);
      assert.equal(await send.isDisabled(), true);
      terminalDraft = false;
    }
    await page.locator('#send:enabled').waitFor();
    assert.equal(await input.inputValue(), 'Continue after Stop');
    assert.deepEqual(stops.map(({ turnId }) => turnId), [turn.id, turn.id]);
    assert.ok(stops.every(({ thread, pane: key }) => thread === agent.thread && key === pane.key));
    await click(send);
    await page.locator('#outgoing-messages [data-delivery-state="sent"]').waitFor();
    assert.deepEqual(sends.map(({ text }) => text), ['Continue after Stop']);

    turn = { id: randomUUID(), state: 'running', offset: 24 };
    interruptReady = false;
    await open();
    await input.fill('Keep while terminal has focus');
    await page.getByText('Wait for this TraeX turn to finish, or check its input in Terminal. Your draft is saved.').waitFor();
    assert.equal(await stop.isDisabled(), true);
    assert.equal(await send.isDisabled(), true);
    assert.equal(stops.length, 2);
  } finally { await page.close(); }
});

test('old send previews stay out of a chat whose latest page only has replies and cards', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = { id: 'receipt-history', kind: 'codex', title: 'Delivery history', state: 'idle', chat: true,
    thread: randomUUID(), pane: { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4' } };
  const key = 'local/thread/' + agent.thread;
  const startedAt = Date.parse('2026-01-01T12:00:00Z');
  const stored = [
    { text: 'Old delivered prompt', after: 20 },
    { text: 'Old receipt without an offset', after: null },
    { text: 'Recently delivered prompt', after: 300 },
    { text: 'Unsent draft with a failed request', after: 30, state: 'failed' },
    { text: 'Still in the native queue', after: 40, queued: true },
  ].map(({ text, ...receipt }) => {
    const id = randomUUID();
    return { name: 'workbench-chat-v1/delivery/' + id,
      value: JSON.stringify({ id, key, text, match: text, startedAt, state: 'sent', ...receipt }) };
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
    serviceWorkers: 'block', storageState: { cookies: [], origins: [{ origin, localStorage: stored }] } });
  const latestRequested = Promise.withResolvers();
  const latestReady = Promise.withResolvers();
  const olderReady = Promise.withResolvers();
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/session') return route.continue();
    if (url.pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent],
    }] } });
    if (url.pathname !== '/api/history') return route.fulfill({ json: {} });
    if (url.searchParams.has('before')) {
      await olderReady.promise;
      return route.fulfill({ json: { before: null, messages: [
        { id: 22, role: 'user', text: 'Old delivered prompt', time: '2026-01-01T12:00:01Z' },
        { id: 24, role: 'user', text: 'Old receipt without an offset', time: '2026-01-01T12:00:02Z' },
      ] } });
    }
    latestRequested.resolve();
    await latestReady.promise;
    return route.fulfill({ json: { before: 200, messages: [
      { id: 200, role: 'assistant', text: 'Reply from recent history.\n\n'.repeat(22), time: '2026-01-02T12:00:00Z' },
      { id: 230, role: 'workbench', text: 'Recent task report', workbench: { kind: 'report', title: 'Executor' } },
    ] } });
  });
  const outgoing = page.locator('#outgoing-messages');
  const sentTexts = async () => (await outgoing.locator('[data-delivery-state="sent"] .message-content')
    .allTextContents()).map((text) => text.trim());
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await latestRequested.promise;
    const whileLoading = await sentTexts();
    await outgoing.getByText('Unsent draft with a failed request', { exact: true }).waitFor();
    await outgoing.getByText('Still in the native queue', { exact: true }).waitFor();

    latestReady.resolve();
    await page.locator('#messages').getByText('Recent task report', { exact: true }).waitFor();
    assert.deepEqual(await sentTexts(), ['Recently delivered prompt']);
    assert.deepEqual(whileLoading, []);
    assert.equal(await page.locator('#toast').getByRole('button', { name: 'Retry', exact: true }).count(), 1);

    olderReady.resolve();
    await page.locator('#history').evaluate((node) => { node.scrollTop = 0; });
    await page.locator('#messages').getByText('Old delivered prompt', { exact: true }).waitFor();
    assert.equal(await page.getByText('Old delivered prompt', { exact: true }).count(), 1);
    assert.equal(await page.getByText('Old receipt without an offset', { exact: true }).count(), 1);
    assert.deepEqual(await sentTexts(), ['Recently delivered prompt']);
  } finally {
    latestReady.resolve();
    olderReady.resolve();
    await page.close();
  }
});

test('a working Codex conversation shows and dismisses tmux command output without losing its draft', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(7000);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5', inMode: true, terminalMode: 'view-mode' };
  const agent = { id: 'codex-tmux-output', kind: 'codex', title: 'tmux output fixture',
    state: 'working', chat: true, thread: '01944000-1111-7777-aaaa-555555555555', pane };
  const writes = [];
  const exits = [];
  const output = "'exit 7' returned 7";
  await page.routeWebSocket('**/api/terminal?*', (socket) => {
    assert.equal(new URL(socket.url()).searchParams.get('pane'), pane.key);
    socket.send(JSON.stringify({ initial: Buffer.from(output).toString('base64'), cols: 80, rows: 24, writable: true }));
  });
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session') return route.continue();
    if (path === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true, agents: [agent],
    }] } });
    if (path === '/api/history') return route.fulfill({ json: { messages: [], before: null } });
    if (path === '/api/chat-settings') return route.fulfill({ json: { inputReady: !pane.inMode } });
    if (path === '/api/terminal-mode') {
      exits.push(route.request().postDataJSON());
      pane.inMode = false;
      delete pane.terminalMode;
      return route.fulfill({ json: {} });
    }
    if (path === '/api/prompt') {
      writes.push(route.request().postDataJSON().text);
      return route.fulfill({ json: { submittedAt: Date.now() } });
    }
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await page.locator('#chat-status').getByText('Working', { exact: true }).waitFor();
    await page.locator('#chat-blocked-message').getByText(/tmux is showing command output/).waitFor();
    const input = page.locator('#chat-input');
    await input.fill('Send after dismissing tmux output');
    assert.equal(await page.locator('#send').isDisabled(), true);
    assert.equal(await page.locator('#stop-agent').isVisible(), false);
    await input.press('Enter');
    assert.deepEqual(writes, []);

    await page.locator('#chat-open-terminal').click();
    await page.locator('#link-panel .side-terminal').waitFor();
    await page.locator('#link-panel .xterm-rows').getByText(output, { exact: true }).waitFor();
    await page.locator('#close-link-panel:visible, #back-link-panel:visible').click();
    await page.locator('#chat-exit-mode').click();
    assert.deepEqual(exits, [{ node: 'local', pane: pane.key, mode: 'view-mode' }]);
    await page.locator('#chat-blocked').waitFor({ state: 'hidden' });
    assert.equal(await input.inputValue(), 'Send after dismissing tmux output');
    await page.locator('#send').click();
    await page.locator('#outgoing-messages [data-delivery-state="sent"]').waitFor();
    assert.deepEqual(writes, ['Send after dismissing tmux output']);
  } finally { await page.close(); }
});

for (const mobile of [false, true]) test(`chat send protects terminal input and keeps the queued permission on ${mobile ? 'mobile' : 'desktop'}`, {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const pane = { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4', cols: 80, rows: 24 };
  const agent = { id: 'agy-fixture', kind: 'antigravity', title: 'AGY fixture', state: 'done', chat: true,
    conversation: 'terminal', chatFeatures: { permission: true }, pane, thread: randomUUID() };
  const target = { node: 'local', agent: agent.id, pane: pane.key, thread: agent.thread };
  const profiles = [{ id: 'default', mode: 'default', label: 'Provider default' }, { id: 'plan', mode: 'plan', label: 'Plan' }];
  const inputStarted = Promise.withResolvers();
  const inputFinished = Promise.withResolvers();
  const firstTerminalClosed = Promise.withResolvers();
  const chatStarted = Promise.withResolvers();
  const chatFinished = Promise.withResolvers();
  const delivered = [];
  const terminalWrites = [];
  let watch = 0;
  const { origin, browser } = await fixture(t, async (method, args) => {
    if (method === 'open') return { watch: ++watch, initial: '', seq: 0, rows: pane.rows, cols: pane.cols };
    if (method === 'read') return { seq: args.after };
    if (method === 'close' && args.watch === 1) firstTerminalClosed.resolve();
    if (method === 'input') {
      terminalWrites.push(args);
      inputStarted.resolve(args);
      await inputFinished.promise;
    }
    if (method === 'change-chat-permission') {
      chatStarted.resolve(args);
      await chatFinished.promise;
    }
    if (method === 'prompt') {
      delivered.push(args);
      return { submittedAt: Date.now(), settingsApplied: true };
    }
    return {};
  });
  const page = await browser.newPage({ serviceWorkers: 'block', isMobile: mobile, hasTouch: true,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
  page.setDefaultTimeout(4500);
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() === 'GET') {
      if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture',
        state: 'online', snapshotAvailable: true, chatInputReadiness: true, agents: [agent] }] } });
      if (pathname === '/api/chat-settings') return route.fulfill({ json: { settingsReady: false, inputReady: true, permission: profiles[0] } });
      if (pathname === '/api/chat-capabilities') return route.fulfill({ json: { profiles } });
      if (pathname === '/api/history') return route.fulfill({ json: { messages: [] } });
    }
    return route.continue();
  });
  const terminal = page.locator('#link-panel .side-terminal');
  const terminalDraft = terminal.locator('[data-terminal-form] input');
  const error = page.locator('#notification-reason');
  const nextTurn = page.getByText('Next turn', { exact: true });
  const promptRequests = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/prompt') promptRequests.push(request.postDataJSON());
  });
  const sent = (count) => page.waitForFunction((count) =>
    document.querySelectorAll('#outgoing-messages [data-delivery-state="sent"]').length === count, count);
  const retry = () => page.getByRole('button', { name: 'Retry', exact: true }).click();
  async function queuePermission() {
    await page.locator('#chat-permission').click();
    const form = page.locator('#sheet-body form');
    await form.locator('.picker-button').click();
    await page.locator('#picker-options').getByRole('button', { name: 'Plan', exact: true }).click();
    await form.locator('button[type="submit"]').click();
    await page.locator('#chat-permission.next-setting').waitFor();
    assert.equal(await nextTurn.isVisible(), false);
  }
  let other;
  async function socketReply(socket, packet) {
    const reply = once(socket, 'message', { signal: AbortSignal.timeout(4500) });
    if (packet) socket.send(JSON.stringify(packet));
    return JSON.parse((await reply)[0]);
  }
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await queuePermission();
    await openAgentTerminal(page);
    await previewActions(page).getByRole('button', { name: 'Release input' }).waitFor();
    await terminal.locator('[data-key="Esc"]').click();
    assert.deepEqual(await inputStarted.promise, { watch: 1, data: '\x1b', bracketed: false, submit: false });
    await terminalDraft.fill('Unsent terminal text');
    if (mobile) await page.locator('#back-link-panel').click();
    await page.locator('#chat-input').fill('Send with queued permission');
    await page.locator('#send').click();
    if (mobile) {
      await error.filter({ hasText: /Terminal input is still finishing/ }).waitFor();
      assert.equal(await nextTurn.isVisible(), false);
      await page.locator('#chat-permission.next-setting').waitFor();
      inputFinished.resolve();
      await firstTerminalClosed.promise;
      await retry();
    } else {
      await previewActions(page).getByRole('button', { name: 'Releasing input…' }).waitFor();
      assert.deepEqual(promptRequests, []);
      inputFinished.resolve();
    }
    await sent(1);
    assert.equal(delivered.length, 1);
    assert.deepEqual(delivered[0], { ...target, protocolVersion: 1, requestId: promptRequests[0].requestId,
      text: 'Send with queued permission', settings: { permission: 'plan' } });
    assert.deepEqual(promptRequests, Array(mobile ? 2 : 1).fill(delivered[0]));
    if (mobile) {
      await openAgentTerminal(page);
      await previewActions(page).getByRole('button', { name: 'Release input' }).waitFor();
      await terminalDraft.waitFor();
    }
    assert.equal(await terminalDraft.inputValue(), 'Unsent terminal text');
    if (mobile) await page.locator('#back-link-panel').click();

    other = new WebSocket(origin.replace('http:', 'ws:') + '/api/terminal?pane=' + pane.key, { origin });
    await socketReply(other);
    assert.deepEqual(await socketReply(other, { type: 'take' }), { writable: true });
    await queuePermission();
    await page.locator('#chat-input').fill('Keep the same request on retry');
    await page.locator('#send').click();
    await error.filter({ hasText: /Release it in that terminal, then retry/ }).waitFor();
    assert.equal(await nextTurn.isVisible(), false);
    await page.locator('#chat-permission.next-setting').waitFor();
    assert.equal(await page.locator('#chat-input').inputValue(), 'Keep the same request on retry');
    assert.equal(delivered.length, 1);
    // A browser using the same loopback login must not release this socket's input.
    other.send(JSON.stringify({ type: 'input', data: 'Other client still owns input' }));
    assert.deepEqual(await socketReply(other, { type: 'release' }), { writable: false });
    assert.equal(terminalWrites.at(-1).data, 'Other client still owns input');
    assert.notEqual(terminalWrites.at(-1).watch, 1);

    const inFlight = page.evaluate((body) => fetch('/api/chat-permission', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((response) => response.status),
    { ...target, permission: 'default' });
    await chatStarted.promise;
    await retry();
    await error.filter({ hasText: /Another chat operation is still running/ }).waitFor();
    assert.equal(delivered.length, 1);
    const newerThread = await page.evaluate(async (body) => {
      const response = await fetch('/api/prompt', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body) });
      return { status: response.status, code: (await response.json()).code };
    }, { ...target, thread: randomUUID(), text: 'Different thread in the same pane', requestId: randomUUID() });
    assert.deepEqual(newerThread, { status: 409, code: 'chat_operation_busy' });
    assert.match((await socketReply(other, { type: 'take' })).error, /Another chat operation is still running/);
    chatFinished.resolve();
    assert.equal(await inFlight, 200);
    await retry();
    await sent(2);
    assert.equal(delivered.length, 2);
    assert.deepEqual(promptRequests.filter(({ text }) => text === delivered[1].text), Array(3).fill(delivered[1]));
    assert.equal(delivered[1].settings.permission, 'plan');
    assert.equal(await nextTurn.isVisible(), false);
  } finally {
    inputFinished.resolve();
    chatFinished.resolve();
    other?.terminate();
    await page.close();
  }
});

test('conversation settings follow provider capabilities and use the same controls', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const agent = { id: 'fixture', kind: 'fixture-cli', title: 'Provider settings', state: 'idle', chat: true,
    conversation: 'terminal', chatFeatures: { model: true, permission: true, speed: true },
    pane: { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' } };
  const models = [{ id: 'example', label: 'Example', efforts: ['standard', 'max'],
    defaultEffort: 'standard', effortLabelKey: 'modelMode', loadPercent: 156 },
  { id: 'another', label: 'Another', efforts: [], loadPercent: 0 }, { id: 'fallback', label: 'Fallback', efforts: [] }];
  const profiles = [{ id: 'default', mode: 'default', labelKey: 'permission_providerDefault' },
    { id: 'plan', mode: 'plan', labelKey: 'permission_plan' }];
  const status = { inputReady: true, model: 'example', label: 'Example', effort: 'standard',
    permission: profiles[0], speedModes: ['standard', 'fast'], speed: 'standard' };
  const writes = [];
  let catalogReads = 0;
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true, agents: [agent],
    }] } });
    if (request.method() === 'POST') {
      const body = request.postDataJSON();
      writes.push([pathname, body.effort || body.permission || body.action]);
      if (pathname === '/api/chat-settings') { status.effort = body.effort; return route.fulfill({ json: { model: body.model, effort: body.effort } }); }
      if (pathname === '/api/chat-permission') status.permission = profiles[1];
      if (pathname === '/api/chat-speed') { status.speed = 'fast'; return route.fulfill({ json: { model: 'example', speed: 'fast' } }); }
      return route.fulfill({ json: {} });
    }
    if (pathname === '/api/chat-settings') {
      if (searchParams.has('summary')) return route.fulfill({ json: status });
      if (++catalogReads === 1) return route.fulfill({ json: { ...status, models: [] } });
      if (catalogReads === 2) return route.fulfill({ status: 502, json: { error: 'Model probe timed out.' } });
      return route.fulfill({ json: { ...status, models } });
    }
    if (pathname === '/api/chat-capabilities') return route.fulfill({ json: { profiles } });
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await page.locator('#chat-settings').click();
    const form = page.locator('#sheet-body');
    await form.getByText('Model options are unavailable in this conversation.').waitFor();
    await form.getByRole('button', { name: 'Retry', exact: true }).click();
    await form.getByText('Model probe timed out.').waitFor();
    await form.getByRole('button', { name: 'Retry', exact: true }).click();
    await form.getByRole('button', { name: 'Model · example', exact: true }).click();
    const picker = page.locator('#picker-options');
    await picker.getByRole('button', { name: 'another Load 0%', exact: true }).waitFor();
    await picker.getByRole('button', { name: 'fallback', exact: true }).waitFor();
    await picker.getByRole('button', { name: 'example Load 156%', exact: true }).click();
    await form.getByRole('button', { name: 'Context mode · standard' }).click();
    await page.locator('#picker-options').getByRole('button', { name: 'max', exact: true }).click();
    await assertSheetAction(form.getByRole('button', { name: 'Apply', exact: true }), 34);
    await form.getByRole('button', { name: 'Apply', exact: true }).click();
    await page.locator('#chat-settings-label').getByText('example · max', { exact: true }).waitFor();
    await page.locator('#chat-permission').click();
    await form.getByRole('button', { name: 'Permissions · Provider default' }).click();
    await page.locator('#picker-options').getByRole('button', { name: 'Plan', exact: true }).click();
    await assertSheetAction(form.getByRole('button', { name: 'Apply', exact: true }), 34);
    await form.getByRole('button', { name: 'Apply', exact: true }).click();
    await page.locator('#chat-permission-label').getByText('Plan', { exact: true }).waitFor();
    const speed = page.locator('#chat-speed');
    assert.equal(await speed.getAttribute('aria-keyshortcuts'), null);
    await speed.press('Shift+Enter');
    await page.locator('#chat-settings-label').getByText('example · max · fast', { exact: true }).waitFor();
    assert.deepEqual(writes, [['/api/chat-settings', 'max'], ['/api/chat-permission', 'plan'], ['/api/chat-speed', 'toggle']]);
  } finally { await page.close(); }
});

for (const mobile of [false, true]) test(`AGY Stop keeps legacy ACP and guards newer turns on ${mobile ? 'mobile' : 'desktop'}`, {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const pane = { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' };
  const agent = { id: 'agy-stop', kind: 'antigravity', title: 'AGY Stop fixture', chat: true, conversation: 'terminal',
    chatFeatures: { interrupt: true }, thread: randomUUID(), pane };
  const stopped = [];
  const prompts = [];
  let state;
  let turn;
  let result;
  let features;
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'interrupt') {
      stopped.push(args);
      assert.equal(args.turnId, turn);
      if (turn === undefined) {
        state = 'idle';
        return {};
      }
      turn = null;
      if (state === 'blocked') return { accepted: true };
      state = 'idle';
      return { interruptResult: { id: args.turnId, state: 'cancelled' } };
    }
    if (method === 'prompt') {
      prompts.push(args);
      return { submittedAt: Date.now() };
    }
    return {};
  });
  const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1200, height: 844 },
    isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (['/api/session', '/api/interrupt', '/api/prompt'].includes(path)) return route.continue();
    if (path === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true,
      agents: [{ ...agent, state, chatFeatures: features }],
    }] } });
    if (path === '/api/chat-settings') return route.fulfill({ json: {
      inputReady: state === 'idle', interruptTurnId: turn, interruptResult: result,
    } });
    if (path === '/api/history') return route.fulfill({ json: { messages: [], before: null } });
    return route.fulfill({ json: {} });
  });
  const click = (button) => mobile ? button.tap() : button.click();
  const input = page.locator('#chat-input');
  const send = page.locator('#send');
  const open = async () => {
    await page.goto(origin + '/agents');
    const settings = page.waitForResponse((response) => response.url().includes('/api/chat-settings'));
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await settings;
  };
  try {
    // The pre-Stop native connector advertised no Stop even when working.
    features = { interrupt: false };
    state = 'working';
    await open();
    assert.equal(await page.locator('#stop-agent').isVisible(), false);
    for (const kind of ['legacy ACP', 'native', 'managed ACP']) {
      const legacy = kind === 'legacy ACP';
      const managed = kind === 'managed ACP';
      features = { interrupt: true, ...(!legacy && { interruptRequiresTurn: true }) };
      const id = legacy ? undefined : managed ? randomUUID() : 'a'.repeat(64);
      turn = legacy ? undefined : null;
      state = managed ? 'blocked' : 'working';
      result = { id: randomUUID(), state: 'cancelled' };
      await open();
      if (!legacy) {
        assert.equal(await page.locator('#stop-agent').isVisible(), false);
        turn = id;
      }
      const stop = page.locator('#stop-agent:enabled');
      await stop.waitFor();
      const draft = kind + ' follow-up draft';
      await input.fill(draft);
      assert.equal(await send.isDisabled(), true);
      if (!legacy) await page.locator('#notification-title').evaluate((title) => {
        window.sawStopped = false;
        const observer = new MutationObserver(() => {
          if (title.textContent !== 'Stopped' || title.closest('#toast').hidden) return;
          window.sawStopped = true;
          observer.disconnect();
        });
        observer.observe(title, { childList: true, characterData: true, subtree: true });
      });
      const interrupted = page.waitForResponse((response) => response.url().endsWith('/api/interrupt'));
      await click(stop);
      assert.equal((await interrupted).status(), 200);
      if (managed) {
        await page.locator('#chat-status').getByText('Stopping…', { exact: true }).waitFor();
        assert.equal(await stop.isVisible(), false);
        assert.equal(await send.isDisabled(), true);
        assert.equal(await input.inputValue(), draft);
        result = { id, state: 'cancelled' };
        state = 'idle';
      }
      if (!legacy) await page.waitForFunction(() => window.sawStopped);
      await page.locator('#send:enabled').waitFor();
      assert.equal(await input.inputValue(), draft);
      const sent = page.waitForResponse((response) => response.url().endsWith('/api/prompt'));
      await click(send);
      assert.equal((await sent).status(), 200);
      const request = stopped.at(-1);
      assert.deepEqual([request.agent, request.thread, request.pane, request.turnId], [agent.id, agent.thread, pane.key, id]);
      assert.equal(prompts.at(-1).text, draft);
    }
    assert.equal(stopped.length, 3);
    assert.equal(prompts.length, 3);
  } finally { await page.close(); }
});

test('AGY queues model and permission choices during a turn and sends them with the next prompt', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const agent = { id: 'agy-fixture', kind: 'antigravity', title: 'Running AGY', chat: true, conversation: 'terminal',
    thread: '01944000-1111-7777-aaaa-555555555555',
    chatFeatures: { model: true, permission: true },
    pane: { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' } };
  const models = [{ id: 'neon', label: 'Neon', efforts: [] }, { id: 'carbon', label: 'Carbon', efforts: [] }];
  const profiles = [{ id: 'auto', mode: 'auto', labelKey: 'permission_autoShort' },
    { id: 'plan', mode: 'plan', labelKey: 'permission_plan' }];
  let state = 'unknown';
  let selected = { model: 'neon', permission: profiles[0] };
  const posts = [];
  const initialize = Promise.withResolvers();
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatInputReadiness: true, agents: [{ ...agent, state }],
    }] } });
    if (pathname === '/api/chat-settings' && request.method() === 'GET') {
      const opening = state === 'unknown';
      if (opening) initialize.resolve();
      return route.fulfill({ json: { ...selected, inputReady: ['idle', 'done'].includes(state), settingsReady: ['idle', 'done'].includes(state),
        ...(opening && { modelWritable: false, permissionWritable: false }),
        ...(!searchParams.has('summary') && { models, modelScope: 'native-default' }) } });
    }
    if (pathname === '/api/chat-capabilities') return route.fulfill({ json: { profiles } });
    if (pathname === '/api/history') return route.fulfill({ json: { messages: [] } });
    if (request.method() === 'POST') {
      const body = request.postDataJSON();
      posts.push({ pathname, body });
      if (pathname === '/api/prompt') {
        selected = { model: body.settings.model, permission: profiles.find(({ id }) => id === body.settings.permission) };
        return route.fulfill({ json: { submittedAt: Date.now(), settingsApplied: true } });
      }
    }
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await initialize.promise;
    const form = page.locator('#sheet-body');
    const picker = page.locator('#picker-options');
    await page.locator('#chat-settings:disabled').waitFor();
    await page.locator('#chat-permission:disabled').waitFor();
    state = 'working';
    await page.locator('#chat-status').getByText('Working', { exact: true }).waitFor();
    await page.locator('#chat-settings').click();
    await form.getByText('This selection applies to the next turn.').waitFor();
    await form.getByRole('button', { name: 'Model · neon', exact: true }).click();
    await picker.getByRole('button', { name: 'carbon', exact: true }).click();
    await form.getByRole('button', { name: 'Apply', exact: true }).click();
    await page.locator('#chat-permission').click();
    await form.getByRole('button', { name: 'Permissions · Auto', exact: true }).click();
    await picker.getByRole('button', { name: 'Plan', exact: true }).click();
    await assertSheetAction(form.getByRole('button', { name: 'Queue change', exact: true }), 34);
    await form.getByRole('button', { name: 'Queue change', exact: true }).click();
    assert.deepEqual(posts, []);
    await page.reload();
    await page.locator('#chat-next-turn').waitFor();
    await page.locator('#chat-settings.next-setting').waitFor();
    await page.locator('#chat-permission.next-setting').waitFor();
    state = 'done';
    await page.locator('#chat-status').getByText('Done', { exact: true }).waitFor();
    await page.locator('#chat-next-turn').waitFor({ state: 'hidden' });
    await page.locator('#chat-input').fill('Use the queued settings');
    await page.locator('#send').click();
    await page.locator('#chat-next-turn').waitFor({ state: 'hidden' });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].pathname, '/api/prompt');
    assert.equal(posts[0].body.text, 'Use the queued settings');
    assert.equal(posts[0].body.settings.model, 'carbon');
    assert.equal(posts[0].body.settings.permission, 'plan');
  } finally { await page.close(); }
});

test('native AGY keeps the same queue request when the acceptance reply is lost and the page reloads', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const agent = { id: 'running-native-agy', kind: 'antigravity', title: 'Running native AGY', state: 'working', chat: true,
    thread: randomUUID(), chatFeatures: { queue: true, queueWhenIdle: true },
    pane: { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' } };
  const text = 'Send this after the current Antigravity turn.';
  const submissions = [];
  const pending = new Map();
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'catalog') return { agents: [agent], snapshotAvailable: true, chatInputReadiness: true };
    if (method === 'chat-settings') return { inputReady: false };
    if (method === 'history') return { messages: [], before: null };
    if (method === 'chat-queue') return { thread: agent.thread, items: [...pending.values()] };
    if (method === 'prompt') assert.fail('The busy terminal must be reached only through its queue.');
    if (method === 'queue-prompt') {
      submissions.push(args);
      pending.set(args.requestId, { id: args.requestId, text: args.text, attachments: 0, agyQueue: 'draft' });
      if (submissions.length === 1) throw new Failure(503, 'The fixture dropped its acceptance response.');
      return { queued: true, queueId: args.requestId, submittedAt: Date.now() };
    }
    if (method === 'hold-queued-prompt') {
      pending.get(args.requestId).agyQueue = 'manual';
      return { held: true };
    }
    if (method === 'resume-queued-prompt') {
      pending.get(args.requestId).agyQueue = 'placeholder';
      return { resumed: true };
    }
    return {};
  });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(6500);
  const input = page.locator('#chat-input');
  const queue = page.getByRole('button', { name: 'Queue for the next turn' });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await input.fill(text);
    const lost = page.waitForResponse((response) => response.url().endsWith('/api/queue-prompt') && response.status() === 503);
    await queue.click();
    await lost;
    await page.waitForFunction((draft) => document.querySelector('#chat-input').value === draft, text);
    await page.reload();
    await input.waitFor();
    assert.equal(await input.inputValue(), text);
    const confirmed = page.waitForResponse((response) => response.url().endsWith('/api/queue-prompt') && response.ok());
    await input.press('Enter');
    await confirmed;
    await page.waitForFunction(() => document.querySelector('#chat-input').value === '');
    assert.equal(submissions.length, 2);
    assert.equal(submissions[0].requestId, submissions[1].requestId);
    assert.deepEqual(submissions.map(({ agent: id, thread, pane, defer, text }) => [id, thread, pane, defer, text]),
      Array(2).fill([agent.id, agent.thread, agent.pane.key, 'antigravity', text]));
    assert.equal(pending.size, 1);
    await page.locator('#chat-activity').click();
    const activity = page.locator('.chat-queue-panel');
    await activity.getByText('Waiting for the draft in the Antigravity terminal.', { exact: true }).waitFor();
    pending.get(submissions[0].requestId).agyQueue = 'probing';
    await activity.getByText('Checking input in the Antigravity terminal.', { exact: true }).waitFor();
    assert.equal(await activity.getByRole('button', { name: 'Resume queue', exact: true }).count(), 0);
    pending.get(submissions[0].requestId).agyQueue = 'cursor';
    await activity.getByRole('button', { name: 'Resume queue', exact: true }).press('Enter');
    await activity.getByText('Workbench cannot verify that the terminal input is empty.', { exact: true }).waitFor();
    await activity.getByRole('button', { name: 'Send manually', exact: true }).press('Enter');
    await activity.getByRole('button', { name: 'Copy Markdown', exact: true }).waitFor();
    assert.equal(await activity.getByText(text, { exact: true }).count(), 1);
    assert.equal(pending.size, 1);
  } finally { await page.close(); }
});

for (const mobile of [false, true]) test(`native AGY rejects unavailable submissions without consuming drafts on ${mobile ? 'touch' : 'desktop'}`, {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const agent = { id: 'native-approval', kind: 'antigravity', title: 'Native AGY input', chat: true, conversation: 'terminal',
    thread: randomUUID(), chatFeatures: { queue: true, queueWhenIdle: true, queueFenced: true, queueSteering: true, nativeSteering: true },
    pane: { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' } };
  const pending = new Map();
  const queued = [];
  const steered = [];
  const sent = [];
  let phase = 'checking';
  const approval = 'agy_terminal_approval';
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'catalog') {
      const state = { checking: 'unknown', approval: 'blocked', resume: 'unknown', idle: 'idle', working: 'working', shell: 'unknown' }[phase];
      const row = { ...agent, state, ...(phase === 'approval' && { blockedReason: approval }) };
      return { agents: [row], pinnedAgents: [row], snapshotAvailable: true, chatInputReadiness: true };
    }
    if (method === 'chat-settings') {
      return { inputReady: phase === 'idle', ...(phase === 'approval' && { inputBlock: approval }),
        ...(phase === 'resume' && { inputBlock: 'agy_resume_mismatch' }) };
    }
    if (method === 'history') return { messages: [] };
    if (method === 'chat-queue') {
      return { thread: agent.thread, items: [{ id: 'legacy', text: 'Earlier unsent draft', agyQueue: 'terminal_process' }, ...pending.values()].map((item) => ({ ...item,
        agyQueue: item.agyQueue || (phase === 'approval' ? 'approval' : 'waiting') })) };
    }
    if (method === 'steer-prompt') {
      steered.push(args);
      if (steered.length === 1) throw new Failure(409, 'Finish the draft', 'agent_terminal_draft');
      return { steered: false, localAdmission: true, protocolReceipt: { requestId: args.requestId } };
    }
    if (method === 'queue-prompt') {
      queued.push(args);
      throw new Failure(409, 'Unable to queue', 'agy_queue_unavailable');
    }
    if (method === 'prompt') {
      assert.equal(phase, 'idle');
      assert.equal(pending.size, 0);
      sent.push(args.text);
      return { submittedAt: Date.now() };
    }
    return {};
  });
  const page = await browser.newPage({ serviceWorkers: 'block', hasTouch: mobile, isMobile: mobile,
    viewport: { width: mobile ? 390 : 1220, height: 840 } });
  page.setDefaultTimeout(9000);
  const click = (control) => mobile ? control.tap() : control.click();
  const input = page.locator('#chat-input');
  const status = (text) => page.locator('#chat-status').getByText(text, { exact: true }).waitFor();
  const response = (path, code) => page.waitForResponse((item) => item.url().endsWith(path) && item.status() === code);
  const first = 'Check the isolated configuration after the current turn.';
  const second = 'Follow up once the first queued message has run.';
  const draft = 'Keep this draft until the native conversation is ready.';
  try {
    await page.goto(origin + '/agents');
    await click(page.locator('#groups').getByText(agent.title, { exact: true }).first());
    await status('Checking');
    await click(page.locator('#chat-activity'));
    await page.locator('.chat-unsent-panel').getByText('Earlier unsent draft', { exact: true }).waitFor();
    await page.locator('.chat-queue-panel').getByText('No queued messages.', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.chat-unsent-panel').waitFor({ state: 'hidden' });
    await input.fill(first);
    await click(page.locator('#send'));
    const error = 'Message not sent. Antigravity cannot accept it right now. Your draft is unchanged.';
    await page.getByText(error, { exact: true }).first().waitFor();
    assert.equal(await input.inputValue(), first);
    phase = 'approval';
    await page.reload();
    await status('Waiting for approval');
    assert.equal(await input.inputValue(), first);
    await input.press('Enter');
    assert.deepEqual(queued, []);
    assert.deepEqual(sent, []);
    phase = 'working';
    await status('Working');
    await input.fill(second);
    assert.equal(await page.locator('#send').getAttribute('aria-label'), 'Steer current turn');
    const failed = response('/api/steer-prompt', 409);
    await click(page.locator('#send'));
    await failed;
    await page.waitForFunction((text) => document.querySelector('#chat-input').value === text, second);
    assert.equal(steered[0].nativeAgy, true);
    await page.locator('.delivery-error').filter({ hasText: 'Finish the draft' }).waitFor();
    const delivered = response('/api/steer-prompt', 200);
    await click(page.locator('#send'));
    await delivered;
    assert.equal(steered[1].text, second);
    assert.equal(steered[1].requestId, steered[0].requestId);
    await page.locator('.delivery-error').waitFor({ state: 'hidden' });
    assert.deepEqual(queued, []);
    assert.equal(pending.size, 0);
    assert.deepEqual(sent, []);
    phase = 'resume';
    await page.locator('#chat-blocked-message').getByText('The Antigravity terminal has not opened the requested conversation.', { exact: true }).waitFor();
    await input.fill(draft);
    assert.equal(await page.locator('#send').isDisabled(), true);
    pending.clear();
    phase = 'idle';
    await status('Idle');
    assert.equal(await input.inputValue(), draft);
    const confirmed = response('/api/prompt', 200);
    await click(page.getByRole('button', { name: 'Send', exact: true }));
    await confirmed;
    assert.deepEqual(sent, [draft]);
  } finally { await page.close(); }
});

test('Antigravity question review waits for an explicit confirmation and retains the Chat draft', {
  skip: !playwright, timeout: 40_000,
}, async (t) => {
  const { browser, origin } = await fixture(t);
  const pane = { key: '1.2.9.4', pane: '%9', window: '@9', session: '$1', index: 0 };
  const agent = { id: 'agy-question', title: 'Antigravity questionnaire', kind: 'antigravity', thread: randomUUID(),
    state: 'blocked', chat: true, conversation: 'terminal', pane };
  const controls = { back: false, next: false, skip: true, toggle: false };
  const pending = { kind: 'antigravity', id: 'a'.repeat(64), revision: 'b'.repeat(64), index: 0, total: 1,
    text: 'Choose a fruit', options: ['Apple', 'Pear'], multiSelect: false, selected: [], controls, writable: true };
  for (const isMobile of [false, true]) {
    const page = await browser.newPage({ serviceWorkers: 'block', viewport: isMobile ? { width: 390, height: 844 }
      : { width: 1440, height: 850 }, isMobile, hasTouch: isMobile });
    page.setDefaultTimeout(6500);
    let question = pending;
    const submitted = [];
    const token = 'c'.repeat(64);
    const digest = 'd'.repeat(64);
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/session') return route.continue();
      if (path === '/api/workspace') return route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent],
        sessions: [{ id: pane.session, title: 'Fixture session', pane, windows: [{ id: pane.window, index: 1, title: 'Fixture', panes: [pane] }] }],
      }] } });
      if (path === '/api/history') return route.fulfill({ json: { messages: [], question } });
      if (path === '/api/chat-question') {
        const request = route.request().postDataJSON();
        submitted.push(request);
        if (request.action.kind === 'review') return route.fulfill({ json: { question,
          review: { token, receipt: digest, action: request.action.answer,
            items: [{ text: pending.text, answers: [request.action.answer.text] }] } } });
        question = null;
        return route.fulfill({ json: { question, receipt: { id: pending.id, status: 'recorded', digest } } });
      }
      return route.fulfill({ json: {} });
    });
    try {
      await page.goto(origin);
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      const form = page.getByRole('form', { name: 'Questions from Antigravity' });
      const action = (element) => isMobile ? element.tap() : element.press('Enter');
      await form.getByText('Question 1 of 1').waitFor();
      await page.locator('#chat-input').fill('Keep the unsent fixture draft');
      assert.equal(await page.locator('#send').isDisabled(), true);
      await action(form.getByRole('button', { name: 'Write in an answer' }));
      const input = form.getByRole('textbox', { name: 'Write in an answer' });
      await input.fill('Dragon fruit');
      assert.equal(submitted.length, 0);
      await action(form.getByRole('button', { name: 'Review submission' }));
      await form.getByText(/Dragon fruit/).waitFor();
      assert.equal(submitted.length, 1);
      await action(form.getByRole('button', { name: 'Continue editing' }));
      assert.equal(await input.inputValue(), 'Dragon fruit');
      await action(form.getByRole('button', { name: 'Review submission' }));
      await action(form.getByRole('button', { name: 'Submit answers' }));
      await form.waitFor({ state: 'hidden' });
      await page.getByText('Antigravity confirmed the answers.').waitFor();
      const target = { node: 'local', agent: agent.id, thread: agent.thread, pane: pane.key, question: pending.id,
        revision: pending.revision };
      const answer = { kind: 'submit', text: 'Dragon fruit' };
      assert.deepEqual(submitted, [
        { ...target, action: { kind: 'review', answer } },
        { ...target, action: { kind: 'review', answer } },
        { ...target, action: { kind: 'confirm', answer, token } },
      ]);
      assert.equal(await page.locator('#chat-input').inputValue(), 'Keep the unsent fixture draft');
    } finally { await page.close(); }
  }
});

test('Trae questions preserve native radio and checkbox selections while history refreshes', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { browser, origin } = await fixture(t);
  const pane = { key: '1.2.9.4', pane: '%9', window: '@9', session: '$1', index: 0 };
  const agent = { id: 'trae-fixture', title: 'TraeX conversation', kind: 'trae', thread: randomUUID(),
    state: 'blocked', chat: true, conversation: 'terminal', pane };
  const nativeQuestion = { id: 'a'.repeat(64), questions: [
    { text: 'Which items?', multiSelect: true, options: [{ label: 'Apple' }, { label: 'Pear' }, { label: 'Cherry' }] },
    { text: 'Which dessert?', multiSelect: false, options: [{ label: 'Pie' }, { label: 'Cake' }] },
  ] };
  for (const isMobile of [false, true]) {
    const page = await browser.newPage({ serviceWorkers: 'block', viewport: isMobile ? { width: 390, height: 844 }
      : { width: 1440, height: 850 }, isMobile, hasTouch: isMobile });
    page.setDefaultTimeout(6500);
    let question = nativeQuestion;
    const submitted = [];
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/session') return route.continue();
      if (path === '/api/workspace') return route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent],
        sessions: [{ id: pane.session, title: 'Fixture session', pane, windows: [{ id: pane.window, index: 1, title: 'Fixture', panes: [pane] }] }],
      }] } });
      if (path === '/api/history') return route.fulfill({ json: { messages: [], question } });
      if (path === '/api/chat-question') {
        submitted.push(route.request().postDataJSON());
        return route.fulfill({ json: { answered: true } });
      }
      return route.fulfill({ json: {} });
    });
    await page.goto(origin);
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    const form = page.getByRole('form', { name: 'Questions from TraeX' });
    const submit = form.getByRole('button', { name: 'Submit answers' });
    await submit.waitFor();
    assert.equal(await submit.isDisabled(), true);
    assert.ok(await form.getByRole('button', { name: 'Agent terminal' }).isVisible());
    const apple = form.getByRole('checkbox', { name: 'Apple' });
    await apple.check();
    await form.getByRole('checkbox', { name: 'Cherry' }).check();
    assert.equal(await submit.isDisabled(), true);
    await form.getByRole('radio', { name: 'Pie' }).check();
    await form.getByRole('radio', { name: 'Cake' }).check();
    assert.equal(await form.getByRole('radio', { name: 'Pie' }).isChecked(), false);
    await page.waitForResponse((response) => new URL(response.url()).pathname === '/api/history');
    assert.ok(await apple.isChecked());
    await submit.click();
    await form.waitFor({ state: 'hidden' });
    assert.deepEqual(submitted, [{ node: 'local', agent: agent.id, thread: agent.thread,
      pane: pane.key, question: nativeQuestion.id, answers: [[0, 2], [1]] }]);
    question = null;
    await page.reload();
    await page.locator('#messages').getByText('No messages yet.').waitFor();
    assert.equal(await form.count(), 0);
    await page.close();
  }
});

test('terminal-backed conversations retry or delete failed prompts without requesting Codex controls', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6500);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5', windowName: 'Claude Code' };
  const agent = { id: 'native-claude', kind: 'claude', title: 'Claude terminal', pane, state: 'idle', chat: true, conversation: 'terminal' };
  const writes = [];
  const unexpected = [];
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true,
      agents: [agent], pinnedAgents: [agent], imagePrompts: true, chatSpeed: true, chatQueue: true,
    }] } });
    if (pathname === '/api/prompt') {
      writes.push(route.request().postDataJSON());
      return writes.length === 1 || writes.at(-1).text.startsWith('Discard') ? route.fulfill({ status: 409, json: {
        error: 'Finish the draft in the Agent terminal before sending this message.', code: 'agent_terminal_draft',
      } }) : route.fulfill({ json: { submittedAt: Date.now() } });
    }
    if (pathname.startsWith('/api/chat-') || pathname.startsWith('/api/history')) unexpected.push(pathname);
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await page.locator('#messages').getByText(/Replies and existing history/).waitFor();
    for (const id of ['#chat-settings', '#chat-permission', '#chat-speed', '#stop-agent']) {
      assert.equal(await page.locator(id).isVisible(), false);
    }
    const input = page.locator('#chat-input');
    const unsent = page.locator('#groups .record-unsent:not([hidden])');
    await input.fill('Send from Workbench');
    assert.equal(await unsent.count(), 0);
    await page.locator('#send').click();
    await page.locator('#notification-reason').getByText(/Finish the draft/).waitFor();
    assert.equal(await unsent.count(), 0);
    assert.equal(await page.locator('#notification-secondary').isVisible(), true);
    const floating = await page.locator('#toast').evaluate((notice) => getComputedStyle(notice).position === 'fixed'
      && notice.getBoundingClientRect().bottom <= document.querySelector('.composer-wrap').getBoundingClientRect().top);
    assert.equal(floating, true);
    assert.equal(await input.inputValue(), 'Send from Workbench');
    const failed = page.locator('#outgoing-messages [data-delivery-state="failed"]');
    await page.locator('#toast').getByRole('button', { name: 'Retry', exact: true }).click();
    await page.locator('#outgoing-messages [data-delivery-state="sent"]').getByText('Send from Workbench').waitFor();
    await unsent.waitFor({ state: 'detached' });
    assert.equal(writes[0].requestId, writes[1].requestId);
    assert.deepEqual(writes[1], { node: 'local', agent: agent.id, pane: pane.key, thread: null,
      text: 'Send from Workbench', requestId: writes[0].requestId, protocolVersion: 1 });
    for (const edited of [false, true]) {
      const text = 'Discard ' + (edited ? 'with edits' : 'with restored draft');
      await input.fill(text);
      await page.locator('#send').click();
      const remove = failed.getByRole('button', { name: 'Delete', exact: true });
      await remove.waitFor();
      assert.equal(await input.inputValue(), text);
      if (edited) await input.fill('Keep this independent draft');
      await remove.click();
      await failed.waitFor({ state: 'detached' });
      assert.equal(await page.locator('#toast[data-issue]').isVisible(), false);
      assert.equal(await input.inputValue(), edited ? 'Keep this independent draft' : '');
    }
    assert.equal(writes.length, 4);
    await page.reload();
    await page.locator('#detail-name').getByText(agent.title, { exact: true }).waitFor();
    assert.equal(await failed.count(), 0);
    assert.equal(await input.inputValue(), 'Keep this independent draft');
    assert.deepEqual(unexpected, []);
    await openAgentTerminal(page);
    await page.locator('#link-panel .side-terminal[data-target="local/1.2.3.4"]').waitFor();
  } finally { await page.close(); }
});

test('an interactive inspect pane opens in its own conversation and accepts hidden input through real tmux', {
  skip: !playwright, timeout: 40_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-web-inspect-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  try {
    const owner = await tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'sandbox',
      '-x', '160', '-y', '40', '/bin/sh');
    const sibling = await tmux('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', '=sandbox', '/bin/sh');
    await tmux('select-window', '-t', sibling);
    const session = await tmux('display-message', '-p', '-t', owner, '#{session_id}');
    const server = await tmux('display-message', '-p', '-t', owner, '#{pid}');
    const local = new LocalNode({ socket });
    const agents = await Promise.all([owner, sibling].map(async (pane, index) => ({
      instance_id: 'fixture-' + index, label: index ? 'Sibling conversation' : 'Tool runner',
      kind: 'codex', display_state: 'idle', base_state: 'idle', hook_session_id: randomUUID(),
      target: { pane_id: pane, session_id: session, session_name: 'Sandbox',
        window_id: await tmux('display-message', '-p', '-t', pane, '#{window_id}') },
    })));
    local.snapshot = async () => ({ agents, sessions: [
      { session_id: session, session_name: 'Sandbox', last_active_pane_id: owner, rollup_state: 'idle', agent_count: 2 },
    ] });
    local.supportsSubdirectionCreation = local.supportsAgentMove = local.supportsGroupClose = local.supportsConfirmationSkip = async () => false;
    local.confirmationCounts = async () => null;
    const request = local.request.bind(local);
    local.request = (method, args) => ['catalog', 'open', 'read', 'input', 'close'].includes(method)
      ? request(method, args) : method === 'history' ? { messages: [] } : {};
    const { origin, browser } = await fixture(t, undefined, { local });
    const open = async (page, label) => page.locator('#groups').getByText(label, { exact: true }).click();
    const desktop = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
    const phone = await browser.newPage({
      serviceWorkers: 'block', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    });
    for (const page of [desktop, phone]) {
      page.setDefaultTimeout(6500);
      await page.goto(origin + '/agents');
      await open(page, 'Tool runner');
      await page.locator('#toggle-link-panel').waitFor({ state: 'hidden' });
    }
    await desktop.locator('#chat-input').focus();
    const receipt = join(directory, 'receipt');
    const shortcutBytes = join(directory, 'shortcut-bytes');
    const testInput = 'fixture-sensitive-input';
    const swipes = [
      ['Esc', '\x03'], ['Tab', '\x19'], ['↑', '\x12'], ['PageUp', '\x1a'],
      ['Ctrl', '\x04'], ['Alt', '\x0b'], ['Shift', '\x15'], ['↓', '\x0c'],
      ['Backspace', '\x1b[3~'], ['←', '\x1b[H'], ['→', '\x1b[F'],
    ];
    const expectedShortcuts = Buffer.from(swipes.map(([, data]) => data).join('') + '\x1b[5~\x1b[6~\x1b[Z');
    const script = [
      'trap "stty echo" EXIT',
      'stty -echo',
      'printf "Password: "',
      'IFS= read -r answer',
      'stty echo',
      'test "$answer" = "$1" || exit 1',
      'printf accepted > "$2"',
      'printf "\\r\\nAccepted. Waiting for shortcut keys.\\n"',
      'IFS= read -r keys',
      'test "$keys" = "$(printf "[\\033[C")" || exit 1',
      'saved=$(stty -g)',
      'stty raw -echo',
      'printf "\r\nReady for control sequences.\r\n"',
      'dd bs=1 count=' + expectedShortcuts.length + ' of="$3" 2>/dev/null',
      'stty "$saved"',
      'count=0',
      "trap 'count=$((count + 1)); printf \"\\r\\nInterrupted %s\\n\" \"$count\"; printf interrupt >> \"$2\"' INT",
      'printf "Ready for interrupt.\\n"',
      'while [ "$count" -lt 3 ]; do IFS= read -r ignored || :; done',
      'printf complete >> "$2"',
    ].join('; ');
    const inspect = fileURLToPath(new URL('../../bin/wb-inspect', import.meta.url));
    const { stdout } = await run(inspect,
      [directory, '--web', '--', '/bin/sh', '-c', script, 'fixture', testInput, receipt, shortcutBytes],
      { env: { ...process.env, TMUX: socket + ',' + server + ',0', TMUX_PANE: owner }, timeout: 6000 });
    const paneId = stdout.trim();
    const ownerKey = (await local.panes()).find(({ pane }) => pane === owner).key;
    const tool = (await local.panes()).find(({ pane }) => pane === paneId);
    assert.equal(tool.toolFor, ownerKey);
    assert.equal(tool.window, agents[0].target.window_id);
    assert.ok(tool.index > 0);
    const toolPanel = (page) => page.locator('#link-panel .side-terminal[data-tool]');
    const screen = (page) => toolPanel(page).locator('.terminal-screen');
    await screen(desktop).getByText('Password:', { exact: false }).waitFor();
    assert.ok(await desktop.locator('#chat').isVisible());
    assert.ok(await desktop.locator('#chat-input').evaluate((input) => input === document.activeElement));
    await desktop.locator('#close-link-panel').click();
    await desktop.locator('#link-panel').waitFor({ state: 'hidden' });
    assert.ok((await local.panes()).some(({ pane }) => pane === paneId));
    await phone.locator('#toggle-link-panel[data-tool-pending]').waitFor();
    assert.equal(await phone.locator('#link-panel').isVisible(), false);
    await open(desktop, 'Sibling conversation');
    assert.equal(await toolPanel(desktop).count(), 0);
    assert.equal(await desktop.locator('#toggle-link-panel').isVisible(), false);
    await open(desktop, 'Tool runner');
    await desktop.locator('#toggle-link-panel').click();
    await screen(desktop).getByText('Password:', { exact: false }).waitFor();
    const navigate = async (name) => {
      await desktop.locator('#modules').click();
      await desktop.locator('#overlay').getByRole('button', { name, exact: true }).click();
    };
    await navigate('Favorites');
    await desktop.locator('#favorite-rows').getByText('No favorites yet.', { exact: true }).waitFor();
    await toolPanel(desktop).waitFor({ state: 'detached' });
    assert.ok((await local.panes()).some(({ pane }) => pane === paneId));
    await navigate('Agents');
    await open(desktop, 'Tool runner');
    await desktop.locator('#toggle-link-panel[data-tool-pending]').click();
    await screen(desktop).getByText('Password:', { exact: false }).waitFor();
    await phone.locator('#toggle-link-panel').tap();
    await screen(phone).getByText('Password:', { exact: false }).waitFor();
    await desktop.locator('#close-link-panel').click();
    await desktop.locator('#link-panel').waitFor({ state: 'hidden' });
    const tabClose = phone.locator('#link-panel #link-tabs .link-tab-close');
    if (await phone.locator('#link-tab-trigger').isVisible()) {
      await phone.locator('#link-tab-trigger').tap();
      await phone.locator('#link-tab-picker .link-tab-close').tap();
    } else await tabClose.tap();
    await toolPanel(phone).waitFor({ state: 'detached' });
    await phone.locator('#toggle-link-panel[data-tool-pending]').tap();
    await screen(phone).getByText('Password:', { exact: false }).waitFor();
    assert.equal(await toolPanel(phone).locator('.keys').isVisible(), false);
    await previewActions(phone).getByRole('button', { name: 'Enable input', exact: true }).tap();
    const input = toolPanel(phone).getByLabel('Type hidden terminal input');
    await input.waitFor();
    assert.equal(await toolPanel(phone).locator('.keys button:enabled').count(), 20);
    assert.equal(await input.getAttribute('type'), 'password');
    await input.fill(testInput);
    await toolPanel(phone).getByRole('button', { name: 'Send', exact: true }).tap();
    await screen(phone).getByText('Accepted. Waiting for shortcut keys.', { exact: false }).waitFor();
    assert.equal(await readFile(receipt, 'utf8'), 'accepted');
    assert.equal((await tmux('capture-pane', '-pt', paneId)).includes(testInput), false);
    assert.equal((await tmux('capture-pane', '-pt', owner)).includes(testInput), false);
    assert.equal(await input.inputValue(), '');
    assert.equal((await phone.locator('#messages').innerText()).includes(testInput), false);
    assert.equal(await phone.evaluate((value) => JSON.stringify(localStorage).includes(value), testInput), false);
    await toolPanel(phone).locator('[data-key="["]').tap();
    await toolPanel(phone).locator('[data-key="→"]').tap();
    await toolPanel(phone).locator('[data-key="Enter"]').tap();
    await screen(phone).getByText('Ready for control sequences.', { exact: false }).waitFor();
    const key = (name) => toolPanel(phone).locator('[data-key=' + JSON.stringify(name) + ']');
    const touch = await phone.context().newCDPSession(phone);
    const swipe = async (name) => {
      const box = await key(name).boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 30 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    for (const [name] of swipes) await swipe(name);
    await key('PageUp').tap();
    await key('PageDown').tap();
    await key('Shift').tap();
    await key('Tab').tap();
    await screen(phone).getByText('Ready for interrupt.', { exact: false }).waitFor();
    assert.deepEqual(await readFile(shortcutBytes), expectedShortcuts);
    await swipe('Esc');
    await screen(phone).getByText('Interrupted 1', { exact: false }).waitFor();
    await toolPanel(phone).locator('[data-key="Ctrl"]').tap();
    const terminalInput = toolPanel(phone).locator('.xterm-helper-textarea');
    await terminalInput.press('c');
    await screen(phone).getByText('Interrupted 2', { exact: false }).waitFor();
    await terminalInput.press('Control+c');
    await phone.locator('#toggle-link-panel').waitFor({ state: 'hidden' });
    await toolPanel(phone).waitFor({ state: 'detached' });
    await toolPanel(desktop).waitFor({ state: 'detached' });
    assert.equal(await readFile(receipt, 'utf8'), 'acceptedinterruptinterruptinterruptcomplete');
    assert.equal((await local.panes()).some(({ pane }) => pane === paneId), false);
    assert.ok((await local.panes()).some(({ key }) => key === ownerKey));
  } finally {
    await tmux('kill-server').catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
});

test('the Sessions header switches panes within one session and keeps the terminal actions in the header', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = (id, windowIndex, windowName, index = 0) => ({
    key: '1.2.' + id + '.4', pane: '%' + id, session: '$2', window: '@' + windowIndex,
    windowIndex, windowName, index, cols: 80, rows: 24,
  });
  const build = pane(3, 0, 'Build');
  const worker = pane(4, 0, 'Build', 1);
  const logs = pane(5, 1, 'Logs');
  const remote = pane(6, 2, 'Remote');
  const session = { id: '$2', title: 'Local workspace', pane: build, windows: [
    { id: build.window, index: 0, title: 'Build', panes: [build, worker] },
    { id: logs.window, index: 1, title: 'Logs', panes: [logs] },
  ] };
  const nodes = [
    { id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session],
      agents: [{ id: 'worker', title: 'Worker conversation', kind: 'claude', state: 'idle', chat: true, pane: worker }] },
    { id: 'remote', name: 'Remote', state: 'online', snapshotAvailable: true, agents: [], sessions: [{
      id: '$2', title: 'Remote workspace', pane: remote, windows: [{ id: remote.window, index: 2, title: 'Remote', panes: [remote] }],
    }] },
  ];
  for (const mobile of [false, true]) {
    const viewport = { width: mobile ? 390 : 1440, height: 844 };
    const page = await browser.newPage({ serviceWorkers: 'block', viewport, isMobile: mobile, hasTouch: mobile });
    if (mobile) await setToolbarSafeArea(page);
    page.setDefaultTimeout(6000);
    const click = (element) => mobile ? element.tap() : element.click();
    const watches = [];
    await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes } }));
    await page.routeWebSocket('**/api/terminal?*', (socket) => {
      const params = new URL(socket.url()).searchParams;
      const key = params.get('pane');
      watches.push([params.get('node'), key]);
      socket.send(JSON.stringify({ initial: Buffer.from(key).toString('base64'), cols: 80, rows: 24, writable: false }));
    });
    try {
      await page.goto(origin + '/sessions');
      const groups = page.locator('#groups');
      await click(groups.getByText(session.title, { exact: true }));
      await click(groups.getByText('0: Build', { exact: true }));
      await click(groups.locator('.pane-row').getByText('Pane 0 · %3', { exact: true }));
      const terminal = page.locator('#term');
      const header = page.locator('#detail > header');
      const picker = header.locator('#detail-session-pane');
      const actions = sessionActions(page);
      const choices = page.locator('#picker-options');
      const showing = (pane) => terminal.getByText(pane.key, { exact: true }).waitFor();
      await showing(build);
      assert.equal(await header.locator('#detail-direction').isVisible(), false);
      assert.equal(await header.getByRole('button', { name: 'New terminal' }).count(), 0);
      assert.equal(await terminal.locator('.terminal-actions, .picker-button').count(), 0);
      await actions.getByRole('button', { name: 'Enable input', exact: true }).waitFor();
      await header.evaluate((element) => element.style.setProperty('--toolbar-height', '52px'));
      const dockedHeader = await terminalHeaderGeometry(header);
      assert.equal(dockedHeader.height, mobile ? 78 : 52);
      await click(actions.getByRole('button', { name: 'Full screen', exact: true }));
      assert.deepEqual(await page.locator('#detail').boundingBox(), { x: 0, y: 0, ...viewport });
      assert.deepEqual(await terminalHeaderGeometry(header), dockedHeader);
      await click(picker);
      assert.deepEqual(await choices.getByRole('button').allTextContents(), ['0: Build · Pane 0 · %3', '0: Build · Pane 1 · %4', '1: Logs']);
      assert.equal(await choices.locator('[aria-current="true"]').textContent(), '0: Build · Pane 0 · %3');
      await click(choices.getByRole('button', { name: '0: Build · Pane 1 · %4', exact: true }));
      await showing(worker);
      await actions.getByRole('button', { name: 'Exit full screen', exact: true }).waitFor();
      await click(picker);
      await click(choices.getByRole('button', { name: '1: Logs', exact: true }));
      await showing(logs);
      assert.deepEqual(watches, [build, worker, logs].map(({ key }) => ['local', key]));
      assert.equal(await header.locator('#detail-name').textContent(), session.title);
      assert.match(new URL(page.url()).pathname, /^\/sessions\//);
      await click(actions.getByRole('button', { name: 'Exit full screen', exact: true }));
      assert.deepEqual(await terminalHeaderGeometry(header), dockedHeader);
      await page.goBack();
      await showing(worker);
      await page.goForward();
      await showing(logs);
      await page.reload();
      await showing(logs);
      assert.equal(await picker.evaluate((button) => button.value), logs.key);
    } finally { await page.close(); }
  }
});

test('the Agent breadcrumb switches conversations and opens a pinned pane preview', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = (id, windowIndex, windowName, index = 0) => ({
    key: '1.2.' + id + '.4', pane: '%' + id, session: '$2', window: '@' + windowIndex,
    windowIndex, windowName, index, cols: 80, rows: 24,
  });
  const claude = { id: 'claude', title: 'Claude conversation', kind: 'claude', state: 'idle', chat: true,
    conversation: 'terminal', pane: pane(3, 1, 'Claude Code') };
  const opencode = { ...claude, id: 'opencode', title: 'OpenCode conversation', kind: 'opencode', pane: pane(5, 2, 'OpenCode', 1) };
  const shell = pane(6, 3, 'Build shell');
  const windows = [
    { id: '@1', index: 1, title: 'Claude Code', panes: [claude.pane] },
    { id: '@2', index: 2, title: 'OpenCode', panes: [pane(4, 2, 'OpenCode'), opencode.pane] },
    { id: '@3', index: 3, title: 'Build shell', panes: [shell] },
  ];
  const session = { id: '$2', title: 'Agent-Showcase', pane: claude.pane, windows };
  const local = { id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, directionSubdirectionCreation: true,
    agents: [claude, opencode], sessions: [session] };
  const remote = { ...local, id: 'remote', name: 'Remote', agents: [], sessions: [{ ...session, windows: [{
    id: '@4', index: 4, title: 'Remote window', panes: [pane(7, 4, 'Remote window')],
  }] }] };
  for (const isMobile of [false, true]) {
    const page = await browser.newPage({ serviceWorkers: 'block', isMobile, hasTouch: isMobile,
      viewport: isMobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    page.setDefaultTimeout(5500);
    const watches = [];
    const control = [];
    const errors = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.routeWebSocket('**/api/terminal?*', (socket) => {
      const url = new URL(socket.url());
      watches.push([url.searchParams.get('node'), url.searchParams.get('pane')]);
      socket.onMessage((message) => control.push(JSON.parse(message).type));
      socket.send(JSON.stringify({ initial: '', cols: 80, rows: 24, writable: false }));
    });
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/session') return route.continue();
      if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [local, remote] } });
      return route.fulfill({ json: {} });
    });
    const click = (element) => isMobile ? element.tap() : element.click();
    try {
      await page.goto(origin + '/agents');
      await click(page.locator('#groups').getByText(claude.title, { exact: true }));
      const switcher = page.getByRole('button', { name: 'Switch window in Agent-Showcase' });
      await click(switcher);
      const choices = page.locator('#overlay .record-row');
      assert.equal(await choices.count(), 2);
      const currentChoice = choices.locator('[aria-current="true"]');
      assert.match(await currentChoice.innerText(), /1: Claude Code.*Fixture.*Idle/s);
      assert.doesNotMatch(await currentChoice.innerText(), /Current window/);
      assert.equal(await choices.getByText(/Build shell/).count(), 0);
      await click(choices.getByText('2: OpenCode', { exact: true }));
      await page.locator('#detail-name').getByText(opencode.title, { exact: true }).waitFor();
      const chatUrl = page.url();
      assert.equal(await page.locator('#groups .record-open[aria-current="true"] b').textContent(), opencode.title);
      await click(page.getByRole('button', { name: 'Agent terminal', exact: true }));
      const terminal = page.locator('#link-panel .side-terminal');
      await terminal.and(page.locator(`[data-target="local/${opencode.pane.key}"]`)).waitFor();
      assert.equal(await terminal.locator('.picker-button').count(), 0);
      assert.equal(await page.locator('#detail-session-pane').isVisible(), false);
      await previewActions(page).locator('[data-terminal-state]').getByText('Viewing', { exact: true }).waitFor();
      assert.deepEqual(watches, [['local', opencode.pane.key]]);
      await t.waitFor(() => assert.equal(control.filter(type => type === 'take').length, 1));
      await click(page.locator('#close-link-panel:visible, #back-link-panel:visible'));
      await terminal.waitFor({ state: 'hidden' });
      assert.equal(page.url(), chatUrl);
      assert.equal(await page.locator('#detail-name').innerText(), opencode.title);
      await page.goForward();
      await terminal.and(page.locator(`[data-target="local/${opencode.pane.key}"]`)).waitFor();
      await page.reload();
      await terminal.and(page.locator(`[data-target="local/${opencode.pane.key}"]`)).waitFor();
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }
});

test('the conversation switcher aligns all peer conversations without indentation', {
  skip: !playwright, timeout: 65_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const direction = randomUUID();
  const thread = randomUUID();
  const pane = (index, markers) => ({
    key: '1.2.' + index + '.4', session: '$2', window: '@3', pane: '%' + index, index, direction, ...markers,
  });
  const owner = { id: 'owner', title: 'Parent direction', kind: 'claude', state: 'idle', direction,
    pane: pane(3, { directionExpert: true }), expert: true, chat: true };
  const hosted = { ...owner, id: 'hosted', title: 'Hosted Executor', state: 'working', expert: false,
    pane: pane(3, { directionSubowner: true, directionHostOwner: 'local', directionComplete: true }) };
  const peerAgent = (index, title, state, markers) => ({
    ...hosted, id: 'peer-agent-' + index, title, state,
    pane: pane(index, { directionHostOwner: 'local', directionParent: hosted.pane.pane, ...markers }),
  });
  const reviewer = { ...peerAgent(4, 'Transfer reviewer', 'blocked', { directionTeamWorker: true }),
    blockedReason: 'hook_review', thread, confirmationCount: 1 };
  const finished = peerAgent(5, 'Finished Executor with a long title for the small-screen switcher',
    'done', { directionSubowner: true, directionComplete: true });
  const archived = { id: 'archive', title: 'Archived Executor', kind: 'claude', direction, state: 'done',
    terminatedAt: Date.now(), parentPane: hosted.pane.pane };
  const node = (id, name, agents, colors) => ({
    id, name, agents, state: 'online', snapshotAvailable: true,
    palette: { appearance: 'dark', full: true, roles: {
      accent: colors.idle, warning: colors.working, alert: colors.blocked,
    } },
    sessions: [{ id: '$2', title: name, pane: agents[0].pane, windows: [{
      id: '@3', panes: agents.map(({ pane }) => pane),
    }] }],
  });
  const plainDirection = randomUUID();
  const plainMembers = ['Plain direction', 'First window Executor', 'Second window Executor'].map((title, index) => ({
    ...owner, id: 'plain-' + index, title, direction: plainDirection, expert: index === 0,
    pane: pane(index + 8, { direction: plainDirection, directionExpert: index === 0, session: '$8', window: '@' + (index + 8) }),
  }));
  const local = node('local', 'Owner machine', [owner], { idle: '#4466aa', working: '#aa2222' });
  local.agents.push(...plainMembers);
  local.sessions.push({ id: '$8', title: plainMembers[0].title, pane: plainMembers[0].pane,
    windows: plainMembers.map(({ pane }) => ({ id: pane.window, panes: [pane] })) });
  for (const width of [1440, 320, 390]) {
    const mobile = width < 768;
    const peer = node('peer', 'Hosting machine', [hosted, reviewer, finished], { working: '#cc8833', blocked: '#aa3355' });
    let remote = { ...peer, terminatedAgents: [archived] };
    let ownerMachine = local;
    const page = await browser.newPage({ serviceWorkers: 'block', colorScheme: 'dark', isMobile: mobile, hasTouch: mobile,
      viewport: { width, height: mobile ? 680 : 900 } });
    page.setDefaultTimeout(6500);
    await page.addInitScript(({ thread }) => {
      localStorage.setItem('workbench-chat-v1/draft/peer/thread/' + thread, JSON.stringify({ text: 'Draft for peer' }));
    }, { thread });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/session') return route.continue();
      if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [ownerMachine, remote], sharedTasks: true } });
      return route.fulfill({ json: { messages: [] } });
    });
    const act = (element) => mobile ? element.tap() : element.click();
    const groups = page.locator('#groups');
    const sidebarRow = (title) => groups.locator('.record-row').filter({ has: page.getByText(title, { exact: true }) });
    const sheet = page.locator('#sheet-body');
    const switcher = page.getByRole('button', { name: 'Switch conversation in Parent direction', exact: true });
    const menuIndent = () => sheet.locator('.record-row').evaluateAll((rows) => rows.map((row) =>
      row.querySelector('.agent-tag').getBoundingClientRect().left - row.getBoundingClientRect().left));
    const itemLayout = (item) => item.evaluate((row) => {
      const box = row.getBoundingClientRect();
      const dot = row.querySelector('.state-dot');
      const point = dot.getBoundingClientRect();
      const tag = row.querySelector('.agent-tag').getBoundingClientRect();
      const title = row.querySelector('.record-open b');
      return {
        height: box.height, tagWidth: tag.width, titleSize: getComputedStyle(title).fontSize,
        dotWidth: point.width, dotHeight: point.height, dotY: point.top - box.top,
        dotColor: getComputedStyle(dot).backgroundColor, rightGap: box.right - point.right,
        actionPadding: parseFloat(getComputedStyle(dot.closest('.record-actions')).paddingInlineEnd),
        followsCopy: point.left > tag.right,
      };
    });
    try {
      await page.goto(origin + '/agents');
      await act(page.getByRole('button', { name: 'View options', exact: true }));
      await act(page.getByRole('group', { name: 'Tree layout', exact: true })
        .getByText('Separate tree for each machine', { exact: true }));
      await act(sidebarRow(plainMembers[0].title).locator('.record-open'));
      await act(page.getByRole('button', { name: 'Switch conversation in Plain direction', exact: true }));
      await sheet.getByRole('button', { name: /Second window Executor.*Idle/ }).waitFor();
      const [ownerIndent, executorIndent, secondIndent] = await menuIndent();
      assert.equal(executorIndent, ownerIndent);
      assert.equal(secondIndent, executorIndent);
      await page.keyboard.press('Escape');
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }
});

test('Agent provider icons share one list and detail rendering path', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const providers = [
    ['codex', 'Codex', 'chatgpt.svg'], ['claude', 'Claude Code', 'claude.svg'],
    ['opencode', 'OpenCode', 'opencode.svg'], ['traex', 'Trae', 'trae.png'],
    ['pi', 'Pi', 'pi.svg'], ['antigravity', 'Antigravity', 'antigravity.svg'],
    ['dsh', 'DeepSeek Harness', 'dsh.svg'],
  ];
  const agents = providers.map(([kind, title], index) => ({
    id: kind, title, kind, state: 'unknown', chat: false, canClose: false,
    pane: { key: '1.2.' + index + '.4', session: '$2', window: '@3', pane: '%' + index, windowIndex: index, index: 0 },
  }));
  const context = await browser.newContext({ viewport: { width: 1260, height: 880 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents,
    }] } });
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups .provider-mark').first().waitFor();
    await page.waitForFunction((count) => {
      const marks = [...document.querySelectorAll('#groups .provider-mark')];
      return marks.length === count && marks.every((mark) => mark.complete && mark.naturalWidth > 0);
    }, providers.length);
    for (const [kind, name, file] of providers) {
      const row = page.locator('#groups .record-row').filter({ has: page.getByText(name, { exact: true }) });
      const open = row.locator('.record-open');
      assert.equal(new URL(await row.locator('img').getAttribute('src'), origin).pathname, '/providers/' + file);
      if (!['pi', 'antigravity', 'dsh'].includes(kind)) continue;
      assert.ok((await open.innerText()).includes('Status unavailable'));
      await open.click();
      const provider = page.locator('#detail-provider');
      assert.equal(await provider.getAttribute('aria-label'), name);
      assert.equal(new URL(await provider.locator('img').getAttribute('src'), origin).pathname, '/providers/' + file);
      assert.equal(await page.locator('#chat-input').isVisible(), false);
      await row.locator('.item-menu').click();
      await page.getByRole('button', { name: 'Agent terminal', exact: true }).click();
      await page.locator('#link-panel .side-terminal').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('#link-panel .side-terminal').waitFor({ state: 'hidden' });
    }
  } finally {
    await context.close();
  }
});

test('TraeX task assignment renders the logical task thread as a linked card', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = { id: 'trae-card', kind: 'trae', title: 'TraeX assignment', state: 'idle', chat: true,
    thread: randomUUID(), taskThread: randomUUID(), pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
  const task = { id: 303, revision: 4, title: '整理本机工作树并核对保留项' };
  const envelope = { version: 1, id: randomUUID(), type: 'task.assigned', task,
    sender: { role: 'agent', title: 'Inbox', thread: randomUUID() }, recipient: { thread: agent.taskThread },
    instruction: 'Internal delivery instructions' };
  const text = '[Workbench message] ' + JSON.stringify(envelope) + '\n先核对 **工作树**。';
  const messages = workbenchHistoryMessages([{ id: 1, role: 'user', text }], agent);
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/session') return route.continue();
      if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent],
      }] } });
      if (pathname === '/api/history') return route.fulfill({ json: { messages, before: null } });
      if (pathname === '/api/kanban/303') return route.fulfill({ json: { ...task, state: 'todo', description: 'Task details' } });
      return route.fulfill({ json: {} });
    });
    try {
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      const card = page.locator('article.workbench-task');
      await card.locator('strong', { hasText: '工作树' }).waitFor();
      const summary = await card.locator('.task-notice-summary').innerText();
      assert.match(summary, /Assigned.*#303.*Inbox.*Rev. 4/s);
      assert.doesNotMatch(await card.innerText(), /Workbench message|Internal delivery/);
      assert.equal(await card.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
      await card.getByRole('link', { name: task.title }).click();
      await page.locator('#kanban-task-dialog[open]').getByText('Task details').waitFor();
    } finally { await page.close(); }
  }
});

test('a burst of mixed Workbench cards folds older bodies and keeps task links available', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = { id: 'tasks', kind: 'codex', title: 'Task notice history', state: 'idle', chat: true,
    thread: '01944000-1111-7777-aaaa-555555555555', pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
  const task = (id, title, text) => ({ id, role: 'workbench', text, workbench: { kind: 'task', id, revision: 2, title } });
  const longBody = 'First paragraph.\n\nSecond paragraph.\n\nThird paragraph.\n\n**Last detail.**';
  const card = (id, kind, details) => ({ id, role: 'workbench', text: longBody, workbench: { kind, ...details } });
  for (const mobile of [false, true]) {
    const messages = [task(1, 'Old task', longBody), task(2, 'Short task', 'Short update.'),
      card(3, 'report'), card(4, 'assignment'), card(5, 'watch', { title: 'Check status' })];
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1440, height: 844 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/session') return route.continue();
      if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent],
      }] } });
      if (pathname === '/api/history') return route.fulfill({ json: { messages: workbenchHistoryMessages(messages), before: null } });
      if (pathname === '/api/kanban/1') return route.fulfill({ json: { id: 1, title: 'Old task', state: 'todo', description: 'Task details' } });
      if (pathname === '/api/kanban/73') return route.fulfill({ json: { id: 73, title: '独立速度档位', state: 'done', description: 'Accepted task' } });
      return route.fulfill({ json: {} });
    });
    try {
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      const old = page.locator('article[data-history-id="1"]');
      const fold = old.locator('.message-fold');
      const full = fold.locator('.message-fold-full');
      await page.locator('article[data-history-id="5"]').waitFor();
      assert.equal(await fold.count(), 0);
      messages.push(card(6, 'confirmation'), card(7, 'workspaceNotice'), card(8, 'terminalNotice'),
        card(9, 'inbox'), { id: 10, role: 'user', text: '[Workbench Task · 73 · revision 4]\n独立速度档位\n\n'
          + 'The Owner accepted the result and asked you to reflect and end your Executor session.\n'
          + "Record lessons and unresolved follow-up with tmux-agent-workbench kanban retire 73 --revision 4 --note 'Reflection'. "
          + 'Once it succeeds, end your session. If you already acted on this notification, do not repeat the action.' });
      await old.getByRole('button', { name: 'Show more' }).waitFor();
      assert.equal(await full.evaluate((body) => {
        const style = getComputedStyle(body);
        return body.inert && Math.abs(body.getBoundingClientRect().height - 3 * parseFloat(style.lineHeight)) < 0.1;
      }), true);
      assert.deepEqual(await page.locator('.workbench-task [data-collapsed]').evaluateAll((folds) =>
        folds.map((fold) => fold.closest('article').dataset.historyId)), ['1']);
      assert.deepEqual(await page.locator('.workbench-message [data-collapsed]').evaluateAll((folds) =>
        folds.map((fold) => fold.closest('article').dataset.historyId)), ['1', '3', '4', '5']);
      await old.getByRole('link', { name: 'Old task' }).click();
      const details = page.locator('#kanban-task-dialog[open]');
      await details.getByText('Task details').waitFor();
      await details.locator('#kanban-task-close').click();
      await old.getByRole('button', { name: 'Show more' }).click();
      await full.locator('strong').getByText('Last detail.').waitFor();
      assert.equal(await full.evaluate((body) => body.inert), false);
      await old.getByRole('button', { name: 'Show less' }).click();
      await old.getByRole('button', { name: 'Show more' }).waitFor();
      const retired = page.locator('article.workbench-task[data-history-id="10"]');
      await retired.getByRole('link', { name: '独立速度档位', exact: true }).click();
      await details.getByText('Accepted task').waitFor();
    } finally { await page.close(); }
  }
});

test('recent chat turns stay fully expanded when newer cards are filtered out', {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = { id: 'visible-folds', kind: 'codex', title: 'Visible history', state: 'idle', chat: true,
    thread: randomUUID(), pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
  const second = { ...agent, id: 'visible-folds-next', title: 'Separate history', thread: randomUUID(),
    pane: { ...agent.pane, key: '1.2.3.5', pane: '%5' } };
  const body = Array.from({ length: 16 }, (_, index) => 'Paragraph ' + (index + 1)).join('\n\n');
  const user = (id) => ({ id, role: 'user', text: body });
  const reply = (id) => ({ id, role: 'assistant', text: body });
  const card = (id, kind) => ({ id, role: 'workbench', text: body, workbench: { kind,
    ...(kind === 'task' && { id, title: 'Task ' + id }),
  } });
  const heading = '[Bracket notice]\n';

  for (const mobile of [false, true]) {
    const messages = [user(10), reply(11), user(12), reply(13), card(14, 'report'), card(15, 'task'),
      card(16, 'assignment'), { ...user(17), text: heading + body,
        workbench: { kind: 'bracketNotice', title: 'Bracket notice', headerLength: heading.length } }];
    let olderReads = 0;
    const page = await browser.newPage({ viewport: { width: mobile ? 320 : 1440, height: 844 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    await page.addInitScript(() => localStorage.setItem('workbench.chat.unfolded-turns', '2'));
    await page.route('**/api/**', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/session') return route.continue();
      if (url.pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent, second],
      }] } });
      if (url.pathname === '/api/history') {
        if (url.searchParams.get('thread') === second.thread) {
          return route.fulfill({ json: { messages: [user(10), reply(11), card(12, 'task')], before: null } });
        }
        if (url.searchParams.has('before')) {
          ++olderReads;
          return route.fulfill({ json: { messages: [user(1), reply(2)], before: null } });
        }
        return route.fulfill({ json: { messages, before: 10, turnTimings: [{ id: 20, durationMs: 1000 }] } });
      }
      return route.fulfill({ json: {} });
    });
    const row = (id) => page.locator('#messages [data-history-id="' + id + '"]');
    const openAgent = (item) => page.locator('#groups').getByText(item.title, { exact: true }).click();
    const filter = page.getByRole('dialog', { name: 'Filters', exact: true });
    async function openFilter() {
      await page.locator('#chat-menu').click();
      await page.locator('#sheet-body').getByRole('button', { name: /Filter messages/ }).click();
    }
    const option = (type) => filter.locator('[data-message-filter-option="' + type + '"]');
    async function assertFull(ids) {
      for (const id of ids) {
        assert.ok(await row(id).isVisible(), 'Visible message ' + id);
        assert.equal(await row(id).locator('.message-fold[data-collapsed]').count(), 0, 'Expanded message ' + id);
        assert.ok(await row(id).locator('.message-fold-toggle').isHidden(), 'No fold action for recent message ' + id);
      }
    }

    try {
      await page.goto(origin + '/agents');
      await openAgent(agent);
      await row(12).getByRole('button', { name: 'Show more' }).click();
      await row(12).getByRole('button', { name: 'Show less' }).waitFor();
      await openFilter();
      for (const type of ['report', 'task', 'assignment', 'other']) await option(type).uncheck();
      for (const id of [14, 15, 16, 17]) assert.ok(await row(id).isHidden());
      await assertFull([10, 11, 12, 13]);
      await page.keyboard.press('Escape');
      await filter.waitFor({ state: 'hidden' });

      await page.setViewportSize({ width: mobile ? 360 : 1280, height: 844 });
      await page.locator('#history').evaluate((history) => { history.scrollTop = 0; });
      await row(1).getByRole('button', { name: 'Show more' }).waitFor();
      await row(2).getByRole('button', { name: 'Show more' }).waitFor();
      assert.ok(olderReads > 0);
      await assertFull([10, 11, 12, 13]);

      messages.push(card(21, 'report'), card(22, 'futureType'));
      await row(22).waitFor({ state: 'attached' });
      assert.ok(await row(21).isHidden());
      assert.ok(await row(22).isHidden());
      await assertFull([10, 11, 12, 13]);
      messages.push(user(23), reply(24));
      await row(24).waitFor();
      await row(10).getByRole('button', { name: 'Show more' }).waitFor();
      await assertFull([12, 13, 23, 24]);

      await openFilter();
      await filter.getByRole('button', { name: 'Show all', exact: true }).click();
      await page.keyboard.press('Escape');
      await row(14).getByRole('button', { name: 'Show more' }).waitFor();
      await row(12).getByRole('button', { name: 'Show less' }).click();
      await row(12).getByRole('button', { name: 'Show more' }).waitFor();

      await openFilter();
      await option('task').uncheck();
      await page.keyboard.press('Escape');
      if (mobile) await page.locator('#back').click();
      await openAgent(second);
      await row(11).waitFor();
      await row(12).waitFor({ state: 'attached' });
      assert.ok(await row(12).isHidden());
      await assertFull([10, 11]);
    } finally { await page.close(); }
  }
});

test('Settings opens with the platform shortcut and restores composer focus', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const agent = { id: 'shortcut-fixture', title: 'Keyboard fixture', kind: 'codex', state: 'idle', chat: true,
    thread: '01944000-1111-7777-aaaa-555555555555',
    pane: { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' } };
  const { origin, browser } = await fixture(t, (method) => {
    if (method === 'catalog') return { agents: [agent] };
    if (method === 'history') return { messages: [], before: null };
    return {};
  });
  for (const [platform, modifier, otherModifier, label] of [
    ['macOS', 'Meta', 'Control', '⌘,'],
    ['Windows', 'Control', 'Meta', 'Ctrl+,'],
  ]) {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5500);
    await page.addInitScript((platform) => {
      Object.defineProperty(navigator, 'userAgentData', { value: { platform } });
    }, platform);
    try {
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      const composer = page.locator('#chat-input');
      const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
      await composer.fill('Keep this keyboard draft');
      await page.keyboard.press(otherModifier + '+,');
      assert.equal(await settings.isVisible(), false);
      await page.keyboard.press(modifier + '+,');
      await settings.waitFor();
      assert.equal(await settings.locator('.settings-sheet').evaluate((panel) => panel === document.activeElement), true);
      assert.equal(await composer.inputValue(), 'Keep this keyboard draft');
      await page.keyboard.press('Escape');
      await settings.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement?.id === 'chat-input');

      for (const dismissal of ['Escape', 'click']) {
        await page.locator('#history').focus();
        await page.keyboard.press(modifier + '+,');
        await settings.waitFor();
        if (dismissal === 'Escape') await page.keyboard.press('Escape');
        else await page.locator('#settings-close').click();
        await page.waitForFunction(() => document.activeElement?.id === 'detail-name');
        assert.equal(await page.locator('#history:focus-visible').count(), 0);
        assert.equal(await composer.inputValue(), 'Keep this keyboard draft');
      }

      await page.locator('#modules').click();
      const trigger = page.locator('#settings-trigger');
      assert.equal(await trigger.getAttribute('aria-keyshortcuts'), modifier + '+,');
      assert.equal(await trigger.getAttribute('data-tooltip'), 'Settings · ' + label);
      await page.keyboard.press(modifier + '+,');
      await settings.waitFor();
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.activeElement?.id === 'modules');
    } finally { await page.close(); }
  }
});

test('AGY updates streaming text and tool details on an existing message', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const agent = { id: 'agy-stream', title: 'AGY stream fixture', kind: 'antigravity', state: 'working', chat: true,
    thread: randomUUID(), pane: { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4' } };
  let finished = false;
  const { origin, browser } = await fixture(t, (method) => {
    if (method === 'catalog') return { agents: [agent], snapshotAvailable: true };
    if (method === 'history') return { before: null, messages: [{ id: 1, role: 'user', text: 'Run a tool' },
      { id: 2, role: 'assistant', text: finished ? 'First second' : 'First', tools: [{ id: 3, name: 'Read file',
        state: finished ? 'finished' : 'running', invocation: 'file', ...(finished && { output: 'result' }) }] }] };
    return {};
  });
  for (const mobile of [false, true]) {
    finished = false;
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1240, height: 840 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    try {
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      const row = page.locator('[data-history-id="2"]');
      await row.getByText('First', { exact: true }).waitFor();
      assert.equal(await row.locator('.message-thought').count(), 0);
      await row.getByText('Tool use · 1').click();
      await row.getByRole('button', { name: /Read file Running/ }).click();
      await page.locator('#tool-detail').getByText('file', { exact: true }).waitFor();
      finished = true;
      await row.getByText('First second', { exact: true }).waitFor();
      await page.locator('#tool-detail').getByText('result', { exact: true }).waitFor();
      await page.reload();
      if (!mobile) await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      await page.locator('[data-history-id="2"]').getByText('First second', { exact: true }).waitFor();
    } finally { await page.close(); }
  }
});

test('native AGY Thought disclosures show the complete text and retain their state through history updates', {
  skip: !playwright, timeout: 75_000,
}, async (t) => {
  const agent = { id: 'agy-trajectory', title: 'AGY trajectory fixture', kind: 'antigravity', state: 'working', chat: true,
    thread: randomUUID(), pane: { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4' } };
  const directory = await mkdtemp(join(tmpdir(), 'wb-agy-trajectory-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logs = join(directory, 'brain', agent.thread, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  const source = { id: agent.thread, format: 'antigravity', filename: join(logs, 'transcript.jsonl') };
  const record = (step_index, fields) => ({ step_index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', ...fields });
  const tools = (step, names, fields) => record(step, {
    tool_calls: names.map((name) => ({ name, args: { Path: 'fixture.txt' } })), ...fields,
  });
  const write = (operation, rows) => operation(source.filename, rows.map((row) => JSON.stringify(row) + '\n').join(''));
  const earlier = Array.from({ length: 72 }, (_, step) => record(step, { content: `Earlier entry ${step}`,
    thinking: step === 20 ? 'Earlier fixture summary.\n\nEarlier public continuation.'
      : step === 22 ? 'Preview from an older connector.' : ' ' }));
  const longGroup = Array.from({ length: 4 }, (_, index) => tools(72 + index,
    Array.from({ length: 32 }, (_, call) => `fixture_read_${call}`)));
  const user = record(76, { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>Read files</USER_REQUEST>' });
  const first = tools(77, ['read_file']);
  const next = [record(78, { type: 'GENERIC', content: 'Unlinked output' }), tools(79, ['find_files'])];
  const firstLine = 'Compare <fixture> files.';
  const thoughtText = firstLine + '\n\nFixture comparison continues here.\nInitial public ending.';
  const updatedThoughtText = firstLine + '\n\n' + 'fixture'.repeat(580) + '\nUpdated public ending.';
  const thought = tools(80, ['run_command'], { thinking: thoughtText, rawThinking: 'Unsupported metadata' });
  const updatedThought = tools(80, ['run_command'], { thinking: updatedThoughtText });
  const { origin, browser } = await fixture(t, async (method, args) => {
    if (method === 'catalog') return { agents: [agent], snapshotAvailable: true };
    if (method === 'history') {
      const result = await readAntigravityHistory(source, { before: args.before || undefined });
      const legacy = result.messages.find(({ id }) => id === 23);
      if (legacy) delete legacy.thoughtText;
      return result;
    }
    return {};
  });
  for (const mobile of [false, true]) {
    await write(writeFile, [...earlier, ...longGroup, user, first]);
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1240, height: 840 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(8500);
    const open = (element) => mobile ? element.tap() : element.click();
    const recent = page.locator('[data-history-id="78"]');
    const later = page.locator('[data-history-id="81"]');
    const disclosure = later.locator('details.message-thought');
    const summary = disclosure.locator('summary');
    const preview = disclosure.locator('.message-thought-preview');
    const text = disclosure.locator('.message-thought-text');
    const panel = page.locator('#tool-detail');
    try {
      const accessibility = await page.context().newCDPSession(page);
      const assertThoughtAccessibility = async (expanded) => {
        const { nodes } = await accessibility.send('Accessibility.getFullAXTree');
        const control = nodes.find((node) => node.role?.value === 'DisclosureTriangle' && node.name?.value === 'Thought');
        assert.ok(control);
        assert.equal(control.properties.find(({ name }) => name === 'focusable')?.value.value, true);
        assert.equal(control.properties.find(({ name }) => name === 'expanded')?.value.value, expanded);
        assert.equal(nodes.some((node) => typeof node.name?.value === 'string' && node.name.value.includes(firstLine)), expanded);
      };
      await page.goto(origin + '/agents');
      await open(page.locator('#groups').getByText(agent.title, { exact: true }));
      await open(recent.getByText('Tool use · 1', { exact: true }));
      await open(recent.getByRole('button', { name: /read_file No result recorded/ }));
      await panel.getByText('Output is unavailable.').waitFor();

      await write(appendFile, next);
      await recent.getByText('Tool use · 2', { exact: true }).waitFor();
      assert.equal(await recent.locator('details').getAttribute('open'), '');
      await panel.getByText('Output is unavailable.').waitFor();
      assert.deepEqual(await recent.locator('.tool-name').allTextContents(), ['read_file', 'find_files']);
      assert.equal(await recent.locator('.tool-state').getByText('No result recorded', { exact: true }).count(), 2);
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('.message-thought').count(), 0);

      await write(appendFile, [thought]);
      await later.getByText('Thought', { exact: true }).waitFor();
      assert.equal(await summary.count(), 1);
      assert.equal(await preview.textContent(), `${firstLine}…`);
      assert.equal(await preview.isVisible(), true);
      assert.equal(await text.isVisible(), false);
      await assertThoughtAccessibility(false);
      await open(summary);
      await text.waitFor();
      assert.equal(await text.textContent(), thoughtText);
      assert.equal(await preview.isVisible(), false);
      await assertThoughtAccessibility(true);
      await open(summary);
      assert.equal(await text.isVisible(), false);
      if (mobile) {
        const hitArea = await summary.boundingBox();
        assert.ok(hitArea.width >= 44 && hitArea.height >= 44);
        await open(summary);
      } else {
        await summary.focus();
        await page.keyboard.press('Enter');
        assert.equal(await text.isVisible(), true);
        await page.keyboard.press('Space');
        assert.equal(await text.isVisible(), false);
        await page.keyboard.press('Space');
      }
      assert.equal(await text.isVisible(), true);

      await write(appendFile, [updatedThought, tools(81, ['read_file'])]);
      await text.filter({ hasText: 'Updated public ending.' }).waitFor();
      assert.equal(await text.textContent(), updatedThoughtText);
      assert.equal(await text.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
      assert.equal(await disclosure.getAttribute('open'), '');
      if (!mobile) assert.equal(await summary.evaluate((element) => element === document.activeElement), true);
      assert.equal(await later.locator('.message-thought fixture').count(), 0);
      assert.equal(await later.getByText('Unsupported metadata').count(), 0);
      assert.equal(await disclosure.getByText('Only the preview is available for this entry.').isVisible(), false);
      assert.equal(await later.locator('.message-thought ~ .message-tools').count(), 1);
      assert.equal(await later.locator('.message-tools').getAttribute('open'), null);

      assert.equal(await page.getByText('Earlier entry 0', { exact: true }).count(), 0);
      await page.locator('#history').evaluate((element) => { element.scrollTop = 0; });
      await page.getByText('Earlier entry 20', { exact: true }).waitFor({ state: 'attached' });
      const earlierDisclosure = page.locator('[data-history-id="21"] details.message-thought');
      assert.equal(await earlierDisclosure.count(), 1);
      assert.equal(await earlierDisclosure.getAttribute('open'), null);
      await open(earlierDisclosure.locator('summary'));
      assert.equal(await earlierDisclosure.locator('.message-thought-text').textContent(),
        'Earlier fixture summary.\n\nEarlier public continuation.');
      const legacy = page.locator('[data-history-id="23"] details.message-thought');
      await open(legacy.locator('summary'));
      await legacy.getByText('Only the preview is available for this entry.').waitFor();
      assert.equal(await legacy.locator('.message-thought-text').textContent(), 'Preview from an older connector.');
      assert.equal(await disclosure.getAttribute('open'), '');
      const long = page.locator('[data-history-id="73"]');
      await open(long.getByText('Tool use · 128', { exact: true }));
      assert.equal(await long.getByRole('button', { name: /No result recorded/ }).count(), 128);
      await open(long.getByText('Tool use · 128', { exact: true }));
      assert.equal(await long.getByRole('button', { name: /No result recorded/ }).count(), 0);

      await page.context().setOffline(true);
      await page.locator('#connection-overlay').waitFor({ timeout: 14_000 });
      await write(appendFile, [record(82, { content: 'Comparison done.' })]);
      assert.equal(await page.getByText('Comparison done.', { exact: true }).count(), 0);
      await page.context().setOffline(false);
      await page.locator('#connection-overlay').waitFor({ state: 'hidden' });
      await page.getByText('Comparison done.', { exact: true }).waitFor();
      assert.equal(await disclosure.getAttribute('open'), '');
      assert.equal(await text.isVisible(), true);
      assert.equal(await text.textContent(), updatedThoughtText);
      assert.equal(await recent.locator('details').getAttribute('open'), '');
      assert.equal(await page.locator('[data-history-id="80"], [data-history-id="82"]').count(), 0);
      await open(later.getByText('Tool use · 2', { exact: true }));
      assert.deepEqual(await later.locator('.tool-name').allTextContents(), ['run_command', 'read_file']);
      await page.reload();
      if (!mobile) await open(page.locator('#groups').getByText(agent.title, { exact: true }));
      await summary.waitFor();
      assert.equal(await text.isVisible(), false);
      assert.equal(await recent.locator('summary').textContent(), 'Tool use · 2');
    } finally { await page.close(); }
  }
});

test('Workbench projects old and new launch assignments on desktop and mobile', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const pane = { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4', windowIndex: 1, index: 0 };
  const agent = { id: 'fixture', title: 'Launch assignment fixture', kind: 'codex', state: 'idle', pane, chat: true,
    thread: randomUUID(), direction: randomUUID() };
  const header = { version: 1, id: randomUUID(), sender: { role: 'operator', title: 'Workbench' },
    recipient: { direction: agent.direction }, type: 'direction.launch-assigned', instruction: 'Private setup instruction' };
  const wire = (fields) => '[Workbench message] ' + JSON.stringify(fields);
  const rows = [
    { id: 1, role: 'user', text: 'Read AGENTS.md, adopt the subdirection owner role, and carry out the assignment below.\n\n'
      + '[Workbench direction · User assignment]\nReview the legacy request.' },
    { id: 2, role: 'user', text: wire(header) + '\nReview the new request.\n\nSecond paragraph.\n' },
    { id: 3, role: 'user', text: wire({ ...header, type: 'future.ready', recipient: { thread: agent.thread }, taskId: 72 })
      + '\nAn extension without a task action.' },
    { id: 4, role: 'user', text: '[Topic]\nOrdinary note' },
    { id: 5, role: 'assistant', text: wire(header) + '\nAssistant example' },
    { id: 6, role: 'user', text: wire({ ...header, version: 99 }) + '\nUnsupported version' },
  ];
  const { origin, browser } = await fixture(t, (method) => {
    if (method === 'catalog') return { agents: [agent], snapshotAvailable: true };
    if (method === 'history') return { messages: rows, before: null };
    return {};
  });
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1240, height: 840 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    try {
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      const first = page.locator('[data-history-id="1"]');
      const second = page.locator('[data-history-id="2"]');
      for (const [card, text] of [[first, 'Review the legacy request.'], [second, 'Review the new request.']]) {
        await card.getByText(text, { exact: true }).waitFor();
        assert.equal(await card.getAttribute('aria-label'), 'User assignment');
        assert.doesNotMatch(await card.innerText(), /Read AGENTS|Private setup instruction|Workbench message\]/);
      }
      assert.equal(await second.locator('.message-content p').count(), 2);
      const generic = page.getByRole('article', { name: 'Workbench message' });
      await generic.getByText('An extension without a task action.').waitFor();
      assert.equal(await generic.locator('a, button').count(), 0);
      for (const id of [4, 5, 6]) {
        const ordinary = page.locator(`[data-history-id="${id}"]`);
        await ordinary.waitFor();
        assert.equal(await ordinary.evaluate((element) => element.classList.contains('workbench-message')), false);
      }
    } finally { await page.close(); }
  }
});

test('Codex renders a native turn interruption as a system card and leaves pasted text alone', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const agent = { id: 'interrupted', title: 'Interruption fixture', kind: 'codex', state: 'idle', chat: true,
    thread: randomUUID(), pane: { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4' } };
  const turn = randomUUID();
  const directory = await mkdtemp(join(tmpdir(), 'workbench-interruption-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'rollout.jsonl');
  const time = '2026-12-11T14:56:19Z';
  const body = 'Any running unified exec processes may still be running in the background.';
  const wrapped = `<turn_aborted>\n${body}\n</turn_aborted>`;
  const prompt = (text, kind) => ({ type: 'response_item', timestamp: time, payload: {
    type: 'message', role: 'user', content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: { content_item_kinds: [kind], turn_id: turn },
  } });
  const event = { type: 'event_msg', timestamp: time, payload: {
    type: 'turn_aborted', reason: 'interrupted', turn_id: turn, duration_ms: 5400,
  } };
  await writeFile(filename, [
    { type: 'session_meta', payload: { id: agent.thread } }, prompt(wrapped, 'user.text'),
    prompt(wrapped, 'generic.turn_aborted'), event,
  ].map((row) => JSON.stringify(row) + '\n').join(''));
  const history = new History(directory);
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'catalog') return { agents: [agent], snapshotAvailable: true };
    if (method === 'history') return history.page(args.thread, args.before, { filename });
    return {};
  }, { locale: 'zh-CN' });
  const query = new URLSearchParams({ agent: agent.id, thread: agent.thread });
  const response = await fetch(origin + '/api/history?' + query);
  assert.equal(response.status, 200);
  const pageData = await response.json();
  assert.deepEqual(pageData.messages.map(({ role, text, workbench }) => ({ role, text, workbench })), [
    { role: 'user', text: wrapped, workbench: undefined },
    { role: 'workbench', text: body, workbench: { kind: 'turnInterrupted' } },
  ]);
  assert.equal(pageData.turn.state, 'stopped');
  assert.equal(pageData.turnTimings[0].durationMs, 5400);

  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1240, height: 844 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    try {
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      const card = page.getByRole('article', { name: '回合已中断', exact: true });
      await card.getByText('命令可能仍在后台运行，也可能已执行了一部分。', { exact: true }).waitFor();
      assert.equal(await card.count(), 1);
      assert.doesNotMatch(await card.innerText(), /turn_aborted|unified exec/);
      const human = page.locator('#messages article.human');
      assert.equal(await human.count(), 1);
      assert.match(await human.innerText(), /<turn_aborted>/);
      assert.match(await page.locator('#messages .turn-timing').innerText(), /已停止/);
    } finally { await page.close(); }
  }
});

test('Codex Hook prompts render in history and arrive through polling without reclassifying pasted prompts', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const agent = { id: 'hook', title: 'Hook fixture', kind: 'codex', state: 'working', chat: true,
    thread: randomUUID(), pane: { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4' } };
  const directory = await mkdtemp(join(tmpdir(), 'workbench-hook-prompt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'rollout.jsonl');
  const runId = 'stop:2:/fixture/' + 'long-name-'.repeat(14) + '/hooks.json';
  const wrap = (text) => `<hook_prompt hook_run_id="${runId}">${text}</hook_prompt>`;
  const raw = 'First line\r\n\r\n  &lt;img src=&quot;https://example.invalid/hook.png&quot;&gt; &amp;lt;\r\nLast line';
  const body = 'First line\r\n\r\n  <img src="https://example.invalid/hook.png"> &lt;\r\nLast line';
  const prompt = (text, provenance, role = 'user', content = [{ type: 'input_text', text }]) => ({
    type: 'response_item', timestamp: '2026-12-15T06:00:24Z', payload: {
      type: 'message', role, content, internal_chat_message_metadata_passthrough: {
        content_item_kinds: ['unknown'], ...(provenance && { content_item_metadata: [{ provenance }] }),
      },
    },
  });
  const hook = { type: 'harness', hook: true };
  const pasted = wrap('Pasted hook markup');
  const quoted = '[Workbench quote v1: notice message 0]\n> ' + pasted
    + '\n[/Workbench quote]\n\nQuestion about the quote';
  const malformed = wrap('Malformed hook') + ' trailing text';
  const records = [
    { type: 'session_meta', payload: { id: agent.thread } },
    prompt(pasted),
    prompt(quoted, { type: 'user', hook: true }),
    prompt(malformed, hook),
    prompt(wrap('Assistant example'), hook, 'assistant'),
    prompt('', hook, 'user', [{ type: 'input_text', text: pasted }, { type: 'input_text', text: 'Unrelated part' }]),
    prompt(wrap(body), { type: 'harness', hook: 'true' }),
    prompt(wrap(raw), hook),
  ];
  const jsonl = (row) => JSON.stringify(row) + '\n';
  const history = new History(directory);
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'catalog') return { agents: [agent], snapshotAvailable: true };
    if (method === 'history') return history.page(args.thread, args.before, { filename });
    return {};
  }, { locale: 'zh-CN' });

  for (const mobile of [false, true]) {
    await writeFile(filename, records.map(jsonl).join(''));
    const page = await browser.newPage({ viewport: { width: mobile ? 320 : 1240, height: 844 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    try {
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      const cards = page.getByRole('article', { name: 'Codex Hook 提示', exact: true });
      const content = cards.first().locator('.hook-prompt-body');
      await cards.first().locator('summary').waitFor();
      assert.equal(await content.isVisible(), false);
      await cards.first().locator('summary').click();
      await content.waitFor();
      assert.equal(await cards.count(), 1);
      assert.equal(await content.textContent(), body);
      assert.equal(await content.evaluate((node) => getComputedStyle(node).whiteSpace), 'pre-wrap');
      assert.equal(await content.locator('a, img').count(), 0);
      assert.equal(await page.locator('#messages .message.human').count(), 5);
      assert.match(await page.locator('#messages .chat-quote-excerpt').innerText(), /<hook_prompt/);
      const run = cards.first().locator('.hook-prompt-run code');
      assert.equal(await run.textContent(), runId);
      assert.equal(await run.evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getBoundingClientRect().right <= node.closest('article').getBoundingClientRect().right;
      }), true);
      await appendFile(filename, jsonl(prompt(wrap('Arrived during the turn'), hook)));
      await cards.nth(1).locator('summary').click();
      await cards.getByText('Arrived during the turn', { exact: true }).waitFor();
      assert.equal(await cards.count(), 2);
    } finally { await page.close(); }
  }
});

test('chat commands work from the keyboard, history preferences persist, and notices follow the palette', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', session: '$2', window: '@3', pane: '%4', windowIndex: 1, index: 0 };
  const agent = { id: 'build', title: 'Build agent', kind: 'codex', state: 'blocked', pane, chat: true,
    thread: '01944000-1111-7777-aaaa-555555555555', blockedReason: 'hook_review' };
  const messages = workbenchHistoryMessages([
    { id: 0, role: 'user', text: '[发布结果]\n候选已就绪。' },
    ...Array.from({ length: 6 }, (_, index) => ({
      id: index + 1, role: 'user', text: Array.from({ length: 6 }, (_, line) => 'Turn ' + (index + 1) + ' line ' + line).join('\n'),
    })),
    { id: 7, role: 'user', text: 'Read AGENTS.md, adopt the subdirection owner role, and carry out the assignment below.\n\n'
      + '[Workbench direction · User assignment]\nCheck the release.' },
    { id: 8, role: 'user', text: '[Workbench direction · Subagent report · %7]\nChecks complete.' },
    { id: 9, role: 'user', text: '[Workbench Inbox · 用户补充]\nKeep this in the original direction.' },
    { id: 10, role: 'user', text: '[Workbench message] ' + JSON.stringify({
      version: 1, id: '28ed0471-72fb-4fe9-9611-db0d9ce784b1:' + agent.thread,
      type: 'confirmation.resolved', sender: { role: 'operator', title: 'Workbench operator' },
      recipient: { thread: agent.thread }, confirmation: '28ed0471-72fb-4fe9-9611-db0d9ce784b1',
      title: 'Verify #15', question: 'Can we proceed?', taskId: 15,
      instruction: 'Apply this answer once. If already handled, do not repeat the action.',
    }) + '\n**Yes.**' },
    { id: 11, role: 'user', text: '[自动巡检 watch-fixture01] Scheduled check found a new result.\nhttps://example.com/check/42\n通知编号 watch-fixture01' },
    { id: 12, role: 'user', text: '[Workbench direction · Expert scope update · %7] Recheck the result.' },
    { id: 13, role: 'user', text: '[Workbench 跨方向依赖 · Sample]\nCheck https://example.com/status' },
    { id: 14, role: 'user', text: '[Workbench direction · 全屏 TUI 切换回执]\nThe switch failed.' },
  ]);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6500);
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, chatQueue: true, agents: [agent],
    }] } });
    if (pathname === '/api/history') return route.fulfill({ json: { messages, before: null } });
    if (pathname === '/api/chat-queue') return route.fulfill({ json: { thread: agent.thread, items: [messages.find(({ id }) => id === 9)] } });
    if (pathname === '/api/confirmations') return route.fulfill({ json: { items: [] } });
    return route.fulfill({ json: { tasks: [] } });
  });
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    const chatPath = new URL(page.url()).pathname;
    const first = page.locator('[data-history-id="1"]');
    const second = page.locator('[data-history-id="2"]');
    await first.locator('[data-collapsed]').waitFor();
    assert.equal(await second.locator('[data-collapsed]').count(), 1);
    const notice = page.getByRole('article', { name: 'Confirmation answered' });
    await notice.getByText('Verify #15').waitFor();
    assert.equal(await notice.locator('.message-content strong').innerText(), 'Yes.');
    assert.doesNotMatch(await notice.innerText(), /already handled|28ed0471/);
    const watch = page.getByRole('article', { name: 'Automated check' });
    assert.equal(await watch.locator('.message-meta strong').innerText(), 'watch-fixture01');
    assert.equal(await watch.getByRole('link').getAttribute('href'), 'https://example.com/check/42');
    assert.doesNotMatch(await watch.locator('.message-content').innerText(), /通知编号/);
    const ordinary = page.locator('[data-history-id="0"]');
    assert.match(await ordinary.locator('.message-content').innerText(), /\[发布结果\][\s\S]*候选已就绪。/);
    assert.equal(await ordinary.locator('.message-meta').count(), 0);
    assert.equal(await page.getByRole('article', { name: 'User assignment' }).locator('.message-content').innerText(), 'Check the release.');
    const notices = page.locator('#messages .workbench-notice');
    assert.equal(await notices.count(), 5);
    assert.equal(await notices.and(page.locator('[data-card-variant="compact"]')).count(), 4);
    assert.equal(await page.locator('.workbench-report.system-message-card[data-card-variant="standard"]').count(), 1);
    assert.deepEqual(await notices.locator('.message-meta svg use').evaluateAll((icons) =>
      [...new Set(icons.map((icon) => icon.getAttribute('href')))]), ['#icon-bell']);
    await notices.getByText('Recheck the result.').waitFor();
    await notices.getByText('The switch failed.').waitFor();
    assert.equal(await notices.getByRole('link', { name: 'https://example.com/status' }).getAttribute('href'),
      'https://example.com/status');
    for (const mode of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: mode });
      await page.waitForFunction((expected) => document.documentElement.dataset.theme === expected, mode);
      for (const [className, color] of [['confirmation', '--terminal-ansi-5'], ['notice[aria-label="Automated check"]', '--terminal-ansi-6'],
        ['assignment', '--assignment-line, var(--state-idle)'], ['report', '--report-line, var(--state-done)']]) {
        assert.equal(await page.locator('.workbench-' + className).evaluate((element, property) => {
          const { borderInlineStartColor, borderInlineStartWidth } = getComputedStyle(element);
          const sample = document.createElement('span');
          element.append(sample);
          sample.style.color = 'var(' + property + ')';
          const expected = getComputedStyle(sample).color;
          sample.remove();
          return borderInlineStartWidth === '3px' && borderInlineStartColor === expected;
        }, color), true, className + ' in ' + mode);
      }
    }
    await page.locator('#chat-activity').click();
    await page.locator('.chat-queue-panel .workbench-notice').getByText('Inbox', { exact: true }).waitFor();
    await page.keyboard.press('Escape');

    const search = page.locator('#workspace-search');
    const input = search.getByRole('combobox');
    const composer = page.locator('#chat-input');
    await page.keyboard.press('ControlOrMeta+k');
    await input.waitFor();
    await input.pressSequentially('focus message');
    assert.equal(await search.getByRole('option', { selected: true }).innerText(), 'Focus message input');
    await input.press('Enter');
    assert.equal(await composer.evaluate((field) => field === document.activeElement), true);
    await page.keyboard.type('Keep this draft');

    const invoker = page.locator('#chat-open-terminal');
    await invoker.press('Enter');
    const terminal = page.locator('#link-panel .side-terminal');
    await terminal.waitFor();
    await page.keyboard.press('ControlOrMeta+k');
    await input.waitFor();
    assert.equal(await search.getByRole('option', { name: 'Focus message input' }).count(), 1);
    await input.pressSequentially('close terminal');
    await input.press('Enter');
    await terminal.waitFor({ state: 'hidden' });
    await page.locator('#link-panel').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.id === 'chat-open-terminal');
    assert.equal(await invoker.evaluate((control) => control === document.activeElement), true);
    assert.equal(new URL(page.url()).pathname, chatPath);
    assert.equal(await composer.inputValue(), 'Keep this draft');

    await page.locator('#modules').click();
    await page.locator('#settings-trigger').click();
    const turns = page.getByRole('spinbutton', { name: 'Recent chat turns to keep expanded' });
    assert.equal(await turns.inputValue(), '5');
    assert.equal(await turns.getAttribute('min'), '1');
    assert.ok((await turns.boundingBox()).width <= 60);
    await turns.press('ArrowUp');
    assert.equal(await turns.inputValue(), '6');
    await turns.fill('14');
    await turns.press('Tab');
    await first.locator('[data-collapsed]').waitFor({ state: 'hidden' });
    await page.reload();
    await notice.waitFor();
    assert.equal(await first.locator('[data-collapsed]').count(), 0);
    await page.locator('#modules').click();
    await page.locator('#settings-trigger').click();
    assert.equal(await turns.inputValue(), '14');
    for (const invalid of ['0', '1.5']) {
      await turns.fill(invalid);
      await turns.press('Tab');
      assert.equal(await turns.inputValue(), '14');
    }
    await turns.fill('1');
    await turns.press('ArrowDown');
    assert.equal(await turns.inputValue(), '1');
    await turns.fill('2');
    await turns.press('Tab');
    assert.equal(await second.locator('[data-collapsed]').count(), 1);
  } finally {
    await page.close();
  }
});

test('Main nav keeps its update badge until the app is current on mobile and desktop', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = { id: 'verify', title: 'Verify upgrade', kind: 'codex', state: 'working',
    pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 320 : 1440, height: 844 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    await page.addInitScript(() => {
      const workers = new EventTarget();
      const controller = { postMessage() {} };
      workers.controller = controller;
      workers.register = async () => ({ update: async () => {} });
      Object.defineProperty(navigator, 'serviceWorker', { value: workers });
      window.reportFixtureVersion = (version) => workers.dispatchEvent(Object.assign(new Event('message'), {
        source: controller, data: { type: 'workbench-version', version },
      }));
    });
    let state = 'working';
    await page.route('**/api/workspace', (route) => route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [{ ...agent, state }],
      agentSessionCreation: true, agentGoalCreation: true, sidebar: { directionLaunch: true },
    }] } }));
    try {
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).waitFor();
      const upgrade = page.getByRole('button', { name: 'Update Workbench', exact: true });
      const navigation = page.locator('#modules');
      const updateBadge = navigation.locator('#navigation-update-badge');
      const brand = navigation.locator('.brand-mark');
      const settings = page.getByRole('button', { name: 'Settings', exact: true });
      const trigger = page.locator('#notification-trigger');
      const center = page.locator('#notification-center');
      const list = center.locator('#notification-list');
      const menu = page.locator('#overlay > .sheet');
      await navigation.click();
      await page.getByRole('heading', { name: 'Main nav', exact: true }).waitFor();
      assert.equal(await upgrade.isVisible(), false);
      const { x, width: menuWidth } = await menu.boundingBox();
      if (mobile) {
        assert.equal(x, 12);
        assert.equal(menuWidth, page.viewportSize().width - 24);
      } else assert.ok(menuWidth >= 224 && menuWidth <= 250);
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      const version = (hash) => page.evaluate((value) => window.reportFixtureVersion(value), hash);
      await version('0011223344556677');
      await version('0011223344556677');
      await updateBadge.waitFor();
      const [dot, mark] = await Promise.all([updateBadge.boundingBox(), brand.boundingBox()]);
      assert.ok(dot.x < mark.x && dot.y < mark.y);
      assert.equal(await navigation.getAttribute('aria-label'), 'Main nav · New version ready');
      assert.equal(await trigger.getAttribute('aria-label'), 'Notifications');
      assert.equal(await page.locator('#notification-count').isVisible(), false);
      const plus = page.locator('#new-agent');
      const controls = [page.locator('#search-trigger'), trigger, page.locator('#kanban-trigger'), plus];
      const bounds = await Promise.all(controls.map((control) => control.boundingBox()));
      assert.ok(bounds.every(({ x, width }, index) => x >= 0 && x + width <= (bounds[index + 1]?.x || (mobile ? 320 : 1440))));
      assert.equal(await upgrade.isVisible(), false);
      await navigation.click();
      await upgrade.waitFor();
      assert.ok(Math.abs((await menu.boundingBox()).width - menuWidth) < 1);
      assert.equal(await upgrade.locator('use').getAttribute('href'), '#icon-upgrade');
      const [label, updateButton, gear] = await Promise.all([
        page.getByRole('heading', { name: 'Main nav', exact: true }).boundingBox(),
        upgrade.boundingBox(), settings.boundingBox(),
      ]);
      const labelGap = updateButton.x - (label.x + label.width);
      assert.ok(labelGap >= 0 && labelGap <= 6);
      assert.ok(updateButton.x + updateButton.width <= gear.x);
      // Measure both controls in the same frame: the sheet may still be
      // animating between separate Playwright boundingBox requests.
      const [updateY, settingsY] = await upgrade.evaluate((button) => [
        button.getBoundingClientRect().y,
        document.querySelector('#settings-trigger').getBoundingClientRect().y,
      ]);
      assert.equal(updateY, settingsY);
      assert.equal(await updateBadge.evaluate((badge) => badge.hidden), false);
      assert.equal(await navigation.getAttribute('aria-label'), 'Main nav · New version ready');
      await page.keyboard.press('Escape');
      await page.locator('#state-filter-trigger').click();
      await menu.waitFor({ state: 'hidden' });
      assert.equal(await upgrade.isVisible(), false);
      await page.keyboard.press('Escape');
      await version('0011223344556677');
      assert.equal(await updateBadge.isVisible(), true);
      state = 'done';
      await page.waitForFunction(() => document.querySelector('#notification-count').textContent === '1');
      await trigger.click();
      assert.equal(await center.getAttribute('data-presentation'), mobile ? 'bottom' : 'anchored');
      const rows = list.locator('.notification-row');
      assert.equal(await rows.count(), 1);
      assert.match(await rows.first().innerText(), /Verify upgrade/);
      await version('1122334455667788');
      await updateBadge.waitFor();
      assert.equal(await rows.count(), 1);
      await center.locator('#notification-clear').click();
      assert.equal(await rows.count(), 0);
      assert.equal(await page.locator('#notification-count').isVisible(), false);
      assert.equal(await updateBadge.isVisible(), true);
      const current = await page.locator('script[type="module"][src^="/app.js"]').evaluate((script) => new URL(script.src).searchParams.get('v'));
      await version(current);
      await updateBadge.waitFor({ state: 'hidden' });
      assert.equal(await navigation.getAttribute('aria-label'), 'Main nav');
      assert.equal(await rows.count(), 0);
      await page.keyboard.press('Escape');
      await center.waitFor({ state: 'hidden' });
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
      await page.waitForFunction(() => document.activeElement?.id === 'notification-trigger');
      await version('aabbccddeeff1122');
      await navigation.click();
      const reloaded = page.waitForEvent('framenavigated', { predicate: (frame) => frame === page.mainFrame() });
      await upgrade.click();
      await reloaded;
      await page.locator('#groups').getByText(agent.title, { exact: true }).waitFor();
      await version('aabbccddeeff1122');
      await updateBadge.waitFor();
      await version(current);
      await updateBadge.waitFor({ state: 'hidden' });
    } finally {
      await page.close();
    }
  }
});

test('pending confirmations share the Agent subtitle with CLI names and keep pinned states aligned', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pins = [
    { id: 'autorun', title: 'Project·AutoRun', confirmationCount: 1 },
    { id: 'review', title: 'Review direction' },
  ].map((item, index) => ({
    ...item, kind: 'codex', state: 'idle', expert: true, direction: item.id, session: item.title,
    team: { direction: true, workers: 2, blocked: 1, done: 0 },
    pane: { key: '1.2.3.' + index, pane: '%' + index, session: '$' + index },
    pinOrderKey: 'pane/1.2.3.' + index,
  }));
  const unpinned = {
    ...pins[0], id: 'solo', title: 'Solo direction', direction: 'solo', session: 'Solo direction',
    team: { direction: true, workers: 0, blocked: 0, done: 0 }, confirmationCount: 2,
    pane: { key: '1.2.3.8', pane: '%8', session: '$8' }, pinOrderKey: 'pane/1.2.3.8',
  };
  for (const mobile of [false, true]) {
    const page = await browser.newPage({
      viewport: { width: mobile ? 390 : 1440, height: 844 }, hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block',
    });
    try {
      await page.route('**/api/workspace', (route) => route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [...pins, unpinned], pinnedAgents: pins,
      }] } }));
      await page.goto(origin + '/agents');
      const first = page.locator('.pinned-records .record-row').filter({ hasText: pins[0].title });
      const second = page.locator('.pinned-records .record-row').filter({ hasText: pins[1].title });
      const subtitle = first.locator('.agent-meta');
      const count = subtitle.locator('.record-confirmation-count');
      assert.equal(await subtitle.textContent(), 'Codex · 1 to confirm');
      assert.equal(await second.locator('.agent-meta').textContent(), 'Codex');
      assert.equal(await page.locator('.record-row').filter({ hasText: unpinned.title })
        .locator('.agent-meta').textContent(), 'Codex · 2 to confirm');
      const marker = await count.boundingBox();
      const line = await subtitle.boundingBox();
      assert.ok(marker.y >= line.y && marker.y + marker.height <= line.y + line.height);
      assert.ok(await subtitle.evaluate((element) => element.scrollWidth <= element.clientWidth));
      assert.notEqual(await count.evaluate((element) => getComputedStyle(element).color),
        await subtitle.evaluate((element) => getComputedStyle(element).color));
      const arrow = await first.locator('.direction-toggle').boundingBox();
      assert.equal(await first.locator('.pin-grip').count(), 0);
      assert.ok(marker.x + marker.width <= arrow.x);
      assert.equal((await first.locator('.record-state').boundingBox()).x,
        (await second.locator('.record-state').boundingBox()).x);
      assert.equal(await first.locator('.record-actions .record-confirmation-count').count(), 0);
    } finally {
      await page.close();
    }
  }
});

test('record menus close and restore focus when desktop or touch rows are replaced', {
  skip: !playwright, timeout: 36_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = (id, title, pane) => ({ id, title, kind: 'codex', state: 'idle',
    pane: { key: '1.2.3.' + pane, pane: '%' + pane, session: '$2', window: '@3' } });
  const first = agent('a', 'First agent', 4);
  const second = agent('b', 'Second agent', 5);
  for (const mobile of [false, true]) {
    const page = await browser.newPage({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
    });
    page.setDefaultTimeout(8000);
    let agents = [first, second];
    let catalogStale = false;
    try {
      await page.route('**/api/workspace', (route) => route.fulfill({ json: {
        nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, catalogStale, agents }],
      } }));
      await page.goto(origin + '/agents');
      const trigger = page.locator('#groups .record-row').filter({ hasText: first.title }).locator('.item-menu');
      const menu = page.locator('#overlay:popover-open, #overlay[open]');
      if (mobile) await trigger.tap(); else await trigger.click();
      await menu.waitFor();
      agents = [first, { ...second, title: 'Updated second agent' }];
      catalogStale = true;
      await page.locator('#groups').getByText('Updated second agent').waitFor();
      await page.locator('#toast[data-node-status]').getByText('Snapshot delayed', { exact: true }).waitFor();
      await menu.waitFor({ state: 'hidden' });
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
      assert.equal(await trigger.evaluate((button) => document.activeElement === button), true);

      if (mobile) await trigger.tap(); else await trigger.click();
      await menu.waitFor();
      agents = [second];
      await trigger.waitFor({ state: 'detached' });
      await menu.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('#list-heading').evaluate((heading) => document.activeElement === heading), true);
    } finally { await page.close(); }
  }
});

test('task revision updates an open detail without discarding its answer or applying a late reply elsewhere', {
  skip: !playwright, timeout: 32_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  t.after(() => page.close());
  const id = '01944000-1111-7777-aaaa-555555555555';
  const item = { id, title: 'Check the source', message: 'Can we proceed?', participants: [{ title: 'Owner', thread: id }] };
  const first = { id: 7, title: 'First task', state: 'in-progress', revision: 1 };
  const second = { id: 8, title: 'Second task', state: 'review', revision: 1 };
  let summary = first;
  let detail = { ...first, confirmations: [item], confirmationSkip: true };
  let held;
  try {
    await page.route('**/api/**', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/session') return route.continue();
      if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [] } });
      if (pathname === '/api/tasks') return route.fulfill({ json: { tasks: [summary, second] } });
      if (pathname === '/api/kanban/7') {
        const task = detail;
        if (held) await held.promise;
        return route.fulfill({ json: task });
      }
      if (pathname === '/api/kanban/8') return route.fulfill({ json: second });
      return route.fulfill({ json: {} });
    });
    await page.goto(origin + '/tasks/7');
    const heading = page.locator('#task-view-title');
    const confirmation = page.locator('#task-view-body .confirmation-item');
    await confirmation.locator('summary').click();
    const draft = confirmation.getByRole('textbox', { name: 'Your answer' });
    await draft.fill('Preserve this answer');
    await draft.evaluate((input) => input.setSelectionRange(2, 7, 'forward'));

    summary = { ...first, revision: 2, title: 'Updated first task', state: 'blocked' };
    detail = { ...summary, confirmations: [{ ...item, message: 'Please verify the updated source.' }] };
    await heading.filter({ hasText: summary.title }).waitFor();
    await confirmation.getByText('Please verify the updated source.').waitFor();
    assert.equal(await draft.inputValue(), 'Preserve this answer');
    assert.deepEqual(await draft.evaluate((input) => [document.activeElement === input, input.selectionStart, input.selectionEnd]),
      [true, 2, 7]);

    const late = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/kanban/7');
    let release;
    held = { promise: new Promise((resolve) => { release = resolve; }) };
    t.after(release);
    summary = { ...summary, revision: 3, title: 'Late first task' };
    detail = { ...detail, ...summary };
    const pending = await late;
    await page.locator('#task-rows').getByRole('link', { name: /Second task/ }).click();
    await heading.filter({ hasText: second.title }).waitFor();
    release();
    const response = await pending.response();
    assert.equal(response.status(), 200);
    assert.equal(await heading.textContent(), second.title);
  } finally { await page.close(); }
});

test('peer task detail shows a single Agent, topics and verification without hierarchy', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  t.after(() => page.close());
  const card = { id: 7, title: 'Peer change', state: 'done', revision: 4, history: [],
    assignee: { title: 'Ada', thread: randomUUID() }, topic: ['Sidebar', 'Navigation'], verification: 'Deployed build passed' };
  await page.route('**/api/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [] } });
    return route.fulfill({ json: pathname === '/api/kanban/7' ? card : { tasks: [card] } });
  });
  await page.goto(origin + '/kanban/7');
  const dialog = page.locator('#kanban-task-dialog');
  await dialog.getByText('Deployed build passed', { exact: true }).waitFor({ timeout: 8000 });
  assert.equal(await dialog.locator('.kanban-assignee').count(), 1);
  assert.match(await dialog.innerText(), /Sidebar · Navigation/);
  assert.doesNotMatch(await page.locator('body').innerText(), /Owner|Executor|负责人|执行者/);
});

test('an open Kanban detail refreshes confirmations with the same task revision and stops when closed', {
  skip: !playwright, timeout: 22_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  t.after(() => page.close());
  await page.clock.install();
  const id = '01944000-1111-7777-aaaa-555555555555';
  const owner = { title: 'Owner', thread: id };
  const item = { id, title: 'Check the source', message: 'Can we proceed?', participants: [owner] };
  let shown = item;
  let reads = 0;
  await page.route('**/api/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [] } });
    if (pathname === '/api/kanban/7') {
      reads++;
      return route.fulfill({ json: { id: 7, title: 'Board task', state: 'review', revision: 1, confirmations: [shown] } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto(origin + '/kanban/7');
  const dialog = page.locator('#kanban-task-dialog');
  await dialog.getByText('Awaiting answer', { exact: true }).waitFor();
  shown = { ...item, resolution: { from: owner, message: 'Approved in another session', via: 'kanban' } };
  await page.clock.fastForward(12500);
  await dialog.getByText('Answered', { exact: true }).waitFor();
  assert.ok(reads >= 2);
  await dialog.locator('#kanban-task-close').click();
  await dialog.waitFor({ state: 'hidden' });
  const closedAt = reads;
  await page.clock.fastForward(13000);
  assert.equal(reads, closedAt);
});

test('machine headings keep Agent and Session counts with node status in the toast', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = (n, title, state) => ({ id: 'agent-' + n, thread: 'thread-' + n, title, state, kind: 'codex',
    pane: { key: '1.2.' + n + '.4', pane: '%' + n, session: '$1', window: '@' + n } });
  const pinned = agent(1, 'Pinned agent', 'idle');
  const worker = agent(2, 'Working agent', 'working');
  const ordinary = agent(3, 'Ordinary agent', 'done');
  const other = { id: '$2', title: 'Other session', windows: [] };
  const sessions = [{ id: '$1', title: 'Release', windows: [] }, other];
  const sidebar = { agentRows: [{ group: 'Release' },
    { id: pinned.id }, { id: worker.id },
    { group: 'Other' }, { id: ordinary.id }] };
  for (const shared of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 780, height: 840 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    let state = 'online';
    let catalogStale = false;
    try {
      await page.route('**/api/**', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/api/session') return route.continue();
        if (url.pathname !== '/api/workspace') return route.fulfill({ json: {} });
        const hidden = url.searchParams.getAll('hide');
        const rows = sidebar.agentRows.filter(({ id }) => id !== ordinary.id || !hidden.includes('done'));
        return route.fulfill({ json: { sharedTasks: shared, nodes: [{
          id: 'local', name: 'Fixture', state, catalogStale, snapshotAvailable: state === 'online',
          agents: state === 'online' ? [pinned, worker, ordinary] : [],
          pinnedAgents: state === 'online' ? [pinned] : [], sidebar: { agentRows: rows }, sessions,
        }] } });
      });
      await page.goto(origin + '/agents');
      await page.getByRole('button', { name: 'View options', exact: true }).click();
      await page.getByRole('group', { name: 'Tree layout', exact: true })
        .getByText('Separate tree for each machine', { exact: true }).click();
      const group = page.locator('#agent-rows > .group');
      const count = group.locator('.group-count');
      const pin = page.locator('#agent-pins .pinned-records');
      const expectCount = async (number) => {
        await count.filter({ hasText: number === 1 ? '1 Agent' : number + ' Agents' }).waitFor({ timeout: 3500 });
        assert.equal(await group.locator('.record-row').count() + await pin.locator('.record-row').count(), number);
      };
      await expectCount(3);
      await page.getByRole('button', { name: 'Filters', exact: true }).click();
      await page.getByRole('group', { name: 'Agent states' }).getByRole('button', { name: /^Done,/ }).click();
      await expectCount(1);
      const row = group.locator('.record-row .record-open');
      await page.keyboard.press('Escape');
      await row.waitFor();
      await settleLayoutFrames(page);
      const before = await row.boundingBox();
      assert.ok(before);
      catalogStale = true;
      await page.reload();
      const notice = page.locator('#toast[data-node-status]');
      await notice.getByText('Snapshot delayed', { exact: true }).waitFor();
      await expectCount(1);
      await page.locator('#workspace[data-layout="list"]').waitFor();
      const listRight = await group.evaluate((element) => element.closest('#list').getBoundingClientRect().right);
      const desktop = await notice.boundingBox();
      assert.ok(desktop.x >= listRight);
      await row.waitFor();
      await settleLayoutFrames(page);
      assert.deepEqual(await row.boundingBox(), before);
      await row.click({ button: 'right', trial: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('#workspace[data-layout="single"]').waitFor();
      const heading = await group.locator('.group-header').boundingBox();
      const mobile = await notice.boundingBox();
      assert.ok(mobile.y >= heading.y + heading.height);
      t.diagnostic(JSON.stringify({ shared, width: 780, listRowShift: 0, listRight, toastLeft: desktop.x,
        mobileHeadingBottom: heading.y + heading.height, mobileToastTop: mobile.y }));
      await page.setViewportSize({ width: 780, height: 840 });
      state = 'offline';
      catalogStale = false;
      await page.reload();
      await page.locator('#toast[data-node-status]').getByText('Offline', { exact: true }).waitFor();
      assert.equal(await count.textContent(), '');
      assert.equal(await group.locator('.empty').isVisible(), false);
      state = 'online';
      await page.goto(origin + '/sessions');
      await count.filter({ hasText: '2 Sessions' }).waitFor();
    } finally { await page.close(); }
  }
});

test('Agents show and filter unsent input across pinned and collapsed conversations and peer lists', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = (n, title, state) => ({ id: 'agent-' + n, thread: randomUUID(), title, state, kind: 'claude',
    conversation: 'terminal', chat: true, pane: { key: '1.2.' + n + '.4', pane: '%' + n, session: '$1', window: '@' + n } });
  const owner = { ...agent(1, 'Release owner', 'idle'), expert: true, direction: 'release' };
  const worker = { ...agent(2, 'Worker with draft', 'working'), direction: 'release' };
  const pinned = agent(3, 'Pinned with attachment', 'done');
  const clean = agent(4, 'No draft', 'idle');
  const sidebar = { agentRows: [{ id: owner.id, team: { direction: true, workers: 1 } },
    { id: worker.id, worker: { direction: true, title: worker.title } }, { id: clean.id }] };
  for (const sharedTasks of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const groups = page.locator('#groups');
    const row = (title) => groups.locator('.record-row').filter({ hasText: title });
    const badge = (title) => row(title).locator('.record-unsent:not([hidden])');
    const trigger = page.getByRole('button', { name: 'Filters', exact: true });
    const filter = page.locator('[data-filter-key="message/unsent"]');
    const machines = page.getByRole('group', { name: 'Machines', exact: true });
    const messages = page.getByRole('group', { name: 'Messages', exact: true });
    const states = page.getByRole('group', { name: 'Agent states', exact: true });
    try {
      await page.addInitScript(({ local, peer }) => {
        if (sessionStorage.getItem('seeded-drafts')) return;
        sessionStorage.setItem('seeded-drafts', 'true');
        localStorage.setItem('workbench-chat-v1/draft/local/thread/' + local, JSON.stringify({ text: 'Saved draft' }));
        localStorage.setItem('workbench-chat-v1/draft/peer/thread/' + peer, JSON.stringify({
          text: '', images: [{ name: 'attachment.png', mime: 'image/png', content: 'AA==' }],
        }));
      }, { local: worker.thread, peer: pinned.thread });
      await page.route('**/api/**', (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname === '/api/session') return route.continue();
        if (pathname !== '/api/workspace') return route.fulfill({ json: {} });
        return route.fulfill({ json: { sharedTasks, nodes: [
          { id: 'local', name: 'Gateway', state: 'online', snapshotAvailable: true, agents: [owner, worker, clean], sidebar },
          { id: 'peer', name: 'Peer', state: 'online', snapshotAvailable: true, agents: [pinned], pinnedAgents: [pinned] },
        ] } });
      });
      await page.goto(origin + '/agents');
      await badge(pinned.title).waitFor();
      assert.equal(await row(worker.title).count(), sharedTasks ? 1 : 0, 'shared boards show peers directly');
      assert.equal(await badge(clean.title).count(), 0);
      assert.equal(await trigger.getAttribute('data-filtered'), null);
      await trigger.click();
      await messages.getByRole('button', { name: 'Has unsent input, 2', exact: true }).click();
      await badge(worker.title).waitFor();
      assert.equal(await filter.getAttribute('aria-pressed'), 'true');
      assert.notEqual(await trigger.getAttribute('data-filtered'), null);
      assert.equal(await row(clean.title).count(), 0);
      assert.equal(await row(owner.title).count(), 0);

      const done = states.getByRole('button', { name: /^Done,/ });
      await done.click();
      await row(worker.title).waitFor({ state: 'detached' });
      await done.click();
      await badge(worker.title).waitFor();
      const local = machines.getByRole('button', { name: 'Gateway', exact: true });
      await local.click();
      await row(pinned.title).waitFor({ state: 'detached' });
      await local.click();
      await badge(pinned.title).waitFor();

      await page.reload();
      await badge(worker.title).waitFor();
      await badge(pinned.title).waitFor();
      assert.equal(await row(clean.title).count(), 0);
      await row(worker.title).locator('.record-open').click();
      const input = page.locator('#chat-input');
      assert.equal(await input.inputValue(), 'Saved draft');
      await badge(worker.title).waitFor();
      await row(pinned.title).locator('.record-open').click();
      await badge(worker.title).waitFor();
      await badge(pinned.title).waitFor();
      await row(worker.title).locator('.record-open').click();
      assert.equal(await input.inputValue(), 'Saved draft');
      await badge(worker.title).waitFor();
      await page.reload();
      await page.waitForFunction(() => document.querySelector('#chat-input')?.value === 'Saved draft');
      await badge(worker.title).waitFor();
      await input.fill('');
      await row(worker.title).waitFor({ state: 'detached' });
      assert.equal(await input.isVisible(), true);
      await badge(pinned.title).waitFor();
      await trigger.click();
      await messages.getByRole('button', { name: 'Has unsent input, 1', exact: true }).click();
      await row(clean.title).waitFor();
      assert.equal(await trigger.getAttribute('data-filtered'), null);
      await trigger.click();
      await input.fill('New draft');
      assert.equal(await badge(worker.title).count(), 0);
      await row(clean.title).locator('.record-open').click();
      await badge(worker.title).waitFor();
      await row(worker.title).locator('.record-open').click();
      await badge(worker.title).waitFor();
      await input.fill('');
      await badge(worker.title).waitFor({ state: 'detached' });
    } finally { await page.close(); }
  }
});

test('Remote peers remain unique across pin changes on desktop and mobile', {
  skip: !playwright, timeout: 40_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const owner = { id: 'owner', title: 'Count Owner', direction: 'release', expert: true, kind: 'codex',
    state: 'idle', pane: { key: '1.2.3.4', pane: '%4' } };
  const executors = ['First', 'Second'].map((title, index) => ({ id: title, thread: title, title, kind: 'codex',
    state: 'idle', pane: { key: '1.2.3.' + index, pane: '%' + (index + 5), window: '@' + (index + 5) } }));
  let pins = [];
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 375 : 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/session') return route.continue();
      if (pathname === '/api/pins') {
        const payload = route.request().postDataJSON();
        assert.equal(payload.node, 'peer');
        assert.equal(payload.target, '@5');
        pins = payload.pinned ? [executors[0]] : [];
        return route.fulfill({ json: {} });
      }
      if (pathname === '/api/workspace') return route.fulfill({ json: { sharedTasks: true,
        directionAssignments: executors.map(({ thread }) => ({ ownerNode: 'local', ownerDirection: 'release',
          executorNode: 'peer', executorThread: thread })),
        nodes: [{ id: 'local', state: 'online', agents: [owner] },
          { id: 'peer', state: 'online', sidebar: {}, agents: executors, pinnedAgents: pins }] } });
      return route.fulfill({ json: {} });
    });
    for (const count of [0, 1, 2, 0]) {
      pins = executors.slice(0, count);
      await page.goto(origin + '/agents');
      const row = page.locator('#groups .record-row').filter({ hasText: owner.title });
      await row.waitFor();
      assert.equal(await row.locator('.direction-toggle').count(), 0);
      for (const { title } of executors) {
        assert.equal(await page.locator('#groups .record-row').filter({ hasText: title }).count(), 1);
      }
      assert.equal(await page.locator('#groups .pinned-records .record-row').count(), count);
    }
    const ownerRow = page.locator('#groups .record-row').filter({ hasText: owner.title });
    const first = () => page.locator('#groups .record-row').filter({ hasText: 'First' });
    await first().locator('.item-menu').click();
    await page.getByRole('button', { name: 'Pin', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#groups .pinned-records')?.textContent.includes('First'));
    assert.doesNotMatch(await ownerRow.innerText(), /2 executors/);
    await page.reload();
    await page.locator('#groups .pinned-records').getByText('First', { exact: true }).waitFor();
    assert.doesNotMatch(await ownerRow.innerText(), /2 executors/);
    await first().locator('.item-menu').click();
    await page.getByRole('button', { name: 'Unpin', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('#groups .pinned-records')?.textContent.includes('First'));
    await page.reload();
    await ownerRow.waitFor();
    assert.doesNotMatch(await ownerRow.innerText(), /2 executors/);
    assert.deepEqual(pins, []);
    await page.close();
  }
});

test('closed Agent menu keeps only dismissal in both languages and themes', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const owner = { id: 'owner', title: 'Fixture Owner', direction: 'fixture', expert: true, kind: 'codex',
    state: 'idle', pane: { key: '1.2.3.4', pane: '%4', session: '$2', window: '@3' } };
  const executor = { id: 'executor', thread: 'executor-thread', title: 'Ended Executor', kind: 'codex',
    direction: owner.direction, terminatedAt: 5000 };
  for (const [locale, labels] of [
    ['en-US', ['Dismiss record']], ['zh-CN', ['移除记录']],
  ]) {
    await t.test(locale, async (t) => {
      const { origin, browser } = await fixture(t, undefined, { locale });
      for (const mobile of [false, true]) {
        const page = await browser.newPage({
          colorScheme: 'light', serviceWorkers: 'block',
          ...(mobile && { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }),
        });
        try {
          page.setDefaultTimeout(5000);
          await page.route('**/api/workspace*', (route) => route.fulfill({ json: {
            sharedTasks: true,
            directionAssignments: [{ ownerNode: 'local', ownerDirection: owner.direction, executorNode: 'local',
              executorThread: executor.thread, active: false }],
            nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true,
              agents: [owner], terminatedAgents: [executor] }],
          } }));
          await page.goto(origin + '/agents');
          const target = page.locator('#groups').getByText(executor.title, { exact: true });
          const sheet = page.locator('#overlay');
          const rows = sheet.locator('#sheet-body > .sheet-row');
          const colors = [];
          for (const theme of ['light', 'dark']) {
            await page.emulateMedia({ colorScheme: theme });
            await page.locator('html[data-theme="' + theme + '"]').waitFor();
            if (mobile) {
              const pointer = { pointerType: 'touch', isPrimary: true };
              await target.dispatchEvent('pointerdown', pointer);
              await sheet.waitFor();
              await target.dispatchEvent('pointerup', pointer);
            } else await target.click({ button: 'right' });
            await sheet.waitFor();
            assert.deepEqual(await rows.locator('.choice').allTextContents(), labels);
            const icons = await rows.locator(':scope > svg.glyph').evaluateAll((glyphs) => glyphs.map((icon) => {
              const { width, height } = getComputedStyle(icon);
              return { name: icon.querySelector('use').getAttribute('href'), hidden: icon.getAttribute('aria-hidden'),
                leading: icon === icon.parentElement.firstElementChild,
                width: parseFloat(width), height: parseFloat(height), color: getComputedStyle(icon).color };
            }));
            assert.deepEqual(icons.map(({ name, hidden, leading, width, height }) => ({ name, hidden, leading, width, height })),
              ['#icon-dismiss-records'].map((name) => ({ name, hidden: 'true', leading: true, width: 16, height: 16 })));
            colors.push(icons[0].color);
            await page.keyboard.press('Escape');
            await sheet.waitFor({ state: 'hidden' });
          }
          assert.notEqual(colors[0], colors[1]);
        } finally { await page.close(); }
      }
    });
  }
});

test('stopped direction history is read-only and stopped records are dismissed together', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const owner = { id: 'owner', thread: 'owner-thread', title: 'Stopped owner', direction: 'release', expert: true,
    kind: 'trae', terminatedAt: 5000 };
  const worker = { id: 'worker', thread: 'worker-thread', title: 'Stopped worker', kind: 'codex',
    direction: 'remote-direction', terminatedAt: 6000 };
  let dismissed = false;
  const handleApi = (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/session') return route.continue();
    if (url.pathname === '/api/history') {
      assert.equal(url.searchParams.get('terminatedAt'), '5000');
      assert.equal(url.searchParams.get('thread'), owner.thread);
      const older = url.searchParams.has('before');
      return route.fulfill({ json: { before: older ? null : 11, messages: older ? [
        { id: 3, role: 'assistant', text: 'Initial analysis' },
        { id: 4, role: 'workbench', text: 'Assigned body', workbench: { kind: 'assignment', source: 'user' } },
        { id: 5, role: 'workbench', text: 'Task body', workbench: { kind: 'task', id: 167, title: 'Parity task' } },
      ] : [
        { id: 14, role: 'assistant', text: 'Final conclusions' },
        { id: 15, role: 'workbench', text: 'Raw interruption text', workbench: { kind: 'turnInterrupted' } },
        { id: 16, role: 'workbench', text: 'The recorded answer', workbench: { kind: 'confirmation', question: 'What did you choose?' } },
        { id: 17, role: 'workbench', text: 'Generic notification body', workbench: { kind: 'system' } },
        { id: 18, role: 'workbench', text: 'Archived hook prompt', workbench: { kind: 'hookPrompt', runId: 'stop:0:/fixture/hooks.json' } },
      ] } });
    }
    if (url.pathname === '/api/direction-roster/dismiss') {
      assert.deepEqual(route.request().postDataJSON(), { node: 'local', agent: owner.thread, terminatedAt: 5000, cascade: 1 });
      dismissed = true;
      return route.fulfill({ json: {} });
    }
    if (url.pathname === '/api/workspace') return route.fulfill({ json: {
      sharedTasks: true,
      directionAssignments: [{ ownerNode: 'local', ownerDirection: 'release', executorNode: 'peer',
        executorThread: worker.thread }],
      nodes: [owner, worker].map((item, index) => ({
        id: index ? 'peer' : 'local', name: index ? 'Peer' : 'Gateway', state: 'online',
        snapshotAvailable: true, agents: [], terminatedAgents: [item],
        dismissedTerminations: dismissed ? [{ id: item.thread, at: item.terminatedAt }] : [],
      })),
    } });
    return route.fulfill({ json: {} });
  };
  for (const mobile of [true, false]) {
    await t.test(mobile ? '390px touch' : 'desktop', async () => {
      const page = await browser.newPage({ serviceWorkers: 'block',
        ...(mobile && { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }) });
      try {
        page.setDefaultTimeout(6500);
        await page.route('**/api/**', handleApi);
        await page.goto(origin + '/agents');
        const row = page.locator('#groups').getByText(owner.title, { exact: true });
        const sheet = page.locator('#overlay');
        await row.click();
        await sheet.getByText('Read-only history', { exact: true }).waitFor();
        const { width } = await sheet.locator('.sheet').boundingBox();
        assert.ok(mobile ? width <= 390 : width > 650);
        const interruption = sheet.getByRole('article', { name: 'Turn interrupted' });
        await interruption.getByText('Commands may still be running in the background or may have partially completed.').waitFor();
        assert.doesNotMatch(await interruption.innerText(), /Raw interruption text/);
        const confirmation = sheet.getByRole('article', { name: 'Confirmation answered' });
        await confirmation.getByText('What did you choose?', { exact: true }).waitFor();
        await confirmation.getByText('The recorded answer', { exact: true }).waitFor();
        await sheet.getByRole('article', { name: 'Workbench message' }).getByText('Generic notification body').waitFor();
        await sheet.locator('.hook-prompt-run summary').click();
        await sheet.getByRole('article', { name: 'Codex Hook prompt' }).getByText('Archived hook prompt').waitFor();
        await sheet.getByRole('button', { name: 'Load older messages' }).click();
        await sheet.getByRole('article', { name: 'User assignment' }).getByText('Assigned body').waitFor();
        await sheet.getByRole('link', { name: 'Parity task' }).waitFor();
        assert.deepEqual(await sheet.locator('.archived-message .markdown').allTextContents(),
          ['Initial analysis\n', 'Final conclusions\n']);
        assert.equal(await sheet.getByRole('textbox').count(), 0);
        if (mobile) return;
        await page.keyboard.press('Escape');
        await row.click({ button: 'right' });
        await sheet.getByText('Dismiss record', { exact: true }).click();
        await row.waitFor({ state: 'hidden' });
      } finally {
        await page.close();
      }
    });
  }
  assert.equal(dismissed, true);
});

test('a completed task opens the original provider history for its ended Executor', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const direction = 'a5f02438-9a91-4bb0-8f33-13dccd3276d9';
  const thread = '3e398b4a-39bf-4e93-8db4-072779eb342c';
  const taskThread = '247206bd-31c0-8bb6-ae54-08f5f74ab323';
  const terminatedAt = 1796961000000;
  const owner = { direction, name: 'Fixture Owner' };
  const executor = { thread: taskThread, title: 'Former Trae Executor', direction };
  const task = { id: 159, title: 'Archived provider task', revision: 6, state: 'done', assignee: executor };
  const page = await browser.newPage({ serviceWorkers: 'block' });
  await page.route('**/api/**', (request) => {
    const url = new URL(request.request().url());
    if (url.pathname === '/api/session') return request.continue();
    if (url.pathname === '/api/workspace') return request.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true,
      agents: [],
      terminatedAgents: [{ id: 'agent-former-executor', ...executor, thread, taskThread, kind: 'trae', terminatedAt }],
    }] } });
    if (url.pathname === '/api/tasks') return request.fulfill({ json: { tasks: [task], sort: 'number-desc' } });
    if (url.pathname === '/api/kanban/159') return request.fulfill({ json: task });
    if (url.pathname === '/api/history') {
      assert.equal(url.searchParams.get('agent'), thread);
      assert.equal(url.searchParams.get('thread'), thread);
      assert.equal(url.searchParams.get('terminatedAt'), String(terminatedAt));
      return request.fulfill({ json: { messages: [{ id: 1, role: 'assistant', text: 'Native history from the ended Executor' }] } });
    }
    return request.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/tasks/159');
    await page.locator('#task-view').getByRole('link', { name: 'Open Agent Former Trae Executor' }).click();
    await page.getByText('Native history from the ended Executor', { exact: true }).waitFor();
  } finally {
    await page.close();
  }
});

test('message filters persist across active and archived conversations on desktop and mobile', {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = { id: 'filter-agent', kind: 'codex', title: 'Filter agent', state: 'idle', chat: true,
    thread: '01944000-1111-7777-aaaa-555555555555', pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
  const secondAgent = { ...agent, id: 'filter-agent-2', title: 'Second agent',
    thread: '01944000-1111-7777-aaaa-666666666666', pane: { ...agent.pane, key: '1.2.3.5', pane: '%5' } };
  const assignee = { title: 'Archived Agent', thread: randomUUID(), node: 'local' };
  const task = { id: 72, title: 'Filter archive', revision: 1, state: 'done',
    assignee, history: [] };
  const initialMessages = [
    { id: 1, role: 'user', text: 'User message' },
    { id: 2, role: 'workbench', text: 'Report body', workbench: { kind: 'report', title: 'Agent' } },
    { id: 3, role: 'workbench', text: 'Task body', workbench: { kind: 'task', id: 3, title: 'Task card' } },
    { id: 4, role: 'workbench', text: 'Future body', workbench: { kind: 'futureType' } },
  ];
  for (const mobile of [false, true]) {
    const messages = [...initialMessages];
    const context = await browser.newContext({ viewport: { width: mobile ? 320 : 1440, height: 844 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.setItem('workbench-chat-v1/message-filter', JSON.stringify(['user', 'assistant', 'task', 'other']));
    });
    page.setDefaultTimeout(6500);
    await page.route('**/api/**', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/session') return route.continue();
      if (url.pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent, secondAgent],
      }] } });
      if (url.pathname === '/api/history') {
        if (url.searchParams.get('thread') === secondAgent.thread) {
          return route.fulfill({ json: { messages: messages.slice(2, 4), stopped: [], before: null } });
        }
        const older = url.searchParams.has('before');
        return route.fulfill({ json: { messages: older ? [{ id: 0, role: 'assistant', text: 'Assistant message' }, ...messages.slice(0, 2)] : messages.slice(2),
          stopped: [], turnTimings: !older && messages.length > 4
            ? [{ id: 5, durationMs: 1000 }, { id: 7, durationMs: 2000 }] : [], before: older ? null : 2 } });
      }
      if (url.pathname === '/api/kanban/72') return route.fulfill({ json: task });
      if (url.pathname === '/api/tasks') return route.fulfill({ json: { tasks: [task] } });
      return route.fulfill({ json: {} });
    });
    try {
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      await page.locator('[data-history-id="3"]').waitFor();
      assert.equal(await page.locator('#message-filter').count(), 0);
      assert.equal(await page.locator('[data-history-id="3"]').isVisible(), true);
      assert.equal(await page.locator('[data-history-id="4"]').isVisible(), true);
      const openFilter = async () => {
        await page.locator('#chat-menu').click();
        await page.locator('#sheet-body').getByRole('button', { name: /Filter messages/ }).click();
      };
      const bounds = await page.locator('#chat-menu').boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= (mobile ? 320 : 1440));
      const filterDialog = page.getByRole('dialog', { name: 'Filters', exact: true });
      const filterPanel = filterDialog.locator('.sheet');
      await openFilter();
      await page.waitForTimeout(400);
      const menuBounds = await filterPanel.boundingBox();
      assert.ok(menuBounds.x >= 0 && menuBounds.x + menuBounds.width <= (mobile ? 320 : 1440));
      if (mobile) assert.ok(menuBounds.y + menuBounds.height > 800);
      else assert.ok(Math.abs(menuBounds.y - (bounds.y + bounds.height)) < 12);
      assert.equal(await filterDialog.locator('.filter-option').count(), 4);
      await page.keyboard.press('Home');
      assert.equal(await page.getByRole('checkbox', { name: 'Tasks', exact: true }).evaluate((el) => document.activeElement === el), true);
      assert.equal(await page.getByRole('button', { name: 'Show all', exact: true }).isVisible(), false);
      await page.mouse.click(4, 300);
      await filterDialog.waitFor({ state: 'hidden' });
      await openFilter();
      await page.waitForTimeout(400);
      const optionBounds = await page.getByRole('checkbox', { name: 'Tasks', exact: true }).boundingBox();
      await page.getByRole('checkbox', { name: 'Tasks', exact: true }).uncheck();
      assert.deepEqual(await page.getByRole('checkbox', { name: 'Tasks', exact: true }).boundingBox(), optionBounds);
      assert.deepEqual(await filterPanel.boundingBox(), menuBounds);
      assert.deepEqual(await page.locator('#chat-menu').boundingBox(), bounds);
      await page.getByRole('checkbox', { name: 'Other system cards', exact: true }).uncheck();
      assert.equal(await page.locator('[data-history-id="3"]').isVisible(), false);
      await page.getByRole('checkbox', { name: 'Tasks', exact: true }).check();
      await page.locator('[data-history-id="3"]').getByRole('link', { name: 'Task card' }).waitFor();
      await page.getByRole('checkbox', { name: 'Tasks', exact: true }).uncheck();
      assert.equal(await page.locator('[data-history-id="4"]').isVisible(), false);
      await page.locator('[data-history-id="2"]').waitFor();
      messages.push({ id: 6, role: 'workbench', text: 'New task', workbench: { kind: 'task', id: 5, title: 'New task' } });
      await page.locator('[data-history-id="6"]').waitFor({ state: 'attached', timeout: 12000 });
      assert.equal(await page.locator('[data-history-id="6"]').isVisible(), false);
      assert.equal(await page.locator('[data-history-id="7"]').isHidden(), true);
      await page.getByRole('checkbox', { name: 'Tasks', exact: true }).check();
      assert.equal(await page.locator('[data-history-id="7"]').isVisible(), true);
      await page.getByRole('checkbox', { name: 'Tasks', exact: true }).uncheck();
      await page.keyboard.press('Escape');
      await filterDialog.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('#chat-menu').getAttribute('aria-expanded'), 'false');
      await page.waitForFunction(() => document.activeElement.id === 'chat-menu');
      assert.equal(await page.locator('#chat-menu').getAttribute('data-filtered'), null);
      await page.locator('#chat-menu').click();
      const labels = await page.locator('#sheet-body button').allTextContents();
      const filterIndex = labels.findIndex((label) => label.includes('Filter messages'));
      const closeIndex = labels.findIndex((label) => /Close/.test(label));
      assert.ok(filterIndex >= 0 && closeIndex > filterIndex);
      await page.keyboard.press('Escape');
      await page.reload();
      if (await page.locator('#groups').getByText(agent.title, { exact: true }).isVisible()) {
        await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      }
      await page.locator('[data-history-id="2"]').waitFor();
      assert.equal(await page.locator('[data-history-id="3"]').isVisible(), false);
      assert.match(await page.locator('#chat-menu').getAttribute('aria-label'), /2/);
      if (mobile) await page.locator('#back').click();
      await page.locator('#groups').getByText(secondAgent.title, { exact: true }).click();
      await page.locator('[data-history-id="3"]').waitFor({ state: 'attached' });
      assert.equal(await page.locator('[data-history-id="3"]').isVisible(), false);
      assert.equal(await page.locator('[data-history-id="4"]').isVisible(), false);
      await openFilter();
      await page.waitForTimeout(400);
      const beforeReset = await filterPanel.boundingBox();
      const beforeResetOption = await page.getByRole('checkbox', { name: 'Tasks', exact: true }).boundingBox();
      await page.getByRole('button', { name: 'Show all', exact: true }).click();
      assert.deepEqual(await filterPanel.boundingBox(), beforeReset);
      assert.deepEqual(await page.getByRole('checkbox', { name: 'Tasks', exact: true }).boundingBox(), beforeResetOption);
      assert.equal(await page.locator('[data-history-id="3"]').isVisible(), true);
      assert.equal(await page.locator('[data-history-id="4"]').isVisible(), true);
      await page.getByRole('checkbox', { name: 'Tasks', exact: true }).uncheck();
      await page.keyboard.press('Escape');
      await page.goto(origin + '/kanban/72');
      await page.locator('#kanban-task-dialog').getByRole('link', { name: /Archived Agent/ }).click();
      const archive = page.locator('.archived-transcript');
      await page.getByRole('button', { name: 'Load older messages' }).click();
      await archive.getByText('Report body').waitFor();
      assert.equal(await archive.getByText('User message').isVisible(), true);
      assert.equal(await archive.getByText('Assistant message').isVisible(), true);
      assert.equal(await archive.getByText('Task body').isVisible(), false);
      const archivedFilter = page.locator('.archived-message-filter');
      await archivedFilter.click();
      assert.equal(await filterDialog.getAttribute('data-presentation'), mobile ? 'bottom' : 'anchored');
      await page.getByRole('button', { name: 'Show all', exact: true }).click();
      assert.equal(await archive.getByText('Task body').isVisible(), true);
      await page.keyboard.press('Escape');
      await filterDialog.waitFor({ state: 'hidden' });
      assert.equal(await archive.isVisible(), true);
      await page.waitForFunction(() => document.activeElement.matches('.archived-message-filter'));
    } finally { await context.close(); }
  }
});

test('closing a pinned Agent with real tmux keeps its shell and stays closed after refresh', {
  skip: !playwright || !process.env.WORKBENCH_TEST_CORE || !process.env.WORKBENCH_TEST_AGENT,
  timeout: 80_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-close-pinned-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  try {
    await tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'sandbox', '/bin/sh');
    const local = new LocalNode({ socket, core: process.env.WORKBENCH_TEST_CORE, observeSnapshot: true });
    local.env.XDG_STATE_HOME = join(directory, 'state');
    local.env.XDG_CONFIG_HOME = join(directory, 'config');
    local.env.XDG_RUNTIME_DIR = join(directory, 'runtime');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(local.env.XDG_RUNTIME_DIR, { mode: 0o700 }));
    const { origin, browser } = await fixture(t, undefined, { local });
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const pane = await tmux('new-window', '-dPF', '#{pane_id}', '-t', 'sandbox', '-n', 'Close fixture', '/bin/sh', '-i');
      const window = await tmux('display-message', '-p', '-t', pane, '#{window_id}');
      await tmux('set-option', '-wt', window, '@agent_focus', '1');
      await tmux('send-keys', '-t', pane, '-l', process.env.WORKBENCH_TEST_AGENT);
      await tmux('send-keys', '-t', pane, 'Enter');
      let entry;
      for (let attempt = 0; attempt < 100; attempt++) {
        const data = await local.catalog(true);
        entry = data.pinnedAgents.find((item) => item.pane?.pane === pane && item.kind === 'codex');
        if (entry) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(entry, 'fixture Agent should be detected and pinned');
      const page = await browser.newPage({ viewport, isMobile: viewport.width < 500, hasTouch: viewport.width < 500, serviceWorkers: 'block' });
      try {
        await page.goto(origin + '/agents');
        const row = page.locator('.pinned-records .record-row').filter({ hasText: entry.title });
        await row.waitFor();
        await row.locator('.item-menu').click();
        const sheet = page.locator('#overlay');
        await sheet.getByRole('button', { name: 'Close Agent', exact: true }).click();
        const confirm = sheet.locator('.sheet-actions').getByRole('button', { name: 'Close Agent', exact: true });
        await confirm.and(sheet.locator('button:enabled')).waitFor();
        const [response] = await Promise.all([page.waitForResponse('**/api/close'), confirm.click()]);
        assert.ok(response.ok(), await response.text());
        await row.waitFor({ state: 'detached' });
        assert.equal(await tmux('show-option', '-wqv', '-t', window, '@agent_focus'), '');
        assert.equal(await tmux('display-message', '-p', '-t', pane, '#{pane_id}'), pane);
        await page.reload();
        await page.locator('#groups').waitFor();
        assert.equal(await page.locator('.pinned-records .record-row').filter({ hasText: entry.title }).count(), 0);
      } finally { await page.close(); }
      await tmux('kill-window', '-t', window);
    }
  } finally {
    try { await tmux('kill-server'); } catch {}
    await rm(directory, { recursive: true, force: true });
  }
});

test('mobile main Terminal reflows a detached tmux window and keeps a shared window readable', {
  skip: !playwright, timeout: 60_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-mobile-reflow-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const script = 'trap \'stty size > "$1"\' WINCH; printf "Mobile fixture\\r\\n"; while :; do IFS= read -r line || continue; printf "input:%s\\r\\n" "$line"; if [ "$line" = history ]; then i=0; while [ "$i" -lt 120 ]; do i=$((i + 1)); printf "history-%03d\\r\\n" "$i"; done; fi; done';
  const sizeFile = join(directory, 'winsize');
  const id = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'sandbox', '-n', 'Mobile fixture', '-x', '100', '-y', '35', '/bin/sh', '-c', script, 'fixture', sizeFile);
  const pane = (await local.panes()).find((item) => item.pane === id);
  const session = { id: pane.session, title: 'Mobile fixture', pane, agentCount: 0,
    windows: [{ id: pane.window, index: pane.windowIndex, title: 'Mobile fixture', panes: [pane] }] };
  const original = local.request.bind(local);
  let sharedOpened = false;
  local.request = async (method, args) => {
    const result = ['open', 'read', 'resize', 'close', 'input'].includes(method) ? await original(method, args) : {};
    if (method === 'open' && !args.exclusive) sharedOpened = true;
    return result;
  };
  const { origin, browser } = await fixture(t, undefined, { local });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
    Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
  } }));
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture',
    state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
  await page.goto(origin + '/sessions');
  await page.locator('#groups').getByText(session.title, { exact: true }).click();
  await page.locator('#groups .pane-row').click();
  const terminal = page.locator('#term');
  const screen = page.locator('#term-screen');
  await page.waitForFunction(() => window.testTerminal?.cols < 80 && window.testTerminal.options.fontSize >= 12.9);
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).click();
  try { await page.waitForFunction(() => window.testTerminal.cols < 80 && window.testTerminal.options.fontSize >= 12.9); }
  catch (error) { console.error('fixture geometry', await page.evaluate(() => ({ cols: window.testTerminal.cols, rows: window.testTerminal.rows, font: window.testTerminal.options.fontSize, hint: document.querySelector('.terminal-width-hint')?.textContent, state: document.querySelector('#term-state')?.textContent, width: document.querySelector('#term-screen')?.clientWidth })), await tmux('display-message', '-p', '-t', id, '#{pane_width} #{pane_height}').catch(() => '<pane unavailable>')); throw error; }
  const narrow = Number(await tmux('display-message', '-p', '-t', id, '#{pane_width}'));
  assert.ok(narrow < 80);
  await t.waitFor(async () => assert.match(await readFile(sizeFile, 'utf8'), new RegExp(' ' + narrow + '\\s*$')));
  await terminal.locator('[data-terminal-form] input').fill('hello');
  await terminal.locator('[data-terminal-form] button[type="submit"]').click();
  await screen.getByText('input:hello', { exact: true }).waitFor();
  await terminal.locator('[data-terminal-form] input').fill('history');
  await terminal.locator('[data-terminal-form] button[type="submit"]').click();
  await page.waitForFunction(() => window.testTerminal.buffer.active.baseY > 60);
  await page.waitForFunction(() => window.testTerminal.buffer.active.viewportY === window.testTerminal.buffer.active.baseY);
  const initialHistory = await page.evaluate(() => window.testTerminal.buffer.active.viewportY);
  const box = await screen.boundingBox();
  const touch = await page.context().newCDPSession(page);
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2, id: 1 };
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, y: point.y + 150 }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForFunction((line) => window.testTerminal.buffer.active.viewportY < line, initialHistory, { timeout: 3000 });
  await page.evaluate(() => window.testTerminal.scrollToBottom());
  // Xterm may synchronize the viewport on a later animation frame. Start
  // the fine-grained gesture only after it has reached the actual live edge.
  await page.waitForFunction(() => window.testTerminal.buffer.active.viewportY === window.testTerminal.buffer.active.baseY);
  await settleLayoutFrames(page);
  const pixelStart = await page.evaluate(() => window.testTerminal.buffer.active.viewportY);
  assert.ok(pixelStart > 10);
  const p = { ...point, id: 2 };
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p] });
  for (let delta = 1; delta <= 80; delta++) {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...p, y: p.y + delta }] });
  }
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForFunction((line) => window.testTerminal.buffer.active.viewportY < line, pixelStart);
  const rowsMoved = pixelStart - await page.evaluate(() => window.testTerminal.buffer.active.viewportY);
  assert.ok(rowsMoved <= 10, '80 pixels of touch movement should not jump ' + rowsMoved + ' lines');
  await settleLayoutFrames(page);
  await page.evaluate(() => window.testTerminal.scrollToLine(15));
  const anchor = await screen.evaluate(lastVisibleTerminalRow);
  assert.match(anchor, /^history-\d{3}$/);
  await page.setViewportSize({ width: 700, height: 390 });
  await page.waitForFunction((cols) => window.testTerminal.cols > cols, narrow);
  await settleLayoutFrames(page);
  await t.waitFor(async () => assert.equal(await screen.evaluate(lastVisibleTerminalRow), anchor), { timeout: 3000, interval: 25 });
  const wide = Number(await tmux('display-message', '-p', '-t', id, '#{pane_width}'));
  assert.ok(wide > narrow);
  const external = spawn('tmux', ['-S', socket, '-C', 'attach-session', '-t', pane.session], { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(external, 'exit');
  try {
    external.stdin.write('refresh-client -C 110x31\n');
    await t.waitFor(() => assert.equal(sharedOpened, true), { timeout: 8000, interval: 50 });
    await sessionActions(page).getByRole('button', { name: 'Release input', exact: true }).waitFor();
    await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width}'), '110'), { timeout: 5000 });
    await terminal.locator('[data-terminal-form] input').fill('shared-native');
    await terminal.locator('[data-terminal-form] button[type="submit"]').click();
    await t.waitFor(async () => assert.match(await tmux('capture-pane', '-p', '-t', id), /input:shared-native/));
    await page.setViewportSize({ width: 320, height: 530 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width}'), '110');
  } finally { external.stdin.end(); await exited; }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await waitForFittedTerminal(t, screen, tmux, id);
  const fitted = await tmux('display-message', '-p', '-t', id, '#{pane_width} #{pane_height}');
  await page.setViewportSize({ width: 160, height: 530 });
  await sessionActions(page).getByRole('button', { name: /The screen is too small/ }).waitFor();
  assert.equal(await page.evaluate(() => window.testTerminal.options.fontSize >= 13), true);
  assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width} #{pane_height}'), fitted);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => !document.querySelector('#detail-terminal-actions .terminal-width-hint:not([hidden])'));
  await page.close();
});

test('mobile Agent terminal preview reflows safely and keeps shared output readable', {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-mobile-preview-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const id = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'sandbox', '-n', 'Preview fixture', '-x', '100', '-y', '35', '/bin/sh', '-i');
  const pane = (await local.panes()).find((item) => item.pane === id);
  const agent = { id: 'fixture', title: 'Preview fixture', kind: 'claude', state: 'idle', chat: true, conversation: 'terminal', pane };
  const session = { id: pane.session, title: 'Preview fixture', pane, agentCount: 1,
    windows: [{ id: pane.window, index: pane.windowIndex, title: 'Preview fixture', panes: [pane] }] };
  const original = local.request.bind(local);
  local.request = (method, args) => ['open', 'read', 'resize', 'close', 'input'].includes(method) ? original(method, args) : {};
  const { origin, browser } = await fixture(t, undefined, { local });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
    Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
  } }));
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture',
    state: 'online', snapshotAvailable: true, sessions: [session], agents: [agent] }] } }));
  await page.goto(origin + '/agents');
  await page.locator('#groups').getByText(agent.title, { exact: true }).click();
  await openAgentTerminal(page);
  const terminal = page.locator('#link-panel .side-terminal');
  const screen = terminal.locator('.terminal-screen');
  await page.waitForFunction(() => window.testTerminal?.cols < 80 && window.testTerminal.options.fontSize >= 13.9);
  await previewActions(page).getByRole('button', { name: 'Release input' }).waitFor();
  await page.waitForFunction(() => window.testTerminal.cols < 80 && window.testTerminal.options.fontSize >= 13.9);
  assert.ok(Number(await tmux('display-message', '-p', '-t', id, '#{pane_width}')) < 80);
  await tmux('send-keys', '-t', id, "i=0; while [ \"$i\" -lt 150 ]; do i=$((i + 1)); printf 'preview-%03d\\n' \"$i\"; done", 'Enter');
  await page.waitForFunction(() => window.testTerminal.buffer.active.baseY > 70);
  await screen.getByText('preview-150', { exact: true }).waitFor();
  await screen.locator('.terminal-initial').waitFor({ state: 'detached' });
  await settleLayoutFrames(page);
  await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width}x#{pane_height}'),
    await page.evaluate(() => `${window.testTerminal.cols}x${window.testTerminal.rows}`)), { timeout: 5000 });
  await page.waitForFunction(() => window.testTerminal.buffer.active.viewportY === window.testTerminal.buffer.active.baseY);
  const box = await screen.boundingBox();
  const touch = await page.context().newCDPSession(page);
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2, id: 1 };
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  for (const distance of [30, 60, 90, 120]) {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, y: point.y + distance }] });
  }
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForFunction(() => window.testTerminal.buffer.active.viewportY < window.testTerminal.buffer.active.baseY);
  const sibling = await tmux('split-window', '-dPF', '#{pane_id}', '-t', id, '/bin/sh');
  await previewActions(page).getByRole('button', { name: /This window is shared or split/ }).waitFor();
  assert.equal(await page.evaluate(() => window.testTerminal.options.fontSize >= 14), true);
  const before = await tmux('display-message', '-p', '-t', id, '#{pane_width} #{pane_height}');
  await page.setViewportSize({ width: 320, height: 530 });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width} #{pane_height}'), before);
  await tmux('kill-pane', '-t', sibling);
  await page.waitForFunction(() => window.testTerminal.cols >= 24 && !document.querySelector('#link-panel .terminal-width-hint:not([hidden])'));
  await page.close();
});

test('mobile older connector does not resize an unverified shared window', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 100, rows: 35,
    windowName: 'Legacy terminal', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'Legacy terminal', pane,
    windows: [{ id: pane.window, index: 1, title: pane.windowName, panes: [pane] }] };
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  let resizes = 0;
  await page.addInitScript(() => Object.defineProperty(window, 'OffscreenCanvas', { value: undefined }));
  await page.addInitScript(() => Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
    Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
  } }));
  await page.routeWebSocket('**/api/terminal?*', (socket) => {
    socket.send(JSON.stringify({ initial: Buffer.from(Array.from({ length: 160 }, (_, i) => 'history-' + i).join('\r\n')).toString('base64'), cols: 100, rows: 35, resizable: true }));
    socket.onMessage((message) => { const { type } = JSON.parse(message); if (type === 'take') socket.send(JSON.stringify({ writable: true })); if (type === 'resize') resizes++; });
  });
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture',
    state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
  await page.goto(origin + '/sessions');
  await page.locator('#groups').getByText(session.title, { exact: true }).click();
  await page.locator('#groups .pane-row').click();
  const terminal = page.locator('#term');
  await sessionActions(page).getByRole('button', { name: /This machine cannot safely fit this terminal/ }).waitFor();
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).tap();
  await sessionActions(page).getByRole('button', { name: 'Release input', exact: true }).waitFor();
  await page.setViewportSize({ width: 320, height: 530 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(resizes, 0);
  assert.equal(await page.evaluate(() => window.testTerminal.options.fontSize >= 13), true);
  const screen = page.locator('#term-screen');
  await screen.evaluate((element) => { element.scrollLeft = 0; });
  const box = await screen.boundingBox();
  const devtools = await page.context().newCDPSession(page);
  const x = box.x + box.width * .8, y = box.y + box.height * .5;
  await devtools.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
  await devtools.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - 120, y, id: 1 }] });
  await devtools.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForFunction(() => document.querySelector('#term-screen').scrollLeft > 0);
  await page.waitForFunction(() => window.testTerminal.buffer.active.baseY >= 125);
  await page.evaluate(() => window.testTerminal.scrollToBottom());
  const before = await page.evaluate(() => window.testTerminal.buffer.active.viewportY);
  // First pan to the top of the oversized grid, then swipe into xterm history.
  for (let i = 0; i < 6; i++) {
    await devtools.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 2 }] });
    await devtools.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 120, id: 2 }] });
    await devtools.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  await page.waitForFunction((line) => window.testTerminal.buffer.active.viewportY < line, before);
  await devtools.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 3 }] });
  await devtools.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 100, id: 3 }] });
  await devtools.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForFunction(() => document.querySelector('#term-screen').scrollTop > 0);
  const anchor = await screen.evaluate(lastVisibleTerminalRow);
  await page.setViewportSize({ width: 390, height: 700 });
  await settleLayoutFrames(page);
  await t.waitFor(async () => assert.equal(await screen.evaluate(lastVisibleTerminalRow), anchor), { timeout: 3000, interval: 25 });
  await page.close();
});

test('mobile terminal explains the current input control before fitting', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 100, rows: 35,
    windowName: 'Shared input', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'Shared input', pane,
    windows: [{ id: pane.window, index: 1, title: pane.windowName, panes: [pane] }] };
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  let socket;
  await page.routeWebSocket('**/api/terminal?*', (connection) => {
    socket = connection;
    socket.send(JSON.stringify({ initial: '', cols: 100, rows: 35, resizable: false, panelResizable: true,
      canControl: true, control: 'other-device' }));
  });
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture',
    state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
  await page.goto(origin + '/sessions');
  await page.locator('#groups').getByText(session.title, { exact: true }).click();
  await page.locator('#groups .pane-row').click();
  const warning = sessionActions(page).locator('.terminal-width-hint');
  await t.waitFor(async () => assert.match(await warning.getAttribute('aria-label'), /Another device controls input/));
  socket.send(JSON.stringify({ control: 'busy' }));
  await t.waitFor(async () => assert.match(await warning.getAttribute('aria-label'), /Input is being released by another device/));
  socket.send(JSON.stringify({ control: null }));
  await t.waitFor(async () => assert.match(await warning.getAttribute('aria-label'), /This machine cannot safely fit this terminal/));
  await page.close();
});

test('mobile fitted Terminal swipes reach interactive applications and respect input ownership', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 40, rows: 20,
    windowName: 'Interactive', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'Interactive', pane,
    windows: [{ id: pane.window, index: 1, title: pane.windowName, panes: [pane] }] };
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(7000);
  await page.addInitScript(() => Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
    Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
  } }));
  const inputs = [];
  let socket;
  await page.routeWebSocket('**/api/terminal?*', (connection) => {
    socket = connection;
    connection.send(JSON.stringify({ initial: Buffer.from('\x1b[?1049hInteractive screen').toString('base64'),
      cols: 40, rows: 20, resizable: true, panelResizable: true, writable: false }));
    connection.onMessage((message) => {
      const packet = JSON.parse(message);
      if (packet.type === 'take') connection.send(JSON.stringify({ writable: true, control: 'owner' }));
      if (packet.type === 'release') connection.send(JSON.stringify({ writable: false, control: null }));
      if (packet.type === 'input') inputs.push(packet.data);
    });
  });
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture',
    state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
  await page.goto(origin + '/sessions');
  await page.locator('#groups').getByText(session.title, { exact: true }).click();
  await page.locator('#groups .pane-row').click();
  const screen = page.locator('#term-screen');
  await page.waitForFunction(() => window.testTerminal?.buffer.active.type === 'alternate');
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).tap();
  await sessionActions(page).getByRole('button', { name: 'Release input', exact: true }).waitFor();
  const touch = await page.context().newCDPSession(page);
  async function swipe(id) {
    const box = await screen.boundingBox();
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2, id };
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, y: point.y + 100 }] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  await swipe(1);
  await t.waitFor(() => assert.ok(inputs.some((data) => data.includes('\x1b[A'))));
  await screen.evaluate((element) => element.dispatchEvent(new KeyboardEvent('keydown', { key: '+', ctrlKey: true, bubbles: true, cancelable: true })));
  await page.waitForFunction(() => document.querySelector('#term-screen').hasAttribute('data-zoomed'));
  await screen.evaluate((element) => { element.scrollTop = 0; });
  inputs.length = 0;
  await swipe(4);
  await t.waitFor(() => assert.ok(inputs.some((data) => data.includes('\x1b[A'))));
  await screen.evaluate((element) => element.dispatchEvent(new KeyboardEvent('keydown', { key: '0', ctrlKey: true, bubbles: true, cancelable: true })));
  await page.waitForFunction(() => !document.querySelector('#term-screen').hasAttribute('data-zoomed'));
  socket.send(JSON.stringify({ data: Buffer.from('\x1b[?1000h\x1b[?1006h').toString('base64') }));
  await page.waitForFunction(() => window.testTerminal.modes.mouseTrackingMode === 'vt200');
  inputs.length = 0;
  await swipe(2);
  await t.waitFor(() => assert.ok(inputs.some((data) => data.includes('\x1b[<64;'))));
  await sessionActions(page).getByRole('button', { name: 'Release input', exact: true }).tap();
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
  inputs.length = 0;
  const unavailable = sessionActions(page).getByRole('button', { name: 'Pan to view the screen. Enable input to scroll within the application.', exact: true });
  for (let attempt = 0; attempt < 8 && !await unavailable.isVisible(); attempt++) {
    await swipe(3 + attempt);
    await settleLayoutFrames(page);
  }
  await unavailable.waitFor();
  assert.deepEqual(inputs, []);
  await page.close();
});

test('mobile touch scroll reaches an interactive program through real tmux', {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-touch-tui-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const id = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'sandbox', '-n', 'Touch TUI', '-x', '100', '-y', '35', '/bin/sh', '-i');
  const pane = (await local.panes()).find((item) => item.pane === id);
  const session = { id: pane.session, title: 'Touch TUI', pane, windows: [{ id: pane.window, index: pane.windowIndex, title: 'Touch TUI', panes: [pane] }] };
  const original = local.request.bind(local);
  local.request = (method, args) => ['open', 'read', 'resize', 'close', 'input', 'scroll'].includes(method) ? original(method, args) : {};
  const { origin, browser } = await fixture(t, undefined, { local });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
    Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
  } }));
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture',
    state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
  await page.goto(origin + '/sessions');
  await page.locator('#groups').getByText(session.title, { exact: true }).click();
  await page.locator('#groups .pane-row').click();
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).tap();
  await sessionActions(page).getByRole('button', { name: 'Release input', exact: true }).waitFor();
  const received = join(directory, 'received');
  const receivedMouse = join(directory, 'received-mouse');
  const program = join(directory, 'tui.py');
  await writeFile(program, `import os, tty\ntty.setraw(0)\nos.write(1, b'\\x1b[?1049hTouch interactive')\ndata = os.read(0, 3)\nopen(${JSON.stringify(received)}, 'wb').write(data)\nos.write(1, b'\\x1b[?1000h\\x1b[?1006h')\ndata = b''\nwhile len(data) < 100 and not data.endswith(b'M'):\n    data += os.read(0, 1)\nopen(${JSON.stringify(receivedMouse)}, 'wb').write(data)\n`);
  await tmux('send-keys', '-l', '-t', id, `python3 '${program}'`);
  await tmux('send-keys', '-t', id, 'Enter');
  await page.waitForFunction(() => window.testTerminal?.buffer.active.type === 'alternate');
  await sessionActions(page).getByRole('button', { name: 'Release input', exact: true }).tap();
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
  const touch = await page.context().newCDPSession(page);
  async function swipe(id) {
    await settleLayoutFrames(page);
    const box = await page.locator('#term-screen').boundingBox();
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2, id };
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    for (const distance of [25, 50, 75, 100]) {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, y: point.y + distance }] });
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  await swipe(1);
  await sessionActions(page).getByRole('button', { name: 'Pan to view the screen. Enable input to scroll within the application.', exact: true }).waitFor();
  await assert.rejects(readFile(received), { code: 'ENOENT' });
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).tap();
  await sessionActions(page).getByRole('button', { name: 'Release input', exact: true }).waitFor();
  await swipe(2);
  await t.waitFor(async () => assert.deepEqual(await readFile(received), Buffer.from('\x1b[A')), { timeout: 5000, interval: 50 });
  await page.waitForFunction(() => window.testTerminal.modes.mouseTrackingMode === 'vt200');
  await swipe(3);
  await t.waitFor(async () => assert.ok((await readFile(receivedMouse)).includes(Buffer.from('\x1b[<64;'))), { timeout: 5000, interval: 50 });
  await page.close();
});

test('mobile input keeps the old grid readable while resize is pending', { skip: !playwright, timeout: 20_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 100, rows: 35,
    windowName: 'Delayed terminal', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'Delayed terminal', pane, windows: [{ id: pane.window, index: 1, title: pane.windowName, panes: [pane] }] };
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  await page.addInitScript(() => Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
    Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
  } }));
  let resize;
  await page.routeWebSocket('**/api/terminal?*', (socket) => {
    socket.send(JSON.stringify({ initial: Buffer.from('Readable old screen').toString('base64'), cols: 100, rows: 35, resizable: true, panelResizable: true, exclusiveView: true, writable: false }));
    socket.onMessage((message) => { const packet = JSON.parse(message); if (packet.type === 'take') socket.send(JSON.stringify({ writable: true })); if (packet.type === 'resize') resize = packet; });
  });
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
  await page.goto(origin + '/sessions');
  await page.locator('#groups').getByText(session.title, { exact: true }).click();
  await page.locator('#groups .pane-row').click();
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).tap();
  await t.waitFor(() => assert.ok(resize));
  assert.equal(await page.evaluate(() => window.testTerminal.options.fontSize >= 13), true);
  assert.equal(await page.locator('#term-screen').evaluate((screen) => screen.scrollWidth > screen.clientWidth), true);
  await page.close();
});

test('exclusive mobile tmux view fits while read-only and restores on close', { skip: !playwright, timeout: 90_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-exclusive-view-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const id = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'sandbox', '-n', 'Exclusive', '-x', '100', '-y', '35', '/bin/sh', '-i');
  await tmux('send-keys', '-t', id, "i=0; while [ $i -lt 160 ]; do i=$((i + 1)); printf 'old-%03d\\n' $i; done", 'Enter');
  await new Promise((resolve) => setTimeout(resolve, 500));
  const pane = (await local.panes()).find((item) => item.pane === id);
  const session = { id: pane.session, title: 'Exclusive', pane, windows: [{ id: pane.window, index: pane.windowIndex, title: 'Exclusive', panes: [pane] }] };
  const original = local.request.bind(local);
  local.request = (method, args) => ['open', 'read', 'resize', 'close', 'input', 'scroll'].includes(method) ? original(method, args) : {};
  const { origin, browser } = await fixture(t, undefined, { local });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
    Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
  } }));
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
  await page.goto(origin + '/sessions');
  await page.locator('#groups').getByText(session.title, { exact: true }).click();
  await page.locator('#groups .pane-row').click();
  await page.waitForFunction(() => window.testTerminal?.cols < 80 && window.testTerminal.options.fontSize >= 12.9);
  assert.ok(Number(await tmux('display-message', '-p', '-t', id, '#{pane_width}')) < 80);
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
  desktop.setDefaultTimeout(10000);
  await desktop.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
  await desktop.goto(origin + '/sessions');
  await desktop.locator('#groups').getByText(session.title, { exact: true }).click();
  await desktop.locator('#groups .pane-row').click();
  await desktop.getByRole('button', { name: 'Enable input', exact: true }).waitFor();
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: false, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
  await desktop.close();
  await page.reload();
  await page.waitForFunction(() => window.testTerminal?.cols < 80 && window.testTerminal.buffer.active.baseY > 60);
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
  const screen = page.locator('#term-screen');
  const box = await screen.boundingBox();
  const touch = await page.context().newCDPSession(page);
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2, id: 1 };
  async function measureSwipe(touchId, label) {
    await waitForFittedTerminal(t, screen, tmux, id);
    await settleLayoutFrames(page);
    await page.waitForFunction(() => {
      const { buffer } = window.testTerminal;
      if (buffer.active.viewportY === buffer.active.baseY) return true;
      window.testTerminal.scrollToBottom();
    });
    await settleLayoutFrames(page);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const startLine = await page.evaluate(() => window.testTerminal.buffer.active.viewportY);
    await page.evaluate(() => {
      window.touchProbe = { start: 0, initial: window.testTerminal.buffer.active.viewportY, frames: [], firstMove: 0, stop: false };
      const screen = document.querySelector('#term-screen');
      screen.addEventListener('touchstart', (event) => { window.touchProbe.startY = event.touches[0].clientY; }, { once: true });
      const movement = (event) => { const p = window.touchProbe; if (!p.start && Math.abs(event.touches[0].clientY - p.startY) >= 18) { p.start = performance.now(); document.removeEventListener('touchmove', movement, true); } };
      document.addEventListener('touchmove', movement, true);
      const frame = (time) => { const p = window.touchProbe; p.frames.push(time); if (p.start && !p.firstMove && window.testTerminal.buffer.active.viewportY < p.initial) p.firstMove = time; if (!p.stop) requestAnimationFrame(frame); };
      requestAnimationFrame(frame);
    });
    const bounds = await screen.boundingBox();
    const pixelPoint = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2, id: touchId };
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pixelPoint] });
    for (let delta = 1; delta <= 80; delta++) await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...pixelPoint, y: pixelPoint.y + delta }] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForFunction(() => window.touchProbe.firstMove > 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const motion = await page.evaluate(() => {
      const p = window.touchProbe; p.stop = true;
      const gaps = p.frames.slice(1).map((value, i) => value - p.frames[i]).sort((a, b) => a - b);
      return { latency: Math.max(0, p.firstMove - p.start), p95: gaps[Math.floor(gaps.length * .95)] || 0, moved: p.initial - window.testTerminal.buffer.active.viewportY, rowHeight: document.querySelector('#term-screen .xterm-screen').offsetHeight / window.testTerminal.rows, base: window.testTerminal.buffer.active.baseY, initial:p.initial, scrollTop:document.querySelector('#term-screen').scrollTop };
    });
    assert.ok(motion.moved > 0 && motion.moved <= 10, JSON.stringify(motion));
    assert.ok(motion.latency < 250 && motion.p95 < 100, JSON.stringify(motion));
    console.log('touch motion ' + label + ' latency/p95/lines:', JSON.stringify(motion));
    assert.ok(startLine > 10);
  }
  await measureSwipe(2, 'view');
  await tmux('copy-mode', '-t', id);
  await page.waitForFunction(() => document.querySelector('#term-screen').hasAttribute('data-tmux-mode'));
  const copyBefore = Number(await tmux('display-message', '-p', '-t', id, '#{scroll_position}'));
  const copyPoint = { ...point, id: 4 };
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [copyPoint] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...copyPoint, y: copyPoint.y + 120 }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sessionActions(page).getByRole('button', { name: 'Pan to view the screen. Enable input to scroll within the application.', exact: true }).waitFor();
  assert.equal(Number(await tmux('display-message', '-p', '-t', id, '#{scroll_position}')), copyBefore,
    'viewing a tmux copy-mode screen must not send scroll commands');
  await tmux('send-keys', '-t', id, '-X', 'cancel');
  await page.waitForFunction(() => !document.querySelector('#term-screen').hasAttribute('data-tmux-mode'));
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).tap();
  await sessionActions(page).getByRole('button', { name: 'Release input', exact: true }).waitFor();
  await measureSwipe(3, 'input');
  await sessionActions(page).getByRole('button', { name: 'Release input', exact: true }).tap();
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
  const before = await page.evaluate(() => window.testTerminal.cols);
  await page.setViewportSize({ width: 700, height: 390 });
  await page.waitForFunction((cols) => window.testTerminal.cols > cols, before);
  // A frozen tab cannot send a heartbeat or a visibility event. Its viewer
  // expires server-side and the tmux hook restores the previous size.
  await touch.send('Emulation.setScriptExecutionDisabled', { value: true });
  try {
    await t.waitFor(async () => {
      assert.equal(await tmux('display-message', '-p', '-t', pane.session, '#{session_attached}'), '0');
      assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width}x#{pane_height}'), '100x35');
    }, { timeout: 22000, interval: 200 });
  } finally { await touch.send('Emulation.setScriptExecutionDisabled', { value: false }); }
  await page.close();
});

test('terminal input transitions keep the state button and rendering stable', { skip: !playwright, timeout: 45_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 40, rows: 30, windowName: 'Switch', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'Switch fixture', pane, windows: [{ id: pane.window, index: 1, title: 'Switch', panes: [pane] }] };
  for (const viewport of [{ width: 390, height: 844 }, { width: 700, height: 390 }, { width: 1440, height: 900 }]) {
    const mobile = viewport.width < 800;
    const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    try {
      await page.addInitScript(() => Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
        Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
      } }));
      await page.routeWebSocket('**/api/terminal?*', (socket) => {
        socket.send(JSON.stringify({ initial: Buffer.from('Ready').toString('base64'), cols: 40, rows: 30,
          panelResizable: true, exclusiveView: true, writable: false }));
        socket.onMessage((message) => {
          const packet = JSON.parse(message);
          if (packet.type === 'take' || packet.type === 'release') setTimeout(() => socket.send(JSON.stringify({ writable: packet.type === 'take' })), 500);
          if (packet.type === 'resize') setTimeout(() => socket.send(JSON.stringify({ initial: Buffer.from('Ready').toString('base64'),
            cols: packet.cols, rows: packet.rows, panelResizable: true })), 80);
        });
      });
      await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture',
        state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
      await page.goto(origin + '/sessions');
      await page.locator('#groups').getByText('Switch fixture', { exact: true }).click();
      await page.locator('#groups .pane-row').click();
      const actions = sessionActions(page);
      const button = actions.locator('[data-terminal-control]');
      await actions.getByRole('button', { name: 'Enable input', exact: true }).waitFor();
      await page.waitForTimeout(900);
      async function transition(from, to, pending) {
        const original = await button.boundingBox();
        await page.evaluate(() => {
          window.switchSamples = [];
          window.captureSwitch = true;
          const tick = () => {
            if (!window.captureSwitch) return;
            const screen = document.querySelector('#term-screen');
            const button = document.querySelector('#detail-terminal-actions [data-terminal-control]');
            const rect = button.getBoundingClientRect();
            window.switchSamples.push({ fixed: screen.hasAttribute('data-fixed-grid'), font: window.testTerminal.options.fontSize,
              cols: window.testTerminal.cols, rows: window.testTerminal.rows, left: rect.left, width: rect.width,
              pending: button.hasAttribute('data-pending'), opacity: getComputedStyle(button.querySelector('[data-terminal-state]')).opacity });
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
        await actions.getByRole('button', { name: from, exact: true }).click();
        const waiting = actions.getByRole('button', { name: pending, exact: true });
        await waiting.waitFor();
        assert.equal(await waiting.getAttribute('aria-busy'), 'true');
        assert.equal(await waiting.locator('[data-terminal-state]').getAttribute('aria-live'), 'polite');
        await actions.getByRole('button', { name: to, exact: true }).waitFor();
        await page.waitForTimeout(900);
        const samples = await page.evaluate(() => { window.captureSwitch = false; return window.switchSamples; });
        assert.ok(samples.some((sample) => sample.pending && sample.opacity === '0'));
        assert.ok(samples.every((sample) => !sample.fixed), JSON.stringify(samples));
        assert.equal(new Set(samples.map((sample) => sample.font)).size, 1, JSON.stringify(samples));
        assert.ok(samples.every((sample) => Math.abs(sample.left - original.x) < 1 && Math.abs(sample.width - original.width) < 1));
        assert.ok(new Set(samples.map((sample) => sample.rows)).size <= 2, JSON.stringify(samples));
      }
      assert.equal(await button.locator('[data-terminal-state]').textContent(), 'Viewing');
      await transition('Enable input', 'Release input', 'Enabling input…');
      assert.equal(await button.locator('[data-terminal-state]').textContent(), 'Controlling');
      await transition('Release input', 'Enable input', 'Releasing input…');
      assert.equal(await button.locator('[data-terminal-state]').textContent(), 'Viewing');
    } finally { await page.close(); }
  }
});

test('terminal actions keep short Chinese labels and accessible transition status on narrow screens', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { origin, browser } = await fixture(t, undefined, { locale: 'zh-CN' });
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 80, rows: 24 };
  const agent = { id: 'fixture', title: '终端夹具', kind: 'claude', state: 'idle', chat: true, conversation: 'terminal', pane };
  const page = await browser.newPage({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  try {
    await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture',
      state: 'online', snapshotAvailable: true, agents: [agent] }] } }));
    await page.routeWebSocket('**/api/terminal?*', (socket) => {
      socket.send(JSON.stringify({ initial: Buffer.from('Ready').toString('base64'), cols: 80, rows: 24, panelResizable: false, writable: false }));
      socket.onMessage((message) => {
        const packet = JSON.parse(message);
        if (packet.type === 'take' || packet.type === 'release') setTimeout(() => socket.send(JSON.stringify({ writable: packet.type === 'take' })), 300);
      });
    });
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).tap();
    if (await page.locator('#chat-header-terminal').isVisible()) await openAgentTerminal(page);
    else { await page.locator('#chat-menu').filter({ visible: true }).first().tap(); await page.getByText('Agent 终端', { exact: true }).filter({ visible: true }).last().tap(); }
    const actions = previewActions(page);
    const button = actions.locator('[data-terminal-control]');
    const links = actions.getByRole('button', { name: '链接', exact: true });
    await links.waitFor();
    assert.equal(await links.getAttribute('data-tooltip'), '链接');
    assert.equal(await links.locator('svg use').getAttribute('href'), '#icon-terminal-chain-link');
    await actions.getByRole('button', { name: '启用输入', exact: true }).waitFor();
    assert.equal(await button.locator('[data-terminal-state]').textContent(), '观看中');
    await page.locator('#link-panel').evaluate((panel) => Promise.all(panel.getAnimations().map((animation) => animation.finished)));
    const bounds = await button.boundingBox();
    await actions.getByRole('button', { name: '启用输入', exact: true }).tap();
    const waiting = actions.getByRole('button', { name: '正在启用输入…', exact: true });
    await waiting.waitFor();
    assert.equal(await waiting.getAttribute('aria-busy'), 'true');
    assert.equal(await waiting.locator('[data-terminal-state]').evaluate((span) => getComputedStyle(span).opacity), '0');
    await actions.getByRole('button', { name: '释放输入', exact: true }).waitFor();
    assert.equal(await button.locator('[data-terminal-state]').textContent(), '控制中');
    const after = await button.boundingBox();
    assert.ok(Math.abs(after.x - bounds.x) < 1 && Math.abs(after.width - bounds.width) < 1, JSON.stringify({ bounds, after }));
  } finally { await page.close(); }
});

test('related task cards support desktop and touch navigation in the board and workspace', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const core = process.env.WORKBENCH_TEST_CORE;
  for (const mobile of [false, true]) {
    const tasks = [
      { id: 1, title: 'Document field changes', state: 'todo', revision: 1 },
      { id: 2, title: 'Verify historical card', state: 'done', revision: 2 },
    ];
    let linked = false;
    const request = (method, args) => {
      if (method === 'snapshot') return { agents: [], sessions: [] };
      if (method === 'tasks') return { tasks };
      if (method === 'kanban') {
        if (!args.id) return { tasks: tasks.filter((task) => !args.state || task.state === args.state), next: null };
        const card = tasks.find(({ id }) => id === Number(args.id));
        const relatedTasks = linked ? tasks.filter((task) => task !== card)
          .map(({ id, title, state }) => ({ id, title, state, nodes: ['local'] })) : [];
        return { ...card, relatedTasks };
      }
      return {};
    };
    let local;
    if (core) {
      const directory = await mkdtemp(join(tmpdir(), 'wb-related-cards-'));
      t.after(() => rm(directory, { recursive: true, force: true }));
      const { mkdir } = await import('node:fs/promises');
      local = new LocalNode({ socket: join(directory, 'unused.sock'), core });
      local.env.XDG_STATE_HOME = join(directory, 'state');
      local.env.XDG_CONFIG_HOME = join(directory, 'config');
      local.env.XDG_RUNTIME_DIR = join(directory, 'runtime');
      const board = join(local.env.XDG_STATE_HOME, 'tmux-agent-workbench', 'kanban');
      await mkdir(local.env.XDG_RUNTIME_DIR, { mode: 0o700 });
      await mkdir(board, { recursive: true, mode: 0o700 });
      const cards = tasks.map((task) => ({ ...task, description: 'Existing card', history: [] }));
      await writeFile(join(board, 'tasks.json'), JSON.stringify({
        tasks: Object.fromEntries(cards.map((task) => [task.id, task])), retrospectives: [],
      }));
    } else {
      local = { request, cleanup() {}, close() {}, kanbanCall(input) {
        assert.equal(input.mode, 'set-relation');
        assert.deepEqual([input.task, input.target].sort(), [1, 2]);
        linked = input.linked;
        return { changed: true };
      } };
    }
    const { origin, browser } = await fixture(t, undefined, { local });
    const page = await browser.newPage({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
    });
    const activate = (element) => mobile ? element.tap() : element.click();
    page.setDefaultTimeout(5000);
    try {
      for (const mode of ['split', 'link', 'board']) {
        const split = mode === 'split';
        const prefix = split ? '/tasks/' : mode === 'link' ? '/kanban/' : '/tasks?board=1&task=';
        if (mode === 'board') {
          await page.goto(origin + '/tasks?board=1');
          await activate(page.locator('#kanban-board-dialog').getByText('Document field changes', { exact: true }));
        } else await page.goto(origin + prefix + '1');
        const details = page.locator(split ? '#task-view' : '#kanban-task-dialog[open]');
        await activate(details.getByRole('button', { name: 'Add related task' }));
        const search = details.getByRole('searchbox', { name: 'Search by title or task number' });
        await search.fill('document');
        await details.getByText('No matching tasks').waitFor();
        await search.fill(mobile ? '＃２' : 'historical');
        const candidate = details.getByRole('button', { name: /Verify historical card/ });
        if (mobile) await candidate.tap();
        else {
          await candidate.waitFor();
          await search.press('Enter');
        }
        const other = details.getByRole('link', { name: /Verify historical card.*Done/ });
        await activate(other);
        await page.waitForURL(origin + prefix + '2');
        const previous = details.getByRole('link', { name: /Document field changes.*To do/ });
        await previous.waitFor();
        await page.goBack();
        await other.waitFor();
        assert.equal(page.url(), origin + prefix + '1');
        await page.goForward();
        await previous.waitFor();
        assert.equal(page.url(), origin + prefix + '2');
        await activate(details.getByRole('button', { name: 'Remove relation to Document field changes' }));
        await previous.waitFor({ state: 'detached' });
        await page.goBack();
        await details.getByRole('button', { name: 'Add related task' }).waitFor();
        await other.waitFor({ state: 'detached' });
      }
    } finally {
      await page.close();
    }
  }
});

test('a shared large alternate-screen grid stays readable and pans without input', { skip: !playwright, timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-readable-grid-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const id = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'fixture', '-x', '318', '-y', '75', '/bin/sh', '-i');
  await tmux('split-window', '-h', '-p', '17', '-t', id, 'sleep 300');
  await tmux('send-keys', '-t', id, "printf '\\033[?1049hREADABLE-ALTERNATE'; cat", 'Enter');
  await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', id, '#{alternate_on}'), '1'));
  const pane = (await local.panes()).find((item) => item.pane === id);
  const session = { id: pane.session, title: 'Large shared grid', pane,
    windows: [{ id: pane.window, index: pane.windowIndex, title: 'Shell', panes: (await local.panes()).filter((item) => item.window === pane.window) }] };
  const calls = [];
  const original = local.request.bind(local);
  local.request = (method, args) => {
    if (['input', 'scroll', 'resize'].includes(method)) calls.push(method);
    return ['open', 'read', 'resize', 'close', 'input', 'scroll'].includes(method) ? original(method, args) : {};
  };
  const { origin, browser } = await fixture(t, undefined, { local });
  const agent = { id: 'large-grid-agent', title: 'Large grid agent', kind: 'codex', state: 'idle', chat: true, conversation: 'terminal', pane };
  for (const [mobile, preview] of [[false, false], [true, false], [false, true], [true, true]]) {
    const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(8000);
    try {
      await page.addInitScript(() => { Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
        Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
      } }); });
      await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [agent] }] } }));
      await page.goto(origin + (preview ? '/agents' : '/sessions'));
      await page.evaluate(() => { window.gridFrames = []; const tick = () => { const x = window.testTerminal; if (x?.element) window.gridFrames.push({ font: x.options.fontSize, visibility: getComputedStyle(x.element).visibility }); requestAnimationFrame(tick); }; requestAnimationFrame(tick); });
      if (preview) {
        await page.locator('#groups').getByText(agent.title, { exact: true }).click();
        if (await page.locator('#chat-header-terminal').isVisible()) await openAgentTerminal(page);
        else { await page.locator('#chat-menu').filter({ visible: true }).first().click(); await page.getByText('Agent terminal', { exact: true }).filter({ visible: true }).last().click(); }
        // Opening Agent terminal now requests input. Pan only after returning to Viewing.
        await previewActions(page).getByRole('button', { name: 'Release input', exact: true }).click();
        await previewActions(page).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
      } else {
        await page.locator('#groups').getByText(session.title, { exact: true }).click();
        await page.locator('#groups .pane-row').first().click();
      }
      const screen = page.locator(preview ? '#link-panel .terminal-screen' : '#term-screen');
      await screen.locator('.terminal-initial').waitFor({ state: 'detached' });
      await page.waitForFunction(() => window.gridFrames.some((frame) => frame.visibility === 'visible'));
      assert.ok(await page.evaluate(() => window.testTerminal.options.fontSize >= 13), 'fixed large grid remains readable');
      assert.ok(await page.evaluate(() => window.gridFrames.filter((frame) => frame.visibility === 'visible').every((frame) => frame.font >= 13)), 'no small visible first frame');
      assert.equal(await screen.getAttribute('data-fixed-grid'), '');
      assert.ok(await screen.evaluate((el) => el.scrollWidth > el.clientWidth && el.scrollHeight > el.clientHeight));
      await screen.evaluate((el) => el.scrollTo(0, 0));
      const box = await screen.boundingBox();
      if (mobile) {
        const touch = await page.context().newCDPSession(page);
        const point = { x: box.x + 200, y: box.y + 200, id: 1 };
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, x: point.x - 120, y: point.y - 120 }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await page.mouse.move(box.x + 120, box.y + 120);
        await page.mouse.wheel(120, 120);
      }
      await page.waitForFunction((selector) => { const el = document.querySelector(selector); return el.scrollLeft > 0 && el.scrollTop > 0; }, preview ? '#link-panel .terminal-screen' : '#term-screen');
      await page.evaluate(() => { window.continuousFonts = []; window.recordFonts = true; const tick = () => { if (!window.recordFonts) return; window.continuousFonts.push(window.testTerminal.options.fontSize); requestAnimationFrame(tick); }; requestAnimationFrame(tick); });
      const actions = preview ? previewActions(page) : sessionActions(page);
      await actions.getByRole('button', { name: 'Full screen', exact: true }).click();
      await page.waitForTimeout(250);
      if (mobile) { await page.setViewportSize({ width: 700, height: 390 }); await page.waitForTimeout(250); }
      await actions.getByRole('button', { name: 'Exit full screen', exact: true }).click();
      await page.waitForTimeout(350);
      const fonts = await page.evaluate(() => { window.recordFonts = false; return window.continuousFonts; });
      assert.ok(fonts.length > 5 && fonts.every((font) => font >= 13), 'fullscreen and rotation never flash a tiny font');
      const sizes = await screen.evaluate((el) => new Promise((resolve) => {
        const samples = []; const start = performance.now();
        const tick = () => { samples.push([el.clientWidth, el.clientHeight, el.scrollWidth, el.scrollHeight].join('x'));
          if (performance.now() - start < 350) requestAnimationFrame(tick); else resolve(samples); };
        requestAnimationFrame(tick);
      }));
      assert.ok(sizes.length > 5 && new Set(sizes).size === 1, 'fixed grid and scrollbar dimensions settle without oscillation');
      assert.deepEqual(calls, [], 'Viewing never sends input, mouse scroll or resize to a shared pane');
      assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width}x#{pane_height}'), `${pane.cols}x${pane.rows}`);
    } finally { await page.close(); }
  }
});

test('folding a touch workspace preserves sheets, draft, keyboard clearance and preview', { skip: !playwright, timeout: 30_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = { id: 'diagram-fixture', title: 'Diagram fixture', kind: 'codex', state: 'idle', chat: true,
    thread: '01944000-1111-7777-aaaa-555555555555', pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
  const page = await browser.newPage({ viewport: { width: 344, height: 882 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(6500);
  try {
    const graph = 'flowchart TD\nA --> B';
    await page.route('**/api/**', (route) => {
      switch (new URL(route.request().url()).pathname) {
        case '/api/session': return route.continue();
        case '/api/workspace': return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent] }] } });
        case '/api/history': return route.fulfill({ json: { messages: [{ id: 1, role: 'assistant', text: '```mermaid\n' + graph + '\n```' }], before: null } });
        default: return route.fulfill({ json: {} });
      }
    });
    const resize = async (width, height, layout) => {
      await page.setViewportSize({ width, height });
      await page.locator('#workspace[data-layout="' + layout + '"]').waitFor();
      await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
    };
    await page.goto(origin + '/agents');
    const filter = page.locator('#state-filter-popover');
    await page.locator('#state-filter-trigger').tap();
    for (const [width, height, layout, presentation] of [
      [344, 882, 'single', 'bottom'], [720, 840, 'list', 'centered'],
      [820, 390, 'list', 'bottom'], [820, 880, 'list', 'centered'], [344, 882, 'single', 'bottom'],
    ]) {
      await resize(width, height, layout);
      await page.waitForFunction((mode) => {
        const dialog = document.querySelector('#state-filter-popover');
        return dialog.open && dialog.dataset.presentation === mode;
      }, presentation);
    }
    await page.keyboard.press('Escape');
    await filter.waitFor({ state: 'hidden' });
    await page.locator('#groups').getByText(agent.title, { exact: true }).tap();
    const input = page.locator('#chat-input');
    await input.fill('unsubmitted draft');
    for (const width of [680, 720, 820, 960, 344]) {
      await resize(width, 840, width === 344 ? 'single' : 'list');
      assert.equal(await input.inputValue(), 'unsubmitted draft');
      const visible = await input.evaluate((field) => {
        const vp = visualViewport;
        Object.defineProperty(vp, 'height', { configurable: true, value: innerHeight - 320 });
        vp.dispatchEvent(new Event('resize'));
        const bottom = field.getBoundingClientRect().bottom;
        delete vp.height;
        vp.dispatchEvent(new Event('resize'));
        return bottom > 0 && bottom <= innerHeight - 320;
      });
      assert.ok(visible, 'composer above keyboard at ' + width);
    }
    await page.locator('.diagram-trigger').first().tap();
    await page.locator('#link-panel').waitFor();
    await resize(720, 840, 'preview');
    await page.locator('#toggle-preview-list').tap();
    await page.locator('#list').waitFor();
    assert.ok(await page.locator('#link-panel').isVisible());
    await page.locator('#groups').getByText(agent.title, { exact: true }).tap();
    await input.waitFor();
    await resize(960, 720, 'three');
    const cdp = await page.context().newCDPSession(page);
    const metrics = { width: 960, height: 720, deviceScaleFactor: 1, mobile: true };
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...metrics,
      displayFeature: { orientation: 'vertical', offset: 470, maskLength: 20 } });
    await page.locator('#workspace[data-segmented][data-layout="preview"]').waitFor();
    assert.equal((await page.locator('#detail').boundingBox()).width, 470);
    assert.equal((await page.locator('#link-panel').boundingBox()).x, 490);
    await cdp.send('Emulation.setDeviceMetricsOverride', metrics);
    await page.locator('#workspace[data-layout="three"]').waitFor();
    await resize(344, 882, 'single');
    assert.equal(await input.inputValue(), 'unsubmitted draft');
  } finally {
    await page.close();
  }
});

async function openTestDiagram(page, origin, direction, mobile = false) {
  const agent = { id: 'diagram-fixture', title: 'Diagram fixture', kind: 'codex', state: 'idle', chat: true,
    thread: '01944000-1111-7777-aaaa-555555555555', pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
  const graph = 'flowchart ' + (direction) + '\n' +
    Array.from({ length: 13 }, (_, n) => 'N' + n + '[Process step ' + n + ']').join(' --> ');
  await page.route('**/api/**', (route) => {
    switch (new URL(route.request().url()).pathname) {
      case '/api/session': return route.continue();
      case '/api/workspace': return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent] }] } });
      case '/api/history': return route.fulfill({ json: { messages: [{ id: 1, role: 'assistant', text: '```mermaid\n' + graph + '\n```' }], before: null } });
      default: return route.fulfill({ json: {} });
    }
  });
  await page.goto(origin + '/agents');
  await page.locator('#groups').getByText(agent.title, { exact: true }).click();
  const open = page.getByRole('button', { name: 'Preview diagram', exact: true });
  if (mobile) await open.tap(); else await open.click();
  const tab = page.locator('#link-tabs').getByRole('tab', { name: 'Mermaid diagram' });
  await tab.waitFor();
  const image = page.locator('.link-document > .mermaid-figure img');
  await image.waitFor();
  await image.evaluate((img) => img.decode());
  return { image, graph, tab };
}

test('Panel separators restore independent widths and horizontal Mermaid fills the available frame', { skip: !playwright, timeout: 30_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1600, height: 850 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6500);
  try {
    const { image } = await openTestDiagram(page, origin, 'LR');
    const list = page.locator('[data-resize-panel="list"]');
    const preview = page.locator('[data-resize-panel="preview"]');
    const widths = () => Promise.all([list, preview].map((el) => el.getAttribute('aria-valuenow')));
    const visibleWidth = () => image.evaluate((img) => {
      const viewport = img.parentElement;
      const frame = viewport.parentElement;
      return {
        actual: viewport.clientWidth, expected: frame.clientWidth - 2 * parseFloat(getComputedStyle(frame).paddingLeft),
        overflow: viewport.scrollWidth > viewport.clientWidth,
      };
    });
    const initial = await widths();
    const before = await visibleWidth();
    assert.equal(before.actual, before.expected);
    assert.ok(before.overflow);
    await list.press('ArrowRight');
    await preview.press('Shift+ArrowLeft');
    const resized = await widths();
    assert.notEqual(resized[0], initial[0]);
    assert.notEqual(resized[1], initial[1]);
    const after = await visibleWidth();
    assert.equal(after.actual, after.expected);
    assert.ok(after.actual > before.actual);
    await list.dblclick();
    assert.deepEqual(await widths(), [initial[0], resized[1]]);
    await preview.dblclick();
    assert.deepEqual(await widths(), initial);
    assert.deepEqual(await visibleWidth(), before);
    assert.equal(await page.evaluate(() => localStorage.getItem('workbench.panel-widths')), null);
    await preview.press('Home');
    await preview.press('Enter');
    assert.deepEqual(await widths(), initial);
  } finally { await page.close(); }
});

test('Mermaid previews keep labels readable, use pane height and honor reduced motion', { skip: !playwright, timeout: 30_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1440, height: 850 }, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    await page.emulateMedia({ reducedMotion: mobile ? 'reduce' : 'no-preference' });
    try {
      const { image, graph, tab } = await openTestDiagram(page, origin, mobile ? 'LR' : 'TD', mobile);
      const size = () => image.evaluate((img) => {
        const panel = img.closest('.link-document');
        const viewport = img.closest('.diagram-viewport');
        const { width, height } = img.getBoundingClientRect();
        return {
          scale: width / Number(img.getAttribute('width')), height,
          horizontal: viewport.scrollWidth > viewport.clientWidth, vertical: panel.scrollHeight > panel.clientHeight,
          overflow: panel.scrollWidth - panel.clientWidth, animation: getComputedStyle(viewport).animationName,
        };
      });
      const first = await size();
      assert.ok(first.scale >= .99);
      assert.ok(first.overflow <= 1);
      assert.equal(first.horizontal, mobile);
      assert.equal(first.vertical, !mobile);
      assert.equal(first.animation, mobile ? 'none' : 'surface-in');
      if (!mobile) {
        await page.setViewportSize({ width: 1440, height: 1650 });
        const large = await size();
        assert.ok(large.scale > 1.1 && large.scale <= 1.51);
        assert.ok(large.height > first.height);
        await page.setViewportSize({ width: 1440, height: 850 });
      }
      await page.locator('.diagram-expand').click();
      await page.locator('.image-viewer[open]').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('.image-viewer[open]').waitFor({ state: 'hidden' });
      await page.locator('.diagram-source summary').click();
      assert.equal(await page.locator('.diagram-source code').innerText().then((text) => text.trim()), graph);
      assert.equal(await tab.locator('use').getAttribute('href'), '#icon-grouped-sort');
      for (const theme of ['light', 'dark']) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        assert.equal(await tab.locator('svg').evaluate((icon) => getComputedStyle(icon).color), await tab.evaluate((el) => getComputedStyle(el).color));
      }
      const slot = page.locator('.link-tab-slot');
      await slot.evaluate((el) => { el.style.flex = '0 0 90px'; el.style.maxWidth = '90px'; });
      await page.locator('.link-tab-slot[data-compact]').waitFor();
      const trigger = page.locator('#link-tab-trigger');
      assert.equal(await trigger.locator('.link-tab-kind use').getAttribute('href'), '#icon-grouped-sort');
      if (mobile) await trigger.tap(); else await trigger.click();
      const option = page.locator('.link-tab-options').getByRole('button', { name: 'Mermaid diagram', exact: true });
      assert.equal(await option.locator('use').getAttribute('href'), '#icon-grouped-sort');
      await page.locator('.link-tab-options .link-tab-close').press('Shift+Tab');
      assert.ok(await option.evaluate((el) => el.matches(':focus-visible')
        && getComputedStyle(el.closest('.link-tab')).outlineStyle === 'solid'));
    } finally { await page.close(); }
  }
});

test('older remote terminal capabilities preserve a readable fixed grid', { skip: !playwright, timeout: 20_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1200, height: 700 }, serviceWorkers: 'block' });
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 264, rows: 74,
    windowName: 'Shell', windowIndex: 0, index: 0, owned: true };
  const session = { id: pane.session, title: 'Old remote grid', pane, agentCount: 0,
    windows: [{ id: pane.window, index: 0, title: 'Shell', panes: [pane] }] };
  const packets = [];
  await page.addInitScript(() => { Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
    Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
  } }); });
  await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'old-remote', name: 'Old remote', state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
  await page.routeWebSocket('**/api/terminal?*', (socket) => {
    socket.onMessage((message) => packets.push(JSON.parse(message)));
    socket.send(JSON.stringify({ initial: Buffer.from('Old remote screen').toString('base64'), cols: 264, rows: 74, control: null, canControl: false }));
  });
  try {
    await page.goto(origin + '/sessions');
    await page.locator('#groups').getByText(session.title, { exact: true }).click();
    if (!await page.locator('#groups .pane-row').count()) await page.locator('#groups .session-toggle').click();
    await page.locator('#groups .pane-row').first().click();
    const screen = page.locator('#term-screen');
    await screen.locator('.terminal-initial').waitFor({ state: 'detached' });
    assert.equal(await screen.getAttribute('data-fixed-grid'), '');
    assert.ok(await page.evaluate(() => window.testTerminal.options.fontSize >= 13));
    assert.ok(await screen.evaluate((el) => el.scrollWidth > el.clientWidth && el.scrollHeight > el.clientHeight));
    assert.ok(packets.every(({ type }) => !['resize', 'input', 'scroll'].includes(type)));
  } finally { await page.close(); }
});

test('responsive tmux terminal keeps a stable grid and visible history scrollbar', { skip: !playwright, timeout: 80_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-terminal-stability-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const id = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'fixture', '-x', '100', '-y', '35', '/bin/sh', '-i');
  const pane = (await local.panes()).find((item) => item.pane === id);
  const session = { id: pane.session, title: 'Stability fixture', pane, windows: [{ id: pane.window, index: pane.windowIndex, title: 'Stability fixture', panes: [pane] }] };
  const original = local.request.bind(local);
  local.request = (method, args) => ['open', 'read', 'resize', 'close', 'input', 'scroll'].includes(method) ? original(method, args) : {};
  const { origin, browser } = await fixture(t, undefined, { local });
  for (const viewport of [{ width: 390, height: 844 }, { width: 700, height: 390 }, { width: 1440, height: 900 }]) {
    const mobile = viewport.width < 800;
    const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2.75 : 1, serviceWorkers: 'block' });
    page.setDefaultTimeout(8000);
    try {
      await page.addInitScript(() => {
        const NativeWebSocket = window.WebSocket;
        window.WebSocket = class extends NativeWebSocket {
          constructor(url, ...args) { super(url, ...args); if (String(url).includes('/api/terminal')) window.termSocket = this; }
        };
        Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
          Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
        } });
      });
      await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
      await page.goto(origin + '/sessions');
      await page.locator('#groups').getByText(session.title, { exact: true }).click();
      await page.locator('#groups .pane-row').click();
      const actions = sessionActions(page);
      await actions.getByRole('button', { name: 'Enable input', exact: true }).click();
      await actions.getByRole('button', { name: 'Release input' }).waitFor();
      await tmux('send-keys', '-t', id, "i=0; while [ $i -lt 160 ]; do i=$((i + 1)); printf 'probe-%03d\\n' $i; done", 'Enter');
      await page.waitForFunction(() => window.testTerminal.buffer.active.baseY > 60);
      await page.locator('#term-screen[data-history]').waitFor();
      await page.waitForTimeout(600);
      if (!mobile) {
        const thumb = page.locator('#term-screen .xterm-scrollable-element > .scrollbar.vertical > .slider');
        const bounds = await thumb.boundingBox();
        assert.ok(bounds && bounds.height > 0, 'history thumb is available to drag');
        await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        await page.mouse.down();
        await page.mouse.move(bounds.x + bounds.width / 2, bounds.y - 50, { steps: 8 });
        await page.mouse.up();
        await page.waitForFunction(() => window.testTerminal.buffer.active.viewportY < window.testTerminal.buffer.active.baseY);
      }
      await page.evaluate(() => {
        window.stabilitySamples = [];
        window.captureStability = true;
        const frame = () => {
          if (!window.captureStability) return;
          const screen = document.querySelector('#term-screen');
          const bars = [...screen.querySelectorAll('.xterm-scrollable-element > .scrollbar')];
          const grid = screen.querySelector('.xterm-screen').getBoundingClientRect();
          window.stabilitySamples.push({ font: window.testTerminal.options.fontSize, gridWidth: grid.width, gridHeight: grid.height,
            scrollbarWidth: getComputedStyle(screen).scrollbarWidth,
            visibleBar: bars.some((bar) => { const style = getComputedStyle(bar); return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > .05; }) });
          requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      });
      for (let i = 0; i < 2; i++) {
        await actions.getByRole('button', { name: 'Full screen', exact: true }).click();
        await page.waitForTimeout(650);
        await actions.getByRole('button', { name: 'Exit full screen', exact: true }).click();
        await page.waitForTimeout(650);
      }
      await actions.getByRole('button', { name: 'Release input' }).click();
      await actions.getByRole('button', { name: 'Enable input', exact: true }).waitFor();
      for (let i = 0; i < 2; i++) {
        await actions.getByRole('button', { name: 'Full screen', exact: true }).click();
        await page.waitForTimeout(650);
        await actions.getByRole('button', { name: 'Exit full screen', exact: true }).click();
        await page.waitForTimeout(650);
      }
      await page.waitForTimeout(500);
      const samples = await page.evaluate(() => { window.captureStability = false; return window.stabilitySamples; });
      assert.ok(samples.length > 50, 'sample continuous animation frames');
      assert.ok(samples.every((sample) => sample.visibleBar), 'history scrollbar stays visible without flashing');
      assert.ok(samples.every((sample) => sample.font >= 12.9 && sample.gridWidth > 200 && sample.gridHeight > 100), 'terminal grid and text remain readable');
      await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width}x#{pane_height}'),
        await page.evaluate(() => `${window.testTerminal.cols}x${window.testTerminal.rows}`)), { timeout: 5000, interval: 100 });
      // A socket failure combined with a transient viewport shrink must not fit
      // the old grid into a tiny font while waiting for the automatic retry.
      await page.evaluate(() => window.termSocket.close(1000, 'test reconnect'));
      await page.setViewportSize({ width: viewport.width, height: 220 });
      await page.waitForTimeout(300);
      assert.ok(await page.evaluate(() => window.testTerminal.options.fontSize >= 12.9), 'disconnected grid must not shrink');
      await actions.getByRole('button', { name: 'Enable input', exact: true }).waitFor({ timeout: 8000 });
      await page.setViewportSize(viewport);
      await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width}x#{pane_height}'),
        await page.evaluate(() => `${window.testTerminal.cols}x${window.testTerminal.rows}`)), { timeout: 5000, interval: 100 });
      assert.ok(await page.evaluate(() => window.testTerminal.options.fontSize >= 12.9), 'restored grid remains readable');
    } finally { await page.close(); }
  }
});

test('Viewing selects and copies locally and never sends interactive scroll input', { skip: !playwright, timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-view-selection-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const id = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'fixture', '-x', '100', '-y', '35', '/bin/sh', '-i');
  await tmux('send-keys', '-t', id, "i=0; while [ $i -lt 180 ]; do i=$((i + 1)); printf 'selectable-line-%03d lorem ipsum content\\n' $i; done", 'Enter');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const pane = (await local.panes()).find((item) => item.pane === id);
  const session = { id: pane.session, title: 'Selection probe', pane, windows: [{ id: pane.window, index: pane.windowIndex, title: 'Selection probe', panes: [pane] }] };
  const calls = [];
  const original = local.request.bind(local);
  local.request = (method, args) => {
    if (['input', 'scroll'].includes(method)) calls.push(method);
    return ['open', 'read', 'resize', 'close', 'input', 'scroll'].includes(method) ? original(method, args) : {};
  };
  const { origin, browser } = await fixture(t, undefined, { local });
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    try {
      await page.addInitScript(() => {
        const NativeSocket = window.WebSocket;
        window.WebSocket = class extends NativeSocket {
          constructor(url, ...args) { super(url, ...args); if (String(url).includes('/api/terminal')) window.terminalSocket = this; }
        };
        // Prevent any access to the machine's clipboard during the test.
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { window.copiedText = text; } } });
        document.addEventListener('copy', (event) => { window.nativeCopy = window.getSelection().toString(); event.preventDefault(); }, true);
        Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
          Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
        } });
      });
      await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
      await page.goto(origin + '/sessions');
      await page.locator('#groups').getByText(session.title, { exact: true }).click();
      await page.locator('#groups .pane-row').click();
      await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
      await page.waitForFunction(() => window.testTerminal.buffer.active.baseY > 60);
      await page.locator('#term-screen .terminal-initial').waitFor({ state: 'detached' });
      await settleLayoutFrames(page);
      await page.waitForTimeout(500);
      const visibleGrid = () => page.locator('#term-screen .xterm-screen').evaluate((element) => {
        const grid = element.getBoundingClientRect();
        const screen = element.closest('.terminal-screen').getBoundingClientRect();
        return { x: Math.max(grid.x, screen.x), y: Math.max(grid.y, screen.y) };
      });
      let grid = await visibleGrid();
      const touch = mobile ? await page.context().newCDPSession(page) : null;
      async function selectText(id) {
        if (mobile) {
          const point = { x: grid.x + 50, y: grid.y + 100, id };
          await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
          await page.waitForTimeout(700);
          await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, x: point.x + 90 }] });
          await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else {
          await page.mouse.move(grid.x + 30, grid.y + 100);
          await page.mouse.down();
          await page.mouse.move(grid.x + 180, grid.y + 100, { steps: 12 });
          await page.mouse.up();
        }
        const text = await page.evaluate(() => getSelection().toString());
        assert.ok(text, 'drag selects visible terminal text');
        return text;
      }
      async function scroll(id) {
        if (mobile) {
          const point = { x: grid.x + 80, y: grid.y + 150, id };
          await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
          await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, y: point.y + 150 }] });
          await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else {
          await page.mouse.move(grid.x + 80, grid.y + 150);
          await page.mouse.wheel(0, -250);
        }
      }
      if (!mobile) {
        const immediate = await page.evaluate(() => {
          document.activeElement.blur();
          const rows = document.querySelector('#term-screen .xterm-rows');
          const walker = document.createTreeWalker(rows, NodeFilter.SHOW_TEXT);
          let node; while ((node = walker.nextNode()) && !node.textContent.trim()) {}
          const range = document.createRange(); range.selectNodeContents(node);
          const selected = getSelection(); selected.removeAllRanges(); selected.addRange(range);
          const text = selected.toString();
          document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }));
          return text;
        });
        assert.ok(immediate, 'the immediate copy probe has a real selection');
        assert.equal(await page.evaluate(() => window.copiedText), immediate, 'copy reads a fresh DOM selection even before selectionchange');
      }
      const selected = await selectText(1);
      if (!mobile) {
        await page.keyboard.press('Control+c');
        assert.equal(await page.evaluate(() => window.copiedText), selected);
      }
      await page.evaluate(() => new Promise((resolve) => window.testTerminal.write('\r\nnew live output', resolve)));
      await sessionActions(page).getByRole('button', { name: 'Copy selection' }).click();
      assert.equal(await page.evaluate(() => window.copiedText), selected, 'live output must not erase selected text before copying');
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
        document.execCommand = (command) => { window.fallbackCopy = command === 'copy' ? document.activeElement.value : ''; return command === 'copy'; };
      });
      await sessionActions(page).getByRole('button', { name: 'Copy selection' }).click();
      assert.equal(await page.evaluate(() => window.fallbackCopy), selected, 'older browsers can copy using the user action');
      if (!mobile) {
        const screen = page.locator('#term-screen');
        await screen.evaluate((element) => {
          for (let i = 0; i < 4; i++) element.dispatchEvent(new KeyboardEvent('keydown', { key: '+', ctrlKey: true, bubbles: true, cancelable: true }));
        });
        await page.waitForFunction(() => { const screen = document.querySelector('#term-screen'); return screen.hasAttribute('data-zoomed') && screen.scrollWidth > screen.clientWidth; });
        await screen.evaluate((element) => { element.scrollLeft = 0; element.dispatchEvent(new WheelEvent('wheel', { deltaY: 180, shiftKey: true, bubbles: true, cancelable: true })); });
        assert.ok(await screen.evaluate((element) => element.scrollLeft > 0), 'Shift+wheel pans the enlarged view horizontally');
        await screen.evaluate((element) => element.dispatchEvent(new KeyboardEvent('keydown', { key: '0', ctrlKey: true, bubbles: true, cancelable: true })));
        await page.waitForFunction(() => !document.querySelector('#term-screen').hasAttribute('data-zoomed'));
      }
      const before = await page.evaluate(() => window.testTerminal.buffer.active.viewportY);
      await scroll(2);
      await page.waitForFunction((line) => window.testTerminal.buffer.active.viewportY < line, before);
      assert.deepEqual(calls, []);
      await tmux('send-keys', '-l', '-t', id, "printf '\\033[?1000h\\033[?1006h'");
      await tmux('send-keys', '-t', id, 'Enter');
      await page.waitForFunction(() => window.testTerminal.modes.mouseTrackingMode !== 'none');
      await selectText(3);
      await page.evaluate(() => window.testTerminal.scrollToBottom());
      const mouseBefore = await page.evaluate(() => window.testTerminal.buffer.active.viewportY);
      await scroll(4);
      await page.waitForFunction((line) => window.testTerminal.buffer.active.viewportY < line, mouseBefore);
      assert.deepEqual(calls, [], 'viewing never sends mouse or scroll input');
      await page.evaluate(() => window.terminalSocket.send(JSON.stringify({ type: 'scroll', direction: 'up', steps: 1, x: 1, y: 1 })));
      await page.waitForTimeout(300);
      assert.deepEqual(calls, [], 'server rejects scroll without an input lease');
      await tmux('send-keys', '-l', '-t', id, "printf '\\033[?1000l\\033[?1006l\\033[?1049hALT-SCREEN'");
      await tmux('send-keys', '-t', id, 'Enter');
      await page.waitForFunction(() => window.testTerminal.buffer.active.type === 'alternate');
      await page.waitForFunction(() => !document.querySelector('#term-screen').hasAttribute('data-history'));
      await scroll(5);
      await sessionActions(page).getByRole('button', { name: 'Pan to view the screen. Enable input to scroll within the application.', exact: true }).waitFor();
      assert.deepEqual(calls, []);
      await tmux('send-keys', '-l', '-t', id, "printf '\\033[?1049l'");
      await tmux('send-keys', '-t', id, 'Enter');
      await page.waitForFunction(() => window.testTerminal.buffer.active.type === 'normal');
      await page.waitForFunction(() => document.querySelector('#term-screen').hasAttribute('data-history'));
      if (mobile) {
        const columns = await page.evaluate(() => window.testTerminal.cols);
        await page.setViewportSize({ width: 700, height: 390 });
        await page.waitForFunction((before) => window.testTerminal.cols > before, columns);
        grid = await visibleGrid();
        await selectText(7);
        assert.deepEqual(calls, [], 'landscape selection stays local');
      }
      await page.evaluate(() => window.testTerminal.clear());
      assert.equal(await page.evaluate(() => window.testTerminal.buffer.active.baseY), 0);
      await page.waitForFunction(() => !document.querySelector('#term-screen').hasAttribute('data-history'));
      await scroll(6);
      assert.deepEqual(calls, [], 'an empty local history never sends terminal commands');
    } finally { await page.close(); }
  }
});

test('Sessions and Agent previews reveal the first terminal frame at the real tmux size', { skip: !playwright, timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-initial-frame-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const id = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'fixture', '-x', '100', '-y', '35', '/bin/sh', '-i');
  const pane = (await local.panes()).find((item) => item.pane === id);
  const title = 'Initial terminal fixture';
  const session = { id: pane.session, title, pane, windows: [{ id: pane.window, index: pane.windowIndex, title, panes: [pane] }] };
  const agent = { id: 'fixture', title, kind: 'claude', state: 'idle', chat: true, conversation: 'terminal', pane };
  const original = local.request.bind(local);
  local.request = (method, args) => ['open', 'read', 'resize', 'close', 'input', 'scroll'].includes(method) ? original(method, args) : {};
  const { origin, browser } = await fixture(t, undefined, { local });
  for (const side of [false, true]) for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    try {
      await page.addInitScript(() => Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
        Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
      } }));
      await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [agent] }] } }));
      await page.goto(origin + (side ? '/agents' : '/sessions'));
      await page.locator('#groups').getByText(title, { exact: true }).click();
      await page.evaluate(() => {
        window.initialFrames = [];
        window.captureInitial = true;
        const frame = () => {
          if (!window.captureInitial) return;
          const xterm = window.testTerminal;
          if (xterm?.element) window.initialFrames.push({ cols: xterm.cols, rows: xterm.rows,
            visibility: getComputedStyle(xterm.element).visibility, font: xterm.options.fontSize });
          requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      });
      if (side && !await page.locator('#chat-header-terminal').isVisible()) {
        await page.locator('#chat-menu').filter({ visible: true }).first().click();
        await page.getByText('Agent terminal', { exact: true }).filter({ visible: true }).last().click();
      } else if (side) await openAgentTerminal(page);
      if (!side) await page.locator('#groups .pane-row').click();
      const screen = side ? page.locator('#link-panel .terminal-screen') : page.locator('#term-screen');
      await screen.locator('.terminal-initial').waitFor({ state: 'detached' });
      await page.waitForTimeout(250);
      const expected = await tmux('display-message', '-p', '-t', id, '#{pane_width}x#{pane_height}');
      const frames = await page.evaluate(() => { window.captureInitial = false; return window.initialFrames; });
      const shown = frames.filter((frame) => frame.visibility === 'visible');
      assert.ok(frames.some((frame) => frame.visibility === 'hidden'), 'initial grid stays hidden while size is pending');
      assert.ok(shown.length && shown.every((frame) => `${frame.cols}x${frame.rows}` === expected && frame.font >= (side ? 13.9 : 12.9)), JSON.stringify({ side, mobile, expected, shown }));
      assert.equal(await screen.getAttribute('aria-busy'), null);
      assert.ok(await screen.evaluate((element) => element.classList.contains('scrollable')));
    } finally { await page.close(); }
    await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', pane.session, '#{session_attached}'), '0'), { timeout: 5000, interval: 50 });
  }
});

test('mobile terminal entries use the available character grid at a readable size', { skip: !playwright, timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-mobile-terminal-width-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const program = `
    stty -echo
    draw() {
      set -- $(stty size)
      printf '\\033[?1049h\\033[2J\\033[H工作台基建 CJK\\r\\n'
      printf '\\033[2;1H\\033[47m%*s\\033[0m' "$2" ''
      printf '\\033[3;1H'
      n=$(( $2 - 2 )); while [ "$n" -gt 1 ]; do printf '宽'; n=$(( n - 2 )); done
      if [ "$n" -eq 1 ]; then printf 'W'; fi
      printf '界\\033[4;1H终端状态 %s×%s\\033[5;1H' "$2" "$1"
    }
    trap draw WINCH
    draw
    while :; do IFS= read -r line; done
  `;
  const id = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'fixture', '-x', '38', '-y', '18', '/bin/sh', '-c', program);
  const [pane] = await local.panes();
  const title = 'Mobile width fixture';
  const session = { id: pane.session, title, pane, windows: [{ id: pane.window, index: pane.windowIndex, title, panes: [pane] }] };
  const agent = { id: 'fixture', title, kind: 'claude', state: 'idle', chat: true, conversation: 'terminal', pane };
  const resizeRequests = [];
  const original = local.request.bind(local);
  local.request = (method, args) => {
    if (method === 'resize') resizeRequests.push([args.cols, args.rows]);
    return ['open', 'read', 'resize', 'close', 'input', 'scroll'].includes(method) ? original(method, args) : {};
  };
  const { origin, browser } = await fixture(t, undefined, { local });
  const geometry = () => tmux('display-message', '-p', '-t', id, '#{pane_width}x#{pane_height}');
  const measured = [];
  for (const side of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true,
      deviceScaleFactor: side ? 3 : 2.75, serviceWorkers: 'block' });
    try {
      await page.addInitScript(() => {
        Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
          Object.defineProperty(window, 'Terminal', { value: class extends Terminal {
            constructor(options) { super(options); window.testTerminal = this; }
          } });
        } });
        const visual = window.visualViewport;
        const visualHeight = Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'height').get;
        Object.defineProperty(visual, 'height', { get: () => visualHeight.call(visual) - (window.testImeInset || 0) });
      });
      await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online',
        snapshotAvailable: true, sessions: [session], agents: [agent] }] } }));
      await page.goto(origin + (side ? '/agents' : '/sessions'));
      await page.locator('#groups').getByText(title, { exact: true }).click();
      if (side && !await page.locator('#chat-header-terminal').isVisible()) {
        await page.locator('#chat-menu').filter({ visible: true }).first().click();
        await page.getByText('Agent terminal', { exact: true }).filter({ visible: true }).last().click();
      } else if (side) await openAgentTerminal(page);
      else await page.locator('#groups .pane-row').click();
      const terminal = page.locator(side ? '#link-panel .side-terminal' : '#detail .terminal-panel');
      const screen = terminal.locator('.terminal-screen');
      const actions = side ? previewActions(page) : sessionActions(page);
      await screen.locator('.terminal-initial').waitFor({ state: 'detached' });
      const snapshot = async (phase, changed = () => true) => {
        let sizes;
        await t.waitFor(async () => {
          sizes = await screen.evaluate((element) => {
            const xterm = window.testTerminal;
            const grid = xterm.element.querySelector('.xterm-screen');
            const renderedRows = grid.querySelectorAll('.xterm-rows > div');
            const row = renderedRows[2];
            const rect = grid.getBoundingClientRect();
            const fitRight = element.getBoundingClientRect().right - parseFloat(getComputedStyle(element).paddingRight);
            const rowRange = document.createRange();
            if (row?.lastChild) rowRange.selectNodeContents(row.lastChild);
            return { cols: xterm.cols, rows: xterm.rows, font: xterm.options.fontSize, dpr: devicePixelRatio,
              viewport: [visualViewport.width, visualViewport.height], inner: [innerWidth, innerHeight],
              fontFamily: xterm.options.fontFamily, scrollbar: xterm.element.querySelector('.scrollbar.vertical')?.offsetWidth,
              grid: [rect.width, rect.height], usableWidth: fitRight - rect.left, spare: fitRight - rect.right,
              edge: row?.lastChild ? rowRange.getBoundingClientRect().right - fitRight : null,
              renderedBoundary: row?.textContent, renderedStatus: renderedRows[3]?.textContent,
              text: xterm.buffer.active.getLine(xterm.buffer.active.baseY + 3)?.translateToString(true),
              covered: getComputedStyle(xterm.element).visibility !== 'visible',
              fixed: element.hasAttribute('data-fixed-grid') };
          });
          assert.equal(await geometry(), `${sizes.cols}x${sizes.rows}`);
          assert.equal(sizes.text, `终端状态 ${sizes.cols}×${sizes.rows}`);
          // xterm updates its buffer before its DOM renderer paints the resized rows.
          assert.equal(sizes.renderedStatus, sizes.text);
          assert.equal(sizes.renderedBoundary, '宽'.repeat(Math.floor(sizes.cols / 2) - 1) + (sizes.cols % 2 ? 'W' : '') + '界');
          assert.notEqual(sizes.edge, null);
          assert.ok(changed(sizes));
        }, { timeout: 7000, interval: 60 });
        t.diagnostic(JSON.stringify({ entry: side ? 'preview' : 'sessions', phase, ...sizes }));
        measured.push(sizes);
        return sizes;
      };
      const initialControl = side ? await snapshot('Automatic input') : null;
      if (side) {
        await actions.getByRole('button', { name: 'Release input' }).click();
        await actions.getByRole('button', { name: 'Enable input', exact: true }).waitFor();
      }
      const viewing = await snapshot('Viewing', (size) => !initialControl || size.rows > initialControl.rows);
      await actions.getByRole('button', { name: 'Enable input', exact: true }).click();
      await actions.getByRole('button', { name: 'Release input' }).waitFor();
      const controlling = await snapshot('Controlling', (size) => size.rows < viewing.rows);
      assert.equal(controlling.cols, viewing.cols);
      const input = terminal.locator('[data-terminal-form] input');
      await input.focus();
      await page.evaluate(() => { window.testImeInset = 260; visualViewport.dispatchEvent(new Event('resize')); });
      const ime = await snapshot('keyboard viewport', (size) => size.rows < controlling.rows);
      assert.equal(ime.cols, viewing.cols);
      assert.ok(ime.rows < controlling.rows);
      await page.evaluate(() => { window.testImeInset = 0; visualViewport.dispatchEvent(new Event('resize')); });
      await actions.getByRole('button', { name: 'Full screen', exact: true }).click();
      const fullscreen = await snapshot('full screen', (size) => size.rows > ime.rows && size.usableWidth >= controlling.usableWidth);
      await page.setViewportSize({ width: 780, height: 360 });
      await snapshot('landscape', (size) => size.cols > fullscreen.cols && size.rows < fullscreen.rows);
      await actions.getByRole('button', { name: 'Exit full screen', exact: true }).click();
      await page.setViewportSize({ width: 360, height: 780 });
      await snapshot('portrait restored', (size) => size.cols === controlling.cols && size.rows === controlling.rows);
      await actions.getByRole('button', { name: 'Release input' }).click();
      await actions.getByRole('button', { name: 'Enable input', exact: true }).waitFor();
    } finally { await page.close(); }
    await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', pane.session, '#{session_attached}'), '0'));
  }
  assert.ok(resizeRequests.length > 0);
  for (const size of measured) {
    assert.ok(!size.covered && !size.fixed && size.font >= 13);
    assert.ok(size.edge <= 1, 'the last CJK glyph fits inside the screen');
    assert.ok(size.spare >= 0 && size.spare < size.scrollbar + 2 + size.grid[0] / size.cols, JSON.stringify(size));
  }
});

test('a delayed initial resize reveals the actual grid and old nodes remain readable', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 100, rows: 35, windowName: 'Delayed', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'Delayed initial fixture', pane, windows: [{ id: pane.window, index: 1, title: 'Delayed', panes: [pane] }] };
  for (const oldNode of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    try {
      page.setDefaultTimeout(5000);
      const resizes = [];
      let terminalSocket;
      await page.addInitScript(() => Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
        Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
      } }));
      await page.routeWebSocket('**/api/terminal?*', (socket) => {
        terminalSocket = socket;
        socket.send(JSON.stringify({ initial: Buffer.from('Readable screen').toString('base64'), cols: 100, rows: 35,
          panelResizable: !oldNode, ...(!oldNode && { exclusiveView: true }), writable: false }));
        socket.onMessage((message) => { const packet = JSON.parse(message); if (packet.type === 'resize') resizes.push(packet); });
      });
      await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
      await page.goto(origin + '/sessions');
      await page.locator('#groups').getByText(session.title, { exact: true }).click();
      await page.locator('#groups .pane-row').click();
      const screen = page.locator('#term-screen');
      if (oldNode) {
        await screen.locator('.terminal-initial').waitFor({ state: 'detached' });
        assert.deepEqual(resizes, []);
        assert.equal(await page.evaluate(() => window.testTerminal.options.fontSize >= 12.9), true);
        assert.equal(await screen.evaluate((element) => getComputedStyle(element).scrollbarWidth), 'thin');
        const colors = await screen.evaluate((element) => {
          const bar = element.querySelector('.xterm-scrollable-element > .scrollbar');
          const slider = bar?.querySelector('.slider');
          const probe = document.createElement('span');
          probe.style.backgroundColor = 'var(--scrollbar-thumb)';
          element.append(probe);
          const result = { track: bar && getComputedStyle(bar).backgroundColor,
            thumb: slider && getComputedStyle(slider).backgroundColor, expected: getComputedStyle(probe).backgroundColor };
          probe.remove();
          return result;
        });
        assert.equal(colors.track, 'rgba(0, 0, 0, 0)');
        assert.equal(colors.thumb, colors.expected, 'xterm uses the shared scrollbar thumb');
      } else {
        await t.waitFor(() => assert.ok(resizes.length));
        const stale = resizes[0];
        await page.setViewportSize({ width: 700, height: 390 });
        await t.waitFor(() => assert.ok(resizes.some((size) => size.cols !== stale.cols)), { timeout: 5000, interval: 50 });
        terminalSocket.send(JSON.stringify({ initial: Buffer.from('Readable screen').toString('base64'), cols: stale.cols, rows: stale.rows, panelResizable: true }));
        await page.waitForTimeout(150);
        assert.equal(await screen.getAttribute('aria-busy'), 'true');
        assert.equal(await screen.locator('.xterm').evaluate((element) => getComputedStyle(element).visibility), 'hidden', 'stale resize acknowledgement must not reveal the old grid after rotation');
        await screen.locator('.terminal-initial').waitFor({ state: 'detached' });
        assert.equal(await screen.locator('.xterm').evaluate((element) => getComputedStyle(element).visibility), 'visible');
      }
    } finally { await page.close(); }
  }
});

test('an initial disconnect keeps the placeholder until the retried grid is ready', { skip: !playwright, timeout: 20_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 100, rows: 35, windowName: 'Reconnect', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'Reconnect fixture', pane, windows: [{ id: pane.window, index: 1, title: 'Reconnect', panes: [pane] }] };
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  let connections = 0;
  try {
    await page.addInitScript(() => Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
      Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
    } }));
    await page.routeWebSocket('**/api/terminal?*', (socket) => {
      const attempt = ++connections;
      socket.send(JSON.stringify({ initial: Buffer.from('Reconnect screen').toString('base64'), cols: 100, rows: 35,
        panelResizable: true, exclusiveView: true, writable: false }));
      socket.onMessage((message) => {
        const packet = JSON.parse(message);
        if (packet.type === 'resize' && attempt > 1) socket.send(JSON.stringify({ initial: Buffer.from('Reconnect screen').toString('base64'),
          cols: packet.cols, rows: packet.rows, panelResizable: true }));
      });
      if (attempt === 1) setTimeout(() => socket.close({ code: 1000, reason: 'test reconnect' }), 250);
    });
    await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
    await page.goto(origin + '/sessions');
    await page.locator('#groups').getByText(session.title, { exact: true }).click();
    await page.locator('#groups .pane-row').click();
    const screen = page.locator('#term-screen');
    await screen.locator('.terminal-initial [role="status"]').getByText('Disconnected', { exact: true }).waitFor();
    assert.equal(await screen.locator('.xterm').evaluate((element) => getComputedStyle(element).visibility), 'hidden');
    await t.waitFor(() => assert.ok(connections > 1), { timeout: 6000, interval: 50 });
    await screen.locator('.terminal-initial').waitFor({ state: 'detached' });
    assert.ok(await page.evaluate(() => window.testTerminal.cols < 80));
    assert.equal(await screen.getAttribute('aria-busy'), null);
  } finally { await page.close(); }
});

test('an unmeasured first terminal stays covered and retries when metrics appear', { skip: !playwright, timeout: 20_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 100, rows: 35, windowName: 'Measure', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'Measurement fixture', pane, windows: [{ id: pane.window, index: 1, title: 'Measure', panes: [pane] }] };
  for (const resizable of [true, false]) {
    const page = await browser.newPage({ viewport: resizable ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: resizable, hasTouch: resizable, serviceWorkers: 'block' });
    try {
      await page.addInitScript(() => {
        window.metricsReady = false;
        const NativeCanvas = window.OffscreenCanvas;
        window.OffscreenCanvas = class extends NativeCanvas {
          getContext(...args) {
            const context = super.getContext(...args);
            if (!context || args[0] !== '2d') return context;
            return new Proxy(context, {
              get(target, key) {
                if (key === 'measureText' && !window.metricsReady) return () => ({ width: 0 });
                const value = Reflect.get(target, key, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
              set(target, key, value) { return Reflect.set(target, key, value, target); },
            });
          }
        };
        Object.defineProperty(window, 'FitAddon', { configurable: true, set(addon) {
          Object.defineProperty(window, 'FitAddon', { configurable: true, value: { ...addon, FitAddon: class extends addon.FitAddon {
            proposeDimensions() { return undefined; }
          } } });
        } });
        Object.defineProperty(window, 'Terminal', { configurable: true, set(Terminal) {
          Object.defineProperty(window, 'Terminal', { value: class extends Terminal { constructor(options) { super(options); window.testTerminal = this; } } });
        } });
      });
      let sizes = 0;
      await page.routeWebSocket('**/api/terminal?*', (socket) => {
        socket.send(JSON.stringify({ initial: Buffer.from('Waiting for metrics').toString('base64'), cols: 100, rows: 35,
          panelResizable: resizable, ...(resizable && { exclusiveView: true }), writable: false }));
        socket.onMessage((message) => {
          const packet = JSON.parse(message);
          if (packet.type === 'resize') {
            sizes++;
            socket.send(JSON.stringify({ initial: Buffer.from('Waiting for metrics').toString('base64'),
              cols: packet.cols, rows: packet.rows, panelResizable: true }));
          }
        });
      });
      await page.route('**/api/workspace*', (route) => route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [] }] } }));
      await page.goto(origin + '/sessions');
      await page.locator('#groups').getByText(session.title, { exact: true }).click();
      await page.locator('#groups .pane-row').click();
      const screen = page.locator('#term-screen');
      await screen.locator('.terminal-initial').waitFor({ state: 'visible' });
      await page.waitForTimeout(500);
      assert.equal(await screen.getAttribute('aria-busy'), 'true');
      assert.equal(await screen.locator('.xterm').evaluate((element) => getComputedStyle(element).visibility), 'hidden');
      assert.equal(sizes, 0);
      assert.equal(await page.evaluate(() => window.testTerminal.options.fontSize >= 12.9), true);
      if (resizable) {
        await page.evaluate(() => { window.metricsReady = true; });
        await t.waitFor(() => assert.ok(sizes > 0), { timeout: 5000, interval: 50 });
        await screen.locator('.terminal-initial').waitFor({ state: 'detached' });
        assert.ok(await page.evaluate(() => window.testTerminal.cols < 80));
      } else {
        await screen.getByRole('button', { name: 'Show current size' }).click();
        assert.equal(await page.evaluate(() => window.testTerminal.options.fontSize >= 12.9), true,
          'the explicit fallback keeps a readable font even without metrics');
      }
    } finally { await page.close(); }
  }
});

async function scrollCompletionView(page, target, mobile) {
  const { x, y, width, height } = await target.boundingBox();
  const point = { x: x + width / 2, y: y + height / 2 };
  if (!mobile) {
    await page.mouse.move(point.x, point.y);
    await page.mouse.wheel(0, -180);
    return;
  }
  const touch = await page.context().newCDPSession(page);
  try {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, y: point.y + 100 }] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await touch.detach();
  }
}

for (const mobile of [false, true]) test('active chat acknowledges only the observed completion on ' + (mobile ? 'touch' : 'desktop'), {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = (index, title) => ({
    id: 'agent-' + String(index).repeat(24), pane: { key: '1.2.3.' + index, pane: '%' + index, window: '@3', session: '$2' },
    title, kind: 'codex', state: 'working', chat: true, thread: randomUUID(),
  });
  const active = agent(4, 'Active completion');
  const background = agent(5, 'Background completion');
  const initialEvent = randomUUID() + '.1';
  const laterEvent = randomUUID() + '.2';
  const sendEvent = randomUUID() + '.3';
  function finish(agent, event) { Object.assign(agent, { state: 'done', completion: event }); }
  const requests = [];
  let pending = Promise.withResolvers();
  let sent = false;
  const pages = [];
  t.after(async () => {
    pending?.resolve();
    await Promise.all(pages.map((page) => page.close()));
  });
  for (let index = 0; index < 2; index++) {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1440, height: 850 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(8500);
    await page.addInitScript(() => Object.defineProperty(document, 'hidden', { value: false }));
    pages.push(page);
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/session') return route.continue();
      if (path === '/api/workspace') return route.fulfill({ json: { nodes: [{
        id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [active, background],
      }] } });
      if (path === '/api/history') return route.fulfill({ json: { messages: Array.from({ length: 32 }, (_, id) => ({
        id, role: id % 2 ? 'assistant' : 'user', text: 'Item in history ' + id,
      })), before: null } });
      if (path === '/api/attention') {
        const { agent, event, pane, node } = route.request().postDataJSON();
        requests.push({ index, event });
        assert.equal(node, 'local');
        assert.equal(agent, active.id);
        assert.equal(pane, active.pane.key);
        if (pending) await pending.promise;
        if (active.completion === event && active.state === 'done') {
          active.state = 'idle';
          delete active.completion;
        }
      }
      if (path === '/api/prompt') {
        assert.equal(route.request().postDataJSON().text, 'Continue');
        sent = true;
        active.state = 'working';
        delete active.completion;
      }
      return route.fulfill({ json: {} });
    });
    await page.goto(origin + '/agents');
    const row = page.locator('#groups').getByText(active.title, { exact: true });
    if (mobile) await row.tap();
    else await row.click();
    await page.locator('[data-history-id="31"]').waitFor();
  }
  const [page, watcher] = pages;
  await page.bringToFront();
  const history = page.locator('#history');
  const count = (page) => page.locator('#notification-count');
  const badges = async (expected) => {
    await t.waitFor(async () => assert.deepEqual(await Promise.all(pages.map((page) => count(page).textContent())),
      [String(expected), String(expected)]), { timeout: 8500 });
  };
  // Prepare a draft before completion. Its submission is tested separately.
  await page.locator('#chat-input').fill('Continue');
  finish(active, initialEvent);
  finish(background, randomUUID() + '.1');
  await badges(2);
  await history.evaluate((element) => { element.scrollTop = 120; });
  assert.deepEqual(requests, [], 'programmatic scrolling and polling do not mark either agent as read');
  await scrollCompletionView(page, history, mobile);
  await t.waitFor(() => assert.deepEqual(requests, [{ index: 0, event: initialEvent }]));
  await page.locator('#chat-input').fill('Editing while the acknowledgement is pending');
  assert.equal(requests.length, 1, 'scroll and input share one pending acknowledgement');

  await watcher.bringToFront();
  await scrollCompletionView(watcher, watcher.locator('#history'), mobile);
  await t.waitFor(() => assert.deepEqual(requests.at(-1), { index: 1, event: initialEvent }));
  await page.bringToFront();
  const updated = page.waitForResponse(async (response) => new URL(response.url()).pathname === '/api/workspace'
    && (await response.json()).nodes[0].agents[0].completion === laterEvent);
  finish(active, laterEvent);
  pending.resolve();
  pending = null;
  await updated;
  assert.equal(active.completion, laterEvent);
  await page.locator('#chat-input').fill('Continue');
  await t.waitFor(() => assert.equal(active.state, 'idle'));
  await badges(1);
  assert.deepEqual(requests, [{ index: 0, event: initialEvent }, { index: 1, event: initialEvent }, { index: 0, event: laterEvent }]);
  assert.equal(background.state, 'done');

  const send = page.locator('#send');
  finish(active, sendEvent);
  // Wait for the catalog, rather than a toast: an Idle -> Done snapshot
  // can legitimately miss the intervening Working sample.
  await page.waitForResponse(async (response) => new URL(response.url()).pathname === '/api/workspace'
    && (await response.json()).nodes[0].agents[0].completion === sendEvent);
  pending = Promise.withResolvers();
  if (mobile) await send.tap();
  else await send.click();
  await t.waitFor(() => {
    assert.equal(sent, true, 'sending does not wait for the read receipt');
    assert.deepEqual(requests.at(-1), { index: 0, event: sendEvent });
  });
  pending.resolve();
  pending = null;
  assert.equal(active.state, 'working');
  assert.equal(background.state, 'done');
});

test('chat and terminal retire real tmux completion events with native alerts muted while an unrelated Agent stays done', {
  skip: !playwright || !process.env.WORKBENCH_TEST_CORE || !process.env.WORKBENCH_TEST_AGENT,
  timeout: 65_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-active-completion-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const core = process.env.WORKBENCH_TEST_CORE;
  const agent = process.env.WORKBENCH_TEST_AGENT;
  const { mkdir } = await import('node:fs/promises');
  const runtime = join(directory, 'runtime');
  await mkdir(runtime, { mode: 0o700 });
  const local = new LocalNode({ socket, core });
  Object.assign(local.env, { XDG_RUNTIME_DIR: runtime, XDG_STATE_HOME: join(directory, 'state'),
    XDG_CONFIG_HOME: join(directory, 'config'), TMUX_AGENT_WORKBENCH_TMUX_SOCKET: socket, WORKBENCH_FIXTURE_SECONDS: '120' });
  const nativeSettings = join(local.env.XDG_CONFIG_HOME, 'tmux-agent-workbench');
  await mkdir(nativeSettings, { recursive: true });
  await writeFile(join(nativeSettings, 'config.toml'), '[notifications]\nenabled = false\nsound = false\n');
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { env: local.env, timeout: 5000 })).stdout.trim();
  let daemon, controller, connector;
  t.after(async () => {
    controller?.abort();
    await connector;
    local.close();
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const closed = once(daemon, 'exit');
      daemon.kill();
      await closed;
    }
    await tmux('kill-server').catch(() => {});
    await rm(directory, { recursive: true, force: true });
  });
  const panes = [];
  for (const title of ['Foreground', 'Unopened']) {
    const pane = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', title, '-x', '90', '-y', '27',
      '/bin/sh', '-c', 'seq 90; exec "$1"', 'completion-fixture', agent);
    const pid = Number(await tmux('display-message', '-p', '-t', pane, '#{pane_pid}'));
    panes.push({ pane, pid, title, thread: randomUUID() });
  }
  const [visible, background] = panes;
  daemon = spawn(core, ['daemon', 'run'], { env: local.env, stdio: 'ignore' });
  const native = async () => JSON.parse(await local.coreCommand(['snapshot', '--json'])).agents;
  const status = async ({ pane }, state) => t.waitFor(async () => {
    const entry = (await native()).find((entry) => entry.target.pane_id === pane);
    assert.equal(entry?.display_state, state);
    return entry;
  }, { timeout: 6000 });
  const hook = (entry, event) => local.coreCommand(['hook', 'ingest', 'codex', event], {
    input: JSON.stringify({ session_id: entry.thread, agent_pid: entry.pid }),
  });
  for (const entry of panes) {
    await t.waitFor(async () => assert.ok((await native()).some((agent) => agent.target.pane_id === entry.pane)), { timeout: 6000 });
    await hook(entry, 'SessionStart');
  }
  const { origin, browser, store } = await fixture(t);
  const config = store.enroll(store.issue('node', 'completion-peer'));
  config.gateway = origin;
  controller = new AbortController();
  connector = runConnector(config, local, controller.signal);
  let lastEvent;
  for (const view of ['chat', 'session', 'preview', 'thumb']) {
    const mobile = view === 'session';
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1440, height: 850 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(10000);
    const samples = [];
    page.on('response', (response) => {
      if (new URL(response.url()).pathname !== '/api/workspace' || response.status() === 304) return;
      void response.json().then(({ nodes }) => {
        samples.push(nodes.find(({ id }) => id === 'completion-peer')?.agents?.map(({ title, state, completion }) => ({ title, state, completion })));
      }).catch(() => {});
    });
    try {
      await hook(visible, 'UserPromptSubmit');
      const working = await status(visible, 'working');
      const catalog = await local.catalog(true);
      const target = catalog.agents.find(({ id }) => id === working.instance_id);
      assert.ok(target?.chat);
      await page.goto(origin + (view === 'session' ? '/sessions' : '/agents'));
      const groups = page.locator('#groups');
      if (view === 'session') {
        await groups.getByText(visible.title, { exact: true }).tap();
        await groups.locator('.pane-row').first().tap();
        await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
      } else {
        await groups.locator('[data-record^="completion-peer/' + target.id + '/"]').first().click();
        if (view === 'preview' || view === 'thumb') {
          await openAgentTerminal(page);
          await previewActions(page).getByRole('button', { name: 'Release input', exact: true }).waitFor();
        } else await page.locator('#chat-input').waitFor();
      }
      await hook(visible, 'Stop');
      const done = await status(visible, 'done');
      if (view === 'chat') {
        await hook(background, 'UserPromptSubmit');
        await status(background, 'working');
        await hook(background, 'Stop');
        await status(background, 'done');
      }
      // The first changed catalog can arrive during the native hook checks.
      // Subsequent conditional polls for that same event have no body.
      await t.waitFor(() => assert.ok(samples.some((agents) =>
        agents?.some((agent) => agent.completion === done.attention.id))), { timeout: 10_000 });
      if (lastEvent) {
        await local.acknowledgeDone({ pane: target.pane.key, agent: target.id, event: lastEvent });
        assert.equal((await status(visible, 'done')).attention.id, done.attention.id);
      }
      lastEvent = done.attention.id;
      const attention = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/attention');
      if (view === 'chat') await page.locator('#chat-input').fill('Typing acknowledges the open conversation');
      else if (view === 'session') await scrollCompletionView(page, page.locator('#term-screen'), mobile);
      else if (view === 'thumb') await page.locator('#link-panel .side-terminal .scrollbar.vertical .slider').click();
      else await page.locator('#link-panel .side-terminal .xterm-helper-textarea').press('x');
      const response = await attention;
      assert.equal(response.status(), 200);
      assert.equal(response.request().postDataJSON().event, done.attention.id);
      assert.equal(response.request().postDataJSON().node, 'completion-peer');
      assert.equal((await status(visible, 'idle')).attention.seen, true);
      assert.equal((await status(background, 'done')).attention.seen, false);
    } catch (error) {
      throw new Error(view + ': ' + error.message + ' (catalog samples ' + JSON.stringify(samples) + ')', { cause: error });
    } finally {
      await page.close();
    }
  }
});

test('command terminal opens an independent real tmux shell on desktop and phone', {
  skip: !playwright, timeout: 40000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-side-command-ui-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const owner = await tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'sandbox', '-x', '160', '-y', '40', '-c', directory, '/bin/sh');
  await tmux('set-option', '-g', 'default-shell', '/bin/sh');
  const session = await tmux('display-message', '-p', '-t', owner, '#{session_id}');
  const window = await tmux('display-message', '-p', '-t', owner, '#{window_id}');
  const sibling = await tmux('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', session, '-c', directory, '/bin/sh');
  const siblingWindow = await tmux('display-message', '-p', '-t', sibling, '#{window_id}');
  const agents = [[owner, window, 'Shell runner'], [sibling, siblingWindow, 'Other chat']].map(([pane, win, label], index) => ({ instance_id: 'fixture-' + index, label, kind: 'codex', display_state: 'idle', base_state: 'idle', hook_session_id: randomUUID(), target: { pane_id: pane, session_id: session, session_name: 'Sandbox', window_id: win } }));
  local.snapshot = async () => ({ agents, sessions: [{ session_id: session, session_name: 'Sandbox', last_active_pane_id: owner, rollup_state: 'idle', agent_count: 2 }] });
  local.supportsSubdirectionCreation = local.supportsAgentMove = local.supportsGroupClose = local.supportsConfirmationSkip = async () => false;
  local.confirmationCounts = async () => null;
  const request = local.request.bind(local);
  local.request = (method, args) => ['catalog', 'sidebar-shell', 'open', 'read', 'resize', 'input', 'close'].includes(method)
    ? request(method, args) : method === 'history' ? { messages: [] } : {};
  const { origin, browser } = await fixture(t, undefined, { local });
  let shell;
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ serviceWorkers: 'block', viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: mobile, hasTouch: mobile });
    try {
      page.setDefaultTimeout(7000);
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText('Shell runner', { exact: true }).click();
      const menuButton = page.locator('#chat-menu');
      if (mobile) await menuButton.tap();
      else { await menuButton.focus(); await page.keyboard.press('Enter'); }
      await page.locator('#overlay').getByRole('button', { name: 'Side terminal', exact: true }).click();
      const panel = page.locator('#link-panel .side-terminal:visible');
      await panel.waitFor();
      const panes = await local.panes();
      const side = panes.find((pane) => pane.sidebarShellFor);
      assert.ok(side);
      assert.notEqual(side.pane, owner);
      if (shell) assert.equal(side.key, shell.key);
      shell = side;
      await previewActions(page).getByRole('button', { name: 'Release input' }).waitFor();
      await panel.locator('.terminal-initial').waitFor({ state: 'detached' });
      await t.waitFor(async () => assert.ok((await tmux('capture-pane', '-p', '-t', side.pane)).length), { timeout: 10000, interval: 100 });
      await panel.locator('.xterm-helper-textarea').focus();
      const marker = mobile ? 'phone-shell-marker' : 'browser-shell-marker';
      await page.keyboard.type('printf ' + marker, { delay: 30 });
      await page.keyboard.press('Enter');
      await t.waitFor(async () => assert.ok((await tmux('capture-pane', '-p', '-t', side.pane)).includes(marker)), { timeout: 10000, interval: 100 });
      assert.ok(!(await tmux('capture-pane', '-p', '-t', owner)).includes(marker));
      await page.locator('#close-link-panel:visible, #back-link-panel:visible').click();
      await openAgentTerminal(page);
      await panel.waitFor();
      if (mobile) await page.locator('#back-link-panel:visible').click();
      await openSideTerminal(page);
      await panel.waitFor();
      if (!mobile) assert.equal(await page.locator('#link-tabs [role="tab"]').count(), 2);
      assert.equal((await local.panes()).filter((pane) => pane.sidebarShellFor).length, 1);
      await page.locator('#close-link-panel:visible, #back-link-panel:visible').click();
      if (mobile) await page.locator('#back').click();
      await page.locator('#groups').getByText('Other chat', { exact: true }).click();
      if (mobile) await page.locator('#back').click();
      await page.locator('#groups').getByText('Shell runner', { exact: true }).click();
      await openSideTerminal(page);
      await panel.waitFor();
      assert.equal((await local.panes()).find((pane) => pane.sidebarShellFor).key, shell.key);
    } finally { await page.close(); }
    // Closing the page starts the asynchronous lease release and tmux detach.
    await t.waitFor(async () => {
      assert.equal(local.watches.size, 0);
      assert.equal(await tmux('display-message', '-p', '-t', shell.session, '#{session_attached}'), '0');
    }, { timeout: 5000, interval: 50 });
  }
});

test('a late side terminal response releases the reopened menu without taking over a new chat view', {
  skip: !playwright, timeout: 20000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agents = ['Original chat', 'Other chat'].map((title, index) => ({
    id: 'chat-' + index, title, kind: 'codex', state: 'idle', chat: true, thread: randomUUID(),
    pane: { key: '1.2.' + index + '.4', pane: '%' + index, window: '@' + index, session: '$5' },
  }));
  const shell = { key: '1.2.9.10', pane: '%9', window: '@4', session: '$5', cols: 80, rows: 24,
    sidebarShellFor: agents[0].pane.key, cwd: '/fixture' };
  const first = Promise.withResolvers();
  const requests = [];
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  try {
    await page.routeWebSocket('**/api/terminal?*', (socket) => socket.send(JSON.stringify({ initial: '', cols: 80, rows: 24, writable: false })));
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/session') return route.continue();
      if (path === '/api/workspace') return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents }] } });
      if (path === '/api/sidebar-shell') {
        requests.push(route.request().postDataJSON().agent);
        if (requests.length === 1) await first.promise;
        return route.fulfill({ json: shell });
      }
      return route.fulfill({ json: { messages: [] } });
    });
    const select = (agent) => page.locator('#groups').getByText(agent.title, { exact: true }).click();
    const side = page.locator('#overlay').getByRole('button', { name: 'Side terminal', exact: true });
    const panel = page.locator('#link-panel .side-terminal:visible');
    await page.goto(origin + '/agents');
    await select(agents[0]);
    await openSideTerminal(page);
    await t.waitFor(() => assert.deepEqual(requests, [agents[0].id]));
    await select(agents[1]);
    await page.locator('#chat-menu').click();
    assert.ok(await side.isEnabled());
    await page.keyboard.press('Escape');
    await select(agents[0]);
    await page.locator('#chat-menu').click();
    assert.ok(await side.isDisabled());
    first.resolve();
    await t.waitFor(async () => assert.ok(await side.isEnabled()), { timeout: 3000 });
    assert.equal(await panel.count(), 0);
    assert.deepEqual(requests, [agents[0].id]);
    await side.click();
    await panel.waitFor();
    assert.deepEqual(requests, [agents[0].id, agents[0].id]);
  } finally { first.resolve(); await page.close(); }
});

test('command terminal reports an unsupported connector and an offline node', { skip: !playwright, timeout: 20000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5' };
  const agent = { id: 'old-connector-agent', title: 'Old connector Agent', kind: 'codex', state: 'idle', chat: true, pane };
  let online = true;
  let attempts = 0;
  const page = await browser.newPage({ serviceWorkers: 'block' });
  try {
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/session') return route.continue();
      if (path === '/api/workspace') return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: online ? 'online' : 'offline', snapshotAvailable: true, agents: [agent] }] } });
      if (path === '/api/sidebar-shell') { attempts++; return route.fulfill({ status: 409, json: { error: 'Update the connector on this machine to open a side terminal.' } }); }
      return route.fulfill({ json: {} });
    });
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await openSideTerminal(page);
    await page.locator('#toast').getByText('Update the connector on this machine to open a side terminal.').waitFor();
    assert.equal(attempts, 1);
    online = false;
    await page.reload();
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await openSideTerminal(page);
    await page.locator('#toast').getByText('This machine is offline or unavailable.').waitFor();
    assert.equal(attempts, 1);
  } finally { await page.close(); }
});

test('terminal names distinguish side and Agent terminals in both languages and layouts', { skip: !playwright, timeout: 90000 }, async (t) => {
  for (const [locale, sideName, agentName, normalName] of [['en-US', 'Side terminal', 'Agent terminal', 'Open terminal'], ['zh-CN', '侧边终端', 'Agent 终端', '打开终端']]) {
    const { origin, browser } = await fixture(t, undefined, { locale });
    const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 80, rows: 24 };
    const shell = { key: '1.2.9.10', pane: '%9', window: '@4', session: '$5', cols: 80, rows: 24, sidebarShellFor: pane.key, cwd: '/fixture' };
    const agent = { id: 'labels-agent', title: 'Label fixture', kind: 'codex', state: 'idle', chat: true, pane };
    const session = { id: '$5', title: 'Fixture session', pane, windows: [{ id: '@4', index: 1, title: 'Fixture window', panes: [pane, shell] }] };
    for (const mobile of [false, true]) for (const rtl of [false, true]) {
      const page = await browser.newPage({ serviceWorkers: 'block', viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: mobile, hasTouch: mobile });
      page.setDefaultTimeout(7000);
      if (rtl) await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => { document.documentElement.dir = 'rtl'; }));
      try {
        await page.routeWebSocket('**/api/terminal?*', (socket) => socket.send(JSON.stringify({ initial: '', cols: 80, rows: 24, writable: false })));
        await page.route('**/api/**', (route) => {
          const path = new URL(route.request().url()).pathname;
          if (path === '/api/session') return route.continue();
          if (path === '/api/workspace') return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent], sessions: [session] }] } });
          if (path === '/api/sidebar-shell') return route.fulfill({ json: shell });
          return route.fulfill({ json: {} });
        });
        await page.goto(origin + '/agents');
        await page.locator('#groups').getByText(agent.title, { exact: true }).click();
        const headerButton = page.getByRole('button', { name: agentName, exact: true });
        assert.equal(await headerButton.getAttribute('data-tooltip'), agentName);
        await headerButton.focus();
        await page.keyboard.press('Enter');
        await page.locator('#link-panel .side-terminal:visible').waitFor();
        assert.match(await page.locator('#link-tab-trigger').getAttribute('aria-label'), new RegExp(agentName));
        await page.reload();
        await page.locator('#link-panel .side-terminal:visible').waitFor();
        assert.match(await page.locator('#link-tab-trigger').getAttribute('aria-label'), new RegExp(agentName));
        await page.locator('#close-link-panel:visible, #back-link-panel:visible').click();
        await page.locator('#chat-menu').click();
        await page.locator('#overlay').getByRole('button', { name: sideName, exact: true }).click();
        // The old Agent terminal stays visible but inert during its closing animation.
        await page.locator('#link-panel:not([inert]) .side-terminal:visible').waitFor();
        assert.match(await page.locator('#link-tab-trigger').getAttribute('aria-label'), new RegExp(sideName));
        await page.reload();
        await page.locator('#link-panel .side-terminal:visible').waitFor();
        assert.match(await page.locator('#link-tab-trigger').getAttribute('aria-label'), new RegExp(sideName));
        if (mobile) await page.locator('#back-link-panel:visible').click();
        await page.goto(origin + '/sessions');
        await page.locator('#groups').getByText(session.title, { exact: true }).click();
        const row = page.locator('#groups .pane-row').first();
        if (!await row.isVisible()) await page.locator('#groups .session-toggle').first().click();
        await row.click({ button: 'right' });
        await page.locator('#overlay').getByRole('button', { name: normalName, exact: true }).waitFor();
      } finally { await page.close(); }
    }
  }
});

test('Agent, sidebar and switcher menus share semantic action order on desktop and touch', { skip: !playwright, timeout: 45000 }, async (t) => {
  const direction = randomUUID();
  const ownerPane = { key: '2.3.4.5', pane: '%4', window: '@4', session: '$5', direction, directionExpert: true };
  const executorPane = { key: '2.3.6.7', pane: '%6', window: '@6', session: '$5', direction };
  const owner = { id: 'order-owner', title: 'Order owner', kind: 'codex', state: 'idle', chat: true, structured: true,
    direction, expert: true, thread: randomUUID(), canRename: true, canClose: true, pane: ownerPane };
  const executor = { id: 'order-executor', title: 'Order executor', kind: 'codex', state: 'working', chat: true, structured: true,
    direction, thread: randomUUID(), canRename: true, canClose: false, pane: executorPane };
  const node = { id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agentRename: true,
    directionSubdirectionCreation: true, sidebar: { launchProfiles: true }, agents: [owner, executor], pinnedAgents: [],
    sessions: [{ id: '$5', title: 'Order direction', pane: ownerPane, windows: [
      { id: '@4', index: 1, title: owner.title, panes: [ownerPane] },
      { id: '@6', index: 2, title: executor.title, panes: [executorPane] },
    ] }] };
  const { origin, browser } = await fixture(t);
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ serviceWorkers: 'block', viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(7000);
    try {
      await page.route('**/api/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/api/session') return route.continue();
        if (path === '/api/workspace') return route.fulfill({ json: { nodes: [node], sharedTasks: true } });
        return route.fulfill({ json: { messages: [] } });
      });
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(owner.title, { exact: true }).click();
      await page.locator('#chat-menu').focus();
      await page.keyboard.press('Enter');
      const menu = page.locator('#sheet-body');
      await menu.getByRole('button', { name: 'Side terminal', exact: true }).waitFor();
      assert.deepEqual(await menu.locator('.sheet-row').evaluateAll((rows) => rows.map((row) => row.dataset.menuPurpose)),
        ['add', 'access', 'pin', 'rename', 'organize', 'filter', 'close']);
      if (!mobile) {
        await page.keyboard.press('Home');
        assert.equal(await menu.locator('.sheet-row').first().evaluate((row) => row === document.activeElement), true);
        await page.keyboard.press('ArrowDown');
        assert.equal(await menu.locator('.sheet-row').nth(1).evaluate((row) => row === document.activeElement), true);
      }
      await page.keyboard.press('Escape');
      node.pinnedAgents = [owner];
      await page.reload();
      await page.locator('#chat-menu').click();
      await menu.getByRole('button', { name: 'Unpin', exact: true }).waitFor();
      assert.deepEqual(await menu.locator('.sheet-row').evaluateAll((rows) => rows.map((row) => row.dataset.menuPurpose)),
        ['add', 'access', 'pin', 'rename', 'organize', 'filter', 'close']);
      await page.keyboard.press('Escape');
      node.pinnedAgents = [];
      await page.reload();
      if (mobile) await page.locator('#back').click();
      const ownerRow = page.locator('#groups .record-row').filter({ hasText: owner.title }).first();
      if (mobile) await ownerRow.locator('.item-menu').tap();
      else await ownerRow.locator('.record-open').click({ button: 'right' });
      await menu.getByRole('button', { name: 'Agent terminal', exact: true }).waitFor();
      assert.deepEqual(await menu.locator('.sheet-row').evaluateAll((rows) => rows.map((row) => row.dataset.menuPurpose)),
        ['add', 'agentTerminal', 'pin', 'rename', 'organize', 'organize', 'close']);
      await page.keyboard.press('Escape');
      const executorRow = page.locator('#groups .record-row').filter({ hasText: executor.title }).first();
      if (!await executorRow.count()) await ownerRow.locator('.direction-toggle').click();
      // Returning focus to the first menu button can show its tooltip over the next row.
      await page.keyboard.press('Escape');
      await executorRow.locator('.item-menu').click();
      await menu.getByRole('button', { name: 'Agent terminal', exact: true }).waitFor();
      assert.deepEqual(await menu.locator('.sheet-row').evaluateAll((rows) => rows.map((row) => row.dataset.menuPurpose)),
        ['agentTerminal', 'pin', 'rename', 'organize', 'close']);
      assert.equal(await menu.locator('[data-menu-purpose="close"]').isDisabled(), true);
      await page.keyboard.press('Escape');
      await ownerRow.locator('.record-open').click();
      await page.locator('#detail-direction').click();
      const purposes = await menu.locator('[data-menu-purpose]').evaluateAll((rows) => rows.map((row) => row.dataset.menuPurpose));
      assert.equal(purposes[0], 'add');
      assert.ok(purposes.slice(1).every((purpose) => purpose === 'access'));
    } finally { await page.close(); }
  }
});

test('read-only Agent menu explains Rename while preserving action order', { skip: !playwright, timeout: 20000 }, async (t) => {
  const direction = randomUUID();
  const pane = { key: '2.3.4.5', pane: '%4', window: '@4', session: '$5', direction, directionExpert: true };
  const agent = { id: 'viewer-owner', title: 'Viewer owner', kind: 'codex', state: 'idle', chat: true,
    direction, expert: true, thread: randomUUID(), canRename: true, canClose: true, pane };
  const node = { id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agentRename: true,
    directionSubdirectionCreation: true, sidebar: { launchProfiles: true }, agents: [agent],
    sessions: [{ id: '$5', title: 'Direction', pane, windows: [] }] };
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block' });
  try {
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/session') return route.fulfill({ json: { authenticated: true, role: 'viewer', nodes: ['local'], viewId: 'fixture-viewer' } });
      if (path === '/api/workspace') return route.fulfill({ json: { nodes: [node], sharedTasks: true } });
      return route.fulfill({ json: { messages: [] } });
    });
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await page.locator('#chat-menu').click();
    const menu = page.locator('#sheet-body');
    await menu.getByRole('button', { name: 'Side terminal', exact: true }).waitFor();
    assert.deepEqual(await menu.locator('.sheet-row').evaluateAll((rows) => rows.map((row) => row.dataset.menuPurpose)),
      ['access', 'rename', 'filter']);
    const rename = menu.getByRole('button', { name: 'Rename', exact: true });
    assert.equal(await rename.isDisabled(), true);
    await rename.getByText('Your Workbench access cannot rename this Agent.', { exact: true }).waitFor();
  } finally { await page.close(); }
});

test('persistent chat issues stay by the header without shifting the list or blocking controls', { skip: !playwright, timeout: 40_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' };
  const agent = { id: 'toast-placement', kind: 'claude', title: 'Placement fixture', pane, state: 'idle', chat: true, conversation: 'terminal' };
  for (const [width, height] of [[1440, 900], [390, 844], [320, 720]]) {
    const mobile = width < 768;
    const page = await browser.newPage({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/session') return route.continue();
      if (path === '/api/workspace') return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent], pinnedAgents: [agent] }] } });
      if (path === '/api/prompt') return route.fulfill({ status: 409, json: { error: 'Finish the draft in the Agent terminal before sending this message. '.repeat(5), code: 'agent_terminal_draft' } });
      return route.fulfill({ json: {} });
    });
    try {
      await page.goto(origin + '/agents');
      const agentRow = page.locator('#groups').getByText(agent.title, { exact: true });
      const listPosition = () => agentRow.evaluate((row) => {
        const list = row.closest('.pinned-list');
        const { top, height } = list.getBoundingClientRect();
        return { rowTop: row.getBoundingClientRect().top, top, height, scroll: list.scrollTop };
      });
      await agentRow.waitFor();
      const before = await listPosition();
      await agentRow.click();
      const lastMessage = 'Last failure\n' + 'Averylongidentifier'.repeat(48) + '\nThe last line is still saved.';
      for (const message of ['First failure', lastMessage]) {
        await page.locator('#chat-input').fill(message);
        await page.locator('#send').click();
        await page.locator('#outgoing-messages [data-delivery-state="failed"]').getByText(message.split('\n')[0]).waitFor();
      }
      const toast = page.locator('#toast[data-issue]');
      await toast.waitFor();
      const measure = (header) => toast.evaluate((notice, selector) => {
        const { top, bottom, left, right } = notice.getBoundingClientRect();
        const headerBottom = document.querySelector(selector).getBoundingClientRect().bottom;
        const actionsBottom = notice.querySelector('.notification-toast-actions').getBoundingClientRect().bottom;
        return { top, bottom, left, right, headerBottom, actionsBottom, viewportBottom: visualViewport.offsetTop + visualViewport.height };
      }, header);
      const byHeader = ({ top, headerBottom }) => top >= headerBottom && top - headerBottom <= 8;
      const chat = await measure('.detail-bar');
      assert.ok(byHeader(chat), JSON.stringify(chat));
      assert.equal(await toast.locator('#notification-title').textContent(), 'Message failed to send');
      assert.equal(await toast.locator('blockquote').textContent(), lastMessage);
      await toast.getByRole('button', { name: 'View 2 issues', exact: true }).waitFor();
      const last = page.locator('#outgoing-messages [data-delivery-state="failed"]').last();
      const remove = last.getByRole('button', { name: 'Delete', exact: true });
      await remove.scrollIntoViewIfNeeded();
      const bounds = await toast.evaluate((notice) => {
        const toast = notice.getBoundingClientRect();
        const composer = document.querySelector('.composer-wrap').getBoundingClientRect();
        const action = [...document.querySelectorAll('#outgoing-messages [data-delivery-state="failed"]')].at(-1).querySelector('button').getBoundingClientRect();
        const rect = (selector) => notice.querySelector(selector).getBoundingClientRect();
        return { top: toast.top, bottom: toast.bottom, left: toast.left, right: toast.right, width: innerWidth,
          composer: composer.top, actionTop: action.top, actionBottom: action.bottom,
          closeBottom: rect('#notification-dismiss').bottom, quoteTop: rect('blockquote').top,
          quoteBottom: rect('blockquote').bottom, reasonTop: rect('#notification-reason').top,
          actionsAlign: getComputedStyle(notice.querySelector('.notification-toast-actions')).justifyContent };
      });
      assert.ok(bounds.top >= 49 && bounds.bottom <= bounds.composer, JSON.stringify(bounds));
      assert.ok(bounds.left >= 0 && bounds.right <= bounds.width, JSON.stringify(bounds));
      assert.ok(bounds.closeBottom <= bounds.quoteTop && bounds.quoteBottom <= bounds.reasonTop, JSON.stringify(bounds));
      assert.equal(bounds.actionsAlign, 'flex-end');
      assert.ok(bounds.bottom <= bounds.actionTop || bounds.top >= bounds.actionBottom, JSON.stringify(bounds));
      await toast.getByRole('button', { name: 'Retry', exact: true }).click({ trial: true });
      if (mobile) {
        await page.locator('#chat-input').fill('Independent draft');
        await page.setViewportSize({ width, height: 505 });
        assert.ok(byHeader(await measure('.detail-bar')));
        const placement = await toast.evaluate((element) => ({ notice: element.getBoundingClientRect().bottom, composer: document.querySelector('.composer-wrap').getBoundingClientRect().top }));
        assert.ok(placement.notice <= placement.composer, JSON.stringify(placement));
      }
      await remove.click();
      await toast.locator('blockquote').getByText('First failure', { exact: true }).waitFor();
      if (mobile) {
        await page.setViewportSize({ width, height });
        await page.locator('#back').click();
      }
      await agentRow.waitFor();
      const listNotice = await measure('#home-bar');
      assert.ok(byHeader(listNotice) && listNotice.bottom < listNotice.viewportBottom, JSON.stringify(listNotice));
      assert.ok(listNotice.actionsBottom <= listNotice.bottom, JSON.stringify(listNotice));
      assert.deepEqual(await listPosition(), before);
      const row = page.locator('#groups .record-row').filter({ has: page.getByText(agent.title, { exact: true }) });
      await row.locator('.record-open').click({ position: { x: 15, y: 20 }, trial: true });
      if (mobile) await row.locator('.item-menu').click({ trial: true });
      await page.locator('#search-trigger').click({ trial: true });
      await page.locator('#notification-trigger').click();
      await page.locator('#notification-center .notification-issue').getByText('First failure', { exact: true }).waitFor();
      await page.locator('#notification-center').getByRole('button', { name: 'Show notice', exact: true }).click();
      await toast.waitFor();
      await toast.getByRole('button', { name: 'Dismiss notification' }).click();
      await toast.waitFor({ state: 'hidden' });
      assert.deepEqual(await listPosition(), before);
      t.diagnostic(JSON.stringify({ width, height, chat, listNotice, listRowShift: 0 }));
    } finally { await page.close(); }
  }
});

test('node status uses the global toast without shifting records or interrupting delivery issues', {
  skip: !playwright, timeout: 65_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agents = Array.from({ length: 28 }, (_, index) => ({
    id: 'notice-agent-' + index, title: 'Fixture agent ' + String(index + 1).padStart(2, '0'), kind: 'claude',
    state: 'idle', chat: true, conversation: 'terminal',
    pane: { key: '1.2.' + (index + 10) + '.4', pane: '%' + (index + 10), window: '@' + (index + 10), session: '$5' },
  }));
  for (const [width, height] of [[1440, 900], [390, 844], [320, 720]]) {
    await t.test(width + 'px', { timeout: 60_000 }, async () => {
      const mobile = width < 768;
      const page = await browser.newPage({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
      page.setDefaultTimeout(6500);
      const local = { id: 'local', name: 'This machine', state: 'online', snapshotAvailable: true, agents };
      const east = { id: 'east', name: 'East machine', state: 'online', snapshotAvailable: true, agents: [] };
      const west = { id: 'west', name: 'West machine', state: 'online', snapshotAvailable: true, agents: [] };
      await page.route('**/api/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/api/session') return route.continue();
        if (path === '/api/workspace') return route.fulfill({ json: { nodes: [local, east, west], sharedTasks: true } });
        if (path === '/api/prompt') return route.fulfill({ status: 409,
          json: { error: 'Finish the draft in the Agent terminal before sending this message.', code: 'agent_terminal_draft' } });
        return route.fulfill({ json: {} });
      });
      const groups = page.locator('#groups');
      const row = groups.locator('.record-row').filter({ has: page.getByText(agents[9].title, { exact: true }) });
      const notice = page.locator('#toast[data-node-status]');
      const eastLine = notice.locator('li').filter({ hasText: east.name });
      const westLine = notice.locator('li').filter({ hasText: west.name });
      const listPosition = () => row.evaluate((element) => {
        const list = element.closest('.list-content');
        const { top, height } = list.getBoundingClientRect();
        return { rowTop: element.getBoundingClientRect().top, top, height, scroll: list.scrollTop, scrollHeight: list.scrollHeight };
      });
      const afterCatalog = () => page.waitForResponse((reply) => new URL(reply.url()).pathname === '/api/workspace' && reply.ok());
      async function checkPlacement(header) {
        const placement = await notice.evaluate((element, selector) => {
          const box = element.getBoundingClientRect();
          const composer = document.querySelector('.composer-wrap').getBoundingClientRect();
          return { fixed: getComputedStyle(element).position === 'fixed', top: box.top, bottom: box.bottom,
            header: document.querySelector(selector).getBoundingClientRect().bottom,
            composer: composer.height ? composer.top : innerHeight,
            left: box.left, right: box.right, width: innerWidth };
        }, header);
        assert.ok(placement.fixed && placement.top >= placement.header && placement.bottom <= placement.composer
          && placement.left >= 0 && placement.right <= placement.width, JSON.stringify(placement));
      }
      try {
        await page.goto(origin + '/agents');
        await row.waitFor();
        await row.evaluate((element) => {
          const list = element.closest('.list-content');
          list.scrollTop += element.getBoundingClientRect().top - list.getBoundingClientRect().top - 48;
        });
        await row.locator('.record-open').evaluate((element) => element.focus({ preventScroll: true }));
        const before = await listPosition();
        assert.ok(before.scroll > 0);
        east.catalogStale = true;
        west.state = 'offline';
        await eastLine.getByText('Snapshot delayed', { exact: true }).waitFor();
        await westLine.getByText('Offline', { exact: true }).waitFor();
        assert.equal(await notice.locator('li').count(), 2);
        assert.deepEqual(await listPosition(), before);
        assert.equal(await row.locator('.record-open').evaluate((element) => element === document.activeElement), true);
        assert.equal(await groups.getByText('Snapshot delayed', { exact: true }).count(), 0);
        assert.equal(await groups.getByText('Offline', { exact: true }).count(), 0);
        assert.match(await page.locator('#notification-announcement').textContent(), /East machine Snapshot delayed.*West machine Offline/);
        await checkPlacement('#home-bar');
        await page.locator('#search-trigger').click({ trial: true });
        await row.locator('.record-open').click({ position: { x: 15, y: 20 }, trial: true });
        if (mobile) await row.locator('.item-menu').click({ trial: true });

        await notice.getByRole('button', { name: 'Dismiss node status', exact: true }).press(mobile ? 'Enter' : 'Escape');
        await notice.waitFor({ state: 'hidden' });
        assert.equal(await page.locator('#notification-trigger').evaluate((button) => button === document.activeElement), true);
        await afterCatalog();
        assert.equal(await notice.isVisible(), false);
        assert.deepEqual(await listPosition(), before);

        east.catalogStale = false;
        east.snapshotAvailable = false;
        await eastLine.getByText('Snapshot unavailable', { exact: true }).waitFor();
        assert.equal(await westLine.count(), 0);
        assert.deepEqual(await listPosition(), before);

        await row.locator('.record-open').click({ position: { x: 15, y: 20 } });
        const input = page.locator('#chat-input');
        await input.fill('Keep the failed delivery visible');
        await page.locator('#send').click();
        const failure = page.locator('#toast[data-issue][data-card-variant="warning"]');
        await failure.getByText('Message failed to send', { exact: true }).waitFor();
        assert.equal(await failure.locator('blockquote').textContent(), 'Keep the failed delivery visible');
        const refreshed = afterCatalog();
        east.snapshotAvailable = true;
        west.state = 'online';
        west.catalogStale = true;
        await refreshed;
        assert.equal(await notice.isVisible(), false);
        assert.ok(await failure.isVisible());
        if (mobile) await page.setViewportSize({ width, height: 505 });
        await failure.getByRole('button', { name: 'Dismiss notification', exact: true }).press('Escape');
        await westLine.getByText('Snapshot delayed', { exact: true }).waitFor();
        assert.equal(await eastLine.count(), 0);
        await checkPlacement('.detail-bar');
        assert.ok(await page.locator('#outgoing-messages [data-delivery-state="failed"]').isVisible());
        west.catalogStale = false;
        await notice.waitFor({ state: 'hidden' });
        const announcement = page.locator('#notification-announcement');
        assert.equal(await announcement.textContent(), '');

        if (mobile) {
          await page.setViewportSize({ width, height });
          await page.locator('#back').click();
        }
        await row.waitFor();
        assert.deepEqual(await listPosition(), before);
        west.state = 'offline';
        await westLine.getByText('Offline', { exact: true }).waitFor();
        assert.deepEqual(await listPosition(), before);
        t.diagnostic(JSON.stringify({ width, height, listRowShift: 0, listScrollPreserved: before.scroll }));
      } finally {
        await page.close();
      }
    });
  }
});

test('Switch coding agent opens from peer rows, preserving local handoff drafts', {
  skip: !playwright, timeout: 50_000,
}, async (t) => {
  const direction = randomUUID();
  const member = (slot, expert, title, kind = 'codex') => ({
    id: 'agent-' + String(slot).repeat(24), thread: randomUUID(), title, manualTitle: title, kind,
    expert, direction, state: 'idle', chat: true, canClose: true,
    pane: { key: `1.2.${slot}.5`, pane: '%' + slot, session: '$1', window: '@' + slot,
      direction, directionExpert: expert },
  });
  const owner = member(1, true, 'Company direction');
  const worker = member(2, false, 'Personal fixture', 'claude');
  let source;
  let after;
  let current = [owner, worker];
  const changes = [];
  const review = 'a'.repeat(64);
  const local = (method, args) => {
    if (method === 'catalog') return { snapshotAvailable: true, agents: current };
    if (method === 'agent-switch-options') {
      assert.ok([owner.id, worker.id].includes(args.agent));
      const current = args.agent === worker.id ? 'claude' : 'codex';
      return { current, review, handoffProtocol: 1, sourcePermission: 'manual',
        ...(current === 'claude' && { sourceWorking: true, tasks: { tasks: [19], pending: 1, uncertain: 2, graded: true } }),
        targets: [
        { id: 'codex', label: 'Codex', available: current !== 'codex' },
        { id: 'claude', label: 'Claude Code', available: current !== 'claude', loginOnFirstSend: true },
        { id: 'traex', label: 'TraeX', available: false, reason: 'Sign in on this node' },
        { id: 'antigravity', label: 'Antigravity (AGY)', available: true, loginOnFirstSend: true },
      ] };
    }
    if (method === 'switch-agent-handoff') {
      changes.push(args);
      assert.equal(args.agent, source.id);
      assert.equal(args.pane, source.pane.key);
      assert.equal(args.provider, 'antigravity');
      assert.equal(args.review, review);
      if (source === worker && changes.length === 1) return { waitingForSource: true };
      if (source === worker && !args.profileReview) {
        return { profileReview: 'd'.repeat(64), profile: { cli: 'antigravity', model: 'Example', effort: 'high' } };
      }
      if (source === worker) assert.equal(args.profileReview, 'd'.repeat(64));
      current = [after, ...current.filter(({ id }) => id !== source.id), { ...source, expert: false, direction: undefined,
        pane: { ...source.pane, directionExpert: false, direction: undefined, session: '$8' } }];
      return { paneId: after.pane.pane, paneKey: after.pane.key, pane: after.pane, previousSession: 'Previous Agent fixture',
        handoff: { state: 'delivered' } };
    }
    return {};
  };
  for (const mobile of [false, true]) {
    source = mobile ? worker : owner;
    after = member(3, source.expert, 'New fixture', 'antigravity');
    current = [owner, worker];
    changes.length = 0;
    const { origin, browser } = await fixture(t, local, { sharedTasks: true, directionAssignments: async () => [] });
    const page = await browser.newPage({
      viewport: mobile ? { width: 360, height: 800 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
    });
    page.setDefaultTimeout(5500);
    const submissions = [];
    const scriptErrors = [];
    page.on('pageerror', (error) => scriptErrors.push(error.message));
    page.on('request', (request) => {
      if (request.method() !== 'POST') return;
      const path = new URL(request.url()).pathname;
      if (path === '/api/agent-switch' || path === '/api/prompt') submissions.push({ path, body: request.postDataJSON() });
    });
    await page.goto(origin + '/agents');
    const edit = async (title) => {
      const record = page.locator('.record-open').filter({ hasText: title });
      await record.waitFor();
      const menu = page.locator('.record-row').filter({ has: record }).locator('button.item-menu');
      await menu.click();
      try {
        await page.getByRole('button', { name: 'Switch coding agent', exact: true }).click();
      } catch (error) {
        t.diagnostic(JSON.stringify({ mobile, title, menu: await page.locator('#overlay').textContent(), scriptErrors }));
        throw error;
      }
      await page.locator('#overlay').getByText(/previous terminal, history and drafts stay/).waitFor();
    };
    await edit(owner.manualTitle);
    const overlay = page.locator('#overlay');
    const confirm = overlay.getByRole('button', { name: 'Confirm switch' });
    const target = overlay.getByRole('button', { name: /Target CLI/ });
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(await overlay.locator('form .sheet-actions button').count(), 1);
    await target.filter({ hasText: 'Codex' }).waitFor();
    if (mobile) await overlay.locator('#close').tap();
    else await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'hidden' });
    assert.equal(changes.length, 0);
    await edit(source.manualTitle);
    const draftKey = (agent) => 'workbench-chat-v1/draft/local/thread/' + agent.thread;
    await page.evaluate(({ original, existing }) => {
      localStorage.setItem(original, JSON.stringify({ text: 'Unsent original draft' }));
      if (existing) localStorage.setItem(existing, JSON.stringify({ text: 'Another tab’s draft' }));
    }, { original: draftKey(source), existing: !mobile && draftKey(after) });
    const currentCLI = mobile ? 'Claude Code' : 'Codex';
    await target.filter({ hasText: currentCLI }).waitFor();
    await overlay.getByText('Unavailable CLIs', { exact: true }).click();
    await overlay.getByText('TraeX · Sign in on this node', { exact: true }).waitFor();
    await overlay.getByText('Unavailable CLIs', { exact: true }).click();
    if (mobile) await target.tap();
    else await target.press('Enter');
    const picker = page.locator('#picker-options');
    {
      const info = picker.getByRole('button', { name: /Antigravity.*Credentials are configured/ });
      if (mobile) await info.tap();
      else await info.hover();
      await page.getByRole('tooltip').getByText('Credentials are configured. The CLI checks them when you first send.').waitFor();
      assert.equal(await picker.locator('small').filter({ hasText: 'Credentials are configured' }).count(), 0);
      assert.equal(await confirm.isDisabled(), true);
    }
    const agy = picker.getByRole('button', { name: 'Antigravity (AGY)', exact: true });
    await agy.waitFor();
    assert.equal(await picker.getByRole('button', { name: currentCLI, exact: true }).count(), 0);
    assert.equal(await picker.getByRole('button', { name: /TraeX/ }).count(), 0);
    assert.equal(await confirm.isDisabled(), true);
    if (mobile) await agy.tap();
    else {
      await page.keyboard.press('Escape');
      await picker.waitFor({ state: 'hidden' });
      assert.equal(await target.evaluate((button) => button === document.activeElement), true);
      await target.press('Enter');
      await picker.getByRole('button', { name: 'Claude Code', exact: true }).waitFor();
      await page.keyboard.press('ArrowDown');
      assert.equal(await agy.evaluate((button) => button === document.activeElement), true);
      await page.keyboard.press('Enter');
    }
    assert.equal(changes.length, 0);
    const summary = overlay.getByRole('textbox', { name: 'Handoff summary (optional)' });
    await overlay.getByRole('button', { name: 'Insert template' }).click();
    assert.match(await summary.inputValue(), /Goal:\n\nProgress:\n\nNext step:/);
    const note = 'Review the open changes before continuing.';
    await summary.fill(note);
    if (mobile) {
      await overlay.getByText('Active tasks moving to the new Agent: #19.').waitFor();
      await overlay.getByText('Queued notices confirmed unsent and moving with the tasks: 1.').waitFor();
      await overlay.getByText(/delivery to the previous Agent could not be verified: 2/).waitFor();
    }
    await confirm.dblclick();
    if (mobile) {
      await overlay.getByRole('status').getByText('Waiting for the current turn to finish…').waitFor();
      await overlay.getByRole('status').getByText(/Example · high/).waitFor();
      assert.equal(changes.length, 2);
      await confirm.tap();
    }
    await page.locator('#detail-name').filter({ hasText: after.manualTitle }).waitFor();
    assert.equal(changes.length, mobile ? 3 : 1);
    assert.match(changes[0].requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(new Set(changes.map(({ requestId }) => requestId)), new Set([changes[0].requestId]));
    assert.deepEqual(submissions, changes.map((change) => ({
      path: '/api/agent-switch', body: { node: 'local', ...change },
    })));
    const saved = (key) => page.evaluate((draft) => JSON.parse(localStorage.getItem(draft))?.text, key);
    assert.equal(await saved(draftKey(source)), 'Unsent original draft');
    if (mobile) {
      assert.equal(await saved(draftKey(after)), note);
      assert.equal(await page.locator('#chat-input').inputValue(), note);
      await page.reload();
      await page.locator('#detail-name').filter({ hasText: after.manualTitle }).waitFor();
      assert.equal(await page.locator('#chat-input').inputValue(), note);
    } else {
      assert.equal(await saved(draftKey(after)), 'Another tab’s draft');
      await page.getByRole('button', { name: 'Review handoff summary', exact: true }).click();
      assert.equal(await overlay.getByRole('textbox', { name: 'Review handoff summary' }).inputValue(), note);
      await overlay.getByRole('button', { name: 'Use as draft' }).click();
      await overlay.getByText(/conversation already has input/).waitFor();
      assert.equal(await saved(draftKey(after)), 'Another tab’s draft');
    }
    await page.close();
  }
});

test('switching Codex to a new Codex session sends the selected model', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const direction = randomUUID();
  const agent = { id: 'agent-' + 'a'.repeat(24), thread: randomUUID(), title: 'Codex fixture',
    kind: 'codex', direction, state: 'idle', chat: true, canClose: true,
    pane: { key: '1.2.3.5', pane: '%3', session: '$1', window: '@3', direction } };
  let submitted;
  const local = (method, args) => {
    if (method === 'catalog') return { snapshotAvailable: true, agents: [agent] };
    if (method === 'agent-switch-options') return { current: 'codex', currentLabel: 'Codex',
      review: 'a'.repeat(64), handoffProtocol: 1, sourcePermission: 'manual', tasks: { tasks: [] },
      targets: [{ id: 'codex', label: 'Codex', available: true }] };
    if (method === 'switch-agent-handoff') { submitted = args; return { reason: 'Fixture stopped' }; }
    return {};
  };
  const { origin, browser } = await fixture(t, local, { sharedTasks: true, directionAssignments: async () => [] });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  try {
    await page.goto(origin + '/agents');
    const record = page.locator('.record-open').filter({ hasText: agent.title });
    await record.waitFor();
    await page.locator('.record-row').filter({ has: record }).locator('button.item-menu').click();
    await page.getByRole('button', { name: 'Switch coding agent', exact: true }).click();
    const overlay = page.locator('#overlay');
    await overlay.getByRole('button', { name: /Target CLI/ }).click();
    await page.getByRole('button', { name: 'New Codex session', exact: true }).click();
    await overlay.getByRole('textbox', { name: 'Codex model (optional)' }).fill('group/gpt-sol');
    await overlay.getByRole('button', { name: 'Confirm switch', exact: true }).click();
    await overlay.getByText('Fixture stopped').waitFor();
    assert.equal(submitted.provider, 'codex');
    assert.equal(submitted.model, 'group/gpt-sol');
  } finally { await page.close(); }
});

test('chat scrollbar reaches the composer and remains usable on desktop and mobile', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const thread = '01944000-1111-7777-aaaa-555555555555';
  const agent = { id: 'scroll-fixture', title: 'Scroll fixture', kind: 'codex', state: 'idle', chat: true, thread,
    pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
  const { origin, browser } = await fixture(t, () => ({}), { showScrollbars: true });
  for (const mobile of [false, true]) for (const rtl of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1280, height: 780 }, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    try {
      if (rtl) await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => { document.documentElement.dir = 'rtl'; }));
      await page.route('**/api/**', (route) => {
        switch (new URL(route.request().url()).pathname) {
          case '/api/session': return route.continue();
          case '/api/workspace': return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent] }] } });
          case '/api/history': return route.fulfill({ json: { messages: [], before: null } });
          default: return route.fulfill({ json: {} });
        }
      });
      await page.goto(origin + '/agents');
      await page.locator('#groups .record-copy b').getByText(agent.title, { exact: true }).click();
      const history = page.locator('#history');
      const input = page.locator('#chat-input');
      await input.fill('A usable draft');
      await history.evaluate((el) => { el.querySelector('#messages').innerHTML = '<div style="height:2400px">long history</div>'; el.scrollTop = 0; });
      await page.waitForFunction(() => {
        const h = document.querySelector('#history').getBoundingClientRect();
        const c = document.querySelector('.composer-wrap').getBoundingClientRect();
        return Math.abs(h.bottom - c.bottom) < 1 && h.bottom > c.top;
      });
      assert.equal(await input.inputValue(), 'A usable draft');
      await page.waitForTimeout(150);
      await history.evaluate((el) => { el.scrollTop = 1; });
      await page.waitForFunction(() => document.querySelector('.scroll-edges').hasAttribute('data-more-below'));
      const fade = await page.evaluate(() => {
        const edge = document.querySelector('.scroll-edges');
        const history = document.querySelector('#history');
        const composer = document.querySelector('.composer-wrap');
        const pseudo = getComputedStyle(edge, '::after');
        const bounds = edge.getBoundingClientRect(), c = composer.getBoundingClientRect();
        return { edgeBottom: bounds.bottom, composerTop: c.top, background: getComputedStyle(composer, '::before').backgroundColor,
          fadeStart: parseFloat(pseudo.insetInlineStart), fadeEnd: parseFloat(pseudo.insetInlineEnd),
          gutterStart: parseFloat(history.style.getPropertyValue('--scroll-gutter-start')),
          gutterEnd: parseFloat(history.style.getPropertyValue('--scroll-gutter-end')) };
      });
      assert.ok(Math.abs(fade.edgeBottom - fade.composerTop) < 1);
      assert.notEqual(fade.background, 'rgba(0, 0, 0, 0)');
      assert.equal(fade.fadeStart, fade.gutterStart);
      assert.equal(fade.fadeEnd, fade.gutterEnd);
      const box = await history.boundingBox();
      const inputBox = await input.boundingBox();
      assert.ok(box.y + box.height >= inputBox.y + inputBox.height);
      if (!mobile) {
        await page.mouse.move(1, 1);
        await page.waitForTimeout(700);
        const hidden = await history.evaluate((el) => getComputedStyle(el).scrollbarColor);
        assert.match(hidden, /^rgba\(0, 0, 0, 0\)/);
        const x = rtl ? box.x + 5 : box.x + box.width - 5;
        await page.mouse.move(box.x + box.width / 2, box.y + 30);
        await page.waitForTimeout(250);
        const shown = await history.evaluate((el) => getComputedStyle(el).scrollbarColor);
        assert.notEqual(shown, hidden);
        await history.evaluate((el) => { el.scrollTop = 0; });
        await page.waitForTimeout(200);
        await page.mouse.move(x, box.y + 100);
        await page.mouse.down();
        await page.mouse.move(x, box.y + box.height - 15, { steps: 8 });
        await page.mouse.up();
        const bottom = await history.evaluate((el) => el.scrollTop);
        assert.ok(bottom > 100, 'dragging the native thumb scrolls history');
        await page.mouse.move(x, box.y + box.height - 15);
        await page.mouse.down();
        await page.mouse.move(x, box.y + 30, { steps: 8 });
        await page.mouse.up();
        assert.ok(await history.evaluate((el) => el.scrollTop) < bottom - 100, 'thumb remains draggable beside the composer');
      } else {
        await history.evaluate((el) => { el.scrollTop = 300; });
        assert.ok(await history.evaluate((el) => el.scrollTop) > 0);
      }
      await input.fill('Still editable');
      assert.equal(await input.inputValue(), 'Still editable');
    } finally { await page.close(); }
  }
});

test('Pinned list shares the outer edge and hands scrolling back at the boundary', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const cards = Array.from({ length: 60 }, (_, index) => ({
    id: index + 1, title: 'Scroll ' + index, state: 'todo', pinned: index < 25,
  }));
  const { origin, browser } = await fixture(t, (method) => method === 'tasks' ? { tasks: cards } : {}, { showScrollbars: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  try {
    await page.goto(origin + '/tasks');
    const pins = page.locator('#task-pins');
    const outer = page.locator('#task-rows');
    const checkRail = (inside) => page.waitForFunction((inside) => {
      const el = document.querySelector('#task-pins');
      const list = el.parentElement;
      return getComputedStyle(el).scrollbarWidth === (inside ? 'thin' : 'none')
        && getComputedStyle(list).scrollbarWidth === (inside ? 'none' : 'thin')
        && (!inside || el.getBoundingClientRect().right === list.getBoundingClientRect().right);
    }, inside, { timeout: 3000 });
    await pins.locator('.record-row').first().waitFor();
    await assertPinnedColumns(page, '#task-pins .task-row', '#regular-task-rows .task-row');
    // Sample every frame, including the frame before ResizeObserver runs.
    const frames = await page.evaluateHandle(() => {
      const samples = new Set();
      const capture = () => {
        const boxes = ['#task-pins', '#regular-task-rows'].flatMap((section) =>
          ['.record-row', '.record-open', '.item-menu'].map((selector) => {
            const { x, width } = document.querySelector(section + ' ' + selector).getBoundingClientRect();
            return [x, width];
          }));
        samples.add(JSON.stringify(boxes));
        frame = requestAnimationFrame(capture);
      };
      let frame;
      capture();
      return () => { cancelAnimationFrame(frame); return [...samples]; };
    });
    await pins.hover();
    await checkRail(true);
    await assertPinnedColumns(page, '#task-pins .task-row', '#regular-task-rows .task-row');
    await pins.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(() => document.querySelector('#task-rows').scrollTop > 0);
    await checkRail(false);
    await pins.evaluate(async (el) => {
      const top = el.scrollTop;
      const rows = [...el.children];
      el.replaceChildren();
      void el.scrollHeight;
      el.replaceChildren(...rows);
      el.scrollTop = top;
      el.dispatchEvent(new Event('scroll'));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await checkRail(false);
    await page.mouse.wheel(0, -80);
    await checkRail(true);
    await outer.hover({ position: { x: 80, y: 650 } });
    await checkRail(false);
    const samples = await frames.evaluate((stop) => stop());
    assert.equal(samples.length, 1, samples.join('\n'));
    for (const card of cards) card.pinned = card.id === 1;
    await page.reload();
    await pins.locator('.record-row').first().waitFor();
    await page.waitForFunction(() => document.querySelector('#task-pins').tabIndex === -1);
    await pins.hover();
    await checkRail(false);
    const before = await outer.evaluate((el) => el.scrollTop);
    await page.mouse.wheel(0, 100);
    await page.waitForFunction((top) => document.querySelector('#task-rows').scrollTop > top, before);
  } finally { await page.close(); }
});

test('Pinned scrollbar fades and remains draggable in both directions and touch layouts', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const cards = Array.from({ length: 30 }, (_, index) => ({
    id: index + 1, title: 'Scroll fixture ' + (index + 1), state: 'todo', pinned: index < 25,
  }));
  const { origin, browser } = await fixture(t, (method) => method === 'tasks' ? { tasks: cards } : {}, { showScrollbars: true });
  for (const mobile of [false, true]) for (const rtl of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1280, height: 700 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    try {
      await page.addInitScript(({ rtl }) => {
        localStorage.setItem('workbench.appearance.pinned-visible-rows', '4');
        if (rtl) document.addEventListener('DOMContentLoaded', () => { document.documentElement.dir = 'rtl'; });
      }, { rtl });
      await page.goto(origin + '/tasks');
      const rail = page.locator('#task-pins');
      await rail.locator('.record-row').last().waitFor({ state: 'attached' });
      await page.waitForFunction(() => { const el = document.querySelector('#task-pins'); return el.scrollHeight > el.clientHeight + 100; });
      await assertPinnedColumns(page, '#task-pins .task-row', '#regular-task-rows .task-row');
      const box = await rail.boundingBox();
      if (!mobile) {
        const outer = await page.locator('#task-rows').boundingBox();
        const x = rtl ? outer.x + 5 : outer.x + outer.width - 5;
        await page.mouse.move(1, 1);
        await page.waitForFunction(() => getComputedStyle(document.querySelector('#task-pins')).scrollbarColor
          .startsWith('rgba(0, 0, 0, 0)'));
        await page.mouse.move(box.x + box.width / 2, box.y + 20);
        await page.mouse.move(x, box.y + 20);
        await page.waitForFunction(() => document.querySelector('#task-pins').getAnimations()
          .some((animation) => animation.transitionProperty === 'scrollbar-color' && animation.playState === 'running'));
        await page.waitForTimeout(250);
        await page.mouse.down();
        await page.mouse.move(x, box.y + box.height - 10, { steps: 8 });
        await page.mouse.up();
        assert.ok(await rail.evaluate((el) => el.scrollTop) > 100, JSON.stringify({ mobile, rtl }));
        await page.mouse.move(1, 1);
        await page.waitForFunction(() => document.querySelector('#task-pins').getAnimations()
          .some((animation) => animation.transitionProperty === 'scrollbar-color' && animation.playState === 'running'));
        await page.waitForFunction(() => getComputedStyle(document.querySelector('#task-pins')).scrollbarColor
          .startsWith('rgba(0, 0, 0, 0)'));
      } else {
        const cdp = await page.context().newCDPSession(page);
        const x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height - 20);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 100 }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForFunction(() => document.querySelector('#task-pins').scrollTop > 20);
        assert.equal(await rail.evaluate((el) => getComputedStyle(el).scrollbarWidth), 'thin');
      }
    } finally { await page.close(); }
  }
});

test('update history opens after a verified update and synchronizes tabs', {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const from = 'a'.repeat(40), revision = 'b'.repeat(40);
  let available = true;
  const changeHistory = { revision, compare: async (start) => start === from && available
    ? [{ id: 'c'.repeat(40), title: 'Improve input' }, { id: revision, title: 'Fix terminal contrast' }] : null };
  const { origin, browser } = await fixture(t, () => ({}), { changeHistory });
  for (const mobile of [false, true]) {
    await t.test(mobile ? 'phone' : 'desktop', async () => {
      const context = await browser.newContext({ viewport: { width: mobile ? 390 : 1200, height: 850 }, hasTouch: mobile, isMobile: mobile });
      if (mobile) await context.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
      try {
        const first = await context.newPage();
        await first.goto(origin + '/sessions');
        await first.waitForFunction(() => JSON.parse(localStorage.getItem('workbench-changelog-v1') || 'null')?.seen);
        assert.equal(await first.locator('#changelog-dialog').isVisible(), false, 'first visit establishes baseline');
        await first.evaluate((from) => localStorage.setItem('workbench-changelog-v1', JSON.stringify({ seen: from })), from);
        await first.reload();
        const dialog = first.locator('#changelog-dialog');
        await dialog.getByText('Improve input').waitFor();
        assert.equal(await dialog.locator('.sheet:focus').count(), 1);
        assert.equal(await dialog.locator('button:focus-visible').count(), 0);
        await first.keyboard.press('Tab');
        assert.equal(await dialog.locator('#changelog-close:focus-visible').count(), 1);
        assert.equal(await dialog.getByText('Fix terminal contrast').count(), 1);
        if (process.env.WORKBENCH_CHANGELOG_EVIDENCE) await first.screenshot({ path: join(process.env.WORKBENCH_CHANGELOG_EVIDENCE, mobile ? 'phone.png' : 'desktop.png') });
        const second = await context.newPage(); await second.goto(origin + '/sessions');
        await second.waitForTimeout(400);
        assert.equal(await second.locator('#changelog-dialog').isVisible(), false, 'another tab does not duplicate prompt');
        await dialog.locator('#changelog-close').click();
        await first.waitForFunction((revision) => JSON.parse(localStorage.getItem('workbench-changelog-v1')).seen === revision, revision);
        await second.reload(); await second.waitForTimeout(200);
        assert.equal(await second.locator('#changelog-dialog').isVisible(), false);
        await first.locator('#modules').click(); await first.locator('#settings-trigger').click(); await first.locator('#changelog-open').click();
        await dialog.getByText('Improve input').waitFor();
        await first.keyboard.press('Escape');
        assert.equal(await dialog.isVisible(), false);
        available = false;
        await first.evaluate((from) => localStorage.setItem('workbench-changelog-v1', JSON.stringify({ seen: from })), from);
        await first.reload();
        await dialog.getByText('Complete update history is unavailable. Try again later.').waitFor();
        await dialog.locator('#changelog-close').click();
        assert.equal(await first.evaluate(() => JSON.parse(localStorage.getItem('workbench-changelog-v1')).seen), from);
        available = true;
      } finally { available = true; await context.close(); }
    });
  }
});


test('a real shell update shows verified changes while keeping a conversation draft', {
  skip: !playwright, timeout: 75_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-update-history-'));
  const run = promisify(execFile);
  const git = async (...args) => (await run('git', ['-C', directory, ...args])).stdout.trim();
  await git('init', '-q'); await git('config', 'user.name', 'Fixture'); await git('config', 'user.email', 'fixture@example.invalid');
  const commit = async (title) => { await writeFile(join(directory, 'content'), title); await git('add', 'content'); await git('commit', '-qm', title); };
  await commit('Initial version');
  const before = await createChangelog({ root: directory });
  const probe = createServer();
  const port = await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => { const n = probe.address().port; probe.close(() => resolve(n)); }));
  const origin = 'http://localhost:' + port;
  const direction = randomUUID();
  const agent = { id: 'agent-' + '1'.repeat(24), title: 'Draft Agent', kind: 'codex', direction, expert: true,
    state: 'idle', thread: randomUUID(), chat: true,
    pane: { key: '1.2.3.4', pane: '%3', session: '$5', window: '@2', direction, directionExpert: true } };
  const local = { cleanup() {}, close() {}, request(method) {
    if (method === 'catalog') return { snapshotAvailable: true, agents: [agent] };
    if (method === 'history') return { messages: [] };
    return {};
  } };
  const store = new Store(join(directory, 'state'));
  let gateway;
  let browser;
  try {
    const start = async (history) => startServer({ local, localName: 'Fixture', store, origin, listen: '127.0.0.1:' + port, changeHistory: history });
    gateway = await start(before);
    browser = await playwright.chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1100, height: 850 } });
    page.setDefaultTimeout(10_000);
    await page.goto(origin + '/agents');
    await page.locator('#groups .record-open').filter({ hasText: agent.title }).click();
    await page.locator('#chat-input').fill('Keep this unsent draft');
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('workbench-changelog-v1') || 'null')?.seen);
    await page.evaluate(() => navigator.serviceWorker.ready);
    await commit('Improve input'); await commit('Fix terminal colors');
    const after = await createChangelog({ root: directory });
    await gateway.close(); gateway = await start(after);
    await page.evaluate(async () => (await navigator.serviceWorker.ready).update());
    await page.getByText('New version ready', { exact: true }).first().waitFor();
    await page.locator('#notification-action').click();
    const dialog = page.locator('#changelog-dialog');
    await dialog.getByText('Improve input', { exact: true }).waitFor();
    await dialog.getByText('Fix terminal colors', { exact: true }).waitFor();
    await dialog.locator('#changelog-close').click();
    assert.equal(await page.locator('#chat-input').inputValue(), 'Keep this unsent draft');
  } finally { await browser?.close(); await gateway?.close(); await rm(directory, { recursive: true, force: true }); }
});

test('update history labels the recent fallback and acknowledges equivalent builds', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const from = 'a'.repeat(40), revision = 'b'.repeat(40);
  const changeHistory = { revision, compare: async () => null,
    recent: async () => [{ id: revision, title: 'Recent change' }] };
  const { origin, browser } = await fixture(t, () => ({}), { changeHistory });
  for (const equivalent of [false, true]) {
    if (equivalent) changeHistory.compare = async () => [];
    const page = await browser.newPage({ serviceWorkers: 'block' });
    try {
      await page.addInitScript((from) => localStorage.setItem('workbench-changelog-v1', JSON.stringify({ seen: from })), from);
      await page.goto(origin + '/sessions');
      const dialog = page.locator('#changelog-dialog');
      if (equivalent) {
        await page.waitForFunction((id) => JSON.parse(localStorage.getItem('workbench-changelog-v1')).seen === id, revision);
        await dialog.waitFor({ state: 'hidden' });
        continue;
      }
      await dialog.getByText(/Showing recent changes only/).waitFor();
      await dialog.getByText('Recent change', { exact: true }).waitFor();
      await dialog.locator('#changelog-close').click();
      await page.waitForFunction((id) => JSON.parse(localStorage.getItem('workbench-changelog-v1')).seen === id, revision);
    } finally { await page.close(); }
  }
});

test('update history reports unavailable records in Chinese and can retry', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const from = 'd'.repeat(40), revision = 'e'.repeat(40);
  let available = false;
  const changeHistory = { revision, compare: async () => available ? [{ id: revision, title: 'Verified change' }] : null };
  const { origin, browser } = await fixture(t, () => ({}), { locale: 'zh-CN', changeHistory });
  const page = await browser.newPage({ viewport: { width: 390, height: 850 }, hasTouch: true, isMobile: true });
  try {
    await page.addInitScript((from) => localStorage.setItem('workbench-changelog-v1', JSON.stringify({ seen: from })), from);
    await page.goto(origin + '/sessions');
    const dialog = page.locator('#changelog-dialog');
    await dialog.getByText('无法取得完整更新记录，请稍后重试。').waitFor();
    available = true;
    await dialog.getByRole('button', { name: '重试' }).click();
    await dialog.getByText('Verified change').waitFor();
    await dialog.locator('#changelog-close').click();
    await page.waitForFunction((revision) => JSON.parse(localStorage.getItem('workbench-changelog-v1')).seen === revision, revision);
  } finally { await page.close(); }
});

test('update history reports a missing source identity without inventing a baseline', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const { origin, browser } = await fixture(t, () => ({}), { changeHistory: { revision: null } });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  try {
    await page.goto(origin + '/sessions');
    await page.locator('#modules').click(); await page.locator('#settings-trigger').click();
    await page.locator('#changelog-open').click();
    await page.locator('#changelog-dialog').getByText('Complete update history is unavailable. Try again later.').waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('workbench-changelog-v1')), null);
  } finally { await page.close(); }
});

test('update history does not overwrite a damaged browser baseline', {
  skip: !playwright, timeout: 20_000,
}, async (t) => {
  const { origin, browser } = await fixture(t, () => ({}), { changeHistory: { revision: 'f'.repeat(40) } });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  try {
    await page.addInitScript(() => localStorage.setItem('workbench-changelog-v1', '{broken'));
    await page.goto(origin + '/sessions');
    await page.locator('#modules').click(); await page.locator('#settings-trigger').click();
    await page.locator('#changelog-open').click();
    await page.locator('#changelog-dialog').getByText('Complete update history is unavailable. Try again later.').waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('workbench-changelog-v1')), '{broken');
  } finally { await page.close(); }
});

test('sidebar goal sections persist, filter on secondary tags and show each Agent once', {
  skip: !playwright, timeout: 30000,
}, async (t) => {
  const { browser, origin } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1280, height: 840 } });
  t.after(() => page.close());
  page.setDefaultTimeout(6500);
  const agents = ['Build', 'Design', 'History'].map((group, index) => ({
    id: 'a' + index, title: group, thread: randomUUID(), kind: 'codex', state: index === 2 ? 'working' : 'idle', session: 'work',
    pane: { pane: '%' + index, key: '1.1.1.' + index },
    organization: { title: group + ' goal', group, history: index === 2, tasks: [10 + index],
      tags: [group, index === 0 ? 'Rust' : 'UI'], key: group },
  }));
  let saved;
  await page.route('**/api/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/agents/organization') saved = route.request().postDataJSON();
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { sharedTasks: true, nodes: [
      { id: 'local', name: 'Fixture', state: 'online', agents, sessions: [] },
    ] } });
    return route.fulfill({ json: {} });
  });
  await page.goto(origin + '/agents');
  const rows = page.locator('#agent-rows .record-open');
  await rows.first().waitFor();
  assert.equal(await rows.count(), 2);
  await page.locator('#agent-rows .record-row').filter({ hasText: 'Build goal' }).locator('.item-menu').click();
  await page.getByText('Edit title and group', { exact: true }).click();
  await page.getByLabel('Group', { exact: true }).fill('Quality');
  await page.getByLabel('Extra tags', { exact: true }).fill('Test，Release');
  await page.locator('#sheet-body button[type=submit]').click();
  await page.locator('#sheet-body button[type=submit]').waitFor({ state: 'hidden' });
  assert.deepEqual(saved, { key: 'Build', group: 'Quality', title: '', tags: ['Test', 'Release'] });
  const header = page.locator('.agent-section-heading').filter({ hasText: 'Build' });
  const folderMenu = page.locator('[data-agent-folder="Build"] .agent-section-head .item-menu');
  const folderHead = page.locator('[data-agent-folder="Build"] .agent-section-head');
  const bg = () => folderHead.evaluate((el) => getComputedStyle(el).backgroundColor);
  await page.mouse.move(0, 0);
  const initial = await bg();
  await header.hover();
  const hovered = await bg();
  assert.notEqual(hovered, initial);
  await folderMenu.hover();
  assert.equal(await bg(), hovered);
  const columns = await page.locator('[data-agent-folder="Build"] .record-item').evaluateAll((rows) =>
    rows.map((row) => ['.record-count, .state-dot', '.item-menu .glyph'].map((selector) =>
      row.querySelector(selector).getBoundingClientRect().right)));
  assert.equal(columns.length, 2);
  assert.deepEqual(columns[0], columns[1]);
  await folderMenu.click();
  await page.locator('#overlay').getByText('Expand only this group').click();
  await page.locator('[data-agent-folder="Design"] .agent-section-heading[aria-expanded="false"]').click();
  await folderMenu.click();
  await page.locator('#overlay').getByText('Collapse Build', { exact: true }).click();
  await page.locator('[data-agent-folder="Build"] .record-row').waitFor({ state: 'detached' });
  assert.equal(await rows.count(), 1);
  await page.reload();
  await header.waitFor();
  assert.equal(await header.getAttribute('aria-expanded'), 'false');
  const trigger = page.locator('#state-filter-trigger');
  const menu = page.locator('#state-filter-popover');
  const tag = (name) => menu.locator('[data-filter-group="tags"] [data-filter="' + name + '"]');
  assert.equal(await page.locator('#agent-section-toolbar').count(), 0);
  assert.equal(await trigger.getAttribute('data-filtered'), null);
  await trigger.click();
  await tag('UI').click();
  assert.equal(await tag('UI').getAttribute('aria-pressed'), 'true');
  assert.equal(await rows.count(), 2);
  await tag('Rust').click();
  assert.equal(await rows.count(), 3);
  await tag('Design').click();
  assert.equal(await rows.count(), 3, 'matching two tags does not duplicate an Agent');
  await tag('Design').click();
  await tag('Rust').click();
  assert.equal(await rows.count(), 2);
  await tag('UI').click();
  assert.equal(await trigger.getAttribute('data-filtered'), null);
  assert.equal(await rows.count(), 1);
  await tag('UI').click();
  await menu.getByText('Invert', { exact: true }).click();
  assert.equal(await tag('UI').getAttribute('aria-pressed'), 'false');
  assert.equal(await tag('Rust').getAttribute('aria-pressed'), 'true');
  await menu.getByText('Reset', { exact: true }).click();
  assert.equal(await menu.locator('[aria-pressed=true]').count(), 0);
  assert.equal(await rows.count(), 1, 'reset restores saved group folds');
  const idle = menu.locator('[data-filter-key="state/idle"]');
  await idle.click();
  await tag('UI').click();
  assert.equal(await rows.count(), 1, 'state and tags intersect');
  assert.match(await rows.first().innerText(), /Design goal/);
  await menu.locator('[data-filter-reset="tags"]').click();
  assert.equal(await idle.getAttribute('aria-pressed'), 'true');
  assert.ok(await trigger.evaluate((el) => el.hasAttribute('data-filtered')));
  await idle.click();
  await tag('UI').click();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  assert.equal(await rows.count(), 2);
  await page.locator('#workspace-sort-trigger').click();
  await page.getByText('Collapse all', { exact: true }).click();
  await rows.first().waitFor({ state: 'detached' });
  assert.equal(await rows.count(), 0);
  await page.locator('#workspace-sort-trigger').click();
  await page.getByText('Expand all', { exact: true }).click();
  await rows.first().waitFor();
  assert.equal(await rows.count(), 2);
  await page.setViewportSize({ width: 390, height: 810 });
  await trigger.click();
  await tag('Rust').click();
  assert.equal(await rows.count(), 3);
  await menu.getByText('Reset', { exact: true }).click();
  assert.equal(await rows.count(), 1);
  await menu.locator('[data-sheet-close]').click();
  await menu.waitFor({ state: 'hidden' });
  assert.ok(await page.locator('#workspace-actions').evaluate((e) => e.clientWidth >= e.scrollWidth));
});

test('all filter section headers cover the scroll edge on desktop and touch', {
  skip: !playwright, timeout: 30000,
}, async (t) => {
  const { browser, origin } = await fixture(t);
  const agent = { id: 'a', kind: 'codex', state: 'idle', title: 'Build', thread: randomUUID(),
    session: 'work', pane: { pane: '%1', key: '1.1.1.1' },
    organization: { title: 'Build', group: 'Build', key: 'goal', tasks: [],
      tags: Array.from({ length: 40 }, (_, i) => 'Tag ' + i) } };
  for (const touch of [false, true]) {
    const page = await browser.newPage({ serviceWorkers: 'block', hasTouch: touch, isMobile: touch,
      viewport: { width: touch ? 390 : 1280, height: 640 } });
    try {
      page.setDefaultTimeout(6500);
      await page.route('**/api/**', (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname === '/api/session') return route.continue();
        if (pathname === '/api/workspace') return route.fulfill({ json: { sharedTasks: true, nodes: [
          { id: 'local', name: 'Fixture', state: 'online', agents: [agent], sessions: [] },
        ] } });
        return route.fulfill({ json: {} });
      });
      await page.goto(origin + '/agents');
      await page.locator('[data-filter-group="tags"]').waitFor({ state: 'attached' });
      const trigger = page.locator('#state-filter-trigger');
      if (touch) await trigger.tap(); else await trigger.click();
      const sheet = page.locator('#state-filter-popover .sheet');
      await sheet.waitFor();
      const groups = await sheet.evaluate(async (panel, touch) => {
        await Promise.all(panel.getAnimations().map((animation) => animation.finished));
        const result = {};
        const title = panel.querySelector(':scope > .sheet-head');
        const top = panel.getBoundingClientRect().top + panel.clientTop;
        const initialHeight = title.offsetHeight;
        for (const section of panel.querySelectorAll('.filter-section')) {
          if (section.dataset.filterGroup === 'tags') {
            title.querySelector('h2').textContent = 'Filter workspace activity by machine and status';
            await new Promise(requestAnimationFrame);
            if (touch && title.offsetHeight <= initialHeight) throw Error('Expected the title to wrap');
          }
          const header = section.querySelector('.filter-section-header');
          const edge = top + title.getBoundingClientRect().height;
          panel.scrollTop += section.getBoundingClientRect().top - edge + 18;
          await new Promise(requestAnimationFrame);
          const rect = header.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, edge + 1);
          const box = title.getBoundingClientRect();
          const pinned = Math.abs(box.top - top) < 1
            && title.contains(document.elementFromPoint(box.left + box.width / 2, top + 1));
          result[section.dataset.filterGroup] = (touch ? pinned : box.height === 0)
            && Math.abs(rect.top - edge) < 1 && header.contains(hit)
            && getComputedStyle(header).backgroundColor !== 'rgba(0, 0, 0, 0)';
        }
        return result;
      }, touch);
      assert.deepEqual(groups, { machine: true, state: true, message: true, tags: true });
      if (touch) {
        await sheet.evaluate((panel) => { panel.scrollTop = panel.scrollHeight; });
        const close = sheet.locator('[data-sheet-close]');
        assert.ok(await close.evaluate((button) => {
          const rect = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        }));
        await close.tap();
        await sheet.waitFor({ state: 'hidden' });
      }
    } finally { await page.close(); }
  }
});

for (const managed of [true, false]) test(`conversation switcher and pins share subtitles and exclude terminals (managed=${managed})`, {
  skip: !playwright, timeout: 25000,
}, async (t) => {
  const { browser, origin } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1280, height: 820 } });
  t.after(() => page.close());
  page.setDefaultTimeout(5500);
  const direction = managed ? randomUUID() : undefined;
  const agents = ['SQLite', 'Calendar'].map((title, i) => ({
    id: 'card' + i, title, thread: randomUUID(), kind: 'codex', state: 'idle', session: 'Old group',
    direction, chat: true, pane: { direction, session: '$1', pane: '%' + i, window: '@' + i, key: '1.1.1.' + i },
    organization: { title, group: 'Workbench', primary: 11 + i, tasks: [11 + i, 20 + i],
      tags: ['Workbench', 'Rust'], key: title },
  }));
  const shell = { key: '1.1.1.4', pane: '%4', window: '@4', session: '$1', direction, directionExpert: true, windowName: 'Shell only' };
  agents.push({ id: 'no-chat', kind: 'codex', title: 'No chat', direction, chat: false, structured: true,
    pane: { ...shell, key: '1.1.1.3', pane: '%3', window: '@3' } });
  const sessions = [{ id: '$1', title: 'Old group', windows: agents.map(({ pane }) => ({ id: pane.window, panes: [pane] })) }];
  sessions[0].windows.push({ id: shell.window, panes: [shell] });
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session') return route.continue();
    if (path === '/api/workspace') return route.fulfill({ json: { sharedTasks: true, nodes: [
      { id: 'local', name: 'Fixture', state: 'online', agents, sessions, pinnedAgents: [agents[0]] },
    ] } });
    return route.fulfill({ json: { messages: [] } });
  });
  await page.goto(origin + '/agents');
  const pin = page.locator('#agent-pins .record-open').filter({ hasText: 'SQLite' }).first();
  await pin.click();
  await page.locator('#detail-direction').click();
  const menu = page.locator('#sheet-body .record-open').filter({ hasText: 'SQLite' }).first();
  await menu.waitFor();
  assert.equal(await page.locator('#sheet-body .record-open').count(), 2);
  assert.doesNotMatch(await page.locator('#sheet-body').innerText(), /Terminal|Shell only|No chat/);
  for (const row of [pin, menu]) {
    const meta = row.locator('.agent-meta');
    assert.equal(await meta.locator('.agent-context-folder').textContent(), 'Workbench');
    assert.equal(await meta.locator('.agent-context-tag').textContent(), 'Rust');
    assert.equal(await meta.locator('.agent-context-task').textContent(), '#11 +1');
    assert.doesNotMatch(await meta.textContent(), /Agent|Owner|Executor|Old group/);
  }
  assert.match(await page.locator('#sheet-title').textContent(), /Workbench/);
});

test('Add Agent derives a safe short name without changing the task or requiring a scene', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 820 }, serviceWorkers: 'block' });
    try {
      await page.goto(origin + '/agents');
      const result = await page.evaluate(async () => {
        const { subdirectionForm } = await import('/subdirection-form.js');
        const hosts = [{ id: 'local', name: 'Local', sidebar: { launchProfiles: true } }];
        const provider = { id: 'antigravity', name: 'AGY', managed: true, controls: [], models: [{ id: 'test' }] };
        const profile = { cli: provider.id, model: 'test' };
        let sent;
        const form = subdirectionForm({
          t: (key) => key, direction: 'Workbench', hosts, preferred: 'local',
          setPicker: (button, label, options, value) => { button.value = value; },
          loadOptions: async () => ({ providers: [provider], dispatchPolicy: { terra: profile },
            directionExecutorDefaults: true, selections: { terra: { profile } } }),
          create: (fields) => { sent = fields; },
        });
        document.body.append(form);
        await new Promise((resolve) => setTimeout(resolve, 0));
        const goal = form.querySelector('textarea');
        const submit = form.querySelector('[type=submit]');
        const empty = submit.disabled;
        goal.value = '-修复;终端\n保留细节';
        goal.dispatchEvent(new Event('input'));
        form.requestSubmit();
        const advanced = form.querySelector('details');
        return { empty, sent, collapsed: !advanced.hidden && !advanced.open, inputs: form.querySelectorAll('input').length };
      });
      assert.deepEqual(result, { empty: true, collapsed: true, inputs: 0,
        sent: { name: '修复 终端', message: '-修复;终端\n保留细节' } });
    } finally { await page.close(); }
  }
});

test('Past sessions filters closed Agents and confirms only unpinned records', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ isMobile: mobile, hasTouch: mobile,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    page.setDefaultTimeout(4500);
    const history = { history: true, tags: ['Build'] };
    const previous = { id: 'older', title: 'Still running', kind: 'codex', state: 'idle', organization: history };
    const ended = { ...previous, id: 'ended', title: 'Closed entry', thread: 'thread', terminatedAt: 5000 };
    const pin = { ...ended, id: 'pin', title: 'Keep pinned', thread: 'pinned', rosterPin: 0 };
    const calls = [];
    try {
      await page.route('**/api/**', (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname === '/api/session') return route.continue();
        if (pathname === '/api/direction-roster/dismiss-ended') {
          calls.push(route.request().postDataJSON());
          return route.fulfill({ json: { dismissed: 1, skipped: 0 } });
        }
        if (pathname !== '/api/workspace') return route.fulfill({ json: {} });
        return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Gateway', state: 'online', snapshotAvailable: true,
          agents: [previous], terminatedAgents: [ended, pin], dismissedTerminations: calls.length ? [{ id: 'thread', at: 5000 }] : [] }] } });
      });
      await page.goto(origin + '/agents');
      const filters = page.getByRole('button', { name: 'Filters', exact: true });
      const historyMenu = page.locator('.agent-section-head').filter({ hasText: 'Past sessions' }).locator('.item-menu');
      const dismiss = page.locator('#overlay .sheet-row').filter({ hasText: 'Dismiss closed' });
      assert.equal(await page.locator('#groups').getByText('Dismiss closed').count(), 0);
      await historyMenu.waitFor();
      const coords = await page.locator('#groups .agent-section-head .item-menu').evaluateAll((els) =>
        els.map((el) => el.getBoundingClientRect().right));
      assert.equal(coords.length, 2);
      assert.ok(Math.abs(coords[0] - coords[1]) <= 1, JSON.stringify(coords));
      await historyMenu.click();
      await dismiss.getByText('1 ended record').waitFor();
      await dismiss.click();
      await page.locator('#overlay').getByText('Cancel', { exact: true }).click();
      assert.equal(calls.length, 0);
      await filters.click();
      await page.getByRole('button', { name: 'Closed, 2', exact: true }).click();
      await page.keyboard.press('Escape');
      await page.getByText('Closed entry', { exact: true }).first().waitFor();
      assert.equal(await page.locator('#groups').getByText('Still running').count(), 0);
      await historyMenu.click();
      await dismiss.click();
      await page.locator('#overlay').getByRole('button', { name: 'Dismiss closed', exact: true }).click();
      await dismiss.waitFor({ state: 'hidden' });
      assert.deepEqual(calls, [{ node: 'local', records: [{ id: 'thread', at: 5000 }] }]);
      await page.locator('#agent-pins').getByText('Keep pinned', { exact: true }).waitFor();
    } finally { await page.close(); }
  }
});

for (const mode of ['working', 'idle', 'background']) for (const mobile of [false, true]) test(`native AGY sends an image ${mode === 'working' ? 'when busy' : mode === 'background' ? 'with background tasks' : 'directly'} from Web Chat on ${mobile ? 'touch' : 'desktop'}`, {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const busy = mode === 'working';
  const agent = { id: 'native-image', kind: 'antigravity', title: 'Native image', chat: true, conversation: 'terminal',
    state: mode, ...(mode === 'background' && { backgroundTasks: 2 }), thread: randomUUID(), chatFeatures: { images: true, queueImages: true, queue: true, queueWhenIdle: true },
    pane: { key: '1.2.3.4', pane: '%3', window: '@2', session: '$5' } };
  const sent = [];
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'catalog') return { agents: [agent], snapshotAvailable: true, chatInputReadiness: true };
    if (method === 'chat-settings') return { inputReady: !busy };
    if (method === 'history') return { messages: [] };
    if (method === 'chat-queue') return { thread: agent.thread, items: [] };
    if (method === 'queue-prompt') {
      assert.ok(busy);
      sent.push(args);
      return { queued: true, queueId: args.requestId, submittedAt: Date.now() };
    }
    if (method === 'prompt-with-images') { sent.push(args); return { submittedAt: Date.now() }; }
    return {};
  });
  const page = await browser.newPage({ serviceWorkers: 'block', hasTouch: mobile, isMobile: mobile,
    viewport: { width: mobile ? 390 : 1220, height: 840 } });
  page.setDefaultTimeout(8000);
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    if (mode === 'background') await page.locator('#chat-status').getByText('Background · 2 tasks', { exact: true }).waitFor();
    await page.locator('#attach-image').waitFor();
    await page.locator('#image-picker').setInputFiles({ name: 'shot.png', mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC', 'base64') });
    await page.locator('#draft-images img').waitFor();
    if (!mobile) await page.locator('#chat-input').fill('read screenshot');
    const response = page.waitForResponse((item) => item.url().endsWith(busy ? '/api/queue-prompt' : '/api/prompt'));
    if (mobile) await page.locator('#send').tap();
    else await page.locator('#send').click();
    assert.ok((await response).ok());
    assert.equal(sent.length, 1);
    if (busy) assert.equal(sent[0].defer, 'antigravity');
    assert.equal(sent[0].images.length, 1);
    assert.ok(sent[0].images[0].content);
    assert.equal(sent[0].text, mobile ? '' : 'read screenshot');
  } finally { await page.close(); }
});
test('New Agent saves a machine override and resets it from an icon across reloads', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const machine = { id: 'local', name: 'Test machine', agentSessionCreation: true, agentGoalCreation: true,
    directionSubdirectionCreation: true, sidebar: { directionLaunch: true, launchProfiles: true },
    sessions: [], agents: [], snapshotAvailable: true };
  const providers = ['codex', 'antigravity'].map((id) => ({ id, name: id === 'codex' ? 'Codex' : 'Antigravity',
    managed: true, models: [], controls: [], defaultYolo: true }));
  const { origin, browser } = await fixture(t, (method) => {
    if (method === 'catalog') return machine;
    if (method === 'launch-options') return { directionOwnerDefaults: true, providers,
      ownerDefault: { revision: 1, profile: { tool: 'codex', preset: 'single' }, source: 'machine' } };
    return {};
  });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  t.after(() => page.close());
  page.setDefaultTimeout(5500);
  const sheet = page.locator('#sheet-body');
  const reset = sheet.getByRole('button', { name: 'Reset to machine default' });
  const open = async () => {
    await page.goto(origin + '/agents');
    await page.locator('#new-agent').click();
    await sheet.getByRole('button', { name: 'New Agent', exact: true }).click();
    await sheet.locator('.launch-profile-edit').waitFor();
  };
  await open();
  assert.equal(await reset.count(), 0);
  await sheet.locator('.launch-profile-edit').click();
  await sheet.getByRole('button', { name: 'CLI · Codex', exact: true }).click();
  await page.locator('#picker-dialog').getByRole('button', { name: 'Antigravity', exact: true }).click();
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await open();
  await sheet.getByText(/Custom · Antigravity/).waitFor();
  assert.equal(await reset.textContent(), '');
  assert.equal(await reset.getAttribute('data-tooltip'), 'Reset to machine default');
  assert.equal(await reset.locator('svg').count(), 1);
  assert.ok((await reset.boundingBox()).width < 36);
  await reset.click();
  await open();
  await sheet.locator('.launch-fields .sheet-note').filter({ hasText: /Codex/ }).waitFor();
  assert.equal(await reset.count(), 0);
});

test('opening chat from search reveals only its folder or pinned viewport without stealing focus', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const agents = Array.from({ length: 52 }, (_, i) => ({
    id: 'row-' + i, title: 'Conversation ' + i, session: 'Workbench', kind: 'codex', state: 'idle',
    chat: true, thread: randomUUID(), organization: { group: i < 51 ? 'Alpha' : 'Zulu', tags: [i < 51 ? 'Team' : 'Other'] },
    pane: { key: '1.2.3.' + i, pane: '%' + i, window: '@' + i, session: '$0' },
  }));
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1280, height: 660 } });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', agents, pinnedAgents: agents.slice(0, 20),
    }] } });
    return route.fulfill({ json: { messages: [], before: null } });
  });
  await page.goto(origin + '/agents');
  const folder = page.locator('#agent-rows .agent-section-heading').filter({ hasText: 'Zulu' });
  const pins = page.locator('#agent-pins');
  await folder.click();
  await pins.locator('.pin-section-heading').click();
  async function open(index, pinned) {
    const name = agents[index].title;
    await page.locator('#search-trigger').click();
    await page.locator('#workspace-search input').fill(name);
    await page.locator('#workspace-search-results').getByText(name, { exact: true }).click();
    await page.waitForFunction(({ name, pinned }) => {
      const groups = document.querySelector('#groups');
      const pins = document.querySelector('#agent-pins');
      const current = groups.querySelector('.record-open[aria-current="true"]');
      if (!current?.innerText.includes(name) || pins.contains(current) !== pinned) return false;
      const bounds = current.getBoundingClientRect();
      const limit = (pinned ? pins.querySelector('.subheading') : pins).getBoundingClientRect().bottom;
      return bounds.top >= limit - 1 && bounds.bottom <= (pinned ? pins : groups).getBoundingClientRect().bottom + 1;
    }, { name, pinned });
    assert.equal(await page.locator('#groups :focus').count(), 0);
  }
  await open(51, false);
  assert.equal(await folder.getAttribute('aria-expanded'), 'true');
  assert.equal(await pins.locator('.pin-section-heading').getAttribute('aria-expanded'), 'false');
  const outer = await page.locator('#groups').evaluate((list) => list.scrollTop);
  await open(19, true);
  assert.ok(await pins.evaluate((el) => el.scrollTop > 0));
  assert.ok(outer > 0);
  const anchor = await page.locator('#groups').evaluate((list) => list.scrollTop);
  await pins.evaluate((el) => { el.scrollTop = 0; });
  await open(19, true);
  assert.equal(await page.locator('#groups').evaluate((list) => list.scrollTop), anchor);
  await open(20, false);
  const filters = page.locator('#state-filter-trigger');
  const team = page.locator('[data-filter-group="tags"] [data-filter="Team"]');
  await filters.click();
  await team.click();
  await page.keyboard.press('Escape');
  assert.equal(await folder.count(), 0);
  await open(51, false);
  await filters.click();
  assert.equal(await team.getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('Escape');
  await open(19, true);
  assert.equal(await folder.count(), 0);
  await filters.click();
  await team.click();
  await page.keyboard.press('Escape');
  await open(51, false);
  await page.reload();
  await page.locator('#groups [aria-current="true"]').getByText(agents[51].title).waitFor();
});

test('held AGY messages require an explicit force close and a changed queue raises a toast', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const agent = { id: 'agent-' + '2'.repeat(24), thread: randomUUID(), kind: 'antigravity',
    state: 'idle', canClose: true, title: 'Paused input', chatFeatures: { queueFenced: true },
    pane: { key: '1.2.3.4', pane: '%3', session: '$2', window: '@6' } };
  let revision = 'a'.repeat(64);
  const closed = [];
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'catalog') return { snapshotAvailable: true, agents: closed.length ? [] : [agent], sidebar: {} };
    if (method === 'kanban') return { tasks: [] };
    if (method === 'chat-queue') return { thread: agent.thread, heldRevision: revision, items: [{ text: 'Paused example' }] };
    if (method === 'close-target') closed.push(args);
    return {};
  });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  try {
    await page.goto(origin + '/agents');
    const modal = page.locator('#overlay');
    const force = modal.getByRole('button', { name: 'Force close', exact: true });
    const open = async () => {
      await page.locator('#groups .record-row').filter({ hasText: agent.title }).locator('.item-menu').click();
      await modal.getByRole('button', { name: 'Close Agent', exact: true }).click();
      await modal.getByText('Paused example', { exact: true }).waitFor();
    };
    await open();
    await modal.getByRole('button', { name: 'Cancel' }).click();
    await open();
    revision = 'b'.repeat(64);
    await force.click();
    await page.locator('#toast').getByText(/message queue changed/).waitFor();
    assert.equal(closed.length, 0);
    await open();
    await Promise.all([page.waitForResponse((r) => r.url().endsWith('/api/close') && r.ok()), force.click()]);
    assert.deepEqual(closed[0].heldClose, { revision, thread: agent.thread });
  } finally { await page.close(); }
});

for (const touch of [false, true]) test('dragging the only pinned Agent onto a collapsed folder unpins and confirms automatic reset ' + (touch ? 'touch' : 'mouse'), {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const board = await mkdtemp(join(tmpdir(), 'drop-agent-'));
  t.after(() => rm(board, { recursive: true, force: true }));
  const agents = ['Build', 'Design'].map((folder, i) => ({
    id: 'agent-' + String(i).padStart(24, '0'), title: 'Example ' + i, state: 'idle', kind: 'codex',
    thread: randomUUID(), pane: { key: '1.2.3.' + i, pane: '%' + i, session: '$' + i, window: '@' + i, folder, initialFolder: folder },
  }));
  const calls = [];
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'catalog') return { snapshotAvailable: true, sidebar: {}, agents, pinnedAgents: calls.includes('unpin') ? [] : [agents[0]] };
    if (method === 'move-agent-folder') {
      calls.push(args.folder);
      agents[0].pane.folder = args.folder;
    }
    if (method === 'pin') {
      assert.equal(args.pinned, false);
      calls.push('unpin');
    }
    return {};
  }, { localOverrides: { taskBoardDirectory: board } });
  const page = await browser.newPage({ serviceWorkers: 'block', hasTouch: touch, isMobile: touch,
    viewport: { width: touch ? 390 : 1280, height: 844 } });
  page.setDefaultTimeout(4500);
  try {
    await page.goto(origin + '/agents');
    const header = page.locator('[data-agent-folder="Design"] .agent-section-heading');
    await header.click();
    const grip = page.locator('#agent-pins [data-row-drag] .record-copy');
    const cdp = touch && await page.context().newCDPSession(page);
    const contact = async (type, locator) => {
      const box = locator && await locator.boundingBox();
      await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: box
        ? [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] : [] });
    };
    if (touch) {
      await contact('touchStart', grip);
      await page.locator('.pin-drag-preview').waitFor();
      await contact('touchMove', header);
    } else {
      await grip.hover();
      await page.mouse.down();
      await header.hover();
    }
    await page.locator('[data-pin-drop="folder"]').waitFor();
    if (touch) await contact('touchEnd');
    else await page.mouse.up();
    await grip.waitFor({ state: 'hidden' });
    assert.deepEqual(calls, ['Design', 'unpin']);
    await header.click();
    await page.locator('[data-agent-folder="Design"] .record-row').filter({ hasText: 'Example 0' }).locator('.item-menu').click();
    await page.getByText('Edit title and group', { exact: true }).click();
    await page.getByText('Use automatic folder · Build').click();
    await page.locator('#sheet-body button[type=submit]').click();
    assert.deepEqual(calls, ['Design', 'unpin']);
    await page.getByRole('button', { name: 'Confirm change' }).click();
    await page.locator('[data-agent-folder="Build"]').waitFor();
    assert.deepEqual(calls, ['Design', 'unpin', 'Build']);
  } finally { await page.close(); }
});

test('ordinary Agent rows drag by title or actions, persist tmux order and move across folders', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const board = await mkdtemp(join(tmpdir(), 'row-order-'));
  t.after(() => rm(board, { recursive: true, force: true }));
  const agents = ['First', 'Second', 'Third', 'Existing pin'].map((title, i) => ({
    title, id: 'agent-' + String(i).padStart(24, '0'), state: 'idle', kind: 'codex', thread: randomUUID(),
    pane: { key: '1.2.3.' + i, pane: '%' + i, session: i === 2 ? '$2' : '$1', window: '@' + i,
      windowIndex: i, folder: i === 2 ? 'Other' : 'Main' },
  }));
  const moves = [];
  const pinnedAgents = [agents[3]];
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'catalog') return { snapshotAvailable: true, sidebar: {}, agents, pinnedAgents };
    if (method === 'pin') {
      if (args.pinned) pinnedAgents.push(agents[0]);
      else pinnedAgents.splice(pinnedAgents.indexOf(agents[0]), 1);
    }
    if (method === 'order-agent-window') {
      moves.push(args);
      const item = agents.find((a) => a.id === args.agent);
      const target = agents.find((a) => a.id === args.relative.agent);
      item.pane.windowIndex = target.pane.windowIndex + (args.before ? -1 : 1);
    }
    if (method === 'move-agent-folder') {
      const item = agents.find((a) => a.id === args.agent);
      item.pane.folder = args.folder;
      item.pane.session = '$2';
    }
    return {};
  }, { localOverrides: { taskBoardDirectory: board } });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(4500);
  try {
    await page.goto(origin + '/agents');
    const row = (text) => page.locator('#agent-rows .record-row').filter({hasText:text});
    const delayed = async (path, action, check) => {
      const gate = Promise.withResolvers();
      const sent = Promise.withResolvers();
      await page.route((url) => url.pathname === path, async (route) => {
        sent.resolve();
        await gate.promise;
        await route.continue();
      }, { times: 1 });
      try {
        await action();
        await sent.promise;
        await check();
      } finally {
        const response = page.waitForResponse((r) => r.url().endsWith(path));
        gate.resolve();
        assert.ok((await response).ok());
      }
    };
    const drag = async (source, target, before, check, path = '/api/agents/organization') => {
      await source.hover();
      const box = await target.boundingBox();
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height * (before ? .2 : .8), {steps: 6});
      await page.locator('.pin-drop-line').waitFor();
      await delayed(path, () => page.mouse.up(), check);
    };
    await drag(row('Second').locator('b'), row('First'), true,
      () => page.locator('[data-agent-folder="Main"] .record-row').first().getByText('Second').waitFor());
    await page.reload();
    await page.locator('[data-agent-folder="Main"] .record-row').first().getByText('Second').waitFor();
    await drag(row('Second').locator('.item-menu'), row('Third'), false,
      () => page.locator('[data-agent-folder="Other"] .record-row').last().getByText('Second').waitFor());
    await page.locator('[data-agent-folder="Other"] .record-row').last().getByText('Second').waitFor();
    assert.deepEqual(moves.map((m) => m.before), [true, false]);
    const pins = page.locator('#agent-pins .record-row');
    await drag(row('First').locator('b'), pins.first(), false,
      () => pins.last().getByText('First').waitFor(), '/api/pins');
    await page.reload();
    await pins.last().getByText('First').waitFor();
    const choose = (name) => page.getByRole('button', { name, exact: true }).click();
    await pins.last().locator('.item-menu').click();
    await delayed('/api/pins', () => choose('Unpin'), () => row('First').waitFor());
    await row('First').locator('.item-menu').click();
    await delayed('/api/pins', () => choose('Pin'), () => pins.first().getByText('First').waitFor());
    await page.reload();
    await pins.first().getByText('First').waitFor();
    assert.equal(await pins.count(), 2);
    assert.equal(await page.locator('#groups .pin-grip').count(), 0);
    assert.equal(await page.locator('#overlay').isVisible(), false);
  } finally { await page.close(); }
});

test('folder bodies and shared dropdowns animate only with full motion', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const { browser, origin } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1320, height: 850 } });
  t.after(() => page.close());
  page.setDefaultTimeout(4100);
  const agents = ['One', 'Two', 'Three'].map((title, i) => ({
    title, id: title, state: 'idle', thread: randomUUID(), kind: 'codex', pane: { pane: '%' + i, key: '1.1.1.' + i },
    organization: { title, group: i < 2 ? 'Build' : 'Design', tags: [title], key: title, tasks: [] },
  }));
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    return route.fulfill({ json: pathname === '/api/workspace'
      ? { nodes: [{ id: 'local', name: 'Fixture', state: 'online', agents, sidebar: {} }] } : {} });
  });
  await page.addInitScript(() => {
    window.motionEvents = [];
    document.addEventListener('transitionrun', (e) => {
      if (e.target.matches('dialog.overlay') && e.propertyName === 'opacity') {
        window.motionEvents.push(e.target.matches(':popover-open') ? 'open' : 'close');
      }
    });
    document.addEventListener('animationstart', (e) => {
      if (e.animationName.startsWith('fold-')) window.motionEvents.push(e.animationName);
    });
  });
  for (const [system, setting, enabled] of [['no-preference', 'system', true], ['reduce', 'system', false],
    ['no-preference', 'on', false], ['reduce', 'off', true]]) {
    await page.emulateMedia({ reducedMotion: system });
    await page.goto(origin + '/agents');
    await page.evaluate((mode) => localStorage.setItem('workbench.appearance.motion', mode), setting);
    await page.reload();
    const header = page.locator('[data-agent-folder="Build"] .agent-section-heading');
    await header.click();
    await page.locator('[data-agent-folder="Build"] .record-row').first().waitFor({ state: 'detached' });
    if (enabled) await page.waitForFunction(() => window.motionEvents.includes('fold-out'));
    await header.click();
    await page.locator('[data-agent-folder="Build"] .record-row').first().waitFor();
    if (enabled) await page.waitForFunction(() => window.motionEvents.includes('fold-in'));
    else assert.deepEqual(await page.evaluate(() => window.motionEvents), []);
    for (const id of ['state-filter-trigger', 'workspace-sort-trigger', 'notification-trigger']) {
      await page.evaluate(() => { window.motionEvents = []; });
      await page.locator('#' + id).click();
      const dialog = page.locator('dialog.overlay:popover-open');
      await dialog.waitFor();
      await dialog.evaluate((el) => Promise.all(el.getAnimations().map((anim) => anim.finished)));
      await page.keyboard.press('Escape');
      await page.locator('dialog.overlay[popover]:visible').first().waitFor({ state: 'hidden' });
      assert.deepEqual(await page.evaluate(() => window.motionEvents), enabled ? ['open', 'close'] : [], id);
    }
  }
});

test('folder state counts follow visible rows and remain readable when folded', {
  skip: !playwright, timeout: 30000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const group = 'Build and integration across multiple platforms';
  const agents = ['blocked', 'done', 'working', 'background', 'blocked', 'idle', 'blocked', 'working'].map((state, i) => ({
    id: 'row-' + i, title: 'Conversation ' + i, session: 'Workbench', kind: 'codex', state, stale: i === 7,
    thread: randomUUID(), organization: { group, tags: ['Team', 'Build'] },
    pane: { key: '1.2.3.' + i, pane: '%' + i, window: '@' + i, session: '$0' },
  }));
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 320 : 1280, height: 760 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    try {
      await page.route('**/api/**', (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname === '/api/session') return route.continue();
        if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
          id: 'local', name: 'Fixture', state: 'online', agents, pinnedAgents: [agents[6]],
        }] } });
        return route.fulfill({ json: {} });
      });
      await page.goto(origin + '/agents');
      const folder = page.locator('[data-agent-folder] .agent-section-head');
      const header = folder.locator('.agent-section-heading');
      const distribution = folder.locator('.record-state-counts');
      await distribution.waitFor();
      assert.equal(await folder.locator('.record-count').textContent(), '7');
      assert.deepEqual(await distribution.locator('span').allTextContents(), ['2', '1', '1', '1']);
      assert.equal(await page.locator('#agent-pins .record-state-counts').textContent(), '1');
      assert.equal(await header.getAttribute('aria-description'), 'Blocked 2 · Done 1 · Working 1 · Background 1');
      if (mobile) await header.tap();
      else {
        await distribution.hover();
        await page.getByText('Blocked 2 · Done 1 · Working 1 · Background 1', { exact: true }).waitFor();
        await header.press('Enter');
      }
      await folder.locator('[aria-expanded=false].agent-section-heading').waitFor();
      assert.equal(await distribution.isVisible(), true);
      assert.ok(await folder.evaluate((row) => row.scrollWidth <= row.clientWidth
        && row.querySelector('.record-copy').clientWidth > 36));
      if (process.env.WORKBENCH_FOLDER_SCREENSHOTS) await folder.screenshot({
        path: join(process.env.WORKBENCH_FOLDER_SCREENSHOTS, mobile ? 'phone.png' : 'desktop.png'),
      });
      await folder.locator('.item-menu').click();
      const detail = page.locator('#overlay .record-state-counts.detailed');
      await detail.waitFor();
      assert.deepEqual(await detail.locator('span').allTextContents(), ['Blocked 2', 'Done 1', 'Working 1', 'Background 1']);
      assert.ok(await detail.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await page.keyboard.press('Escape');
      await page.locator('#state-filter-trigger').click();
      const filter = page.locator('#state-filter-popover');
      const blocked = filter.locator('[data-filter-key="state/blocked"]');
      await blocked.click();
      assert.equal(await folder.locator('.record-count').textContent(), '2');
      assert.deepEqual(await distribution.locator('span').allTextContents(), ['2']);
      await filter.locator('[data-filter-key="state/idle"]').click();
      await blocked.click();
      assert.equal(await folder.locator('.record-count').textContent(), '1');
      assert.equal(await distribution.count(), 0);
      assert.equal(await header.getAttribute('aria-expanded'), 'false');
    } finally { await page.close(); }
  }
});

test('keyboard focus frames complete preview tabs and the visible chat viewport', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { browser, origin } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1600, height: 850 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  try {
    const { tab } = await openTestDiagram(page, origin, 'LR');
    const close = page.locator('#link-tabs .link-tab-close');
    const row = page.locator('#link-tabs .link-tab');
    const initial = await row.boundingBox();
    const screenshot = async (name, locator) => {
      if (process.env.WORKBENCH_FOCUS_SCREENSHOTS) await locator.screenshot({
        path: join(process.env.WORKBENCH_FOCUS_SCREENSHOTS, name + '.png'),
      });
    };
    await close.press('Shift+Tab');
    assert.ok(await tab.evaluate((el) => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle === 'none'));
    for (const target of [tab, close]) {
      if (target === close) await page.keyboard.press('Tab');
      assert.ok(await target.evaluate((el) => el.matches(':focus-visible')));
      assert.ok(await row.evaluate((el) => {
        const style = getComputedStyle(el);
        const frame = el.getBoundingClientRect();
        const clip = el.closest('.link-tabs').getBoundingClientRect();
        return style.outlineStyle === 'solid' && parseFloat(style.outlineWidth) >= 2
          && parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset) <= 0
          && frame.left >= clip.left && frame.right <= clip.right
          && frame.right >= el.lastElementChild.getBoundingClientRect().right;
      }));
      assert.deepEqual(await row.boundingBox(), initial);
      await screenshot(target === tab ? 'tab' : 'close', page.locator('#link-tabs'));
    }
    assert.equal(await close.evaluate((el) => getComputedStyle(el).outlineStyle), 'solid');
    const history = page.locator('#history');
    await history.focus();
    assert.ok(await history.evaluate((el) => {
      const frame = getComputedStyle(el.parentElement, '::before');
      return el.matches(':focus-visible') && getComputedStyle(el).outlineStyle === 'none'
        && frame.outlineStyle === 'solid' && frame.outlineOffset === '-2px' && frame.pointerEvents === 'none'
        && Math.abs(parseFloat(frame.height) - el.parentElement.getBoundingClientRect().height) < 1
        && el.clientHeight > el.parentElement.clientHeight;
    }));
    await screenshot('chat', page.locator('#chat'));
  } finally { await page.close(); }
});

test('Switch coding agent requests a guarded peer handoff on the selected thread', {
  skip: !playwright, timeout: 25000,
}, async (t) => {
  const source = { id: 'agent-' + '1'.repeat(24), thread: randomUUID(), title: 'Peer fixture',
    kind: 'codex', state: 'idle', chat: true, canClose: true,
    pane: { key: '1.2.3.5', pane: '%3', session: '$1', window: '@3' } };
  const { origin, browser } = await fixture(t, (method) => method === 'catalog'
    ? { snapshotAvailable: true, agents: [source] } : {});
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const requests = [];
  await page.route('**/api/prompt', (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: {} });
  });
  await page.goto(origin + '/agents');
  for (const [label, profile] of [['TraeX', 'traex-machine'], ['Antigravity (AGY)', 'agy-machine']]) {
    await page.locator('.record-row').filter({ hasText: 'Peer fixture' }).locator('button.item-menu').click();
    await page.getByRole('button', { name: 'Switch coding agent', exact: true }).click();
    const overlay = page.locator('#overlay');
    await overlay.getByRole('button', { name: /Target CLI/ }).click();
    await page.locator('#picker-options').getByText(label, { exact: true }).click();
    await overlay.locator('textarea').fill('Keep the tests');
    await overlay.getByRole('button', { name: 'Request handoff' }).click();
    await overlay.waitFor({ state: 'hidden' });
    const body = requests.at(-1);
    assert.equal(body.agent, source.id);
    assert.equal(body.thread, source.thread);
    assert.equal(body.pane, source.pane.key);
    assert.ok(body.text.includes('agent handoff --require-accept --target ' + profile));
    assert.ok(body.text.includes('--request-id ' + body.requestId));
    assert.ok(body.text.includes('Keep the tests'));
  }
  assert.equal(requests.length, 2);
});

test('selected pinned chat follows only an accepted in-place replacement', {
  skip: !playwright, timeout: 25000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1280, height: 760 } });
  page.setDefaultTimeout(10000);
  const first = { id: 'source', thread: randomUUID(), title: 'Queue fix', kind: 'codex', chat: true, state: 'idle',
    pane: { key: '1.2.3.4', pane: '%3', session: '$1', window: '@9' } };
  let agent = first;
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', agents: [agent], pinnedAgents: [agent],
    }] } });
    return route.fulfill({ json: { messages: [], before: null } });
  });
  await page.goto(origin + '/agents');
  await page.locator('#agent-pins .record-open').click();
  agent = { ...first, id: 'target', kind: 'trae', thread: randomUUID(),
    pane: { ...first.pane, pane: '%7', key: '1.2.7.8' },
    organization: { group: 'Tools', tags: [], replaces: 'source/1.2.3.4' } };
  await page.waitForFunction((thread) => JSON.parse(sessionStorage.getItem('workbench.navigation-v1/' + history.state?.workbench))?.view?.conversation?.thread === thread, agent.thread);
  assert.match(await page.locator('#agent-pins .record-open[aria-current=true]').innerText(), /Queue fix/);
});

test('peer handoff progress survives reload, retries the accepted pair and cancels the countdown', {
  skip: !playwright, timeout: 25000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const source = { id: 'source', thread: randomUUID(), title: 'Queue fix', kind: 'codex', chat: true, state: 'idle',
    pane: { key: '1.2.3.4', pane: '%3', session: '$1', window: '@9' } };
  const profile = 'traex-machine';
  const token = randomUUID();
  const state = (phase, time) => ({ marker: [token, profile, phase, time, '%7'].join(':'), phase, profile, time, target: '%7' });
  source.pane.handoff = state('blocked', 0);
  const actions = [];
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [{
      id: 'local', name: 'Fixture', state: 'online', agents: [source], pinnedAgents: [source],
    }] } });
    if (pathname === '/api/peer-handoff') {
      const { action, expected } = route.request().postDataJSON();
      assert.equal(expected, source.pane.handoff.marker);
      actions.push(action);
      source.pane.handoff = action === 'retry' ? state('countdown', Math.floor(Date.now() / 1000) + 15) : undefined;
    }
    if (pathname === '/api/prompt') actions.push('prompt');
    return route.fulfill({ json: { messages: [], before: null } });
  });
  await page.goto(origin + '/agents');
  await page.locator('#agent-pins .record-open').click();
  const progress = page.locator('#peer-progress');
  await progress.getByText(/Automatic close stopped/).waitFor();
  await page.reload();
  await progress.getByRole('button', { name: 'Retry' }).click();
  await progress.getByText(/Safe close check/).waitFor();
  assert.match(await progress.getByRole('timer').innerText(), /s left/);
  await progress.getByRole('button', { name: 'Cancel handoff' }).click();
  await progress.waitFor({ state: 'hidden' });
  assert.deepEqual(actions, ['retry', 'cancel']);
});

test('dispatch matrix edits and resets one verified cell on desktop and phone', {
  skip: !playwright, timeout: 50000,
}, async (t) => {
  const policy = { terra: { cli: 'codex', model: 'core', effort: 'medium', speed: 'standard' } };
  const providers = ['codex', 'traex', 'antigravity'].map((id) => ({ id, managed: true, executorVerifiedLaunch: true,
    models: id === 'antigravity' ? ['low', 'high'].map((e) => ({ id: 'gem-' + e, label: 'Gem (' + e + ')', efforts: [] }))
      : [{ id: 'core', label: 'Core', efforts: ['medium', 'high'] }] }));
  providers[0].permissionModes = ['ask', 'auto', 'default', 'yolo'];
  providers.push({ id: 'opencode', managed: true, executorVerifiedLaunch: false, permissionModes: ['auto', 'default'],
    models: [{ id: 'vendor/model', label: 'Model', efforts: [] }] });
  const machineCliDefaults = { permission: { revision: 1, mode: 'yolo' }, permissionOverrides: { revision: 0, modes: {} } };
  const matrix = { revision: 0, cells: {} };
  const { origin, browser } = await fixture(t, (method, args) => {
    if (method === 'catalog') return { agents: [], sessions: [], snapshotAvailable: true };
    if (method === 'launch-options' && args.target === 'dispatch-models') return { providers, matrix, policy, machineCliDefaults };
    if (method === 'launch-options' && args.target === 'machine-defaults') return {
      machineCliDefaultsProtocol: 1, machineCliDefaults, providers,
    };
    if (method === 'set-machine-cli-default') {
      const saved = machineCliDefaults.permissionOverrides;
      assert.equal(args.role, 'cli-permission');
      assert.equal(args.revision, saved.revision);
      assert.equal(args.cli, 'codex');
      saved.revision++;
      if (args.mode === 'inherit') delete saved.modes.codex;
      else saved.modes.codex = args.mode;
      return saved;
    }
    if (method === 'set-dispatch-model') {
      assert.equal(args.revision, matrix.revision);
      matrix.revision++;
      matrix.cells[args.tier] = args.profile ? { [args.cli]: args.profile } : {};
      return matrix;
    }
    return {};
  });
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, isMobile: width < 600, hasTouch: width < 600,
      serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    page.on('pageerror', (e) => console.error(e.message));
    try {
      let release;
      const pending = new Promise((resolve) => { release = resolve; });
      await page.route('**/api/dispatch-models?*', async (route) => { await pending; await route.continue(); });
      await page.goto(origin + '/agents');
      await page.locator('#modules').click();
      await page.locator('#settings-trigger').click();
      await page.locator('.settings-nav [aria-controls="dispatch-models-section"]').click();
      const table = page.locator('.dispatch-table');
      const cell = table.locator('[data-tier="terra"][data-cli="codex"]');
      await table.locator('.dispatch-placeholder').first().waitFor();
      const height = await table.evaluate((e) => e.closest('section').offsetHeight);
      release();
      await cell.waitFor();
      assert.equal(await table.evaluate((e) => e.closest('section').offsetHeight), height);
      assert.equal(await table.locator('thead th').count(), 8);
      assert.ok(await table.evaluate((e) => {
        const host = e.parentElement;
        const section = e.closest('section');
        return host.scrollWidth > host.clientWidth && section.scrollWidth <= section.clientWidth + 1;
      }));
      const control = table.locator('[data-permission-cli=codex]');
      const modeEditor = page.locator('.dispatch-editor');
      const setPermission = async (label) => {
        await control.click();
        await modeEditor.locator('.picker-button').click();
        await page.locator('#picker-options').getByText(label, { exact: true }).click();
        await modeEditor.getByText('Save', { exact: true }).click();
        await modeEditor.waitFor({ state: 'hidden' });
      };
      await setPermission('Ask when needed');
      assert.equal(machineCliDefaults.permissionOverrides.modes.codex, 'ask');
      assert.match(await control.innerText(), /Ask/);
      await setPermission('Inherit · YOLO');
      assert.deepEqual(machineCliDefaults.permissionOverrides.modes, {});
      assert.match(await control.innerText(), /YOLO/);
      assert.equal(await table.locator('[data-tier=terra][data-cli=opencode]').isEnabled(), true);
      assert.equal(await table.locator('[data-permission-cli=pi]').isEnabled(), false);
      const grid = page.locator('#dispatch-grid');
      await grid.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
      assert.ok(await table.evaluate((el) => {
        const row = el.rows[1];
        const host = el.parentElement.getBoundingClientRect();
        return Math.abs(row.cells[0].getBoundingClientRect().left - host.left) <= 1
          && row.cells[7].getBoundingClientRect().right <= host.right;
      }));
      await grid.evaluate((el) => { el.scrollLeft = 0; });
      if (width > 600) {
        await cell.focus();
        await page.keyboard.press('ArrowRight');
        assert.equal(await page.evaluate(() => document.activeElement.dataset.cli), 'traex');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('Enter');
      } else await cell.tap();
      const editor = page.locator('.dispatch-editor');
      const pick = async (label, value) => {
        await editor.getByRole('button', { name: new RegExp(label) }).click();
        await page.locator('#picker-options').getByText(value, { exact: true }).click();
      };
      await pick('Thinking level', 'high');
      await pick('Speed', 'fast');
      assert.match(await editor.locator('.dispatch-preview').innerText(), /medium.*standard[\s\S]+high.*fast/);
      await editor.getByText('Save', { exact: true }).click();
      await cell.getByText('Set on this machine').waitFor();
      assert.deepEqual(matrix.cells.terra.codex, { ...policy.terra, effort: 'high', speed: 'fast' });
      await cell.click();
      await editor.getByText('Restore inheritance').click();
      await page.keyboard.press('Escape');
      await editor.waitFor({ state: 'hidden' });
      assert.equal(matrix.cells.terra.codex.speed, 'fast');
      await cell.click();
      await editor.getByText('Restore inheritance').click();
      await editor.getByText('Save', { exact: true }).click();
      await cell.getByText('Inherited · Global').waitFor();
      assert.deepEqual(matrix.cells.terra, {});
      if (width < 600) {
        await cell.focus();
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('ArrowRight');
        assert.ok(await grid.evaluate((el) => el.scrollLeft > 0));
        await page.keyboard.press('ArrowLeft');
        assert.ok(await table.evaluate((el) => document.activeElement.getBoundingClientRect().left >=
          el.rows[1].cells[0].getBoundingClientRect().right));
        const agy = table.locator('[data-tier="sol"][data-cli="antigravity"]');
        await agy.evaluate((el) => el.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
        await agy.tap();
        await pick('Model', 'Gem');
        await pick('Thinking level', 'low');
        await editor.getByText('Save', { exact: true }).tap();
        await table.getByText('Set on this machine').waitFor();
        assert.equal(matrix.cells.sol.antigravity.model, 'gem-low');
      }
    } finally { await page.close(); }
  }
});
