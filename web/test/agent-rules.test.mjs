import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reconcileRules } from '../agent-rules.mjs';
import { nodeProtocol } from '../connector.mjs';
import { startServer } from '../server.mjs';
import { Store, writeJson } from '../state.mjs';

const publication = { schema: 1, executor_autonomy: 'Fixture executor.', owner_coordination: 'Fixture owner.' };
const version = createHash('sha256').update(
  '## Workbench Executor autonomy\n\nFixture executor.\n\n## Workbench Owner coordination\n\nFixture owner.\n',
).digest('hex');
const headers = ({ id, credential }) => ({
  'x-workbench-node': id, 'x-workbench-protocol': nodeProtocol, authorization: 'Bearer ' + credential,
});

test('paired rule publications are opt-in, scoped by enrollment and verified before emission', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-rules-policy-'));
  const store = new Store(directory);
  const policy = join(directory, 'agent-rules-peers.json');
  const peer = store.enroll(store.issue('node', 'peer'));
  const other = store.enroll(store.issue('node', 'other'));
  const enrolled = store.enrolled('peer').enrolled;
  const gateway = await startServer({
    listen: '127.0.0.1:0', origin: 'https://rules.workbench.test', store, localName: 'fixture',
    local: { cleanup() {}, close() {}, request() {} },
  });
  t.after(async () => {
    await gateway.close();
    await rm(directory, { recursive: true, force: true });
  });
  const origin = new URL('http://127.0.0.1:' + gateway.address.port);
  const fetchRules = (peer) => fetch(origin.toString() + 'node/rules', { headers: peer && headers(peer) });
  assert.equal((await fetchRules()).status, 401);
  assert.equal((await fetchRules(peer)).status, 204);
  const approved = { schema: 1, revision: 1, version, publication, nodes: { peer: enrolled } };
  writeJson(policy, approved);
  assert.equal((await fetchRules(other)).status, 204);
  const accepted = await fetchRules(peer);
  assert.equal(accepted.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await accepted.json(), { schema: 1, node: 'peer', enrolled, revision: 1, version, publication });

  const calls = [];
  let installed = { schema: 1, node: 'peer', enrolled, state: 'waiting_for_publication' };
  const local = {
    async coreCommand(args, { input }) {
      calls.push(args[2]);
      if (args[2] === 'apply') {
        assert.deepEqual(JSON.parse(input).publication, publication);
        installed = { ...installed, version, revision: 1, state: 'installed', counts: { pending: 1 } };
      }
      return JSON.stringify(installed);
    },
  };
  for (const expected of [['status', 'apply', 'sync'], ['status', 'sync']]) {
    calls.length = 0;
    const report = await reconcileRules(origin, peer, headers(peer), local, new AbortController().signal);
    assert.equal(report.version, version);
    assert.deepEqual(report.counts, { pending: 1 });
    assert.deepEqual(calls, expected);
  }
  writeJson(policy, { ...approved, publication: { ...publication, private: 'forbidden' } });
  assert.equal((await fetchRules(peer)).status, 503);
  writeJson(policy, { ...approved, publication: { ...publication, executor_autonomy: 'different' } });
  assert.equal((await fetchRules(peer)).status, 503);
  writeJson(policy, approved);
  store.revokeNode('peer');
  assert.equal((await fetchRules(peer)).status, 401);
  const reenrolled = store.enroll(store.issue('node', 'peer'));
  assert.equal((await fetchRules(reenrolled)).status, 204);
});
