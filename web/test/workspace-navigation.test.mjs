import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { runConnector } from '../connector.mjs';
import { conversationAdapter } from '../conversation-adapters.mjs';
import { History, workbenchHistoryMessages } from '../history.mjs';
import { startServer } from '../server.mjs';
import { Failure, Store } from '../state.mjs';
import { LocalNode } from '../tmux.mjs';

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
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  return { origin, browser, store };
}

const previewActions = (page) => page.locator('#link-tab-actions .terminal-actions');
const sessionActions = (page) => page.locator('#detail-terminal-actions .terminal-actions');

test('a browser draft keeps the accepted Executor guarded across navigation and reload', {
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
    sharedTasks: true, executorAutoClose: false, directionAssignments: async () => [],
    localOverrides: { executorCloseCandidates: async () => [candidate], recoverExecutorClose() {} },
  });
  const closeState = JSON.parse(await readFile(join(store.directory, 'executor-auto-close.json'), 'utf8'));
  executor.instanceStartedAt = closeState.since + 1000;
  candidate.acceptedAt = closeState.since + 3000;
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  try {
    await page.goto(origin + '/agents');
    await page.locator('#groups .direction-toggle').click();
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

async function openAgentTerminal(page) {
  await page.locator('#chat-menu').click();
  await page.locator('#overlay').getByRole('button', { name: /^(Agent terminal|Agent 终端)$/ }).click();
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

test('Rename explains every unavailable state at desktop and 320px without a tooltip', {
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
    { ended: true, reason: 'This Agent’s session has ended.' },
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
    const buttons = Array.from(element.querySelectorAll('.terminal-actions button')).filter((button) => !button.hidden);
    return { y, height, buttons: buttons.map((button) => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return [x, y, width, height].map((value) => Math.round(value * 10) / 10);
    }) };
  });
}

test('task details preserve the Executor link and let an administrator adjust status', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const executor = { title: 'Stopped Executor', thread: randomUUID(), node: 'local' };
  let task = { id: 72, title: 'Count rows', revision: 3, state: 'in-progress', owner: { name: 'Owner', direction: randomUUID() },
    executor, history: [{ kind: 'progress', actor: 'Executor', state: 'in-progress', note: 'Routine progress' }] };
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
  await taskDialog.getByRole('link', { name: /Stopped Executor/ }).click();
  const overlay = page.locator('#overlay');
  await overlay.getByText('Archived acceptance evidence', { exact: true }).waitFor();
  await overlay.locator('#close').click();
  await taskDialog.getByRole('button', { name: 'Adjust status' }).click();
  await overlay.getByRole('button', { name: /Task status.*In progress/ }).click();
  await page.locator('#picker-options').getByRole('button', { name: 'Done', exact: true }).click();
  assert.equal(await overlay.getByRole('button', { name: 'Save status' }).isDisabled(), true);
  await overlay.getByRole('textbox', { name: 'Reason for the change' }).fill('Accepted the verified count');
  await overlay.getByRole('button', { name: 'Save status' }).click();
  await taskDialog.getByText('Status adjusted', { exact: true }).waitFor();
  await taskDialog.getByRole('link', { name: /Stopped Executor/ }).waitFor();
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
    task = { ...task, revision: 4, executor,
      history: [{ kind: 'dispatch-routed', actor: 'Administrator', state: 'todo',
        dispatch: { tier: decision.tier, reason: decision.reason, actual: profile, recommended: profile } }] };
    return route.fulfill({ json: task });
  });
  await page.goto(origin + '/tasks/72');
  await page.getByRole('button', { name: 'Route task', exact: true }).click();
  const overlay = page.locator('#overlay');
  const executorField = overlay.getByLabel('Executor', { exact: true });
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
    await page.touchscreen.tap(380, 800);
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
    assert.deepEqual(await laneNames(), ['backlog', 'todo', 'in-progress', 'blocked', 'review', 'done']);
    await page.reload();
    await activeLane('blocked').waitFor();
    assert.equal(await laneNames().then((lanes) => lanes.length), 6);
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
    snapshotAvailable: true, agentSessionCreation: true, terminalSessionCreation: true, directionSubdirectionCreation: true,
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
  assert.deepEqual(await page.getByRole('group', { name: 'Sort', exact: true }).locator('.choice').allTextContents(), ['By Session', 'By Priority']);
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
  assert.deepEqual(await menu.locator('.choice').allTextContents(), ['Owner', 'Executor']);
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
      const alpha = pinned.getByRole('button', { name: 'Reorder Alpha', exact: true });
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
      await Promise.all([saved(), page.keyboard.press('ArrowUp')]);
      assert.deepEqual(await titles(), ['Alpha', 'Bravo']);
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Reorder Alpha');
    } finally {
      await page.close();
    }
  }
});

test('touch can scroll from a pin grip, then lift, move, or cancel a pinned Agent', {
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
  const heading = pinned.locator(':scope > .subheading');
  const row = (title) => pinned.locator('.record-row').filter({ has: page.getByText(title, { exact: true }) });
  const titles = () => pinned.locator('.record-copy b').allTextContents();
  const first = row('Agent 1');
  const second = row('Agent 2');
  const grip = first.getByRole('button', { name: 'Reorder Agent 1' });
  const preview = page.locator('.pin-drag-preview');
  await page.goto(origin + '/agents');
  await grip.waitFor();
  assert.equal(await row('Inbox').locator('.pin-grip').count(), 0);
  await first.locator('.record-open').tap();
  await page.locator('#workspace[data-mobile-view="detail"]').waitFor();
  await page.goBack();
  await grip.waitFor();

  const swipeStart = await center(row('Agent 4').locator('.pin-grip'));
  await touch('touchStart', swipeStart);
  for (const delta of [25, 50, 75, 110]) {
    await touch('touchMove', { x: swipeStart.x, y: swipeStart.y - delta });
  }
  assert.equal(await pinned.locator('[data-pin-dragging]').count(), 0, 'a quick swipe must not lift a pin');
  await touch('touchEnd');
  await page.waitForFunction(() => document.querySelector('.pinned-records').scrollTop > 30);
  assert.ok(Math.abs((await heading.boundingBox()).y - (await pinned.boundingBox()).y) <= 1);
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
  const edge = await center(pinned, .98);
  await touch('touchMove', edge);
  await page.waitForFunction(() => document.querySelector('.pinned-records').scrollTop > 40);
  assert.ok(Math.abs((await preview.boundingBox()).y - initialPreview.y - (edge.y - start.y)) <= 1);
  await touch('touchMove', await center(heading));
  await page.waitForFunction(() => document.querySelector('.pinned-records').scrollTop === 0);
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

  await pinned.evaluate((element) => { element.scrollTop = 0; });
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
  await grip.tap();
  await Promise.all([saved(), page.locator('#sheet-body').getByRole('button', { name: 'Move up', exact: true }).tap()]);
  assert.deepEqual((await titles()).slice(0, 3), ['Inbox', 'Agent 1', 'Agent 2']);
});

test('the Pinned heading stays within its own scrolling task section', {
  skip: !playwright, timeout: 28_000,
}, async (t) => {
  const cards = Array.from({ length: 36 }, (_, index) => ({
    id: index + 1, title: 'Test task ' + (index + 1), state: 'todo',
  }));
  let count = 0;
  const { origin, browser } = await fixture(t, (method) => method === 'tasks' ? {
    tasks: cards.map((card, index) => ({ ...card, pinned: index < count })),
  } : {});
  for (const mobile of [false, true]) {
    count = 0;
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1440, height: 780 }, hasTouch: mobile,
      isMobile: mobile, colorScheme: mobile ? 'dark' : 'light', serviceWorkers: 'block' });
    try {
      page.setDefaultTimeout(6500);
      if (mobile) await setToolbarSafeArea(page);
      await page.goto(origin + '/tasks');
      const rack = page.locator('.task-pinned');
      const heading = rack.getByRole('heading', { name: 'Pinned' });
      await page.locator('.task-row').first().waitFor();
      assert.equal(await heading.count(), 0);
      count = 1;
      await heading.waitFor();
      assert.equal(await rack.evaluate((element) => element.scrollHeight === element.clientHeight), true);

      count = 14;
      await rack.locator('.task-row').nth(13).waitFor({ state: 'attached' });
      if (mobile) {
        await rack.evaluate((element) => { element.scrollTop = 150; });
      } else {
        const box = await rack.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.wheel(0, 150);
      }
      await page.waitForFunction(() => document.querySelector('.task-pinned').scrollTop > 100);
      assert.equal(await heading.evaluate((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        const parent = element.parentElement;
        return Math.abs(y - parent.getBoundingClientRect().top) <= 1
          && document.elementFromPoint(x + width / 2, y + height / 2) === element
          && getComputedStyle(element).backgroundColor === getComputedStyle(parent).backgroundColor
          && getComputedStyle(element).backgroundColor !== 'rgba(0, 0, 0, 0)';
      }), true);

      const outerList = page.locator('#list .list-content');
      await outerList.evaluate((element) => { element.scrollTop = element.scrollHeight; });
      const rackBox = await rack.boundingBox();
      assert.ok(rackBox.y + rackBox.height < (await outerList.boundingBox()).y);
      assert.equal(await outerList.evaluate((element) => {
        const { x, y, width } = element.getBoundingClientRect();
        return Boolean(document.elementFromPoint(x + width / 2, y + 12)?.closest('.task-row:not(.task-pinned *)'));
      }), true);
    } finally { await page.close(); }
  }
});

