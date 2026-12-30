import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { readNativeAntigravity, withAntigravityInput } from '../antigravity-native-terminal.mjs';
import { readAntigravityImage, antigravityIdleDraft, antigravitySession, antigravityUserReceipt, readAntigravityHistory, readAntigravitySidecar, readAntigravityStatus,
  readAntigravityTurn } from '../antigravity-session.mjs';
import { LocalNode } from '../tmux.mjs';
import { AntigravityQueue } from '../antigravity-queue.mjs';

const primary = 'e8796a76-5cec-4a25-86b6-fc01d7ed3f90';
const other = 'e8796a76-29b4-4b59-8f24-e061eae49e09';
const time = '2026-12-03T16:16:40.058Z';
const rule = '─'.repeat(98);
const autoPermission = { id: 'auto', mode: 'auto', labelKey: 'permission_autoShort' };
const defaultPermission = { id: 'default', mode: 'default', labelKey: 'permission_manual' };
const screen = (rows, cursor, x) => ({ text: rows.join('\n'), cursor, x, bracketed: true });

function agy(input = '>', x = 2, above = '') {
  return screen([above, rule, input, rule, '? for shortcuts     Gemini 4 Hydrogen · high'], 2, x);
}

test('recognizes the AGY native composer and the eligibility boundary', () => {
  assert.equal(antigravitySession.read(agy()), 'empty');
  assert.equal(antigravitySession.read(agy('> local draft', 13)), 'draft');
  const draft = agy('> local draft', 13);
  const status = { model: 'Gemini 4 Hydrogen (High)', effort: 'high' };
  const hiddenHint = { ...draft, text: draft.text.replace('? for shortcuts', '               ') };
  assert.equal(antigravityIdleDraft(hiddenHint, status), true);
  assert.equal(antigravityIdleDraft(hiddenHint, { ...status, effort: 'low' }), false);
  assert.equal(antigravityIdleDraft({ ...draft, text: draft.text.replace('? for shortcuts', 'esc to cancel  ') }, status), false);
  const blocked = agy('>', 2, '⎿ Eligibility check failed: not eligible');
  assert.equal(antigravitySession.read(blocked), null);
  const approval = screen(['Command', rule, 'Requesting permission for:', '   sleep 3', '',
    'Run this command?', '> 1. Yes, run command', '  4. No, cancel', '',
    '  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command', 'esc to cancel    Gemini Neon · high'], 6, 2);
  assert.equal(antigravitySession.inputBlock(approval), 'agy_terminal_approval');
  assert.equal(antigravitySession.inputBlock(agy('>', 2, 'Requesting permission for:\nRun this command?')), undefined);
  assert.deepEqual(antigravitySession.controls.read(blocked), { model: 'Gemini 4 Hydrogen', effort: 'high', permission: defaultPermission });
  assert.equal(antigravitySession.read(screen([
    'Accessing workspace:', '/probe/project', 'Do you trust the contents of this project?',
    '> Yes, I trust this folder', '  No, exit', '  ↑/↓ Navigate · enter Confirm',
  ], 3, 2)), null);
  assert.deepEqual(antigravitySession.controls.read(agy()), { model: 'Gemini 4 Hydrogen', effort: 'high', permission: defaultPermission });
  assert.deepEqual(antigravitySession.controls.read({ ...agy(), text: agy().text.replace('Gemini 4 Hydrogen · high', 'Orchestrator (Neon)') }),
    { model: 'Orchestrator (Neon)', permission: defaultPermission });
  const live = agy();
  live.text = live.text.replace('Gemini 4 Hydrogen', 'auto · Gemini 4 Neon');
  assert.deepEqual(antigravitySession.controls.read(live), { model: 'Gemini 4 Neon', effort: 'high', permission: autoPermission });
  assert.deepEqual(readAntigravityStatus({
    conversation_id: primary, model: { id: 'Gemini 4 Hydrogen', effort: 'high' }, cycle_mode: 'plan',
  }), { id: primary, model: 'Gemini 4 Hydrogen', effort: 'high', permission: 'plan' });
  assert.deepEqual(readAntigravityStatus({ model: { id: 'bad\nmodel', effort: 'fast' }, cycle_mode: 'fast' }), {});
});

test('recognizes width-clipped native AGY placeholders without clearing drafts', () => {
  const bar = '─'.repeat(42);
  const auto = screen([bar, '> Auto mode: edits & safe commands aut...', bar,
    '? for shortcuts  auto · Gemini Neon · high'], 1, 2);
  assert.equal(antigravitySession.read(auto), 'placeholder');
  assert.equal(antigravityIdleDraft(auto, { model: 'Gemini Neon (High)', effort: 'high' }), false);
  for (const [width, prompt] of [[30, '> Plan mode: research & pl...'], [30, '> Accept-edits mode: file ...']]) {
    const line = '─'.repeat(width);
    assert.equal(antigravitySession.read(screen([line, prompt, line, '? for shortcuts'], 1, 2)), 'placeholder');
  }

  const replace = (before, after) => ({ ...auto, text: auto.text.replace(before, after) });
  assert.equal(antigravitySession.read({ ...auto, x: 40 }), 'draft');
  assert.equal(antigravitySession.read(replace('commands aut...', 'commands ...')), 'draft');
  assert.equal(antigravitySession.read(replace('commands aut...', 'commands XYZ...')), 'draft');
  assert.equal(antigravitySession.read(replace(bar, bar + '─')), 'draft');
  assert.equal(antigravitySession.read(replace('? for shortcuts', 'esc to cancel  ')), null);
  assert.equal(antigravitySession.read({ ...auto, text: 'You are currently not signed in.\n' + auto.text, cursor: 2 }), null);
});

