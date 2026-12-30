import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { LocalNode } from '../tmux.mjs';
import { claimAntigravityQuestionAttempt, readAntigravityQuestionAttempt } from '../antigravity-question-attempt.mjs';
import { antigravityQuestionCall, antigravityQuestionGuard, antigravityQuestionReceipt, antigravityQuestionReview,
  antigravityQuestionRows, readAntigravityQuestionScreen } from '../antigravity-question.mjs';

const questions = [
  { question: 'Choose one fruit.', options: ['Apple', 'Pear'] },
  { question: 'Choose some colors.', options: ['Blue', 'Green'], is_multi_select: true },
];
const record = { type: 'PLANNER_RESPONSE', status: 'DONE', source: 'MODEL', step_index: 2,
  tool_calls: [{ name: 'ask_question', args: { questions: JSON.stringify(questions) } }] };
const thread = '5350cad8-61a3-4eb6-a310-66804a4a5cd2';
const pending = antigravityQuestionCall(record, thread);
const single = [
  'Question', '─────────────', '', 'Question 1/2: Choose one fruit.', '',
  '> 1. ✓ Apple', '  2. Pear', '  3. Write-in...', '',
  '  ↑/↓ Navigate · → Next · enter Select · esc Skip · ctrl+r Review', 'esc to cancel',
];
const multi = [
  'Question', '─────────────', '', 'Question 2/2: Choose some colors.', '',
  '  1. [x] Blue', '> 2. [ ] Green', '  3. Write-in...', '',
  '  ↑/↓ Navigate · ← Back · space Toggle · enter Submit All · esc Skip', 'esc to cancel',
];
const screen = (rows, changes = {}) => ({
  text: rows.join('\n'), cols: 120, cursor: rows.length - 1, x: 0,
  bracketed: true, cursorVisible: false, windowViewers: 0, ...changes,
});

test('requires a supported model ask_question and binds it to the thread and step', () => {
  assert.deepEqual(pending.questions, [
    { text: 'Choose one fruit.', options: ['Apple', 'Pear'], multiSelect: false },
    { text: 'Choose some colors.', options: ['Blue', 'Green'], multiSelect: true },
  ]);
  assert.notEqual(antigravityQuestionCall({ ...record, step_index: 3 }, thread).id, pending.id);
  assert.notEqual(antigravityQuestionCall(record, 'f0302a4d-f35c-4506-86a2-40a878be5e8a').id, pending.id);
  for (const input of [
    { ...record, status: 'CANCELED' },
    { ...record, source: 'USER_EXPLICIT' },
    { ...record, tool_calls: [...record.tool_calls, ...record.tool_calls] },
    { ...record, tool_calls: [{ name: 'ask_question', args: { questions: [{ question: 'Choose', options: [] }] } }] },
  ]) assert.equal(antigravityQuestionCall(input, thread), null);
});

test('requires a matching live questionnaire and keeps approvals, other options and active terminal clients separate', () => {
  const first = readAntigravityQuestionScreen(screen(single), pending).prompt;
  assert.deepEqual(first.selected, [0]);
  assert.deepEqual(first.controls, { back: false, next: true, skip: true, toggle: false });
  assert.equal(first.writable, true);
  const occupied = readAntigravityQuestionScreen(screen(single, { windowViewers: 1 }), pending).prompt;
  assert.equal(occupied.writable, false);
  assert.notEqual(occupied.revision, first.revision);
  const second = readAntigravityQuestionScreen(screen(multi), pending).prompt;
  assert.deepEqual(second.selected, [0]);
  assert.deepEqual(second.controls, { back: true, next: false, skip: true, toggle: true });
  assert.notEqual(second.revision, first.revision);
  const usedWriteIn = [...single];
  usedWriteIn[7] = '  3. A previous write-in';
  const chosen = readAntigravityQuestionScreen(screen(usedWriteIn), pending).prompt;
  assert.deepEqual(chosen.selected, [0]);
  assert.equal(chosen.custom, undefined);
  usedWriteIn[5] = '  1. Apple';
  usedWriteIn[7] = '> 3. ✓ A previous write-in';
  assert.equal(readAntigravityQuestionScreen(screen(usedWriteIn), pending).prompt.custom, 'A previous write-in');
  const different = [...single];
  different[6] = '  2. Grape';
  assert.equal(readAntigravityQuestionScreen(screen(different), pending), null);
  assert.equal(readAntigravityQuestionScreen(screen(single, { bracketed: false }), pending), null);
  assert.equal(readAntigravityQuestionScreen(screen(single, { cursorVisible: true }), pending), null);
  assert.equal(readAntigravityQuestionScreen(screen([
    ...single, 'Requesting permission for: fixture command', 'Run this command?', 'esc to cancel',
  ]), pending), null);
});