test('Sidebar expansion and collapse survive reopening the app, reload, and switching views', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const pane = (n, session, window) => ({ key: '1.2.' + n + '.4', pane: '%' + n, session, window, index: 0 });
  const owner = { id: 'direction', title: 'Sidebar owner', expert: true, kind: 'codex', state: 'idle',
    pane: pane(1, '$1', '@1') };
  const executor = { id: 'executor', title: 'Sidebar executor', kind: 'codex', state: 'idle', pane: pane(2, '$1', '@2') };
  const sessions = ['Pinned session', 'Regular session'].map((title, index) => {
    const session = '$' + (index + 2);
    const windows = [0, 1].map((number) => {
      const id = '@' + (index * 2 + number + 3);
      return { id, index: number, title: title + ' window ' + number, panes: [pane(index * 2 + number + 3, session, id)] };
    });
    return { id: session, title, state: 'idle', agentCount: 0, windows, pane: windows[0].panes[0] };
  });
  const { origin, browser } = await fixture(t, (method) => method === 'catalog' ? {
    snapshotAvailable: true, agents: [owner, executor], pinnedAgents: [owner], sessions,
    sidebar: {
      agentRows: [{ id: owner.id, team: { direction: true, workers: 1, blocked: 0, done: 0 } },
        { id: executor.id, worker: { direction: true, title: executor.title } }],
      sessionRows: sessions.map(({ id }) => id), pinnedSessions: [sessions[0].id],
    },
  } : {});
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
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

test('Agent chat opens its unfinished tasks from Activities using board cards and the shared task detail', {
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
  const assignment = { direction: 'direction', name: owner.title };
  const cards = [
    { id: 1, title: 'Review cleanup', state: 'review', owner: assignment, revision: 2,
      executor: { thread: executor.thread, direction: executor.direction, title: executor.title },
      latestUpdate: { text: 'Verification passed.', state: 'review' }, description: 'Review the earlier verification.' },
    { id: 2, title: 'Owner follow-up', state: 'todo', owner: assignment, revision: 1, description: 'Follow up.' },
    { id: 3, title: 'Finished task', state: 'done', owner: assignment, revision: 2 },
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
      const current = mobile ? executor : owner;
      const link = '/#completion=' + encodeURIComponent(JSON.stringify(['local', current.id, current.pane.key, current.thread]));
      const before = reads.length;
      await page.goto(origin + link);
      const trigger = page.getByRole('button', { name: 'Activities', exact: true });
      await trigger.waitFor();
      assert.equal(await page.locator('#chat-tasks').count(), 0);
      assert.equal(reads.length, before);
      await trigger.click();
      const activities = page.locator('#overlay').getByRole('heading', { name: 'Activities', exact: true });
      await activities.waitFor();
      const panel = page.locator('#overlay .chat-activity-tasks');
      const review = panel.locator('.kanban-card').filter({ hasText: 'Review cleanup' });
      await review.waitFor();
      assert.equal(await panel.locator('.kanban-card').count(), mobile ? 1 : 2);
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
      { id: 47, title: 'Waiting for review', state: 'review', executor: { thread: agents[0].thread } },
      { id: 48, title: 'Old completed task', state: 'done', executor: { thread: agents[0].thread } },
      ...Array.from({ length: 14 }, (_, index) => ({ id: 60 + index, title: 'Open card ' + index,
        state: 'todo', executor: { thread: agents[0].thread } })),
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

test('Close Executor grows from one loading line to fit its review on desktop and touch', {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const member = { id: 'agent-123456789012345678901234', title: 'Review Executor', state: 'idle',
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
    const trigger = page.locator('#groups .item-menu');
    const details = sheet.locator('.close-agent-review');
    const pending = details.getByRole('status');
    const actions = sheet.locator('.sheet-actions');
    const cancel = actions.getByRole('button', { name: 'Cancel', exact: true });
    const close = actions.getByRole('button', { name: 'Close Executor', exact: true });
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
      await act(sheet.getByRole('button', { name: 'Close Executor', exact: true }));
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
      await page.waitForFunction(() => document.activeElement?.matches('#groups .item-menu'));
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
      const error = 'Could not check the Executor. ' + 'Try again later. '.repeat(7).trimEnd();
      response.resolve({ status: 503, json: { error } });
      await pending.getByText(error, { exact: true }).waitFor();
      assert.ok((await measure()).height > loading.height);
      assert.equal(await close.isDisabled(), true);
      await dismiss();
    } finally {
      for (const response of responses) response.resolve({ json: empty });
      await page.close();
    }
  }
});

test('closing a direction confirms its current Executors and hides only manually closed records', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const agent = (index, title, owner = false, direction = 'direction') => ({
    id: 'agent-' + String(index).padStart(24, '0'), thread: 'thread-' + index, title, direction, expert: owner,
    state: 'idle', kind: 'codex', canClose: true,
    pane: { key: '1.2.' + index + '.4', pane: '%' + index, session: '$2', window: '@' + index },
  });
  const owner = agent(3, 'Release direction', true);
  const first = agent(4, 'Pinned executor');
  const second = agent(5, 'Second executor');
  const newExecutor = agent(6, 'New executor');
  const stopped = agent(7, 'Stopped executor');
  const otherOwner = agent(8, 'Other owner', true, 'other-direction');
  const otherStopped = agent(9, 'Other stopped record', false, 'other-direction');
  const moved = agent(10, 'Transferred executor');
  const unassigned = agent(11, 'Transferred executor without a task');
  const remaining = [owner, first, second, stopped, otherOwner, otherStopped, moved, unassigned];
  const assignments = [moved, unassigned].map((member, index) => ({
    ownerNode: 'peer', ownerDirection: 'destination',
    executorNode: 'local', executorThread: member.thread, executorDirection: member.direction,
    task: index ? null : 9, active: index === 0,
  }));
  const requests = [];
  const { origin, browser } = await fixture(t, (method, input) => {
    if (method === 'catalog') return { snapshotAvailable: true, agents: remaining,
      pinnedAgents: remaining.includes(first) ? [first] : [], sidebar: {} };
    assert.equal(method, 'close-target');
    const index = remaining.findIndex((item) => item.id === input.agent);
    assert.notEqual(index, -1);
    requests.push(input.agent);
    remaining[index] = { ...remaining[index], exited: true, terminatedAt: Date.now() };
    return {};
  }, { sharedTasks: true, directionAssignments: async () => assignments });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  t.after(() => page.close());
  const sheet = page.locator('#overlay');
  const row = (title) => page.locator('#groups .record-row').filter({ hasText: title });
  const close = (name) => sheet.getByRole('button', { name, exact: true });
  const startClose = async (title) => {
    await row(title).locator('.item-menu').click();
    await close('Close Owner').click();
    await close('Continue').click();
    await sheet.getByRole('heading', { name: 'What should happen to the Executors?' }).waitFor();
  };
  const closeAll = sheet.getByRole('button', { name: /^Close all/ });
  const finish = sheet.locator('.sheet-actions').getByRole('button', { name: 'Close Owner' });
  const loaded = page.waitForResponse('**/api/workspace');
  await page.goto(origin + '/agents');
  const workspace = await loaded;
  assert.equal(workspace.status(), 200, await workspace.text());
  await row(owner.title).waitFor();
  remaining[remaining.indexOf(stopped)] = { ...stopped, exited: true, terminatedAt: 1000 };
  remaining[remaining.indexOf(otherStopped)] = { ...otherStopped, exited: true, terminatedAt: 1001 };
  await startClose(owner.title);
  await closeAll.waitFor();
  await assertSheetAction(finish, 34);
  assert.equal(await sheet.getByRole('button', { name: /^Keep all/ }).getAttribute('aria-current'), 'true');
  await close('Cancel').click();
  assert.deepEqual(requests, []);
  assert.equal(await row(owner.title).isVisible(), true);
  assert.equal(await row('Pinned executor').isVisible(), true);

  await startClose(owner.title);
  await closeAll.click();
  remaining.push(newExecutor);
  const changed = page.waitForResponse((response) => response.url().endsWith('/api/close') && response.status() === 409);
  await finish.click();
  await changed;
  await row(owner.title).waitFor();
  assert.deepEqual(requests, []);

  await startClose(owner.title);
  await closeAll.click();
  await finish.click();
  await row(owner.title).waitFor({ state: 'hidden' });
  await row('Pinned executor').waitFor({ state: 'hidden' });
  assert.deepEqual(new Set(requests.slice(0, -1)), new Set([first.id, second.id, newExecutor.id]));
  assert.equal(requests.at(-1), owner.id);
  assert.ok(!requests.includes(moved.id) && !requests.includes(unassigned.id));
  await page.reload();
  await row('Other owner').waitFor();
  for (const item of [owner, first, second, newExecutor, stopped]) assert.equal(await row(item.title).count(), 0);

  // Closing the remaining Owner dismisses its already-stopped Executor on the first confirmation.
  const lastClosed = page.waitForResponse((response) => response.url().endsWith('/api/close')
    && response.ok() && response.request().postDataJSON().agentConfirmation);
  await row(otherOwner.title).locator('.item-menu').click();
  await close('Close Owner').click();
  await finish.click();
  await lastClosed;
  await row('Other owner').waitFor({ state: 'hidden' });
  assert.equal(requests.at(-1), otherOwner.id);
  assert.equal(await sheet.getByText(/active Executors/).count(), 0);
  const reloaded = page.waitForResponse('**/api/workspace');
  await page.reload();
  await reloaded;
  await row(moved.title).filter({ has: page.getByText(moved.title, { exact: true }) }).waitFor();
  await row(unassigned.title).waitFor();
});

test('Owners can preserve every Executor or close only completed Executors without unfinished cards', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const agent = (index, title, direction, state, expert = false) => ({
    id: 'agent-' + String(index).padStart(24, '0'), thread: 'thread-' + index, title, direction, expert,
    state, kind: 'codex', canClose: true,
    pane: { key: '1.2.' + index + '.4', pane: '%' + index, session: '$2', window: '@' + index },
  });
  const keep = agent(3, 'Keep direction', 'keep', 'idle', true);
  const keepExecutor = agent(4, 'Kept Executor', 'keep', 'working');
  const partial = agent(5, 'Partial direction', 'partial', 'idle', true);
  const done = agent(6, 'Completed Executor', 'partial', 'done');
  const review = agent(7, 'Awaiting review', 'partial', 'done');
  const blocked = agent(8, 'Blocked Executor', 'partial', 'blocked');
  const cards = [{ id: 29, title: 'A card still in review', state: 'review',
    owner: { direction: 'partial' }, executor: { thread: review.thread, direction: 'partial' } }];
  const agents = [keep, keepExecutor, partial, done, review, blocked];
  const requests = [];
  const { origin, browser } = await fixture(t, (method, input) => {
    if (method === 'catalog') return { snapshotAvailable: true, sidebar: {},
      agents: agents.filter((value) => !requests.includes(value.id)) };
    if (method === 'kanban') return { tasks: cards };
    assert.equal(method, 'close-target');
    requests.push(input.agent);
    return {};
  }, { sharedTasks: true, directionAssignments: async () => [] });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  t.after(() => page.close());
  await page.goto(origin + '/agents');
  const sheet = page.locator('#overlay');
  const row = (item) => page.locator('#groups .record-row').filter({ hasText: item.title });
  const label = sheet.getByRole('button', { name: 'Close Owner', exact: true });
  const finish = sheet.locator('.sheet-actions').getByRole('button', { name: 'Close Owner', exact: true });
  async function prepare(owner) {
    await row(owner).locator('.item-menu').click();
    await label.click();
    if (owner === partial) await sheet.getByText('#29 A card still in review', { exact: true }).waitFor();
    await sheet.getByRole('button', { name: 'Continue', exact: true }).click();
  }
  await prepare(keep);
  assert.equal(await sheet.getByRole('button', { name: /^Close completed only/ }).isEnabled(), false);
  await finish.click();
  await row(keep).waitFor({ state: 'hidden' });
  await row(keepExecutor).waitFor();
  assert.deepEqual(requests, [keep.id]);

  await prepare(partial);
  await sheet.getByRole('button', { name: /^Close completed only Close 1$/ }).click();
  await finish.click();
  await row(partial).waitFor({ state: 'hidden' });
  await row(review).waitFor();
  await row(blocked).waitFor();
  assert.deepEqual(requests, [keep.id, done.id, partial.id]);
  await page.reload();
  for (const item of [keepExecutor, review, blocked]) await row(item).waitFor();
  assert.equal(await row(done).count(), 0);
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
  const close = sheet.getByRole('button', { name: 'Close Owner', exact: true });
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
    await activity.getByRole('link', { name: /Finish the rollout/ }).waitFor();
    assert.equal(await activity.locator('.chat-activity-heading:visible').count(), 3);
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
    executor: { thread: agent.thread, title: agent.title },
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
      const open = () => page.locator('#chat-activity').click();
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
        await panel.getByRole('link', { name: /Release direction/ }).waitFor();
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
    { path: 'agent-tasks', label: 'Current tasks', loading: 'Loading tasks…', empty: 'No unfinished tasks are assigned to this Agent.',
      error: 'Could not load the task board.', row: 'Check task', data: [{ id: 12, title: 'Check task', state: 'review' }] },
  ];
  const endpoint = (path, thread, items) => path === 'agent-tasks' ? { tasks: items } : { items, thread };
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
              ? endpoint(group.path, target.thread, items) : { error: group.error } }); }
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
          return route.fulfill({ json: endpoint(path, target.thread, data.get(id) || []) });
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
    owner: { direction: agent.direction, name: 'Scope' } };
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
    direction: 'build', expert: true, chat: true, thread: '01944000-1111-7777-aaaa-555555555555' };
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
    await page.getByRole('heading', { name: /Executors need attention/ }).waitFor();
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
      owner: { direction, name: 'Same Agent', node: 'owner-node' },
      executor: { thread: executorThread, title: 'Same Agent', node: 'executor-node' },
      delivery: { queuedAt: null },
    };
    const oldTask = { id: 22, title: 'Release legacy local', state: 'blocked', owner: { direction, name: 'Same Agent' } };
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
      const ownerHref = await card.getByRole('link', { name: 'Open Owner Same Agent · Coordination' }).getAttribute('href');
      const executorHref = await card.getByRole('link', { name: 'Open Executor Same Agent · Compute' }).getAttribute('href');
      assert.equal(new URL(ownerHref, origin).searchParams.get('node'), 'owner-node');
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
      const executorLink = detail.getByRole('link', { name: 'Open Executor Same Agent · Compute' });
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

      await openAgent('owner-node', owner, () => page.goto(origin + ownerHref));
      await openAgent('executor-node', executor, () => page.goto(origin + executorHref));

      await page.goto(origin + '/tasks/22');
      const legacyLink = detail.getByRole('link', { name: 'Open Owner Same Agent', exact: true });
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

test('Owner and Executor expand launch fields inline with independent saved configurations', {
  skip: !playwright, timeout: 40_000,
}, async (t) => {
  const direction = '01944000-1111-7777-aaaa-555555555555';
  const pane = { key: '1.2.4.5', session: '$2', window: '@3', pane: '%4', direction, windowIndex: 1, index: 0 };
  const managed = { id: '$2', title: 'Managed fixture', pane, windows: [] };
  const node = {
    id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true,
    agentSessionCreation: true, directionSubdirectionCreation: true,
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
    { id: 'antigravity', name: 'Antigravity', managed: true,
      models: [{ id: 'gemini-high', label: 'Gemini (High)', efforts: [] }] },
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
    assert.deepEqual(await sheet.locator('.choice').allTextContents(), ['Owner', 'Executor']);
    await sheet.getByRole('button', { name: 'Owner', exact: true }).click();
    await sheet.getByText(/Last used · Codex · gpt-6.2-sol · high · YOLO/).waitFor();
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

    await sheet.getByRole('textbox', { name: 'Owner name' }).fill(title);
    await assertSheetAction(sheet.getByRole('button', { name: 'New Owner', exact: true }), 34);
    await sheet.getByRole('button', { name: 'New Owner', exact: true }).click();
    const progress = page.locator('.creation-progress:popover-open');
    await progress.getByText('Starting Owner on Fixture…').waitFor();
    assert.equal((await page.locator('#groups').textContent()).includes(title), false);
    publish = true;
    await page.locator('#detail-name').getByText(title, { exact: true }).waitFor();
    await progress.waitFor({ state: 'hidden' });
    assert.deepEqual(writes[0], { node: 'local', newSession: title, role: 'direction',
      profile: { tool: 'codex', preset: 'single', model: 'gpt-6.2-sol', effort: 'high', yolo: true, no_fast: true } });

    await page.locator('#new-agent').click();
    await sheet.getByRole('button', { name: 'Executor', exact: true }).click();
    await sheet.getByRole('button', { name: 'To Owner · ' + title }).click();
    await page.locator('#picker-options').getByRole('button', { name: managed.title, exact: true }).click();
    await sheet.getByRole('button', { name: 'Add Executor', exact: true }).click();
    await sheet.getByText(/Last Quick Agent configuration · Codex · gpt-6.2-sol · xhigh · CLI permissions · Default/).waitFor();
    await sheet.locator('input[name="subdirection-name"]').fill('A new executor');
    await choose.click();
    await editor.getByRole('button', { name: /^Model · / }).waitFor();
    const submit = sheet.getByRole('button', { name: 'Add Executor', exact: true });
    assert.equal(await submit.isDisabled(), true);
    await editor.getByRole('button', { name: /^CLI · / }).click();
    assert.deepEqual(await page.locator('#picker-options .choice').allTextContents(), ['Codex', 'Claude Code', 'Trae', 'Antigravity']);
    await page.locator('#picker-options').getByRole('button', { name: 'Antigravity', exact: true }).click();
    assert.equal(await editor.locator('button[aria-label^="Speed · "]').isVisible(), false);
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
    assert.deepEqual(executorRequest, { node: 'local', session: '$2', direction, name: 'A new executor', profile: expectedExecutor });
  } finally {
    await page.close();
  }

  for (const { width, height, expected } of [{ width: 390, height: 844, expected: 'bottom' },
    { width: 800, height: 1024, expected: 'centered' }]) {
    options.lastDirection = { tool: 'codex', preset: 'single', model: 'gpt-6.2-sol' };
    const touch = await browser.newPage({ viewport: { width, height }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
    const largeButtons = expected === 'centered';
    if (largeButtons) await touch.addInitScript(() => localStorage.setItem('workbench.appearance.large-touch-buttons', 'true'));
    touch.setDefaultTimeout(6000);
    try {
      await installRoutes(touch);
      await touch.goto(origin + '/agents');
      await touch.locator('#new-agent').tap();
      const parent = touch.locator('#overlay[open][data-presentation="' + expected + '"]');
      await parent.getByRole('button', { name: 'Owner', exact: true }).tap();
      await parent.getByRole('button', { name: 'Choose configuration…', exact: true }).tap();
      const form = parent.locator('.launch-profile-editor');
      await form.waitFor();
      await form.getByRole('button', { name: 'Speed · Default', exact: true }).waitFor();
      await assertSheetAction(form.getByRole('button', { name: 'Use this configuration' }), largeButtons ? 44 : 34);
      await assertSheetAction(parent.getByRole('button', { name: 'New Owner', exact: true }), largeButtons ? 44 : 34);
      const bounds = await parent.locator('.sheet').first().boundingBox();
      if (expected === 'bottom') assert.ok(Math.abs(bounds.y + bounds.height - height) < 2);
      else assert.ok(Math.abs(bounds.y + bounds.height / 2 - height / 2) < 2);
      await form.getByRole('button', { name: /^Model · / }).tap();
      const picker = touch.locator('#picker-dialog[open][data-presentation="' + expected + '"]');
      await picker.getByRole('button', { name: 'CLI default', exact: true }).tap();
      assert.equal(await form.getByRole('button', { name: 'Reasoning effort · Select a model first' }).isDisabled(), true);
      await form.getByRole('button', { name: 'Use this configuration' }).tap();
      await parent.getByText(/Custom · Codex · CLI default/).waitFor();
      options.lastDirection = { tool: 'claude-trae', preset: 'single', model: 'DeepSeek-V4.1-Flash', effort: 'high' };
      await touch.goto(origin + '/agents');
      await touch.locator('#new-agent').tap();
      await parent.getByRole('button', { name: 'Owner', exact: true }).tap();
      await parent.getByText(/Last used · Claude Code · CLI default/).waitFor();
      await parent.getByRole('button', { name: 'Choose configuration…', exact: true }).tap();
      await form.getByRole('button', { name: 'CLI · Claude Code', exact: true }).tap();
      assert.deepEqual(await picker.locator('.choice').allTextContents(), ['Codex', 'Claude Code', 'Trae', 'Antigravity']);
    } finally { await touch.close(); }
  }
});

test('Chinese creation labels distinguish Owner, Executor, and execution machine', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const direction = randomUUID();
  const pane = { key: '1.2.3.4', session: '$2', window: '@3', pane: '%3', direction, directionExpert: true };
  const owner = { id: 'fixture-owner', title: '试点方向', direction, kind: 'claude', expert: true, state: 'idle', chat: true, pane };
  const node = { id: 'local', name: '测试机器', state: 'online', snapshotAvailable: true, agentSessionCreation: true,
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
      assert.deepEqual(await sheet.locator('.choice').allTextContents(), ['负责人', '执行者']);
      await act(sheet.getByRole('button', { name: '负责人', exact: true }));
      await page.getByRole('heading', { name: '新建负责人', exact: true }).waitFor();
      await sheet.getByRole('textbox', { name: '负责人名称', exact: true }).waitFor();
      await sheet.getByRole('button', { name: '新建负责人', exact: true }).waitFor();
      await page.keyboard.press('Escape');

      await act(page.locator('#new-agent'));
      await act(sheet.getByRole('button', { name: '执行者', exact: true }));
      await act(sheet.getByRole('button', { name: '所属负责人 · 选择负责人', exact: true }));
      await act(page.locator('#picker-options').getByRole('button', { name: owner.title, exact: true }));
      await act(sheet.getByRole('button', { name: '添加执行者', exact: true }));
      await page.getByRole('heading', { name: '添加执行者', exact: true }).waitFor();
      await sheet.getByText('所属负责人 · 试点方向', { exact: true }).waitFor();
      await sheet.getByRole('button', { name: '执行机器 · 测试机器', exact: true }).waitFor();
      await sheet.getByRole('textbox', { name: '执行者名称', exact: true }).waitFor();
    } finally { await page.close(); }
  }
});