test('reads the idle AGY composer above a background task summary', () => {
  const task = '  ● [19:37:14] /usr/bin/sleep 150 running';
  const footer = '? for shortcuts     auto · Gemini Helium · high · 1 task(s) · /tasks';
  const background = screen([rule, '>', rule, task, rule, footer], 1, 2);
  assert.equal(antigravitySession.read(background), 'empty');
  assert.deepEqual(antigravitySession.controls.read(background), { model: 'Gemini Helium', effort: 'high', permission: autoPermission });
  const replace = (before, after) => ({ ...background, text: background.text.replace(before, after) });
  assert.equal(antigravitySession.read(replace('\n>\n', '\n> local draft\n')), 'draft');
  assert.equal(antigravitySession.read(replace(task, '  1. Allow this command')), null);
  assert.equal(antigravitySession.read(replace('? for shortcuts', 'esc to cancel  ')), null);
  assert.equal(antigravitySession.read(replace(' · 1 task(s) · /tasks', '')), null);
  const twoTasks = [rule, '>', rule, task, task.replace('19:37:14', '19:38:02'), rule];
  assert.equal(antigravitySession.read(screen([...twoTasks, footer.replace('1 task', '2 task')], 1, 2)), 'empty');
  assert.equal(antigravitySession.read(screen([...twoTasks, footer], 1, 2)), null);
});

async function fixtureRoot(t) {
  const temporary = await mkdtemp(join(tmpdir(), 'workbench-google-history-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  return realpath(temporary);
}

async function fixtureProcess(t, env, locks = [], cli = []) {
  const run = [process.execPath, '-e', "console.log('ready'); setInterval(() => {}, 1000)", '--', ...cli];
  const [program, ...args] = [...locks.flatMap((file) => ['flock', '-F', '-x', file]), ...run];
  const child = spawn(program, args, { env, stdio: ['ignore', 'pipe', 'ignore'] });
  await once(child, 'spawn');
  t.after(async () => {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  });
  const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(3000) });
  assert.match(ready.toString(), /^ready/);
  if (process.platform === 'android') {
    const stat = await readFile('/proc/' + child.pid + '/stat', 'utf8');
    return { pid: child.pid, started_at_ticks: Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]) };
  }
  const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], { env, encoding: 'utf8' });
  return { pid: child.pid, started_at_ticks: Date.parse(started.trim() + ' UTC') / 1000 };
}

async function transcript(filename, records, partial = '') {
  await mkdir(dirname(filename), { recursive: true });
  await writeFile(filename, records.map((record) => JSON.stringify(record) + '\n').join('') + partial);
  return filename;
}

test('binds the native Stop control to the recorded prompt and AGY interruption marker', async (t) => {
  const root = await fixtureRoot(t);
  const filename = join(root, 'brain', primary, '.system_generated', 'logs', 'transcript.jsonl');
  const user = { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
    content: '<USER_REQUEST>Keep working on this isolated probe</USER_REQUEST>', created_at: time };
  await transcript(filename, [user]);
  const source = { id: primary, format: 'antigravity', filename };
  const running = screen(['> Keep working on this', '  isolated probe', 'Generating...', rule, '>', rule,
    'esc to cancel     auto · Gemini 4 Hydrogen · low'], 4, 2);
  const active = await readAntigravityTurn(source, running);
  assert.equal(active.state, 'running');
  assert.match(active.id, /^[0-9a-f]{64}$/);
  const [first, second, ...visible] = running.text.split('\n');
  assert.deepEqual(await readAntigravityTurn(source, { ...running, cursor: 2, text: visible.join('\n'),
    scrollback: [first, second] }), active);
  assert.equal(await readAntigravityTurn(source, { ...running, x: 6 }), null);
  assert.equal(await readAntigravityTurn(source, { ...running, text: running.text.replace('working', 'typing') }), null);
  const idle = { ...running, text: running.text.replace('esc to cancel', '? for shortcuts') };
  assert.equal(await readAntigravityTurn(source, idle), null);
  const stopped = { ...idle, text: idle.text.replace('Generating...', '  ⎿  Interrupted · What should Antigravity CLI do instead?') };
  assert.deepEqual(await readAntigravityTurn(source, stopped), { id: active.id, state: 'cancelled' });
  await transcript(filename, [user, { ...user, step_index: 1 }]);
  assert.notEqual((await readAntigravityTurn(source, running)).id, active.id);
});

test('reads Antigravity trajectory messages in step order and skips cleared steps', async (t) => {
  const root = await fixtureRoot(t);
  const filename = await transcript(join(root, 'brain', primary, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: time, content: '<USER_REQUEST>\nFixture prompt\n</USER_REQUEST>\nExtra CLI context' },
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: time, content: 'Fixture reply' },
    { step_index: 1, source: 'MODEL', type: 'RUN_COMMAND', status: 'DONE', created_at: time, content: 'tool output' },
    { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: time, content: 'old text' },
    { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'CLEARED', created_at: time },
  ]);
  const source = { format: 'antigravity', id: primary, filename };
  assert.deepEqual(await readAntigravityHistory(source), { messages: [
    { id: 1, role: 'user', text: 'Fixture prompt', time },
    { id: 3, role: 'assistant', text: 'Fixture reply', time },
  ], before: null });
  await assert.rejects(readAntigravityHistory({ ...source, id: other }), { status: 409 });
});