test('reads a wrapped native write-in and uses only literal-safe terminal guard patterns', () => {
  const rows = [
    ...multi.slice(0, 6), '  2. [ ] Green', '> 3. Write-in...', '', '  Your answer:',
    '  Existing #{pane_pid} fixture', '  answer with spaces', '',
    '  enter Submit All · esc Back', 'esc to cancel',
  ];
  const view = readAntigravityQuestionScreen(screen(rows, { cursor: 11, x: 22, cursorVisible: true }), pending);
  assert.equal(view.prompt.draft, 'Existing #{pane_pid} fixture answer with spaces');
  assert.deepEqual(view.prompt.controls, { back: false, next: false, skip: false, toggle: false });
  const guard = antigravityQuestionRows(view);
  assert.ok(guard.includes(String.raw`Existing ##\{pane_pid\#} fixture`));
  assert.equal(readAntigravityQuestionScreen(screen(rows, { cursor: 8, x: 22, cursorVisible: true }), pending), null);
});

test('confirms only the native record matching the reviewed answers and ask_question step', () => {
  const action = { kind: 'skip' };
  const items = [{ text: 'Choose one fruit.', answers: ['Apple'] }, { text: 'Choose some colors.', answers: [] }];
  const review = antigravityQuestionReview(pending.id, items, action, { pid: 123, proc_start_ticks: 456 });
  const result = { source: 'MODEL', type: 'GENERIC', status: 'DONE', step_index: 3,
    content: 'Created At: fixture\nCompleted At: fixture\nDuration: 1s\nA1: Apple\nA2: User Skipped' };
  assert.equal(antigravityQuestionReceipt(pending, result).digest, review.receipt);
  const fast = { ...result, content: result.content.replace('Duration: 1s\n', '') };
  assert.equal(antigravityQuestionReceipt(pending, fast).digest, review.receipt);
  assert.notEqual(antigravityQuestionReceipt(pending, { ...result, content: result.content.replace('Apple', 'Pear') }).digest, review.receipt);
  assert.equal(antigravityQuestionReceipt(pending, { ...result, step_index: 4 }), null);
  assert.equal(antigravityQuestionReceipt(pending, { ...result, type: 'PLANNER_RESPONSE' }), null);
  assert.equal(antigravityQuestionReceipt(pending, { ...result, content: 'No answers were recorded' }), null);
  assert.deepEqual(antigravityQuestionReceipt(pending, { ...result, status: 'CANCELED',
    content: 'Created At: fixture\nCompleted At: fixture\nStep was canceled' }), { id: pending.id, status: 'cancelled' });
});

