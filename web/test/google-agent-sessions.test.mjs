import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  activeGoogleSessions, antigravitySession, geminiSession, googleSessionAdapter, googleSessionFormat,
  readAntigravitySidecar, readAntigravityStatus, readGoogleSession, readGoogleSessionImage,
} from '../google-agent-sessions.mjs';
import { workbenchState } from '../state.mjs';

const primary = 'e8796a76-5cec-4a25-86b6-fc01d7ed3f90';
const other = 'e8796a76-29b4-4b59-8f24-e061eae49e09';
const time = '2026-12-03T16:16:40.058Z';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2h0AAAAASUVORK5CYII=';
const rule = '─'.repeat(98);
const modes = ['Shift+Tab to accept edits', 'auto-accept edits Shift+Tab to plan',
  'plan Shift+Tab to manual', 'YOLO Ctrl+Y'];
const screen = (rows, cursor, x) => ({ text: rows.join('\n'), cursor, x, bracketed: true });

// Gemini CLI 0.51.0, reduced from tmux capture-pane -pe. The reverse
// character is the native cursor overlay, including on the editor hint.
function gemini({ input = ' > \x1b[7m \x1b[0m Type your message or @path/to/file', x = 3, mode = modes[0],
  model = 'Auto', suggestions = [], above = '? for shortcuts' } = {}) {
  const inputRows = input.split('\n');
  return screen([above, rule, ' ' + mode, rule, ...inputRows, rule, ...suggestions,
    ' workspace (/directory)                sandbox                 /model',
    ' /probe/project                       no sandbox              ' + model], 3 + inputRows.length, x);
}

function modelPicker(items, selected, remember = false) {
  const rows = items.map((label, index) => '│ ' + (index === selected ? '●' : ' ') + ' '
    + (index + 1) + '. ' + label + ' │');
  return screen(['╭' + rule + '╮', '│ \x1b[1mSelect Model\x1b[0m │', ...rows,
    '│ Remember model for future sessions: ' + remember + ' (Press Tab to toggle) │',
    '│ (Press Esc to close) │', '╰' + rule + '╯'], rows.length + 3, 0);
}

function agy(input = '>', x = 2, above = '') {
  return screen([above, rule, input, rule, '? for shortcuts     Gemini 4 Hydrogen · high'], 2, x);
}

test('recognizes the focused Gemini composer and distinguishes drafts and other screens', () => {
  assert.equal(geminiSession.read(gemini()), 'placeholder');
  assert.equal(geminiSession.read(gemini({ input: ' > ' })), 'empty');
  assert.equal(geminiSession.read(gemini({ input: ' > local draft', x: 14 })), 'draft');
  assert.equal(geminiSession.read(gemini({ input: ' > first\n   second', x: 9 })), 'draft');
  assert.equal(geminiSession.read(gemini({ x: 10 })), 'draft');
  assert.equal(geminiSession.read(gemini({ above: '✶ Working (esc to cancel, 2s)' })), null);
  assert.equal(geminiSession.read({ ...gemini(), cursor: 6 }), null);
  assert.equal(geminiSession.read(gemini({ suggestions: ['│ Do you want to allow this read? │'] })), null);
  assert.equal(geminiSession.read(modelPicker(['Auto', 'Manual'], 0)), null);
});

test('verifies Gemini native image drafts and the exact /model completion', () => {
  const images = ' > [Image 1.png] [Image 2.png]';
  assert.equal(geminiSession.imageCount(gemini({ input: images, x: images.length + 1 })), 2);
  assert.equal(geminiSession.imageCount(gemini({ input: images, x: 3 })), null);
  const draft = images + ' original text';
  assert.equal(geminiSession.imageCount(gemini({ input: draft, x: draft.length + 1 })), null);
  const path = ' > /outside/cat.png';
  assert.equal(geminiSession.imageCount(gemini({ input: path, x: path.length + 1 })), null);
  const command = { input: ' > /model', x: 9 };
  const suggested = gemini({ ...command, suggestions: [' model   Manage model configuration'] });
  assert.equal(geminiSession.commandDraft(suggested, '/model'), true);
  assert.equal(geminiSession.slash(suggested, '/model'), true);
  assert.equal(geminiSession.slash(gemini(command), '/model'), false);
  assert.equal(geminiSession.slash(gemini({ ...command, suggestions: [' models   Manage model configuration'] }), '/model'), false);
  assert.equal(geminiSession.slash({ ...suggested, x: 3 }, '/model'), false);
});

