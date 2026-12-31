import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { readPicker, pickerCard } from '../cli-actions.mjs';
import { LocalNode } from '../tmux.mjs';
import { PromptJournal } from '../protocol/runtime.mjs';

const trust = { text: '/work\nDo you trust the contents of this project?\n> Yes, I trust this folder\n  No, exit\n  ↑/↓ Navigate · enter Confirm',
  cursorVisible: false, foreground: 'agy.real', tty: '/dev/pts/11', synchronized: '0' };

test('trust must name the live directory, terminal and process', () => {
  const entry = { id: 'a', kind: 'antigravity', pane: { key: '1.2.3.4' } };
  const card = (cwd, screen, pid = 5) => pickerCard(readPicker(entry.kind, screen), entry, { pid }, cwd);
  assert.equal(card('/work', trust).kind, 'trust');
  assert.equal(card('/other', trust), undefined);
  assert.equal(card('/work', { ...trust, synchronized: '1' }), undefined);
  assert.equal(card('/work', { ...trust, foreground: 'sh' }), undefined);
  assert.notEqual(card('/work', trust).key, card('/work', trust, 6).key);
});

test('numbered choices are gated by a live picker, not a selection in scrollback or sign in', () => {
  const screen = { cursorVisible: false, text: 'Which file?\n› 1. One\n  2. Two\nenter submit answer · esc cancel' };
  for (const kind of ['codex', 'claude', 'trae', 'opencode', 'pi', 'antigravity', 'dsh']) {
    assert.deepEqual(readPicker(kind, screen).options, ['One', 'Two']);
    assert.equal(readPicker(kind, { ...screen, cursorVisible: true }), undefined);
    assert.equal(readPicker(kind, { ...screen, text: screen.text + '\n$ ' }), undefined);
    assert.equal(readPicker(kind, { ...screen, text: screen.text.replace('One', 'Sign in') }), undefined);
  }
});

test('Codex queued questions require a live empty composer and the adjacent shortcut', () => {
  const screen = { cursorVisible: true, bracketed: true, x: 2, cursor: 6, cols: 80, text: [
    '• Working (esc to interrupt)', '• Queued follow-up inputs', '  ? 2 questions',
    '    shift+← to answer', '', '', '\x1b[1m› \x1b[2mAsk Codex to do anything', '? for shortcuts',
  ].join('\n') };
  assert.equal(readPicker('codex', screen).count, 2);
  assert.equal(readPicker('codex', { ...screen, text: screen.text.replace('shift+←', 'shift + ←') }).kind, 'queued-question');
  for (const override of [{ cursorVisible: false }, { bracketed: false }, { cursor: 5 }, { x: 5 },
    { text: screen.text.replace('Ask Codex to do anything', 'draft') },
    { text: screen.text.replace('to answer', 'to edit') },
    { text: screen.text.replace('answer\n', 'answer\nolder output') }]) {
    assert.equal(readPicker('codex', { ...screen, ...override }), undefined);
  }
  assert.equal(readPicker('trae', screen), undefined);
});