test('the final tmux condition detects changed choices, synchronized panes and an in-place process replacement', {
  skip: process.platform !== 'linux', timeout: 12_000,
}, async (t) => {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); }
  catch { return t.skip('tmux is unavailable'); }
  const dir = await mkdtemp(join(tmpdir(), 'wb-agy-question-'));
  const socket = join(dir, 'tmux.sock');
  const frameFile = join(dir, 'frame');
  const replacement = join(dir, 'replace');
  const script = join(dir, 'fixture.sh');
  const run = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', timeout: 2000 }).trimEnd();
  t.after(async () => {
    try { run('kill-server'); } catch {}
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(frameFile, multi.join('\n'));
  await writeFile(script, [
    '#!/bin/sh', 'set -eu', 'last=', 'while :; do',
    '  frame=$(cat "$1")',
    '  if [ "$frame" != "$last" ]; then',
    String.raw`    printf '\033[2J\033[H%s' "$frame"`, '    last=$frame', '  fi',
    '  if [ -e "$2" ]; then exec sleep 20; fi', '  sleep .05', 'done', '',
  ].join('\n'));
  const quote = (text) => "'" + text.replaceAll("'", "'\\''") + "'";
  run('-f', '/dev/null', 'new-session', '-d', '-s', 'fixture', '-x', '120', '-y', '30',
    ['exec /bin/sh', quote(script), quote(frameFile), quote(replacement)].join(' '));
  const pane = '%0';
  const waitFor = async (read, accepts) => {
    for (let attempt = 0; attempt < 30; attempt++) {
      const value = read();
      if (accepts(value)) return value;
      await delay(60);
    }
    assert.fail('The isolated tmux fixture did not reach its expected state.');
  };
  const capture = () => run('capture-pane', '-p', '-t', pane);
  await waitFor(capture, (text) => text.includes('  1. [x] Blue'));
  const location = () => run('display-message', '-p', '-t', pane, '#{pane_pid}|#{pane_current_command}|#{pane_tty}');
  const [pid, command, tty] = location().split('|');
  const view = readAntigravityQuestionScreen(screen(multi, { tty, height: 30 }), pending);
  const check = antigravityQuestionGuard(view, `#{==:#{pane_pid}.#{window_active_clients},${pid}.0}`, command);
  const node = new LocalNode({ socket });
  const verify = () => node.runAntigravityQuestionCommand(pane, check, 'display-message -p accepted', 'display-message -p refused');
  assert.equal(await verify(), 'accepted');
  const changed = multi.map((line) => line.replace('[x] Blue', '[ ] Blue')).join('\n');
  await writeFile(frameFile, changed);
  await waitFor(capture, (text) => text.includes('  1. [ ] Blue'));
  assert.equal(await verify(), 'refused');
  await writeFile(frameFile, multi.join('\n'));
  await waitFor(capture, (text) => text.includes('  1. [x] Blue'));
  run('set-window-option', '-t', 'fixture:0', 'synchronize-panes', 'on');
  assert.equal(await verify(), 'refused');
  run('set-window-option', '-t', 'fixture:0', 'synchronize-panes', 'off');
  assert.equal(await verify(), 'accepted');
  const attached = spawn('tmux', ['-S', socket, '-C', 'attach', '-f', 'ignore-size', '-t', 'fixture'],
    { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(attached, 'close');
  const clients = () => run('display-message', '-p', '-t', pane, '#{window_active_clients}');
  try {
    await waitFor(clients, (count) => count === '1');
    assert.equal(await verify(), 'refused');
  } finally {
    attached.kill();
    await exited;
  }
  await waitFor(clients, (count) => count === '0');
  assert.equal(await verify(), 'accepted');
  await writeFile(replacement, '');
  await waitFor(location, (value) => value.startsWith(pid + '|sleep|'));
  assert.ok(capture().includes('  1. [x] Blue'));
  assert.equal(await verify(), 'refused');
});

test('durably claims one thread, question and receipt across competing processes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-agy-attempt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const review = { receipt: '1'.repeat(64), token: '2'.repeat(64) };
  assert.equal(await readAntigravityQuestionAttempt(root, thread, pending.id), null);
  const childScript = [
    `import { readAntigravityQuestionAttempt } from ${JSON.stringify(new URL('../antigravity-question-attempt.mjs', import.meta.url).href)};`,
    'console.log(JSON.stringify(await readAntigravityQuestionAttempt(...process.argv.slice(1))));',
  ].join(' ');
  const writers = await Promise.all([
    claimAntigravityQuestionAttempt(root, thread, pending.id, review),
    claimAntigravityQuestionAttempt(root, thread, pending.id, { ...review, token: '3'.repeat(64) }),
  ]);
  assert.equal(writers.filter(Boolean).length, 1);
  const snapshot = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', childScript, root, thread, pending.id],
    { encoding: 'utf8' }));
  assert.equal(snapshot.thread, thread);
  assert.equal(snapshot.id, pending.id);
  assert.equal(snapshot.receipt, review.receipt);
  assert.equal(snapshot.token, writers[0] ? review.token : '3'.repeat(64));
  assert.equal(await claimAntigravityQuestionAttempt(root, thread, pending.id, review), null);
  await writers.find(Boolean)();
  assert.equal(await readAntigravityQuestionAttempt(root, thread, pending.id), null);
});
