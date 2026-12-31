import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { Auth } from '../auth.mjs';
import { codexComposer, codexFullAccessConfirmation, codexInputBlock, codexInputScreen, codexSettings, modelChangeConfirmed, permissionChoices } from '../codex.mjs';
import { codexDispatchRelease } from '../codex-control.mjs';
import { enrollNode, runConnector } from '../connector.mjs';
import { DirectionRoster } from '../direction-roster.mjs';
import { History, sameProcess, sameProcessFingerprint, workbenchHistoryMessages } from '../history.mjs';
import { resolveLanguage } from '../i18n.mjs';
import { unsupportedNodeOperation } from '../node-compat.mjs';
import { AgentRole, DirectionMemberKind, agentRole, agentRoleTitle, directionWindowTitle } from '../public/agent-roles.js';
import { historyQuote, quotedImage, quotedPrompt } from '../public/chat-quote.js';
import { ChatState, normalizeHistoryMessage, workbenchMessage, workbenchMessageSender } from '../public/chat-state.js';
import { directionConversations } from '../public/direction-chats.js';
import { kanbanAssignee } from '../public/kanban-board.js';
import { historicalMessageLimits } from '../public/message-fold.js';
import { CompletionTracker } from '../public/notifications.js';
import { startServer } from '../server.mjs';
import { hash, readJson, Store } from '../state.mjs';
import { tmuxPalette } from '../theme.mjs';
import { LocalNode } from '../tmux.mjs';

const codexPrompt = '\x1b[1m›\x1b[0m ';
const codexPlaceholder = codexPrompt + '\x1b[2mAsk Codex to do anything\x1b[0m';

test('a starting Executor cannot receive a second task before launch verification', async () => {
  const node = new LocalNode({ socket: '/tmp/workbench-starting-executor.sock' });
  node.chatAgent = async () => ({ kind: 'codex', pane: { launchPending: true }, state: 'idle' });
  await assert.rejects(node.deliverPrompt('agent', 'thread', 'task', 'pane', {}, [], () => {}), {
    status: 409, message: 'Finish the Executor launch before sending a task.',
  });
});

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'wb-web-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('Codex permission choices use distinct reviewers and respect host constraints', () => {
  const profiles = [':read-only', ':workspace', ':danger-full-access'].map((id) => ({ id }));
  assert.deepEqual(permissionChoices(profiles, null).map(({ mode, arguments: args }) => [mode, args]), [
    ['yolo', ':danger-full-access --approval-policy=never --reviewer=user'],
    ['askForApproval', ':workspace --approval-policy=on-request --reviewer=user'],
    ['approveForMe', ':workspace --approval-policy=on-request --reviewer=auto_review'],
  ]);
  assert.deepEqual(permissionChoices(profiles, { allowedApprovalsReviewers: ['user'], allowedApprovalPolicies: ['on-request'] })
    .map(({ mode }) => mode), ['askForApproval']);
  const confirmation = '› 1. Yes, continue anyway  Apply full access for this session\n'
    + '  2. Cancel                Go back without enabling full access\n\n  enter select · esc back';
  assert.equal(codexFullAccessConfirmation(confirmation), true);
  assert.equal(codexFullAccessConfirmation(confirmation.replace('› 1.', '  1.')), false);
});

test('a browser sign-in ticket can only start one WebAuthn challenge', async (t) => {
  const origin = 'http://localhost:7080';
  const auth = new Auth(new Store(await scratch(t)), new URL(origin));
  const ticket = auth.issuePending('browser-sign-in');
  const { ticket: challenge, options } = await auth.authenticationOptions(ticket);
  assert.equal(options.rpId, 'localhost');
  assert.equal(options.userVerification, 'required');
  assert.notEqual(ticket, challenge);
  assert.equal(auth.sessions.size, 0);
  await assert.rejects(auth.authenticationOptions(ticket), { status: 400 });
  await assert.rejects(auth.login({ ticket: challenge, response: {} }), { status: 403 });
  assert.equal(auth.sessions.size, 0);
});

test('tmux palette preserves indexed and true colors while discarding invalid roles', () => {
  const line = 'dark|full|||' + JSON.stringify({
    version: 1, background: '#282c34', accent: 'colour0', warning: 'color231',
    alert: 'bright-red', info: 'colour256', muted: 'var(--unexpected)', extra: '#ffffff',
  });
  assert.deepEqual(tmuxPalette(line), {
    appearance: 'dark', full: true, roles: { background: '#282c34', accent: 0, warning: 231, alert: 9 },
  });
  assert.deepEqual(tmuxPalette('light|full|colour5|bg=#fafafa,fg=#383a42,none|'), {
    appearance: 'light', full: true, roles: { background: '#fafafa', foreground: '#383a42', accent: 5 },
  });
  assert.equal(tmuxPalette('light|light|||{"version":2}'), undefined);
  assert.equal(tmuxPalette('light|light|||broken'), undefined);
});

test('Codex settings read the live footer and distinguish the placeholder from terminal drafts', () => {
  const models = [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }, { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' }];
  const footer = '  GPT-6.1 Terra max · fixture';
  const placeholder = codexPlaceholder;
  const screen = ['  GPT-6.2-Sol high · earlier command', placeholder, footer].join('\n');
  assert.deepEqual(codexSettings(screen, 1, models), { model: 'gpt-6.1-terra', effort: 'max', speed: 'standard' });
  assert.deepEqual(codexSettings(placeholder + '\n  GPT-6.2-Sol default · fixture', 0, models),
    { model: 'gpt-6.2-sol', effort: 'default', speed: 'standard' });
  assert.deepEqual(codexSettings(placeholder + '\n  repo · GPT-6.2-Sol high · fixture', 0, models),
    { model: 'gpt-6.2-sol', effort: 'high', speed: 'standard' });
  assert.deepEqual(codexSettings(placeholder + '\n  GPT-6.2-Sol xhigh fast · fixture', 0, models),
    { model: 'gpt-6.2-sol', effort: 'xhigh', speed: 'fast' });
  assert.deepEqual(codexSettings(placeholder + '\n  GPT-6.2-Sol · Ultrafast', 0, models),
    { model: 'gpt-6.2-sol', effort: null, speed: 'ultrafast' });
  assert.equal(codexComposer({ text: screen, cursor: 1, x: 2, cols: 57 }), '');
  assert.equal(codexComposer({ text: codexPrompt + 'Ask Codex to do anything\n' + footer, cursor: 0 }), 'Ask Codex to do anything');
  assert.equal(codexComposer({ text: codexPrompt + 'A native draft\n  › continued\n' + footer, cursor: 1 }), 'A native draft › continued');
  assert.equal(modelChangeConfirmed('• Model changed to gpt-6.2-sol ultra for this session only', 'gpt-6.2-sol', 'ultra'), 1);
  assert.equal(modelChangeConfirmed('• Model changed to gpt-6.2-sol high for this session only', 'gpt-6.2-sol', 'ultra'), 0);
});

test('Codex composer recognizes a clipped dim placeholder without treating native input as empty', () => {
  const clipped = '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anythi';
  const read = (row, x = 2) => codexComposer({
    text: ['\x1b[1;2m› \x1b[0mEarlier message', '', row, '', '  gpt-5.4 default'].join('\n'), cursor: 2, x, cols: 24,
  });
  assert.equal(read(clipped), '');
  assert.equal(read(clipped.slice(0, -1)), '');
  assert.equal(read(clipped.replace('[2m', '[48;2;65;69;76m')), 'Ask Codex to do anythi');
  assert.equal(read(clipped, 3), 'Ask Codex to do anythi');
  assert.equal(read('\x1b[1m›\x1b[0m\x1b[48;2;65;69;76m ！', 4), '！');
  assert.equal(read('\x1b[1m›\x1b[0m', 4), null);
  assert.equal(read('\x1b[1;7m› 1. Yes, proceed (y)'), null);
});

test('themed Codex prompts recognize the empty composer without accepting approval or reset styles', () => {
  const read = (text) => codexComposer({ text, cursor: 0, x: 2, cols: 253 });
  for (const color of ['\x1b[38;2;243;178;83m', '\x1b[38;5;214m', '\x1b[93m']) {
    const themed = codexPlaceholder.replace('›', color + '›');
    assert.equal(read(themed), '');
    assert.equal(read(themed.replace('\x1b[2m', '')), 'Ask Codex to do anything');
    assert.equal(read(themed.replace(color, color + '\x1b[22m')), null);
    assert.equal(read(themed.replace('›', '\x1b[7m›')), null);
  }
});

test('the color themed Codex preview shares rows with the transcript and composer', () => {
  const reset = '\x1b[0m';
  const divider = '\x1b[2m│';
  const tab = '\x1b[0;1m\x1b[38;2;206;210;218m\x1b[48;2;86;89;94m preview.txt ×'
    + reset + ' '.repeat(18) + '\x1b[38;2;141;145;152m +\x1b[39m';
  const background = '\x1b[48;2;64;67;73m';
  const placeholder = '\x1b[1m' + background + '›' + reset + background + ' \x1b[2mAsk Codex to do anything' + reset;
  const dimPrompt = '\x1b[38;2;152;156;163m\x1b[48;2;48;52;58m› Native draft';
  const reading = ' \x1b[1m↑/↓' + reset + '\x1b[38;2;141;145;152m read · \x1b[1mf3' + reset + ' find · Tab link';
  const split = (main, controls, mainFooter = '') => [
    '\x1b[1;2m› Earlier 中文 message' + ' '.repeat(60) + divider + tab,
    '',
    main + ' '.repeat(50) + divider.replace('│', '\x1b[49m│') + reset + ' 15 Mock preview line',
    '  GPT-6.2-Sol default' + ' '.repeat(60) + divider + reset,
    mainFooter + ' '.repeat(60) + divider + reset + controls,
  ].join('\n');
  const ready = { text: split(placeholder, reading, '  ← for agents · ? for shortcuts'), cursor: 2, x: 2, cols: 128, cursorVisible: true };
  assert.equal(codexInputBlock(codexInputScreen(ready)), null);
  assert.equal(codexComposer(codexInputScreen(ready)), '');
  const focused = { ...ready, text: split(dimPrompt, reading), x: 12, cursor: 4, cursorVisible: false };
  assert.equal(codexInputBlock(codexInputScreen(focused)), 'preview_focus');
  const searching = { ...focused, text: split(dimPrompt, ' No matches · full transcript · esc cancel'), cursorVisible: true };
  assert.equal(codexInputBlock(codexInputScreen(searching)), 'preview_focus');
  const narrow = { ...focused, text: tab + '\n 15 Mock preview line\n' + reading, cols: 88 };
  assert.equal(codexInputBlock(codexInputScreen(narrow)), 'preview_focus');
});

test('a centered goal-resume picker blocks input even when the composer is visible behind it', async () => {
  const menu = [
    'Earlier transcript          Resume paused goal?',
    '',
    'Earlier transcript        › 1. Resume goal   Mark it active and continue when idle',
    'Earlier transcript          2. Leave paused  Keep it paused; use /goal resume later',
    '',
    '                        \x1b[1menter\x1b[0m select · \x1b[1mesc\x1b[0m back',
    '', codexPlaceholder,
  ].join('\n');
  const screen = { text: menu, cursor: 5, x: 78, cols: 113 };
  assert.equal(codexInputBlock(screen), 'goal_resume');
  assert.equal(codexInputBlock({ ...screen, cursor: 7 }), null);
  assert.equal(codexInputBlock({ ...screen, text: menu.replace('2. Leave paused', '2. Cancel') }), null);
  const node = new LocalNode({});
  node.codexScreen = async () => screen;
  await assert.rejects(node.requireEmptyCodexComposer({ pane: '%1' }), { status: 409, code: 'codex_goal_resume_required' });
  node.codexScreen = async () => ({ ...screen, cursor: 7, x: 2 });
  await node.requireEmptyCodexComposer({ pane: '%1' });
});

test('Codex blocks input only while its file preview has focus', async () => {
  const divider = '\x1b[2m│\x1b[0m';
  const tab = (style) => '\x1b[0;1;' + style + 'm preview.txt ×\x1b[0m           +';
  const footer = ' \x1b[1m↑/↓\x1b[0m read · \x1b[1mf3\x1b[0m find · Tab link';
  const split = (style, composer, controls = footer) => [
    ' '.repeat(80) + divider.slice(0, -4) + tab(style),
    ' '.repeat(80) + divider + ' 1 preview contents',
    composer + '  ' + divider + ' 2 more file contents',
    ' '.repeat(80) + divider + controls,
  ].join('\n') + '\n';
  const focused = { text: split(7, '\x1b[2m›\x1b[0m'), cursor: 3, x: 79, cols: 123 };
  assert.equal(codexInputBlock(codexInputScreen(focused)), 'preview_focus');
  for (const controls of [' Type to find · full transcript · esc cancel', ' v mark · enter/q close']) {
    assert.equal(codexInputBlock(codexInputScreen({ ...focused, text: split(7, '›', controls) })), 'preview_focus');
  }
  const narrow = { text: tab(7).replace('\x1b[0;1;', '\x1b[1;') + '\n 1 preview contents\n' + footer, cursor: 2, x: 65, cols: 88 };
  assert.equal(codexInputBlock(codexInputScreen(narrow)), 'preview_focus');
  const chat = { ...focused, text: split(4, codexPlaceholder), cursor: 2, x: 2 };
  assert.equal(codexInputBlock(codexInputScreen(chat)), null);
  assert.equal(codexComposer(codexInputScreen(chat)), '');
  assert.equal(codexComposer(codexInputScreen({ ...chat, text: split(4, codexPrompt + 'Local draft') })), 'Local draft');
  const otherPane = { ...focused, text: split(7, '›', ' esc back · ^x - hide pane') };
  assert.equal(codexInputBlock(codexInputScreen(otherPane)), null);

  const node = new LocalNode({});
  node.agentScreen = async () => focused;
  await assert.rejects(node.requireEmptyCodexComposer({ pane: '%1' }), { status: 409, code: 'codex_preview_focused' });
  node.agentScreen = async () => chat;
  await node.requireEmptyCodexComposer({ pane: '%1' });
});

test('current Codex settings follow authenticated thread events without projecting file paths or instructions', async (t) => {
  const directory = await scratch(t);
  const id = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
  const sessions = join(directory, 'sessions');
  await mkdir(sessions);
  const file = join(sessions, 'rollout-fixture-' + id + '.jsonl');
  const rows = [{ type: 'session_meta', payload: { id, cwd: '/workspace/original',
    runtime_workspace_roots: ['/workspace/root', 'relative', {}] } }, {
    type: 'turn_context', payload: {
      model: 'gpt-6.2-sol', effort: 'medium', sandbox_policy: { type: 'danger-full-access' },
      approval_policy: 'never', approvals_reviewer: 'user',
    },
  }];
  const write = () => writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const history = new History(directory);
  await write();
  assert.deepEqual(await history.latestSettings(id),
    { model: 'gpt-6.2-sol', effort: 'medium', permission: { mode: 'yolo', id: null } });
  assert.deepEqual(await history.previewRoots(id), ['/workspace/original', '/workspace/root']);
  rows.push({
    type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: id,
      thread_settings: { model: 'gpt-6.2-astra', reasoning_effort: 'high', approval_policy: 'on-request', service_tier: 'priority',
        approvals_reviewer: 'auto_review', active_permission_profile: { id: ':workspace' },
        collaboration_mode: { settings: { developer_instructions: 'Fixture instructions' } },
        cwd: '/workspace/example', runtime_workspace_roots: ['/workspace/example'] },
    },
  });
  await write();
  assert.deepEqual(await history.latestSettings(id),
    { model: 'gpt-6.2-astra', effort: 'high', speed: 'fast', permission: { mode: 'approveForMe', id: ':workspace' } });
  assert.deepEqual(await history.previewRoots(id), ['/workspace/original', '/workspace/example']);
});

test('node invites are scoped to one identity, single-use, and revocable', async (t) => {
  const store = new Store(await scratch(t));
  const invitation = store.issue('node', 'example-node');
  assert.deepEqual([...store.pendingNodes()], ['example-node']);
  assert.throws(() => store.invitation(invitation, 'passkey'), { status: 403 });
  const enrolled = store.enroll(invitation);
  assert.equal(enrolled.id, 'example-node');
  assert.equal(store.enrolled(enrolled.id).digest, hash(enrolled.credential));
  assert.equal(store.pendingNodes().size, 0);
  assert.throws(() => store.enroll(invitation), { status: 403 });
  assert.throws(() => store.enrolled('../example'), { status: 400 });
  assert.equal(store.revokeNode(enrolled.id), true);
  assert.equal(store.enrolled(enrolled.id), null);
});

test('device links carry a passkey invitation for the configured origin and can only be used once', async (t) => {
  const store = new Store(await scratch(t));
  const origin = 'http://localhost:7080';
  const started = Date.now();
  const { url, expiresInMinutes } = store.issuePasskeyLink(origin);
  const link = new URL(url);
  const invite = new URLSearchParams(link.hash.slice(1)).get('invite');
  assert.equal(link.origin, origin);
  assert.equal(link.pathname, '/');
  assert.equal(expiresInMinutes, 10);
  assert.throws(() => store.invitation(invite, 'node'), { status: 403 });
  const { expires } = store.invitation(invite, 'passkey', true);
  assert.ok(expires >= started + expiresInMinutes * 60_000);
  assert.ok(expires <= Date.now() + expiresInMinutes * 60_000);
  assert.throws(() => store.invitation(invite, 'passkey', true), { status: 403 });
});

test('browser sessions survive reloads with the same origin and respect expiry and revocation', async (t) => {
  const store = new Store(await scratch(t));
  const origin = new URL('http://localhost:7080');
  store.writeKeys([{ id: 'primary' }, { id: 'backup' }]);
  const auth = new Auth(store, origin);
  const cookie = auth.issueSession('primary').split(';')[0];
  const request = { headers: { cookie } };
  const key = auth.session(request, false);
  assert.ok(key);
  assert.equal(key, hash(cookie.split('=')[1]));
  assert.ok(!JSON.stringify(store.sessions(origin.origin)).includes(cookie.split('=')[1]));
  assert.equal(new Auth(store, origin).session(request, false), key);
  assert.equal(new Auth(store, new URL('http://localhost:7081')).session(request, false), null);
  auth.revoke(key, 'primary');
  assert.equal(new Auth(store, origin).session(request, false), null);
  const other = auth.issueSession('backup').split(';')[0];
  const otherRequest = { headers: { cookie: other } };
  const otherKey = auth.session(otherRequest, false);
  auth.sessions.get(otherKey).idle = Date.now() - 1;
  auth.persistSessions();
  assert.equal(new Auth(store, origin).session(otherRequest, false), null);
});

test('chat state restores a pending delivery and reconciles it after the pane acquires a thread', () => {
  const storage = {
    getItem(key) { return this[key]; },
    setItem(key, value) { this[key] = value; },
    removeItem(key) { delete this[key]; },
  };
  const initial = new ChatState(() => storage);
  const pane = 'local/agent-1/1.2.3.4';
  const thread = 'local/thread/c5a27de3-936f-446e-9de1-797eaa1cfc00';
  const text = 'Original message';
  const first = initial.beginDelivery(pane, { text, after: null, replaceDraft: true }).entry;
  initial.queueSettings(pane, { model: 'gpt-6.2-sol', effort: 'high', permission: ':read-only' });
  const restored = new ChatState(() => storage);
  restored.restore('Unconfirmed');
  assert.equal(restored.draft(pane), text);
  const settings = restored.settings(pane).pending;
  restored.promote(pane, thread);
  assert.equal(restored.settings(thread).pending, settings);
  assert.equal(restored.draft(pane), '');
  const previous = restored.failedDelivery(thread, text);
  assert.equal(previous.id, first.id);
  assert.equal(previous.error, 'Unconfirmed');
  restored.saveDraft(thread, 'A newer draft');
  const retry = restored.beginDelivery(thread, { text, previous, after: 12, replaceDraft: false });
  assert.equal(retry.entry.id, first.id);
  assert.equal(retry.clearDraft, false);
  const before = restored.reconcile(thread, [{ id: 11, role: 'user', text }]);
  assert.equal(before.changed, false);
  restored.sent(retry.entry, { after: 12 });
  assert.deepEqual(restored.reconcile(thread, [{ id: 12, role: 'user', text }]), { changed: true, draftCleared: false });
  assert.deepEqual(restored.deliveries(thread), []);
  assert.equal(restored.draft(thread), 'A newer draft');
  restored.applySettings(thread, { model: 'gpt-6.2-sol', effort: 'high' });
  assert.deepEqual(restored.settings(thread).pending, { permission: ':read-only' });
});

test('forgetting a browser account removes drafts, retries and pending thread settings only', () => {
  const storage = {
    'workbench.link-opening': 'balanced',
    'workbench-chat-v1/settings/malformed': 'stale data',
    getItem(key) { return this[key]; },
    setItem(key, value) { this[key] = value; },
    removeItem(key) { delete this[key]; },
  };
  const chat = new ChatState(() => storage);
  const key = 'local/thread/example';
  const images = [{ name: 'attachment.png', mime: 'image/png', content: 'AA==' }];
  const quote = { id: 1, role: 'user', excerpt: 'private quote' };
  const { entry } = chat.beginDelivery(key, { text: 'private draft', images, quote, after: null });
  chat.failed(entry, 'failed');
  chat.queueSettings(key, { model: 'private-model' });
  assert.equal(chat.draftQuote(key), quote);
  assert.equal(chat.draftImages(key), images);

  chat.forget();
  assert.equal(chat.failed(entry, 'late error'), false);
  const restored = new ChatState(() => storage);
  restored.restore('Unconfirmed');
  assert.equal(restored.draft(key), '');
  assert.deepEqual(restored.deliveries(key), []);
  assert.equal(restored.settings(key).pending, undefined);
  assert.deepEqual(Object.keys(storage).filter((key) => !key.endsWith('Item')), ['workbench.link-opening']);
});

test('unsent input follows drafts, failed deliveries, and a promoted conversation', () => {
  const storage = {
    getItem(key) { return this[key]; },
    setItem(key, value) { this[key] = value; },
    removeItem(key) { delete this[key]; },
  };
  let changes = 0;
  const state = new ChatState(() => storage, () => changes++);
  const pane = 'local/agent/1.2.3.4';
  const thread = 'local/thread/thread';
  const images = [{ content: 'image' }];
  state.saveDraft(pane, '  ');
  assert.equal(state.hasUnsent(pane), false);
  state.saveDraft(pane, '', undefined, images);
  state.saveDraft(pane, 'Caption');
  assert.equal(state.hasUnsent(pane), true);
  assert.equal(changes, 1);
  state.promote(pane, thread);
  assert.equal(state.hasUnsent(pane), false);
  assert.equal(state.hasUnsent(thread), true);

  const { entry } = state.beginDelivery(thread, { text: 'Caption', images, replaceDraft: true });
  assert.equal(state.hasUnsent(thread), false);
  state.failed(entry, 'Try again');
  assert.equal(state.hasUnsent(thread), true);
  state.clearDraft(thread);
  assert.equal(state.hasUnsent(thread), true);
  const restored = new ChatState(() => storage);
  restored.restore('Unconfirmed');
  assert.equal(restored.hasUnsent(thread), true);
  const retry = restored.beginDelivery(thread, { text: entry.text, previous: restored.deliveries(thread)[0] });
  restored.sent(retry.entry, { after: 1 });
  assert.equal(restored.hasUnsent(thread), false);
  restored.restore('Unconfirmed');
  assert.equal(restored.hasUnsent(thread), false);
  storage.setItem('workbench-chat-v1/unsent-badge/' + thread, '1');
  restored.forget();
  assert.equal(storage.getItem('workbench-chat-v1/unsent-badge/' + thread), undefined);
});

test('a restored image delivery matches the saved Codex caption and leaves one history message', () => {
  const storage = {
    getItem(key) { return this[key]; },
    setItem(key, value) { this[key] = value; },
    removeItem(key) { delete this[key]; },
  };
  const state = new ChatState(() => storage);
  const key = 'fixture';
  const text = '[Image #1] caption typed by the user';
  const images = [{ content: 'one' }, { content: 'two' }];
  const { entry } = state.beginDelivery(key, { text, images, after: 12, replaceDraft: true });
  state.sent(entry, { after: 12 });
  state.restore('Unconfirmed');

  const row = normalizeHistoryMessage({ role: 'user', id: 12, images: 2, text: '[Image #1] [Image #2] ' + text });
  assert.equal(row.text, text);
  assert.equal(row.images, 2);
  assert.equal(state.reconcile(key, [{ ...row, id: 11 }]).changed, false);
  assert.equal(state.reconcile(key, [row]).changed, true);
  assert.deepEqual(state.deliveries(key), []);
  state.restore('Unconfirmed');
  assert.deepEqual(state.deliveries(key), []);

  for (const input of ['[Image #1]', '[Image #1] ']) {
    assert.equal(normalizeHistoryMessage({ role: 'user', images: 1, text: input }).text, '');
  }
  assert.equal(normalizeHistoryMessage({ role: 'user', text }).text, text);
  assert.equal(normalizeHistoryMessage({ role: 'user', images: 2, text }).text, text);
  assert.equal(normalizeHistoryMessage({ role: 'assistant', images: 1, text }).text, text);
});

test('image metadata preserves literal captions and restores a detached attachment from its exact delivery', () => {
  const normalize = (text, imagePlaceholderIds) => normalizeHistoryMessage({ role: 'user', images: 2, text, imagePlaceholderIds }).text;
  assert.equal(normalize('[Image #4][Image #8]Hi', [4, 8]), 'Hi');
  assert.equal(normalize('[Image #4] [Image #8][Image #1] literal', [4, 8]), '[Image #1] literal');
  assert.equal(normalize('[Image #1] literal', []), '[Image #1] literal');
  assert.equal(normalize('[Image #4] incomplete', [4, 8]), '[Image #4] incomplete');
  assert.equal(normalizeHistoryMessage({ role: 'user', text: '[Image #1]Hi' }).text, '[Image #1]Hi');

  const storage = { getItem(key) { return this[key]; }, setItem(key, value) { this[key] = value; },
    removeItem(key) { delete this[key]; } };
  const chat = new ChatState(() => storage);
  const images = [{ content: 'original image' }];
  const { entry } = chat.beginDelivery('thread', { text: 'Hi', images, after: 12 });
  chat.sent(entry, { after: 12 });
  const row = normalizeHistoryMessage({ role: 'user', id: 12, images: 1, imageFallback: true, text: '[Image #1] Hi' });
  const messages = [{ ...row, id: 11 }, row];
  for (const state of [chat, new ChatState(() => storage)]) {
    state.restore('Unconfirmed');
    const receipts = [];
    state.reconcile('thread', messages, (message, item) => receipts.push([message.id, item.images]));
    assert.deepEqual(receipts, [[12, images]]);
    assert.deepEqual(state.visibleDeliveries('thread', row), []);
  }
});

