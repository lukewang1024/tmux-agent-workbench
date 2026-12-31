import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Queries } from '../queries.mjs';
import { Changes } from '../changes.mjs';
import { writeJson } from '../state.mjs';

test('policy scope, expiry, coalescing, failure and late invalidation', async () => {
  let time = 1;
  const queries = new Queries(() => time);
  let count = 0;
  const load = () => ++count;
  const read = () => queries.read('confirmations', '', load);
  assert.deepEqual(await Promise.all([read(), read()]), [1, 1]);
  assert.equal(await read(), 1);
  time += 1000;
  assert.equal(await read(), 2);
  const held = Promise.withResolvers();
  const slow = queries.read('models', '', () => held.promise);
  queries.invalidate('models');
  assert.equal(await queries.read('models', '', load), 3);
  held.resolve(0);
  await slow;
  assert.equal(await queries.read('models', '', load), 3);
  await assert.rejects(queries.read('inventory', '', () => { throw Error('failed'); }));
  assert.equal(await queries.read('inventory', '', load), 4);
  assert.deepEqual(await Promise.all([1, 2].map(() => queries.read('sensitive', '', load))), [5, 6]);
  assert.equal(queries.metrics().sensitive, undefined);
  assert.equal(queries.metrics().confirmations.joined, 1);
  assert.equal(queries.metrics().inventory.failures, 1);
});

test('committed SQLite revisions drive scoped projection invalidation and a payload-free live feed', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'wb-changes-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'tmux-agent-workbench');
  const board = join(root, 'kanban');
  await mkdir(board, { recursive: true });
  const topics = join(board, 'topics.json');
  await writeFile(topics, '{}');
  execFileSync('python3', [fileURLToPath(new URL('../../bin/workbench-state-db.py', import.meta.url)), root]);
  const queries = new Queries();
  const feed = new Changes(board, () => {});
  t.after(() => feed.close());
  class Client extends EventEmitter {
    writeHead(status) { assert.equal(status, 200); }
    write(body) { this.emit('event', body); return true; }
    end() { this.emit('ended'); }
  }
  let allowed = true, calls = 0;
  const client = new Client();
  feed.subscribe(client, () => assert.ok(allowed));
  const read = (name) => queries.projection(board, 'test', () => ++calls, [name]);
  assert.equal(await read('tasks'), 1);
  assert.equal(await read('topics'), 2);
  const hold = setTimeout(() => {}, 4000);
  t.after(() => clearTimeout(hold));
  const signal = AbortSignal.timeout(3000);
  const event = once(client, 'event', { signal });
  writeJson(topics, { 1: ['private-title'] });
  assert.equal(await read('tasks'), 1);
  assert.equal(await read('topics'), 3);
  assert.deepEqual(await event, ['data: board\n\n']);
  allowed = false;
  const end = once(client, 'ended', { signal });
  writeJson(topics, {});
  await end;
});

test('browser data consumers use shared timers and bounded query caches', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const root = new URL('../public/', import.meta.url);
  // Count the existing service-worker update and transport/lease heartbeats.
  const timers = new Map([['app.js', 1], ['changelog.js', 1], ['connection.js', 1], ['terminal.js', 1]]);
  for (const file of await readdir(root)) {
    if (!file.endsWith('.js') || file === 'refresh.js') continue;
    const text = await readFile(new URL(file, root), 'utf8');
    assert.ok((text.match(/\bsetInterval\s*\(/g) || []).length <= (timers.get(file) || 0), file);
    assert.doesNotMatch(text, /\b\w*cache\s*=\s*new (?:Weak)?Map\(/i, file);
  }
});

test('stage timings keep a bounded rolling window and return only aggregates', async () => {
  const queries = new Queries();
  queries.record('snapshotCore', 5000, true);
  for (let i = 1; i <= 256; i++) queries.record('snapshotCore', i);
  assert.deepEqual(queries.metrics().snapshotCore,
    { samples: 256, count: 257, failures: 1, p50Ms: 128, p95Ms: 244, maxMs: 256 });
  await assert.rejects(queries.measure('adapterDiscovery', async () => { throw Error('private message'); }));
  assert.equal(queries.metrics().adapterDiscovery.failures, 1);
  assert.ok(!JSON.stringify(queries.metrics()).includes('private message'));
});