for (const provider of ['codex', 'traex']) test('isolated tmux picker verifies physical rows and explicit confirmation for ' + provider, {
  skip: process.platform !== 'linux', timeout: 12000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-picker-'));
  const socket = join(dir, 'socket');
  const root = join(dir, 'tmux-agent-workbench');
  const node = new LocalNode({ socket });
  t.after(async () => {
    await node.tmux(['kill-server']).catch(() => {});
    node.close();
    await rm(dir, { force: true, recursive: true });
  });
  await mkdir(join(root, 'kanban'), { recursive: true });
  await writeFile(join(root, 'kanban/topics.json'), '{}');
  execFileSync('python3', [fileURLToPath(new URL('../../bin/workbench-state-db.py', import.meta.url)), root]);
  node.journal = new PromptJournal(root);
  const script = join(dir, 'fixture.cjs');
  await writeFile(script, `
    process.title = '${provider}';
    process.stdin.setRawMode(true);
    const draw = (line) => process.stdout.write('\\x1b[?25l\\x1b[2J\\x1b[H' + line);
    if (process.title === 'traex') {
      draw('  Working... (3m  bound)\\r\\n\\r\\n  只读权限，是否允许加入原群？\\r\\n\\r\\n❯ 1. 按工单权限和原群审批规则处理\\r\\n  2. 仅在已获授权时邀请\\r\\n  3. Other\\r\\n\\r\\n  enter submit  |  ctrl+j skip  |  alt/⌥+↓ main prompt');
    } else process.stdout.write('\\x1b[?2004h• Queued follow-up inputs\\r\\n  ? 1 question\\r\\n    shift+← to answer\\r\\n\\r\\n\\x1b[1m› \\x1b[0;2mAsk Codex to do anything\\x1b[0m\\x1b[5;3H');
    let expectingSubmit = false;
    process.stdin.on('data', (data) => {
      if (data.toString().includes('continue')) expectingSubmit = !data.toString().endsWith('\\r');
      else if (expectingSubmit && data.toString() === '\\r') { expectingSubmit = false; return; }
      if (data.toString() === '\\x1b[1;2C') return process.stdout.write('\\x1b[?25h\\x1b[2J\\x1b[H• Queued follow-up inputs\\r\\n  ? 1 question\\r\\n    shift+← to answer\\r\\n\\r\\n\\x1b[1m› \\x1b[0;2mAsk Codex to do anything\\x1b[0m\\x1b[5;3H');
      if (data.toString() === '\\x1b[1;2D' || data.toString().includes('continue') || data.toString() === '\\x1b[A') return draw('Question 1/1 (1 unanswered)\\r\\n把状态点放在哪一侧？\\r\\n> 1. 左侧 CLI 标识，右侧状态点和 ⋯\\r\\n  2. 保留左侧状态点\\r\\nenter submit answer · shift+→ main prompt · esc back');
      if (data.toString() === '\\r') draw('Done');
      else draw('Question 1/1 (1 unanswered)\\r\\n把状态点放在哪一侧？\\r\\n  1. 左侧 CLI 标识，右侧状态点和 ⋯\\r\\n> 2. 保留左侧状态点\\r\\nenter submit answer · shift+→ main prompt · esc back');
    });`);
  await node.tmux(['-f', '/dev/null', 'new-session', '-d', '-c', dir, process.execPath, script]);
  const [pane, session, window, server, start, pid] = (await node.tmux(['display-message', '-p',
    '#{pane_id} #{session_id} #{window_id} #{pid} #{start_time} #{pane_pid}'])).trim().split(' ');
  const key = [server, start, pane.slice(1), pid].join('.');
  const entry = { id: 'fixture', kind: provider === 'traex' ? 'trae' : provider, pane: { pane, session, window, key }, thread: null };
  node.chatAgent = async () => entry;
  node.agentProcesses.set(entry, { pid: Number(pid),
    proc_start_ticks: Number((await readFile('/proc/' + pid + '/stat', 'utf8')).split(') ')[1].split(' ')[19]) });
  const current = async () => (await node.picker(entry, await node.agentScreen(entry.pane, undefined, 0, false, true)))?.card;
  let card;
  for (let i = 0; i < 20 && !card; ++i) { await delay(70); card = await current(); }
  assert.ok(card);
  const send = (card, action) => node.request('choose-picker', { agent: entry.id, pane: key, key: card.key, issued: card.issued, action, index: 1 });
  if (provider === 'traex') {
    assert.equal(card.kind, 'choice');
    assert.equal((await send(card, 'confirm')).changed, true);
    assert.equal((await node.tmux(['capture-pane', '-p'])).trim(), 'Done');
    return;
  }
  assert.equal(card.kind, 'queued-question');
  node.models = async () => [];
  const summary = await node.readCodexSettings(entry, { summary: true });
  assert.equal(summary.picker?.key, card.key);
  assert.equal(summary.inputReady, true);
  assert.ok(!summary.inputBlock);
  await assert.rejects(send(card, 'confirm'), { status: 409 });
  assert.equal((await send(card, 'open-question')).changed, true);
  await assert.rejects(send(card, 'open-question'), { status: 409 });
  card = await current();
  assert.equal(card.kind, 'choice');
  await assert.rejects(send(card, 'open-question'), { status: 409 });
  await assert.rejects(send(card, 'arbitrary'), { status: 409 });
  assert.equal(card.canCompose, true);
  await node.tmux(['resize-window', '-x', '100', '-y', '32']);
  assert.equal((await current()).key, card.key);
  await assert.rejects(send({ ...card, issued: card.issued - 3 }, 'confirm'), { code: 'picker_changed' });
  assert.equal((await send(card, 'main-prompt')).changed, true);
  card = await current();
  assert.equal(card.kind, 'queued-question');
  entry.state = 'blocked';
  entry.thread = 'test-thread';
  node.history.endOffset = async () => 123;
  const prompt = { text: 'continue', images: [], target: { pane: key, thread: entry.thread, agent: entry.id } };
  assert.deepEqual(await node.deliverCodexPrompt(entry, prompt), { after: 123 });
  for (let i = 0; i < 20 && (await current())?.kind !== 'choice'; i++) await delay(40);
  await assert.rejects(node.deliverCodexPrompt(entry, prompt), { status: 409 });
  entry.thread = null;
  card = await current();
  assert.equal(card.selected, 0);
  assert.equal((await send(card, 'select')).changed, true);
  await assert.rejects(send(card, 'confirm'), { status: 409 });
  const second = await current();
  assert.equal(second.selected, 1);
  assert.equal((await send(second, 'confirm')).changed, true);
  assert.equal(await current(), undefined);
  assert.equal((await node.tmux(['capture-pane', '-p'])).trim(), 'Done');
});