test('Executor launch offers automatic grading and sends explicit tiers with the goal', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const direction = randomUUID();
  const pane = { key: '1.2.3.4', session: '$2', window: '@3', pane: '%3', direction, directionExpert: true };
  const owner = { id: 'owner', title: 'Tier owner', direction, kind: 'codex', expert: true,
    state: 'idle', chat: true, thread: randomUUID(), pane };
  const machine = { id: 'local', name: 'Machine', state: 'online', snapshotAvailable: true,
    directionSubdirectionCreation: true, sidebar: { launchProfiles: true },
    sessions: [{ id: '$2', title: owner.title, pane, windows: [] }], agents: [owner] };
  const policy = {
    luna: { cli: 'codex', model: 'gpt-6-luna', effort: 'medium', speed: 'standard' },
    terra: { cli: 'codex', model: 'gpt-6.1-terra', effort: 'high', speed: 'standard' },
    sol: { cli: 'codex', model: 'gpt-6.2-sol', effort: 'high', speed: 'standard' },
  };
  const models = Object.values(policy).map(({ model, effort }) => ({ id: model, label: model, efforts: [effort] }));
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const requests = [];
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/workspace') return route.fulfill({ json: { nodes: [machine] } });
    if (pathname === '/api/agent-launch-options') return route.fulfill({ json: { dispatchPolicy: policy,
      providers: [{ id: 'codex', name: 'Codex', managed: true, controls: ['speed', 'permission'],
        explicitLaunchSpeed: true, executorVerifiedLaunch: true, models },
      { id: 'claude', name: 'Claude Code', managed: true, controls: [], models: [], executorVerifiedLaunch: false }] } });
    if (pathname === '/api/subdirections') {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { error: 'Fixture retains the form' } });
    }
    return route.fulfill({ json: { messages: [] } });
  });
  try {
    await page.goto(origin + '/agents');
    const row = page.locator('#groups .record-row').filter({ has: page.getByText(owner.title, { exact: true }) });
    await row.locator('.record-open').click({ button: 'right' });
    const sheet = page.locator('#sheet-body');
    await sheet.getByRole('button', { name: 'Add Executor', exact: true }).click();
    await sheet.getByRole('textbox', { name: 'Executor name', exact: true }).fill('Tier test');
    const goal = sheet.getByRole('textbox', { name: 'Goal (optional)' });
    await goal.fill('Check the result');
    const tier = sheet.getByRole('button', { name: /^Launch profile by tier/ });
    await tier.waitFor();
    assert.equal(await tier.evaluate((element) => element.value), 'auto');
    const automaticResponse = page.waitForResponse('**/api/subdirections');
    await sheet.getByRole('button', { name: 'Add Executor', exact: true }).click();
    await automaticResponse;
    assert.equal(requests[0].message, 'Check the result');
    assert.equal(requests[0].profile, undefined);
    for (const value of ['luna', 'terra', 'sol']) {
      await tier.click();
      await page.locator('#picker-options').getByRole('button', { name: new RegExp('^' + value, 'i') }).click();
      await page.waitForFunction(() => !document.querySelector('#sheet-body button.primary')?.disabled);
      const response = page.waitForResponse('**/api/subdirections');
      await sheet.getByRole('button', { name: 'Add Executor', exact: true }).click();
      await response;
      const request = requests.at(-1);
      assert.equal(request.message, 'Check the result');
      assert.equal(request.profile.dispatch_tier, value);
      assert.equal(request.profile.model, policy[value].model);
      assert.equal(request.profile.effort, policy[value].effort);
      assert.equal(request.profile.no_fast, true);
      assert.equal(request.dispatchTier, undefined);
    }
    await sheet.getByRole('button', { name: 'Choose configuration…' }).click();
    await sheet.getByRole('button', { name: /^CLI · / }).click();
    await page.locator('#picker-options').getByRole('button', { name: 'Claude Code', exact: true }).click();
    await sheet.getByRole('button', { name: 'Use this configuration' }).click();
    await sheet.getByText(/may not be confirmed before the first instruction/).waitFor();
    const response = page.waitForResponse('**/api/subdirections');
    await sheet.getByRole('button', { name: 'Add Executor', exact: true }).click();
    await response;
    assert.equal(requests.at(-1).profile.tool, 'claude');
  } finally { await page.close(); }
});

test('the Executor tier picker shows disabled recommendations and launches a verified tier on a narrow screen', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 320, height: 630 }, hasTouch: true,
    isMobile: true, colorScheme: 'dark', serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const direction = randomUUID();
  const pane = { key: '1.2.3.4', session: '$2', window: '@3', pane: '%3', direction, directionExpert: true };
  const owner = { id: 'owner', title: 'Verified tier owner', direction, kind: 'codex',
    expert: true, chat: true, state: 'idle', pane };
  const machine = { id: 'local', name: 'Fixture machine', state: 'online', snapshotAvailable: true,
    directionSubdirectionCreation: true, sidebar: { launchProfiles: true }, agents: [owner],
    sessions: [{ id: pane.session, title: owner.title, pane, windows: [] }] };
  const longModel = 'fixture-model-with-a-long-name-that-must-remain-readable-in-the-mobile-picker';
  const issue = 'This scenario has no current recommendation on this machine. Select an available tier or explicitly choose a verified profile.';
  const luna = { cli: 'codex', model: longModel, effort: 'medium', speed: 'standard' };
  const terra = { ...luna, model: 'not-advertised' };
  const launches = [];
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session') return route.continue();
    if (path === '/api/workspace') return route.fulfill({ json: { nodes: [machine] } });
    if (path === '/api/agent-launch-options') return route.fulfill({ json: {
      dispatchPolicy: { luna, terra, sol: terra }, directionExecutorDefaults: true,
      selections: { luna: { profile: luna, source: 'direction-scene' }, terra: { profile: terra, source: 'direction' }, sol: { issue } },
      providers: [{ id: 'codex', name: 'Codex', managed: true, controls: ['speed', 'permission'], explicitLaunchSpeed: true,
        models: [{ id: longModel, label: longModel, efforts: ['medium'] }] }],
    } });
    if (path === '/api/subdirections') {
      launches.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { error: 'Fixture keeps the launch form open.' } });
    }
    return route.fulfill({ json: {} });
  });
  try {
    await page.goto(origin + '/agents');
    const row = page.locator('#groups .record-open').filter({ hasText: owner.title });
    const sheet = page.locator('#sheet-body');
    const add = sheet.getByRole('button', { name: 'Add Executor', exact: true });
    await row.dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true });
    await add.waitFor();
    await row.dispatchEvent('pointerup', { pointerType: 'touch', isPrimary: true });
    await add.tap();
    await sheet.getByRole('textbox', { name: 'Executor name', exact: true }).fill('Verified tier');
    const scene = sheet.getByRole('textbox', { name: 'Scene (optional)', exact: true });
    await scene.fill('daily');
    await scene.blur();
    const tier = sheet.getByRole('button', { name: /^Launch profile by tier/ });
    await tier.tap();
    const picker = page.locator('#picker-dialog[open][data-presentation="bottom"]');
    await picker.waitFor();
    assert.equal(await add.isDisabled(), true);
    const unavailable = picker.getByRole('button', { name: 'Sol ' + issue, exact: true });
    const available = picker.getByRole('button', { name: 'Luna ' + longModel, exact: true });
    assert.equal(await unavailable.isDisabled(), true);
    assert.match(await unavailable.ariaSnapshot(), /\[disabled\]/);
    for (const detail of [unavailable.locator('small'), available.locator('small')]) {
      assert.equal(await detail.evaluate((element) => getComputedStyle(element).whiteSpace), 'normal');
      assert.ok(await detail.evaluate((element) => element.scrollWidth <= element.clientWidth));
    }
    assert.equal(await picker.locator('.sheet').evaluate((panel) => getComputedStyle(panel).backgroundColor),
      await page.locator('#overlay > .sheet').evaluate((panel) => getComputedStyle(panel).backgroundColor));
    await unavailable.dispatchEvent('click');
    assert.equal(await picker.isVisible(), true);
    assert.deepEqual(launches, []);
    await page.keyboard.press('End');
    assert.equal(await available.evaluate((row) => document.activeElement === row), true);
    await page.keyboard.press('Escape');
    await picker.waitFor({ state: 'hidden' });
    assert.equal(await tier.evaluate((button) => document.activeElement === button), true);
    assert.equal(await tier.evaluate((button) => button.value), 'auto');
    await tier.tap();
    await available.tap();
    assert.equal(await tier.evaluate((button) => button.value), 'luna');
    await sheet.getByText('Direction scene · Codex · ' + longModel + ' · medium', { exact: true }).waitFor();
    assert.deepEqual(launches, []);
    await add.tap();
    await sheet.getByRole('alert').getByText('Fixture keeps the launch form open.').waitFor();
    assert.equal(launches[0].dispatchTier, 'luna');
    assert.equal(launches[0].scene, 'daily');
    assert.equal(launches[0].profile, undefined);
  } finally { await page.close(); }
});

test('Owner menu fixes the direction while creating an Executor on a selected machine', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const direction = randomUUID();
  const anchor = { key: '1.2.3.4', session: '$2', window: '@3', pane: '%3', direction, directionExpert: true };
  const owner = { id: 'direction-owner', title: 'Fixed direction', direction, kind: 'codex', expert: true,
    state: 'idle', chat: true, thread: randomUUID(), pane: anchor };
  const local = { id: 'local', name: 'Owner machine', state: 'online', snapshotAvailable: true, directionSubdirectionCreation: true,
    sidebar: { launchProfiles: true }, sessions: [{ id: '$2', title: owner.title, pane: anchor, windows: [] }], agents: [owner] };
  const peer = { id: 'peer', name: 'Execution machine', state: 'online', snapshotAvailable: true, hostedSubdirectionCreation: true,
    sidebar: { launchProfiles: true }, sessions: [], agents: [] };
  const offline = { ...peer, id: 'offline', name: 'Offline machine', state: 'offline', agents: [], sessions: [] };
  const old = { ...peer, id: 'old', name: 'Older machine', hostedSubdirectionCreation: false, agents: [], sessions: [] };
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6500);
  const requests = [];
  const catalogs = [];
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    switch (url.pathname) {
      case '/api/session': return route.continue();
      case '/api/workspace': return route.fulfill({ json: { nodes: [local, peer, offline, old], sharedTasks: true } });
      case '/api/agent-launch-options':
        catalogs.push(url.searchParams.get('node'));
        return route.fulfill({ json: { providers: [{ id: 'claude', name: 'Claude Code', controls: [], models: [], managed: true }] } });
      case '/api/subdirections': {
        const payload = request.postDataJSON();
        const hosted = payload.node === peer.id;
        const destination = hosted ? peer : local;
        const pane = { key: hosted ? '5.6.7.8' : '1.2.5.6', session: hosted ? '$9' : '$2', window: '@8', pane: '%7',
          direction, directionSubowner: true, ...(hosted && { directionHostOwner: local.id }) };
        requests.push(payload);
        destination.agents.push({ id: 'new-agent-' + destination.id, title: payload.name, direction, kind: 'claude',
          state: 'idle', chat: true, thread: randomUUID(), pane });
        if (hosted) peer.sessions.push({ id: pane.session, title: 'Host session', pane, windows: [] });
        return route.fulfill({ status: 201, json: hosted ? { paneId: pane.pane } : { pane } });
      }
      default: return route.fulfill({ json: { messages: [] } });
    }
  });
  const row = (title) => page.locator('#groups .record-row').filter({ has: page.getByText(title, { exact: true }) });
  const sheet = page.locator('#sheet-body');
  const picker = page.locator('#picker-options');
  async function fromOwner() {
    await row(owner.title).locator('.record-open').click({ button: 'right' });
    await sheet.getByRole('button', { name: 'Add Executor', exact: true }).click();
    await sheet.getByText('To Owner · Fixed direction', { exact: true }).waitFor();
  }
  try {
    await page.goto(origin + '/agents');
    await fromOwner();
    await sheet.getByRole('button', { name: 'Execution machine · Owner machine', exact: true }).click();
    assert.deepEqual(await picker.locator('.choice').allTextContents(), ['Owner machine', 'Execution machine']);
    await picker.getByRole('button', { name: 'Execution machine', exact: true }).click();
    assert.equal(await sheet.getByText('To Owner · Fixed direction', { exact: true }).count(), 1);
    assert.equal(await sheet.getByRole('button', { name: /^To Owner/ }).count(), 0);
    await sheet.getByRole('textbox', { name: 'Executor name', exact: true }).fill('Remote executor');
    await sheet.getByRole('button', { name: 'Add Executor', exact: true }).click();
    await page.locator('#detail-name').getByText('Remote executor', { exact: true }).waitFor();
    const { requestId, ...remote } = requests[0];
    assert.match(requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(remote, { node: peer.id, name: 'Remote executor', owner: {
      node: local.id, session: anchor.session, direction, agent: owner.id, pane: anchor.key,
    }, profile: { tool: 'claude', preset: 'single' } });
    assert.deepEqual(catalogs.slice(0, 2), ['local', 'peer']);
    const belongsTo = await row('Remote executor').evaluate((el) =>
      el.closest('.direction-branch')?.previousElementSibling?.querySelector('.record-open b')?.textContent);
    assert.equal(belongsTo, owner.title);
    await row('Remote executor').locator('.record-open').click({ button: 'right' });
    await sheet.getByRole('button', { name: 'Agent terminal', exact: true }).waitFor();
    assert.equal(await sheet.getByRole('button', { name: 'Add Executor', exact: true }).count(), 0);
    await page.keyboard.press('Escape');

    await fromOwner();
    await sheet.getByRole('textbox', { name: 'Executor name', exact: true }).fill('Local executor');
    await sheet.getByRole('button', { name: 'Add Executor', exact: true }).click();
    await page.locator('#detail-name').getByText('Local executor', { exact: true }).waitFor();
    const { requestId: localRequestId, ...localRequest } = requests[1];
    assert.match(localRequestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(localRequest, { node: 'local', owner: remote.owner, name: 'Local executor',
      profile: { tool: 'claude', preset: 'single' } });
  } finally { await page.close(); }
});

