import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { conversationAdapter, terminalSlash } from '../conversation-adapters.mjs';
import { LocalNode } from '../tmux.mjs';

const line = '──────────────────────────';
const screen = (rows, cursor, x) => ({ text: rows.join('\n'), cursor, x, bracketed: true });
const claude = (input = '❯', x = 2) => screen([line, input, line, '  [Sonnet] | claude'], 1, x);
const pi = screen([line, '\x1b[7m\x1b[39m \x1b[0m', line, '/work', '0.0%/272k   (openai) gpt-5.5 • medium'], 1, 0);
const trae = screen([line, '❯', '', line, '  GPT · Context 100% left · /work'], 2, 2);
const traeShaded = (input = '\x1b[2mImprove documentation in @filename', x = 2) => screen([
  '▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄',
  '\x1b[1m\x1b[38;2;166;227;161m\x1b[48;2;65;69;76m❯\x1b[0m\x1b[48;2;65;69;76m ' + input + '\x1b[0m',
  '▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
  '  GPT-5.6-Sol · Context 100% left · /work',
], 1, x);
const agy = screen([line, '>', line, '? for shortcuts     Gemini 4 Hydrogen · high'], 1, 2);
const open = screen(['    ┃', '    ┃  Ask anything… "Fix broken tests"', '    ┃', '    ┃  Build · GPT', '    ╹▀▀▀▀'], 1, 7);

test('TraeX model arguments preserve the live composer and require an observed setting', async () => {
  const node = new LocalNode({});
  const pane = { key: '1.2.3.4', pane: '%3' };
  const entry = { id: 'trae', kind: 'trae', state: 'idle', thread: randomUUID(), pane, chat: true };
  const option = { id: 'DeepSeek-V4.1-Flash-1214', label: 'DeepSeek-V4.1-Flash-1214',
    efforts: ['medium', 'high'], effortLabelKey: 'thinkingLevel' };
  const target = { agent: entry.id, thread: entry.thread, pane: pane.key };
  const change = (effort) => node.changeSettings({ ...target, model: option.id, effort });
  const commands = [];
  const start = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let draft = '';
  let current = 'GPT-5.6-Sol low';
  let diagnostic = '';
  let outcome = 'applied';
  node.catalog = async () => ({ agents: [entry] });
  node.traeConversationModels = async () => [option];
  node.agentScreen = async () => {
    const rows = diagnostic ? [diagnostic, line] : [line];
    const words = draft.split(' --reasoning=');
    rows.push('❯ ' + words[0]);
    if (words.length === 2) rows.push('  --reasoning=' + words[1]);
    const cursor = rows.length - 1;
    rows.push(line);
    if (draft === '/model') rows.push('❯ /model [model] [options]  set model, reasoning and context window');
    else rows.push('  ' + current + ' · /work · Context pending', '  ▧ Workspace Edit (shift+tab to cycle)');
    return screen(rows, cursor, rows[cursor].length);
  };
  node.tmux = async (args) => {
    if (args.at(-2) === '-l') {
      draft += args.at(-1);
      if (draft === '/model' && !commands.length) {
        start.resolve();
        await resume.promise;
      }
    } else if (args.at(-1) === 'Enter') {
      commands.push(draft);
      if (outcome === 'applied') current = option.label + ' high';
      if (outcome === 'rejected') diagnostic = "■ Reasoning level 'medium' is unavailable for " + option.id + '. Available: high.';
      draft = '';
    } else assert.fail('Unexpected terminal key: ' + args.at(-1));
  };
  const first = change('high');
  await start.promise;
  try {
    await assert.rejects(change('medium'), { code: 'agent_terminal_busy' });
  } finally { resume.resolve(); }
  assert.deepEqual(await first, { model: option.id, effort: 'high' });
  assert.deepEqual(commands, ['/model DeepSeek-V4.1-Flash-1214 --reasoning=high']);

  await assert.rejects(change('xhigh'), { code: 'trae_model_effort_unavailable' });
  entry.state = 'working';
  await assert.rejects(change('medium'), { code: 'agent_terminal_busy' });
  entry.state = 'idle';
  draft = '/model';
  await assert.rejects(change('medium'), { code: 'agent_terminal_draft' });
  assert.equal(draft, '/model');
  assert.equal(commands.length, 1);

  draft = '';
  outcome = 'rejected';
  await assert.rejects(change('medium'), { code: 'trae_model_effort_unavailable' });
  outcome = 'unconfirmed';
  await assert.rejects(change('medium'), { status: 504, code: 'trae_settings_unconfirmed' });
  assert.equal(current, option.label + ' high');
  assert.equal(draft, '');
});