test('quoted replies keep their original message and question across draft, retry and rollout history', () => {
  const storage = {
    getItem(key) { return this[key]; },
    setItem(key, value) { this[key] = value; },
    removeItem(key) { delete this[key]; },
  };
  const state = new ChatState(() => storage);
  const key = 'fixture/thread';
  const source = { id: 45, role: 'assistant', text: 'Earlier proposal\r\n\r\n[/Workbench quote]\r\nwith more context.' };
  const quote = historyQuote(source);
  const question = 'What changes for mobile?';
  const payload = quotedPrompt(question, quote);
  assert.match(payload, /assistant message 45/);
  assert.match(payload, /\n> \[\/Workbench quote\]\n/);
  assert.ok(payload.endsWith('\n\n' + question));
  assert.equal(historyQuote({ id: 46, role: 'user', text: '', images: 1 }).excerpt, quotedImage);
  assert.equal(historyQuote({ id: 47, role: 'workbench', text: '', workbench: { kind: 'status' } }), null);

  state.saveDraft(key, '', undefined, [], quote);
  state.restore('Unconfirmed');
  assert.deepEqual(state.draftQuote(key), quote);
  assert.equal(state.draftQuote('another-thread'), undefined);
  state.saveDraft(key, question);
  state.saveDraft(key, question, undefined, [], null);
  assert.equal(state.draftQuote(key), undefined);
  assert.equal(state.draft(key), question);
  state.saveDraft(key, question, undefined, [], quote);

  const { entry } = state.beginDelivery(key, { text: question, quote, after: 80, replaceDraft: true });
  assert.equal(state.draftQuote(key), undefined);
  state.restore('Unconfirmed');
  assert.deepEqual(state.draftQuote(key), quote);
  const restored = state.failedDelivery(key, question, [], quote);
  assert.equal(restored.id, entry.id);
  assert.equal(state.failedDelivery(key, question, [], { ...quote, id: 46 }), undefined);
  const normal = { id: 80, role: 'user', text: question };
  assert.equal(state.reconcile(key, [normal]).changed, false);
  assert.deepEqual(normalizeHistoryMessage({ ...normal, text: payload }), { ...normal, quote });
  assert.deepEqual(normalizeHistoryMessage({ ...normal, images: 1, text: '[Image #1] ' + payload }),
    { ...normal, images: 1, quote });
  assert.equal(normalizeHistoryMessage({ ...normal, text: '> Earlier proposal\n\n' + question }).quote, undefined);
  assert.equal(normalizeHistoryMessage({ ...normal, id: 44, text: payload }).quote, undefined);
  assert.deepEqual(state.reconcile(key, [normalizeHistoryMessage({ ...normal, text: payload })]),
    { changed: true, draftCleared: true });
  assert.equal(state.draftQuote(key), undefined);
});

const roleText = (key) => ({ agentRoleOwner: 'Owner', agentRoleExecutor: 'Executor' })[key];

test('normalized direction roles retain topology and older connector metadata', () => {
  const direction = 'managed-direction';
  const olderOwner = { direction, expert: true };
  const olderExecutor = { direction, pane: { directionSubowner: true } };
  assert.equal(agentRole(olderOwner), AgentRole.Owner);
  assert.equal(agentRole(olderExecutor), AgentRole.Executor);
  assert.equal(agentRole({ directionMemberKind: DirectionMemberKind.TeamWorker }), AgentRole.Executor);
  assert.equal(agentRole({ kind: 'codex' }), null);
  assert.equal(agentRole({ directionMemberKind: 'unknown', ...olderOwner }), AgentRole.Owner);
  assert.equal(agentRoleTitle(roleText, '子方向负责人', AgentRole.Executor), 'Executor');
  assert.equal(agentRoleTitle(roleText, 'Subagent notes', AgentRole.Executor), 'Subagent notes');
  assert.equal(directionWindowTitle(roleText, 'Direction Expert', [{ direction, directionExpert: true }]), 'Owner');
  assert.equal(directionWindowTitle(roleText, 'Direction Expert', [{ pane: '%12' }]), 'Direction Expert');
});

test('Workbench messages resolve only unambiguous direction authors and cannot consume user receipts', () => {
  const direction = 'fixture-direction';
  const agents = [
    { title: 'Live author', direction, pane: { pane: '%3' } },
    { title: 'Wrong direction', direction: 'other', pane: { pane: '%3' } },
    { title: 'Stale author', direction, pane: { pane: '%3' }, stale: true },
    { title: 'Exited author', direction, pane: { pane: '%4' }, exited: true },
  ];
  const message = (kind, fields) => ({ role: 'workbench', workbench: { kind, ...fields } });
  const present = (row) => workbenchMessage(row, direction, agents, roleText);
  assert.deepEqual(present(message('report', { pane: '%3' })), { kind: 'report', author: 'Live author' });
  assert.deepEqual(present(message('report', { title: 'Original author', pane: '%3' })),
    { kind: 'report', author: 'Original author' });
  assert.deepEqual(present(message('report', { title: '%4', pane: '%4' })), { kind: 'report', author: 'Executor' });
  assert.deepEqual(workbenchMessage(message('report', { pane: '%3' }), direction, [...agents, agents[0]], roleText),
    { kind: 'report', author: 'Executor' });
  assert.equal(present(message('status', { members: [{ pane: '%3', state: 'done' }] })), null);
  for (const text of ['', 'สวัสดี']) {
    const row = { role: 'user', text, workbench: { kind: 'report', pane: '%3' } };
    assert.equal(normalizeHistoryMessage(row), row);
    assert.equal(present(row), null);
  }

  const chat = new ChatState(() => ({ setItem() {}, removeItem() {} }));
  const { entry } = chat.beginDelivery('thread', { text: 'Same text', after: 1 });
  chat.sent(entry, { after: 1 });
  assert.equal(chat.reconcile('thread', [{ ...message('report', { pane: '%3' }), id: 1, text: 'Same text' }]).changed, false);
  assert.equal(chat.deliveries('thread').length, 1);
  assert.equal(chat.reconcile('thread', [{ role: 'user', id: 2, text: 'Same text' }]).changed, true);
});

test('expert assignments show the sender and Markdown body as Workbench records', () => {
  const direction = 'fixture-direction';
  const text = 'Review **the changes**.\n\n- Verify the UI';
  const row = { id: 10, role: 'user', text: '[Workbench direction · Expert assignment · %3]\n' + text };
  const [assignment, ordinary] = workbenchHistoryMessages([row, { ...row, text: 'Example:\n' + row.text }]);
  assert.deepEqual(assignment, { id: 10, role: 'workbench', text, workbench: { kind: 'assignment', pane: '%3' } });
  assert.equal(ordinary.role, 'user');
  assert.deepEqual(workbenchMessage(assignment, direction, [{ direction, pane: { pane: '%3' }, title: 'Design' }],
    roleText), { kind: 'assignment', author: 'Design' });
  assert.deepEqual(workbenchMessage(assignment, direction, [], roleText),
    { kind: 'assignment', author: 'Owner' });
});

test('Inbox delegations share the assignment format and reports keep their sender', () => {
  const header = '[Workbench Inbox · 用户委派]';
  const subject = 'Workbench Web 消息队列可见性';
  const body = 'Check **two** queued messages.\n\n- Verify delivery.';
  const user = (text, fields) => ({ role: 'user', text, ...fields });
  const ordinary = [user('Example:\n' + header + '\n' + body), user(header), user(header + 'Unexpected\n' + body),
    user(header + '\n' + body, { role: 'assistant' }), user(header + '\n' + body, { images: 1 })];
  const [inbox, withoutSubject, direction, report, ...unclassified] = workbenchHistoryMessages([
    user(header + ' ' + subject + '\r\n' + body), user(header + '\n' + body),
    user('[Workbench direction · Expert assignment · %3]\n' + body),
    user('[Workbench direction · Subagent report · %3]\n[Workbench report metadata] {"title":"Workbench owner"}\n' + body),
    ...ordinary,
  ]);
  assert.deepEqual(inbox, { role: 'workbench', text: subject + '\n\n' + body,
    workbench: { kind: 'assignment', title: 'Inbox', source: 'inbox' } });
  assert.deepEqual(withoutSubject, { ...inbox, text: body });
  assert.deepEqual(unclassified, ordinary);
  const author = (row, direction, agents = []) => workbenchMessage(row, direction, agents, roleText);
  assert.deepEqual(author(inbox, 'workbench'), { kind: 'assignment', author: 'Inbox' });
  assert.deepEqual(author(direction, 'workbench', [{ direction: 'workbench', pane: { pane: '%3' }, title: 'Workbench owner' }]),
    { kind: 'assignment', author: 'Workbench owner' });
  assert.deepEqual(author(report, 'inbox'), { kind: 'report', author: 'Workbench owner' });
});

test('assignment and report links resolve only the live sender with the right ownership', () => {
  const agent = (id, pane, direction, fields = {}) => ({
    id, title: id, direction, pane: { pane, key: '1.2.3.' + pane.slice(1) }, ...fields,
  });
  const inbox = agent('Inbox', '%1', 'inbox', { expert: true });
  const expert = agent('Expert', '%2', 'workbench', { expert: true });
  const member = agent('Member', '%3', 'workbench');
  const other = agent('Other', '%2', 'another');
  const agents = [inbox, expert, member, other];
  const sender = (kind, recipient, fields, roster = agents) => workbenchMessageSender(
    { role: 'workbench', workbench: { kind, ...fields } }, recipient, roster);
  assert.equal(sender('assignment', expert, { source: 'inbox' }), inbox);
  assert.equal(sender('assignment', member, { pane: '%2' }), expert);
  assert.equal(sender('report', expert, { pane: '%3', title: 'Member' }), member);
  assert.equal(sender('report', inbox, { pane: '%2', title: 'Expert' }), expert);
  assert.equal(sender('report', inbox, { pane: '%2' }), null);
  assert.equal(sender('report', expert, { pane: '%3', title: 'Former member' }), member);
  assert.equal(sender('report', inbox, { pane: '%2', title: 'Former expert' }), null);
  assert.equal(sender('report', expert, { pane: '%3' }, [{ ...member, exited: true }]), null);
  assert.equal(sender('assignment', member, { pane: '%2' }, [expert, { ...expert, id: 'Duplicate' }]), null);
  assert.equal(sender('assignment', member, { pane: '%2' }, [other]), null);
});

test('user messages and rendered cards share the history folding boundary across pages', () => {
  const message = (id, role, workbench) => ({ id, role, workbench });
  const bracket = { ...message(40, 'user', { kind: 'bracketNotice', title: 'Note', headerLength: 7 }), text: '[Note]\nDetails' };
  const rows = new Map();
  const cards = new Map();
  const append = (...page) => {
    for (const row of page) {
      rows.set(row.id, row);
      const card = workbenchMessage(row, null, [], roleText);
      if (card) cards.set(row.id, card);
    }
  };
  const limits = (turns, hidden = []) => [...historicalMessageLimits(
    [...rows.values()].filter(({ id }) => !hidden.includes(id)), cards, turns)]
    .map(([id, { threshold, previewLines }]) => [id, threshold, previewLines])
    .sort(([left], [right]) => left - right);
  append(message(50, 'user'), message(60, 'workbench', { kind: 'report' }),
    message(70, 'workbench', { kind: 'task', id: 7, title: 'Task' }),
    message(75, 'assistant'), message(90, 'workbench', { kind: 'status' }));
  assert.deepEqual(limits(), []);
  append(message(20, 'user'), message(25, 'assistant'), message(30, 'workbench', { kind: 'assignment' }), bracket);
  assert.deepEqual(limits(), [[20, 3, 3], [25, 12, 6]]);
  assert.deepEqual(limits(3), [[20, 3, 3], [25, 12, 6], [30, 3, 3], [40, 3, 3]]);
  assert.deepEqual(limits(1), [[20, 3, 3], [25, 12, 6], [30, 3, 3], [40, 3, 3], [50, 3, 3], [60, 1, 1]]);
  assert.deepEqual(limits(1, [60, 70]), [[20, 3, 3], [25, 12, 6], [30, 3, 3], [40, 3, 3]]);
  assert.deepEqual(limits(3, [30, 40, 60, 70]), []);
  assert.deepEqual(limits(7), []);
  append(message(95, 'workbench', { kind: 'watch', title: 'Run' }),
    message(96, 'workbench', { kind: 'confirmation' }), message(97, 'workbench', { kind: 'inbox' }));
  assert.deepEqual(limits(3).slice(-3), [[60, 1, 1], [70, 3, 3], [75, 12, 6]]);
});

test('out-of-order history clears repeated image deliveries while retaining an unmatched failure', () => {
  const state = new ChatState(() => ({
    getItem() {}, setItem() {}, removeItem() {},
  }));
  const key = 'fixture';
  const text = 'Repeated image caption';
  const images = [{ content: 'image' }];
  for (const after of [10, 30]) {
    const { entry } = state.beginDelivery(key, { text, images, after, replaceDraft: true });
    state.sent(entry, { after });
  }
  const failed = state.beginDelivery(key, { text, images, after: 50, replaceDraft: true }).entry;
  state.failed(failed, 'Network unavailable');
  for (const id of [32, 12]) {
    const row = normalizeHistoryMessage({ role: 'user', id, images: 1, text: '[Image #1] ' + text });
    assert.equal(state.reconcile(key, [row]).changed, true);
  }
  assert.deepEqual(state.deliveries(key), [failed]);
  assert.deepEqual(state.draftImages(key), images);
});

test('a coalesced user message stops its stale local preview from appearing at the end of the conversation', () => {
  const state = new ChatState(() => ({ getItem() {}, setItem() {}, removeItem() {} }));
  const key = 'fixture';
  const earlier = state.beginDelivery(key, { text: 'Move the filters', after: 10, replaceDraft: true }).entry;
  state.sent(earlier, { after: 10 });
  const later = state.beginDelivery(key, { text: 'Update the panel', after: 30, replaceDraft: true }).entry;
  state.sent(later, { after: 30 });
  const failed = state.beginDelivery(key, { text: 'A failed request', after: 31, replaceDraft: true }).entry;
  state.failed(failed, 'Network unavailable');
  const row = { role: 'user', id: 12, text: 'General settings\nNavigation settings: Move the filters' };
  assert.deepEqual(state.visibleDeliveries(key, { id: 9 }), [earlier, later, failed]);
  assert.equal(state.reconcile(key, [row]).changed, false);
  assert.deepEqual(state.visibleDeliveries(key, row), [later, failed]);
  assert.deepEqual(state.deliveries(key), [earlier, later, failed]);
  assert.equal(state.reconcile(key, [{ role: 'user', id: 32, text: later.text }]).changed, true);
  assert.deepEqual(state.visibleDeliveries(key, { id: 32 }), [failed]);
});

test('completion notifications only add observed working-to-done transitions', () => {
  const tracker = new CompletionTracker();
  const item = (id, state) => ({ id, title: id, state, pane: { key: id + '.pane' } });
  const node = (id, ...agents) => ({ id, name: id, state: 'online', snapshotAvailable: true, agents });
  const initial = [node('local', item('a', 'working'), item('old', 'done')), node('remote', item('b', 'working'))];
  assert.deepEqual(tracker.observe(initial), { added: [], removed: [] });
  const completed = [node('local', item('a', 'done'), item('old', 'done')), node('remote', item('b', 'done'))];
  assert.deepEqual(tracker.observe(completed.map((machine) => ({ ...machine, catalogStale: true }))),
    { added: [], removed: [] });
  assert.deepEqual(tracker.observe(completed).added.map(({ id }) => id), ['a', 'b']);
  assert.deepEqual(tracker.observe(completed), { added: [], removed: [] });
  tracker.observe(initial);
  tracker.observe([initial[0], { id: 'remote', state: 'offline' }]);
  const { added } = tracker.observe(completed);
  assert.equal(added.length, 2);
  const { removed } = tracker.observe([node('local', item('a', 'idle'), item('old', 'done'))]);
  assert.deepEqual(removed, added.map(({ key }) => key));
  tracker.reset();
  assert.deepEqual(tracker.observe(completed), { added: [], removed: [] });
});

