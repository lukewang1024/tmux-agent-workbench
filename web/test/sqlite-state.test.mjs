import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LocalNode } from '../tmux.mjs';
import { boardCards, boardVersion } from '../state-db.mjs';
import { readJson, writeJson } from '../state.mjs';
import { randomUUID } from 'node:crypto';

test('SQLite board revisions invalidate native projections and preserve history on export', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'wb-db-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'tmux-agent-workbench');
  const board = join(root, 'kanban');
  await mkdir(board, { recursive: true });
  const migrate = (...args) => execFileSync('python3', [
    fileURLToPath(new URL('../../bin/workbench-state-db.py', import.meta.url)), root, ...args,
  ]);
  const pins = join(board, 'topics.json');
  await writeFile(pins, '{}');
  migrate();
  const version = boardVersion(board);
  writeJson(pins, { 1: ['Build'] });
  assert.notEqual(boardVersion(board), version);
  assert.deepEqual(readJson(pins), { 1: ['Build'] });
  assert.equal(await readFile(pins, 'utf8'), '{}');
  const core = process.env.WORKBENCH_TEST_CORE;
  if (!core) return;
  const node = new LocalNode({ core });
  t.after(() => node.antigravityQueue?.close());
  node.taskBoardDirectory = board;
  node.env.XDG_STATE_HOME = temp;
  let calls = 0;
  const run = node.coreCommand.bind(node);
  node.coreCommand = (...args) => { calls++; return run(...args); };
  await Promise.all([node.tasks(), node.tasks()]);
  assert.equal(calls, 1);
  const requestId = randomUUID();
  const input = { title: 'Ship', description: 'Check', requestId };
  await node.createTask(input);
  await node.createTask(input);
  assert.equal((await node.tasks()).tasks.length, 1);
  assert.equal(boardCards(board)[0].title, 'Ship');
  const restored = join(temp, 'restored');
  migrate('--export', restored);
  const tasks = JSON.parse(await readFile(join(restored, 'kanban/tasks.json'), 'utf8')).tasks;
  assert.equal(Object.values(tasks).length, 1);
  assert.ok(Object.values(tasks)[0].history.length);
});

test('a failed conversion never activates an incomplete board', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'wb-db-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'tmux-agent-workbench');
  const board = join(root, 'kanban');
  await mkdir(board, { recursive: true });
  const path = join(board, 'tasks.json');
  await writeFile(path, '{"tasks":{}}');
  assert.throws(() => execFileSync('python3', [
    fileURLToPath(new URL('../../bin/workbench-state-db.py', import.meta.url)), root,
  ], { stdio: 'pipe' }));
  assert.equal(boardVersion(board), undefined);
  assert.deepEqual(readJson(path), { tasks: {} });
});