test('groups consecutive native AGY tools around visible thoughts, replies, and turns', async (t) => {
  const root = await fixtureRoot(t);
  const filename = join(root, 'brain', primary, '.system_generated', 'logs', 'transcript.jsonl');
  const source = { format: 'antigravity', id: primary, filename };
  const planner = (step_index, fields) => ({ step_index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE',
    created_at: time, ...fields });
  const user = (step_index, content) => ({ step_index, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
    created_at: time, content: `<USER_REQUEST>${content}</USER_REQUEST>` });
  const call = (step, name) => planner(step, { tool_calls: [{ name, args: { Path: 'fixture.txt' } }] });
  const result = { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: 'Unlinked result' };
  const start = [user(0, 'First turn'), call(1, 'read_file'), result];
  await transcript(filename, start);
  const { messages: [, first] } = await readAntigravityHistory(source);
  assert.equal(first.id, 2);

  await transcript(filename, [...start, call(5, 'read_file'), call(3, 'find_files'),
    planner(4, { ...call(4, 'run_command'), status: 'RUNNING', thinking: 'Unfinished thought' })]);
  const { messages: [, growing] } = await readAntigravityHistory(source);
  assert.equal(growing.id, first.id);
  assert.deepEqual(growing.tools.map(({ id, name }) => [id, name]), [[33, 'read_file'], [97, 'find_files'], [161, 'read_file']]);

  const multiline = 'Compare the two files.\n\nContinue with the public summary.';
  const unicode = '𐐀'.repeat(140) + '\nUnicode summary ending.';
  await transcript(filename, [...start, call(3, 'find_files'),
    planner(4, { ...call(4, 'run_command'), thinking: multiline, rawThinking: 'Unsupported metadata' }),
    call(5, 'read_file'), planner(6, { content: 'Files compared.' }), call(7, 'find_files'), user(8, 'Second turn'),
    call(9, 'read_file'), planner(10, { thinking: unicode }),
    call(11, 'find_files')]);
  const { messages } = await readAntigravityHistory(source);
  assert.deepEqual(messages.map(({ id, text, thought, tools }) => [id, text, thought, tools?.map(({ name }) => name)]), [
    [1, 'First turn', undefined, undefined],
    [2, '', undefined, ['read_file', 'find_files']],
    [5, '', 'Compare the two files.…', ['run_command', 'read_file']],
    [7, 'Files compared.', undefined, undefined],
    [8, '', undefined, ['find_files']],
    [9, 'Second turn', undefined, undefined],
    [10, '', undefined, ['read_file']],
    [11, '', '𐐀'.repeat(96) + '…', undefined],
    [12, '', undefined, ['find_files']],
  ]);
  assert.deepEqual(messages.flatMap(({ thoughtText }) => thoughtText ? [thoughtText] : []), [multiline, unicode]);
  assert.ok(!JSON.stringify(messages).includes('Unsupported metadata'));
  const tools = messages.flatMap((row) => row.tools || []);
  assert.ok(tools.every((tool) => tool.state === 'unconfirmed' && !('output' in tool) && !('resultOffset' in tool)));
  assert.equal(new Set(tools.map(({ id }) => id)).size, tools.length);
  assert.deepEqual(await antigravityUserReceipt(source, 'Second turn'), { thread: primary, ordinal: 9 });
});

test('pages long public AGY thoughts as whole entries', async (t) => {
  const root = await fixtureRoot(t);
  const filename = join(root, 'brain', primary, '.system_generated', 'logs', 'transcript.jsonl');
  const source = { format: 'antigravity', id: primary, filename };
  const body = 'Long public preview.\n\n' + '长'.repeat(200_000) + '\nRecorded ending.';
  await transcript(filename, [0, 1].map((step_index) => ({ step_index, type: 'PLANNER_RESPONSE',
    source: 'MODEL', status: 'DONE', thinking: body })));
  const recent = await readAntigravityHistory(source);
  assert.equal(recent.before, 2);
  assert.deepEqual(recent.messages.map(({ id, thought, thoughtText }) => [id, thought, thoughtText]),
    [[2, 'Long public preview.…', body]]);
  const older = await readAntigravityHistory(source, { before: recent.before });
  assert.equal(older.before, null);
  assert.deepEqual(older.messages.map(({ id, thoughtText }) => [id, thoughtText]), [[1, body]]);
});

test('pages large native AGY tool runs under a budget without losing calls or changing group IDs', async (t) => {
  const root = await fixtureRoot(t);
  const filename = join(root, 'brain', primary, '.system_generated', 'logs', 'transcript.jsonl');
  const source = { format: 'antigravity', id: primary, filename };
  const steps = Array.from({ length: 80 }, (_, step_index) => ({ step_index, type: 'PLANNER_RESPONSE', source: 'MODEL',
    status: 'DONE', tool_calls: Array.from({ length: 32 }, (_, index) => ({ name: `tool_${index}` })) }));
  await transcript(filename, steps.slice(0, -1));
  const partial = await readAntigravityHistory(source);
  assert.equal(partial.messages.at(-1).tools.length, 96);
  await transcript(filename, steps);
  const latest = await readAntigravityHistory(source);
  assert.equal(latest.messages.at(-1).id, partial.messages.at(-1).id);
  assert.equal(latest.messages.at(-1).tools.length, 128);
  assert.equal(latest.before, latest.messages[0].id);

  const pages = [];
  let page = latest;
  for (;;) {
    assert.ok(page.messages.flatMap((row) => row.tools).length <= 35 * 32);
    pages.unshift(...page.messages);
    if (page.before === null) break;
    const next = await readAntigravityHistory(source, { before: page.before });
    assert.ok(next.messages.at(-1).id < page.before);
    page = next;
  }
  assert.deepEqual(pages.flatMap((row) => row.tools.map(({ id }) => id)), Array.from({ length: 2560 }, (_, i) => i + 1));
});