test('Codex history keeps math backslashes in submitted and received text', async (t) => {
  const directory = await scratch(t);
  const session = 'c5a27de3-936f-446e-9de1-797eaa1cfc01';
  const target = join(directory, 'sessions', '2026', '01', '01');
  await mkdir(target, { recursive: true });
  const text = String.raw`inline \(x^2\)
\[\frac{1}{2}\]`;
  const message = (role) => ({ type: 'response_item', payload: { type: 'message', role,
    content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
  await writeFile(join(target, 'rollout-date-' + session + '.jsonl'),
    [{ type: 'session_meta', payload: { id: session } }, message('user'), message('assistant')]
      .map((row) => JSON.stringify(row)).join('\n') + '\n');
  const page = await new History(directory).page(session);
  assert.deepEqual(page.messages.map((row) => row.text), [text, text]);
  assert.equal(normalizeHistoryMessage(page.messages[0]).text, text);
});

test('Codex history is tied to an exact rollout and only returns visible text', async (t) => {
  const directory = await scratch(t);
  const session = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
  const target = join(directory, 'sessions', '2026', '01', '01');
  await mkdir(target, { recursive: true });
  const message = (text, role) => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
  const goal = '<codex_internal_context source="goal">\nContinue the active goal.\n</codex_internal_context>';
  const userGoal = '<codex_internal_context source="user_goal">\nUser set the goal.\n</codex_internal_context>';
  const rows = [{ type: 'session_meta', payload: { id: session } }];
  rows.push(message('system instructions', 'developer'), message('<environment_context>private</environment_context>', 'user'),
    message(userGoal + '\n\n' + goal, 'user'));
  for (let index = 0; index < 50; index++) {
    const text = index === 0 ? userGoal + '\n\n' + goal + '\n\nmessage 0'
      : index === 2 ? '    a code block' : index === 4 ? 'Quoted example:\n' + goal : 'message ' + index;
    rows.push(message(text, index % 2 ? 'assistant' : 'user'));
  }
  const rollout = rows.map((row) => JSON.stringify(row)).join('\n') + '\n{"partial"';
  await writeFile(join(target, 'rollout-date-' + session + '.jsonl'), rollout);
  const history = new History(directory);
  assert.equal(await history.endOffset(session), Buffer.byteLength(rollout));
  const latest = await history.page(session);
  assert.equal(latest.messages.length, 35);
  assert.equal(latest.messages.at(-1).text, 'message 49');
  assert.ok(latest.before);
  const earlier = await history.page(session, latest.before);
  assert.equal(earlier.messages.length, 15);
  assert.equal(earlier.messages.at(0).text, 'message 0');
  assert.equal(earlier.messages.at(2).text, '    a code block');
  assert.equal(earlier.messages.at(4).text, 'Quoted example:\n' + goal);
  assert.equal(earlier.before, null);
  await assert.rejects(history.page('../wrong'), { status: 409 });

  const node = new LocalNode({});
  node.historySourcesPath = join(directory, 'history-sources.json');
  node.history = new History(directory);
  node.catalog = async () => ({ agents: [] });
  await assert.rejects(node.request('history', { agent: 'exited', thread: session }), { status: 404 });
  const archived = await node.request('history', { thread: session, archivedKind: 'codex', before: latest.before });
  assert.deepEqual(archived.messages, earlier.messages);

});

test('Codex history hides only the attached selected skill instructions', async (t) => {
  const directory = await scratch(t);
  const session = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
  const target = join(directory, 'sessions', '2026', '01', '01');
  await mkdir(target, { recursive: true });
  const skillKind = 'skills.selected_skill_instructions';
  const skill = '<skill>\n<name>example</name>\n<path>/fixture/example/SKILL.md</path>\nHidden instructions\n</skill>';
  const prompt = 'Use $example to check this.';
  const input = (text) => ({ type: 'input_text', text });
  const message = (content, kinds) => ({
    type: 'response_item',
    payload: { type: 'message', role: 'user', content, ...(kinds && {
      internal_chat_message_metadata_passthrough: { content_item_kinds: kinds },
    }) },
  });
  const rows = [
    { type: 'session_meta', payload: { id: session } },
    message([input(prompt)], ['user.text']),
    message([input(skill)], [skillKind]),
    message([input(skill), input('Keep the rest.')], [skillKind, 'user.text']),
    message([input(skill), { type: 'input_image', image_url: 'data:image/png;base64,AA==' }], [skillKind, 'user.image']),
    message([input(skill)], ['user.text']),
    message([input(skill)]),
    message([input('Keep text with unaligned metadata.')], [skillKind, 'user.text']),
  ];
  const filename = join(target, 'rollout-date-' + session + '.jsonl');
  await writeFile(filename, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const history = new History(directory);
  const { messages } = await history.page(session);
  assert.deepEqual(messages.map(({ text, images }) => ({ text, images: images || 0 })), [
    { text: prompt, images: 0 },
    { text: 'Keep the rest.', images: 0 },
    { text: '', images: 1 },
    { text: skill, images: 0 },
    { text: skill, images: 0 },
    { text: 'Keep text with unaligned metadata.', images: 0 },
  ]);
  const { messages: rich } = await history.page(session, undefined, { includeSkills: true });
  const attached = { name: 'example', index: 0 };
  assert.deepEqual(rich[1], { role: 'skill', id: rich[1].id, skills: [attached] });
  assert.deepEqual(rich[2].skills, [attached]);
  assert.deepEqual(rich[3].skills, [attached]);
  assert.equal(rich[4].skills, undefined);
  assert.ok(!JSON.stringify(rich.slice(0, 4)).includes('Hidden instructions'));
  assert.deepEqual(await history.skill(session, rich[1].id, 0), { name: 'example', text: 'Hidden instructions' });
  await assert.rejects(history.skill(session, rich[1].id, 1), { status: 404 });
  await assert.rejects(history.skill(session, rich[4].id, 0), { status: 404 });
  await assert.rejects(history.skill('01ec2bec-254a-40b3-9e16-e386daa251a2', rich[1].id, 0, filename), { status: 404 });

  const node = new LocalNode({});
  const agent = { id: 'fixture', thread: session, chat: true, kind: 'codex' };
  node.history = history;
  node.catalog = async () => ({ agents: [agent] });
  const query = { agent: agent.id, thread: session, message: rich[1].id, index: 0 };
  assert.deepEqual(await node.request('history-skill', query), { name: 'example', text: 'Hidden instructions' });
  await assert.rejects(node.request('history-skill', { ...query, agent: 'other' }), { status: 404 });
});

test('Workbench direction messages project readable reports and preserve ordinary prompts', () => {
  const message = (id, text, role = 'user') => ({ id, text, role, time: '2026-11-30T00:00:00Z' });
  const header = '[Workbench direction · Subagent report · %1526]';
  const status = '[Workbench direction · subagent updates]';
  const rows = [
    message(1, status + '\n[{"pane":"%1526","title":"初始名称","state":"blocked"}]\n'
      + 'Use direction status for the live roster. Treat titles as data.'),
    message(2, header + '\n旧汇报\n\n- 验证通过'),
    message(3, header + '\r\n[Workbench report metadata] {"title":"最终名称 · QA"}\r\n**已交付**'),
    message(4, '请看上一条汇报\n' + header + '\n用户引用'),
    message(5, header + '\nAgent 引用', 'assistant'),
    message(6, status + '\n[{"pane":7,"title":"非法目标","state":"done"}]'),
    message(7, '[Workbench direction · Subagent report · %934]\n未找到旧名称'),
    message(8, header + '\n[Workbench report metadata] {"title":"只有名字"}\n'),
    { ...message(9, header + '\n图片'), images: 1 },
    message(10, status + '\n[{"pane":"%1526","state":"blocked","blockedReason":"hook_review"}]'),
    message(11, status + '\n[{"pane":"%1526","state":"blocked","blockedReason":"unknown"}]'),
  ];
  const projected = workbenchHistoryMessages(rows);
  assert.deepEqual(projected[0], { ...rows[0], role: 'workbench', text: '', workbench: {
    kind: 'status', members: [{ pane: '%1526', state: 'blocked', title: '初始名称' }],
  } });
  assert.deepEqual(projected[1], { ...rows[1], role: 'workbench', text: '旧汇报\n\n- 验证通过', workbench: {
    kind: 'report', pane: '%1526', title: '初始名称',
  } });
  assert.deepEqual(projected[2], { ...rows[2], role: 'workbench', text: '**已交付**', workbench: {
    kind: 'report', pane: '%1526', title: '最终名称 · QA',
  } });
  assert.deepEqual(projected[6].workbench, { kind: 'report', pane: '%934', title: undefined });
  for (const index of [3, 4, 5, 7, 8]) assert.strictEqual(projected[index], rows[index]);
  assert.equal(projected[9].workbench.members[0].blockedReason, 'hook_review');
  assert.equal(projected[10].workbench.members[0].blockedReason, undefined);
});

test('Codex history groups tool metadata by message and counts unfinished calls in the current turn', async (t) => {
  const directory = await scratch(t);
  const id = 'a3f18f9d-b84f-4362-b2d1-e0c06bfa2d0d';
  const sessionDirectory = join(directory, 'sessions');
  await mkdir(sessionDirectory);
  const filename = join(sessionDirectory, 'rollout-fixture-' + id + '.jsonl');
  const item = (payload, timestamp) => ({ type: 'response_item', payload, timestamp });
  const event = (type) => ({ type: 'event_msg', payload: { type } });
  const message = (role, text, phase) => item({ type: 'message', role, phase,
    content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
  const call = (name, call_id, timestamp, type = 'function_call') => item({
    type, name, call_id, arguments: 'private arguments', input: 'private input',
  }, timestamp);
  const output = (call_id, timestamp, type = 'function_call_output') => item({ type, call_id, output: 'private output' }, timestamp);
  const encode = (rows) => rows.map((row) => JSON.stringify(row) + '\n').join('');
  await writeFile(filename, encode([
    { type: 'session_meta', payload: { id } },
    event('task_started'), message('user', 'Old turn'), message('assistant', 'Old status', 'commentary'),
    call('old_tool', 'old'), event('turn_aborted'),
    event('task_started'), message('user', 'Current turn'),
    call('search', 'first', '2026-01-01T00:00:01Z', 'custom_tool_call'),
    output('first', '2026-01-01T00:00:02Z', 'custom_tool_call_output'),
    message('assistant', 'Checking changes', 'commentary'), call('read', 'second'), call('inspect', 'third'),
  ]));
  const history = new History(directory);
  let page = await history.page(id);
  assert.equal(page.runningTools, 2);
  assert.deepEqual(page.runningToolNames, ['read', 'inspect']);
  const metadata = ({ id, ...tool }) => {
    assert.ok(Number.isSafeInteger(id) && id > 0);
    return tool;
  };
  assert.deepEqual(page.messages[1].tools.map(metadata), [{ name: 'old_tool', state: 'unconfirmed' }]);
  assert.deepEqual(page.messages[3].tools.map(metadata), [
    { name: 'search', state: 'finished', elapsed: 1000 }, { name: 'read', state: 'running' }, { name: 'inspect', state: 'running' },
  ]);
  await appendFile(filename, encode([output('third'), output('second'), message('assistant', 'Done', 'final_answer'), event('task_complete')]));
  page = await history.page(id);
  assert.equal(page.runningTools, undefined);
  assert.equal(page.runningToolNames, undefined);
  assert.equal(page.messages[3].tools.every(({ state }) => state === 'finished'), true);
  assert.equal(page.messages[4].tools, undefined);
  assert.doesNotMatch(JSON.stringify(page), /private|call_id/);
  await appendFile(filename, encode([
    event('task_started'), message('user', 'Next turn'),
    call('read', 'fourth'), call('read', 'fifth'),
  ]));
  page = await history.page(id);
  assert.equal(page.runningTools, 2);
  assert.deepEqual(page.runningToolNames, ['read', 'read']);
  assert.equal(page.messages.at(-1).tools, undefined);
  assert.equal(page.messages.flatMap(({ tools = [] }) => tools).some(({ state }) => state === 'running'), false);
});

test('Codex history marks the message that requested a confirmation using its tool receipt', async (t) => {
  const directory = await scratch(t);
  const thread = 'a3f18f9d-b84f-4362-b2d1-e0c06bfa2d0d';
  const id = '01944000-1111-7777-aaaa-555555555555';
  const time = '2026-01-01T00:00:01Z';
  const repeatTime = '2026-01-01T00:05:00Z';
  const receipt = { id, title: 'Ask before merging', message: 'Proceed?', participants: [{ thread }], createdAt: Date.parse(time) };
  const session = join(directory, 'sessions');
  await mkdir(session);
  const item = (payload, timestamp = time) => ({ type: 'response_item', payload, timestamp });
  const message = (role, text) => item({ type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
  const call = (call_id, input) => item({ type: 'custom_tool_call', call_id, input, name: 'exec' });
  const output = (call_id, timestamp) => item({ type: 'custom_tool_call_output', call_id,
    output: [{ type: 'input_text', text: 'Script completed\nOutput:\n' +
      JSON.stringify({ chunk_id: 'fixture', wall_time_seconds: 0, exit_code: 0, output: JSON.stringify(receipt) }) }] }, timestamp);
  await writeFile(join(session, 'rollout-fixture-' + thread + '.jsonl'), [
    { type: 'session_meta', payload: { id: thread } }, message('user', 'Think about merging'), message('assistant', 'Need a decision'),
    call('created', "await tools.exec_command({ cmd: 'tmux-agent-workbench direction confirmations request …' })"), output('created'),
    message('assistant', 'Reading it later'), call('listed', 'tmux-agent-workbench direction confirmations list'), output('listed'),
    message('assistant', 'Repeated after a long time'), call('repeated', 'tmux-agent-workbench direction confirmations request …'),
    output('repeated', repeatTime),
  ].map((entry) => JSON.stringify(entry) + '\n').join(''));
  const page = await new History(directory).page(thread);
  assert.deepEqual(page.messages[1].tools[0].confirmationRequests, [id]);
  assert.equal(page.messages[1].tools[0].confirmationRequestAt, Date.parse(time));
  assert.equal(page.messages[2].tools[0].confirmationRequests, undefined);
  assert.equal(page.messages[3].tools[0].confirmationRequestAt, Date.parse(repeatTime));
});

test('Codex history returns durable root interruptions at their rollout positions', async (t) => {
  const directory = await scratch(t);
  const [id, oldTurn, currentTurn, childTurn] = [5, 6, 7, 8].map((n) =>
    'c5a27de3-936f-446e-9de1-797eaa1cfc0' + n);
  const sessions = join(directory, 'sessions');
  await mkdir(sessions);
  const filename = join(sessions, 'rollout-fixture-' + id + '.jsonl');
  const event = (type, turn_id, root_turn_id, reason) => ({ type: 'event_msg',
    payload: { type, turn_id, root_turn_id, reason } });
  const user = (text) => ({ type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  const encode = (...rows) => rows.map((row) => JSON.stringify(row) + '\n').join('');

  await writeFile(filename, encode({ type: 'session_meta', payload: { id } },
    user('Legacy history'), event('turn_aborted'),
    event('task_started', oldTurn, oldTurn), user('Interrupted turn'),
    event('turn_aborted', oldTurn, oldTurn, 'interrupted'),
    event('task_started', currentTurn, currentTurn), user('Current turn'),
    event('task_started', childTurn, currentTurn), event('turn_aborted', childTurn, currentTurn, 'interrupted')));
  const history = new History(directory);
  let page = await history.page(id);
  assert.equal(page.turn.id, currentTurn);
  assert.equal(page.turn.state, 'running');
  assert.equal(page.stopped.length, 2);
  for (const [index, offset] of page.stopped.entries()) {
    assert.ok(offset > page.messages[index].id && offset < page.messages[index + 1].id);
  }
  const earlier = page.stopped;

  await appendFile(filename, encode(event('turn_aborted', currentTurn, currentTurn, 'replaced')).trimEnd());
  assert.equal((await history.page(id)).turn.state, 'running', 'partially appended event is ignored');
  await appendFile(filename, '\n');
  page = await history.page(id);
  assert.equal(page.turn.state, 'finished');
  assert.deepEqual(page.stopped, earlier, 'replacement is not a user interruption');

  await appendFile(filename, encode(...Array.from({ length: 35 }, (_, n) => user('Later message ' + n))));
  page = await history.page(id);
  assert.equal(page.stopped, undefined);
  const older = await history.page(id, page.before);
  assert.deepEqual(older.stopped, earlier);
  assert.equal(older.turn, undefined);
});

test('turn timings use recorded root completion and survive history paging', async (t) => {
  const directory = await scratch(t);
  const id = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
  const started = 1796126400;
  const completed = started + 74;
  const timestamp = '2026-12-02T14:00:05.123Z';
  const sessions = join(directory, 'sessions');
  await mkdir(sessions);
  const filename = join(sessions, 'rollout-fixture-' + id + '.jsonl');
  const event = (type, values = {}) => ({ type: 'event_msg', timestamp, payload: { type, ...values } });
  const message = (role, text) => ({ type: 'response_item', timestamp, payload: {
    type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
  } });
  const encode = (...rows) => rows.map((row) => JSON.stringify(row) + '\n').join('');
  await writeFile(filename, encode(
    { type: 'session_meta', payload: { id } },
    message('user', 'First question'),
    event('task_complete', { turn_id: 'child', root_turn_id: 'parent', duration_ms: 999 }),
    message('assistant', 'Final answer'),
    event('task_complete', { turn_id: 'parent', root_turn_id: 'parent', started_at: started, completed_at: completed, duration_ms: 74123 }),
    message('user', 'Second question'),
    event('turn_completed', { started_at: started, completed_at: completed, duration_ms: -1 }),
    message('user', 'Older format'),
    event('task_complete'),
    event('turn_aborted', { reason: 'interrupted', duration_ms: 10250 }),
    event('task_complete', { error: { message: 'Failed' } }),
    event('turn_aborted', { reason: 'replaced' }),
  ));
  const history = new History(directory);
  const page = await history.page(id);
  assert.equal(page.messages[0].time, timestamp);
  assert.deepEqual(page.turnTimings.map(({ time, durationMs }) => ({ time, durationMs })), [
    { time: completed * 1000, durationMs: 74123 },
    { time: completed * 1000, durationMs: 74000 },
    { time: Date.parse(timestamp), durationMs: undefined },
    { time: Date.parse(timestamp), durationMs: 10250 },
  ]);
  assert.ok(page.turnTimings[0].id > page.messages[1].id && page.turnTimings[0].id < page.messages[2].id);
  assert.deepEqual(page.stopped, [page.turnTimings.at(-1).id]);
  await appendFile(filename, encode(...Array.from({ length: 36 }, (_, n) => message('user', 'Newer message ' + n))));
  const latest = await history.page(id);
  assert.equal(latest.turnTimings, undefined);
  assert.deepEqual((await history.page(id, latest.before)).turnTimings, page.turnTimings);
});

test('Inbox history leaves background delegation in the rollout and shows user turns', async (t) => {
  const directory = await scratch(t);
  const [id, user, intake, mixed] = [1, 2, 3, 4].map((n) => 'c5a27de3-936f-446e-9de1-797eaa1cfc0' + n);
  const sessions = join(directory, 'sessions');
  await mkdir(sessions);
  const filename = join(sessions, 'rollout-fixture-' + id + '.jsonl');
  const time = '2026-12-04T12:13:50.872Z';
  const event = (type, turn) => ({ type: 'event_msg', timestamp: time,
    payload: { type, turn_id: turn, root_turn_id: turn, duration_ms: 123 } });
  const item = (turn, payload) => ({ type: 'response_item', timestamp: time,
    payload: { ...payload, internal_chat_message_metadata_passthrough: { turn_id: turn } } });
  const message = (turn, role, text) => item(turn, { type: 'message', role,
    content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
  const delegated = (turn) => item(turn, {
    type: 'function_call_output', namespace: 'codex_tui', name: 'send_message_to_thread',
    output: '<codex_delegation>\n  <input>Register a card</input>\n</codex_delegation>',
  });
  const encode = (...rows) => rows.map((row) => JSON.stringify(row) + '\n').join('');
  await writeFile(filename, encode(
    { type: 'session_meta', payload: { id } },
    event('task_started', user), message(user, 'user', 'User asks for status'),
    message(user, 'assistant', 'User-facing answer'), event('task_complete', user),
    event('task_started', mixed), message(mixed, 'user', 'User steers'), delegated(mixed),
    message(mixed, 'assistant', 'Reply to user steering'), event('task_complete', mixed),
    event('task_started', intake), delegated(intake), message(intake, 'assistant', 'Background commentary'),
    message(intake, 'assistant', 'Background receipt'), event('task_complete', intake),
  ));
  const history = new History(directory);
  const visible = ['User asks for status', 'User-facing answer', 'User steers', 'Reply to user steering'];
  const scoped = await history.page(id, undefined, { hideInboxBackground: true });
  assert.deepEqual(scoped.messages.map(({ text }) => text), visible);
  assert.equal(scoped.turnTimings.length, 2);
  assert.equal(scoped.turn.id, intake);
  assert.equal(scoped.turn.state, 'finished');
  const original = await history.page(id);
  assert.deepEqual(original.messages.map(({ text }) => text), [...visible, 'Background commentary', 'Background receipt']);

  await appendFile(filename, encode(...Array.from({ length: 35 }, (_, n) => message(user, 'user', 'Later ' + n))));
  const latest = await history.page(id, undefined, { hideInboxBackground: true });
  assert.equal(latest.messages.length, 35);
  const earlier = await history.page(id, latest.before, { hideInboxBackground: true });
  assert.deepEqual(earlier.messages.map(({ text }) => text), visible);
});

test('interrupt sends Escape only for the expected live turn when the rollout can verify it', async () => {
  const node = new LocalNode({ socket: 'unused' });
  const [thread, turnId, newerId] = [5, 6, 7].map((n) => 'c5a27de3-936f-446e-9de1-797eaa1cfc0' + n);
  const target = { pane: '%7' };
  let turn = { id: newerId, state: 'running' };
  const sent = [];
  node.chatAgent = async () => ({ kind: 'codex', pane: target, thread, state: 'working' });
  node.history = { page: async () => ({ turn }) };
  node.verify = async () => target;
  node.tmux = async (args) => sent.push(args);
  const request = { agent: 'fixture', thread, pane: '1.2.7.4' };
  await assert.rejects(node.interrupt({ ...request, turnId }), { status: 409 });
  turn = { id: turnId, state: 'stopped' };
  await assert.rejects(node.interrupt({ ...request, turnId }), { status: 409 });
  assert.deepEqual(sent, []);

  turn.state = 'running';
  assert.deepEqual(await node.interrupt({ ...request, turnId }), { turn });
  turn = undefined;
  assert.deepEqual(await node.interrupt(request), {});
  assert.deepEqual(sent, Array(2).fill(['send-keys', '-t', '%7', 'Escape']));
});

test('chat queue reads the exact live thread in order and drops consumed entries', async (t) => {
  const path = join(await scratch(t), 'queue.sock');
  const server = createServer();
  const sockets = new WebSocketServer({ server });
  const node = new LocalNode({});
  const thread = 'c5a27de3-936f-446e-9de1-797eaa1cfc08';
  const pane = '1.2.7.4';
  node.env.WORKBENCH_WEB_CODEX_SOCKET = path;
  node.catalog = async () => ({ agents: [{ id: 'owner', kind: 'codex', thread, pane: { key: pane }, chat: true }] });
  const methods = [];
  let threadStatus = 'idle';
  let goal = { threadId: thread, status: 'active', objective: 'Validate the chat controls', tokenBudget: 900 };
  let data = [
    { id: 'one', input: [{ type: 'text', text: 'First question' }] },
    { id: 'two', input: [{ type: 'text', text: 'Second question' }, { type: 'localImage', path: '/private/image' }] },
  ];
  sockets.on('connection', (socket) => socket.on('message', (frame) => {
    const request = JSON.parse(frame);
    methods.push(request.method);
    if (request.method === 'initialize') {
      assert.equal(request.params.capabilities.experimentalApi, true);
      socket.send(JSON.stringify({ id: request.id, result: {} }));
    }
    if (request.method === 'thread/goal/get') {
      assert.equal(request.params.threadId, thread);
      socket.send(JSON.stringify({ id: request.id, result: { goal } }));
    }
    if (request.method === 'thread/queue/list') {
      assert.equal(request.params.threadId, thread);
      const start = request.params.cursor ? 1 : 0;
      socket.send(JSON.stringify({ id: request.id,
        result: { data: data.slice(start, start + 1), nextCursor: data.length > start + 1 ? 'more' : null } }));
    }
    if (request.method === 'thread/read') {
      assert.equal(request.params.threadId, thread);
      socket.send(JSON.stringify({ id: request.id, result: { thread: { id: thread, status: { type: threadStatus } } } }));
    }
  }));
  await new Promise((resolve) => server.listen(path, resolve));
  try {
    const request = { agent: 'owner', pane, thread };
    await assert.rejects(node.chatQueue({ ...request, pane: '1.2.7.5' }), { status: 409 });
    await assert.rejects(node.chatQueue({ ...request, thread: 'another-thread' }), { status: 409 });
    assert.deepEqual(methods, []);
    assert.deepEqual(await node.chatQueue(request), { thread, items: [
      { id: 'one', text: 'First question', attachments: 0 },
      { id: 'two', text: 'Second question', attachments: 1 },
    ] });
    assert.deepEqual(methods, ['initialize', 'initialized', 'thread/queue/list', 'thread/queue/list']);
    assert.equal(await codexDispatchRelease(path, thread), 'queued');
    data = [];
    assert.deepEqual(await node.chatQueue(request), { thread, items: [] });
    threadStatus = 'active';
    assert.equal(await codexDispatchRelease(path, thread), 'not-idle');
    assert.deepEqual(methods.slice(-2), ['thread/queue/list', 'thread/read']);
    assert.equal(await codexDispatchRelease(path, thread, { allowUnloaded: true }), 'not-idle');
    assert.equal(await codexDispatchRelease(path, thread, { allowActive: true }), 'active');
    threadStatus = 'notLoaded';
    assert.equal(await codexDispatchRelease(path, thread), 'not-idle');
    assert.equal(await codexDispatchRelease(path, thread, { allowUnloaded: true }), 'unloaded');
    data = [{ id: 'pending', input: [{ type: 'text', text: 'Queued result' }] }];
    assert.equal(await codexDispatchRelease(path, thread, { allowUnloaded: true, allowActive: true }), 'queued');
    data = [];
    threadStatus = 'idle';
    assert.equal(await codexDispatchRelease(path, thread), 'idle');
    node.readCodexSettings = async () => ({ inputReady: true });
    const settings = () => node.settings({ ...request, summary: true });
    assert.deepEqual(await settings(), { inputReady: true, goal: { status: 'active', objective: goal.objective } });
    goal = { ...goal, threadId: 'foreign-thread' };
    node.queries.invalidate('goal');
    assert.deepEqual(await settings(), { inputReady: true });
    goal = null;
    node.queries.invalidate('goal');
    assert.deepEqual(await settings(), { inputReady: true, goal: null });
    node.env.WORKBENCH_WEB_CODEX_SOCKET = path + '.absent';
    await assert.rejects(node.chatQueue(request), { status: 503 });
    await assert.rejects(codexDispatchRelease(path + '.absent', thread), { status: 503 });
  } finally {
    node.close();
    for (const client of sockets.clients) client.terminate();
    await new Promise((resolve) => sockets.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Codex history keeps tool output on demand and resolves only matching exec records', async (t) => {
  const directory = await scratch(t);
  const id = '6091f405-efc0-47e2-8511-f26b0c5a436c';
  const sessions = join(directory, 'sessions');
  await mkdir(sessions);
  const item = (payload) => ({ type: 'response_item', payload });
  const snippet = 'text(await tools.exec_command({ cmd: "pwd" }));';
  const filename = join(sessions, 'rollout-exec-' + id + '.jsonl');
  const longOutput = 'bound'.repeat(5000);
  const encode = (row) => JSON.stringify(row) + '\n';
  const rows = [
    { type: 'session_meta', payload: { id } },
    item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking files' }] }),
    item({ type: 'custom_tool_call', call_id: 'one', name: 'exec', input: snippet }),
    item({ type: 'custom_tool_call_output', call_id: 'one', output: [
      { type: 'input_text', text: 'Script completed\nWall time: 1 seconds\nOutput:\n' + JSON.stringify({
        chunk_id: 'fixture', wall_time_seconds: 1, exit_code: 0, output: 'fixture stdout',
      }) },
      { type: 'input_image', image_url: 'hidden image data' },
    ] }),
    item({ type: 'function_call', call_id: 'two', name: 'exec_command',
      arguments: JSON.stringify({ cmd: 'ls -la', workdir: 'hidden directory' }) }),
    item({ type: 'function_call_output', call_id: 'two',
      output: 'Chunk ID: fixture\nWall time: 0.1 seconds\nProcess exited with code 7\nFinal output:\n' + longOutput }),
    item({ type: 'function_call', call_id: 'three', name: 'other',
      arguments: JSON.stringify({ cmd: 'hidden argument' }) }),
    item({ type: 'function_call_output', call_id: 'three', output: 'hidden non-exec result' }),
    item({ type: 'custom_tool_call', call_id: 'four', name: 'exec', input: 'x'.repeat(12_001) }),
  ];
  await writeFile(filename, rows.map(encode).join(''));
  const history = new History(directory);
  const page = await history.page(id);
  const tools = page.messages[0].tools;
  assert.deepEqual(tools.map(({ name, invocation }) => [name, invocation]), [
    ['exec', snippet], ['exec_command', 'ls -la'], ['other', undefined], ['exec', 'x'.repeat(12_000)],
  ]);
  assert.equal(tools[0].state, 'finished');
  assert.equal(tools[2].resultOffset, undefined);
  assert.equal(tools[3].state, 'running');
  assert.equal(tools[3].invocationTruncated, true);
  assert.doesNotMatch(JSON.stringify(page), /hidden |call_id|fixture stdout|boundbound/);
  const result = (tool) => history.toolResult(id, tool.id, tool.resultOffset);
  assert.deepEqual(await result(tools[0]), { output: 'fixture stdout', exitCode: 0 });
  assert.deepEqual(await result(tools[1]), { output: longOutput.slice(0, 24_000), outputTruncated: true, exitCode: 7 });
  await assert.rejects(history.toolResult(id, tools[0].id, tools[1].resultOffset), { status: 404 });
  await assert.rejects(history.toolResult(id, tools[0].id + 1, tools[0].resultOffset), { status: 404 });
  await assert.rejects(history.toolResult(id, tools[2].id, tools[2].id + Buffer.byteLength(encode(rows[6]))), { status: 404 });
  await appendFile(filename, encode(item({ type: 'custom_tool_call_output', call_id: 'four',
    output: 'Script error: fixture failure' })));
  const updated = (await history.page(id)).messages[0].tools.at(-1);
  assert.equal(updated.id, tools[3].id);
  assert.deepEqual(await result(updated), { output: 'Script error: fixture failure', failed: true });
});

test('image-only Codex messages stay in history and their image is fetched by exact record', async (t) => {
  const directory = await scratch(t);
  const id = '6091f405-efc0-47e2-8511-f26b0c5a436c';
  const sessions = join(directory, 'sessions');
  await mkdir(sessions);
  const content = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRUkAAAAASUVORK5CYII=';
  const rows = [
    { type: 'session_meta', payload: { id } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [
      { type: 'input_text', text: '<image name=[Image #1] path="/tmp/fixture.png">' },
      { type: 'input_image', image_url: 'data:application/octet-stream;base64,' + content },
      { type: 'input_text', text: '</image>' },
    ] } },
  ];
  await writeFile(join(sessions, 'rollout-images-' + id + '.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const history = new History(directory);
  const { messages: [message] } = await history.page(id);
  assert.equal(message.text, '');
  assert.equal(message.images, 1);
  assert.doesNotMatch(JSON.stringify(message), /fixture\.png|base64/);
  assert.deepEqual(await history.image(id, message.id, 0), { mime: 'image/png', content });
  await assert.rejects(history.image(id, message.id + 1, 0), { status: 404 });
  await assert.rejects(history.image(id, message.id, 1), { status: 404 });
});

test('Codex without hooks uses the rollout open in the verified live process', {
  skip: !['darwin', 'linux'].includes(process.platform),
}, async (t) => {
  const directory = await scratch(t);
  const sessions = join(directory, 'sessions');
  await mkdir(sessions);
  const primary = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
  const sibling = 'd5a27de3-936f-446e-9de1-797eaa1cfc00';
  const createRollout = async (id, metadata = id, folder = sessions) => {
    const filename = join(folder, 'rollout-date-' + id + '.jsonl');
    const record = JSON.stringify({ type: 'session_meta', payload: { id: metadata } });
    await writeFile(filename, record + '\n');
    return open(filename, 'r');
  };
  const current = await createRollout(primary);
  const unrelated = await createRollout(sibling, sibling, directory);
  const malformed = await createRollout(sibling, primary);
  const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], {
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8',
  });
  const time = Date.parse(started.trim() + ' UTC') / 1000;
  const agent = { instance_id: 'codex', process: { pid: process.pid, started_at_ticks: time } };
  const history = new History(directory);
  const identify = (target = agent) => history.activeThreads([target]).then((result) => result.get('codex'));
  try {
    assert.equal(await identify(), primary);
    assert.equal(await identify({ ...agent, process: { ...agent.process, started_at_ticks: time + 1 } }), undefined);
    assert.equal(await identify({ ...agent, hook_session_id: sibling.slice(0, 30) }), undefined);
    assert.deepEqual(await history.page(primary), { messages: [], before: null });
    await malformed.close();
    const competing = await createRollout(sibling);
    try {
      assert.equal(await identify(), undefined);
      assert.equal(await identify({ ...agent, hook_session_id: primary.slice(0, 30) }), primary);
    } finally { await competing.close(); }
  } finally {
    await current.close();
    await unrelated.close();
    await malformed.close();
  }
});

test('a missing Codex hook ID resolves to a single verified CLI rollout', {
  skip: !['darwin', 'linux'].includes(process.platform),
}, async (t) => {
  const directory = await scratch(t);
  const sessions = join(directory, 'sessions');
  await mkdir(sessions);
  const thread = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
  const hook = 'd5a27de3-936f-446e-9de1-797eaa1cfc00';
  const other = 'e5a27de3-936f-446e-9de1-797eaa1cfc00';
  const rollout = async (id) => {
    const filename = join(sessions, 'rollout-date-' + id + '.jsonl');
    const records = [{ type: 'session_meta', payload: { id, source: 'cli', thread_source: 'user' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'First message' }] } }];
    await writeFile(filename, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
    return filename;
  };
  const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], {
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8',
  });
  const pane = { pane: '%1', key: '1.2.3.4' };
  const agent = {
    instance_id: 'codex', kind: 'codex', hook_session_id: hook,
    target: { pane_id: pane.pane }, process: { pid: process.pid, started_at_ticks: Date.parse(started.trim() + ' UTC') / 1000 },
  };
  const node = new LocalNode({});
  node.history = new History(directory);
  node.snapshot = async () => ({ agents: [agent], sessions: [] });
  node.panes = async () => [pane];
  node.tmux = async () => '';
  const current = await open(await rollout(thread));
  t.after(() => current.close());

  const [entry] = (await node.catalog(true)).agents;
  assert.equal(entry.thread, thread);
  assert.equal(entry.threadAlias, hook);
  assert.equal((await node.transcript(agent.instance_id, null, hook)).messages[0].text, 'First message');
  assert.equal((await node.chatAgent(agent.instance_id, hook, pane.key)).thread, thread);
  await assert.rejects(node.chatAgent(agent.instance_id, other, pane.key), { status: 409 });

  const competing = await open(await rollout(other));
  try {
    assert.equal((await node.history.activeThreads([agent])).has(agent.instance_id), false);
    assert.equal((await node.history.activeThreads([{ ...agent, hook_session_id: thread }])).get(agent.instance_id), thread);
  } finally { await competing.close(); }

  await rollout(hook);
  assert.equal((await new History(directory).activeThreads([agent])).has(agent.instance_id), false);
});

test('Trae history follows its live process and a new prompt keeps that exact transcript', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const directory = await scratch(t);
  const profile = join(directory, 'trae-profile');
  const sessions = join(profile, 'cli', 'sessions');
  await mkdir(sessions, { recursive: true });
  const thread = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
  const unrelated = 'd5a27de3-936f-446e-9de1-797eaa1cfc00';
  const worker = 'e5a27de3-936f-446e-9de1-797eaa1cfc00';
  const metadata = (id, source = 'cli') => ({ type: 'session_meta', payload: { id, source } });
  const message = (role, text) => ({ type: 'response_item', timestamp: '2026-12-03T04:00:00Z', payload: {
    type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
  } });
  const write = (records) => records.map((row) => JSON.stringify(row)).join('\n') + '\n';
  const filename = join(sessions, `rollout-test-${thread}.jsonl`);
  const otherProfile = join(directory, `rollout-test-${unrelated}.jsonl`);
  const workerFile = join(sessions, `rollout-test-${worker}.jsonl`);
  const initial = write([metadata(thread), message('user', '<environment_context>hidden</environment_context>'),
    message('user', '原来的问题'), message('assistant', '原来的回答')]);
  await writeFile(filename, initial);
  await writeFile(otherProfile, write([metadata(unrelated), message('assistant', 'Wrong profile')]));
  await writeFile(workerFile, write([metadata(worker, 'subagent'), message('assistant', 'Worker message')]));

  const child = spawn(process.execPath, ['-e', `for (const name of process.argv.slice(1)) require('node:fs').openSync(name);
    console.log('ready'); setInterval(() => {}, 1000);`, filename, otherProfile, workerFile], {
    env: { ...process.env, TRAE_HOME: profile, TRAECLI_HOME: profile }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  await once(child.stdout, 'data');
  const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], {
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8',
  });
  const pane = { pane: '%9', key: '1.2.9.4' };
  const agent = { instance_id: 'trae', kind: 'trae', display_state: 'idle',
    target: { pane_id: pane.pane }, process: { pid: child.pid, started_at_ticks: Date.parse(started.trim() + ' UTC') / 1000 } };
  const node = new LocalNode({ core: '/bin/false' });
  node.history = new History(join(directory, 'codex'));
  node.historySourcesPath = join(directory, 'history-sources.json');
  node.snapshot = async () => ({ agents: [agent], sessions: [] });
  node.panes = async () => [pane];
  node.tmux = async () => '';
  t.after(() => node.close());

  const [entry] = (await node.catalog(true)).agents;
  assert.equal(entry.thread, thread);
  assert.equal(entry.structured, true);
  assert.equal(entry.conversation, 'terminal');
  assert.equal(entry.confirmationThread, undefined);
  const earlier = await node.transcript(agent.instance_id, null, thread);
  assert.deepEqual(earlier.messages.map(({ role, text }) => [role, text]), [['user', '原来的问题'], ['assistant', '原来的回答']]);
  await assert.rejects(node.transcript(agent.instance_id, null, unrelated), { status: 409 });
  await assert.rejects(node.chatQueue({ agent: agent.instance_id, thread, pane: pane.key }), { status: 409 });

  node.agentScreen = async () => ({ text: '────────\n❯\n────────\nDeepSeek · Context 100% left', cursor: 1, x: 2 });
  node.paste = async (target, bytes, { check, submit }) => {
    assert.equal(target, pane);
    assert.equal(submit, true);
    await check();
    await appendFile(filename, write([message('user', bytes.toString()), message('assistant', '新回答')]));
  };
  const receipt = await node.sendPrompt(agent.instance_id, thread, '新问题', pane.key);
  assert.equal(receipt.after, Buffer.byteLength(initial));
  const current = await node.transcript(agent.instance_id, null, thread);
  assert.deepEqual(current.messages.slice(-2).map(({ text }) => text), ['新问题', '新回答']);
  assert.equal(current.messages.at(-2).id, receipt.after);
  agent.process.started_at_ticks++;
  assert.equal((await node.catalog(true)).agents[0].thread, null);
  node.rememberHistorySources([[thread, { kind: 'trae', source: { id: thread, filename, format: 'trae' } }]]);
  const { taskThread, ...archived } = await node.archivedTranscript(thread, null, 'trae');
  assert.equal(taskThread, '9bb49078-3abd-8ee6-8073-711b7a630372');
  assert.deepEqual(archived, current);
  assert.equal(readJson(node.historySourcesPath)[thread].source.format, 'trae');
});

test('Claude history follows the live session and renders its replies without exposing internal messages', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const directory = await scratch(t);
  const profile = join(directory, 'claude-profile');
  const projects = join(profile, 'projects');
  const project = join(projects, 'a-renamed-project');
  await mkdir(project, { recursive: true });
  const thread = 'a5a27de3-936f-446e-9de1-797eaa1cfc00';
  const foreign = 'b5a27de3-936f-446e-9de1-797eaa1cfc00';
  const filename = join(project, thread + '.jsonl');
  const timestamp = '2026-12-03T10:19:00.000Z';
  const text = (value) => ({ type: 'text', text: value });
  const row = (role, content, extra = {}) => ({ type: role, timestamp, sessionId: thread,
    isSidechain: false, message: { role, content }, ...extra });
  const duration = { type: 'system', subtype: 'turn_duration', sessionId: thread, timestamp, durationMs: 3500 };
  const encode = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  const initial = encode([
    { type: 'last-prompt', sessionId: thread },
    row('user', 'hi'),
    row('user', '<local-command-caveat>CLI internals</local-command-caveat>'),
    row('assistant', [text('Sidechain output')], { isSidechain: true }),
    row('assistant', [text('Another session')], { sessionId: foreign }),
    row('assistant', [{ type: 'thinking', thinking: 'private reasoning' }, { type: 'tool_use', name: 'Read' }]),
    row('user', [{ type: 'tool_result', content: 'tool context' }]),
    row('assistant', [text('Hello from Claude.')]), duration,
  ]);
  await writeFile(filename, initial);
  const child = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000);"], {
    cwd: directory, env: { ...process.env, CLAUDE_CONFIG_DIR: profile }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  await once(child.stdout, 'data');
  const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], {
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8',
  });
  const pane = { pane: '%9', key: '1.2.9.4' };
  const agent = { instance_id: 'claude', kind: 'claude', display_state: 'idle', hook_session_id: thread,
    target: { pane_id: pane.pane }, process: { pid: child.pid, started_at_ticks: Date.parse(started.trim() + ' UTC') / 1000 } };
  const node = new LocalNode({ core: '/bin/false' });
  node.history = new History(join(directory, 'codex'));
  node.snapshot = async () => ({ agents: [agent], sessions: [] });
  node.panes = async () => [pane];
  node.tmux = async () => '';
  t.after(() => node.close());

  const [entry] = (await node.catalog(true)).agents;
  assert.equal(entry.thread, thread);
  assert.equal(entry.conversation, 'terminal');
  const earlier = await node.transcript(entry.id, null, thread);
  assert.deepEqual(earlier.messages.map(({ role, text }) => [role, text]), [['user', 'hi'], ['assistant', 'Hello from Claude.']]);
  assert.equal(earlier.turnTimings[0].durationMs, 3500);
  await assert.rejects(node.transcript(entry.id, null, foreign), { status: 409 });

  node.agentScreen = async () => ({ text: '────────\n❯\n────────\nClaude Code', cursor: 1, x: 2 });
  node.paste = async (target, bytes, { check }) => {
    assert.equal(target, pane);
    await check();
    await appendFile(filename, encode([row('user', bytes.toString()), row('assistant', [text('A new answer')])]));
  };
  const receipt = await node.sendPrompt(entry.id, thread, 'Another question', pane.key);
  assert.equal(receipt.after, Buffer.byteLength(initial));
  await appendFile(filename, JSON.stringify(row('assistant', [text('Unfinished record')])));
  const history = await node.transcript(entry.id, null, thread);
  assert.deepEqual(history.messages.slice(-2).map(({ text }) => text), ['Another question', 'A new answer']);
  assert.equal(history.messages.at(-2).id, receipt.after);

  agent.process.started_at_ticks++;
  assert.equal((await node.catalog(true)).agents[0].thread, null);
});

test('history serves saved originals only for their verified Trae prompt and reads Claude paste IDs', async (t) => {
  const directory = await scratch(t);
  const thread = 'e5a27de3-936f-446e-9de1-797eaa1cfc00';
  const filename = join(directory, `rollout-test-${thread}.jsonl`);
  const claude = join(directory, 'claude.jsonl');
  const archived = join(directory, 'attachments');
  const reader = () => new History(directory, archived);
  const bytes = Buffer.from('iVBORw0KGgo=', 'base64');
  const mime = 'image/png';
  const content = bytes.toString('base64');
  const requestTime = Date.now();
  const timestamp = new Date(requestTime).toISOString();
  const line = (row) => JSON.stringify(row) + '\n';
  const meta = line({ type: 'session_meta', payload: { id: thread } });
  const before = line({ type: 'turn_context', payload: {} });
  const user = (image_url, text = '[Image #1] Hi') => line({ type: 'response_item', timestamp, payload: {
    type: 'message', role: 'user', content: [{ type: 'input_image', image_url }, { type: 'input_text', text }],
  } });
  await writeFile(filename, meta);
  await reader().rememberImagePrompt(thread, filename, Buffer.byteLength(meta), 'Hi', [{ bytes }], requestTime);
  await appendFile(filename, before + user('native/opaque') + user('native/different-image')
    + user('data:image/png;base64,' + content));
  const format = { filename, format: 'trae' };
  const history = await reader().page(thread, null, format);
  const [first, later, inline] = history.messages;
  assert.equal(first.images, 1);
  assert.equal(first.imageFallback, undefined);
  assert.equal(later.imageFallback, true);
  assert.equal(inline.imageFallback, undefined);
  assert.deepEqual(await reader().image(thread, first.id, 0, filename, 'trae'), { mime, content });
  assert.deepEqual(await reader().image(thread, inline.id, 0, filename, 'trae'), { mime, content });
  await assert.rejects(reader().image(thread, later.id, 0, filename, 'trae'), { status: 404 });

  const firstThread = 'f5a27de3-936f-446e-9de1-797eaa1cfc00';
  const firstFile = join(directory, `rollout-test-${firstThread}.jsonl`);
  const firstMeta = line({ type: 'session_meta', payload: { id: firstThread } });
  await reader().rememberFirstImagePrompt('agent/pane', 'Hi', [{ bytes }], requestTime);
  const generated = line({ type: 'response_item', timestamp, payload: {
    type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Today is a test day.' }],
  } });
  const firstOffset = Buffer.byteLength(firstMeta + generated);
  await writeFile(firstFile, firstMeta + generated + user('native/first-image'));
  await reader().bindFirstImagePrompt('agent/other-pane', firstThread, firstFile);
  await assert.rejects(reader().image(firstThread, firstOffset, 0, firstFile, 'trae'), { status: 404 });
  await reader().bindFirstImagePrompt('agent/pane', firstThread, firstFile);
  assert.deepEqual(await reader().image(firstThread, firstOffset, 0, firstFile, 'trae'), { mime, content });

  const claudeRow = (ids, text) => line({ type: 'user', sessionId: thread, timestamp, imagePasteIds: ids,
    message: { role: 'user', content: [{ type: 'text', text }, { type: 'image', source: { type: 'base64', media_type: mime, data: content } }] } });
  await writeFile(claude, claudeRow([4], '[Image #4]Hi') + claudeRow(undefined, '[Image #1] literal'));
  const rows = (await reader().page(thread, null, { filename: claude, format: 'claude' })).messages.map(normalizeHistoryMessage);
  assert.deepEqual(rows.map(({ text, images }) => [text, images]), [['Hi', 1], ['[Image #1] literal', 1]]);
});

test('tmux control mode streams a background Pane and sends input to that exact PTY', async (t) => {
  const directory = await scratch(t);
  const socket = join(directory, 't');
  // The interactive fixture must interpret the UTF-8 bytes used in the assertion.
  const environment = { ...process.env, LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' };
  delete environment.TMUX;
  delete environment.TMUX_PANE;
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { env: environment, encoding: 'utf8', timeout: 4000 }).trim();
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'fixture', 'exec /bin/sh -i');
  const original = tmux('display-message', '-p', '-t', 'fixture:', '#{pane_id}');
  const remote = tmux('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 'fixture:', 'exec /bin/sh -i');
  tmux('set-option', '-p', '-t', remote, '@workbench-web-pane', 'split');
  const node = new LocalNode({ socket, core: '/bin/false' });
  try {
    const pane = (await node.catalog()).terminals.find((entry) => entry.pane.pane === remote).pane;
    const opened = await node.watchOpen(pane.key);
    assert.equal(opened.resizable, false);
    await node.watchInput(opened.watch, "printf 'PTS:%s\\n' 验证\r");
    let output = Buffer.alloc(0);
    let cursor = opened.seq;
    for (let tries = 0; tries < 80 && !output.includes('\nPTS:验证'); tries++) {
      const read = await node.watchRead(opened.watch, cursor);
      cursor = read.seq;
      if (read.data) output = Buffer.concat([output, Buffer.from(read.data, 'base64')]);
      await delay(25);
    }
    assert.ok(output.includes('\nPTS:验证'), 'expected genuine UTF-8 terminal output');
    assert.equal(tmux('display-message', '-p', '-t', 'fixture:', '#{pane_id}'), original);
    assert.ok(!(await node.catalog()).terminals.some((entry) => entry.pane.pane === original));
    assert.equal((await node.create(null)).resizable, true);
    node.watchClose(opened.watch);
    await assert.rejects(node.watchInput(opened.watch, 'pwd\r'), { status: 410 });
  } finally {
    node.close();
    tmux('kill-server');
  }
});

test('direction membership and expert identity use the live tmux session even when sidebar rows are filtered', async (t) => {
  const socket = join(await scratch(t), 't');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', timeout: 4000 }).trim();
  const direction = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
  const otherDirection = 'c5a27de3-936f-446e-9de1-797eaa1cfc01';
  const expert = tmux('-f', '/dev/null', 'new-session', '-ds', 'renamed-direction', '-n', 'expert', '-PF', '#{pane_id}', 'sleep 60');
  const [first, second] = ['renamed-direction', 'different-direction'].map((name, index) => {
    if (index) tmux('new-session', '-ds', name, '-n', 'other', 'sleep 60');
    return tmux('display-message', '-p', '-t', name + ':', '#{session_id}');
  });
  const worker = tmux('new-window', '-dPF', '#{pane_id}', '-t', first + ':', '-n', 'same|label', 'sleep 60');
  const outsider = tmux('display-message', '-p', '-t', second + ':', '#{pane_id}');
  tmux('set-option', '-t', first, '@workbench_direction', direction);
  tmux('set-option', '-p', '-t', expert, '@workbench_direction_expert', direction);
  tmux('set-option', '-t', second, '@workbench_direction', otherDirection);
  const node = new LocalNode({ socket });
  const entry = (id, pane, session) => ({
    instance_id: id, label: 'same title', kind: 'codex', display_state: 'idle',
    hook_session_id: 'c5a27de3-936f-446e-9de1-797eaa1cfc09',
    target: { pane_id: pane, session_id: session, session_name: 'same snapshot name' },
  });
  node.snapshot = async () => ({
    sessions: [], sidebar: { agentRows: [{ id: 'outside' }] },
    agents: [entry('expert', expert, first), entry('worker', worker, first), entry('outside', outsider, second),
      entry('moved', worker, '$999')],
  });
  try {
    const { agents, sidebar } = await node.catalog(false, ['idle']);
    assert.deepEqual(sidebar.agentRows, [{ id: 'outside' }]);
    assert.deepEqual(agents.map(({ id, direction, expert, pane }) => [id, direction, expert, pane.windowName]), [
      ['expert', direction, true, 'expert'], ['worker', direction, undefined, 'same|label'],
      ['outside', otherDirection, undefined, 'other'], ['moved', undefined, undefined, 'same|label'],
    ]);
  } finally {
    node.close();
    tmux('kill-server');
  }
});

test('direction roles keep team panes individually reachable with or without a chat record', async (t) => {
  const socket = join(await scratch(t), 't');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', timeout: 4000 }).trim();
  const direction = 'c5a27de3-936f-446e-9de1-797eaa1cfc10';
  const thread = 'c5a27de3-936f-446e-9de1-797eaa1cfc11';
  const main = tmux('-f', '/dev/null', 'new-session', '-ds', 'fixture', '-n', 'lead', '-PF', '#{pane_id}', 'sleep 60');
  const node = new LocalNode({ socket });
  try {
    const session = tmux('display-message', '-p', '-t', main, '#{session_id}');
    const sub = tmux('new-window', '-dPF', '#{pane_id}', '-t', session + ':', '-n', 'team|room', 'sleep 60');
    const split = (pane) => tmux('split-window', '-dPF', '#{pane_id}', '-t', pane, 'sleep 60');
    const worker = split(sub);
    const terminal = split(main);
    const shell = split(main);
    const mark = (pane, name, value) => tmux('set-option', '-p', '-t', pane, name, value);
    tmux('set-option', '-t', session, '@workbench_direction', direction);
    mark(main, '@workbench_direction_expert', direction);
    mark(sub, '@workbench_direction_subdirection_owner', direction);
    mark(sub, '@workbench_direction_complete', direction);
    mark(worker, '@workbench_direction_complete', thread);
    for (const [pane, owner] of [[worker, sub], [terminal, main]]) {
      mark(pane, '@workbench_direction_parent', owner);
      mark(pane, '@agent_team_role', 'worker');
    }
    const agent = (id, pane, label) => ({
      instance_id: id, label, kind: 'codex', display_state: 'idle', hook_session_id: thread,
      target: { pane_id: pane, session_id: session, session_name: 'Fixture direction' },
    });
    // Older cores can omit both the sidebar and a worker's agent record.
    node.snapshot = async () => ({
      sessions: [{ session_id: session, session_name: 'Fixture direction', last_active_pane_id: main }],
      agents: [agent('main', main, 'Owner'), agent('sub', sub, 'Same name'), agent('worker', worker, 'Same name')],
    });
    const catalog = await node.catalog();
    const { members } = directionConversations(catalog, session, direction);
    assert.deepEqual(catalog.agents.map((agent) => agent.directionMemberKind), [
      DirectionMemberKind.Owner, DirectionMemberKind.SubdirectionOwner, DirectionMemberKind.TeamWorker,
    ]);
    assert.deepEqual(members.map((entry) => [entry.pane.pane, entry.role, entry.kind, entry.owner, entry.chat, entry.repeatedTitle]), [
      [main, AgentRole.Owner, DirectionMemberKind.Owner, undefined, true, false],
      [sub, AgentRole.Executor, DirectionMemberKind.SubdirectionOwner, 'Fixture direction', true, true],
      [worker, AgentRole.Executor, DirectionMemberKind.TeamWorker, 'Same name · ' + sub, true, true],
      [terminal, AgentRole.Executor, DirectionMemberKind.TeamWorker, 'Fixture direction', false, false],
    ]);
    assert.equal(members[2].pane.window, members[1].pane.window);
    assert.equal(members[1].pane.directionComplete, true);
    assert.equal(members[2].pane.directionComplete, undefined);
    assert.equal((await node.chatAgent('sub', thread, members[1].pane.key)).state, 'idle');
    assert.notEqual(members[2].pane.key, members[1].pane.key);
    assert.equal(members[2].pane.windowName, 'team|room');
    assert.ok(catalog.sessions[0].windows.some(({ panes }) => panes.some(({ pane }) => pane === shell)));
    assert.equal((await node.chatAgent('worker', thread, members[2].pane.key)).pane.pane, worker);
    await assert.rejects(node.chatAgent('worker', thread, members[1].pane.key), { status: 409 });
  } finally {
    node.close();
    tmux('kill-server');
  }
});

test('a working Codex thread accepts a follow-up in the same Pane', async (t) => {
  const socket = join(await scratch(t), 't');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', timeout: 4000 }).trim();
  const pane = tmux('-f', '/dev/null', 'new-session', '-ds', 'fixture', '-PF', '#{pane_id}', 'exec /bin/sh -i');
  const session = tmux('display-message', '-p', '-t', pane, '#{session_id}');
  const thread = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
  let state = 'working';
  const node = new LocalNode({ socket });
  const themed = codexPlaceholder.replace('›', '\x1b[38;2;243;178;83m›');
  node.codexScreen = async () => ({ text: themed, cursor: 0, x: 2, cols: 253 });
  node.history = new History(await scratch(t));
  node.snapshot = async () => ({
    sessions: [],
    agents: [{
      instance_id: 'agent', kind: 'codex', hook_session_id: thread, display_state: state,
      target: { pane_id: pane, session_id: session },
    }],
  });
  try {
    const [entry] = (await node.catalog()).agents;
    const receipt = await node.sendPrompt('agent', thread, "printf 'WORKING:%s\\n' received", entry.pane.key);
    assert.deepEqual(receipt, { after: 0 });
    for (let tries = 0; tries < 20 && !tmux('capture-pane', '-pt', pane).split('\n').includes('WORKING:received'); tries++) await delay(30);
    assert.ok(tmux('capture-pane', '-pt', pane).split('\n').includes('WORKING:received'));
    state = 'blocked';
    await assert.rejects(node.sendPrompt('agent', thread, 'ignored', entry.pane.key), { status: 409 });
    await assert.rejects(node.transcript('agent', null, 'a different thread'), { status: 409 });
  } finally {
    node.close();
    tmux('kill-server');
  }
});

test('a Codex draft blocks queued settings and delivery until the user resolves it', async () => {
  const node = new LocalNode({});
  const thread = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
  const requestId = 'c5a27de3-936f-446e-9de1-797eaa1cfc99';
  const entry = { id: 'agent', kind: 'codex', thread, state: 'idle', pane: { pane: '%1', key: '1.2.3.4' } };
  const text = '继续处理这条消息';
  const settings = { permission: 'mode:ask' };
  const events = [];
  let screen = codexPrompt + '！';
  let typeDuringSettings = false;
  node.chatAgent = async () => entry;
  node.codexScreen = async () => ({ text: screen, cursor: 0 });
  node.history.endOffset = async () => 17;
  node.changePermission = async ({ permission }) => {
    events.push(permission);
    if (typeDuringSettings) screen = codexPrompt + 'New terminal draft';
  };
  node.pasteParts = async (_pane, parts, { check }) => {
    await check();
    events.push(parts[0].toString());
  };
  const send = (options) => node.sendPrompt(entry.id, thread, text, entry.pane.key, requestId, options);

  await assert.rejects(send(settings), { status: 409, code: 'codex_terminal_draft' });
  await assert.rejects(send(), { status: 409, code: 'codex_terminal_draft' });
  screen = 'Approval dialog without a ready composer';
  await assert.rejects(send(settings), { status: 409, code: 'codex_composer_unavailable' });
  assert.deepEqual(events, []);

  screen = codexPlaceholder;
  typeDuringSettings = true;
  await assert.rejects(send(settings), { status: 409, code: 'codex_terminal_draft' });
  assert.equal(screen, codexPrompt + 'New terminal draft');
  assert.deepEqual(events, ['mode:ask']);

  // An explicit retry after the terminal returns to its empty composer can use the same ID.
  screen = codexPlaceholder;
  typeDuringSettings = false;
  events.length = 0;
  const receipt = { after: 17, settingsApplied: true };
  assert.deepEqual(await Promise.all([send(settings), send(settings)]), [receipt, receipt]);
  assert.deepEqual(await send(settings), receipt);
  assert.deepEqual(events, ['mode:ask', text]);
});

test('working Codex exposes its slash menu without Escape and accepts commands or native queueing', async () => {
  const node = new LocalNode({});
  const entry = { id: 'fixture', kind: 'codex', thread: null, state: 'working', pane: { pane: '%1', key: '1.2.3.4' } };
  const url = 'https://example.com/goal';
  const goal = '/goal ' + url + ' 检查桥接';
  let draft = '';
  let notice = '';
  const keys = [];
  node.chatAgent = async () => entry;
  node.verify = async (pane) => pane;
  node.codexScreen = async () => {
    const input = draft ? codexPrompt + draft.replace(url, '\x1b]8;;' + url + '\x1b\\' + url + '\x1b]8;;\x1b\\')
      : codexPlaceholder;
    const lines = draft === '/' ? [' › /fast  Toggle Fast mode', input] : notice ? [notice, input] : [input];
    return { text: lines.join('\n'), cursor: lines.length - 1 };
  };
  node.waitCodexScreen = async (pane, check) => Boolean(check(await node.codexScreen(pane)));
  node.paste = async (_pane, bytes, { check }) => { await check(); draft = bytes.toString(); };
  node.tmux = async (args) => {
    keys.push(...args.slice(3));
    if (args.includes('BSpace')) draft = '';
    if (args.includes('/')) draft = '/';
    if (args.includes('Enter')) {
      if (draft === '/compact') notice = "'/compact' is disabled while a task is in progress.";
      if (draft === '/fast') { draft = ''; notice = 'Fast mode enabled'; }
      if (draft === goal) { draft = ''; notice = 'Goal set'; }
    }
    if (args.includes('Tab')) draft = '';
  };
  assert.deepEqual(await node.commands(entry), [{ name: 'fast', label: '/fast', description: 'Toggle Fast mode' }]);
  assert.equal(draft, '');
  assert.ok(keys.includes('BSpace'));
  assert.ok(!keys.includes('Escape'));
  const target = { agent: entry.id, pane: entry.pane.key };
  assert.deepEqual(await node.slashCommand({ ...target, text: '/fast' }), { output: 'Fast mode enabled', terminalDialogVersion: 1 });
  assert.deepEqual(await node.slashCommand({ ...target, text: goal }), { output: 'Goal set', terminalDialogVersion: 1 });
  assert.deepEqual(await node.slashCommand({ ...target, text: '/compact' }), { queued: true, terminalDialogVersion: 1 });
  assert.equal(draft, '');
  assert.ok(keys.includes('Tab'));
});

test('speed gestures submit only supported native commands and await the observed tier', async () => {
  const node = new LocalNode({});
  const entry = { id: 'fixture', kind: 'codex', state: 'working', pane: { pane: '%1', key: '1.2.3.4' } };
  const model = { id: 'fixture-model', label: 'Fixture Model' };
  const commands = [];
  let draft = '';
  let speed = 'normal';
  let available = ['/fast', '/ultrafast'];
  let queue = false;
  node.chatAgent = async () => entry;
  node.models = async () => [model];
  node.codexScreen = async () => {
    const lines = [...(available.includes(draft) ? [' › ' + draft + '  Select speed'] : []),
      draft ? codexPrompt + draft : codexPlaceholder];
    return { text: [...lines, 'Fixture Model xhigh ' + speed].join('\n'), cursor: lines.length - 1 };
  };
  node.waitCodexScreen = async (_pane, check) => Boolean(check(await node.codexScreen()));
  node.paste = async (_pane, bytes, { check }) => { await check(); draft = bytes.toString(); };
  node.tmux = async (args) => {
    if (args.includes('Enter')) {
      commands.push(draft);
      if (!queue) speed = draft === '/' + speed ? 'standard' : draft.slice(1);
      draft = '';
    } else if (args.includes('BSpace')) draft = '';
  };
  const change = (action) => node.changeSpeed({ agent: entry.id, pane: entry.pane.key, action });
  const assertSpeed = async (action, speed) => assert.deepEqual(await change(action), { model: model.id, speed });
  await assertSpeed('toggle', 'fast');
  await assertSpeed('toggle', 'standard');
  await assertSpeed('ultrafast', 'ultrafast');
  await assertSpeed('ultrafast', 'ultrafast');
  await assertSpeed('toggle', 'fast');
  await assertSpeed('toggle', 'standard');
  assert.deepEqual(commands, ['/fast', '/fast', '/ultrafast', '/fast', '/fast']);
  available = ['/fast'];
  await assert.rejects(change('ultrafast'), { status: 409 });
  assert.equal(draft, '');
  assert.equal(commands.length, 5);
  draft = 'Personal terminal draft';
  await assert.rejects(change('toggle'), { status: 409 });
  assert.equal(draft, 'Personal terminal draft');
  draft = '';
  queue = true;
  assert.deepEqual(await change('toggle'), { unconfirmed: true });
  assert.equal(speed, 'standard');
  assert.equal(draft, '');
});

test('proc clock identities accept the exact birth counter and reject reuse and exit', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const child = spawn('/bin/sleep', ['30']);
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  await once(child, 'spawn');
  const stat = await readFile('/proc/' + child.pid + '/stat', 'utf8');
  const ticks = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
  assert.ok(ticks > 0);
  const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], {
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8',
  });
  const legacy = { pid: child.pid, started_at_ticks: Date.parse(started.trim() + ' UTC') / 1000 };
  const drifting = { pid: child.pid, started_at_ticks: legacy.started_at_ticks - 1, proc_start_ticks: ticks };
  assert.equal(await sameProcess(legacy), true);
  assert.equal(await sameProcess(drifting), true);
  assert.equal(await sameProcess({ ...legacy, proc_start_ticks: ticks + 1 }), false);
  assert.equal(await sameProcess({ ...legacy, proc_start_ticks: null }), false);
  assert.equal(sameProcessFingerprint(drifting, { ...drifting, started_at_ticks: legacy.started_at_ticks }), true);
  assert.equal(sameProcessFingerprint(drifting, legacy), false);
  child.kill();
  await exited;
  assert.equal(await sameProcess(drifting), false);
});

test('an empty live Codex Pane accepts the first prompt and enforces the thread once it binds', async (t) => {
  const socket = join(await scratch(t), 't');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', timeout: 4000 }).trim();
  const pane = tmux('-f', '/dev/null', 'new-session', '-ds', 'fixture', '-PF', '#{pane_id}', 'exec /bin/sh -i');
  const session = tmux('display-message', '-p', '-t', pane, '#{session_id}');
  const pid = Number(tmux('display-message', '-p', '-t', pane, '#{pane_pid}'));
  let started_at_ticks;
  if (process.platform === 'android') {
    const stat = await readFile('/proc/' + pid + '/stat', 'utf8');
    started_at_ticks = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
  } else {
    const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim();
    started_at_ticks = Date.parse(started + ' UTC') / 1000;
  }
  let thread = null;
  let kind = 'codex';
  const node = new LocalNode({ socket });
  node.codexScreen = async () => ({ text: codexPlaceholder, cursor: 0 });
  node.history = new History(await scratch(t));
  node.snapshot = async () => ({
    sessions: [],
    agents: [{
      instance_id: 'agent', kind, hook_session_id: thread, display_state: 'idle',
      process: { pid, started_at_ticks },
      target: { pane_id: pane, session_id: session },
    }],
  });
  try {
    const [entry] = (await node.catalog()).agents;
    assert.equal(entry.chat, true);
    assert.equal(entry.structured, false);
    assert.deepEqual(await node.transcript('agent', null, null), { messages: [], before: null });
    await assert.rejects(node.sendPrompt('agent', null, 'ignored', '0.0.0.0'), { status: 409 });
    const requestId = 'c5a27de3-936f-446e-9de1-797eaa1cfc99';
    const text = "printf 'FIRST:%s\\n' received";
    const receipt = await node.sendPrompt('agent', null, text, entry.pane.key, requestId);
    assert.ok(Number.isFinite(receipt.submittedAt));
    for (let tries = 0; tries < 20 && !tmux('capture-pane', '-pt', pane).split('\n').includes('FIRST:received'); tries++) await delay(30);
    assert.ok(tmux('capture-pane', '-pt', pane).split('\n').includes('FIRST:received'));
    thread = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
    assert.deepEqual(await node.sendPrompt('agent', null, text, entry.pane.key, requestId), receipt);
    assert.deepEqual(await node.sendPrompt('agent', thread, text, entry.pane.key, requestId), receipt);
    assert.equal(tmux('capture-pane', '-pt', pane).split('\n').filter((line) => line === 'FIRST:received').length, 1);
    await assert.rejects(node.sendPrompt('agent', thread, 'different', entry.pane.key, requestId), { status: 409 });
    await assert.rejects(node.sendPrompt('agent', null, 'ignored', entry.pane.key), { status: 409 });
    assert.deepEqual(await node.transcript('agent', null, thread), { messages: [], before: null });
    started_at_ticks--;
    await assert.rejects(node.sendPrompt('agent', thread, 'ignored', entry.pane.key), { status: 409 });
    kind = 'claude';
    const [changed] = (await node.catalog(true)).agents;
    assert.equal(changed.chat, true);
    assert.equal(changed.conversation, 'terminal');
    assert.equal(changed.structured, false);
    await assert.rejects(node.sendPrompt('agent', null, 'ignored', entry.pane.key), { status: 409 });
    await assert.rejects(node.interrupt({ agent: 'agent', thread, pane: entry.pane.key }), { status: 409 });
  } finally {
    node.close();
    tmux('kill-server');
  }
});

test('terminal composer delivers the pasted text followed by one Enter', async (t) => {
  const directory = await scratch(t);
  const socket = join(directory, 't');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', timeout: 4000 }).trim();
  const pane = tmux('-f', '/dev/null', 'new-session', '-ds', 'fixture', '-c', directory, '-PF', '#{pane_id}',
    "stty raw -echo; printf '\\033[?2004h'; dd bs=1 count=15 of=input 2>/dev/null; exec sleep 20");
  const node = new LocalNode({ socket });
  try {
    for (let tries = 0; tries < 30 && tmux('display-message', '-pt', pane, '#{bracket_paste_flag}') !== '1'; tries++) await delay(25);
    const [target] = await node.panes();
    const { watch } = await node.watchOpen(target.key);
    await node.request('input', { watch, data: 'hi\r', bracketed: true, submit: true });
    let delivered;
    for (let tries = 0; tries < 30; tries++) {
      delivered = await readFile(join(directory, 'input')).catch(() => null);
      if (delivered?.length === 15) break;
      await delay(25);
    }
    assert.deepEqual(delivered, Buffer.from('\x1b[200~hi\x1b[201~\r'));
  } finally {
    node.close();
    tmux('kill-server');
  }
});

test('terminal navigation, Backspace, and control bytes reach the pane as native keys', async (t) => {
  const directory = await scratch(t);
  const socket = join(directory, 't');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', timeout: 4000 }).trim();
  const navigation = '\x1bOA\x1bOB\x1bOD\x1bOC\x1b\r\x7f\x7f';
  const controls = [
    '\x03', '\x19', '\x12', '\x1a', '\x04', '\x0b', '\x15', '\x0c', '\x00', '\t',
    '\x1b[H', '\x1b[F', '\x1b[3~', '\x1b[5~', '\x1b[6~', '\x1b[Z',
    '\x1b[1;6A', '\x1b[3;3~', '\x1b\x03', '\x18\x05', '\x1b;', '\x1bé',
  ];
  const expected = Buffer.from(navigation + controls.join(''));
  const pane = tmux('-f', '/dev/null', 'new-session', '-ds', 'fixture', '-c', directory, '-PF', '#{pane_id}',
    "stty raw -echo; printf '\\033[?1hready'; dd bs=1 count=" + expected.length + " of=input 2>/dev/null; exec sleep 20");
  const node = new LocalNode({ socket });
  const origin = 'http://localhost:7080';
  const store = new Store(directory);
  store.writeKeys([{ id: 'owner' }, { id: 'viewer', grant: { role: 'viewer', nodes: ['local'] } }]);
  const auth = new Auth(store, new URL(origin));
  const cookies = Object.fromEntries(['owner', 'viewer'].map((role) => [role, auth.issueSession(role).split(';')[0]]));
  let gateway;
  try {
    for (let tries = 0; tries < 30 && !tmux('capture-pane', '-pt', pane).includes('ready'); tries++) await delay(25);
    assert.ok(tmux('capture-pane', '-pt', pane).includes('ready'));
    const [target] = await node.panes();
    const { watch } = await node.watchOpen(target.key);
    gateway = await startServer({ store, local: node, localName: 'fixture', origin, listen: '127.0.0.1:0' });
    const exitMode = (key, mode) => fetch('http://127.0.0.1:' + gateway.address.port + '/api/terminal-mode', {
      method: 'POST', headers: { Cookie: cookies[key], Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ node: 'local', pane: target.key, mode }),
    });
    tmux('set-window-option', '-t', target.window, 'mode-keys', 'vi');
    assert.throws(() => tmux('run-shell', '-t', pane, 'exit 7'), { status: 7 });
    assert.equal(tmux('display-message', '-pt', pane, '#{pane_mode}'), 'view-mode');
    node.watches.get(watch).checked = 0;
    const modeFrame = await node.watchRead(watch, 0);
    if (tmux('list-commands').split('\n').find((line) => line.startsWith('capture-pane ')).includes('M')) {
      assert.match(Buffer.from(modeFrame.initial, 'base64').toString(), /'exit 7' returned 7/);
    }
    assert.equal((await exitMode('viewer', 'view-mode')).status, 403);
    assert.equal(tmux('display-message', '-pt', pane, '#{pane_mode}'), 'view-mode');
    assert.equal((await exitMode('owner', 'view-mode')).status, 200);
    assert.equal(tmux('display-message', '-pt', pane, '#{pane_in_mode}'), '0');
    node.watches.get(watch).checked = 0;
    const ordinaryFrame = await node.watchRead(watch, modeFrame.seq);
    assert.match(Buffer.from(ordinaryFrame.initial, 'base64').toString(), /ready/);

    tmux('copy-mode', '-t', pane);
    assert.equal((await exitMode('owner', 'view-mode')).status, 200);
    assert.equal(tmux('display-message', '-p', '-t', pane, '#{pane_mode}'), 'copy-mode');
    await node.request('input', { watch, data: '\x1b' });
    assert.equal(tmux('display-message', '-p', '-t', pane, '#{pane_in_mode}'), '0');
    for (const data of ['\x1b[A', '\x1bOB', '\x1b[D', '\x1bOC', '\x1b', '\r', '\x7f', '\b', ...controls]) {
      await node.request('input', { watch, data });
    }
    let delivered;
    for (let tries = 0; tries < 30; tries++) {
      delivered = await readFile(join(directory, 'input')).catch(() => null);
      if (delivered?.length === expected.length) break;
      await delay(25);
    }
    assert.deepEqual(delivered, expected);
  } finally {
    if (gateway) await gateway.close();
    else node.close();
    tmux('kill-server');
  }
});

test('gateway requires a loopback listener even with TLS configured', async () => {
  const refused = { status: 400, message: 'Use --listen 127.0.0.1:PORT or localhost:PORT.' };
  await assert.rejects(startServer({ origin: 'http://localhost:7080', listen: '0.0.0.0:7080' }), refused);
  await assert.rejects(startServer({
    origin: 'https://workbench.example.net', listen: '0.0.0.0:7080', cert: 'unused', key: 'unused',
  }), refused);
  await assert.rejects(startServer({ origin: 'http://localhost:7080', listen: 'localhost:7080:443' }), refused);
});

test('acknowledging Done only settles the exact completion shown for that agent and pane', async () => {
  const node = new LocalNode({});
  const pane = '1.2.3.4';
  const agent = 'agent-' + 'a'.repeat(24);
  const runtime = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
  const current = { instance_id: agent, target: { pane_id: '%3' }, display_state: 'done',
    attention: { id: runtime + '.2', kind: 'done', seen: false } };
  node.pane = async (key) => { assert.equal(key, pane); return { pane: '%3' }; };
  node.snapshot = async () => ({ agents: [current] });
  const commands = [];
  node.coreCommand = async (args) => { commands.push(args); };
  await node.request('acknowledge-done', { pane, agent, event: runtime + '.1' });
  await node.request('acknowledge-done', { pane, agent: 'agent-' + 'b'.repeat(24), event: current.attention.id });
  assert.deepEqual(commands, []);
  await node.request('acknowledge-done', { pane, agent, event: current.attention.id });
  current.attention.seen = true;
  await node.request('acknowledge-done', { pane, agent, event: current.attention.id });
  assert.deepEqual(commands, [['attention', 'ack', current.attention.id]]);
});

test('Sidebar pins share tmux options and session shells target the selected session', async (t) => {
  const socket = join(await scratch(t), 't');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', timeout: 4000 }).trim();
  const anchor = tmux('-f', '/dev/null', 'new-session', '-ds', 'fixture', '-PF', '#{pane_id}');
  const [session, window] = tmux('display-message', '-p', '-t', anchor, '#{session_id} #{window_id}').split(' ');
  const node = new LocalNode({ socket });
  node.snapshot = async () => ({
    agents: [{ instance_id: 'agent', kind: 'codex', target: { pane_id: anchor, session_id: session } }],
    sessions: [{ session_id: session, session_name: 'fixture', last_active_pane_id: anchor }],
    sidebar: { pinnedAgents: [], branches: {} },
  });
  try {
    const before = (await node.catalog()).sessions[0].pane;
    const sidebar = tmux('split-window', '-dPF', '#{pane_id}', '-t', anchor);
    tmux('set-option', '-pt', sidebar, '@pane_role', 'sidebar');
    const sid = tmux('display-message', '-p', '-t', sidebar, '#{pid}.#{start_time}.#{pane_id}.#{pane_pid}').replace('%', '');
    assert.equal((await node.pane(before.key)).pane, anchor);
    await assert.rejects(node.pane(sid), { status: 404 });
    for (const [scope, target, marker] of [['agent', window, '@agent_focus'], ['session', session, '@workbench_session_focus']]) {
      for (const pinned of [true, true, false, false]) {
        await node.pin({ scope, target, pane: before.key, pinned });
        assert.equal(tmux('show-option', scope === 'agent' ? '-wqv' : '-qv', '-t', target, marker), pinned ? '1' : '');
      }
    }
    await assert.rejects(node.create(false, session, 'expired'), { status: 409 });
    const shell = await node.create(false, session, before.key);
    assert.equal(shell.session, session);
    assert.notEqual(shell.window, window);
    assert.equal(tmux('display-message', '-p', '-t', session, '#{window_id}'), window);
    const split = await node.create(true, session, shell.key);
    assert.equal(split.window, shell.window);
    assert.equal(split.resizable, false);
    const catalog = await node.catalog();
    assert.deepEqual(catalog.sessions[0].windows.flatMap(({ panes }) => panes.map(({ pane }) => pane)), [anchor, shell.pane, split.pane]);
    assert.equal(catalog.terminals.filter(({ kind }) => kind === 'shell').length, 2);
    await assert.rejects(node.request('create-session', { name: '#{session_name}' }), { status: 400 });
    const named = await node.request('create-session', { name: 'Shell Session' });
    assert.notEqual(named.session, session);
    assert.equal(tmux('display-message', '-p', '-t', named.pane, '#{session_name} #{window_name}'), 'Shell Session Shell');
    await assert.rejects(node.request('create-session', { name: 'Shell Session' }), { status: 409 });
    tmux('link-window', '-s', session + ':' + shell.window, '-t', named.session + ':');
    const linked = await node.create(true, named.session, shell.key);
    assert.equal(linked.session, named.session);
    assert.equal(linked.window, shell.window);
  } finally {
    node.close();
    tmux('kill-server');
  }
});

test('Inbox, Retrospective, and Sessions all honor manual pins without forced pinning', async (t) => {
  const socket = join(await scratch(t), 't');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', timeout: 4000 }).trim();
  const node = new LocalNode({ socket });
  const sessions = [];
  const agents = [];
  const pinnedAgents = [];
  const worker = { direction: true, title: 'Review a patch' };
  try {
    for (const [index, title] of ['Other', 'Retrospective', 'Inbox'].entries()) {
      const pane = tmux('-f', '/dev/null', 'new-session', '-ds', title, '-PF', '#{pane_id}', 'sleep 45');
      const [session, window] = tmux('display-message', '-p', '-t', pane, '#{session_id} #{window_id}').split(' ');
      const direction = 'c5a27de3-936f-446e-9de1-797eaa1cfc0' + index;
      if (index) {
        tmux('set-option', '-t', session, '@workbench_direction', direction);
        tmux('set-option', '-p', '-t', pane, '@workbench_direction_expert', direction);
      }
      sessions.push({ session_id: session, session_name: title, last_active_pane_id: pane });
      agents.push({ instance_id: title, label: title, kind: 'codex', display_state: 'idle',
        target: { pane_id: pane, session_id: session, session_name: title } });
      if (index < 2) pinnedAgents.push({ agent: title, pane, window, session, title, state: 'idle' });
    }
    const retro = sessions[1].session_id;
    const pane = tmux('new-window', '-dPF', '#{pane_id}', '-t', retro + ':', '-n', 'Worker window', 'sleep 45');
    const window = tmux('display-message', '-p', '-t', pane, '#{window_id}');
    agents.push({ instance_id: 'worker', kind: 'codex', label: 'Worker window', display_state: 'blocked',
      rule_id: 'codex-hook-review', process: { pid: 123, started_at_ticks: 456 },
      target: { pane_id: pane, session_id: retro, session_name: 'Retrospective' } });
    node.history.activeThreads = async () => new Map();
    pinnedAgents.unshift({ agent: 'worker', pane, window, session: retro, title: 'Worker window', state: 'idle' });
    sessions[1].last_active_pane_id = pane;
    node.snapshot = async (_fresh, hidden) => ({ sessions, agents, sidebar: {
      agentRows: hidden.length ? [] : [{ id: 'worker', worker }],
      pinnedAgents, pinnedSessions: sessions.slice(0, 2).map((s) => s.session_id),
    } });
    const catalog = await node.catalog();
    assert.deepEqual(catalog.sidebar.pinnedSessions, [sessions[0].session_id, sessions[1].session_id]);
    assert.deepEqual(catalog.pinnedAgents.map(({ id }) => id), ['worker', 'Other']);
    assert.deepEqual(catalog.pinnedAgents[0].worker, worker);
    const blocked = catalog.agents.find(({ id }) => id === 'worker');
    assert.deepEqual(blocked.worker, worker);
    assert.equal(blocked.thread, null);
    assert.equal(blocked.chat, true);
    assert.equal(blocked.blockedReason, 'hook_review');
    assert.equal(catalog.pinnedAgents[0].state, 'blocked');
    assert.equal(catalog.pinnedAgents[0].blockedReason, 'hook_review');
    assert.deepEqual((await node.catalog(false, ['idle'])).pinnedAgents[0].worker,
      { direction: true, title: 'Worker window' });
    const inbox = catalog.agents.find(({ id }) => id === 'Inbox');
    assert.equal(inbox.fixedPin, undefined);
    for (const pinned of [true, false]) {
      await node.pin({ scope: 'agent', target: inbox.pane.window, pane: inbox.pane.key, pinned });
      assert.equal(tmux('show-option', '-wqv', '-t', inbox.pane.window, '@agent_focus'), pinned ? '1' : '');
      const current = await node.catalog();
      assert.equal(current.pinnedAgents.some(({ id }) => id === 'Inbox'), false);
    }
    for (const pinned of [true, false]) {
      await node.pin({ scope: 'session', target: inbox.pane.session, pane: inbox.pane.key, pinned });
      assert.equal(tmux('show-option', '-qv', '-t', inbox.pane.session, '@workbench_session_focus'), pinned ? '1' : '');
    }
    const retrospective = catalog.agents.find(({ id }) => id === 'Retrospective');
    assert.equal(retrospective.fixedPin, undefined);
    for (const pinned of [true, false]) {
      await node.pin({ scope: 'agent', target: retrospective.pane.window, pane: retrospective.pane.key, pinned });
      const current = await node.catalog();
      assert.equal(current.pinnedAgents.some(({ id }) => id === 'Retrospective'), pinned);
    }
  } finally {
    node.close();
    tmux('kill-server');
  }
});

test('legacy Web Executor creation uses the product entry and preserves its request id', async (t) => {
  const socket = join(await scratch(t), 't');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', timeout: 4000 }).trim();
  const session = tmux('-f', '/dev/null', 'new-session', '-ds', 'fixture', '-PF', '#{session_id}', 'exec sleep 30');
  const direction = 'c5a27de3-936f-446e-9de1-797eaa1cfc20';
  tmux('set-option', '-t', session, '@workbench_direction', direction);
  const node = new LocalNode({ socket });
  const commands = [];
  node.coreCommand = async (args) => {
    if (args[0] === 'web-launch-profiles') return JSON.stringify({ executorLaunchProfile: true, providers: [{ id: 'codex' }] });
    if (args.includes('--help')) return 'Usage: tmux-agent-workbench direction add-executor [OPTIONS]';
    commands.push(args);
    const pane = tmux('new-window', '-dPF', '#{pane_id}', '-t', session + ':', 'exec sleep 30');
    return JSON.stringify({ pane, launchReceipt: { actual: { model: 'gpt-6.1-terra' } } });
  };
  try {
    const target = (await node.panes()).find((pane) => pane.session === session);
    node.catalog = async () => ({ sidebar: { directionLaunch: true }, sessions: [{ id: session, pane: target }] });
    const requestId = 'c5a27de3-936f-446e-9de1-797eaa1cfc21';
    const result = await node.request('launch', { session, pane: target.key, role: 'subagent', requestId });
    assert.equal(result.launchReceipt.actual.model, 'gpt-6.1-terra');
    assert.deepEqual(commands[0], ['direction', 'add-executor', '--session', session, '--direction', direction,
      '--name', 'Executor', '--request-id', requestId]);
  } finally {
    tmux('kill-server');
    node.close();
  }
});

test('direct subdirection creation checks the live direction and allows independent requests', async (t) => {
  const socket = join(await scratch(t), 't');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', timeout: 4000 }).trim();
  const session = tmux('-f', '/dev/null', 'new-session', '-ds', 'fixture', '-PF', '#{session_id}', 'exec sleep 30');
  const direction = 'c5a27de3-936f-446e-9de1-797eaa1cfc20';
  tmux('set-option', '-t', session, '@workbench_direction', direction);
  const node = new LocalNode({ socket });
  const legacy = new LocalNode({ socket });
  legacy.coreCommand = async () => 'Usage: workbench direction <COMMAND>';
  const commands = [];
  const launch = Promise.withResolvers();
  const ready = Promise.withResolvers();
  node.coreCommand = async (args) => {
    if (args[0] === 'web-confirmations') return '{}';
    if (args[0] === 'web-launch-profiles') return JSON.stringify({ executorLaunchProfile: true, providers: [{ id: 'codex' }] });
    if (args.includes('--help')) return 'Usage: tmux-agent-workbench direction add-subdirection [OPTIONS]';
    commands.push(args);
    if (commands.length === 2) ready.resolve();
    await launch.promise;
    const pane = tmux('new-window', '-dPF', '#{pane_id}', '-t', session + ':', '-n', args[7], 'exec sleep 30');
    tmux('set-option', '-p', '-t', pane, '@workbench_direction_subdirection_owner', direction);
    return JSON.stringify({ pane });
  };
  node.snapshot = legacy.snapshot = async () => ({ agents: [], sessions: [] });
  const target = { session, direction, name: 'Review', message: '- Verify the result' };
  const create = (fields) => node.request('add-subdirection', { ...target, ...fields });
  try {
    assert.equal((await node.catalog()).directionSubdirectionCreation, true);
    assert.equal((await legacy.catalog()).directionSubdirectionCreation, false);
    await assert.rejects(legacy.request('add-subdirection', target), { status: 503 });
    await assert.rejects(create({ session: 'fixture' }), { status: 400 });
    await assert.rejects(create({ name: '#{session_name}' }), { status: 400 });
    await assert.rejects(create({ direction: 'c5a27de3-936f-446e-9de1-797eaa1cfc21' }), { status: 409 });
    const pending = Promise.all([create({}), create({ name: 'Design' })]);
    await Promise.race([ready.promise, pending]);
    assert.deepEqual(commands.map((args) => args[7]).sort(), ['Design', 'Review']);
    assert.deepEqual(commands.find((args) => args[7] === 'Review'), ['direction', 'add-subdirection',
      '--session', session, '--direction', direction, '--name', 'Review', '--message=- Verify the result']);
    launch.resolve();
    const creations = await pending;
    assert.notEqual(creations[0].pane.pane, creations[1].pane.pane);
    for (const { pane, paneId } of creations) {
      assert.equal(paneId, pane.pane);
      assert.equal(pane.session, session);
      assert.equal(pane.direction, direction);
      assert.equal(pane.directionSubowner, true);
    }
    assert.equal(tmux('list-windows', '-t', session).split('\n').length, 3);
    node.panes = async () => [];
    const pendingPane = await create({ name: 'Still starting' });
    const paneId = tmux('display-message', '-p', '-t', session + ':Still starting', '#{pane_id}');
    assert.deepEqual(pendingPane, { pane: null, paneId });
  } finally {
    launch.resolve();
    node.close();
    legacy.close();
    tmux('kill-server');
  }
});

test('Agent launch can create a named tmux session and only removes its temporary pane', async (t) => {
  const socket = join(await scratch(t), 't');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', timeout: 4000 }).trim();
  tmux('-f', '/dev/null', 'new-session', '-ds', 'existing', 'exec sleep 30');
  const node = new LocalNode({ socket });
  node.coreCommand = async ([command, paneOption, anchor, sessionOption, session]) => {
    if (command === 'web-launch-profiles') return JSON.stringify({ providers: [{ id: 'codex' }] });
    assert.deepEqual([command, paneOption, sessionOption], ['web-launch-agent', '--pane', '--session']);
    assert.equal(tmux('display-message', '-p', '-t', anchor, '#{session_id}'), session);
    const name = tmux('display-message', '-p', '-t', anchor, '#{session_name}');
    if (name === 'Failed launch') throw Error('fixture launcher failure');
    const pane = tmux('new-window', '-dPt', session, '-F', '#{pane_id}', 'exec sleep 30');
    return JSON.stringify({ pane: name === 'Team launch' ? null : pane });
  };
  try {
    const { pane } = await node.request('launch', { newSession: '  工作台 notes  ' });
    assert.equal(tmux('display-message', '-p', '-t', pane.pane, '#{session_name}'), '工作台 notes');
    assert.equal(tmux('list-panes', '-s', '-t', pane.session, '-F', '#{pane_id}'), pane.pane);
    assert.deepEqual(await node.request('launch', { newSession: 'Team launch' }), { pane: null });
    assert.equal(tmux('list-windows', '-t', '=Team launch', '-F', '#{window_id}').split('\n').length, 1);
    await assert.rejects(node.request('launch', { newSession: 'existing' }), { status: 409 });
    await assert.rejects(node.request('launch', { newSession: 'Failed launch' }), { status: 502 });
    for (const name of ['', 'bad.name', 'bad;', '#{session_name}', '__workbench_manager_reserved']) {
      await assert.rejects(node.request('launch', { newSession: name }), { status: 400 });
    }
    await assert.rejects(node.request('launch', { newSession: 'ambiguous', session: pane.session }), { status: 400 });
    assert.deepEqual(tmux('list-sessions', '-F', '#{session_name}').split('\n').sort(), ['Team launch', 'existing', '工作台 notes']);
  } finally {
    node.close();
    tmux('kill-server');
  }
});

test('locale follows LOCALE, the Workbench override, and system message settings', () => {
  for (const [env, language] of [
    [{}, 'en'],
    [{ LOCALE: 'zh_CN.UTF-8', LC_ALL: 'C' }, 'zh-CN'],
    [{ LOCALE: 'en-GB', TMUX_AGENT_WORKBENCH_LANGUAGE: 'zh' }, 'en'],
    [{ LOCALE: 'auto', TMUX_AGENT_WORKBENCH_LANGUAGE: 'zh-Hans' }, 'zh-CN'],
    [{ LC_ALL: 'C.UTF-8', LC_MESSAGES: 'zh', LANG: 'zh', LANGUAGE: 'zh' }, 'en'],
    [{ LC_MESSAGES: 'zh_CN.UTF-8', LANG: 'en_US.UTF-8' }, 'zh-CN'],
    [{ LANG: 'en_US.UTF-8', LANGUAGE: 'zh:en' }, 'zh-CN'],
    [{ LOCALE: 'fr-FR', LANG: 'zh_CN.UTF-8' }, 'en'],
  ]) assert.equal(resolveLanguage(env), language, JSON.stringify(env));
});

test('manual Agent pins reorder freely and old automatic Inbox/Retrospective pins are ignored', async (t) => {
  const directory = await scratch(t);
  const store = new Store(directory);
  const origin = 'http://localhost:7080';
  store.writeKeys([{ id: 'fixture-browser' }]);
  const cookie = new Auth(store, new URL(origin)).issueSession('fixture-browser').split(';')[0];
  const pins = ['Alpha', 'Retrospective', 'Bravo', 'Inbox'].map((title, index) => ({
    id: title, title, session: title,
    expert: ['Inbox', 'Retrospective'].includes(title), pane: { key: '1.2.3.' + index },
  }));
  const oldAutomatic = { ...pins[1], id: 'old-auto-retrospective', fixedPin: true, pane: { key: '1.2.3.5' } };
  const oldAutoInbox = { ...pins[3], id: 'old-auto-inbox', fixedPin: true, pane: { key: '1.2.3.6' } };
  pins.push(oldAutomatic, oldAutoInbox);
  const local = { cleanup() {}, close() {}, request(method) {
    assert.equal(method, 'catalog');
    return { agents: [oldAutomatic, oldAutoInbox], pinnedAgents: pins };
  } };
  const gateway = await startServer({ store, local, localName: 'fixture', listen: '127.0.0.1:0', origin });
  t.after(() => gateway.close());
  const address = 'http://127.0.0.1:' + gateway.address.port;
  const read = async () => (await fetch(address + '/api/workspace', { headers: { Cookie: cookie } })
    .then((response) => response.json())).nodes[0].pinnedAgents;
  const move = (source, target) => fetch(address + '/api/pinned-agent-order', {
    method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ node: 'local', source, target, before: true }),
  });
  const initial = await read();
  assert.deepEqual(initial.map(({ id }) => id), ['Alpha', 'Retrospective', 'Bravo', 'Inbox']);
  assert.equal(initial[1].fixedPin, undefined);
  assert.equal(initial[3].fixedPin, undefined);
  assert.equal((await move(initial[3].pinOrderKey, initial[0].pinOrderKey)).status, 200);
  assert.equal((await move(initial[1].pinOrderKey, initial[0].pinOrderKey)).status, 200);
  assert.deepEqual(new Store(directory).pinnedOrders('agent'), { local: [initial[3].pinOrderKey, initial[1].pinOrderKey, initial[0].pinOrderKey, initial[2].pinOrderKey] });
  pins.unshift({ id: 'Charlie', pane: { key: '1.2.3.4' } });
  assert.deepEqual((await read()).map(({ id }) => id), ['Inbox', 'Retrospective', 'Alpha', 'Bravo', 'Charlie']);
});