test('uses Gemini approval state and verifies each safe native transition', async () => {
  const options = geminiSession.permissions.options();
  assert.deepEqual(options.map(({ id }) => id), ['default', 'auto_edit', 'plan']);
  assert.equal(geminiSession.permissions.read(gemini({ mode: modes[3] })).id, 'yolo');
  assert.deepEqual(geminiSession.permissions.options(geminiSession.permissions.read(gemini({ mode: modes[3] }))), []);
  assert.equal(geminiSession.permissions.read(gemini({ mode: 'auto' })), undefined);
  let current = 0;
  const keys = [];
  const frame = () => gemini({ mode: modes[current] });
  const menu = {
    wait: async (read) => {
      const value = read(frame());
      assert.ok(value, 'expected native state');
      return value;
    },
    press: async (key, expected) => {
      assert.ok(expected(frame()));
      keys.push(key);
      if (key === 'BTab') current = (current + 1) % 3;
    },
  };
  await geminiSession.permissions.change(menu, options[2]);
  assert.deepEqual(keys, ['End', 'BTab', 'BTab']);
  assert.equal(current, 2);
  current = 3;
  await assert.rejects(geminiSession.permissions.change(menu, options[0]), { status: 409 });
  assert.equal(keys.length, 3);
});

test('model changes select the native session-only picker and confirm the live model', async () => {
  let state = modelPicker(['Auto', 'Manual (gemini-2.5-pro)'], 1);
  const choices = [];
  const menu = {
    open: async (command, read) => {
      assert.equal(command, '/model');
      const picker = read(state);
      assert.ok(picker);
      return picker;
    },
    follow: async (read) => assert.ok(read(state)),
    choose: async (read, match) => {
      const choice = read(state)?.find(match);
      assert.ok(choice);
      choices.push(choice.label);
      state = choice.label === 'Manual'
        ? modelPicker(['gemini-3.1-pro-preview', 'gemini-3-flash-preview', 'gemini-2.5-pro'], 0)
        : gemini({ model: choice.label });
    },
    wait: async (read) => assert.ok(read(state)),
  };
  await geminiSession.controls.changeModel(menu, { id: 'gemini-3-flash-preview', label: 'gemini-3-flash-preview' });
  assert.deepEqual(choices, ['Manual', 'gemini-3-flash-preview']);
  assert.equal(geminiSession.controls.read(state).model, 'gemini-3-flash-preview');
  state = modelPicker(['Auto', 'Manual'], 0, true);
  await assert.rejects(geminiSession.controls.changeModel(menu, { id: 'auto' }), { status: 409 });
  assert.equal(choices.length, 2);
  assert.deepEqual(geminiSession.readStatus(gemini()), {
    model: 'auto', permission: { id: 'default', mode: 'default', labelKey: 'permission_manual' },
  });
  assert.equal(geminiSession.features.speed, undefined);
});