test('binds AGY status and history to the sidecar process fingerprint and exact pane', async (t) => {
  const profile = await fixtureRoot(t);
  const env = { ...process.env, HOME: profile, XDG_STATE_HOME: join(profile, 'state'), LC_ALL: 'C', TZ: 'UTC' };
  const identity = await fixtureProcess(t, env);
  const sidecar = join(env.XDG_STATE_HOME, 'tmux-agent-workbench', 'agy-live', identity.pid + '.json');
  await mkdir(dirname(sidecar), { recursive: true });
  const filename = await transcript(join(profile, '.gemini', 'antigravity', 'brain', other,
    '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: time, content: '<USER_REQUEST>Live AGY conversation</USER_REQUEST>' },
  ]);
  const agent = { instance_id: 'agy', kind: 'antigravity', process: identity, target: { pane_id: '%27' },
    hook_session_id: primary };
  const payload = { ...identity, pane: '%27', product: 'antigravity', conversation_id: other, transcript_path: filename,
    model: { id: 'gemini-fixture', display_name: 'Gemini Fixture', effort: 'high' },
    cycle_mode: 'plan', agent_state: 'idle', tool_confirmation_pending: true };
  const writeSidecar = (fields) => writeFile(sidecar, JSON.stringify({ ...payload, ...fields }));
  await writeSidecar({});
  const status = { model: 'gemini-fixture', label: 'Gemini Fixture', effort: 'high',
    permission: { id: 'plan', mode: 'plan', labelKey: 'permission_plan' }, inputReady: false, approvalPending: true,
    modelWritable: false, permissionWritable: false };
  assert.deepEqual(await readAntigravitySidecar(agent, env), { id: other, transcriptPath: filename, managed: false, resumeMismatch: false, status });
  const entry = { kind: 'antigravity', pane: { pane: '%27' } };
  const node = { env, agentProcesses: new WeakMap([[entry, identity]]) };
  assert.deepEqual(await antigravitySession.controls.observe(node, entry), {
    ...status, settingsReady: false, inputBlock: 'agy_terminal_approval',
  });
  const source = await antigravitySession.session.discover(agent, env);
  assert.deepEqual(source, { id: other, filename, format: 'antigravity' });
  assert.equal((await antigravitySession.session.page(source)).messages[0].text, 'Live AGY conversation');

  await writeSidecar({ conversation_id: '', cycle_mode: undefined, agent_state: 'authenticating',
    transcript_path: undefined, model: null, tool_confirmation_pending: false });
  assert.deepEqual((await readAntigravitySidecar(agent, env)).status.permission,
    { id: 'default', mode: 'default', labelKey: 'permission_manual' });
  assert.equal(await antigravitySession.session.discover(agent, env), null);

  for (const mismatch of [{ pane: '%28' }, { pid: identity.pid + 1 }, { product: 'unrelated' },
    { started_at_ticks: identity.started_at_ticks - 1 }, { started_at_ticks: undefined }]) {
    await writeSidecar(mismatch);
    assert.equal(await readAntigravitySidecar(agent, env), null);
  }
  const staleProcess = { ...identity, started_at_ticks: identity.started_at_ticks - 1 };
  await writeSidecar(staleProcess);
  assert.equal(await readAntigravitySidecar({ ...agent, process: staleProcess }, env), null);

  const unrelated = await transcript(join(profile, 'unrelated', 'brain', other,
    '.system_generated', 'logs', 'transcript.jsonl'), []);
  await writeSidecar({ transcript_path: unrelated });
  assert.equal(await antigravitySession.session.discover(agent, env), null);
  const redirectedSidecar = join(profile, 'untrusted-sidecar.json');
  await writeFile(redirectedSidecar, JSON.stringify(payload));
  await unlink(sidecar);
  await symlink(redirectedSidecar, sidecar);
  assert.equal(await readAntigravitySidecar(agent, env), null);
});