test('the gateway migrates legacy pin keys once and uses the native order on refresh', async (t) => {
  const directory = await scratch(t);
  const store = new Store(directory);
  const origin = 'http://localhost:7080';
  store.writeKeys([{ id: 'fixture-browser' }]);
  const cookie = new Auth(store, new URL(origin)).issueSession('fixture-browser').split(';')[0];
  const alpha = { id: 'Alpha', pane: { key: '1.2.3.4' }, pinOrderKey: 'pane/1.2.3.4',
    thread: '01944000-1111-7777-aaaa-555555555555' };
  const bravo = { id: 'Bravo', pane: { key: '1.2.3.5' }, pinOrderKey: 'pane/1.2.3.5' };
  const inbox = { id: 'Inbox', session: 'Inbox', expert: true, pane: { key: '1.2.3.6' } };
  const legacy = [bravo.pinOrderKey, 'thread/' + alpha.thread];
  store.writePinnedOrder('agent', 'local', legacy);
  let native;
  let migrations = 0;
  const local = { cleanup() {}, close() {}, request(method, args) {
    if (method === 'catalog') {
      const pins = native ? native.map((key) => [alpha, bravo].find((pin) => pin.pinOrderKey === key)) : [alpha, bravo];
      return { sharedPinOrder: Boolean(native), pinnedAgents: [...pins, inbox] };
    }
    if (method === 'seed-pinned-agent-order') {
      assert.deepEqual(args.order, [bravo.pinOrderKey, alpha.pinOrderKey]);
      migrations++;
      return native = args.order;
    }
    assert.equal(method, 'move-pinned-agent');
    assert.deepEqual(args, { active: [bravo.pinOrderKey, alpha.pinOrderKey],
      source: alpha.pinOrderKey, target: bravo.pinOrderKey, before: true });
    native = [alpha.pinOrderKey, bravo.pinOrderKey];
    return {};
  } };
  const gateway = await startServer({ store, local, localName: 'fixture', listen: '127.0.0.1:0', origin });
  t.after(() => gateway.close());
  const address = 'http://127.0.0.1:' + gateway.address.port;
  const order = async () => (await fetch(address + '/api/workspace', { headers: { Cookie: cookie } })
    .then((response) => response.json())).nodes[0].pinnedAgents.map((pin) => pin.id);
  assert.deepEqual(await order(), ['Bravo', 'Alpha', 'Inbox']);

  const response = await fetch(address + '/api/pinned-agent-order', {
    method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ node: 'local', source: alpha.pinOrderKey, target: bravo.pinOrderKey, before: true }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await order(), ['Alpha', 'Bravo', 'Inbox']);
  assert.equal(migrations, 1);
  assert.deepEqual(store.pinnedOrders('agent'), { local: legacy });
});