test('recognizes AGY aliases, the native composer and the eligibility boundary', () => {
  assert.equal(googleSessionFormat('agy'), 'antigravity');
  assert.equal(googleSessionFormat('antigravity'), 'antigravity');
  assert.equal(googleSessionFormat('gemini'), 'gemini');
  assert.equal(googleSessionFormat('claude'), null);
  assert.equal(antigravitySession.read(agy()), 'empty');
  assert.equal(antigravitySession.read(agy('> local draft', 13)), 'draft');
  assert.equal(antigravitySession.read(agy('>', 2, '⎿ Eligibility check failed: not eligible')), null);
  assert.equal(antigravitySession.read(screen([
    'Accessing workspace:', '/probe/project', 'Do you trust the contents of this project?',
    '> Yes, I trust this folder', '  No, exit', '  ↑/↓ Navigate · enter Confirm',
  ], 3, 2)), null);
  assert.deepEqual(antigravitySession.controls.read(agy()), { model: 'Gemini 4 Hydrogen', effort: 'high' });
  assert.deepEqual(readAntigravityStatus({
    conversation_id: primary, model: { id: 'Gemini 4 Hydrogen', effort: 'high' }, cycle_mode: 'plan',
  }), { id: primary, model: 'Gemini 4 Hydrogen', effort: 'high', permission: 'plan' });
  assert.deepEqual(readAntigravityStatus({ model: { id: 'bad\nmodel', effort: 'fast' }, cycle_mode: 'fast' }), {});
  assert.deepEqual(antigravitySession.operations, {});
});

async function fixtureRoot(t) {
  const temporary = await mkdtemp(join(tmpdir(), 'workbench-google-history-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  return realpath(temporary);
}

async function fixtureProcess(t, env) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env, stdio: 'ignore' });
  await once(child, 'spawn');
  t.after(async () => {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  });
  const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], { env, encoding: 'utf8' });
  return { pid: child.pid, started_at_ticks: Date.parse(started.trim() + ' UTC') / 1000 };
}

async function transcript(filename, records, partial = '') {
  await mkdir(dirname(filename), { recursive: true });
  await writeFile(filename, records.map((record) => JSON.stringify(record) + '\n').join('') + partial);
  return filename;
}

const geminiMetadata = (id = primary) => ({ sessionId: id, projectHash: 'local-project-hash',
  startTime: time, lastUpdated: time, kind: 'main' });

test('replays Gemini CLI JSONL updates, reads its saved PNG and hides staged image paths', async (t) => {
  const root = await fixtureRoot(t);
  const staged = '@' + join(workbenchState, 'web-images', 'upload-Aj3bEI', '1.png');
  const filename = await transcript(join(root, 'session-2026-12-03T16-18-e8796a76.jsonl'), [
    geminiMetadata(),
    { $set: { messages: [{ id: 'd04923d38bb0f6017037e74183378ef4', timestamp: time, type: 'user',
      content: [{ text: '<session_context>\nThis is the Gemini CLI.\n</session_context>' }] }] } },
    { id: '885f929b-7377-4a80-8afe-ee661193a375', timestamp: time, type: 'user',
      content: [{ text: staged + ' Image fixture' }, { text: '\n--- Content from referenced files ---' },
        { inlineData: { data: png, mimeType: 'image/png' } },
        { inlineData: { data: png, mimeType: 'image/gif' } },
        { text: '\n--- End of content ---' }],
      displayContent: [{ text: staged + ' Image fixture' }] },
    { $set: { lastUpdated: time } },
    { id: '81cb77e7-0a4a-489f-b9a1-11381a5f822d', timestamp: time, type: 'gemini', content: 'Workbench fixture reply.' },
    { id: '81cb77e7-0a4a-489f-b9a1-11381a5f822d', timestamp: time, type: 'gemini',
      content: 'Workbench fixture reply.', thoughts: [{ description: 'private thought' }],
      tokens: { input: 2, output: 4 }, model: 'gemini-2.5-pro' },
    { id: 'discarded', timestamp: time, type: 'user', content: 'rewound text' },
    { $rewindTo: 'discarded' },
    { id: 'notice', timestamp: time, type: 'info', content: 'internal update notice' },
    { id: 'replacement', timestamp: time, type: 'user', content: [{ text: 'Next prompt' }] },
    { id: 'mode-change', timestamp: time, type: 'user',
      content: [{ text: 'User has manually exited Plan Mode. Switching to Default mode (edits will require confirmation).' }] },
  ], '{"id":"still-being-written","type":"user","content":"incomplete"}');
  const source = { format: 'gemini', id: primary, filename };
  const first = await readGoogleSession(source, { limit: 2 });
  assert.deepEqual(first, { messages: [
    { id: 3, role: 'assistant', text: 'Workbench fixture reply.', time },
    { id: 6, role: 'user', text: 'Next prompt', time },
  ], before: 3 });
  assert.deepEqual(await readGoogleSession(source, { before: first.before }), {
    messages: [{ id: 2, role: 'user', text: 'Image fixture', time, images: 1 }], before: null,
  });
  assert.deepEqual(await readGoogleSessionImage(source, 2, 0), { mime: 'image/png', content: png });
  await assert.rejects(readGoogleSessionImage(source, 2, 1), { status: 404 });
  await assert.rejects(readGoogleSession({ ...source, id: other }), { status: 409 });
});