test('Owners review and edit scene defaults with keyboard and touch in both languages', {
  skip: !playwright, timeout: 55_000,
}, async (t) => {
  const scenario = 'preset-from-agent-team';
  const custom = 'release-review-configured-on-an-older-cli';
  const candidate = { cli: 'antigravity', model: 'gemini-4-neon-high', effort: 'high' };
  const neonHigh = { profile: candidate, connection: 'openrouter',
    quality: 86.76, cost_proxy: 3.790316, minutes_proxy: 25.141883, native_evidence: false };
  const neonXhigh = { ...neonHigh, profile: { ...candidate, model: 'gemini-4-neon-xhigh', effort: 'xhigh' },
    quality: 86.81, cost_proxy: 6.146455, minutes_proxy: 48.63, execution_flags: ['c3_unfinalized'] };
  const deepseek = { profile: { cli: 'traex', model: 'DeepSeek-V4.1-Flash-1214', effort: 'max' },
    connection: 'deepseek', quality: 62.70 };
  const modelDial = [{ cli: 'antigravity', measured_pairs: 2, advertised_pairs: 4, quality_floor: 75,
    issue: 'single_model', options: [neonHigh, neonXhigh] },
  { cli: 'traex', measured_pairs: 1, advertised_pairs: 4, quality_floor: 75, options: [], below_floor: [deepseek] },
  { cli: 'opencode', measured_pairs: 1, advertised_pairs: 4, quality_floor: 75, options: [{ ...neonHigh,
    profile: { ...candidate, model: 'google-vertex/gemini-4-neon' }, selectable: false }] }];
  const modelDialFamilies = { gemini: { published: [{ model: 'google/gemini-4-hydrogen', label: 'Gemini 4 Hydrogen',
    effort: 'default', display_effort: 'xhigh', quality: 73.62, cost_usd: .872387, minutes: 12.7587,
    connection: 'openrouter', cost_coverage: 'estimated', cohort_size: 1, on_frontier: true }],
  catalogs: [{ cli: 'antigravity', status: 'catalog_verified', models: [{ id: 'gemini-4-hydrogen',
    efforts: [{ effort: 'xhigh', coverage: 'display_alias_only', references: [] }] }] }] } };
  for (const [locale, viewport, mobile] of [
    ['en-US', { width: 1440, height: 900 }, false],
    ['zh-CN', { width: 320, height: 630 }, true],
    ['en-US', { width: 740, height: 390 }, true],
  ]) {
    const zh = locale === 'zh-CN';
    const { origin, browser } = await fixture(t, undefined, { locale });
    const page = await browser.newPage({ viewport, serviceWorkers: 'block', hasTouch: mobile, isMobile: mobile });
    page.setDefaultTimeout(6500);
    const direction = randomUUID();
    const pane = { key: '1.2.3.4', session: '$2', window: '@3', direction, directionExpert: true };
    const agent = { id: 'scene-owner', title: 'Scene direction', direction, kind: 'codex',
      expert: true, chat: true, state: 'idle', pane };
    const machine = { id: 'local', name: 'Owner machine', state: 'online', snapshotAvailable: true,
      directionSubdirectionCreation: true, agents: [agent],
      sessions: [{ id: pane.session, title: agent.title, pane, windows: [] }] };
    const original = { default: { cli: 'codex', model: 'inherited-model', effort: 'medium', speed: 'flex' },
      scenes: { [custom]: { default: { cli: 'traex', model: 'saved-custom-model' } } },
      roles: { executor: { tiers: { luna: { cli: 'codex', effort: 'high', speed: 'flex' } } } } };
    let settings = { revision: 2, defaults: structuredClone(original) };
    let hasCatalog = true;
    let conflict = false;
    const writes = [];
    const previews = [];
    const title = zh ? '执行者默认配置' : 'Executor defaults';
    const sceneLabel = zh ? 'Agent Team 提供的较长场景名称' : 'A long scene name supplied by the Agent Team catalog';
    const sheet = page.locator('#overlay');
    const menu = sheet.getByRole('button', { name: title, exact: true });
    const owner = page.locator('#groups .record-open').filter({ hasText: agent.title });
    const row = sheet.getByRole('listitem').filter({ hasText: sceneLabel });
    const edit = row.getByRole('button', { name: zh ? '修改' + sceneLabel : 'Edit ' + sceneLabel });
    const profile = (name) => sheet.getByLabel(name, { exact: true }).first();
    const activate = async (button) => {
      if (mobile) await button.tap();
      else { await button.focus(); await page.keyboard.press('Enter'); }
    };
    const open = async () => {
      if (mobile) {
        await owner.dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true });
        await menu.waitFor();
        await owner.dispatchEvent('pointerup', { pointerType: 'touch', isPrimary: true });
      } else await owner.click({ button: 'right' });
      assert.equal(await menu.locator('svg[aria-hidden="true"] use').getAttribute('href'), '#icon-settings');
      await activate(menu);
    };
    try {
      await page.route('**/api/**', (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname === '/api/session') return route.continue();
        if (url.pathname === '/api/workspace') return route.fulfill({ json: { nodes: [machine] } });
        if (url.pathname !== '/api/direction-executor-defaults') return route.fulfill({ json: {} });
        if (request.method() === 'POST') {
          const write = request.postDataJSON();
          assert.equal(write.direction, direction);
          if (conflict) {
            conflict = false;
            settings.revision += 1;
            return route.fulfill({ status: 409, json: { error: "The direction's Executor defaults changed. Reload the settings and retry." } });
          }
          assert.equal(write.revision, settings.revision);
          writes.push(write.defaults);
          settings = { revision: settings.revision + 1, defaults: write.defaults };
          return route.fulfill({ json: settings });
        }
        assert.equal(url.searchParams.get('direction'), direction);
        previews.push([url.searchParams.get('role'), url.searchParams.get('tier')]);
        const { default: shared, tiers, scenes = {}, ...flat } = settings.defaults;
        const inherited = shared || flat;
        const saved = scenes[scenario]?.default;
        return route.fulfill({ json: { ...settings, sceneCatalogAvailable: hasCatalog,
          ...(hasCatalog && { modelDialFamilies }), scenes: [
          { id: '', effective: { source: 'direction', profile: inherited } },
          ...(hasCatalog ? [
            { id: scenario, label: 'Agent Team 提供的较长场景名称', label_en: 'A long scene name supplied by the Agent Team catalog',
              modelDial, effective: { source: saved ? 'direction-scene' : 'direction', profile: saved || inherited } },
            { id: 'computer', label: '电脑自动化', label_en: 'Computer automation', modelDial: [],
              modelDialIssue: 'desktop_evidence_insufficient', issue: 'No comparable desktop measurements' },
            { id: 'unavailable', label: '暂不可用场景', label_en: 'Unavailable preset',
              issue: 'The selected scene has no current benchmark recommendation' },
          ] : []),
          ...(scenes[custom] ? [{ id: custom, saved: true,
            effective: { source: 'direction-scene', profile: scenes[custom].default } }] : []),
        ] } });
      });
      await page.goto(origin + '/agents');
      await open();
      await row.getByText('inherited-model', { exact: true }).waitFor();
      const coverage = sheet.getByText(zh ? 'DeepSeek 与 Gemini 模型覆盖' : 'DeepSeek and Gemini model coverage', { exact: true });
      await activate(coverage);
      await activate(sheet.locator('summary').getByText('Gemini', { exact: true }));
      await activate(sheet.getByText(zh ? '公开测量（1 条）' : 'Published observations (1)', { exact: true }));
      await sheet.getByText(/Gemini 4 Hydrogen.*default.*xhigh.*73\.62/).waitFor();
      await activate(sheet.getByText(zh ? /^复核节点 CLI/ : /^Models and reasoning efforts in the review node/));
      await sheet.getByText(zh ? /gemini-4-hydrogen.*仅有发布标签/ : /gemini-4-hydrogen.*published label only/).waitFor();
      await activate(coverage);
      assert.equal(await row.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
      if (viewport.width < 500) {
        const [typeBox, tierBox] = await Promise.all([
          sheet.getByLabel(zh ? '预览执行者类型' : 'Preview Executor type').boundingBox(),
          sheet.getByRole('button', { name: zh ? /^预览任务档位/ : /^Preview task tier/ }).boundingBox(),
        ]);
        assert.ok(tierBox.y >= typeBox.y + typeBox.height);
      }
      assert.deepEqual(previews[0], ['subdirection', 'terra']);
      assert.match(await row.ariaSnapshot(), /Codex[\s\S]*medium[\s\S]*flex/);
      assert.match(await sheet.ariaSnapshot(), zh ? /combobox "预览执行者类型"/ : /combobox "Preview Executor type"/);
      await sheet.getByText(zh ? 'Agent Team 暂无这个场景的推荐。可以在这里为它设置配置。'
        : 'Agent Team has no current recommendation for this scene. You can set a profile here.').waitFor();
      const computer = sheet.getByRole('listitem').filter({ hasText: zh ? '电脑自动化' : 'Computer automation' });
      await computer.getByText(zh ? /ModelDial 缺少可按模型和推理档比较/
        : /ModelDial has insufficient desktop automation evidence/).waitFor();
      await activate(row.locator('summary'));
      await row.getByRole('button', { name: /^gemini-4-neon-xhigh/ }).waitFor();
      await row.getByText(zh ? /C3 未收尾/ : /C3 run unfinalized/).waitFor();
      await row.getByText(/DeepSeek-V4\.1-Flash-1214.*62\.70.*75/).waitFor();
      await row.getByText(/^google-vertex\/gemini-4-neon/).waitFor();
      assert.equal(await row.getByRole('button', { name: /^(DeepSeek-V4|google-vertex\/)/ }).count(), 0);
      await activate(row.locator('summary'));
      assert.equal(await computer.locator('summary').count(), 0);
      assert.equal(await computer.getByRole('button', { name: zh ? '修改电脑自动化' : 'Edit Computer automation' }).count(), 1);
      await sheet.getByLabel(zh ? '预览执行者类型' : 'Preview Executor type').selectOption('executor');
      const tier = sheet.getByRole('button', { name: zh ? /^预览任务档位/ : /^Preview task tier/ });
      await activate(tier);
      const tierPicker = page.locator('#picker-dialog');
      assert.equal(await tierPicker.getByRole('button', { name: 'Terra', exact: true }).getAttribute('aria-current'), 'true');
      if (mobile) await tierPicker.getByRole('button', { name: 'Luna', exact: true }).tap();
      else {
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('Enter');
      }
      await row.getByText('inherited-model', { exact: true }).waitFor();
      assert.deepEqual(previews.at(-1), ['executor', 'luna']);
      await activate(edit);
      const heading = sheet.getByRole('heading', { name: zh ? '修改' + sceneLabel : 'Edit ' + sceneLabel });
      assert.equal(await heading.evaluate((element) => element === document.activeElement), true);
      assert.equal(await sheet.locator('fieldset').first().evaluate((element) => getComputedStyle(element).borderTopWidth), '0px');
      if (mobile) {
        for (const name of zh ? ['保存', '取消'] : ['Save', 'Cancel']) {
          const box = await sheet.getByRole('button', { name, exact: true }).boundingBox();
          assert.ok(box.y >= 0 && box.y + box.height <= viewport.height);
        }
      }
      await profile('CLI').selectOption('traex');
      await profile(zh ? '模型' : 'Model').fill('discarded');
      await activate(sheet.getByRole('button', { name: zh ? '取消' : 'Cancel', exact: true }));
      assert.equal(await edit.evaluate((element) => element === document.activeElement), true);
      assert.equal(writes.length, 0);
      await activate(edit);
      await profile('CLI').selectOption('traex');
      await profile(zh ? '模型' : 'Model').fill('saved-scene-model');
      const submit = sheet.getByRole('button', { name: zh ? '保存' : 'Save', exact: true });
      if (!mobile) {
        conflict = true;
        await activate(submit);
        await sheet.getByRole('alert').getByText(/changed after you opened/).waitFor();
        assert.equal(await profile('Model').inputValue(), 'saved-scene-model');
        assert.equal(await submit.isDisabled(), true);
        await activate(sheet.getByRole('button', { name: 'Reload settings' }));
        await row.getByText('inherited-model', { exact: true }).waitFor();
        await activate(edit);
        await profile('CLI').selectOption('traex');
        await profile('Model').fill('saved-scene-model');
      }
      await activate(submit);
      await row.getByText('saved-scene-model', { exact: true }).waitFor();
      assert.deepEqual(writes[0], { ...original, scenes: { ...original.scenes,
        [scenario]: { default: { cli: 'traex', model: 'saved-scene-model' } } } });
      await page.reload();
      await open();
      await row.getByText('saved-scene-model', { exact: true }).waitFor();
      await activate(edit);
      await activate(sheet.getByRole('button', { name: zh ? '清除此类型的设置' : 'Clear settings for this type' }));
      await activate(submit);
      await row.getByText('inherited-model', { exact: true }).waitFor();
      assert.deepEqual(writes[1], original);
      await activate(row.locator('summary'));
      const suggestion = row.getByRole('button', { name: /^gemini-4-neon-high/ });
      await activate(suggestion);
      const pickedTier = sheet.getByRole('group', { name: 'Terra', exact: true });
      assert.equal(await pickedTier.getByLabel('CLI', { exact: true }).inputValue(), 'antigravity');
      assert.equal(await pickedTier.getByLabel(zh ? '模型' : 'Model', { exact: true }).inputValue(), candidate.model);
      assert.equal(writes.length, 2);
      await activate(submit);
      await sheet.getByRole('status').filter({ hasText: zh ? '配置已保存。' : 'Settings saved.' }).waitFor();
      assert.deepEqual(writes[2], { ...original, roles: { ...original.roles, subdirection: {
        scenes: { [scenario]: { tiers: { terra: candidate } } },
      } } });
      if (!mobile) {
        hasCatalog = false;
        await page.reload();
        await open();
        await sheet.getByText(/Agent Team presets are unavailable/).waitFor();
        const savedScene = sheet.getByRole('listitem').filter({ hasText: custom });
        await savedScene.getByText('saved-custom-model').waitFor();
        await activate(savedScene.getByRole('button', { name: 'Edit ' + custom }));
        assert.equal(await profile('Model').inputValue(), 'saved-custom-model');
        await activate(sheet.getByRole('button', { name: 'Cancel', exact: true }));
        const legacyTiers = { terra: { cli: 'codex', model: 'legacy-tier-model', speed: 'flex' } };
        settings = { revision: settings.revision + 1,
          defaults: { cli: 'codex', model: 'legacy-model', effort: 'medium', speed: 'fast', tiers: legacyTiers } };
        await page.reload();
        await open();
        await sheet.getByText('legacy-model', { exact: true }).waitFor();
        await activate(sheet.getByRole('button', { name: 'Edit Direction default · no scene' }));
        await profile('Model').fill('new-base-model');
        await activate(submit);
        await sheet.getByText('new-base-model', { exact: true }).waitFor();
        assert.deepEqual(writes.at(-1), { default: { cli: 'codex', model: 'new-base-model', effort: 'medium', speed: 'fast' },
          tiers: legacyTiers });
      }
    } finally { await page.close(); }
  }
});