test('repinning moves an Agent to the front of shared Core order unless a drop specifies a neighbor', async (t) => {
  const store = new Store(await scratch(t));
  const origin = 'http://localhost:7080';
  store.writeKeys([{ id: 'fixture-browser' }]);
  const cookie = new Auth(store, new URL(origin)).issueSession('fixture-browser').split(';')[0];
  const cards = [1, 2, 3].map((id) => ({ id: String(id), pane: { key: '1.2.3.' + id, window: '@' + id },
    pinOrderKey: 'pane/1.2.3.' + id }));
  const moved = [];
  let pinned = true;
  const local = { cleanup() {}, close() {}, request(method, args) {
    if (method === 'pin') { pinned = args.pinned; return {}; }
    if (method === 'catalog') return { snapshotAvailable: true, sharedPinOrder: true,
      pinnedAgents: pinned ? cards : cards.slice(0, 2) };
    assert.equal(method, 'move-pinned-agent');
    moved.push(args);
    return {};
  } };
  const gateway = await startServer({ store, local, localName: 'fixture', listen: '127.0.0.1:0', origin });
  t.after(() => gateway.close());
  const pin = async (pinned, placement) => {
    const response = await fetch('http://127.0.0.1:' + gateway.address.port + '/api/pins', {
      method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ node: 'local', scope: 'agent', target: '@3', pane: cards[2].pane.key, pinned, ...placement }),
    });
    assert.equal(response.status, 200);
  };
  const active = cards.map((card) => card.pinOrderKey);
  await pin(false);
  await pin(true);
  await pin(false);
  await pin(true, { relative: active[1], before: false });
  assert.deepEqual(moved, [
    { active, source: active[2], target: active[0], before: true },
    { active, source: active[2], target: active[1], before: false },
  ]);
});