test('binds a directly started Linux AGY to its exclusive presence lock', { skip: process.platform !== 'linux' }, async (t) => {
  const home = await fixtureRoot(t);
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(home, 'state'), LC_ALL: 'C', TZ: 'UTC' };
  const cli = join(home, '.gemini', 'antigravity-cli');
  const presence = join(cli, 'presence');
  await mkdir(presence, { recursive: true });
  const path = (thread) => join(cli, 'brain', thread, '.system_generated', 'logs', 'transcript.jsonl');
  const filename = await transcript(path(primary), [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Hi</USER_REQUEST>' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Hello!' },
  ]);
  await transcript(path(other), [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Other conversation' },
  ]);
  const lock = (thread) => join(presence, thread + '.lock');
  const identity = await fixtureProcess(t, env, [lock(primary)]);
  const agent = { kind: 'antigravity', process: identity, target: { pane_id: '%9' } };
  const source = await antigravitySession.session.discover(agent, env);
  assert.deepEqual(source, { id: primary, filename, format: 'antigravity' });
  const direct = { kind: 'antigravity', pane: { pane: '%9' } };
  assert.equal(await LocalNode.prototype.withNativeAntigravityInput.call({
    env, agentProcesses: new WeakMap([[direct, identity]]), agentHistories: new WeakMap([[direct, source]]),
  }, direct, () => 'direct terminal operation'), 'direct terminal operation');
  const messages = (await antigravitySession.session.page(source)).messages;
  assert.deepEqual(messages.map(({ role, text }) => [role, text]), [['user', 'Hi'], ['assistant', 'Hello!']]);

  const unbound = await fixtureProcess(t, env);
  assert.equal(await antigravitySession.session.discover({ ...agent, process: unbound }, env), null);
  const conflict = await fixtureProcess(t, env, [lock(other), lock('b77451e9-c771-46d7-ae98-5877b9c422a0')]);
  assert.equal(await antigravitySession.session.discover({ ...agent, process: conflict }, env), null);
  assert.equal(await antigravitySession.session.discover({
    ...agent, process: { ...identity, started_at_ticks: identity.started_at_ticks - 1 },
  }, env), null);

  const entry = { kind: 'antigravity', pane: { pane: '%9' } };
  const live = agy();
  live.text = live.text.replace('Gemini 4 Hydrogen', 'auto · Gemini 4 Neon');
  const node = { env, agentProcesses: new WeakMap([[entry, identity]]) };
  assert.deepEqual(await antigravitySession.controls.observe(node, entry, true, live), {
    model: 'Gemini 4 Neon', effort: 'high', permission: autoPermission, modelWritable: true, permissionWritable: true,
    modelScope: 'native-default', settingsReady: true, inputReady: true,
  });
});

test('a managed AGY cannot use the direct terminal write path when its recorder is unavailable', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const home = await fixtureRoot(t);
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(home, 'state'), LC_ALL: 'C', TZ: 'UTC' };
  const state = join(env.XDG_STATE_HOME, 'tmux-agent-workbench');
  const directory = join(state, 'agy-live');
  await mkdir(directory, { recursive: true });
  const cli = join(home, '.gemini', 'antigravity-cli');
  const presence = join(cli, 'presence');
  await mkdir(presence, { recursive: true });
  const filename = await transcript(join(cli, 'brain', primary, '.system_generated', 'logs', 'transcript.jsonl'), []);
  const settings = JSON.stringify({ statusLine: { command: "exec 'node' '" + join(directory, 'status.mjs') + "' antigravity managed" } });
  const identity = await fixtureProcess(t, env, [join(presence, primary + '.lock')], ['--settings', settings]);
  const pane = '%13';
  const agent = { kind: 'antigravity', process: identity, target: { pane_id: pane } };
  const source = await antigravitySession.session.discover(agent, env);
  assert.deepEqual(source, { id: primary, filename, format: 'antigravity' });
  const entry = { kind: 'antigravity', pane: { pane } };
  const node = { env, agentProcesses: new WeakMap([[entry, identity]]), agentHistories: new WeakMap([[entry, source]]) };
  const write = LocalNode.prototype.withNativeAntigravityInput.bind(node, entry);
  const input = t.mock.fn(() => 'web input');
  const marker = join(directory, identity.pid + '.json');
  const stat = await readFile('/proc/' + identity.pid + '/stat', 'utf8');
  const procStart = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
  const payload = { ...identity, pane, product: 'antigravity', managed: true, proc_start_ticks: procStart,
    conversation_id: primary, cycle_mode: 'default' };
  await assert.rejects(write(input), { code: 'agent_composer_unavailable' });
  await writeFile(marker, '{broken');
  await assert.rejects(write(input), { code: 'agent_composer_unavailable' });
  await writeFile(marker, JSON.stringify({ ...payload, tool_confirmation_pending: true }));
  await assert.rejects(write(input), { code: 'agy_terminal_approval' });
  await writeFile(marker, JSON.stringify({ ...payload, resume_expected: other }));
  await assert.rejects(write(input), { code: 'agy_resume_mismatch' });
  assert.equal(input.mock.callCount(), 0);

  await writeFile(marker, JSON.stringify(payload));
  const lockedIdentity = { ...identity, proc_start_ticks: procStart };
  await withAntigravityInput(state, lockedIdentity, async () => {
    await assert.rejects(write(input), /Antigravity input is already in use/);
    assert.equal(input.mock.callCount(), 0);
  });
  assert.equal(await write(input), 'web input');
});

