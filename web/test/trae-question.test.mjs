import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalNode } from '../tmux.mjs';
import { freshTraeQuestion, pendingTraeQuestion, readTraeQuestionScreen, submitTraeSelections,
  traeQuestionAnswers, traeQuestionFrame, traeQuestionPrompt, traeQuestionReceipt } from '../trae-question.mjs';

const question = { text: 'Which fruit?', multiSelect: true,
  options: [{ label: 'Apple', description: 'Choose apple' }, { label: 'Pear' }, { label: 'Cherry' }] };
const nextQuestion = { text: 'Which dessert?', multiSelect: false,
  options: [{ label: 'Pie' }, { label: 'Cake' }] };
const pane = { key: '1.2.3.4', session: '$1', window: '@2' };
const process = { pid: 100, started_at_ticks: 42 };
const thread = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
const turn = '945947a1-72ed-40f0-ac1f-e90a92d42c31';
const event = (type) => ({ type: 'event_msg', payload: { type, turn_id: turn } });
const item = (type, entry) => ({ type: 'response_item', payload: { type, call_id: 'call_native_1', ...entry,
  internal_chat_message_metadata_passthrough: { turn_id: turn } } });
const mutation = ({ payload }) => ({ type: 'history_mutation', payload: { operation: 'append', turn_id: turn, items: [payload] } });
const call = item('function_call', { name: 'AskUserQuestion', arguments: JSON.stringify({
  isBlocking: true, questions: [{ question: question.text, multiSelect: true, options: question.options }],
}) });
const result = item('function_call_output', { output: JSON.stringify({ answers: { [question.text]: { answers: ['Apple', 'Cherry'] } } }) });
const encode = (row) => JSON.stringify(row) + '\n';

for (const [version, pack] of [['0.211.1', mutation], ['0.221.0', (row) => row]]) {
  test(`Trae ${version} binds the pending tool call and verifies an exact native receipt`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'wb-trae-question-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const filename = join(directory, 'rollout.jsonl');
    let live = true;
    const source = { filename, id: thread, format: 'trae-canonical', binding: { verify: async (handle) => {
      assert.ok((await handle.stat()).isFile());
      return live;
    } } };
    const pending = () => pendingTraeQuestion(source, process, pane);
    await writeFile(filename, encode(event('task_started')) + encode(pack(call)));
    const first = await pending();
    assert.deepEqual(first.questions, [question]);
    assert.notEqual((await pendingTraeQuestion(source, { ...process, started_at_ticks: 43 }, pane)).id, first.id);
    assert.notEqual((await pendingTraeQuestion(source, process, { ...pane, session: '$2' })).id, first.id);
    assert.notEqual((await pendingTraeQuestion({ ...source, id: 'different-thread' }, process, pane)).id, first.id);

    await appendFile(filename, encode(pack(result)).trimEnd());
    assert.equal((await pending()).id, first.id, 'a partially written output cannot expire the question');
    assert.equal(await traeQuestionReceipt(source, first, [[0, 2]]), undefined);
    await appendFile(filename, '\n');
    assert.equal(await pending(), undefined);
    assert.equal(await traeQuestionReceipt(source, first, [[0, 2]]), true);
    assert.equal(await traeQuestionReceipt(source, first, [[1]]), false);

    await appendFile(filename, encode(event('task_started')) + encode(pack(call)));
    assert.notEqual((await pending()).id, first.id, 'even a reused call ID and the same words represent a new request');
    await appendFile(filename, encode(event('turn_aborted')));
    assert.equal(await pending(), undefined);
    live = false;
    assert.equal(await traeQuestionReceipt(source, first, [[0, 2]]), undefined);
  });
}

function nativeScreen(rows, options = {}) {
  return { text: rows.join('\n'), cursorVisible: false, cursor: 3, x: 10, cols: 90, ...options };
}