test('Executor entries share the Owner and execution machine choices on desktop and mobile', {
  skip: !playwright, timeout: 45_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const directionNode = (id, name, key, title = 'Shared title') => {
    const direction = randomUUID();
    const pane = { key, session: '$2', window: '@3', pane: '%3', direction, directionExpert: true };
    const owner = { id: 'owner-' + id, title, direction, kind: 'claude', expert: true, chat: true, state: 'idle', pane };
    return { id, name, state: 'online', snapshotAvailable: true, directionSubdirectionCreation: true,
      hostedSubdirectionCreation: true, sidebar: { launchProfiles: true },
      agents: [owner], sessions: [{ id: pane.session, title, pane, windows: [] }] };
  };
  const executorNode = (id, name, sessions = []) => ({
    id, name, state: 'online', snapshotAvailable: true, hostedSubdirectionCreation: true,
    sidebar: { launchProfiles: true }, agents: [], sessions,
  });
  const ownerIdentity = ({ id, agents: [owner] }) => ({
    node: id, session: owner.pane.session, direction: owner.direction, agent: owner.id, pane: owner.pane.key,
  });
  for (const mobile of [false, true]) {
    const local = directionNode('local', 'Home machine', '1.2.3.4');
    const peer = directionNode('peer', 'Other Owner machine', '3.2.3.4');
    const empty = executorNode('empty', 'Empty execution machine');
    const shell = executorNode('shell', 'Shell execution machine', [{
      id: '$4', title: 'An ordinary session', pane: { key: '8.4.5.6', session: '$4', window: '@5', pane: '%5' }, windows: [],
    }]);
    const offline = { ...directionNode('offline', 'Offline machine', '4.2.3.4', 'Offline direction'), state: 'offline' };
    const stale = { ...executorNode('stale', 'Stale machine'), catalogStale: true };
    const unsupported = { ...executorNode('old', 'Older machine'), hostedSubdirectionCreation: false };
    const old = directionNode('legacy', 'Legacy Owner machine', '5.2.3.4', 'Legacy direction');
    old.agents = [];
    old.directionSubdirectionCreation = old.hostedSubdirectionCreation = false;
    old.sidebar = { directionLaunch: true };
    const nodes = [local, peer, empty, shell, offline, stale, unsupported, old];
    const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      serviceWorkers: 'block', hasTouch: mobile, isMobile: mobile });
    page.setDefaultTimeout(5500);
    const catalogs = [];
    const requests = [];
    const legacyRequests = [];
    const directionAssignments = [];
    await page.route('**/api/**', (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/api/session') return route.continue();
      if (url.pathname === '/api/workspace') return route.fulfill({ json: { nodes, sharedTasks: true, directionAssignments } });
      if (url.pathname === '/api/agent-launch-options') {
        const id = url.searchParams.get('node');
        catalogs.push([id, url.searchParams.get('target')]);
        return route.fulfill({ json: { providers: [{ id: 'claude', name: id === shell.id ? 'Shell CLI' : 'Claude Code',
          controls: [], models: [], managed: true }] } });
      }
      if (url.pathname === '/api/agents') {
        legacyRequests.push(request.postDataJSON());
        return route.fulfill({ status: 201, json: {} });
      }
      if (url.pathname === '/api/subdirections') {
        const payload = request.postDataJSON();
        requests.push(payload);
        const host = nodes.find(({ id }) => id === payload.node);
        const hosted = host.id !== payload.owner.node;
        const index = requests.length + 10;
        const pane = { key: '8.9.' + index + '.7', session: hosted ? '$8' : payload.owner.session,
          window: '@' + index, pane: '%' + index, direction: payload.owner.direction, directionSubowner: true,
          ...(hosted && { directionHostOwner: payload.owner.node }) };
        host.agents.push({ id: 'created-' + index, title: payload.name, direction: payload.owner.direction,
          kind: 'claude', state: 'idle', chat: true, thread: randomUUID(), pane });
        if (hosted && !host.sessions.some(({ id }) => id === pane.session)) {
          host.sessions.push({ id: pane.session, title: 'Executor session', pane, windows: [] });
        }
        return route.fulfill({ status: 201, json: { pane } });
      }
      return route.fulfill({ json: { messages: [] } });
    });
    const act = (element) => mobile ? element.tap() : element.click();
    const sheet = page.locator('#sheet-body');
    const picker = page.locator('#picker-options');
    const add = () => act(sheet.getByRole('button', { name: 'Add Executor', exact: true }));
    const row = (title) => page.locator('#groups .record-row').filter({ has: page.getByText(title, { exact: true }) });
    const ownerRow = (node) => row(node.agents[0].title).filter({ has: page.locator('.agent-meta').filter({ hasText: node.name }) });
    async function fromCreateMenu() {
      await act(page.locator('#new-agent'));
      await act(sheet.getByRole('button', { name: 'Executor', exact: true }));
      assert.equal(await sheet.getByRole('button', { name: /^(Execution machine|Machine)( · |$)/ }).count(), 0);
      await act(sheet.getByRole('button', { name: /^(To Owner · |To Owner$)/ }));
    }
    async function submit(name) {
      await sheet.getByRole('textbox', { name: 'Executor name', exact: true }).fill(name);
      await add();
      await page.locator('#detail-name').getByText(name, { exact: true }).waitFor();
    }
    try {
      await page.goto(origin + '/agents');
      await fromCreateMenu();
      assert.deepEqual(await picker.locator('.choice').allTextContents(),
        ['Shared title · Home machine', 'Shared title · Other Owner machine', 'Legacy direction']);
      await act(picker.getByRole('button', { name: 'Shared title · Other Owner machine', exact: true }));
      await add();
      await sheet.getByText('To Owner · Shared title · Other Owner machine', { exact: true }).waitFor();
      await act(sheet.getByRole('button', { name: 'Execution machine · Other Owner machine', exact: true }));
      assert.deepEqual(await picker.locator('.choice').allTextContents(),
        ['Home machine', 'Other Owner machine', 'Empty execution machine', 'Shell execution machine']);
      await act(picker.getByRole('button', { name: 'Shell execution machine', exact: true }));
      await sheet.getByText(/Shell CLI/).waitFor();
      await submit('Hosted through create');
      assert.deepEqual(catalogs.slice(0, 2), [[peer.id, 'executor'], [shell.id, 'executor']]);
      assert.deepEqual(requests[0].owner, ownerIdentity(peer));
      assert.equal(requests[0].node, shell.id);
      assert.match(requests[0].requestId, /^[0-9a-f-]{36}$/);
      const child = row('Hosted through create');
      assert.match(await child.evaluate((el) =>
        el.closest('.direction-branch')?.previousElementSibling?.querySelector('.record-open .agent-meta')?.textContent),
      /Other Owner machine/);

      const [transferred] = shell.agents;
      directionAssignments.push({ executorNode: shell.id, executorThread: transferred.thread, executorDirection: transferred.direction,
        ownerNode: local.id, ownerDirection: local.agents[0].direction });
      await page.reload();
      await page.locator('#detail-name').getByText('Hosted through create', { exact: true }).waitFor();
      if (!mobile) {
        await act(page.locator('#new-agent'));
        await act(sheet.getByRole('button', { name: 'Executor', exact: true }));
        await sheet.getByRole('button', { name: 'To Owner · Shared title · Home machine', exact: true }).waitFor();
        await page.keyboard.press('Escape');
      }
      const switcher = page.getByRole('button', { name: 'Switch conversation in Shared title', exact: true });
      await act(switcher);
      await add();
      await act(sheet.getByRole('button', { name: 'Execution machine · Shell execution machine', exact: true }));
      await act(picker.getByRole('button', { name: 'Empty execution machine', exact: true }));
      await submit('Hosted through switcher');
      assert.deepEqual(requests[1].owner, ownerIdentity(local));
      assert.equal(requests[1].node, empty.id);

      if (mobile) {
        await page.goto(origin + '/agents');
        const target = ownerRow(local).locator('.record-open');
        await target.dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true });
        await sheet.getByRole('button', { name: 'Add Executor', exact: true }).waitFor();
        await target.dispatchEvent('pointerup', { pointerType: 'touch', isPrimary: true });
      }
      else await ownerRow(local).locator('.record-open').click({ button: 'right' });
      await add();
      await sheet.getByRole('button', { name: 'Execution machine · Home machine', exact: true }).waitFor();
      await submit('Local through Owner');
      assert.deepEqual(requests[2].owner, ownerIdentity(local));
      assert.equal(requests[2].node, local.id);
      assert.match(requests[2].requestId, /^[0-9a-f-]{36}$/);

      if (mobile) await page.goto(origin + '/agents');
      await fromCreateMenu();
      await act(picker.getByRole('button', { name: 'Legacy direction', exact: true }));
      const legacy = page.waitForResponse('**/api/agents');
      await add();
      await legacy;
      assert.equal(legacyRequests.length, 1);
      const { requestId: legacyRequestId, ...legacyRequest } = legacyRequests[0];
      assert.match(legacyRequestId, /^[0-9a-f-]{36}$/);
      assert.deepEqual(legacyRequest, { node: old.id, session: '$2', pane: '5.2.3.4', role: 'subagent' });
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
      await sessionActions(page).getByRole('button', { name: 'Enable input' }).click();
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
    await previewActions(page).getByRole('button', { name: 'Enable input' }).click();
    await previewActions(page).getByRole('button', { name: 'Release input' }).waitFor();
    await page.locator('#link-panel .terminal-initial').waitFor({ state: 'detached' });
    await page.locator('#link-panel .xterm-helper-textarea').focus();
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
      await toolbar.getByRole('button', { name: 'Enable input' }).waitFor();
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
      await click(toolbar.getByRole('button', { name: 'Enable input' }));
      await received.take.promise;
      await checkAlignment();
      send({ writable: true, control: 'holder' });
      await toolbar.getByRole('button', { name: 'Release input' }).waitFor();
      await checkAlignment();
      await click(toolbar.getByRole('button', { name: 'Release input' }));
      await received.release.promise;
      await checkAlignment();
      send({ writable: false, control: 'other' });
      await toolbar.getByRole('button', { name: 'Take control' }).waitFor();
      await checkAlignment();
      assert.equal(await dot.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(180, 109, 25)');
    } finally { await page.close(); }
  }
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
    await terminal.locator('[data-terminal-form] input').fill(text);
    await terminal.getByRole('button', { name: 'Send', exact: true }).click();
  };
  try {
    await control(phone, 'Enable input').waitFor();
    assert.equal(await control(phone, 'Enable input').evaluate((button) => button.style.getPropertyValue('--state-color')), '');
    const screen = phone.locator('.terminal-screen');
    await settleTerminalLayout(screen.page());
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
    assert.equal(await admitted.promise, 'old write\r');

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
  const desktop = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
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
  const enable = (terminal) => terminal.getByRole('button', { name: 'Enable input' });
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
    await key(primary, 'Shift').tap();
    await textarea.press('a');
    await key(primary, 'Ctrl').tap();
    await textarea.press('ArrowLeft');
    await textarea.press('ArrowLeft');
    want.push('\x1b\x1b', '\x1b[Z', '\x1b[1;6B', '\x13', 'A', '\x1b[1;5D', '\x1b[D');
    await key(primary, 'Shift').tap();
    await textarea.focus();
    await phone.keyboard.insertText('g');
    await key(primary, 'Alt').tap();
    await textarea.press('Delete');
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
    await start('Alt');
    await sendTouch('touchEnd');
    assert.equal(await key(primary, 'Alt').getAttribute('aria-pressed'), 'false');
    await textarea.press('ArrowDown');
    await textarea.press('Alt+ArrowRight');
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
  const typed = Promise.withResolvers();
  await page.routeWebSocket('**/api/terminal?*', (socket) => {
    socket.onMessage((message) => {
      const packet = JSON.parse(message);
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
    socket.send(JSON.stringify({ initial: '', cols: 80, rows: 24, writable: false }));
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
    await page.getByRole('button', { name: 'Enable input' }).click();
    await page.locator('#link-panel .terminal-screen').getByText('Probe rendered', { exact: true }).waitFor();
    await page.locator('#link-panel .terminal-screen .xterm-helper-textarea').press('x');
    await typed.promise;
    assert.deepEqual(input, ['x']);
  } finally { await page.close(); }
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

function settleTerminalLayout(page) {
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
    await sessionActions(page).getByRole('button', { name: 'Enable input' }).click();
    const screen = page.locator('#term-screen');
    const waitForRepaint = (count) => page.waitForFunction((label) => {
      const buffer = window.testTerminal?.buffer.active;
      return buffer?.getLine(buffer.baseY)?.translateToString(true) === label;
    }, 'Repaint ' + count);
    await waitForRepaint(1);
    await page.waitForFunction(() => !document.querySelector('#term-screen').hasAttribute('data-resize-pending'));
    await settleTerminalLayout(page);
    terminalSocket.send(JSON.stringify({ data: base64('\x1b[2J\x1b[H' + output.join('\r\n') + '\r\nHistory ready') }));
    await page.waitForFunction(() => {
      const buffer = window.testTerminal.buffer.active;
      return buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true) === 'History ready';
    });
    await settleTerminalLayout(page);
    await screen.hover();
    await page.mouse.wheel(0, -120);
    const anchor = await t.waitFor(async () => {
      await page.evaluate(() => {
        const terminal = window.testTerminal;
        terminal.scrollToLine(Math.floor(terminal.buffer.active.baseY / 2));
      });
      await settleTerminalLayout(page);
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
      await page.waitForFunction(() => window.testTerminal?.buffer.active.baseY > 170);
      await screen.evaluate(() => window.testTerminal.scrollToLine(60));
      await settleTerminalLayout(page);
      const anchor = await screen.evaluate(lastVisibleTerminalRow);
      assert.match(anchor, /^Terminal history \d{3}$/);
      for (const change of [
        () => page.setViewportSize({ width, height: 540 }),
        () => page.setViewportSize({ width, height: 740 }),
        async () => {
          await actions.getByRole('button', { name: 'Enable input' }).click();
          await actions.getByRole('button', { name: 'Release input' }).waitFor();
        },
        async () => {
          await actions.getByRole('button', { name: 'Release input' }).click();
          await actions.getByRole('button', { name: 'Enable input' }).waitFor();
        },
      ]) {
        await change();
        await settleTerminalLayout(page);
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
        await settleTerminalLayout(page);
        assert.ok(await screen.evaluate((element) => element.clientHeight) < initialHeight);
        await t.waitFor(async () => assert.equal(await screen.evaluate(lastVisibleTerminalRow), anchor), { timeout: 3000, interval: 25 });
        await keyboard(0);
        await settleTerminalLayout(page);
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
      await settleTerminalLayout(page);
      await page.setViewportSize({ width, height: 620 });
      await settleTerminalLayout(page);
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
      await settleTerminalLayout(page);
      assert.equal(await screen.evaluate(lastVisibleTerminalRow), alternateRow);
      assert.deepEqual(sent, ['take', 'release']);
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

  await actions.getByRole('button', { name: 'Enable input' }).click();
  await actions.getByRole('button', { name: 'Release input' }).waitFor();
  await tmux('send-keys', '-t', pane.pane, 'mouse', 'Enter');
  await page.waitForFunction(() => window.testTerminal.modes.mouseTrackingMode === 'vt200');
  const zoom = await page.context().newCDPSession(page);
  await zoom.send('Emulation.setDeviceMetricsOverride', { width: 1248, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await settleTerminalLayout(page);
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
  await mobile.actions.getByRole('button', { name: 'Enable input' }).tap();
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
  const shell = 'stty -echo; while :; do printf "\\033[2J\\033[H%s\\r\\n%s\\033[3;6H" "$1" "$(stty size)";'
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
    nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, sessions: [session], agents: [agent] }],
  } }));
  const geometry = async (pane = first) =>
    (await tmux('display-message', '-p', '-t', pane.pane, '#{pane_width} #{pane_height}')).split(' ').map(Number);
  const webGeometry = () => page.evaluate(() => [window.testTerminal.cols, window.testTerminal.rows]);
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
    await actions.getByRole('button', { name: 'Enable input' }).waitFor();
  };
  const enable = () => actions.getByRole('button', { name: 'Enable input' }).click();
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
  const narrow = await geometry();
  assert.deepEqual(await webGeometry(), narrow);
  const enterFullScreen = actions.getByRole('button', { name: 'Full screen', exact: true });
  await enterFullScreen.click();
  await page.waitForFunction((cols) => window.testTerminal.cols > cols, narrow[0]);
  await waitForFit();
  assert.deepEqual(await page.locator('#link-panel').boundingBox(), { x: 0, y: 0, width: 1560, height: 900 });
  const fullscreenCols = await page.evaluate(() => window.testTerminal.cols);
  await actions.getByRole('button', { name: 'Exit full screen' }).click();
  await page.waitForFunction((cols) => window.testTerminal.cols < cols, fullscreenCols);
  await waitForFit();
  await t.waitFor(async () => assert.deepEqual(await webGeometry(), await geometry()));
  assert.equal(await tmux('show-options', '-wqv', '-t', first.window, 'window-size'), '');
  await terminal.locator('[data-terminal-form] input').fill('history');
  await terminal.locator('[data-terminal-form] button[type="submit"]').click();
  await page.waitForFunction(() => window.testTerminal.buffer.active.baseY > 75);
  await page.evaluate(() => window.testTerminal.scrollToLine(25));
  const anchor = await screen.evaluate(lastVisibleTerminalRow);
  assert.match(anchor, /^History line \d{3}$/);
  await drag(-270);
  await page.waitForFunction((cols) => window.testTerminal.cols > cols, narrow[0]);
  await waitForFit();
  const wide = await geometry();
  await settleTerminalLayout(page);
  assert.equal(await screen.evaluate(lastVisibleTerminalRow), anchor);
  assert.deepEqual(await webGeometry(), wide);
  assert.ok(wide[0] > narrow[0]);
  await page.setViewportSize({ width: 390, height: 710 });
  await page.waitForFunction((cols) => window.testTerminal.cols < cols, wide[0]);
  await waitForFit();
  const phone = await geometry();
  await settleTerminalLayout(page);
  assert.equal(await screen.evaluate(lastVisibleTerminalRow), anchor);
  assert.deepEqual(await webGeometry(), phone);
  assert.ok(phone[0] < wide[0] && phone[1] < wide[1]);
  await page.evaluate(() => window.testTerminal.scrollToBottom());
  await terminal.locator('[data-terminal-form] button[type="submit"]').click();
  await checkScreen('First pane', phone[1] + ' ' + phone[0]);

  await actions.getByRole('button', { name: 'Release input' }).click();
  await actions.getByRole('button', { name: 'Enable input' }).waitFor();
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
  await t.waitFor(async () => assert.deepEqual(await webGeometry(), await geometry(second)), { timeout: 5000, interval: 50 });
  assert.equal(await tmux('show-options', '-wqv', '-t', second.window, 'window-size'), 'smallest');

  await tmux('select-window', '-t', second.window);
  const external = spawn('tmux', ['-S', socket, '-C', 'attach-session', '-t', first.session], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  const exited = once(external, 'exit');
  try {
    external.stdin.write('refresh-client -C 110x31\n');
    await terminal.getByText(/already open on another client/i).waitFor();
    assert.deepEqual(await geometry(second), [110, 31]);
  } finally {
    external.stdin.end();
    await exited;
  }
  await terminal.getByRole('button', { name: /Retry/i }).click();
  await waitForFit();
  assert.deepEqual(await webGeometry(), await geometry(second));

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
      const terminal = header.getByRole('button', { name: 'Side terminal', exact: true });
      await terminal.waitFor();
      await menu.click();
      const overflowTerminal = page.locator('#overlay').getByRole('button', { name: 'Agent terminal', exact: true });
      await overflowTerminal.waitFor();
      await page.keyboard.press('Escape');
      await input.fill('Saved while initializing');
      await firstRead.promise;
      assert.equal(await send.isDisabled(), true);
      await page.locator('#chat-blocked-message').getByText(/Codex message input is unavailable/).waitFor();
      await input.press('Enter');
      assert.deepEqual(writes, []);
      await menu.click();
      await overflowTerminal.click();
      await dialog.waitFor();
      ready = true;
      await page.locator('#close-link-panel:visible, #back-link-panel:visible').click();
      await dialog.waitFor({ state: 'hidden' });
      await page.locator('#chat-blocked').waitFor({ state: 'hidden' });
      assert.equal(new URL(page.url()).pathname, chatPath);
      assert.equal(await menu.evaluate((button) => document.activeElement === button), true);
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
        await page.locator('#notification-title').getByText(/file preview had focus/).waitFor();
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
    await page.locator('#notification-title').getByText('Queue was not confirmed', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), 'Queue me once');

    turn = { ...turn, state: 'finished', offset: 11 };
    queueReady = false;
    await open();
    await page.locator('#send:enabled').waitFor();
    queueFailure = '';
    const toast = page.locator('#toast[data-issue]');
    await toast.getByText('Queue was not confirmed', { exact: true }).waitFor();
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
  const page = await browser.newPage({ serviceWorkers: 'block', isMobile: mobile, hasTouch: mobile,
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
  const error = page.locator('#notification-title');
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
    await nextTurn.waitFor();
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
    await previewActions(page).getByRole('button', { name: 'Enable input' }).click();
    await previewActions(page).getByRole('button', { name: 'Release input' }).waitFor();
    await terminal.locator('[data-key="Esc"]').click();
    assert.deepEqual(await inputStarted.promise, { watch: 1, data: '\x1b', bracketed: false, submit: false });
    await terminalDraft.fill('Unsent terminal text');
    if (mobile) await page.locator('#back-link-panel').click();
    await page.locator('#chat-input').fill('Send with queued permission');
    await page.locator('#send').click();
    if (mobile) {
      await error.filter({ hasText: /Terminal input is still finishing/ }).waitFor();
      assert.equal(await nextTurn.isVisible(), true);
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
    assert.deepEqual(delivered[0], { ...target, requestId: promptRequests[0].requestId,
      text: 'Send with queued permission', settings: { permission: 'plan' } });
    assert.deepEqual(promptRequests, Array(mobile ? 2 : 1).fill(delivered[0]));
    if (mobile) {
      await openAgentTerminal(page);
      await previewActions(page).getByRole('button', { name: 'Enable input' }).click();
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
    assert.equal(await nextTurn.isVisible(), true);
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
      return route.fulfill({ json: { ...selected, inputReady: state === 'idle', settingsReady: state === 'idle',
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
    state = 'idle';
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
    await page.locator('#notification-title').getByText(/Finish the draft/).waitFor();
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
      text: 'Send from Workbench', requestId: writes[0].requestId });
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
      instance_id: 'fixture-' + index, label: index ? 'Sibling conversation' : 'Tool owner',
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
      await open(page, 'Tool owner');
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
    await open(desktop, 'Tool owner');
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
    await open(desktop, 'Tool owner');
    await desktop.locator('#toggle-link-panel[data-tool-pending]').click();
    await screen(desktop).getByText('Password:', { exact: false }).waitFor();
    await phone.locator('#toggle-link-panel').tap();
    await toolPanel(phone).getByText(/already open on another client/i).waitFor();
    await desktop.locator('#close-link-panel').click();
    await desktop.locator('#link-panel').waitFor({ state: 'hidden' });
    await toolPanel(phone).getByRole('button', { name: /Retry/i }).tap();
    await screen(phone).getByText('Password:', { exact: false }).waitFor();
    await phone.locator('#link-panel #link-tabs .link-tab-close').tap();
    await toolPanel(phone).waitFor({ state: 'detached' });
    await phone.locator('#toggle-link-panel[data-tool-pending]').tap();
    await screen(phone).getByText('Password:', { exact: false }).waitFor();
    assert.equal(await toolPanel(phone).locator('.keys').isVisible(), false);
    await previewActions(phone).getByRole('button', { name: 'Enable input' }).tap();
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
      await actions.getByRole('button', { name: 'Enable input' }).waitFor();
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
      assert.equal(await choices.count(), 3);
      const currentChoice = choices.locator('[aria-current="true"]');
      assert.match(await currentChoice.innerText(), /1: Claude Code.*Fixture.*Idle/s);
      assert.doesNotMatch(await currentChoice.innerText(), /Current window/);
      const terminalChoice = choices.filter({ has: page.getByRole('button', { name: /3: Build shell.*Open terminal.*Fixture/ }) });
      await terminalChoice.waitFor();
      assert.equal(await terminalChoice.locator('.record-state').count(), 0);
      await click(choices.getByText('2: OpenCode', { exact: true }));
      await page.locator('#detail-name').getByText(opencode.title, { exact: true }).waitFor();
      const chatUrl = page.url();
      await click(switcher);
      await click(choices.getByText('3: Build shell', { exact: true }));
      const terminal = page.locator('#link-panel .side-terminal');
      await terminal.and(page.locator(`[data-target="local/${shell.key}"]`)).waitFor();
      assert.equal(await terminal.locator('.picker-button').count(), 0);
      assert.equal(await page.locator('#detail-session-pane').isVisible(), false);
      await previewActions(page).locator('[data-terminal-state]').getByText('Viewing', { exact: true }).waitFor();
      assert.deepEqual(watches, [['local', shell.key]]);
      assert.equal(control.includes('take'), false);
      await click(page.locator('#close-link-panel:visible, #back-link-panel:visible'));
      await terminal.waitFor({ state: 'hidden' });
      assert.equal(page.url(), chatUrl);
      assert.equal(await page.locator('#detail-name').innerText(), opencode.title);
      await page.goForward();
      await terminal.and(page.locator(`[data-target="local/${shell.key}"]`)).waitFor();
      await page.reload();
      await terminal.and(page.locator(`[data-target="local/${shell.key}"]`)).waitFor();
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }
});

test('the conversation switcher aligns Executor roles and shares Sidebar badges and live statuses', {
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
      assert.ok(executorIndent > ownerIndent);
      assert.equal(secondIndent, executorIndent);
      await page.keyboard.press('Escape');
      if (mobile) await act(page.locator('#back'));

      await act(sidebarRow(owner.title).locator('.direction-toggle'));
      const hostedRow = sidebarRow(hosted.title);
      await act(hostedRow.locator('.direction-toggle'));
      await sidebarRow(archived.title).getByRole('button', { name: /Archived Executor.*Terminated/ }).waitFor();
      const reviewerSidebar = sidebarRow(reviewer.title);
      await reviewerSidebar.getByText('Unsent', { exact: true }).waitFor();
      const confirmation = await reviewerSidebar.locator('.record-confirmation-count').textContent();
      const { rightGap: sidebarGap, ...sidebarLayout } = await itemLayout(hostedRow);
      assert.ok(sidebarGap > 0);
      assert.equal(sidebarLayout.dotColor, 'rgb(204, 136, 51)');
      const hostedDot = hostedRow.locator('.state-dot');
      const dotColor = () => hostedDot.evaluate((dot) => getComputedStyle(dot).backgroundColor);
      await page.emulateMedia({ colorScheme: 'light' });
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      assert.equal(await dotColor(), 'rgb(193, 132, 1)');
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
      assert.equal(await dotColor(), 'rgb(204, 136, 51)');
      await act(hostedRow.getByRole('button', { name: /Hosted Executor.*Working/ }));
      if (mobile) await act(switcher);
      else await switcher.press('Enter');
      const currentButton = page.getByRole('button', { name: /Hosted Executor.*Hosting machine.*Working/ });
      const current = sheet.locator('.record-row').filter({ has: currentButton }).getByRole('button');
      const blocked = sheet.getByRole('button', { name: /Transfer reviewer.*Blocked · Hook review/ });
      await current.waitFor();
      assert.equal(await current.getAttribute('aria-current'), 'true');
      const currentRow = sheet.locator('.record-row').filter({ has: currentButton });
      const { rightGap, ...switcherLayout } = await itemLayout(currentRow);
      assert.deepEqual(switcherLayout, sidebarLayout);
      assert.ok(Math.abs(rightGap - switcherLayout.actionPadding) <= 1);
      assert.equal(await sheet.locator('.item-menu, .team-toggle, .pin-grip').count(), 0);
      assert.equal(await currentRow.locator('.record-state').getAttribute('data-tooltip'), 'Working');
      assert.deepEqual(await menuIndent(), [executorIndent, executorIndent, executorIndent]);
      assert.doesNotMatch((await sheet.locator('.agent-meta').allTextContents()).join(' '), /\bDone\b/);
      assert.doesNotMatch(await sheet.innerText(), /Current conversation|Under Hosted Executor/);
      await blocked.getByText('Unsent', { exact: true }).waitFor();
      assert.match(await blocked.innerText(), /Hosting machine/);
      const confirmationBadge = blocked.locator('.record-confirmation-count');
      assert.equal(await confirmationBadge.textContent(), confirmation);
      assert.ok(await confirmationBadge.evaluate((badge) =>
        badge.getBoundingClientRect().right <= badge.parentElement.getBoundingClientRect().right + 1));
      const done = sheet.getByRole('button', { name: /Finished Executor.* Done/ });
      await done.waitFor();
      assert.equal(await done.getByText('Done', { exact: true }).count(), 1);
      assert.equal(await sheet.getByText(archived.title, { exact: true }).count(), 0);
      if (mobile) {
        const row = await done.boundingBox();
        assert.ok(row.width <= width && row.height >= 43);
      } else {
        await current.dispatchEvent('contextmenu', { button: 2 });
        await current.waitFor();
        assert.equal(await current.evaluate((row) => row === document.activeElement), true);
        await page.keyboard.press('End');
        assert.equal(await blocked.evaluate((row) => row === document.activeElement), true);
        await page.keyboard.press('Home');
        assert.equal(await current.evaluate((row) => row === document.activeElement), true);
        await page.keyboard.press('End');
      }
      remote = { ...remote, agents: [hosted, { ...reviewer, state: 'idle', blockedReason: undefined, confirmationCount: 3 }, finished] };
      const idle = sheet.getByRole('button', { name: /Transfer reviewer.*Idle/ });
      await idle.waitFor();
      await idle.getByText('3 to confirm', { exact: true }).waitFor();
      if (mobile) await act(idle);
      else {
        assert.equal(await idle.evaluate((row) => row === document.activeElement), true);
        await page.keyboard.press('Escape');
        assert.equal(await switcher.evaluate((trigger) => trigger === document.activeElement), true);
        await page.keyboard.press('Enter');
        await page.keyboard.press('End');
        await page.keyboard.press('Enter');
      }
      await page.locator('#detail-name').getByText(reviewer.title, { exact: true }).waitFor();
      const draft = page.locator('#chat-input');
      assert.equal(await draft.inputValue(), 'Draft for peer');
      await act(switcher);
      const currentReviewer = sheet.getByRole('button', { name: /Transfer reviewer.*Idle/ });
      await currentReviewer.locator('.record-unsent:not([hidden])').waitFor();
      await page.keyboard.press('Escape');
      await draft.fill('');
      await act(switcher);
      await idle.waitFor();
      await idle.getByText('Unsent', { exact: true }).waitFor({ state: 'hidden' });
      ownerMachine = { id: local.id, name: local.name, state: 'offline' };
      await page.locator('#sheet-title').filter({ hasText: /^Switch conversation in Hosting machine$/ })
        .waitFor({ state: 'attached' });
      await idle.waitFor();
      ownerMachine = local;
      remote = { ...remote, catalogStale: true };
      await sheet.getByRole('button', { name: /Transfer reviewer.*Snapshot delayed/ }).waitFor();
      remote = { id: 'peer', name: peer.name, state: 'offline', terminatedAgents: [archived] };
      await sheet.getByRole('button', { name: /Transfer reviewer/ }).waitFor({ state: 'hidden' });
      await switcher.waitFor({ state: 'hidden' });
      await groups.getByText('Offline', { exact: true }).waitFor();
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
      assert.equal(await page.locator('#settings-close').evaluate((control) => control === document.activeElement), true);
      assert.equal(await composer.inputValue(), 'Keep this keyboard draft');
      await page.keyboard.press('Escape');
      await settings.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement?.id === 'chat-input');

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
      await content.waitFor();
      assert.equal(await cards.count(), 1);
      assert.equal(await content.textContent(), body);
      assert.equal(await content.evaluate((node) => getComputedStyle(node).whiteSpace), 'pre-wrap');
      assert.equal(await content.locator('a, img').count(), 0);
      assert.equal(await page.locator('#messages .message.human').count(), 5);
      assert.match(await page.locator('#messages .chat-quote-excerpt').innerText(), /<hook_prompt/);
      await cards.first().locator('summary').click();
      const run = cards.first().locator('.hook-prompt-run code');
      assert.equal(await run.textContent(), runId);
      assert.equal(await run.evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getBoundingClientRect().right <= node.closest('article').getBoundingClientRect().right;
      }), true);
      await appendFile(filename, jsonl(prompt(wrap('Arrived during the turn'), hook)));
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
      agentSessionCreation: true, sidebar: { directionLaunch: true },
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
      const { width: menuWidth } = await menu.boundingBox();
      assert.ok(menuWidth >= 224 && menuWidth <= 250);
      await page.keyboard.press('Escape');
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

test('pending confirmations share the Agent subtitle with executor counts and keep pinned grips aligned', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const pins = [
    { id: 'autorun', title: 'CCMC·AutoRun', confirmationCount: 1 },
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
      assert.equal(await subtitle.textContent(), 'Owner · 2 executors · 1 to confirm');
      assert.equal(await second.locator('.agent-meta').textContent(), 'Owner · 2 executors');
      assert.equal(await page.locator('.record-row').filter({ hasText: unpinned.title })
        .locator('.agent-meta').textContent(), 'Owner · 2 to confirm');
      const marker = await count.boundingBox();
      const line = await subtitle.boundingBox();
      assert.ok(marker.y >= line.y && marker.y + marker.height <= line.y + line.height);
      assert.ok(await subtitle.evaluate((element) => element.scrollWidth <= element.clientWidth));
      assert.notEqual(await count.evaluate((element) => getComputedStyle(element).color),
        await subtitle.evaluate((element) => getComputedStyle(element).color));
      const arrow = await first.locator('.direction-toggle').boundingBox();
      const firstGrip = await first.locator('.pin-grip').boundingBox();
      const secondGrip = await second.locator('.pin-grip').boundingBox();
      assert.ok(marker.x + marker.width <= arrow.x && arrow.x + arrow.width <= firstGrip.x);
      assert.equal(firstGrip.x, secondGrip.x);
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
      await page.locator('#groups .group-count').filter({ hasText: 'Snapshot delayed' }).waitFor();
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

test('machine headings count visible Agent rows and keep Session counts and connection labels', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = (n, title, state) => ({ id: 'agent-' + n, thread: 'thread-' + n, title, state, kind: 'codex',
    pane: { key: '1.2.' + n + '.4', pane: '%' + n, session: '$1', window: '@' + n } });
  const owner = { ...agent(1, 'Pinned owner', 'idle'), expert: true, direction: 'release' };
  const worker = { ...agent(2, 'Pinned owner executor', 'working'), direction: 'release' };
  const ordinary = agent(3, 'Ordinary agent', 'done');
  const other = { id: '$2', title: 'Other session', windows: [] };
  const sessions = [{ id: '$1', title: 'Release', windows: [] }, other];
  const sidebar = { agentRows: [{ group: 'Release' },
    { id: owner.id, team: { direction: true, workers: 1, blocked: 0, done: 0 } }, { id: worker.id, worker: { direction: true } },
    { group: 'Other' }, { id: ordinary.id }] };
  for (const shared of [false, true]) {
    const page = await browser.newPage({ serviceWorkers: 'block' });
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
          agents: [owner, worker, ordinary], pinnedAgents: [owner], sidebar: { agentRows: rows }, sessions,
        }] } });
      });
      await page.goto(origin + '/agents');
      if (shared) {
        await page.getByRole('button', { name: 'View options', exact: true }).click();
        await page.getByRole('group', { name: 'Tree layout', exact: true })
          .getByText('Separate tree for each machine', { exact: true }).click();
      }
      const group = page.locator('#groups > .group');
      const count = group.locator('.group-count');
      const pin = group.locator('.pinned-records');
      const expectCount = async (number) => {
        await count.filter({ hasText: number === 1 ? '1 Agent' : number + ' Agents' }).waitFor({ timeout: 3500 });
        assert.equal(await group.locator('.record-row').count(), number);
      };
      await expectCount(2);
      assert.equal(await pin.locator('.record-row').count(), 1);
      await pin.locator('.record-row').first().hover();
      await pin.locator('.direction-toggle').click();
      await expectCount(3);
      assert.equal(await pin.locator('.record-row').count(), 2);
      await page.getByRole('button', { name: 'Filters', exact: true }).click();
      await page.getByRole('group', { name: 'Agent states' }).getByRole('button', { name: /^Done,/ }).click();
      await expectCount(1);
      catalogStale = true;
      await page.reload();
      await count.filter({ hasText: 'Snapshot delayed' }).waitFor();
      state = 'offline';
      catalogStale = false;
      await page.reload();
      await count.filter({ hasText: 'Offline' }).waitFor();
      state = 'online';
      await page.goto(origin + '/sessions');
      await count.filter({ hasText: '2 Sessions' }).waitFor();
    } finally { await page.close(); }
  }
});