test('a managed AGY readback accepts an alias of the process working directory', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await fixtureRoot(t);
  const directory = join(root, 'workspace');
  const alias = join(root, 'alias');
  await mkdir(directory);
  await symlink(directory, alias);
  const agy = join(root, 'agy');
  await copyFile('/bin/sh', agy);
  const child = spawn(agy, ['-c', 'printf ready; read input'], { cwd: directory, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.stdin.end();
    await exited;
  });
  const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(3000) });
  assert.equal(String(ready), 'ready');
  const stat = await readFile(`/proc/${child.pid}/stat`, 'utf8');
  const procStart = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
  const observedStart = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], {
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8',
  });
  const startedAt = Date.parse(observedStart.trim() + ' UTC') / 1000;
  const pane = '%7';
  const state = join(root, 'state');
  const marker = join(state, 'agy-live', `${child.pid}.json`);
  await mkdir(dirname(marker), { recursive: true });
  await writeFile(marker, JSON.stringify({ product: 'antigravity', managed: true,
    pid: child.pid, started_at_ticks: startedAt, proc_start_ticks: procStart, pane, cycle_mode: 'auto' }));

  const request = { state, pid: child.pid, pane, procStart, socket: join(root, 'tmux.sock') };
  const direct = await readNativeAntigravity({ ...request, cwd: directory });
  assert.equal(direct?.permission, 'auto');
  assert.deepEqual(await readNativeAntigravity({ ...request, cwd: alias }), direct);
  await unlink(alias);
  await symlink(state, alias);
  assert.equal(await readNativeAntigravity({ ...request, cwd: alias }), null);
});

test('Web recognizes a finished native review only on the verified empty composer', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await fixtureRoot(t);
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: join(root, 'state'), LC_ALL: 'C', TZ: 'UTC' };
  const identity = await fixtureProcess(t, env);
  const state = join(env.XDG_STATE_HOME, 'tmux-agent-workbench');
  const pane = '%18';
  const marker = join(state, 'agy-live', identity.pid + '.json');
  const stat = await readFile('/proc/' + identity.pid + '/stat', 'utf8');
  const procStart = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
  const entry = { kind: 'antigravity', state: 'idle', thread: primary, pane: { pane } };
  const node = { env, agentProcesses: new WeakMap([[entry, identity]]), agentHistories: new WeakMap(), agentScreen: async () => visible };
  await mkdir(dirname(marker), { recursive: true });
  const record = { ...identity, proc_start_ticks: procStart, managed: true, pane, product: 'antigravity',
    conversation_id: primary, agent_state: 'reviewing', model: { id: 'gemini-helium' }, cycle_mode: 'auto' };
  const aged = new Date(Date.now() - 60_000);
  const set = async (fields = {}, age = true) => {
    await writeFile(marker, JSON.stringify({ ...record, ...fields }));
    if (age) await utimes(marker, aged, aged);
  };
  const idle = { ...agy(), cursorVisible: true };
  let visible = idle;
  const ready = async () => (await antigravitySession.controls.observe(node, entry, true, visible)).inputReady;
  const send = () => LocalNode.prototype.withNativeAntigravityInput.call(node, entry, (_status, _verify, reviewEnded) => reviewEnded,
    { allowFinishedReview: true });
  await set({}, false);
  assert.equal(await ready(), false);
  await assert.rejects(send(), { code: 'agent_composer_unavailable' });
  await set();
  assert.equal(await ready(), true);
  assert.equal(await send(), true);
  visible = { ...agy('> preserved draft', 2), cursorVisible: true };
  assert.equal(await ready(), false);
  await assert.rejects(send(), { code: 'agent_composer_unavailable' });
  visible = idle;
  for (const fields of [{ agent_state: 'working' }, { conversation_id: other }, { resume_permission_ready: false }]) {
    await set(fields);
    assert.equal(await ready(), false);
    await assert.rejects(send());
  }
  await set({ tool_confirmation_pending: true });
  assert.equal(await ready(), false);
  await assert.rejects(send(), { code: 'agy_terminal_approval' });
});