test('the terminal question must be visible with native selection markers and exact option order', () => {
  const rows = [
    '─────────────────────────',
    '  Question 1/1 (1 unanswered)',
    '  Which fruit?',
    '',
    '  \x1b[1;7m❯ [ ] 1. Apple   Choose apple\x1b[0m',
    '    [ ] 2. Pear',
    '    [ ] 3. Cherry',
    '    [ ] 4. Other  Type your answer.',
    '  space toggle  |  type to answer  |  tab add notes  |  enter submit answer',
    '  esc interrupt',
  ];
  const expected = { index: 0, remaining: 1, focus: 0, checked: [], submitAll: false };
  const view = readTraeQuestionScreen(nativeScreen(rows), [question]);
  assert.deepEqual(view, expected);
  assert.equal(freshTraeQuestion(view, [question]), true);
  assert.equal(freshTraeQuestion({ ...view, checked: [0] }, [question]), false);
  const selected = readTraeQuestionScreen(nativeScreen(rows.map((line) =>
    line.replace(' (1 unanswered)', '').replace('[ ] 1.', '[✓] 1.'))), [question]);
  assert.deepEqual(selected, { ...expected, remaining: 0, checked: [0] });
  assert.equal(freshTraeQuestion(selected, [question]), false);
  assert.equal(readTraeQuestionScreen(nativeScreen(rows, { cursorVisible: true }), [question]), undefined);
  assert.equal(readTraeQuestionScreen(nativeScreen(rows.map((row) => row.replace('3. Cherry', '3. Other'))), [question]), undefined);
  assert.deepEqual(readTraeQuestionScreen(nativeScreen(rows.map((row) => row.replace('\x1b[1;7m', ''))), [question]), expected);
  assert.equal(readTraeQuestionScreen(nativeScreen(rows.slice(1)), [question]), undefined);
  assert.equal(readTraeQuestionScreen(nativeScreen(rows.slice(0, 7).concat('  tab or esc clear notes | enter submit answer')), [question]), undefined);
  assert.equal(readTraeQuestionScreen(nativeScreen([...rows, 'command composer']), [question]), undefined);
});

test('Trae 0.211.1 can navigate to a second radio question without reverse-video styling', () => {
  const screen = nativeScreen([
    '─────────────────────────',
    '',
    '  Question 2/2 (1 unanswered)',
    '  Which dessert?',
    '',
    '  ❯ 1. Pie',
    '    2. Cake',
    '    3. None of the above  Optionally, add details in notes (tab).',
    '',
    '  tab add notes  |  enter submit all  |  ←/→ navigate questions  |  esc interrupt',
  ]);
  assert.deepEqual(readTraeQuestionScreen(screen, [nextQuestion, nextQuestion]),
    { index: 1, remaining: 1, focus: 0, checked: [], submitAll: true });
});

