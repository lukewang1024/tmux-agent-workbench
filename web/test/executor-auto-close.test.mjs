import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DirectionRoster } from '../direction-roster.mjs';
import { ExecutorAutoClose } from '../executor-auto-close.mjs';
import { Failure } from '../state.mjs';

test('automatic close recovers a lost reply and ignores a new instance of an accepted thread', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-executor-close-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const direction = randomUUID();
  const thread = randomUUID();
  const original = { id: 'agent-' + '1'.repeat(24), title: 'Executor', thread, direction,
    kind: 'codex', state: 'done', canClose: true, instanceStartedAt: 3000,
    pane: { key: '1.2.3.4', pane: '%3' } };
  const candidate = { task: 1, revision: 4, acceptedAt: 5000,
    owner: { direction }, executor: { thread, direction } };
  const offline = { ...candidate, task: 2, executor: { thread: randomUUID(), node: 'offline' } };
  const otherThread = randomUUID();
  const reopened = { ...original, id: 'agent-' + '2'.repeat(24), title: 'Reopened', thread: otherThread,
    instanceStartedAt: 7000, pane: { key: '1.2.5.6', pane: '%5' } };
  const staleAcceptance = { ...candidate, task: 3, executor: { thread: otherThread, direction } };
  const assignments = [{ ownerNode: 'local', ownerDirection: direction, executorNode: 'local',
    executorThread: thread, task: 1, revision: 4, active: false }];
  let now = 1000;
  let agents = [original, reopened];
  let invocations = 0;
  let changed = 0;
  const start = () => new ExecutorAutoClose(directory, {
    enabled: true, now: () => now, roster: new DirectionRoster(directory), reserve: () => () => {},
    viewed: () => false, changed: () => { changed++; }, nodeOnline: () => false,
    local: {
      async recoverExecutorClose() {},
      async executorCloseCandidates() { return [candidate, offline, staleAcceptance]; },
      async directionAssignments() { return assignments; },
      async request(method) {
        if (method === 'catalog') return { snapshotAvailable: true, agents };
        if (method === 'history') return { messages: [{ role: 'assistant', text: 'Accepted result' }] };
        assert.fail(method);
      },
      async autoCloseExecutor(request) {
        invocations++;
        assert.equal(request.agent, original.id);
        agents = [reopened];
        throw new Failure(503, 'Reply lost', 'executor_close_uncertain');
      },
    },
  });
  let current = start();
  now = 8000;
  await current.tick();
  assert.equal(current.status().cases.find(({ task }) => task === 1).state, 'waiting-exit');
  assert.equal(invocations, 1);
  await current.stop();

  current = start();
  await current.tick();
  now += 2100;
  await current.tick();
  const { cases } = current.status();
  assert.equal(cases.find(({ task }) => task === 1).state, 'ended');
  assert.match(cases.find(({ task }) => task === 2).reason, /offline/);
  assert.match(cases.find(({ task }) => task === 3).reason, /started after the acceptance/);
  assert.equal(invocations, 1);
  assert.equal(changed, 1);
  await current.stop();
});