test('simultaneous moves of legacy Agent pins compose against the saved order', async (t) => {
  const directory = await scratch(t);
  const store = new Store(directory);
  const origin = 'http://localhost:7080';
  store.writeKeys([{ id: 'first-browser' }, { id: 'second-browser' }]);
  const auth = new Auth(store, new URL(origin));
  const cookies = ['first-browser', 'second-browser'].map((id) => auth.issueSession(id).split(';')[0]);
  const [alpha, bravo, charlie, delta, absent] = [4, 5, 6, 7, 8].map((id) => 'pane/1.2.3.' + id);
  const pins = [alpha, bravo, charlie, delta].map((key) => ({ id: key, pane: { key: key.slice(5) } }));
  store.writePinnedOrder('agent', 'local', [alpha, bravo, charlie, delta, absent]);
  store.writePinnedOrder('agent', 'peer', [bravo, alpha]);
  const bothReading = Promise.withResolvers();
  let reads = 0;
  const local = { cleanup() {}, close() {}, async request(method, args) {
    assert.equal(method, 'catalog');
    if (args.fresh) {
      if (++reads === 2) bothReading.resolve();
      await bothReading.promise;
    }
    return { snapshotAvailable: true, pinnedAgents: pins };
  } };
  const gateway = await startServer({ store, local, localName: 'fixture', listen: '127.0.0.1:0', origin });
  t.after(() => gateway.close());
  const address = 'http://127.0.0.1:' + gateway.address.port;
  const move = (source, target, cookie) => fetch(address + '/api/pinned-agent-order', {
    method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ node: 'local', source, target, before: true }),
  });
  const results = await Promise.all([move(delta, charlie, cookies[0]), move(bravo, alpha, cookies[1])]);
  assert.deepEqual(results.map(({ status }) => status), [200, 200]);
  assert.deepEqual(new Store(directory).pinnedOrders('agent'), { local: [bravo, alpha, delta, charlie, absent], peer: [bravo, alpha] });
  pins.splice(3, 1);
  assert.equal((await move(delta, alpha, cookies[0])).status, 409);
  assert.deepEqual(store.pinnedOrders('agent').local, [bravo, alpha, delta, charlie, absent]);
});

test('Kanban notifications become task cards while quotations stay as user text', () => {
  const notice = [
    '[Workbench Task · 12 · revision 2]', 'Doc／Sheet AutoFix 质量反馈闭环', '',
    '原链路评审 %1390，仍待人工复核。', '', 'Project·AutoRun', '',
    'Read this card with tmux-agent-workbench kanban show 12. Update it with your current revision. If you already acted on this notification, do not repeat the action.',
  ].join('\n');
  const original = { id: 5, role: 'user', text: notice };
  const quoted = { ...original, text: notice + '\n\n这个消息看起来没有渲染成卡片' };
  const wrongId = { ...original, text: notice.replace('show 12', 'show 21') };
  const update = { ...original, text: [
    '[Workbench Task · 12 · revision 3]', 'Doc／Sheet AutoFix 质量反馈闭环', '',
    '本次更新内容。', '',
    'View this card with tmux-agent-workbench kanban show 12. Do not reply or update the card just to acknowledge this notice.',
  ].join('\r\n') };
  const mismatchedUpdate = { ...update, text: update.text.replace('show 12', 'show 21') };
  const [card, crlf, ordinary, invalid, compact, invalidUpdate] = workbenchHistoryMessages([
    original, { ...original, text: notice.replaceAll('\n', '\r\n') }, quoted, wrongId, update, mismatchedUpdate,
  ]);
  const metadata = { kind: 'task', id: 12, revision: 2, title: 'Doc／Sheet AutoFix 质量反馈闭环' };
  assert.deepEqual(card, { ...original, role: 'workbench', text: '原链路评审 %1390，仍待人工复核。\n\nProject·AutoRun', workbench: metadata });
  assert.deepEqual(workbenchMessage(card, null, [], roleText), metadata);
  assert.deepEqual(crlf.workbench, metadata);
  assert.strictEqual(ordinary, quoted);
  assert.strictEqual(invalid, wrongId);
  assert.deepEqual(compact, { ...update, role: 'workbench', text: '本次更新内容。', workbench: { ...metadata, revision: 3 } });
  assert.strictEqual(invalidUpdate, mismatchedUpdate);
});

test('Executor retirement notifications use the task card only when the notice matches the task and revision', () => {
  const body = 'The Owner accepted the result and asked you to reflect and end your Executor session.\n'
    + "Record lessons and unresolved follow-up with tmux-agent-workbench kanban retire 73 --revision 4 --note 'Reflection'. "
    + 'Once it succeeds, end your session. If you already acted on this notification, do not repeat the action.';
  const notice = { id: 88, role: 'user', text: '[Workbench Task · 73 · revision 4]\n独立速度档位\n\n' + body };
  const unrelated = [
    { ...notice, text: notice.text.replace('retire 73', 'retire 79') },
    { ...notice, text: notice.text.replace('--revision 4', '--revision 5') },
    { ...notice, text: notice.text + '\n\n用户补充' },
    { ...notice, images: 1 },
  ];
  const [card, crlf, ...unchanged] = workbenchHistoryMessages([
    notice, { ...notice, text: notice.text.replaceAll('\n', '\r\n') }, ...unrelated,
  ]);
  assert.deepEqual(card, { ...notice, role: 'workbench', text: body,
    workbench: { kind: 'task', id: 73, revision: 4, title: '独立速度档位' } });
  assert.deepEqual(crlf.workbench, card.workbench);
  for (const [index, message] of unchanged.entries()) assert.strictEqual(message, unrelated[index]);
});

test('Kanban assignees resolve by direction and thread with same-name Agents', () => {
  const owner = { direction: 'original', name: 'Same title' };
  const worker = { direction: 'original', thread: 'worker', threadAlias: 'recorded', pane: { key: '3' }, title: owner.name };
  const expert = { direction: 'original', expert: true, pane: { key: '1' }, title: owner.name };
  const agents = [{ ...expert, direction: 'other' }, { ...expert, stale: true }, expert, worker];
  assert.equal(kanbanAssignee(agents, null, { thread: 'worker' }), worker);
  assert.equal(kanbanAssignee(agents, null, { thread: 'missing' }), null);
  assert.equal(kanbanAssignee(agents, owner), expert);
  assert.equal(kanbanAssignee(agents, owner, { thread: 'recorded' }), worker);
  assert.equal(kanbanAssignee(agents, owner, { thread: 'missing' }), null);
  assert.equal(kanbanAssignee(agents, owner, {}), null);
  assert.equal(kanbanAssignee([...agents, { ...expert, pane: { key: '2' } }], owner), null);
});

test('only the saved task assignee can open a manually closed history through a task link', async (t) => {
  const directory = await scratch(t);
  const store = new Store(directory);
  const origin = 'http://localhost:7080';
  store.writeKeys([{ id: 'fixture-browser' }]);
  const cookie = new Auth(store, new URL(origin)).issueSession('fixture-browser').split(';')[0];
  const thread = '00000000-0000-4000-8000-000000000072';
  const direction = '11111111-2222-4444-8888-111111111111';
  const archived = { id: 'closed-agent', node: 'local', kind: 'codex', thread, direction };
  await writeFile(join(directory, 'direction-roster.json'), JSON.stringify([archived]));
  await writeFile(join(directory, 'direction-dismissals.json'), JSON.stringify([{ id: thread, node: 'local', instance: archived.id }]));
  const reads = [];
  const local = {
    cleanup() {}, close() {},
    kanbanBridgeInfo: () => ({ socket: join(directory, 'bridge.sock'), marker: join(directory, 'bridge.json') }),
    kanbanCall: () => ({ deliveries: [] }),
    request(method, args) {
      if (method === 'kanban') {
        return { id: Number(args.id), assignee: { thread, direction: args.id === '72' ? direction : 'other-direction' } };
      }
      if (method === 'history') {
        reads.push(args);
        return { messages: [{ id: 1, role: 'assistant', text: 'Archived result' }] };
      }
      return {};
    },
  };
  const gateway = await startServer({ store, local, localName: 'fixture', listen: '127.0.0.1:0', origin, sharedTasks: true });
  t.after(() => gateway.close());
  const page = (fields) => fetch('http://127.0.0.1:' + gateway.address.port + '/api/history?' + new URLSearchParams({
    agent: thread, thread, ...fields,
  }), { headers: { Cookie: cookie } });
  const result = await page({ task: '72' });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).messages[0].text, 'Archived result');
  assert.equal(reads[0].archivedKind, 'codex');
  assert.equal((await page({ task: '73' })).status, 404);
  const other = '00000000-0000-4000-8000-000000000073';
  assert.equal((await page({ task: '72', agent: other, thread: other })).status, 404);
  assert.equal((await page({ task: '72', terminatedAt: '1000' })).status, 400);
  assert.equal(reads.length, 1);
});

test('the authenticated Kanban API reads, filters, and pages the local board', async (t) => {
  const store = new Store(await scratch(t));
  const origin = 'http://localhost:7080';
  store.writeKeys([{ id: 'fixture-browser' }]);
  const cookie = new Auth(store, new URL(origin)).issueSession('fixture-browser').split(';')[0];
  const local = new LocalNode({});
  // The mocked Core has no SQLite revisions. Keep the developer's board out of this fixture.
  local.env.XDG_STATE_HOME = await scratch(t);
  const card = { id: 5, title: 'Validate the board', state: 'blocked' };
  const older = { id: 3, title: 'Old task', state: 'done' };
  const calls = [];
  let pinned = false;
  let sort = 'number-desc';
  local.coreCommand = async (args, options) => {
    calls.push(args);
    assert.deepEqual(options, {
      ...(args[1] === '--id' ? { optionalTmux: true } : { useTmux: false }),
      ...(['web-kanban', 'web-tasks'].includes(args[0]) && { cancelledAware: true }),
    });
    if (args[0] === 'web-tasks') return JSON.stringify({ sort, tasks: [{ ...card, pinned }, { ...older, pinned: false }] });
    if (args[0] === 'web-task-sort') {
      sort = args[1];
      return JSON.stringify({ sort });
    }
    if (args[0] === 'web-task-pin') {
      if (args[1] === '9') throw Object.assign(new Error('Unknown card'), { stderr: 'tmux-agent-workbench: task not found\n' });
      pinned = args[2] === 'true';
      return JSON.stringify({ pinned });
    }
    if (args[1] === '--before') return JSON.stringify({ tasks: [{ ...older, preview: 'Previous private note' }], next: null });
    if (args[1] !== '--id') return JSON.stringify({ tasks: [{ ...card, latestUpdate: { text: 'Current private note' } }], next: 5 });
    if (args[2] === '5') return JSON.stringify({ ...card, description: 'Confirm the source.' });
    throw Object.assign(new Error('Unknown card'), { stderr: 'tmux-agent-workbench: task not found\n' });
  };
  const gateway = await startServer({ store, local, localName: 'fixture', listen: '127.0.0.1:0', origin });
  t.after(() => gateway.close());
  const address = 'http://127.0.0.1:' + gateway.address.port;
  const read = (path) => fetch(address + path, { headers: { Cookie: cookie, 'X-Workbench-Task-States': '2' } });
  assert.equal((await fetch(address + '/api/kanban')).status, 401);
  assert.equal((await fetch(address + '/api/kanban/index')).status, 401);
  assert.equal((await read('/api/kanban?state=invented')).status, 400);
  assert.equal((await read('/api/kanban?before=0')).status, 400);
  assert.deepEqual(await (await read('/api/kanban?node=remote&state=blocked&before=8')).json(),
    { tasks: [{ ...card, latestUpdate: { text: 'Current private note' } }], next: 5 });
  assert.deepEqual(await (await read('/api/kanban/index')).json(), { tasks: [card, older] });
  assert.deepEqual(await (await read('/api/kanban/index?showMachine=remote')).json(), { tasks: [] });
  assert.deepEqual(await (await read('/api/kanban/index?showMachine=remote&showMachine=local')).json(), { tasks: [card, older] });
  assert.deepEqual(await (await read('/api/kanban/5')).json(), { ...card, description: 'Confirm the source.' });
  assert.equal((await read('/api/kanban/9')).status, 404);
  const pin = (id, pinned, requestOrigin = origin) => fetch(address + '/api/tasks/' + id + '/pin', {
    method: 'POST', headers: { Cookie: cookie, Origin: requestOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned }),
  });
  const changeSort = (sort, requestOrigin = origin) => fetch(address + '/api/tasks/sort', {
    method: 'POST', headers: { Cookie: cookie, Origin: requestOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sort }),
  });
  assert.equal((await fetch(address + '/api/tasks')).status, 401);
  assert.deepEqual(await (await read('/api/tasks')).json(), { sort: 'number-desc', tasks: [{ ...card, pinned: false }, { ...older, pinned: false }] });
  assert.equal((await pin(5, true, 'http://example.test')).status, 403);
  assert.equal((await pin(5, 'true')).status, 400);
  assert.equal((await pin(9, true)).status, 404);
  assert.deepEqual(await (await pin(5, true)).json(), { pinned: true });
  assert.deepEqual((await (await read('/api/tasks')).json()).tasks[0], { ...card, pinned: true });
  assert.deepEqual(await (await pin(5, false)).json(), { pinned: false });
  assert.equal((await changeSort('priority', 'http://example.test')).status, 403);
  assert.equal((await changeSort('unknown')).status, 400);
  assert.deepEqual(await (await changeSort('priority')).json(), { sort: 'priority' });
  assert.equal((await (await read('/api/tasks')).json()).sort, 'priority');
  assert.deepEqual(calls, [
    ['web-kanban', '--state', 'blocked', '--before', '8'],
    ['web-kanban'],
    ['web-kanban', '--before', '5'],
    ['web-kanban'],
    ['web-kanban', '--before', '5'],
    ['web-kanban'],
    ['web-kanban', '--before', '5'],
    ['web-kanban', '--id', '5'],
    ['web-kanban', '--id', '9'],
    ['web-tasks'],
    ['web-task-pin', '9', 'true'],
    ['web-task-pin', '5', 'true'],
    ['web-tasks'],
    ['web-task-pin', '5', 'false'],
    ['web-task-sort', 'priority'],
    ['web-tasks'],
  ]);
});

test('Kanban detail passes the configured tmux socket and remains readable without a tmux server', async (t) => {
  const directory = await scratch(t);
  const core = join(directory, 'core-fixture');
  await writeFile(core, String.raw`#!/bin/sh
if [ -n "$TMUX_AGENT_WORKBENCH_TMUX_SOCKET" ]; then
  printf '{"socket":"%s"}\n' "$TMUX_AGENT_WORKBENCH_TMUX_SOCKET"
else
  printf '{}\n'
fi
`, { mode: 0o700 });
  const socket = join(directory, 'explicit-socket');
  const node = new LocalNode({ core, socket });
  delete node.env.TMUX_AGENT_WORKBENCH_TMUX_SOCKET;
  assert.deepEqual(await node.kanban({ id: '5' }), { socket });
  assert.deepEqual(await node.kanban({}), {});

  node.socket = undefined;
  const discovered = join(directory, 'discovered-socket');
  node.tmux = async () => discovered + '\n';
  assert.deepEqual(await node.kanban({ id: '5' }), { socket: discovered });
  let probes = 0;
  node.tmux = async () => {
    probes++;
    throw new Error('No tmux server.');
  };
  assert.deepEqual(await node.kanban({}), {});
  assert.equal(probes, 0);
  assert.deepEqual(await node.kanban({ id: '5' }), {});
  assert.equal(probes, 1);
});

test('Kanban history fallback resolves the assigned workflow ID to the archived native ID', async (t) => {
  const directory = await scratch(t);
  const store = new Store(directory);
  const taskThread = 'f3286d84-bdfb-8278-a35f-60efd3837751';
  const thread = 'ses_native_executor';
  const direction = 'd6f616f6-9c92-4dc2-937e-662b514f1f71';
  const executor = { thread: taskThread, direction };
  await writeFile(join(directory, 'direction-roster.json'), JSON.stringify([
    { id: 'former-executor', node: 'local', thread, taskThread, direction, kind: 'opencode', terminatedAt: 1000 },
  ]));
  const local = {
    cleanup() {}, close() {},
    kanbanBridgeInfo: () => ({ socket: join(directory, 'tasks.sock'), marker: join(directory, 'tasks-route.json') }),
    kanbanCall: () => ({}),
    request(method, args) {
      if (method === 'kanban') return { id: 159, assignee: executor };
      assert.equal(method, 'history');
      assert.equal(args.thread, thread);
      assert.equal(args.archivedKind, 'opencode');
      return { messages: [], taskThread };
    },
  };
  const origin = 'https://workbench.example';
  store.writeKeys([{ id: 'owner', grant: { role: 'owner' } }]);
  const cookie = new Auth(store, new URL(origin)).issueSession('owner').split(';')[0];
  const gateway = await startServer({ store, local, localName: 'fixture', listen: '127.0.0.1:0', origin, sharedTasks: true });
  t.after(() => gateway.close());
  const read = (id) => fetch('http://127.0.0.1:' + gateway.address.port + '/api/history?'
    + new URLSearchParams({ task: '159', agent: id, thread: id }), { headers: { Cookie: cookie } });
  const result = await read(taskThread);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { messages: [] });
  assert.equal((await read('d3a54b6b-c981-4429-a799-e31839916954')).status, 404);
});

