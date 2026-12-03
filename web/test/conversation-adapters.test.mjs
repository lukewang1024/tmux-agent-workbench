import assert from 'node:assert/strict';
import test from 'node:test';
import { conversationAdapter } from '../conversation-adapters.mjs';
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

test('terminal image drafts match native attachments without treating surrounding text as empty', () => {
  const adapter = conversationAdapter('claude');
  assert.equal(adapter.features.images, true);
  assert.equal(adapter.imageCount(claude('❯ [Image #2] [Image #3]', 23)), 2);
  assert.equal(adapter.imageCount(claude('❯ Draft text [Image #2]', 23)), null);
  assert.equal(adapter.imageCount(claude('❯ /private/image.jpg', 20)), null);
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

test('a terminal prompt uses the verified recipient, preserves a lookalike draft, and reuses the receipt', async () => {
  const node = new LocalNode({});
  const pane = { key: '1.2.3.4', pane: '%3' };
  const record = { id: 'agent', kind: 'claude', chat: true, conversation: 'terminal', state: 'idle', pane, thread: null };
  node.catalog = async () => ({ agents: [record] });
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
  assert.deepEqual(await node.settings({ agent: record.id, pane: pane.key }), { inputReady: true });
  await assert.rejects(node.changeSpeed({ agent: record.id, pane: pane.key }), { status: 409 });
  const summary = () => node.settings({ agent: record.id, pane: pane.key, summary: true });
  assert.deepEqual(await summary(), { inputReady: true });
  view = screen(['Claude Code', 'Choose the text style that looks best'], 1, 0);
  assert.deepEqual(await summary(), { inputReady: false });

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