test('Agents show and filter unsent input across pinned and collapsed conversations', {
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
      assert.equal(await row(worker.title).count(), 0);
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

test('Owner count survives pinned remote Executors on desktop and mobile', {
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
      assert.match(await row.innerText(), /2 executors/);
      assert.equal(await row.locator('.direction-toggle').count(), count === 2 ? 0 : 1);
      if (count < 2) {
        await row.locator('.direction-toggle').click();
        assert.equal(await page.locator('#groups .direction-branch .record-row').count(), 2 - count);
        await row.locator('.direction-toggle').click();
      }
    }
    const ownerRow = page.locator('#groups .record-row').filter({ hasText: owner.title });
    await ownerRow.locator('.direction-toggle').click();
    const first = () => page.locator('#groups .record-row').filter({ hasText: 'First' });
    await first().locator('.item-menu').click();
    await page.getByRole('button', { name: 'Pin', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#groups .pinned-records')?.textContent.includes('First'));
    assert.match(await ownerRow.innerText(), /2 executors/);
    await page.reload();
    await page.locator('#groups .pinned-records').getByText('First', { exact: true }).waitFor();
    assert.match(await ownerRow.innerText(), /2 executors/);
    await first().locator('.item-menu').click();
    await page.getByRole('button', { name: 'Unpin', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('#groups .pinned-records')?.textContent.includes('First'));
    await page.reload();
    await ownerRow.waitFor();
    assert.match(await ownerRow.innerText(), /2 executors/);
    assert.deepEqual(pins, []);
    await page.close();
  }
});

test('shared Tasks presents one Agents tree and keeps a terminated remote Executor under its Owner', {
  skip: !playwright, timeout: 30_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(6500);
  t.after(() => page.close());
  const owner = { id: 'owner', title: 'Release direction', direction: 'release', expert: true, kind: 'codex',
    state: 'idle', pane: { key: '1.2.3.4', pane: '%4' } };
  const executor = { id: 'executor', thread: 'executor-thread', title: 'Remote verification', kind: 'codex', direction: 'peer',
    state: 'done', pane: { key: '1.2.3.4', pane: '%4' } };
  let terminated = false;
  let dismissed = false;
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.continue();
    if (pathname === '/api/direction-roster/dismiss') {
      assert.deepEqual(route.request().postDataJSON(), { node: 'peer', agent: executor.thread, terminatedAt: 5_000 });
      dismissed = true;
      return route.fulfill({ json: {} });
    }
    if (pathname === '/api/workspace') return route.fulfill({ json: {
      sharedTasks: true,
      directionAssignments: [{ ownerNode: 'local', ownerDirection: 'release', executorNode: 'peer',
        executorThread: executor.thread, active: !terminated }],
      nodes: [
        { id: 'local', name: 'Gateway', state: 'online', snapshotAvailable: true, agents: [owner] },
        { id: 'peer', name: 'Executor machine', state: 'online', snapshotAvailable: true,
          agents: terminated ? [] : [executor],
          dismissedTerminations: dismissed ? [{ id: executor.thread, at: 5_000 }] : [],
          terminatedAgents: terminated ? [{ ...executor, pane: undefined, terminatedAt: 5_000 }] : [] },
      ],
    } });
    return route.fulfill({ json: {} });
  });
  await page.goto(origin + '/agents');
  const tree = page.locator('#groups .direction-forest');
  await tree.getByText(owner.title, { exact: true }).waitFor();
  assert.equal(await page.locator('#groups .group-name').count(), 0);
  await tree.locator('.direction-toggle').click();
  await page.mouse.move(1, 1);
  const branch = tree.locator('.direction-branch');
  await branch.getByText(executor.title, { exact: true }).waitFor();
  assert.match(await branch.innerText(), /Executor machine/);
  const originalLeft = (await branch.locator('.agent-row').boundingBox()).x;
  assert.ok(originalLeft > (await tree.locator('.agent-row').first().boundingBox()).x);
  terminated = true;
  const ended = branch.locator('.record-row').filter({ hasText: executor.title });
  await ended.locator('[data-tooltip="Terminated"]').waitFor();
  assert.equal((await ended.locator('.agent-row').boundingBox()).x, originalLeft);
  assert.match(await ended.innerText(), /Executor machine/);
  await ended.getByText(executor.title, { exact: true }).click({ button: 'right' });
  await page.getByText('Dismiss record', { exact: true }).click();
  await ended.waitFor({ state: 'hidden' });
  assert.equal(dismissed, true);

  const viewOptions = page.getByRole('button', { name: 'View options', exact: true });
  await viewOptions.click();
  const layout = page.getByRole('group', { name: 'Tree layout', exact: true });
  await layout.getByText('Separate tree for each machine', { exact: true }).click();
  await page.locator('#groups .group-name').getByText('Executor machine', { exact: true }).waitFor();
  await page.reload();
  await page.locator('#groups .group-name').getByText('Executor machine', { exact: true }).waitFor();

  const filters = page.getByRole('button', { name: 'Filters', exact: true });
  await filters.click();
  const machines = page.getByRole('group', { name: 'Machines', exact: true });
  const peer = machines.getByRole('button', { name: 'Executor machine', exact: true });
  assert.equal(await peer.getAttribute('aria-pressed'), 'false');
  await machines.getByRole('button', { name: 'Gateway', exact: true }).click();
  assert.equal(await peer.getAttribute('aria-pressed'), 'false');
  await page.locator('#groups .group-name').getByText('Executor machine', { exact: true }).waitFor({ state: 'hidden' });
});

test('desktop and mobile Owner menus count ended records hidden by machine filters and refresh after dismissal', {
  skip: !playwright, timeout: 35_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const owner = { id: 'owner', title: 'Release Owner', direction: 'release', expert: true, kind: 'codex',
    state: 'idle', canClose: true, pane: { key: '1.2.3.4', pane: '%4' } };
  const local = { id: 'ended-local', title: 'Ended local', direction: owner.direction, kind: 'codex', terminatedAt: 5000 };
  const remote = { id: 'ended-peer', thread: 'ended-peer-thread', title: 'Ended peer', kind: 'codex', terminatedAt: 6000 };
  const working = { id: 'working', title: 'Working Executor', direction: owner.direction, kind: 'codex', state: 'working' };
  for (const mobile of [false, true]) {
    await t.test(mobile ? 'mobile sheet' : 'desktop context menu', async () => {
      const page = await browser.newPage({ serviceWorkers: 'block', isMobile: mobile, hasTouch: mobile,
        viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
      page.setDefaultTimeout(6500);
      const dismissed = new Set();
      let calls = 0;
      const dismissals = (item) => dismissed.has(item.id) ? [{ id: item.thread || item.id, at: item.terminatedAt }] : [];
      try {
        await page.route('**/api/**', (route) => {
          const { pathname } = new URL(route.request().url());
          if (pathname === '/api/session') return route.continue();
          if (pathname === '/api/direction-roster/dismiss-ended') {
            assert.deepEqual(route.request().postDataJSON(), { node: 'local', agent: owner.id });
            calls++;
            dismissed.add(local.id);
            if (mobile && calls === 1) return route.fulfill({ json: { dismissed: 1, skipped: 1 } });
            dismissed.add(remote.id);
            return route.fulfill({ json: { dismissed: mobile ? 1 : 2, skipped: 0 } });
          }
          if (pathname !== '/api/workspace') return route.fulfill({ json: {} });
          return route.fulfill({ json: { sharedTasks: true,
            directionAssignments: [{ ownerNode: 'local', ownerDirection: owner.direction,
              executorNode: 'peer', executorThread: remote.thread }],
            nodes: [
              { id: 'local', name: 'Gateway', state: 'online', snapshotAvailable: true, agents: [owner, working],
                terminatedAgents: [local], dismissedTerminations: dismissals(local),
                endedDirectionCounts: { [owner.id]: 2 - dismissed.size } },
              { id: 'peer', name: 'Peer', state: 'offline',
                terminatedAgents: [remote], dismissedTerminations: dismissals(remote) },
            ],
          } });
        });
        await page.goto(origin + '/agents');
        const tree = page.locator('#groups');
        const row = (item) => tree.getByText(item.title, { exact: true });
        const ownerRow = tree.locator('.record-row').filter({ hasText: owner.title });
        const overlay = page.locator('#overlay');
        const choose = overlay.getByText('Dismiss all ended records', { exact: true });
        const filters = page.getByRole('button', { name: 'Filters', exact: true });
        const gateway = page.getByRole('group', { name: 'Machines', exact: true }).getByRole('button', { name: 'Gateway', exact: true });
        const openMenu = () => mobile ? ownerRow.locator('.item-menu').tap() : row(owner).click({ button: 'right' });
        const click = (target) => mobile ? target.tap() : target.click();
        await ownerRow.locator('.direction-toggle').click();
        await row(remote).waitFor();
        await click(filters);
        await click(gateway);
        await row(remote).waitFor({ state: 'hidden' });
        await page.keyboard.press('Escape');

        await openMenu();
        await overlay.getByText('2 ended records', { exact: true }).waitFor();
        const menuRows = overlay.locator('.sheet-row');
        const menuLabels = await menuRows.locator('.choice').allTextContents();
        const dismissIndex = menuLabels.indexOf('Dismiss all ended records');
        assert.ok(dismissIndex > 0);
        assert.equal(menuLabels[dismissIndex + 1], 'Close Owner');
        const dismissAction = menuRows.nth(dismissIndex);
        assert.equal(await dismissAction.locator('svg.glyph use').getAttribute('href'), '#icon-dismiss-records');
        await click(choose);
        await row(local).waitFor({ state: 'hidden' });
        await row(working).waitFor();
        if (mobile) {
          await page.locator('#notification-title').getByText('Dismissed 1. Could not dismiss 1.', { exact: true }).waitFor();
          await openMenu();
          await overlay.getByText('1 ended record', { exact: true }).waitFor();
          const [response] = await Promise.all([page.waitForResponse('**/api/direction-roster/dismiss-ended'), click(choose)]);
          assert.ok(response.ok());
        }
        await page.reload();
        await click(filters);
        await click(gateway);
        await page.keyboard.press('Escape');
        await row(working).waitFor();
        assert.equal(await row(remote).count(), 0);
        await openMenu();
        assert.equal(await choose.count(), 0);
        assert.equal(calls, mobile ? 2 : 1);
      } finally { await page.close(); }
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
  const task = { id: 159, title: 'Archived provider task', revision: 6, state: 'done', owner, executor };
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
    await page.locator('#task-view').getByRole('link', { name: 'Open Executor Former Trae Executor' }).click();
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
  const executor = { title: 'Archived executor', thread: randomUUID(), node: 'local' };
  const task = { id: 72, title: 'Filter archive', revision: 1, state: 'done',
    owner: { name: 'Owner', direction: randomUUID() }, executor, history: [] };
  const initialMessages = [
    { id: 1, role: 'user', text: 'User message' },
    { id: 2, role: 'workbench', text: 'Report body', workbench: { kind: 'report', title: 'Executor' } },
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
      await page.locator('#kanban-task-dialog').getByRole('link', { name: /Archived executor/ }).click();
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
  local.request = (method, args) => ['open', 'read', 'resize', 'close', 'input'].includes(method) ? original(method, args) : {};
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
  await settleTerminalLayout(page);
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
  await settleTerminalLayout(page);
  await page.evaluate(() => window.testTerminal.scrollToLine(15));
  const anchor = await screen.evaluate(lastVisibleTerminalRow);
  assert.match(anchor, /^history-\d{3}$/);
  await page.setViewportSize({ width: 700, height: 390 });
  await page.waitForFunction((cols) => window.testTerminal.cols > cols, narrow);
  await settleTerminalLayout(page);
  await t.waitFor(async () => assert.equal(await screen.evaluate(lastVisibleTerminalRow), anchor), { timeout: 3000, interval: 25 });
  const wide = Number(await tmux('display-message', '-p', '-t', id, '#{pane_width}'));
  assert.ok(wide > narrow);
  const external = spawn('tmux', ['-S', socket, '-C', 'attach-session', '-t', pane.session], { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(external, 'exit');
  try {
    external.stdin.write('refresh-client -C 110x31\n');
    await terminal.getByText('This tmux Session is already open on another client. Close that view, then retry.', { exact: true }).waitFor();
    await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width}'), '110'), { timeout: 5000 });
    await page.setViewportSize({ width: 320, height: 530 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width}'), '110');
  } finally { external.stdin.end(); await exited; }
  await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', pane.session, '#{session_attached}'), '0'));
  await page.setViewportSize({ width: 390, height: 844 });
  await terminal.getByRole('button', { name: 'Retry terminal', exact: true }).tap();
  await waitForFittedTerminal(t, screen, tmux, id);
  const fitted = await tmux('display-message', '-p', '-t', id, '#{pane_width} #{pane_height}');
  await page.setViewportSize({ width: 160, height: 530 });
  await terminal.getByText(/The screen is too small/).waitFor();
  assert.equal(await page.evaluate(() => window.testTerminal.options.fontSize >= 13), true);
  assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width} #{pane_height}'), fitted);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => !document.querySelector('#term .terminal-width-hint:not([hidden])'));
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
  await previewActions(page).getByRole('button', { name: 'Enable input', exact: true }).tap();
  await page.waitForFunction(() => window.testTerminal.cols < 80 && window.testTerminal.options.fontSize >= 13.9);
  assert.ok(Number(await tmux('display-message', '-p', '-t', id, '#{pane_width}')) < 80);
  await tmux('send-keys', '-t', id, "i=0; while [ \"$i\" -lt 150 ]; do i=$((i + 1)); printf 'preview-%03d\\n' \"$i\"; done", 'Enter');
  await page.waitForFunction(() => window.testTerminal.buffer.active.baseY > 70);
  await screen.getByText('preview-150', { exact: true }).waitFor();
  await screen.locator('.terminal-initial').waitFor({ state: 'detached' });
  await settleTerminalLayout(page);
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
  await terminal.getByText(/This window is shared or split/).waitFor();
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
  await terminal.getByText(/This machine cannot safely fit this terminal/).waitFor();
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
  await settleTerminalLayout(page);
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
  const terminal = page.locator('#term');
  await terminal.getByText(/Another device controls input/).waitFor();
  socket.send(JSON.stringify({ control: 'busy' }));
  await terminal.getByText(/Input is being released by another device/).waitFor();
  socket.send(JSON.stringify({ control: null }));
  await terminal.getByText(/This machine cannot safely fit this terminal/).waitFor();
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
  const unavailable = page.getByText('Pan to view the screen. Enable input to scroll within the application.', { exact: true });
  for (let attempt = 0; attempt < 8 && !await unavailable.isVisible(); attempt++) {
    await swipe(3 + attempt);
    await settleTerminalLayout(page);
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
    await settleTerminalLayout(page);
    const box = await page.locator('#term-screen').boundingBox();
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2, id };
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    for (const distance of [25, 50, 75, 100]) {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, y: point.y + distance }] });
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  await swipe(1);
  await page.getByText('Pan to view the screen. Enable input to scroll within the application.', { exact: true }).waitFor();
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

test('exclusive mobile tmux view fits while read-only and restores on close', { skip: !playwright, timeout: 40_000 }, async (t) => {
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
  await desktop.getByText('This tmux Session is already open on another client. Close that view, then retry.', { exact: true }).waitFor();
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width}x#{pane_height}'), '100x35'), { timeout: 5000, interval: 50 });
  await desktop.getByRole('button', { name: 'Retry terminal', exact: true }).click();
  await desktop.getByRole('button', { name: 'Enable input', exact: true }).waitFor();
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: false, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.getByText('This tmux Session is already open on another client. Close that view, then retry.', { exact: true }).waitFor();
  await desktop.close();
  await t.waitFor(async () => assert.equal((await tmux('display-message', '-p', '-t', pane.session, '#{session_attached}')), '0'), { timeout: 5000, interval: 50 });
  await page.getByRole('button', { name: 'Retry terminal', exact: true }).tap();
  await page.waitForFunction(() => window.testTerminal?.cols < 80 && window.testTerminal.buffer.active.baseY > 60);
  await sessionActions(page).getByRole('button', { name: 'Enable input', exact: true }).waitFor();
  const screen = page.locator('#term-screen');
  const box = await screen.boundingBox();
  const touch = await page.context().newCDPSession(page);
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2, id: 1 };
  async function measureSwipe(touchId, label) {
    await waitForFittedTerminal(t, screen, tmux, id);
    await settleTerminalLayout(page);
    await page.waitForFunction(() => {
      const { buffer } = window.testTerminal;
      if (buffer.active.viewportY === buffer.active.baseY) return true;
      window.testTerminal.scrollToBottom();
    });
    await settleTerminalLayout(page);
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
  await page.getByText('Pan to view the screen. Enable input to scroll within the application.', { exact: true }).waitFor();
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

test('Mermaid preview tabs use the shared flowchart icon in full and compact layouts', { skip: !playwright, timeout: 30_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const agent = { id: 'diagram-fixture', title: 'Diagram fixture', kind: 'codex', state: 'idle', chat: true,
    thread: '01944000-1111-7777-aaaa-555555555555', pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2' } };
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1440, height: 850 }, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    await page.route('**/api/**', (route) => {
      switch (new URL(route.request().url()).pathname) {
        case '/api/session': return route.continue();
        case '/api/workspace': return route.fulfill({ json: { nodes: [{ id: 'local', name: 'Fixture', state: 'online', snapshotAvailable: true, agents: [agent] }] } });
        case '/api/history': return route.fulfill({ json: { messages: [{ id: 1, role: 'assistant', text: '```mermaid\nflowchart LR\n A --> B\n```' }], before: null } });
        default: return route.fulfill({ json: {} });
      }
    });
    try {
      await page.goto(origin + '/agents');
      await page.locator('#groups').getByText(agent.title, { exact: true }).click();
      const open = page.getByRole('button', { name: 'Preview diagram', exact: true });
      if (mobile) await open.tap(); else await open.click();
      const tab = page.locator('#link-tabs').getByRole('tab', { name: 'Mermaid diagram' });
      await tab.waitFor();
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
      assert.equal(await page.locator('.link-tab-options').getByRole('button', { name: 'Mermaid diagram', exact: true }).locator('use').getAttribute('href'), '#icon-grouped-sort');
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
      await actions.getByRole('button', { name: 'Enable input' }).click();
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
      await actions.getByRole('button', { name: 'Enable input' }).waitFor();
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
      await actions.getByRole('button', { name: 'Enable input' }).waitFor({ timeout: 8000 });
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
      await sessionActions(page).getByRole('button', { name: 'Enable input' }).waitFor();
      await page.waitForFunction(() => window.testTerminal.buffer.active.baseY > 60);
      await page.locator('#term-screen .terminal-initial').waitFor({ state: 'detached' });
      await settleTerminalLayout(page);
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
      await page.getByText('Pan to view the screen. Enable input to scroll within the application.', { exact: true }).waitFor();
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
      const viewing = await snapshot('Viewing');
      await actions.getByRole('button', { name: 'Enable input' }).click();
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
      const fullscreen = await snapshot('full screen', (size) => size.rows > ime.rows && size.usableWidth > controlling.usableWidth);
      await page.setViewportSize({ width: 780, height: 360 });
      await snapshot('landscape', (size) => size.cols > fullscreen.cols && size.rows < fullscreen.rows);
      await actions.getByRole('button', { name: 'Exit full screen', exact: true }).click();
      await page.setViewportSize({ width: 360, height: 780 });
      await snapshot('portrait restored', (size) => size.cols === controlling.cols && size.rows === controlling.rows);
      await actions.getByRole('button', { name: 'Release input' }).click();
      await actions.getByRole('button', { name: 'Enable input' }).waitFor();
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

test('a delayed initial resize offers the actual grid and old nodes remain readable', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 100, rows: 35, windowName: 'Delayed', windowIndex: 1, index: 0 };
  const session = { id: pane.session, title: 'Delayed initial fixture', pane, windows: [{ id: pane.window, index: 1, title: 'Delayed', panes: [pane] }] };
  for (const oldNode of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    try {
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
        await screen.getByRole('button', { name: 'Show current size' }).waitFor();
        await screen.getByRole('button', { name: 'Show current size' }).tap();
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
      if (new URL(response.url()).pathname !== '/api/workspace') return;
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
          await previewActions(page).getByRole('button', { name: 'Enable input', exact: true }).click();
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
      await page.waitForResponse(async (response) => new URL(response.url()).pathname === '/api/workspace'
        && (await response.json()).nodes.find(({ id }) => id === 'completion-peer')
          ?.agents?.some((agent) => agent.completion === done.attention.id));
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
  const agents = [[owner, window, 'Shell owner'], [sibling, siblingWindow, 'Other chat']].map(([pane, win, label], index) => ({ instance_id: 'fixture-' + index, label, kind: 'codex', display_state: 'idle', base_state: 'idle', hook_session_id: randomUUID(), target: { pane_id: pane, session_id: session, session_name: 'Sandbox', window_id: win } }));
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
      await page.locator('#groups').getByText('Shell owner', { exact: true }).click();
      const commandTerminal = page.getByRole('button', { name: 'Side terminal', exact: true });
      if (mobile) await commandTerminal.tap();
      else { await commandTerminal.focus(); await page.keyboard.press('Enter'); }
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
      await page.locator('#chat-menu').click();
      await page.locator('#overlay').getByRole('button', { name: 'Agent terminal', exact: true }).click();
      await panel.waitFor();
      if (mobile) await page.locator('#back-link-panel:visible').click();
      await page.getByRole('button', { name: 'Side terminal', exact: true }).click();
      await panel.waitFor();
      if (!mobile) assert.equal(await page.locator('#link-tabs [role="tab"]').count(), 2);
      assert.equal((await local.panes()).filter((pane) => pane.sidebarShellFor).length, 1);
      await page.locator('#close-link-panel:visible, #back-link-panel:visible').click();
      if (mobile) await page.locator('#back').click();
      await page.locator('#groups').getByText('Other chat', { exact: true }).click();
      if (mobile) await page.locator('#back').click();
      await page.locator('#groups').getByText('Shell owner', { exact: true }).click();
      await page.getByRole('button', { name: 'Side terminal', exact: true }).click();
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
    await page.getByRole('button', { name: 'Side terminal' }).click();
    await page.locator('#toast').getByText('Update the connector on this machine to open a side terminal.').waitFor();
    assert.equal(attempts, 1);
    online = false;
    await page.reload();
    await page.locator('#groups').getByText(agent.title, { exact: true }).click();
    await page.getByRole('button', { name: 'Side terminal' }).click();
    await page.locator('#toast').getByText('This machine is offline or unavailable.').waitFor();
    assert.equal(attempts, 1);
  } finally { await page.close(); }
});

test('terminal names distinguish side and Agent terminals in both languages and layouts', { skip: !playwright, timeout: 45000 }, async (t) => {
  for (const [locale, sideName, agentName, normalName] of [['en-US', 'Side terminal', 'Agent terminal', 'Open terminal'], ['zh-CN', '侧边终端', 'Agent 终端', '打开终端']]) {
    const { origin, browser } = await fixture(t, undefined, { locale });
    const pane = { key: '1.2.3.4', pane: '%3', window: '@4', session: '$5', cols: 80, rows: 24 };
    const shell = { key: '1.2.9.10', pane: '%9', window: '@4', session: '$5', cols: 80, rows: 24, sidebarShellFor: pane.key, cwd: '/fixture' };
    const agent = { id: 'labels-agent', title: 'Label fixture', kind: 'codex', state: 'idle', chat: true, pane };
    const session = { id: '$5', title: 'Fixture session', pane, windows: [{ id: '@4', index: 1, title: 'Fixture window', panes: [pane, shell] }] };
    for (const mobile of [false, true]) {
      const page = await browser.newPage({ serviceWorkers: 'block', viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: mobile, hasTouch: mobile });
      page.setDefaultTimeout(7000);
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
        const headerButton = page.getByRole('button', { name: sideName, exact: true });
        assert.equal(await headerButton.getAttribute('data-tooltip'), sideName);
        await headerButton.focus();
        await page.keyboard.press('Enter');
        await page.locator('#link-panel .side-terminal:visible').waitFor();
        assert.match(await page.locator('#link-tab-trigger').getAttribute('aria-label'), new RegExp(sideName));
        await page.reload();
        await page.locator('#link-panel .side-terminal:visible').waitFor();
        assert.match(await page.locator('#link-tab-trigger').getAttribute('aria-label'), new RegExp(sideName));
        await page.locator('#close-link-panel:visible, #back-link-panel:visible').click();
        await page.locator('#chat-menu').click();
        await page.locator('#overlay').getByRole('button', { name: agentName, exact: true }).click();
        await page.locator('#link-panel .side-terminal:visible').waitFor();
        assert.match(await page.locator('#link-tab-trigger').getAttribute('aria-label'), new RegExp(agentName));
        await page.reload();
        await page.locator('#link-panel .side-terminal:visible').waitFor();
        assert.match(await page.locator('#link-tab-trigger').getAttribute('aria-label'), new RegExp(agentName));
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
      await menu.getByRole('button', { name: 'Agent terminal', exact: true }).waitFor();
      assert.deepEqual(await menu.locator('.sheet-row').evaluateAll((rows) => rows.map((row) => row.dataset.menuPurpose)),
        ['add', 'agentTerminal', 'pin', 'rename', 'organize', 'filter', 'close']);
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
        ['add', 'agentTerminal', 'pin', 'rename', 'organize', 'filter', 'close']);
      await page.keyboard.press('Escape');
      node.pinnedAgents = [];
      await page.reload();
      if (mobile) await page.locator('#back').click();
      const ownerRow = page.locator('#groups .record-row').filter({ hasText: owner.title }).first();
      if (mobile) await ownerRow.locator('.item-menu').tap();
      else await ownerRow.locator('.record-open').click({ button: 'right' });
      await menu.getByRole('button', { name: 'Agent terminal', exact: true }).waitFor();
      assert.deepEqual(await menu.locator('.sheet-row').evaluateAll((rows) => rows.map((row) => row.dataset.menuPurpose)),
        ['add', 'agentTerminal', 'pin', 'rename', 'organize', 'close']);
      await page.keyboard.press('Escape');
      const executorRow = page.locator('#groups .record-row').filter({ hasText: executor.title }).first();
      if (!await executorRow.count()) await ownerRow.locator('.direction-toggle').click();
      await executorRow.locator('.item-menu').click();
      await menu.getByRole('button', { name: 'Agent terminal', exact: true }).waitFor();
      assert.deepEqual(await menu.locator('.sheet-row').evaluateAll((rows) => rows.map((row) => row.dataset.menuPurpose)),
        ['agentTerminal', 'pin', 'rename', 'close']);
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
    await menu.getByRole('button', { name: 'Agent terminal', exact: true }).waitFor();
    assert.deepEqual(await menu.locator('.sheet-row').evaluateAll((rows) => rows.map((row) => row.dataset.menuPurpose)),
      ['agentTerminal', 'rename', 'filter']);
    const rename = menu.getByRole('button', { name: 'Rename', exact: true });
    assert.equal(await rename.isDisabled(), true);
    await rename.getByText('Your Workbench access cannot rename this Agent.', { exact: true }).waitFor();
  } finally { await page.close(); }
});