test('supports legacy Gemini JSON and rejects a transcript whose delta changes the native ID', async (t) => {
  const root = await fixtureRoot(t);
  const filename = join(root, 'session-2026-12-03T16-18-e8796a76.json');
  await writeFile(filename, JSON.stringify({ ...geminiMetadata(), messages: [
    { id: 'one', timestamp: time, type: 'user', content: [{ text: 'A legacy prompt' }] },
    { id: 'two', timestamp: time, type: 'gemini', content: [{ text: 'A legacy reply' }] },
  ] }));
  const source = { format: 'gemini', id: primary, filename };
  assert.deepEqual((await readGoogleSession(source)).messages.map(({ text }) => text), ['A legacy prompt', 'A legacy reply']);
  assert.equal(await googleSessionAdapter.history.endOffset(source), undefined);
  const replaced = await transcript(filename + 'l', [geminiMetadata(), { $set: { sessionId: other } }]);
  await assert.rejects(readGoogleSession({ ...source, filename: replaced }), { status: 409 });
});

test('registry history exposes timestamps and stable Gemini offsets across rewind and snapshots', async (t) => {
  const root = await fixtureRoot(t);
  const first = { id: 'original', timestamp: time, type: 'user', content: [{ text: 'Original prompt' }] };
  const filename = await transcript(join(root, 'session-2026-12-03T16-18-e8796a76.jsonl'), [
    geminiMetadata(), first,
    { id: 'removed', timestamp: time, type: 'gemini', content: 'Reply to be removed' },
  ]);
  const source = { format: 'gemini', id: primary, filename };
  const { history } = googleSessionAdapter;
  assert.equal(await history.endOffset(source), 3);

  await appendFile(filename, JSON.stringify({ $rewindTo: 'removed' }) + '\n');
  assert.equal(await history.endOffset(source), 3);

  const next = { id: 'followup', timestamp: time, type: 'user', content: [{ text: 'Follow-up prompt' }] };
  await appendFile(filename, JSON.stringify({ $set: { messages: [first, next] } }) + '\n');
  assert.equal(await history.endOffset(source), 4);
  assert.deepEqual(await history.page(source), {
    messages: [
      { id: 1, role: 'user', text: 'Original prompt', timestamp: time },
      { id: 3, role: 'user', text: 'Follow-up prompt', timestamp: time },
    ],
    before: null,
  });
  assert.deepEqual(await history.page(source, 3), {
    messages: [{ id: 1, role: 'user', text: 'Original prompt', timestamp: time }], before: null,
  });
  assert.equal((await geminiSession.session.page(source)).messages[0].time, time);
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
  assert.equal(await googleSessionAdapter.history.endOffset(source), undefined);
  assert.deepEqual(await readGoogleSession(source), { messages: [
    { id: 1, role: 'user', text: 'Fixture prompt', time },
    { id: 3, role: 'assistant', text: 'Fixture reply', time },
  ], before: null });
  await assert.rejects(readGoogleSession({ ...source, id: other }), { status: 409 });
});