test('live command discovery requires write access while skill hints remain readable', async (t) => {
  const store = new Store(await scratch(t));
  const origin = 'https://workbench.example';
  store.enroll(store.issue('node', 'remote'));
  store.writeKeys([
    { id: 'viewer', grant: { role: 'viewer', nodes: ['local'] } },
    { id: 'operator', grant: { role: 'operator', nodes: ['local'] } },
    { id: 'remote-operator', grant: { role: 'operator', nodes: ['remote'] } },
  ]);
  const auth = new Auth(store, new URL(origin));
  const cookies = new Map(['viewer', 'operator', 'remote-operator'].map((id) => [id, auth.issueSession(id).split(';')[0]]));
  const requests = [];
  const local = { cleanup() {}, close() {}, request(method, args) {
    requests.push([method, args.kind]);
    return { suggestions: [] };
  } };
  const gateway = await startServer({ store, local, localName: 'fixture', listen: '127.0.0.1:0', origin });
  t.after(() => gateway.close());
  const address = 'http://127.0.0.1:' + gateway.address.port;
  const target = { node: 'local', pane: '1.2.3.4', agent: 'example', thread: 'thread' };
  const read = (kind, id) => fetch(address + '/api/chat-capabilities?' + new URLSearchParams({ ...target, kind }),
    { headers: { Cookie: cookies.get(id) } });
  const probe = (id) => fetch(address + '/api/chat-commands', {
    method: 'POST',
    headers: { Cookie: cookies.get(id), Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(target),
  });

  assert.equal((await read('skills', 'viewer')).status, 200);
  assert.equal((await probe('viewer')).status, 403);
  assert.equal((await read('commands', 'viewer')).status, 400);
  assert.equal((await probe('remote-operator')).status, 403);
  assert.deepEqual(requests, [['chat-capabilities', 'skills']]);
  assert.equal((await probe('operator')).status, 200);
  assert.equal((await probe('viewer')).status, 403);
  assert.deepEqual(requests, [['chat-capabilities', 'skills'], ['chat-capabilities', 'commands']]);
});

test('CLI lifecycle and ACP interactions require the account owner', async (t) => {
  const store = new Store(await scratch(t));
  const origin = 'https://workbench.example';
  store.writeKeys([
    { id: 'viewer', grant: { role: 'viewer', nodes: ['local'] } },
    { id: 'operator', grant: { role: 'operator', nodes: ['local'] } },
    { id: 'owner' },
  ]);
  const auth = new Auth(store, new URL(origin));
  const cookies = new Map(['viewer', 'operator', 'owner'].map((id) => [id, auth.issueSession(id).split(';')[0]]));
  const requests = [];
  const local = { cleanup() {}, close() {}, request(method, args) {
    requests.push([method, args.kind]);
    if (method === 'chat-settings') return { inputReady: false, decision: { title: 'private' }, lastRoute: { provider: 'private' } };
    return { ok: true };
  } };
  const gateway = await startServer({ store, local, localName: 'fixture', listen: '127.0.0.1:0', origin });
  t.after(() => gateway.close());
  const address = 'http://127.0.0.1:' + gateway.address.port;
  const target = { node: 'local', pane: '1.2.3.4', agent: 'example', thread: 'thread' };
  const read = (id) => fetch(address + '/api/chat-settings?' + new URLSearchParams(target),
    { headers: { Cookie: cookies.get(id) } }).then((res) => res.json());
  const post = (id, path) => fetch(address + '/api/' + path, {
    method: 'POST',
    headers: { Cookie: cookies.get(id), Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...target, operation: 'inspect' }),
  });
  for (const role of ['operator', 'viewer']) {
    assert.deepEqual(await read(role), { inputReady: false });
    for (const path of ['cli-lifecycle', 'acp-decision']) assert.equal((await post(role, path)).status, 403);
  }
  assert.deepEqual(requests.map(([method]) => method), ['chat-settings', 'chat-settings']);
  assert.equal((await read('owner')).decision.title, 'private');
  assert.equal((await read('owner')).lastRoute.provider, 'private');
  const inspection = await post('owner', 'cli-lifecycle');
  assert.equal(inspection.status, 200);
  assert.match(inspection.headers.get('cache-control'), /no-store/);
  assert.equal((await post('owner', 'acp-decision')).status, 200);
});

test('Kanban confirmations validate writes and keep core results readable on the task', async (t) => {
  const store = new Store(await scratch(t));
  const origin = 'https://workbench.example';
  store.writeKeys([
    { id: 'owner' },
    { id: 'viewer', grant: { role: 'viewer', nodes: ['local'] } },
    { id: 'remote-operator', grant: { role: 'operator', nodes: ['remote'] } },
  ]);
  const auth = new Auth(store, new URL(origin));
  const session = (id) => auth.issueSession(id).split(';')[0];
  const owner = session('owner');
  const viewer = session('viewer');
  const remote = session('remote-operator');
  const local = new LocalNode({});
  const card = { id: 5, title: 'Validate the board', state: 'blocked' };
  const id = '01944000-1111-7777-aaaa-555555555555';
  const requester = { title: 'Owner', thread: id };
  let item = { id, title: 'Choose a source', message: 'Can we proceed?', participants: [requester] };
  const commands = [];
  const reject = (reason) => { throw Object.assign(new Error(reason), { stderr: 'tmux-agent-workbench: ' + reason + '\n' }); };
  local.coreCommand = async (args) => {
    if (args[0] === 'web-kanban') return JSON.stringify(args[2] === '5' ? { ...card, confirmations: [item] }
      : { id: 6, state: 'todo', title: 'Unrelated task', confirmations: [] });
    if (args[1] === 'skip' && args[2] === '--help') return 'Usage: tmux-agent-workbench web-confirmations skip --thread <THREAD> --id <ID>';
    commands.push(args);
    if (args[3] === '9') reject('task not found');
    if (args[3] !== '5' || args[5] !== id) reject('confirmation was not found for this task');
    if (args[1] === 'task-skip') {
      if (item.resolution) reject('this confirmation has already been answered');
      item = { ...item, skippedAt: 10 };
    } else if (args[1] === 'task-retry') {
      if (!item.resolution) reject('this confirmation has no answer to send');
      item = { ...item, resolution: { ...item.resolution, awaitingDelivery: [] } };
    } else {
      if (item.resolution) reject('this confirmation has already been answered');
      item = { ...item, resolution: { from: requester, via: 'kanban', message: args[6].slice('--message='.length),
        at: 1, awaitingDelivery: [requester] } };
    }
    return JSON.stringify(item);
  };
  const gateway = await startServer({ store, local, localName: 'fixture', listen: '127.0.0.1:0', origin });
  t.after(() => gateway.close());
  const address = 'http://127.0.0.1:' + gateway.address.port;
  const get = (task, Cookie) => fetch(address + '/api/kanban/' + task, { headers: { Cookie } });
  const post = (task, input, headers = {}) => fetch(address + '/api/kanban/' + task + '/confirmations', {
    method: 'POST', body: JSON.stringify(input), headers: {
      Cookie: owner, Origin: origin, 'Content-Type': 'application/json', ...headers,
    },
  });
  const answer = { id, message: '  --Proceed  ' };
  assert.deepEqual((await (await get(5, viewer)).json()).confirmations, [item]);
  assert.deepEqual((await (await get(6, owner)).json()).confirmations, []);
  assert.equal((await post(5, answer, { Cookie: viewer })).status, 403);
  assert.equal((await post(5, { id, retry: true }, { Cookie: viewer })).status, 403);
  assert.equal((await post(5, { id, skip: true }, { Cookie: viewer })).status, 403);
  assert.equal((await post(5, answer, { Cookie: remote })).status, 403);
  assert.equal((await post(5, answer, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await post(5, answer, { 'Content-Type': 'text/plain' })).status, 415);
  for (const invalid of [
    { ...answer, node: 'remote' }, { ...answer, task: 6 }, { ...answer, retry: true },
    { ...answer, id: 'invalid' }, { id, message: ' ' }, { id, message: '🦦'.repeat(1501) },
    { id, message: 'a\0b' }, { id, retry: false }, { id }, { ...answer, skip: true }, { id, retry: true, skip: true },
  ]) assert.equal((await post(5, invalid)).status, 400, JSON.stringify(invalid));
  assert.equal((await post(0, answer)).status, 400);
  assert.deepEqual(commands, []);

  const expectError = async (task, input, status, error) => {
    const response = await post(task, input);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
  };
  await expectError(6, answer, 404, 'This confirmation is unavailable.');
  await expectError(5, { ...answer, id: '01944000-1111-7777-aaaa-444444444444' }, 404, 'This confirmation is unavailable.');
  await expectError(9, answer, 404, 'Task not found.');
  await expectError(5, { id, retry: true }, 409, 'This confirmation has no answer to send.');
  const delivered = await post(5, answer);
  assert.equal(delivered.status, 200);
  assert.equal((await delivered.json()).resolution.message, '--Proceed');
  assert.deepEqual((await (await get(5, owner)).json()).confirmations, [item]);
  await expectError(5, { id, message: 'Different answer' }, 409, 'This confirmation has already been answered.');
  const retried = await post(5, { id, retry: true });
  assert.equal(retried.status, 200);
  assert.deepEqual((await retried.json()).resolution.awaitingDelivery, []);
  assert.deepEqual((await (await get(5, viewer)).json()).confirmations, [item]);
  assert.deepEqual(commands.slice(-3), [
    ['web-confirmations', 'task-resolve', '--task', '5', '--id', id, '--message=--Proceed'],
    ['web-confirmations', 'task-resolve', '--task', '5', '--id', id, '--message=Different answer'],
    ['web-confirmations', 'task-retry', '--task', '5', '--id', id],
  ]);
  await expectError(5, { id, skip: true }, 409, 'This confirmation has already been answered.');
  item = { id, title: item.title, message: item.message, participants: [requester] };
  const skipped = await post(5, { id, skip: true });
  assert.equal(skipped.status, 200);
  assert.deepEqual(await skipped.json(), { ...item, skippedAt: 10 });
  assert.deepEqual(commands.at(-1), ['web-confirmations', 'task-skip', '--task', '5', '--id', id]);
  assert.equal((await (await get(5, owner)).json()).confirmationSkip, true);
});

test('gateway serves matching languages for the app shell, manifest, assistant title, and errors', async (t) => {
  const store = new Store(await scratch(t));
  const origin = 'http://localhost:7080';
  store.writeKeys([{ id: 'fixture-browser' }]);
  const cookie = new Auth(store, new URL(origin)).issueSession('fixture-browser').split(';')[0];
  const assistant = { id: 'assistant', title: 'project-session', session: 'project-session' };
  const task = { id: 'task', title: 'project-session', session: 'project-session' };
  const sessions = [{ id: '$1', title: 'project-session' }];
  const local = { cleanup() {}, close() {}, request(method) {
    assert.equal(method, 'catalog');
    return { agents: [assistant, task], pinnedAgents: [{ ...assistant, assistant: true }, task], sessions };
  } };
  const previous = process.env.LOCALE;
  t.after(() => {
    if (previous === undefined) delete process.env.LOCALE;
    else process.env.LOCALE = previous;
  });
  const workers = [];
  for (const [locale, lang, title, error, assistantTitle] of [
    ['en-GB', 'en', 'Sign in to Workbench', 'Sign in to Workbench.', 'Personal assistant'],
    ['zh_CN.UTF-8', 'zh-CN', '登录工作台', '请登录工作台。', '个人助理'],
  ]) {
    process.env.LOCALE = locale;
    const gateway = await startServer({ store, local, localName: 'fixture', listen: '127.0.0.1:0', origin });
    const address = 'http://127.0.0.1:' + gateway.address.port;
    try {
      const html = await fetch(address + '/?refresh=1').then((response) => response.text());
      assert.ok(html.includes('<html lang="' + lang + '">'));
      assert.ok(html.includes(title));
      assert.ok(!html.includes('{{'));
      const manifest = await fetch(address + '/manifest.webmanifest').then((response) => response.json());
      assert.equal(manifest.lang, lang);
      assert.equal(manifest.display, 'standalone');
      assert.equal(manifest.theme_color, undefined);
      assert.equal(manifest.background_color, undefined);
      for (const [mode, color] of [['light', '#fafafa'], ['dark', '#282c34']]) {
        const themed = await fetch(address + '/manifest-' + mode + '.webmanifest').then((response) => response.json());
        assert.deepEqual(themed, { ...manifest, theme_color: color, background_color: color });
      }
      assert.ok(html.includes('id="page-theme-color"'));
      assert.ok(html.includes(':root { --paper: #fafafa; }'));
      assert.ok(html.includes(':root[data-theme="dark"] { --paper: #282c34; }'));
      assert.ok(html.includes('data-light="#fafafa" data-dark="#282c34"'));
      const version = html.match(/src="\/app\.js\?v=([a-f0-9]{16})"/)?.[1];
      assert.ok(version);
      assert.ok(html.includes('src="/appearance.js?v=' + version + '"'));
      assert.ok(html.includes('id="connection-overlay"'));
      assert.ok(html.includes('id="task-rows"'));
      assert.ok(html.includes('id="task-view"'));
      assert.ok(html.includes('id="kanban-board-dialog"'));
      assert.ok(html.includes('href="/style.css?v=' + version + '"'));
      const resetHref = '/reset.css?v=' + version;
      assert.ok(html.indexOf(resetHref) > 0 && html.indexOf(resetHref) < html.indexOf('/style.css?v=' + version));
      const reset = await fetch(address + resetHref).then((response) => response.text());
      assert.match(reset, /modern-normalize v3\.0\.1/);
      assert.match(reset, /-webkit-tap-highlight-color: transparent/);
      const style = await fetch(address + '/style.css?v=' + version).then((response) => response.text());
      assert.match(style, /:root \{ color-scheme: light;\s+--paper: #fafafa;/);
      assert.match(style, /:root\[data-theme="dark"\] \{ color-scheme: dark;\s+--paper: #282c34;/);
      assert.ok(style.includes('--terminal-ansi-15:'));
      assert.ok(html.includes('src="/vendor/markdown-it.js?v=' + version + '"'));
      assert.equal((await fetch(address + '/vendor/markdown-it.js?v=' + version)).status, 200);
      const script = await fetch(address + '/app.js?v=' + version).then((response) => response.text());
      assert.ok(script.includes('"language":"' + lang + '"'));
      assert.ok(script.includes("const appVersion = '" + version + "'"));
      assert.ok(!script.includes('WORKBENCH_LOCALE'));
      const protectedWorkspace = await fetch(address + '/api/workspace');
      assert.equal(protectedWorkspace.status, 401);
      assert.deepEqual(await protectedWorkspace.json(), { error });
      const response = await fetch(address + '/api/workspace', { headers: { Cookie: cookie } });
      assert.equal(response.status, 200);
      const { nodes: [machine] } = await response.json();
      assert.deepEqual(machine.agents, [{ ...assistant, title: assistantTitle }, task]);
      assert.deepEqual(machine.pinnedAgents, [{ ...assistant, assistant: true, title: assistantTitle }, task]);
      assert.deepEqual(machine.sessions, sessions);
      const badMarkdown = address + '/api/github-markdown?path=' + encodeURIComponent('//external.example/file.md');
      assert.equal((await fetch(badMarkdown)).status, 401);
      assert.equal((await fetch(badMarkdown, { headers: { Cookie: cookie } })).status, 400);
      const worker = await fetch(address + '/sw.js').then((response) => response.text());
      for (const module of ['chat-state.js', 'composer-focus.js', 'connection.js', 'dom.js', 'kanban-board.js', 'link-actions.js',
        'link-panel.js', 'link-policy.js', 'mermaid-preview.js', 'message-tools.js', 'notifications.js', 'terminal.js']) {
        assert.ok(script.includes('./' + module + '?v=' + version));
        assert.ok(worker.includes('/' + module));
        assert.equal((await fetch(address + '/' + module + '?v=' + version)).status, 200);
      }
      const modules = new Map([['/app.js', script]]);
      for (const [importer, source] of modules) {
        for (const [, name, query] of source.matchAll(/(?:\bfrom\s*|^\s*import\s*)['"]\.\/([\w/-]+\.js)([^'"]*)['"]/gm)) {
          const asset = '/' + name;
          assert.equal(query, '?v=' + version, importer + ' imports ' + name);
          assert.ok(worker.includes(JSON.stringify(asset)), asset + ' must be in the application shell');
          if (modules.has(asset)) continue;
          const response = await fetch(address + asset + query);
          assert.equal(response.status, 200, asset);
          assert.match(response.headers.get('content-type'), /^text\/javascript\b/, asset);
          modules.set(asset, await response.text());
        }
      }
      const panel = await fetch(address + '/link-panel.js?v=' + version).then((response) => response.text());
      assert.ok(panel.includes('./dom.js?v=' + version));
      assert.ok(panel.includes('./link-preview.js?v=' + version));
      assert.ok(panel.includes('./link-tabs.js?v=' + version));
      for (const module of ['/link-preview.js', '/link-tabs.js', '/reader-preview.js', '/file-preview.js', '/image-viewer.js', '/state-filters.js',
        '/vendor/markdown-it.js', '/vendor/readability.js', '/vendor/highlight.js', '/vendor/panzoom.js']) {
        assert.ok(worker.includes(module));
        assert.equal((await fetch(address + module + '?v=' + version)).status, 200);
      }
      assert.ok(html.includes('src="/vendor/panzoom.js?v=' + version + '"'));
      const diagram = await fetch(address + '/mermaid-renderer.html?v=' + version);
      assert.match(diagram.headers.get('content-security-policy'), /^sandbox allow-scripts; default-src 'none';/);
      assert.match(diagram.headers.get('content-security-policy'), /frame-ancestors 'self'/);
      assert.equal(diagram.headers.get('x-frame-options'), null);
      assert.ok((await diagram.text()).includes('/vendor/mermaid.js?v=' + version));
      assert.ok(!worker.includes('/vendor/mermaid.js'));
      assert.ok(worker.includes('/reset.css'));
      workers.push(worker);
    } finally {
      await gateway.close();
    }
  }
  assert.notEqual(...workers);
});

test('history and the conversation queue omit legacy roster notices while keeping other entries', async (t) => {
  const store = new Store(await scratch(t));
  const origin = 'http://localhost:7080';
  store.writeKeys([{ id: 'fixture-browser' }]);
  const cookie = new Auth(store, new URL(origin)).issueSession('fixture-browser').split(';')[0];
  const user = (id, text) => ({ id, text, role: 'user' });
  const roster = '[Workbench direction · subagent updates]\n'
    + '[{"pane":"%3","title":"Build","state":"blocked","blockedReason":"hook_review"}]';
  const blocker = roster + '\nUse direction status for the live roster. These members just became blocked.';
  const thread = '28ed0471-72fb-4fe9-9611-db0d9ce784b1';
  const messageId = '7d41d6a3-4269-40bc-8dc4-4735619abf2a';
  const updateText = 'Only the update.\n\n- Verification **passed**.';
  const update = '[Workbench message] ' + JSON.stringify({
    version: 1, id: messageId, type: 'task.updated', recipient: { thread },
    sender: { role: 'executor', title: 'Build' }, task: { id: 12, revision: 3, title: 'Review' },
    instruction: 'This instruction is for the Agent.',
  }) + '\n' + updateText;
  const confirmation = { id: 'answer-request', title: 'Choose a target', state: 'pending' };
  const local = {
    request(method, { before }) {
      if (method === 'confirmations') return { items: [confirmation] };
      if (method === 'chat-queue') return { thread, items: [{ text: blocker }, { text: 'A queued instruction' }, { text: update }] };
      assert.equal(method, 'history');
      if (before) return { before: null, messages: [user(12, roster)] };
      return { before: 19, messages: [
        user(20, roster),
        user(21, '[Workbench direction · Subagent report · %3]\nChecks complete'),
        user(22, '[Workbench direction · Expert assignment · %7]\nCheck the build'),
        user(23, 'Example roster:\n' + roster),
        user(24, '[Workbench direction · subagent updates]\n[{"pane":"%3","state":"done"}]'),
        user(25, blocker),
        user(26, update),
      ] };
    },
    cleanup() {},
    close() {},
  };
  const gateway = await startServer({ store, local, localName: 'fixture', origin, listen: 'localhost:0' });
  t.after(() => gateway.close());
  const get = async (path) => {
    const response = await fetch('http://127.0.0.1:' + gateway.address.port + path, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const latest = await get('/api/history?thread=' + thread);
  assert.equal(latest.before, 19);
  assert.deepEqual(latest.messages.map(({ id }) => id), [21, 22, 23, 26]);
  assert.deepEqual(latest.messages[0].workbench, { kind: 'report', pane: '%3', title: 'Build' });
  assert.equal(latest.messages[1].workbench.kind, 'assignment');
  assert.equal(latest.messages[2].text, 'Example roster:\n' + roster);
  const card = { role: 'workbench', text: updateText, workbench: {
    messageId, kind: 'task', type: 'task.updated', id: 12, revision: 3, title: 'Review', senderTitle: 'Build',
  } };
  assert.deepEqual(latest.messages[3], { id: 26, ...card });
  assert.deepEqual(await get('/api/history?before=19'), { before: null, messages: [] });
  assert.deepEqual(await get('/api/chat-queue?agent=test&pane=1.2.3.4&thread=' + thread), {
    thread, items: [{ role: 'user', text: 'A queued instruction' }, card],
  });
  assert.deepEqual(await get('/api/confirmations'), { items: [confirmation] });
});

test('versioned collaboration messages keep Markdown separate from protocol metadata', () => {
  const recipient = { direction: 'd402add4-a2b7-4459-9bd4-30a747589d70', thread: '8ea733c8-1541-4fbe-9d30-1b0c44cf6831' };
  const sender = { ...recipient, role: 'owner', pane: '%12', title: '发布方向', thread: '593a9f3e-8399-4e54-9f08-9cf108379aa9' };
  const messageId = '7f6f7887-0383-4605-b346-1447ae12532b';
  const confirmation = 'dff68e1f-43bf-4363-a076-90781f21fd71';
  const task = { id: 22, revision: 3, title: 'Release' };
  const text = '[Workbench Task · 42 · revision 1]\n**Example**\n\nApply this answer as discussed.';
  const input = (type, extra = {}) => ({
    role: 'user', text: '[Workbench message] ' + JSON.stringify({
      version: 1, id: messageId, type, sender, recipient, ...extra,
    }) + '\n' + text,
  });
  const rows = [
    input('direction.assigned'),
    input('direction.reported', { sender: { ...sender, role: 'executor' } }),
    input('task.assigned', { task }),
    input('task.retirement-requested', { task }),
    input('confirmation.resolved', {
      id: confirmation + ':' + recipient.thread, confirmation, title: 'Release?', question: 'Which host?',
    }),
  ];
  const cards = workbenchHistoryMessages(rows, { thread: recipient.thread });
  assert.deepEqual(cards.map(({ workbench }) => workbench.kind), ['assignment', 'report', 'task', 'task', 'confirmation']);
  assert.ok(cards.every((card) => card.role === 'workbench' && card.text === text));
  assert.equal(cards[0].workbench.title, sender.title);
  assert.equal(cards[0].workbench.senderThread, sender.thread);
  assert.equal(cards[4].workbench.question, 'Which host?');
  const agent = { id: 'original', thread: sender.thread, pane: { key: '1.2.3.4', pane: '%12' }, direction: sender.direction };
  assert.equal(workbenchMessageSender(cards[0], { id: 'recipient', ...recipient }, [agent]), agent);
  assert.equal(workbenchMessageSender(cards[0], { id: 'recipient', ...recipient }, [{ ...agent, thread: recipient.thread }]), null);
  const raw = [
    input('task.updated', { version: 2, task }),
    input('task.updated', { task: { ...task, revision: 0 } }),
    input('direction.assigned', { recipient: { ...recipient, thread: sender.thread } }),
    { role: 'user', text: '[Workbench message] {\nExample' },
    { ...rows[0], images: 1 },
  ];
  assert.deepEqual(workbenchHistoryMessages(raw, { thread: recipient.thread }), raw);
  assert.deepEqual(workbenchHistoryMessages([input('task.unknown', { task })], { thread: recipient.thread }),
    [{ role: 'workbench', text, workbench: { messageId, type: 'task.unknown', kind: 'system' } }]);
});

test('Workbench envelopes preserve their body and only project a valid first line', () => {
  const thread = '01944000-1111-7777-aaaa-555555555555';
  const direction = '28ed0471-72fb-4fe9-9611-db0d9ce784b1';
  const id = '01944000-1111-7777-aaaa-444444444444';
  const sender = { role: 'operator', title: 'Workbench' };
  const launch = { version: 1, id, sender, recipient: { direction }, type: 'direction.launch-assigned',
    instruction: 'Read AGENTS.md and take the Executor role.' };
  const body = 'First line\r\n\r\n[Workbench Task · 17 · revision 1]\n[Workbench message] {"type":"nested"}\n\n';
  const text = (header = launch) => '[Workbench message] ' + JSON.stringify(header) + '\n' + body;
  const row = (content, more = {}) => ({ role: 'user', text: content, ...more });
  const project = (messages) => workbenchHistoryMessages(messages, { thread });
  const [assigned, handoff, future, manager] = project([
    row(text()), row(text({ ...launch, type: 'agent.handoff', title: 'Release' })),
    row(text({ ...launch, type: 'future.changed', recipient: { thread }, taskId: 17 })),
    row(text({ ...launch, type: 'manager.ticket', recipient: { thread } })),
  ]);
  assert.deepEqual(assigned, { role: 'workbench', text: body,
    workbench: { messageId: id, type: launch.type, kind: 'assignment', source: 'user' } });
  assert.deepEqual(handoff.workbench, { messageId: id, type: 'agent.handoff', kind: 'handoff', title: 'Release' });
  assert.deepEqual(future.workbench, { messageId: id, type: 'future.changed', kind: 'system' });
  assert.equal(workbenchMessage(future, direction, [], roleText).labelKey, 'workbenchSystemMessage');
  const unknown = { role: 'workbench', text: 'Future event', workbench: { kind: 'future' } };
  assert.equal(workbenchMessage(unknown, direction, [], roleText).labelKey, 'workbenchSystemMessage');
  assert.equal(workbenchMessage({ ...unknown, role: 'user' }, direction, [], roleText), null);
  assert.equal(workbenchMessage(manager, direction, [], roleText).labelKey, 'workbenchManagerTicket');
  const ordinary = [row(text({ ...launch, version: 2 })), row(text({ ...launch, id: 'invalid' })),
    row(text({ ...launch, recipient: { direction, thread: id } })), row(text({ ...launch, sender: { ...sender, role: 'false' } })),
    row(text({ ...launch, recipient: { thread }, type: 'task.assigned' })), row('[Workbench message] {\n' + body),
    row('\n' + text()), row('Ordinary prose\n' + text()), row(text(), { role: 'assistant' }),
    row(text(), { images: 1 }), row(text(), { attachments: [{}] }), row(text(), { quote: { id: 3 } }),
    row('[Workbench quote v1: user message 4]\n> ' + text()), row('Read AGENTS.md first.\n\n[Workbench direction · User assignment]\nExample')];
  assert.deepEqual(project(ordinary), ordinary);
});

test('history recognizes structured collaboration notices and leaves quoted or incomplete text as user messages', () => {
  const confirmation = [
    '[Workbench confirmation · Resolved · 28ed0471-72fb-4fe9-9611-db0d9ce784b1]',
    '#15 本机验收', '', 'Question: Can we proceed?', '', 'Answer: Yes, proceed.',
    '', 'Apply this answer to the existing work. If this confirmation ID was already handled, do not repeat the action.',
  ].join('\r\n');
  const handoff = [
    'You are taking over an in-progress coding task from another coding agent.',
    'Continue the task autonomously from the existing working directory. Inspect the',
    'current worktree before editing. Use the summary as the current state and consult',
    "the source agent's transcript only if the summary points to it or more detail is",
    'needed. Do not merely acknowledge this handoff or wait for confirmation: begin',
    'working toward the stated objective immediately.',
    '', '[workbench context]', 'source_session: Workspace', 'source_window: Release task', 'source_pane: %7',
    'source_agent: codex', 'source_profile: codex', 'target_profile: other', 'cwd: /tmp/private',
    'repo_root: unknown', 'branch: main', 'HEAD: unknown', 'timestamp: 2026-12-01T09:00:00Z',
    '', '[agent handoff]', 'Run verification next.',
  ].join('\n');
  const cases = [
    [confirmation, { kind: 'confirmation', id: '28ed0471-72fb-4fe9-9611-db0d9ce784b1',
      title: '#15 本机验收', question: 'Can we proceed?' }, 'Yes, proceed.'],
    ['[Workbench direction · User assignment]\nReview it.', { kind: 'assignment', source: 'user' }, 'Review it.'],
    ['[Workbench Inbox · 用户补充] Supplement\nDetails', { kind: 'inbox', title: '用户补充' }, 'Supplement\n\nDetails'],
    ['[Workbench 跨方向依赖 · Sample]\nPlease review.', { kind: 'workspaceNotice', title: '跨方向依赖 · Sample' }, 'Please review.'],
    ['[Workbench #8 / Candidate ready]\nReview link', { kind: 'workspaceNotice', title: '#8 / Candidate ready' }, 'Review link'],
    ['[Workbench direction · 全屏 TUI 切换回执]\nThe switch failed.', { kind: 'terminalNotice' }, 'The switch failed.'],
    ['[自动巡检 watch-fixture01] Scheduled check found a new result.\r\nhttps://example.com/check/42\r\n通知编号 watch-fixture01',
      { kind: 'watch', title: 'watch-fixture01' }, 'Scheduled check found a new result.\nhttps://example.com/check/42'],
    [handoff, { kind: 'handoff', title: 'Release task' }, 'Run verification next.'],
    ...['assignment update', 'scope update', 'review', 'note'].map((type) => [
      '[Workbench direction · Expert ' + type + ' · %7] Next steps',
      { kind: 'directionNotice', type, pane: '%7' },
      'Next steps',
    ]),
  ];
  const rows = cases.map(([text]) => ({ role: 'user', text }));
  const projected = workbenchHistoryMessages(rows);
  assert.deepEqual(projected, cases.map(([, workbench, text]) => ({ role: 'workbench', workbench, text })));
  const labels = ['workbenchInboxNotice', 'workbenchWorkspaceNotice', 'workbenchWorkspaceNotice',
    'workbenchTerminalNotice', 'workbenchWatch', 'workbenchHandoff', 'workbenchAssignmentUpdate',
    'workbenchScopeUpdate', 'workbenchReview', 'workbenchDirectionNote'];
  for (const [index, row] of projected.slice(2).entries()) {
    const notice = workbenchMessage(row, null, [], roleText);
    assert.equal(notice.kind, 'notice');
    assert.equal(notice.labelKey, labels[index]);
    assert.equal(notice.title, row.workbench.title);
    if (row.workbench.kind === 'inbox') assert.equal(notice.author, 'Inbox');
    if (row.workbench.kind === 'directionNotice') assert.equal(notice.author, 'Owner');
  }
  const ordinary = ['Example:\n' + confirmation, confirmation.split('\r\n\r\nApply')[0], '[普通标签] 正常正文',
    '[Documentation](https://example.com)\nDetails', '[Documentation]: https://example.com\nDetails',
    '[Workbench quote v1: user message 4]\n> A quote\n[/Workbench quote]\n\nA reply']
    .map((text) => ({ role: 'user', text }));
  assert.deepEqual(workbenchHistoryMessages([...ordinary, { ...rows[0], images: 1 }]), [...ordinary, { ...rows[0], images: 1 }]);
  const heading = '[发布结果]\r\n';
  const generic = { role: 'user', text: heading + '  保留原文。' };
  assert.deepEqual(workbenchHistoryMessages([generic]), [generic]);
});

test('gateway protects data and accepts an outbound node handshake only after enrollment', async (t) => {
  const store = new Store(await scratch(t));
  const local = { request: () => ({}), cleanup() {}, close() {} };
  const origin = 'http://localhost:7080';
  store.writeKeys([{ id: 'fixture-browser' }]);
  const cookie = new Auth(store, new URL(origin)).issueSession('fixture-browser').split(';')[0];
  const gateway = await startServer({ store, local, localName: 'fixture', origin, listen: 'localhost:0' });
  const address = 'http://127.0.0.1:' + gateway.address.port;
  const controller = new AbortController();
  let connector;
  try {
    assert.equal(gateway.address.address, '127.0.0.1');
    assert.equal((await fetch(address + '/api/workspace')).status, 401);
    assert.equal((await fetch(address + '/api/history-tool-result')).status, 401);
    assert.equal((await fetch(address + '/api/history-skill')).status, 401);
    const invitationEndpoint = address + '/api/passkeys/invitations';
    for (const [requestOrigin, expected] of [[origin, 401], ['https://untrusted.example', 403]]) {
      for (const endpoint of [invitationEndpoint, address + '/api/close', address + '/api/file-preview']) {
        const response = await fetch(endpoint, { method: 'POST', headers: { Origin: requestOrigin } });
        assert.equal(response.status, expected);
      }
    }
    assert.deepEqual(await readdir(store.invites), []);
    assert.equal((await fetch(address + '/api/auth/login/options', {
      method: 'POST', headers: { Origin: 'https://untrusted.example' },
    })).status, 403);
    const session = await fetch(address + '/api/session');
    assert.equal(session.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await session.json(), { authenticated: false });
    const app = await fetch(address + '/manifest.webmanifest').then((response) => response.json());
    assert.equal(app.display, 'standalone');
    const crossOrigin = await new Promise((resolve) => {
      const socket = new WebSocket('ws://127.0.0.1:' + gateway.address.port + '/api/terminal', { origin: 'https://untrusted.example' });
      socket.on('unexpected-response', (_request, response) => { response.resume(); resolve(response.statusCode); });
      socket.on('error', () => {});
    });
    assert.equal(crossOrigin, 403);
    const rejectedReader = new URL('/api/reader-source', address);
    rejectedReader.searchParams.set('url', 'https://web.dev.example/articles/manifest-updates');
    assert.equal((await fetch(rejectedReader)).status, 401);
    assert.equal((await fetch(rejectedReader, { headers: { Cookie: cookie } })).status, 400);
    const invite = store.issue('node', 'remote');
    const connectorState = join(store.directory, 'fixture-connector');
    const joiner = spawn(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)),
      'node', 'join', '--gateway', address, '--state', connectorState],
    { stdio: ['pipe', 'ignore', 'inherit'] });
    const exited = once(joiner, 'close');
    await delay(80);
    joiner.stdin.end(invite + '\n');
    assert.equal((await exited)[0], 0);
    const config = readJson(join(connectorState, 'connector.json'));
    await assert.rejects(enrollNode(address, invite), { status: 403 });
    const fileReply = { path: '/fixture/example.md', name: 'example.md', mime: 'text/markdown', content: 'IyBFeGFtcGxl' };
    const fileRequest = { node: 'remote', agent: 'fixture', pane: '1.2.3.4', thread: 'fixture-thread', path: 'example.md' };
    const resultRequest = { agent: 'fixture', thread: 'fixture-thread', call: '123', result: '456' };
    const resultReply = { output: 'fixture command output', exitCode: 0 };
    const skillRequest = { agent: 'fixture', thread: '01944000-1111-7777-aaaa-555555555555', message: '789', index: '0' };
    const skillReply = { name: 'example', text: '# Recorded skill instructions' };
    const requests = [];
    const connected = new Promise((resolve) => {
      connector = runConnector(config, { ...local, close: resolve, request(method, args) {
        requests.push({ method, args });
        return { 'history-tool-result': resultReply, 'history-skill': skillReply, 'file-preview': fileReply }[method];
      } }, controller.signal);
    });
    await delay(130);
    assert.equal(store.enrolled(config.id).id, 'remote');
    const preview = await fetch(address + '/api/file-preview', {
      method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(fileRequest),
    });
    assert.equal(preview.status, 200);
    assert.deepEqual(await preview.json(), fileReply);
    const { node, ...expectedArgs } = fileRequest;
    const endpoint = address + '/api/history-tool-result?' + new URLSearchParams({ node, ...resultRequest });
    const result = await fetch(endpoint, { headers: { Cookie: cookie } });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await result.json(), resultReply);
    const skill = await fetch(address + '/api/history-skill?' + new URLSearchParams({ node, ...skillRequest }), {
      headers: { Cookie: cookie },
    });
    assert.equal(skill.status, 200);
    assert.equal(skill.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await skill.json(), skillReply);
    assert.deepEqual(requests, [
      { method: 'file-preview', args: { ...expectedArgs, allowOutsideWorkspace: true } },
      { method: 'history-tool-result', args: resultRequest },
      { method: 'history-skill', args: skillRequest },
    ]);
    controller.abort();
    await connected;
  } finally {
    controller.abort();
    await connector;
    await gateway.close();
  }
});

test('rename is authorized and routed to the exact node, with a legacy-node upgrade error', { timeout: 20_000 }, async (t) => {
  const store = new Store(await scratch(t));
  const origin = 'https://workbench.example';
  const peers = ['executor-node', 'older-node'];
  const credentials = new Map(peers.map((id) => [id, store.enroll(store.issue('node', id))]));
  store.writeKeys([
    { id: 'owner' }, { id: 'operator', grant: { role: 'operator', nodes: ['executor-node'] } },
    { id: 'viewer', grant: { role: 'viewer', nodes: ['executor-node'] } },
  ]);
  const auth = new Auth(store, new URL(origin));
  const cookies = new Map(['owner', 'operator', 'viewer'].map((id) => [id, auth.issueSession(id).split(';')[0]]));
  const direction = '11aa0000-1111-7777-aaaa-555555555555';
  const thread = '22bb0000-1111-7777-aaaa-555555555555';
  const taskThread = '33cc0000-1111-7777-aaaa-555555555555';
  const ownerDirection = '44dd0000-1111-7777-aaaa-555555555555';
  const assignment = { id: 1, executorThread: taskThread, executorNode: 'executor-node', executorDirection: direction,
    ownerNode: 'local', ownerDirection };
  const record = { id: 'agent-' + '1'.repeat(24), title: 'Original', direction, thread, taskThread, kind: 'codex',
    pane: { pane: '%3', key: '1.2.3.4', session: '$2', window: '@3', windowName: 'Original' } };
  const records = new Map(['local', ...peers].map((id) => [id, { ...record }]));
  const mutations = [];
  const node = (id) => ({ cleanup() {}, close() {}, request(method, args) {
    if (method === 'catalog') return { snapshotAvailable: true, agentRename: id !== 'older-node', agents: [records.get(id)] };
    if (method !== 'rename-agent') return {};
    if (id === 'older-node') throw unsupportedNodeOperation();
    mutations.push({ id, args });
    records.set(id, { ...records.get(id), title: args.title, manualTitle: args.title });
    return { title: args.title };
  } });
  const gateway = await startServer({ store, local: node('local'), localName: 'Local', origin, listen: '127.0.0.1:0' });
  const address = 'http://127.0.0.1:' + gateway.address.port;
  const connectors = [];
  const connect = (id) => {
    const controller = new AbortController();
    const task = runConnector({ ...credentials.get(id), gateway: address }, node(id), controller.signal);
    connectors.push({ controller, task });
    return connectors.at(-1);
  };
  const executor = connect('executor-node');
  connect('older-node');
  t.after(async () => {
    for (const { controller } of connectors) controller.abort();
    await Promise.all([...connectors.map(({ task }) => task), gateway.close()]);
  });

  const workspace = () => fetch(address + '/api/workspace', { headers: { Cookie: cookies.get('owner') } }).then((res) => res.json());
  async function observed(id, state, title) {
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline) {
      const node = (await workspace()).nodes.find((item) => item.id === id);
      if (node?.state === state && (!title || (node.snapshotAvailable && node.agents[0]?.title === title))) return node;
      await delay(50);
    }
    assert.fail(`${id} did not report ${state} ${title || ''}`);
  }
  const input = { ...record.pane, agent: record.id, direction, title: 'New Executor name' };
  const rename = (node, credential, requestOrigin = origin) => fetch(address + '/api/agents/rename', {
    method: 'POST', headers: { Origin: requestOrigin, Cookie: cookies.get(credential), 'Content-Type': 'application/json' },
    body: JSON.stringify({ node, ...input }),
  });
  await observed('executor-node', 'online', record.title);
  await observed('older-node', 'online', record.title);
  assert.equal((await rename('executor-node', 'viewer')).status, 403);
  assert.equal((await rename('local', 'operator')).status, 403);
  assert.equal((await rename('executor-node', 'owner', 'https://other.example')).status, 403);
  assert.deepEqual(mutations, []);
  const renamed = await rename('executor-node', 'operator');
  assert.equal(renamed.status, 200);
  assert.deepEqual(await renamed.json(), { title: input.title });
  assert.deepEqual(mutations, [{ id: 'executor-node', args: input }]);
  const before = await observed('executor-node', 'online', input.title);
  assert.equal(before.agents[0].thread, record.thread);
  assert.equal(before.agents[0].taskThread, taskThread);
  assert.equal(before.agents[0].direction, direction);
  assert.equal((await observed('local', 'online', record.title)).agents[0].id, record.id);
  const old = await rename('older-node', 'owner');
  assert.equal(old.status, 503);
  assert.equal((await old.json()).code, 'rename_unsupported');

  executor.controller.abort();
  await executor.task;
  await observed('executor-node', 'offline');
  assert.equal((await rename('executor-node', 'operator')).status, 503);
  connect('executor-node');
  const after = await observed('executor-node', 'online', input.title);
  assert.deepEqual(after.agents, before.agents);

  const roster = new DirectionRoster(store.directory);
  const local = await observed('local', 'online', record.title);
  roster.apply([{ ...after, catalogObservedAt: 1 }, local], [assignment]);
  const restored = new DirectionRoster(store.directory);
  restored.apply([{ ...after, agents: [], catalogObservedAt: 2 }, local], [assignment]);
  const [ended] = restored.apply([{ ...after, agents: [], catalogObservedAt: 2100 }, local], [assignment]);
  assert.equal(ended.terminatedAgents[0].title, input.title);
  assert.equal(ended.terminatedAgents[0].thread, thread);
  const archived = restored.taskExecutorHistory('executor-node', { thread: taskThread, direction });
  assert.equal(archived.id, record.id);
  assert.deepEqual(archived.rosterOwner, { node: 'local', direction: ownerDirection });
});

test('a gateway restart drains HTTP and restores both paired nodes without reconnecting them manually', { timeout: 25_000 }, async (t) => {
  const store = new Store(await scratch(t));
  const origin = 'https://workbench.example';
  store.writeKeys([{ id: 'owner' }]);
  const cookie = new Auth(store, new URL(origin)).issueSession('owner').split(';')[0];
  const requests = Array.from({ length: 2 }, () => ({ entered: Promise.withResolvers(), response: Promise.withResolvers() }));
  let submitted = 0;
  const local = { cleanup() {}, close() {}, request(method) {
    if (method !== 'usage') return { snapshotAvailable: true, agents: [] };
    const request = requests[submitted++];
    request.entered.resolve();
    return request.response.promise;
  } };
  const start = (port) => startServer({ store, local, localName: 'gateway', origin, listen: '127.0.0.1:' + port });
  let gateway = await start(0);
  const { port } = gateway.address;
  const address = 'http://127.0.0.1:' + port;
  const controller = new AbortController();
  const peers = ['laptop', 'devbox'];
  const connections = peers.map((id) => runConnector({ ...store.enroll(store.issue('node', id)), gateway: address },
    { ...local, request: () => ({ snapshotAvailable: true, agents: [] }) }, controller.signal));
  t.after(async () => {
    for (const request of requests) request.response.resolve({});
    controller.abort();
    await Promise.all([...connections, gateway.close()]);
  });

  const get = (path) => fetch(address + path, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(8000) });
  const waitForSnapshots = async () => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const { nodes } = await (await get('/api/workspace')).json();
      if (peers.every((id) => nodes.some((node) => node.id === id && node.state === 'online' && node.snapshotAvailable))) return;
      await delay(50);
    }
    assert.fail('The paired nodes did not restore their snapshots.');
  };
  await waitForSnapshots();
  const fast = get('/api/usage');
  await requests[0].entered.promise;
  const stalled = get('/api/usage').catch((error) => error);
  await requests[1].entered.promise;
  const shutdown = gateway.close();
  requests[0].response.resolve({ usage: 'finished' });
  assert.deepEqual(await (await fast).json(), { usage: 'finished' });
  // Keep the slow handler pending until shutdown returns. A client-side timeout
  // would give a false pass, so the final request assertion checks its cause.
  await Promise.race([shutdown, delay(6500, null, { ref: false }).then(() => assert.fail('Shutdown waited on a stalled request.'))]);
  assert.equal((await stalled).cause?.code, 'UND_ERR_SOCKET');
  assert.equal(gateway.close(), shutdown);
  gateway = await start(port);
  await waitForSnapshots();
});

