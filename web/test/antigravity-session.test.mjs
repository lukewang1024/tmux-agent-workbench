import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { antigravitySession, readAntigravityHistory, readAntigravitySidecar, readAntigravityStatus,
  readAntigravityTurn } from '../antigravity-session.mjs';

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
  const blocked = agy('>', 2, '⎿ Eligibility check failed: not eligible');
  assert.equal(antigravitySession.read(blocked), null);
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

async function fixtureRoot(t) {
  const temporary = await mkdtemp(join(tmpdir(), 'workbench-google-history-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  return realpath(temporary);
}

async function fixtureProcess(t, env, locks = []) {
  const run = [process.execPath, '-e', "console.log('ready'); setInterval(() => {}, 1000)"];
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
  assert.deepEqual(await antigravitySession.controls.observe(node, entry), { ...status, settingsReady: false });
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
    modelScope: 'native-default', settingsReady: true,
  });
});