test('TraeX follows the numbered model chooser when it advertises the legacy command', async () => {
  const node = new LocalNode({});
  const pane = { key: '1.2.3.4', pane: '%3' };
  const entry = { id: 'trae', kind: 'trae', state: 'idle', thread: null, pane, chat: true };
  const option = { id: 'DeepSeek-V4-Pro', label: 'DeepSeek-V4-Pro', effortLabelKey: 'thinkingLevel', efforts: ['high'] };
  const close = '  Press enter to confirm or esc to go back';
  const menus = [
    ['Select Model and Effort', '❯ 1. DeepSeek-V4-Pro', close],
    ['Select Model and Mode', '❯ 1. DeepSeek-V4-Pro / Standard', close],
    ['Select Reasoning Level for DeepSeek-V4-Pro / Standard', '❯ 1. High', close],
  ];
  let stage = -1;
  let draft = '';
  node.catalog = async () => ({ agents: [entry] });
  node.traeConversationModels = async () => [option];
  node.agentScreen = async () => {
    if (menus[stage]) return screen(menus[stage], 1, 2);
    const status = stage < 0 ? 'DeepSeek-V4-Pro low' : 'DeepSeek-V4-Pro high';
    const footer = draft ? '❯ /model  Choose a model and reasoning effort' : '  ' + status + ' · Context 100% left · /work';
    return screen([line, '❯ ' + draft, line, footer], 1, draft.length + 2);
  };
  node.tmux = async (args) => {
    const key = args.at(-1);
    if (args.at(-2) === '-l') {
      assert.equal(key, stage < 0 ? '/model' : 'DeepSeek-V4-Pro');
      if (stage < 0) draft = key;
    } else {
      assert.equal(key, 'Enter');
      draft = '';
      stage++;
    }
  };
  const request = { agent: entry.id, pane: pane.key, model: option.id, effort: 'high' };
  assert.deepEqual(await node.changeSettings(request), { model: option.id, effort: 'high' });
  assert.equal(stage, 3);
});