test('the roster distinguishes a verified native approval from Checking and keeps its queue off the terminal',
  { skip: process.platform !== 'linux' }, async (t) => {
    const root = await fixtureRoot(t);
    const env = { ...process.env, HOME: root, XDG_STATE_HOME: join(root, 'state'), LC_ALL: 'C', TZ: 'UTC' };
    const identity = await fixtureProcess(t, env);
    const stat = await readFile('/proc/' + identity.pid + '/stat', 'utf8');
    identity.proc_start_ticks = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
    const pane = { key: `100.200.18.${identity.pid}`, pane: '%18', session: '$1', window: '@2', inMode: false };
    const node = new LocalNode({ socket: join(root, 'test.sock') });
    t.after(() => node.close());
    node.env = env;
    node.panes = async () => [pane];
    node.tmux = async () => '';
    node.supportsSubdirectionCreation = node.supportsAgentMove = node.supportsGroupClose =
      node.supportsConfirmationSkip = node.supportsExecutorHandoff = async () => false;
    node.confirmationCounts = async () => null;
    node.coreCapabilities = { supports: async () => false, supportStatus: async () => false };
    const agent = { instance_id: 'native-agy', kind: 'antigravity', display_state: 'unknown', process: identity,
      target: { pane_id: pane.pane, session_id: pane.session, window_id: pane.window } };
    node.snapshot = async () => ({ agents: [agent], sidebar: { pinnedAgents: [{
      agent: agent.instance_id, pane: pane.pane, session: pane.session, window: pane.window, state: 'unknown',
    }] } });
    const filename = await transcript(join(root, '.gemini', 'antigravity-cli', 'brain', primary,
      '.system_generated', 'logs', 'transcript.jsonl'), []);
    const marker = join(env.XDG_STATE_HOME, 'tmux-agent-workbench', 'agy-live', identity.pid + '.json');
    await mkdir(dirname(marker), { recursive: true });
    const record = { ...identity, pane: pane.pane, product: 'antigravity', managed: true, conversation_id: primary,
      transcript_path: filename, agent_state: 'tool_use', tool_confirmation_pending: true };
    const write = (fields) => writeFile(marker, JSON.stringify({ ...record, ...fields }));
    const states = ({ agents, pinnedAgents }) => [agents[0], pinnedAgents[0]].map(({ state, blockedReason }) => [state, blockedReason]);
    await write({});
    const approval = await node.catalog(true);
    assert.deepEqual(states(approval), Array(2).fill(['blocked', 'agy_terminal_approval']));
    assert.equal(approval.agents[0].chatFeatures.queueWhenIdle, true);
    assert.equal(approval.agents[0].chatFeatures.queueFenced, true);
    const noInput = () => assert.fail('A tool approval must never be answered by queued chat text.');
    node.antigravityQueue.close();
    node.antigravityQueue = new AntigravityQueue(join(root, 'queue'), noInput);
    node.deliverLocalSessionPrompt = noInput;
    assert.deepEqual(await node.advanceAntigravityQueue({ agent: agent.instance_id, thread: primary, pane: pane.key, identity,
      source: { filename } }, noInput, noInput), { issue: 'approval' });
    const first = '8ba1e83b-d047-4b21-8b18-885c23a07443';
    const second = 'fb204908-850a-4abe-9818-9d2dab6c72ef';
    const prompt = { agent: agent.instance_id, thread: primary, pane: pane.key, text: 'Saved for the terminal' };
    await assert.rejects(node.queueAntigravityPrompt({ ...prompt, requestId: first, defer: 'antigravity-held' }), { code: 'agy_queue_unavailable' });

    await write({ agent_state: 'working', tool_confirmation_pending: false });
    assert.deepEqual(states(await node.catalog(true)), Array(2).fill(['unknown', undefined]));
    await assert.rejects(node.queueAntigravityPrompt({ ...prompt, requestId: second, defer: 'antigravity-fenced' }), { code: 'agy_queue_unavailable' });
    await write({ proc_start_ticks: identity.proc_start_ticks + 1 });
    assert.deepEqual(states(await node.catalog(true)), Array(2).fill(['unknown', undefined]));
    await write({ agent_state: 'idle', tool_confirmation_pending: false });
    agent.display_state = 'working';
    let current = agy('> local draft', 13);
    node.agentScreen = async () => ({ ...current, cursorVisible: true });
    assert.equal((await node.catalog(true)).agents[0].state, 'working');
    current = agy('>', 2, '  ▸ 📎 1 media attached');
    assert.equal((await node.catalog(true)).agents[0].state, 'working');
    current = agy();
    assert.deepEqual(states(await node.catalog(true)), Array(2).fill(['idle', undefined]));
    await write({ agent_state: 'working', tool_confirmation_pending: false });
    assert.equal((await node.catalog(true)).agents[0].state, 'working');
    await write({ agent_state: 'idle', tool_confirmation_pending: false });
    agent.display_state = 'idle';
    assert.equal((await node.catalog(true)).agents[0].state, 'idle');
    await node.antigravityQueue.poll();
    assert.deepEqual(node.antigravityQueue.items(primary), []);
  });

test('recovers the 1.5.29 CLI transcript and proves a resumed Workbench thread before exposing it', { skip: process.platform !== 'linux' }, async (t) => {
  const profile = await fixtureRoot(t);
  const env = { ...process.env, HOME: profile, XDG_STATE_HOME: join(profile, 'state'), LC_ALL: 'C', TZ: 'UTC' };
  const identity = await fixtureProcess(t, env);
  const agent = { kind: 'antigravity', process: identity, target: { pane_id: '%27' } };
  const suffix = join('brain', other, '.system_generated', 'logs', 'transcript.jsonl');
  const longPrompt = 'x'.repeat(32_001) + ' end';
  const actual = await transcript(join(profile, '.gemini', 'antigravity-cli', suffix), [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: '<USER_REQUEST>Read test.txt</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: 'test.txt' } }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: 'result' },
    { step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: '<USER_REQUEST>' + longPrompt + '</USER_REQUEST>' },
  ]);
  const marker = join(env.XDG_STATE_HOME, 'tmux-agent-workbench', 'agy-live', identity.pid + '.json');
  await mkdir(dirname(marker), { recursive: true });
  const stat = await readFile('/proc/' + identity.pid + '/stat', 'utf8');
  const procStart = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
  const payload = { ...identity, pane: '%27', product: 'antigravity', managed: true, proc_start_ticks: procStart, version: '1.5.29',
    conversation_id: other, transcript_path: join(profile, '.gemini', 'antigravity', suffix), resume_expected: other, workbench_id: primary };
  await writeFile(marker, JSON.stringify(payload));
  const source = await antigravitySession.session.discover(agent, env);
  assert.deepEqual(source, { id: primary, providerId: other, filename: actual, format: 'antigravity', nativeManaged: true });
  assert.deepEqual(await antigravityUserReceipt(source, 'Read test.txt'), { thread: primary, ordinal: 1 });
  assert.equal(await antigravityUserReceipt(source, 'Read test'), null);
  assert.deepEqual(await antigravityUserReceipt(source, longPrompt), { thread: primary, ordinal: 4 });
  assert.equal((await readAntigravityHistory(source)).messages.at(-1).text.length, 32_000);
  assert.deepEqual((await readAntigravityHistory(source)).messages[1].tools,
    [{ id: 33, name: 'read_file', state: 'unconfirmed', invocation: '{"Path":"test.txt"}' }]);
  const prefix = 'Carry out this handoff for the task';
  const handoff = prefix + ' </USER_REQUEST> and its <USER_REQUEST> follow-up.';
  await transcript(actual, [{
    step_index: 4, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
    content: '<USER_REQUEST>\n' + handoff + '\n</USER_REQUEST>\nExtra CLI context',
  }]);
  assert.deepEqual(await antigravityUserReceipt(source, handoff), { thread: primary, ordinal: 5 });
  assert.equal(await antigravityUserReceipt(source, prefix), null);
  assert.equal(await antigravityUserReceipt(source, handoff.slice(0, -1)), null);
  assert.equal((await readAntigravityHistory(source)).messages[0].text, handoff);
  await writeFile(marker, JSON.stringify({ ...payload, resume_permission_ready: false }));
  assert.equal((await readAntigravitySidecar(agent, env)).status.inputReady, false);
  assert.equal((await readAntigravitySidecar(agent, env)).resumePermissionPending, true);
  for (const fields of [{ version: '1.5.30' }, { resume_expected: primary }, { proc_start_ticks: procStart - 1 }]) {
    await writeFile(marker, JSON.stringify({ ...payload, ...fields }));
    assert.equal(await antigravitySession.session.discover(agent, env), null);
  }
});

