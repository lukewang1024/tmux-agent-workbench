import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, rename, chmod, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Store, readJson, writeJson, hash } from '../state.mjs';
import { securityTransaction } from '../state-db.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'wb-sec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root);
  const migrate = (...args) => execFileSync('python3', [
    fileURLToPath(new URL('../../bin/workbench-state-db.py', import.meta.url)), root, '--security', ...args,
  ], { stdio: 'pipe' });
  return { root, store, migrate };
}

test('security cutover preserves grants, sessions, invitations and revocations, without reading stale files', async (t) => {
  const { root, store, migrate } = await fixture(t);
  const origin = 'https://example.test';
  const push = join(root, 'web-push-' + hash(origin) + '.json');
  const connector = join(root, 'connector.json');
  writeJson(push, { devices: {}, sent: {} });
  writeJson(connector, { id: 'fixture' });
  store.writeKeys([{ id: 'admin' }]);
  store.writeSessions(origin, [{ id: 'fixture' }]);
  const token = store.issue('node', 'peer');
  const initial = store.enroll(store.issue('node', 'existing'));
  store.markConnected(store.enrolled(initial.id));
  migrate();
  await writeFile(store.credentials, '[]');
  assert.equal(store.keys()[0].id, 'admin');
  assert.equal(store.sessions(origin)[0].id, 'fixture');
  assert.equal(store.pendingNodes().has('peer'), true);
  assert.ok(store.listNodes()[0].connected);
  assert.equal(store.enroll(token).id, 'peer');
  assert.throws(() => store.enroll(token));
  assert.equal(store.revokeNode('existing'), true);
  assert.equal(store.isPaired('existing'), false);
  assert.equal(store.forgetConnector(), true);
  assert.equal(readJson(connector), null);
  assert.deepEqual(readJson(push), { devices: {}, sent: {} });
  assert.throws(() => securityTransaction(root, () => { store.writeKeys([]); throw Error('abort'); }));
  assert.equal(store.keys().length, 1);
  store.writeSessions(origin, []);
  const out = join(root, 'export');
  migrate('--export', out);
  assert.equal(JSON.parse(await readFile(join(out, 'passkeys.json')))[0].id, 'admin');
  assert.deepEqual(new Store(out).sessions(origin), []);
  assert.deepEqual(new Store(out).listNodes().map(n => n.id), ['peer']);
});

test('missing or unsafe security database cannot fall back to previous credentials', async (t) => {
  const { root, store, migrate } = await fixture(t);
  store.writeKeys([{ id: 'old' }]);
  migrate();
  const dir = join(root, 'security-v1');
  await chmod(join(dir, 'security.sqlite'), 0o644);
  assert.throws(() => store.keys(), /Unsafe/);
  await rename(dir, dir + '-offline');
  assert.throws(() => store.keys(), /unavailable/);
});