test('requires live process and exact native session identity even when files share cwd and UUID prefix', async (t) => {
  const profile = await fixtureRoot(t);
  const env = { ...process.env, HOME: profile, GEMINI_CLI_HOME: profile, LC_ALL: 'C', TZ: 'UTC' };
  const identity = await fixtureProcess(t, env);
  const chats = join(profile, '.gemini', 'tmp', 'same-workspace', 'chats');
  const filename = await transcript(join(chats, 'session-2026-12-03T16-18-e8796a76.jsonl'), [geminiMetadata()]);
  const neighboring = await transcript(join(chats, 'session-2026-12-03T16-19-e8796a76.jsonl'), [geminiMetadata(other)]);
  const agyPath = await transcript(join(profile, '.gemini', 'antigravity-cli', 'brain', primary,
    '.system_generated', 'logs', 'transcript.jsonl'), []);
  const link = join(profile, '.gemini', 'tmp', 'linked', 'chats', 'session-x-e8796a76.jsonl');
  await mkdir(dirname(link), { recursive: true });
  const outside = await transcript(join(profile, 'outside.jsonl'), [geminiMetadata()]);
  await symlink(outside, link);

  const agent = { instance_id: 'one', kind: 'gemini', process: identity, cwd: '/same/workspace' };
  assert.equal((await activeGoogleSessions([agent], env)).size, 0);
  const matched = await googleSessionAdapter.discover({ ...agent, hook_session_id: primary }, env);
  assert.equal(matched.filename, filename);
  const resumed = await activeGoogleSessions([{ ...agent, hook_session_id: other }], env);
  assert.equal(resumed.get('one').filename, neighboring);
  assert.equal((await activeGoogleSessions([{ ...agent, hook_session_id: other, hook_transcript_path: filename }], env)).size, 0);
  assert.equal((await activeGoogleSessions([{ ...agent, hook_session_id: primary, hook_transcript_path: link }], env)).size, 0);
  assert.equal((await activeGoogleSessions([{ ...agent, hook_session_id: primary,
    process: { ...identity, started_at_ticks: identity.started_at_ticks - 1 } }], env)).size, 0);
  const agyMatch = await activeGoogleSessions([{ ...agent, kind: 'agy', hook_session_id: primary }], env);
  assert.equal(agyMatch.get('one').filename, agyPath);
  const duplicate = await transcript(join(chats, 'session-2026-12-03T16-20-e8796a76.jsonl'), [geminiMetadata()]);
  assert.equal((await activeGoogleSessions([{ ...agent, hook_session_id: primary }], env)).size, 0);
  assert.equal((await activeGoogleSessions([{ ...agent, hook_session_id: primary, hook_transcript_path: duplicate }], env))
    .get('one').filename, duplicate);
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
    permission: { id: 'plan', mode: 'plan', labelKey: 'permission_plan' }, inputReady: false,
    modelWritable: false, permissionWritable: false };
  assert.deepEqual(await readAntigravitySidecar(agent, env), { id: other, transcriptPath: filename, status });
  const entry = { kind: 'antigravity', pane: { pane: '%27' } };
  const node = { env, agentProcesses: new WeakMap([[entry, identity]]) };
  assert.deepEqual(await antigravitySession.controls.observe(node, entry), status);
  const source = await antigravitySession.session.discover(agent, env);
  assert.deepEqual(source, { id: other, filename, format: 'antigravity' });
  assert.equal((await googleSessionAdapter.history.page(source)).messages[0].text, 'Live AGY conversation');

  await writeSidecar({ conversation_id: '', cycle_mode: undefined, agent_state: 'authenticating',
    transcript_path: undefined, model: null, tool_confirmation_pending: false });
  assert.deepEqual((await readAntigravitySidecar(agent, env)).status.permission,
    { id: 'default', mode: 'default', labelKey: 'permission_manual' });
  assert.equal(await antigravitySession.session.discover(agent, env), null);

  for (const mismatch of [{ pane: '%28' }, { pid: identity.pid + 1 }, { product: 'gemini' },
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