test('native AGY requires a media receipt immediately above an otherwise empty composer', () => {
  const media = '  ▸ 📎 1 media attached (file, 165 KB, image/jpeg)  (ctrl+o to expand)';
  assert.equal(antigravitySession.features.images, true);
  assert.equal(antigravitySession.imageCount(agy('>', 2, media)), 1);
  assert.equal(antigravitySession.imageCount(agy('>', 2, '  ▸ 📎 2 media attached  (ctrl+o to expand)')), 2);
  assert.equal(antigravitySession.imageCount(agy('>', 2, 'Earlier: ' + media)), 0);
  assert.equal(antigravitySession.read(agy('>', 2, media)), 'draft');
  assert.equal(antigravitySession.read(agy('>', 2, '  (ctrl+o to collapse)')), 'draft');
  assert.equal(antigravitySession.imageCount(agy('> my draft', 10, media)), -1);
  assert.equal(antigravitySession.imageCount(agy('> /tmp/image.jpg', 2)), -1);
});

test('native AGY verifies each image before submitting and protects local media drafts', async (t) => {
  const node = new LocalNode({ socket: join(tmpdir(), 'agy-fixture.sock') });
  t.after(() => node.close());
  const agent = { id: 'fixture', kind: 'antigravity', state: 'idle', conversation: 'terminal', pane: { key: 'fixture' } };
  node.chatAgent = async () => agent;
  let attached = 0;
  const submitted = [];
  node.agentScreen = async () => agy('>', 2, attached ? '  ▸ 📎 ' + attached + ' media attached' : '');
  node.paste = async (_pane, bytes, options) => {
    await options.check();
    if (options.submit) submitted.push([bytes.toString(), attached]);
    else {
      assert.ok(options.bracketed);
      assert.equal((await readFile(bytes.toString()))[0], 137);
      attached++;
    }
  };
  const image = { bytes: Buffer.from([137]), mime: 'image/png' };
  await node.deliverTerminalPrompt(agent, { text: 'read', images: [image, image] });
  assert.deepEqual(submitted, [['read', 2]]);
  await assert.rejects(node.deliverTerminalPrompt(agent, { text: 'next', images: [] }), { code: 'agent_terminal_draft' });
  assert.equal(submitted.length, 1);
});

test('native AGY reads uploaded images from the verified conversation after reload', async (t) => {
  const root = await fixtureRoot(t);
  const base = join(root, 'brain', primary);
  const filename = join(base, '.system_generated/logs/transcript.jsonl');
  const dir = join(base, '.user_uploaded');
  await mkdir(dir, { recursive: true });
  const name = 'uploaded_media_123.jpg';
  const bytes = Buffer.from([255, 216, 255, 0, 1]);
  await writeFile(join(dir, name), bytes);
  const metadata = (id, file) => '<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- /alias/brain/'
    + id + '/.user_uploaded/' + file + '\n</ADDITIONAL_METADATA>';
  const record = (step_index, prompt, meta) => ({ step_index, source: 'USER_EXPLICIT', type: 'USER_INPUT',
    status: 'DONE', created_at: time, content: '<USER_REQUEST>\n' + prompt + '\n</USER_REQUEST>\n' + meta });
  await transcript(filename, [record(0, 'caption', metadata(primary, name)), record(1, '', metadata(primary, name)),
    record(2, metadata(primary, name), ''), record(3, 'other thread', metadata(other, name)),
    record(4, 'other file', metadata(primary, 'private.jpg'))]);
  const source = { format: 'antigravity', id: other, providerId: primary, filename };
  const { messages } = await readAntigravityHistory(source);
  assert.deepEqual(messages.map((m) => m.images || 0), [1, 1, 0, 0, 0]);
  assert.equal(messages[1].text, '');
  assert.deepEqual(await readAntigravityImage(source, 1, 0), { mime: 'image/jpeg', content: bytes.toString('base64') });
  for (const id of [3, 4, 5]) await assert.rejects(readAntigravityImage(source, id, 0), { status: 404 });
  await unlink(join(dir, name));
  await symlink(filename, join(dir, name));
  await assert.rejects(readAntigravityImage(source, 1, 0), { status: 404 });
});