test('rollout scanning requires the current native question footer at the bottom of the live screen', {
  skip: platform() !== 'linux' || spawnSync('tmux', ['-V']).status !== 0,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-trae-question-poll-'));
  const socket = join(directory, 'tmux.sock');
  const filename = join(directory, 'rollout.jsonl');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8' });
  t.after(async () => {
    try { tmux('kill-server'); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  tmux('-f', '/dev/null', 'new-session', '-d', '-x', '100', '-y', '35', '-s', 'fixture', '/bin/sleep', '30');
  await writeFile(filename, encode(event('task_started')) + encode(call));
  const pid = Number(tmux('display-message', '-p', '-t', 'fixture', '#{pane_pid}'));
  const node = new LocalNode({ core: '/bin/false', socket });
  t.after(() => node.close());
  const [current] = await node.panes();
  const agent = { thread, pane: current };
  let checks = 0;
  const binding = { verify: async (file) => {
    checks += 1;
    return (await file.stat()).isFile();
  } };
  node.agentHistories.set(agent, { filename, id: thread, format: 'trae-canonical', binding });
  node.agentProcesses.set(agent, { pid, started_at_ticks: 42 });
  const rows = [
    '─────────────────────────', '  Question 1/1 (1 unanswered)', '  Which fruit?', '',
    '  ❯ [ ] 1. Apple   Choose apple', '    [ ] 2. Pear', '    [ ] 3. Cherry', '    [ ] 4. Other  Type your answer.', '',
    '  space toggle  |  type to answer  |  tab add notes  |  enter submit answer',
    '  esc interrupt',
  ];
  for (const screen of [nativeScreen(['A comment about Question 1/1', '  ◆ Working (esc to interrupt)']),
    nativeScreen([...rows, '', '  ◆ Working (esc to interrupt)']), nativeScreen(rows, { cursorVisible: true })]) {
    let captures = 0;
    node.agentScreen = async () => { captures += 1; return screen; };
    assert.equal(traeQuestionFrame(screen), undefined);
    assert.equal(await node.observeTraeQuestion(agent), undefined);
    assert.equal(captures, 1);
    assert.equal(checks, 0);
  }
  let captures = 0;
  node.agentScreen = async () => { captures += 1; return nativeScreen(rows); };
  assert.deepEqual((await node.observeTraeQuestion(agent))?.pending.questions, [question]);
  assert.equal(captures, 2, 'the active screen is checked again after reading the rollout');
  assert.equal(checks, 2);
});

test('native answer validation enforces each question’s selection rules', () => {
  const questions = [question, nextQuestion];
  assert.deepEqual(traeQuestionAnswers([[2, 0], [1]], questions), [[0, 2], [1]]);
  for (const answers of [[[0], [0, 1]], [[0, 0], [0]], [[3], [0]], [[0], []], [[0]]]) {
    assert.throws(() => traeQuestionAnswers(answers, questions), { status: 400 });
  }
});

test('question reading verifies the same opened handle before and after a path replacement', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-trae-question-replace-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'rollout.jsonl');
  await writeFile(filename, encode(event('task_started')) + encode(call));
  let opened;
  let checks = 0;
  const binding = { verify: async (handle) => {
    opened ??= handle;
    assert.equal(handle, opened);
    const [descriptor, path] = await Promise.all([handle.stat(), stat(filename)]);
    if (++checks === 1) {
      await rename(filename, filename + '.original');
      await writeFile(filename, encode(event('task_started')) + encode(call));
    }
    return descriptor.dev === path.dev && descriptor.ino === path.ino;
  } };
  assert.equal(await pendingTraeQuestion({ filename, id: thread, format: 'trae-canonical', binding }, process, pane), undefined);
  assert.equal(checks, 2);
});

test('answer rejects an old focus, switched thread, copy mode, and an active terminal write before sending keys', async () => {
  const node = new LocalNode({ core: '/bin/false' });
  const agent = { id: 'trae', thread, pane: { ...pane, pane: '%3' }, chat: true };
  const fromTerminal = { index: 0, remaining: 1, checked: [], focus: 0, submitAll: false };
  const observed = { pending: { id: 'native-call', questions: [nextQuestion] }, view: { ...fromTerminal } };
  node.catalog = async () => ({ agents: [agent] });
  node.observeTraeQuestion = async () => observed;
  node.tmux = () => assert.fail('a stale or conflicting action must not send keys');
  const questionId = traeQuestionPrompt(observed).id;
  const answer = (extra) => node.answerTraeQuestion({ agent: agent.id, pane: pane.key, thread, question: questionId, answers: [[1]], ...extra });

  observed.view.focus = 1;
  assert.notEqual(traeQuestionPrompt(observed).id, questionId);
  await assert.rejects(answer(), { status: 409, code: 'trae_question_changed' });
  observed.view.focus = 0;
  await assert.rejects(answer({ thread: turn }), { status: 409 });
  agent.pane.inMode = true;
  await assert.rejects(answer(), { status: 409, code: 'trae_question_changed' });
  agent.pane.inMode = false;

  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  node.watches.set('terminal', { pane: agent.pane });
  node.paste = async () => {
    started.resolve();
    await finish.promise;
  };
  const terminal = node.watchInput('terminal', 'terminal input');
  try {
    await started.promise;
    await assert.rejects(answer(), { status: 409, code: 'trae_question_changed' });
  } finally {
    finish.resolve();
    await terminal;
  }
  assert.equal(node.terminalControls.has(agent.pane.key), false);
});

test('workbench may move the native focus after it claims the current action, and receipt expires that action', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-trae-question-answer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'rollout.jsonl');
  await writeFile(filename, encode(event('task_started')) + encode(call));
  const source = { filename, id: thread, format: 'trae-canonical', binding: { verify: async (file) => (await file.stat()).isFile() } };
  const node = new LocalNode({ core: '/bin/false' });
  const agent = { id: 'trae', thread, pane: { ...pane, pane: '%3' }, chat: true };
  const view = { index: 0, remaining: 1, checked: [], focus: 0, submitAll: false, cursor: [4, 5, 80] };
  node.catalog = async () => ({ agents: [agent] });
  node.observeTraeQuestion = async () => {
    const pending = await pendingTraeQuestion(source, process, pane);
    if (pending) return { pending, source, view: { ...view } };
  };
  const commands = [];
  node.tmux = async (args) => {
    assert.equal(args[0], 'if-shell');
    const key = args.at(-1).split(' ').at(-1);
    commands.push(key);
    if (key === 'Down') view.focus += 2;
    if (key === 'Space') {
      view.remaining = 0;
      view.checked = [...view.checked, view.focus];
    }
    if (key === 'Enter') await appendFile(filename, encode(result));
  };
  const observed = await node.observeTraeQuestion(agent);
  const submission = { agent: agent.id, pane: pane.key, thread, question: traeQuestionPrompt(observed).id, answers: [[0, 2]] };
  assert.deepEqual(await node.answerTraeQuestion(submission), { answered: true });
  assert.deepEqual(commands, ['Space', 'Down', 'Space', 'Enter']);
  await assert.rejects(node.answerTraeQuestion(submission), { status: 409, code: 'trae_question_changed' });
  assert.deepEqual(commands, ['Space', 'Down', 'Space', 'Enter']);
});

test('a changed option state stops input before submitting an answer', async () => {
  const sent = [];
  const first = { index: 0, remaining: 1, focus: 0, checked: [], submitAll: false };
  const pending = { questions: [nextQuestion] };
  await assert.rejects(submitTraeSelections(pending, [[1]], {
    observe: () => ({ ...first, focus: 1, index: 1 }),
    press: (_view, keys) => sent.push(...keys),
    receipt: () => assert.fail('no answer should be submitted'),
  }, first), { code: 'trae_question_changed' });
  assert.deepEqual(sent, ['Down']);
});