test('managed AGY preserves legacy Stop and requires an exact turn with a newer ACP helper', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-agy-stop-'));
  const socket = join(directory, 's');
  const thread = randomUUID();
  const turnId = randomUUID();
  const calls = [];
  let status = { inputReady: false };
  const server = createServer((client) => {
    client.once('data', (body) => {
      const request = JSON.parse(body);
      assert.equal(request.thread, thread);
      calls.push(request);
      const reply = request.method === 'status' ? status
        : 'interruptTurnId' in status && request.turnId !== turnId ? { error: 'turn_changed' } : { accepted: true };
      client.end(JSON.stringify(reply) + '\n');
    });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve));
  const node = new LocalNode({});
  t.after(async () => {
    node.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const pane = { key: '1.2.3.4' };
  const entry = { kind: 'antigravity', state: 'working', pane, thread };
  const source = { id: thread, socket, features: { interrupt: true } };
  node.agentHistories.set(entry, source);
  node.verify = async () => pane;
  node.agentScreen = async () => agy;
  assert.equal(Object.hasOwn(await node.readTerminalSettings(entry, { summary: true }), 'interruptTurnId'), false);
  await assert.rejects(node.interruptLocalSession(entry, { thread: randomUUID() }), { status: 409 });
  await assert.rejects(node.interruptLocalSession(entry, { thread, turnId }), { status: 409 });
  assert.deepEqual(await node.interruptLocalSession(entry, { thread }), {});
  assert.deepEqual(calls.filter(({ method }) => method === 'interrupt'), [{ thread, method: 'interrupt' }]);
  entry.state = 'blocked';
  await assert.rejects(node.interruptLocalSession(entry, { thread }), { status: 409 });

  // Earlier turn-aware helpers already expose null even without a marker.
  status = { ...status, interruptTurnId: null };
  assert.equal((await node.readTerminalSettings(entry, { summary: true })).interruptTurnId, null);
  await assert.rejects(node.interruptLocalSession(entry, { thread }), { status: 409 });
  assert.equal(calls.filter(({ method }) => method === 'interrupt').length, 1);

  source.features.interruptRequiresTurn = true;
  status.interruptTurnId = turnId;
  const { features } = conversationAdapter('antigravity').session;
  assert.equal(features(source).interruptRequiresTurn, true);
  await assert.rejects(node.interruptLocalSession(entry, { thread }), { status: 409 });
  await assert.rejects(node.interruptLocalSession(entry, { thread, turnId: randomUUID() }), /active turn changed/i);
  assert.deepEqual(await node.interruptLocalSession(entry, { thread, turnId }), { accepted: true });
  assert.equal(calls.at(-1).turnId, turnId);
});

test('terminal adapters use the active cursor and reject drafts and startup overlays', () => {
  for (const [kind, state, expected] of [
    ['claude', claude(), 'empty'],
    ['claude', claude('❯ Try "help"'), 'placeholder'],
    ['claude', claude('❯ Draft text', 6), 'draft'],
    ['claude', screen([line, '❯ No, exit', '  Yes, I trust this folder', ' Enter to confirm'], 1, 1), null],
    ['trae', trae, 'empty'],
    ['trae', screen([line, '❯ Write tests for @filename', line, '  GPT · Context 100% left · /work'], 1, 2), 'placeholder'],
    ['trae', screen([line, '❯ \x1b[2mImplement {feature}\x1b[0m', line, '  GPT · Context 100% left · /work'], 1, 2), 'placeholder'],
    ['trae', traeShaded(), 'placeholder'],
    ['trae', traeShaded(''), 'empty'],
    ['trae', traeShaded('Improve documentation in @filename'), 'draft'],
    ['trae', traeShaded('\x1b[2mImprove documentation in @filename', 4), 'draft'],
    ['trae', { ...traeShaded(), text: traeShaded().text.replace('Context 100% left', 'Select an option') }, null],
    ['trae', screen(['TRAE CLI', 'Press enter to continue'], 1, 22), null],
    ['pi', pi, 'empty'],
    ['antigravity', agy, 'empty'],
    ['antigravity', screen(['⎿ Eligibility check failed: not eligible', ...agy.text.split('\n')], 2, 2), null],
    ['opencode', open, 'placeholder'],
    ['opencode', { ...open, text: open.text.replace('  Ask anything', '  \x1b[38;2;128;128;128mAsk anything') }, 'empty'],
    ['opencode', { ...open, cursor: 4, x: 80 }, null],
    ['opencode', screen(['  ┃  A draft line', '  ┃    ', '  ┃  Build · GPT', '  ╹▀▀▀▀'], 1, 5), 'draft'],
  ]) {
    assert.equal(conversationAdapter(kind).read(state), expected, kind);
  }
});

test('TraeX accepts a parked footer cursor only on its complete shaded hint', async (t) => {
  const adapter = conversationAdapter('trae');
  const hint = traeShaded('\x1b[2mExplain this codebase');
  const text = hint.text + '\n  ☢ Full Access (shift+tab to cycle) · ? for shortcuts';
  const parked = { ...hint, text, cursor: 4, x: 78, cols: 80, cursorVisible: false };
  assert.equal(adapter.read(parked), 'placeholder');
  for (const change of [{ x: 75 }, { bracketed: false }, { cursorVisible: true },
    { text: text + '\nChoose an option' }, { text: text.replace('Full Access', 'Select') },
    { text: text.replace('Explain this codebase', 'Draft') }, { text: text.replace('\x1b[2m', '') }]) {
    assert.equal(adapter.read({ ...parked, ...change }), null);
  }
  const node = new LocalNode({});
  t.after(() => node.close());
  const entry = { id: 'fixture', thread: null, pane: { key: '1.2.3.4', pane: '%3', window: '@1', session: '$1' },
    chat: true, conversation: 'terminal', state: 'idle', kind: 'trae' };
  node.catalog = async () => ({ agents: [entry] });
  let current = parked;
  let after = { ...parked, cursorVisible: true, x: 2, cursor: 1 };
  node.agentScreen = async () => current;
  node.tmux = async (args) => {
    assert.deepEqual(args, ['send-keys', '-t', '%3', 'End']);
    current = after;
  };
  const sent = [];
  node.paste = async (_pane, bytes, options) => {
    await options.check();
    sent.push(bytes.toString());
  };
  const send = () => node.sendPrompt(entry.id, entry.thread, 'first\nsecond', entry.pane.key);
  await send();
  current = parked;
  after = { ...after, x: 7, text: text.replace('Explain this codebase', 'draft') };
  await assert.rejects(send(), { code: 'agent_terminal_draft' });
  assert.deepEqual(sent, ['first\nsecond']);
});

test('TraeX recognizes only the live working or thinking composer', () => {
  const adapter = conversationAdapter('trae');
  const prefix = '✦ Working… (5s • esc to interrupt)\n└ Tip: Use /review\n';
  const active = { ...trae, text: prefix + trae.text, cursor: trae.cursor + 2 };
  assert.equal(adapter.runningComposer(active), 'empty');
  const thinking = active.text.replace('Working… (5s • esc to interrupt)',
    'Thinking… (2m 31s · ↑ 10K tokens · esc to\n interrupt · thought for 1s)');
  assert.equal(adapter.runningComposer({ ...active, text: thinking, cursor: active.cursor + 1 }), 'empty');
  const draft = { ...active, text: active.text.replace('❯', '❯ Terminal draft'), x: 15 };
  assert.equal(adapter.runningComposer(draft), 'draft');
  const nativeQueue = draft.text.replace('  GPT · Context 100% left · /work', '  tab to queue message');
  assert.equal(adapter.runningComposer({ ...draft, text: nativeQueue }), 'draft');
  const clipped = active.text.replace('GPT · Context 100% left · /work', 'GPT · /work · Context 100…');
  assert.equal(adapter.runningComposer({ ...active, text: clipped }), 'empty');
  const shells = [
    '⋄ 继续核对结果… (4m 05s • ↑ 10K tokens • esc to interrupt) · 3 shell running… · /ps to manage',
    '  6 tasks (4 done, 1 in progress, 1 open)',
    '  └ ■ Inspect command output',
    '    ✔ Read fixture',
    '    ✔ Check summary',
    '    ✔ Verify output',
    '    ✔ Review results',
    '   … +2 more',
  ];
  const withShells = { ...trae, text: [...shells, trae.text].join('\n'), cursor: trae.cursor + shells.length };
  assert.equal(adapter.runningComposer(withShells), 'empty');
  const withTool = `${shells[0].split(' · 3 shell')[0]}\n  └ Read a fixture file\n    continuing a wrapped description\n`;
  assert.equal(adapter.runningComposer({ ...trae, text: withTool + trae.text, cursor: trae.cursor + 3 }), 'empty');
  const withApproval = withShells.text.replace('    ✔ Review results', '    Approve this command before proceeding');
  assert.equal(adapter.runningComposer({ ...withShells, text: withApproval }), null);
  const compacting = [
    '◆ Compacting context… (2m 02s • ↓ 6.79K tokens • esc to interrupt)',
    '  21 tasks (0 done, 0 in progress, 21 open)',
    '  └ Inspect fixture',
    '    □ Read fixture',
    '    □ Verify output',
    '   … +17 more',
  ];
  const shaded = traeShaded();
  const withOpenTasks = { ...shaded, text: [...compacting, shaded.text].join('\n'),
    cursor: shaded.cursor + compacting.length };
  assert.equal(adapter.runningComposer(withOpenTasks), 'placeholder');
  assert.equal(adapter.runningComposer({ ...withOpenTasks,
    text: withOpenTasks.text.replace(compacting[1], '  Approve this action before proceeding') }), null);
  const workingOnTask = withOpenTasks.text.replace(compacting[0],
    '◈ Verify fixture output (2m 02s • ↓ 6.79K tokens • esc to interrupt • thought for 41s)')
    .replace(compacting[1], '  21 tasks (16 done, 5 open)');
  assert.equal(adapter.runningComposer({ ...withOpenTasks, text: workingOnTask }), 'placeholder');
  assert.equal(adapter.runningComposer({ ...withOpenTasks, text: workingOnTask.replace('  21 tasks (16 done, 5 open)', '') }), null);
  for (const state of [trae, { ...active, bracketed: false }, { ...active, cursorVisible: false },
    { ...active, cursor: 1 }, { ...active, text: active.text.replace('❯', 'Approve command?') }]) {
    assert.equal(adapter.runningComposer(state), null);
  }
});

test('TraeX can queue on a working thread even when Stop cannot verify the terminal prompt', async (t) => {
  const node = new LocalNode({});
  t.after(() => node.close());
  const entry = { id: 'fixture', kind: 'trae', state: 'working', pane: { key: '1.2.3.4' } };
  node.traeConversationModels = async () => [];
  node.traeQueueExecutable = () => '/fixture/traex';
  node.agentScreen = async () => ({ ...trae, text: 'Tool progress without an interrupt shortcut\n' + trae.text,
    cursor: trae.cursor + 1 });
  const settings = await node.readTerminalSettings(entry, { summary: true });
  assert.equal(settings.queueReady, true);
  assert.equal(settings.interruptReady, false);
  assert.equal((await node.readTerminalSettings({ ...entry, state: 'done' }, { summary: true })).queueReady, false);
  node.traeQueueExecutable = () => undefined;
  assert.equal((await node.readTerminalSettings(entry, { summary: true })).queueReady, false);
});

test('TraeX sign-in blocks the live chooser and leaves prior output, drafts and Hook Trust alone', async (t) => {
  const picker = await readFile(new URL('./fixtures/trae-sign-in.txt', import.meta.url), 'utf8');
  const wrapped = picker.replace('TRAE CLI', 'TRAE\n CLI').replace('ByteDance Employee', 'ByteDance\n Employee')
    .replace('Codebase Git or ByteDance', 'Codebase Git\n or ByteDance')
    .replace('a custom domain,', 'a custom\n domain,').replace('Enter to continue', 'Enter to\n continue');
  const selected = picker.replace('> 1.', '  1.').replace('  2.', '\x1b[32m> 2.\x1b[0m');
  const adapter = conversationAdapter('trae');
  for (const text of [picker, wrapped, selected, 'Session expired.\n\n' + picker]) {
    assert.equal(adapter.inputBlock({ text }), 'trae_sign_in');
  }
  for (const text of ['Sign in to use TRAE CLI is the command prompt in the manual.', picker + trae.text,
    picker + '\nMore output is being written', 'Hooks need review\n> 1. Review hooks\n2. Trust all and continue',
    picker.replace('Press Enter to continue', '')]) {
    assert.equal(adapter.inputBlock({ text }), null);
  }
  const node = new LocalNode({});
  t.after(() => node.close());
  const pane = { key: '1.2.3.4', pane: '%3' };
  const agent = { id: 'fixture', kind: 'trae', state: 'idle', chat: true, conversation: 'terminal', pane, thread: null };
  const args = { agent: agent.id, pane: pane.key, summary: true };
  node.catalog = async () => ({ agents: [agent] });
  node.traeConversationModels = async () => [];
  let visible = { ...trae, text: picker };
  node.agentScreen = async () => visible;
  node.tmux = async () => assert.fail('The sign-in blocker must not send terminal input.');
  node.paste = async (_pane, _text, { check }) => {
    await check();
    assert.fail('The sign-in blocker must not paste terminal input.');
  };
  assert.deepEqual(await node.settings(args), {
    inputBlock: 'trae_sign_in', inputReady: false, modelWritable: false, permissionWritable: false,
  });
  await assert.rejects(node.sendPrompt(agent.id, null, 'fixture prompt', pane.key), { code: 'trae_sign_in_required' });
  visible = { ...trae, text: picker + trae.text, cursor: picker.split('\n').length + trae.cursor - 1 };
  const ready = await node.settings(args);
  assert.equal(ready.inputBlock, null);
  assert.equal(ready.inputReady, true);
  visible = { ...trae, text: wrapped };
  assert.equal((await node.settings(args)).inputBlock, 'trae_sign_in');
});

test('terminal image drafts match native attachments without treating surrounding text as empty', () => {
  const adapter = conversationAdapter('claude');
  assert.equal(adapter.features.images, true);
  assert.equal(adapter.imageCount(claude('❯ [Image #2] [Image #3]', 23)), 2);
  assert.equal(adapter.imageCount(claude('❯ Draft text [Image #2]', 23)), null);
  assert.equal(adapter.imageCount(claude('❯ /private/image.jpg', 20)), null);
});

test('TraeX recognizes colored attachments and guarded paths below a labeled composer border', () => {
  const adapter = conversationAdapter('traex');
  const prompt = (parts, cursor, x) => screen([line + ' \x1b[7mTitle\x1b[0m ─', ...parts, line,
    '  Test model · /work · Context —'], cursor, x);
  const placeholder = prompt(['❯ \x1b[2;3mFixture reply\x1b[0m'], 1, 2);
  assert.equal(adapter.read(placeholder), 'placeholder');
  const native = prompt(['❯ \x1b[38;5;6m[Image #1]\x1b[39m'], 1, 13);
  assert.equal(adapter.imageCount(native), 1);
  assert.deepEqual(adapter.ownedImageDraft(native), { labels: ['1'], literal: '' });
  const wrapped = prompt(['❯ [Image #1] /fixture/', '  nested/1.png'], 2, 14);
  assert.deepEqual(adapter.ownedImageDraft(wrapped), { labels: ['1'], literal: '/fixture/nested/1.png' });
  assert.equal(adapter.imageCount(wrapped), null);
  assert.equal(adapter.ownedImageDraft({ ...wrapped, x: 13 }), null);
  assert.equal(adapter.ownedImageDraft({ ...native, text: native.text.replace('Context —', 'Select a provider') }), null);
});

test('TraeX clears a failed upload only when the composer still contains the exact attempted input', async (t) => {
  const node = new LocalNode({});
  t.after(() => node.close());
  const entry = { id: 'fixture', thread: null, pane: { key: '1.2.3.4', pane: '%3', window: '@1', session: '$1' },
    chat: true, conversation: 'terminal', state: 'idle', kind: 'traex' };
  node.catalog = async () => ({ agents: [entry] });
  const image = { mime: 'image/png', content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=' };
  let value = '';
  let changed = false;
  let clears = 0;
  let sends = 0;
  node.agentScreen = async () => ({ ...screen([line, '❯ ' + value, line, '  Test model · /work · Context 100% left'],
    1, value.length + 2), cols: 150 });
  node.tmux = async (args) => {
    assert.equal(args[0], 'if-shell');
    assert.equal(args.at(-1), 'send-keys -t %3 C-u');
    clears++;
    value = '';
  };
  node.paste = async (_pane, bytes, options) => {
    const text = bytes.toString();
    const staged = !options.submit;
    try {
      await options.check();
      if (options.submit) {
        sends++;
        return;
      }
      value = text + (changed ? ' typed by the person' : '');
      throw new Error('failed native attachment');
    } finally {
      if (staged) await rm(dirname(text), { recursive: true, force: true });
    }
  };
  const send = (text, images) => node.sendPrompt(entry.id, entry.thread, text, entry.pane.key, undefined, undefined, images);
  await assert.rejects(send('caption', [image]), /failed native attachment/);
  assert.equal(clears, 1);
  await send('next message');
  assert.equal(sends, 1);
  changed = true;
  await assert.rejects(send('caption', [image]), /failed native attachment/);
  assert.equal(clears, 1);
  assert.match(value, /typed by the person$/);
  await assert.rejects(send('caption', [image]), { code: 'agent_terminal_draft' });
  assert.match(value, /typed by the person$/);
  assert.equal(clears, 1);
});

test('native settings require the provider to suggest the exact command at the live composer', () => {
  const above = screen(['  ❯ /model  Switch model', line, '❯ /model', line], 2, 8);
  const below = screen([line, '❯ /model', line, '  /model  Choose model'], 1, 8);
  assert.equal(terminalSlash(above, '/model'), true);
  assert.equal(terminalSlash(below, '/model'), true);
  assert.equal(terminalSlash(screen([line, '❯ /model', line, '  /model-info  Choose model'], 1, 8), '/model'), false);
  assert.equal(terminalSlash({ ...above, x: 2 }, '/model'), false);
  assert.equal(terminalSlash({ ...above, cursor: 0 }, '/model'), false);
});

test('native status keeps Trae context mode separate from thinking level and reports Claude Fast availability', () => {
  const trae = conversationAdapter('trae');
  const current = trae.controls.read(screen(['◆ Model changed to Example medium', line, '❯', line,
    '  Example (MAX) · Context 100% left · /work    Auto mode'], 2, 2));
  assert.deepEqual({ model: current.model, variant: current.variant, effort: current.effort, permission: current.permission.id },
    { model: 'Example', variant: 'max', effort: 'medium', permission: 'auto' });
  const claude = conversationAdapter('claude');
  const fast = claude.controls.read(screen(['▝▜██████▀  Opus 5.5 with high effort · API Usage Billing',
    '  ⎿  Fast mode ON', line, '❯', line], 3, 2));
  assert.equal(fast.speed, 'fast');
  assert.deepEqual(claude.controls.speeds(fast, { fast: true }, {}), ['standard', 'fast']);
  assert.deepEqual(claude.controls.speeds(fast, { fast: true }, { gateway: true }), []);
  const unavailable = claude.controls.read(screen(['▝▜██████▀  Opus 5.5 · API Usage Billing',
    '  ⎿  Fast mode unavailable: account does not support it', line, '❯', line], 3, 2));
  assert.deepEqual(claude.controls.speeds(unavailable, { fast: true }, {}), []);
});

test('Trae 0.211.1 reads model and permission before context usage is available', async () => {
  const adapter = conversationAdapter('trae');
  const node = new LocalNode({});
  const entry = { id: 'fixture', kind: 'trae', pane: { key: '1.2.3.4', pane: '%3' }, thread: null,
    state: 'idle', chat: true, conversation: 'terminal' };
  node.catalog = async () => ({ agents: [entry] });
  node.traeConversationModels = async () => [];
  for (const [caption, id] of [
    ['▧ Workspace Edit (shift+tab to cycle)', 'default'],
    ['⛉ Auto Mode (shift+tab to cycle)', 'auto'],
    ['☢ Full Access (shift+tab to cycle)', 'full-access'],
  ]) {
    const raw = screen([line, '❯ Summarize recent commits', line,
      '  DeepSeek-V4-Pro high · /work', '  ' + caption + ' · ← for agents'], 1, 2);
    node.agentScreen = async () => raw;
    assert.equal(adapter.read(raw), 'placeholder');
    const { model, effort, inputReady, permission } = await node.settings({ agent: entry.id, pane: entry.pane.key, summary: true });
    assert.deepEqual([model, effort, inputReady, permission.id], ['DeepSeek-V4-Pro', 'high', true, id]);
    assert.deepEqual(adapter.permissions.options(null, raw).map(({ id }) => id), ['default', 'auto', 'full-access']);
  }
  const titled = traeShaded();
  titled.text = titled.text.replace('\n', ' Verify this workspace ▄\n')
    .replace('GPT-5.6-Sol', 'DeepSeek-V4-Pro low') + '\n  ☢ Full Access · ? for shortcuts · ← for agents';
  assert.equal(adapter.read(titled), 'placeholder');
  assert.equal(adapter.controls.read(titled).permission.id, 'full-access');
  assert.equal(adapter.controls.read(titled).effort, 'low');
});

test('terminal permission controls verify the provider mode and leave drafts untouched', async () => {
  const node = new LocalNode({});
  const pane = { key: '1.2.3.4', pane: '%3' };
  const entry = { id: 'fixture', kind: 'claude', pane, thread: null, state: 'idle', chat: true, conversation: 'terminal' };
  const request = { agent: entry.id, pane: pane.key };
  const modes = ['manual mode on', 'accept edits on', 'plan mode on'];
  let mode = 0;
  let draft = '';
  const keys = [];
  node.catalog = async () => ({ agents: [entry] });
  node.agentScreen = async () => screen([line, '❯' + draft, line, '  ' + modes[mode]], 1, draft ? 6 : 2);
  node.tmux = async (args) => {
    keys.push(args.at(-1));
    mode = (mode + 1) % modes.length;
  };
  const read = () => node.settings({ ...request, summary: true });
  assert.equal((await read()).permission.id, 'manual');
  assert.deepEqual(await node.changePermission({ ...request, permission: 'plan' }), { permission: 'plan' });
  assert.equal((await read()).permission.id, 'plan');
  assert.deepEqual(keys, ['BTab', 'BTab']);
  draft = ' user draft';
  await assert.rejects(node.changePermission({ ...request, permission: 'manual' }), { code: 'agent_terminal_draft' });
  assert.deepEqual(keys, ['BTab', 'BTab']);
});

test('Claude speed toggles only the supported tier and waits for the native confirmation', async () => {
  const node = new LocalNode({});
  const pane = { key: '1.2.3.4', pane: '%3' };
  const entry = { id: 'fixture', kind: 'claude', pane, thread: null, state: 'idle', chat: true, conversation: 'terminal' };
  const request = { agent: entry.id, pane: pane.key };
  let draft = '';
  const output = [];
  const commands = [];
  node.catalog = async () => ({ agents: [entry] });
  node.claudeConversationProfile = async () => ({ gateway: false });
  node.claudeConversationModels = async () => [{ id: 'opus', label: 'Opus', resolved: 'claude-opus-5-5', fast: true }];
  node.agentScreen = async () => {
    const start = ['▝▜██████▀  Opus 5.5 · API Usage Billing', ...output];
    if (draft === '/fast') start.push('  ❯ /fast  Toggle fast mode (Opus)');
    return screen([...start, line, '❯ ' + draft, line, '  ⏸ manual mode on'], start.length + 1, 2 + draft.length);
  };
  node.tmux = async (args) => {
    if (args.at(-2) === '-l') draft += args.at(-1);
    if (args.at(-1) === 'Enter') {
      commands.push(draft);
      output.push('  ⎿  Fast mode ' + (draft.endsWith('on') ? 'ON' : 'OFF'));
      draft = '';
    }
  };
  await assert.rejects(node.changeSpeed({ ...request, action: 'ultrafast' }), { status: 400 });
  assert.deepEqual(await node.changeSpeed({ ...request, action: 'toggle' }), { model: 'opus', speed: 'fast' });
  assert.deepEqual(await node.changeSpeed({ ...request, action: 'toggle' }), { model: 'opus', speed: 'standard' });
  assert.deepEqual(commands, ['/fast on', '/fast off']);
});

test('a terminal prompt uses the verified recipient, preserves a lookalike draft, and reuses the receipt', async () => {
  const node = new LocalNode({});
  const pane = { key: '1.2.3.4', pane: '%3' };
  const record = { id: 'agent', kind: 'claude', chat: true, conversation: 'terminal', state: 'idle', pane, thread: null };
  node.catalog = async () => ({ agents: [record] });
  node.claudeConversationModels = async () => [];
  const messages = [];
  const keys = [];
  let view = claude();
  node.agentScreen = async () => view;
  node.tmux = async (args) => { keys.push(args.at(-1)); };
  node.paste = async (target, bytes, { check, submit, bracketed }) => {
    assert.equal(target, pane);
    assert.equal(submit, true);
    assert.equal(bracketed, true);
    await check();
    messages.push(bytes.toString());
  };
  const id = '01944000-1111-7777-aaaa-555555555555';
  const send = (text, receipt) => node.sendPrompt(record.id, null, text, pane.key, receipt);
  const first = await send('line one\r\nline two', id);
  assert.equal((await send('line one\r\nline two', id)).submittedAt, first.submittedAt);
  assert.deepEqual(messages, ['line one\nline two']);
  assert.deepEqual(keys, []);
  assert.deepEqual(await node.settings({ agent: record.id, pane: pane.key }), { inputReady: true, speedModes: [], models: [] });
  await assert.rejects(node.changeSpeed({ agent: record.id, pane: pane.key, action: 'toggle' }), { status: 409 });
  const summary = () => node.settings({ agent: record.id, pane: pane.key, summary: true });
  assert.deepEqual(await summary(), { inputReady: true, speedModes: [] });
  view = screen(['Claude Code', 'Choose the text style that looks best'], 1, 0);
  assert.deepEqual(await summary(), { inputReady: false, speedModes: [] });

  view = claude('❯ Try "help"');
  node.tmux = async (args) => {
    keys.push(args.at(-1));
    view = claude('❯ Try "help"', 13);
  };
  await assert.rejects(send('Keep this in Workbench'), { code: 'agent_terminal_draft' });
  assert.deepEqual(keys, ['End']);
  assert.equal(messages.length, 1);
  view = { ...claude(), bracketed: false };
  await assert.rejects(send('Keep\nthese lines together'), { code: 'agent_composer_unavailable' });
  record.state = 'blocked';
  await assert.rejects(send('Do not dismiss a popup'), { code: 'agent_composer_unavailable' });
  assert.equal(messages.length, 1);
});

test('AGY settings use the native composer and a permission hint does not block sending', async () => {
  const node = new LocalNode({});
  const pane = { key: '1.2.3.4', pane: '%3' };
  const entry = { id: 'agy', kind: 'antigravity', conversation: 'terminal', chat: true, state: 'idle', pane, thread: null };
  if (process.platform === 'linux') {
    const stat = await readFile('/proc/self/stat', 'utf8');
    node.agentProcesses.set(entry, { pid: process.pid, proc_start_ticks: Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]) });
  }
  const target = { agent: entry.id, pane: pane.key };
  const modes = ['default', 'accept-edits', 'auto', 'plan'];
  const hints = ['', 'Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
    'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)', 'Plan mode: research & plan only (shift+tab to cycle)'];
  const adapter = conversationAdapter('antigravity');
  const option = { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['low'], presets: { low: 'gemini-4-carbon-low' } };
  const messages = [];
  const commands = [];
  let mode = 2;
  let model = 'Gemini 4 Neon · high';
  let draft = '';
  let caret = 2;
  let footer = 'esc to cancel';
  const permissionKeys = [];
  node.catalog = async () => ({ agents: [entry] });
  node.antigravityConversationModels = async () => [option];
  node.agentScreen = async () => screen([line, '> ' + (draft || hints[mode]), line,
    draft.startsWith('/model') ? '> /model  Set a model, or run a single prompt on another model'
      : footer + '     ' + (mode ? modes[mode] + ' · ' : '') + model], 1, caret);
  node.tmux = async (args) => {
    if (args.at(-2) === '-l') {
      draft += args.at(-1);
      caret = 2 + draft.length;
    } else if (args.at(-1) === 'Enter') {
      commands.push(draft);
      draft = '';
      caret = 2;
      model = 'Gemini 4 Carbon · low';
    } else if (args.at(-1) === 'BTab') {
      permissionKeys.push('BTab');
      mode = (mode + 1) % modes.length;
    } else if (args.at(-1) === 'End' && draft) {
      caret = 2 + draft.length;
    }
  };
  node.paste = async (_pane, bytes, { check }) => {
    await check();
    messages.push(bytes.toString());
  };
  entry.state = 'working';
  assert.equal(adapter.read(await node.agentScreen()), null);
  const busy = await node.settings(target);
  assert.equal(busy.model, 'Gemini 4 Neon');
  assert.equal(busy.permission.id, 'auto');
  assert.equal(busy.inputReady, false);
  assert.equal(busy.settingsReady, false);
  assert.notEqual(busy.modelWritable, false);
  assert.notEqual(busy.permissionWritable, false);
  assert.equal(busy.modelScope, 'native-default');
  assert.deepEqual((await node.capabilities({ ...target, kind: 'permissions' })).profiles.map(({ id }) => id), modes);
  const settings = { model: option.id, effort: 'low', permission: 'plan' };
  await assert.rejects(node.changeSettings({ ...target, ...settings }), { status: 409 });
  await assert.rejects(node.sendPrompt(entry.id, null, 'Keep the next turn queued', pane.key, null, settings), {
    code: 'agent_composer_unavailable',
  });
  assert.deepEqual(commands, []);
  assert.deepEqual(permissionKeys, []);
  entry.state = 'idle';
  assert.equal((await node.settings({ ...target, summary: true })).settingsReady, false);
  footer = '? for shortcuts';
  assert.equal(adapter.read(await node.agentScreen()), 'placeholder');
  assert.equal((await node.settings({ ...target, summary: true })).settingsReady, true);
  assert.equal((await node.sendPrompt(entry.id, null, 'Send from Workbench', pane.key, null, settings)).settingsApplied, true);
  assert.deepEqual(commands, ['/model gemini-4-carbon-low']);
  assert.deepEqual(permissionKeys, ['BTab']);
  assert.equal((await node.settings({ ...target, summary: true })).permission.id, 'plan');
  assert.deepEqual(messages, ['Send from Workbench']);
  draft = hints[mode];
  await assert.rejects(node.sendPrompt(entry.id, null, 'Preserve the draft', pane.key), { code: 'agent_terminal_draft' });
  assert.deepEqual(messages, ['Send from Workbench']);
  assert.equal(draft, hints[mode]);
});
