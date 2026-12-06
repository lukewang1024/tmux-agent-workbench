import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { antigravitySession, readAntigravityHistory, readAntigravitySidecar, readAntigravityStatus } from '../antigravity-session.mjs';

const primary = 'e8796a76-5cec-4a25-86b6-fc01d7ed3f90';
const other = 'e8796a76-29b4-4b59-8f24-e061eae49e09';
const time = '2026-12-03T16:16:40.058Z';
const rule = '─'.repeat(98);
const screen = (rows, cursor, x) => ({ text: rows.join('\n'), cursor, x, bracketed: true });

function agy(input = '>', x = 2, above = '') {
  return screen([above, rule, input, rule, '? for shortcuts     Gemini 4 Hydrogen · high'], 2, x);
}

test('recognizes the AGY native composer and the eligibility boundary', () => {
  assert.equal(antigravitySession.read(agy()), 'empty');
  assert.equal(antigravitySession.read(agy('> local draft', 13)), 'draft');
  const blocked = agy('>', 2, '⎿ Eligibility check failed: not eligible');
  assert.equal(antigravitySession.read(blocked), null);
  assert.deepEqual(antigravitySession.controls.read(blocked), { model: 'Gemini 4 Hydrogen', effort: 'high' });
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
  assert.deepEqual(await antigravitySession.controls.observe(node, entry), status);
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