test('paired history returns complete records within the wire budget and keeps the node online', async (t) => {
  const store = new Store(await scratch(t));
  const local = { request: () => ({ agents: [] }), cleanup() {}, close() {} };
  const origin = 'https://workbench.example';
  store.writeKeys([{ id: 'owner' }]);
  const cookie = new Auth(store, new URL(origin)).issueSession('owner').split(';')[0];
  const gateway = await startServer({ store, local, localName: 'fixture', origin, listen: '127.0.0.1:0' });
  const address = 'http://127.0.0.1:' + gateway.address.port;
  const controller = new AbortController();
  const config = { ...store.enroll(store.issue('node', 'peer')), gateway: address };
  const text = '中文\\\"\n'.repeat(80_000);
  const messages = [10, 20, 30].map((id) => ({ id, role: 'assistant', text, ...(id === 20 && { images: 1 }) }));
  const thoughts = [
    { id: 1, role: 'assistant', text: '', thought: 'Preview of large output…', thoughtText: text.repeat(3) },
    { id: 2, role: 'assistant', text: '', thought: 'Preview of long output…', thoughtText: text },
  ];
  const stopped = [15, 25];
  const turnTimings = stopped.map((id) => ({ id, durationMs: 1000 }));
  const connection = runConnector(config, { ...local, request(method, args) {
    if (method === 'history' && args.agent === 'agy') return { messages: thoughts, before: null };
    if (method === 'history') return {
      messages: args.before ? messages.filter(({ id }) => id < args.before) : messages,
      before: null,
      stopped: stopped.filter((id) => !args.before || id < args.before),
      turnTimings: turnTimings.filter(({ id }) => !args.before || id < args.before),
    };
    if (method === 'history-tool-result') return { output: text.repeat(3) };
    return { agents: [] };
  } }, controller.signal);
  t.after(async () => {
    controller.abort();
    await connection;
    await gateway.close();
  });

  const get = (path, values = {}) => fetch(address + path + '?' + new URLSearchParams(values), {
    headers: { Cookie: cookie },
  });
  const peerOnline = async () => {
    const workspace = await (await get('/api/workspace')).json();
    return workspace.nodes.some((node) => node.id === 'peer' && node.state === 'online' && node.snapshotAvailable !== false);
  };
  const deadline = Date.now() + 2500;
  while (!await peerOnline() && Date.now() < deadline) await delay(25);
  assert.equal(await peerOnline(), true);

  const target = { node: 'peer', agent: 'agent', thread: 'thread' };
  const first = await get('/api/history', target);
  assert.equal(first.status, 200);
  const page = await first.json();
  assert.deepEqual(page.messages, messages.slice(1));
  assert.equal(page.before, 20);
  assert.deepEqual(page.stopped, [25]);
  assert.deepEqual(page.turnTimings, [turnTimings[1]]);

  const [older, tooLarge] = await Promise.all([
    get('/api/history', { ...target, before: page.before }),
    get('/api/history-tool-result', { ...target, call: '10', result: '15' }),
  ]);
  assert.equal(older.status, 200);
  assert.deepEqual(await older.json(), { messages: messages.slice(0, 1), before: null,
    stopped: [15], turnTimings: [turnTimings[0]] });
  assert.equal(tooLarge.status, 413);
  const publicThoughts = await get('/api/history', { ...target, agent: 'agy' });
  assert.equal(publicThoughts.status, 200);
  assert.deepEqual((await publicThoughts.json()).messages,
    [{ id: 1, role: 'assistant', text: '', thought: thoughts[0].thought }, thoughts[1]]);
  assert.equal(await peerOnline(), true);
});

test('coding Agent switching binds the owner confirmation to the selected machine and serializes clicks', async (t) => {
  const store = new Store(await scratch(t));
  const origin = 'http://localhost:7080';
  store.writeKeys([{ id: 'owner' }, { id: 'viewer', grant: { role: 'viewer', nodes: ['target'] } },
    { id: 'operator', grant: { role: 'operator', nodes: ['target'] } }]);
  const auth = new Auth(store, new URL(origin));
  const cookies = Object.fromEntries(['owner', 'viewer', 'operator'].map((id) => [id, auth.issueSession(id).split(';')[0]]));
  const local = { cleanup() {}, close() {}, request(method) {
    assert.equal(method, 'catalog');
    return { snapshotAvailable: true, agents: [] };
  } };
  const gateway = await startServer({ local, localName: 'local', store, origin, listen: '127.0.0.1:0' });
  const address = 'http://127.0.0.1:' + gateway.address.port;
  const controller = new AbortController();
  const calls = [];
  const input = { node: 'target', agent: 'original', pane: '1.2.3.4', provider: 'claude',
    review: 'a'.repeat(64), requestId: '8db77081-4368-4edc-a0a9-e7bc9050eb39' };
  let finish;
  const completion = new Promise((resolve) => { finish = resolve; });
  function connect(name) {
    const config = { ...store.enroll(store.issue('node', name)), gateway: address };
    return runConnector(config, { ...local, request(method, args) {
      if (method === 'catalog') return local.request(method);
      calls.push({ name, method, args });
      if (name === 'legacy') throw unsupportedNodeOperation();
      if (method === 'agent-switch-options') return { review: input.review, targets: [{ id: input.provider, available: true }] };
      if (method === 'switch-agent-handoff') return completion;
      assert.fail('Unexpected node method ' + method);
    } }, controller.signal);
  }
  const connections = [connect('target'), connect('legacy')];
  t.after(async () => {
    finish({ paneId: '%12', paneKey: '1.2.12.7' });
    controller.abort();
    try { await Promise.all(connections); }
    finally { await gateway.close(); }
  });
  const get = (node, principal) => fetch(address + '/api/agent-switch?' + new URLSearchParams({
    node, agent: input.agent, pane: input.pane,
  }), { headers: { cookie: cookies[principal] } });
  const post = (payload, principal = 'owner') => fetch(address + '/api/agent-switch', {
    method: 'POST', body: JSON.stringify(payload),
    headers: { origin, cookie: cookies[principal], 'content-type': 'application/json' },
  });
  async function waitFor(fn) {
    for (let retry = 0; retry < 60; retry++) {
      const response = await fn();
      if (response) return response;
      await delay(50);
    }
    assert.fail('Expected the node operation to become available.');
  }
  assert.equal((await get('target', 'viewer')).status, 403);
  assert.equal((await post(input, 'operator')).status, 403);
  assert.equal((await post({ ...input, provider: 'unsupported' })).status, 400);
  assert.equal(calls.length, 0);
  const preview = await waitFor(async () => {
    const result = await get('target', 'owner');
    return result.ok ? result.json() : null;
  });
  assert.equal(preview.review, input.review);
  await waitFor(async () => {
    const result = await get('legacy', 'owner');
    return result.status === 409 && (await result.json()).code === 'agent_switch_unsupported';
  });
  const legacySwitch = await post({ ...input, node: 'legacy' });
  assert.equal(legacySwitch.status, 409);
  assert.equal((await legacySwitch.json()).code, 'agent_switch_unsupported');
  const targetSwitches = () => calls.filter(({ name, method }) => name === 'target' && method === 'switch-agent-handoff');
  assert.equal(targetSwitches().length, 0);

  const first = post(input);
  await waitFor(() => targetSwitches()[0]);
  assert.equal((await post(input)).status, 409);
  assert.deepEqual(targetSwitches(), [{
    name: 'target', method: 'switch-agent-handoff', args: {
      agent: input.agent, pane: input.pane, provider: input.provider, review: input.review, requestId: input.requestId,
    },
  }]);
  finish({ paneId: '%12', paneKey: '1.2.12.7' });
  assert.equal((await first).status, 200);
});

test('peer handoff Web controls read back the isolated tmux marker and reject stale actions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-peer-control-'));
  const socket = join(dir, 'tmux.sock');
  const node = new LocalNode({ socket });
  t.after(async () => {
    await node.tmux(['kill-server']).catch(() => {});
    await rm(dir, { force: true, recursive: true });
  });
  await node.tmux(['-f', '/dev/null', 'new-session', '-d', '-n', 'Window|name', 'sleep 30']);
  const [pane] = await node.panes();
  const input = { agent: 'agent-1', thread: 'thread-1', pane: pane.key, profile: 'traex-machine',
    requestId: '12345678-1234-4123-8123-123456789abc', expected: '', action: 'prepare' };
  node.chatAgent = async () => ({ pane: (await node.panes())[0] });
  await node.request('peer-handoff', input);
  const [prepared] = await node.panes();
  assert.equal(prepared.windowName, 'Window|name');
  assert.equal(prepared.handoff.phase, 'requested');
  assert.equal(prepared.handoff.profile, input.profile);
  await assert.rejects(node.request('peer-handoff', input), { status: 409 });
  await node.request('peer-handoff', { ...input, action: 'cancel', expected: prepared.handoff.marker });
  assert.equal((await node.panes())[0].handoff, undefined);
});