test('Codex questions exclude the previous user prompt and keep every option', () => {
  const screen = { cursorVisible: false, text: [
    '› user text', '  Question 1/1 (1 unanswered)', '  Which file should be displayed?', '',
    '  › 1. One                First file.', '    2. Two                Second file.',
    '    3. None of the above  Optionally, add details in notes (tab)',
    '  tab to add notes | enter to submit answer | esc to interrupt',
  ].join('\n') };
  const view = readPicker('codex', screen);
  assert.equal(view.options.length, 3);
  assert.equal(view.selected, 0);
  assert.ok(!view.context.includes('user text'));
});

test('TraeX trust prompt excludes startup art and checks the path', () => {
  const screen = { ...trust, foreground: 'traex', text: [
    '██', '██', 'Folder access', '/work', '', 'Do you trust the contents of this directory?',
    '❯ 1. Yes, continue', '  2. No, quit', 'enter continue  |  esc quit',
  ].join('\n') };
  const view = readPicker('trae', screen);
  assert.equal(view.kind, 'trust');
  assert.equal(view.guards[0].text, '/work');
  assert.equal(pickerCard(view, { kind: 'trae', pane: {} }, { pid: 5 }, '/work').cwd, '/work');
});

test('an explicit command approval preserves the visible command and rejects incomplete context', () => {
  const text = 'Would you like to run the following command?\n$ cargo test\n› 1. Yes, proceed\n  2. No, go back\nEnter to confirm · Esc to cancel';
  const read = (text) => readPicker('codex', { text, cursorVisible: false });
  assert.equal(read(text).kind, 'permission');
  assert.ok(read(text).cancel);
  assert.match(read(text).prompt, /cargo test/);
  assert.equal(read(text.replace('$ cargo test', '…')), undefined);
  assert.equal(read(text.replace('$ cargo test', '')), undefined);
  assert.equal(read(text.replace('No, go back', 'Yes, proceed')), undefined);
});

test('unnumbered selection requires a recognized menu heading and navigation footer', () => {
  const text = 'Choose model\n  Small\n❯ Medium\n  Large\n↑/↓ Navigate · Enter select · Esc back';
  const read = (text) => readPicker('claude', { text, cursorVisible: false });
  assert.deepEqual(read(text).options, ['Small', 'Medium', 'Large']);
  assert.equal(read(text).selected, 1);
  assert.equal(read(text.replace('Choose model', 'Log in')), undefined);
});

test('a missing tmux display reply is rechecked without following a replacement process', async (t) => {
  const node = new LocalNode({ socket: '/no-server' });
  t.after(() => node.close());
  const target = { pane: '%3', window: '@4', session: '$1', key: '1000.2000.3.30' };
  node.tmux = async () => '';
  node.panes = async () => [{ ...target, inMode: true }];
  assert.equal((await node.verify(target)).inMode, true);
  node.panes = async () => [{ ...target, key: '1000.2000.3.31' }];
  await assert.rejects(node.verify(target), { code: 'pane_unavailable' });
  node.tmux = async () => '%3|$1|@4|31|1000|2000|80|24|0|0|0||0||1|0';
  node.panes = async () => [target];
  await assert.rejects(node.verify(target), { code: 'pane_changed' });
});
