import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DirectionRoster } from '../direction-roster.mjs';
import { ExecutorAutoClose } from '../executor-auto-close.mjs';
import { Failure, readJson } from '../state.mjs';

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

test('manual close allows passive views and still protects unverified input and drafts', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-executor-review-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const direction = randomUUID();
  const agent = { id: 'agent-' + '3'.repeat(24), title: 'Executor', thread: randomUUID(), direction,
    kind: 'codex', state: 'done', canClose: true, instanceStartedAt: 4000,
    pane: { key: '1.2.3.4', pane: '%3' } };
  const candidate = { task: 1, revision: 4, acceptedAt: 2500, owner: { direction },
    executor: { thread: agent.thread, direction } };
  const target = { node: 'local', scope: 'agent', agent: agent.id, pane: agent.pane.key };
  const inventory = { snapshotAvailable: true, agents: [agent] };
  let now = 5000;
  const view = { pane: target.pane, agent: agent.id, principal: 'old-key' };
  const oldView = randomUUID();
  await writeFile(join(directory, 'executor-auto-close.json'), JSON.stringify({ version: 1, since: 3000,
    legacy: { [target.pane]: true }, views: { [oldView]: view }, cases: {} }));
  const native = [];
  let replyLost = false;
  const start = () => new ExecutorAutoClose(directory, {
    enabled: false, now: () => now, roster: new DirectionRoster(directory), reserve: () => () => {},
    viewed: () => false, changed() {}, nodeOnline: () => true,
    local: {
      async recoverExecutorClose() {},
      async executorCloseCandidates(since) { return candidate.acceptedAt >= since ? [candidate] : []; },
      async directionAssignments() {
        return [{ ownerNode: 'local', ownerDirection: direction, executorNode: 'local', executorThread: agent.thread, active: false }];
      },
      async request(method) {
        if (method === 'catalog') return inventory;
        if (method === 'history') return { messages: [{ role: 'assistant', text: 'Accepted result' }] };
        assert.fail(method);
      },
      async autoCloseExecutor(request) {
        native.push(request);
        if (!replyLost) {
          replyLost = true;
          throw new Failure(503, 'Native reply lost', 'executor_close_uncertain');
        }
        return { exited: true };
      },
    },
  });
  let current = start();
  const submit = () => current.manual(target, inventory, 'other-device');
  const review = (view, principal = 'other-device') => current.review({ ...target, view }, inventory, principal);
  agent.state = 'background';
  agent.backgroundTasks = 2;
  await assert.rejects(review(), /background tasks/);
  await assert.rejects(submit(), /background tasks/);
  assert.equal(native.length, 0);
  agent.state = 'done';
  delete agent.backgroundTasks;
  assert.deepEqual((await review()).blockers, []);
  const modern = { ...target, thread: agent.thread, view: randomUUID(), protocol: 2 };
  current.view({ ...modern, hold: true, evidence: 'open' }, 'owner');
  assert.deepEqual((await review()).blockers, []);
  assert.deepEqual((await review(modern.view, 'owner')).blockers, []);
  assert.deepEqual((await review(modern.view)).blockers, []);
  now += 35_000;
  current.view({ ...modern, hold: true, report: true, evidence: 'open' }, 'owner');
  await current.stop();
  current = start();
  now += 12_000;
  assert.deepEqual((await review()).blockers, []);
  now += 46_000;
  assert.deepEqual((await review()).blockers, []);
  current.view({ ...modern, hold: true, report: true, evidence: 'unknown' }, 'owner');
  assert.deepEqual((await review()).blockers, ['unverified']);
  now += 46_000;
  assert.deepEqual((await review()).blockers, []);
  assert.throws(() => current.view({ ...modern, hold: false, evidence: 'clear', report: true, recovery: true }, 'another-key'),
    /another Executor conversation/);
  current.view({ ...modern, hold: true, evidence: 'busy', report: true }, 'owner');
  assert.deepEqual((await review(modern.view, 'owner')).blockers, ['busy']);
  current.view({ ...modern, hold: true, evidence: 'paused', report: true }, 'owner');
  assert.deepEqual((await review()).blockers, []);
  current.view({ ...modern, hold: true, evidence: 'draft', report: true, recovery: true }, 'owner');
  now += 46_000;
  assert.deepEqual((await review()).blockers, ['draft']);
  // A draft for the same conversation follows its thread to a new pane.
  const originalPane = agent.pane.key;
  agent.pane.key = '1.2.9.4';
  assert.deepEqual((await current.review({ ...target, pane: agent.pane.key }, inventory, 'owner')).blockers, ['draft']);
  agent.pane.key = originalPane;
  current.view({ ...modern, hold: true, evidence: 'unsaved', report: true }, 'owner');
  assert.throws(() => current.view({ ...modern, hold: false, evidence: 'clear', report: true, recovery: true }, 'owner'),
    /input that could not be saved/);
  await assert.rejects(submit(), /input it could not save/);
  current.view({ ...modern, hold: false, evidence: 'clear' }, 'owner');
  assert.deepEqual(native, []);

  await assert.rejects(submit(), /Native reply lost/);
  assert.equal(native[0].manual, true);
  assert.equal(current.status().cases[0].state, 'waiting-exit');
  await current.stop();

  current = start();
  now += 21_000;
  await current.tick();
  assert.equal(current.status().cases[0].state, 'held');
  assert.equal(native.length, 1);
  assert.deepEqual(await submit(), { status: 'closed' });
  assert.equal(current.status().cases[0].manual.principal, 'other-device');
  assert.equal(native.length, 2);
});

test('a pending Force quit is hidden across readers and recovers without hiding another exit', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-force-history-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const direction = randomUUID();
  const agent = { id: 'agent-' + '4'.repeat(24), title: 'Executor', thread: randomUUID(), direction,
    kind: 'codex', state: 'done', canClose: true, instanceStartedAt: 4000,
    pane: { key: '1.2.3.4', pane: '%3' } };
  const candidate = { task: 1, revision: 4, acceptedAt: 5000,
    owner: { direction }, executor: { thread: agent.thread, direction } };
  const assignments = [{ ownerNode: 'local', ownerDirection: direction, executorNode: 'local',
    executorThread: agent.thread, task: 1, revision: 4, active: false }];
  const target = { node: 'local', scope: 'agent', agent: agent.id, pane: agent.pane.key };
  const inventory = { snapshotAvailable: true, agents: [agent] };
  const force = { children: [], otherPanes: [], interruptedTasks: [],
    provider: { thread: 'idle', goalPending: false, terminal: 'empty' } };
  let now = 10_000;
  let occupied = false;
  const local = {
    async recoverExecutorClose() {},
    async executorCloseCandidates() { return [candidate]; },
    async directionAssignments() { return assignments; },
    async request(method) {
      if (method === 'catalog') return inventory;
      if (method === 'history') return { messages: [{ role: 'assistant', text: 'Saved result' }] };
      assert.fail(method);
    },
    async reviewExecutorForce() { return { force }; },
    async autoCloseExecutor() { assert.fail('Test must arrange the native result'); },
  };
  let roster;
  const start = () => new ExecutorAutoClose(directory, {
    local, enabled: false, now: () => now, roster: roster = new DirectionRoster(directory),
    reserve() {
      if (occupied) throw new Failure(409, 'Another operation owns this Executor pane.');
      occupied = true;
      return () => { occupied = false; };
    },
    viewed: () => false, changed() {}, nodeOnline: () => true,
  });
  const readWorkspace = () => roster.apply([{ ...inventory, id: 'local', state: 'online', catalogObservedAt: now }], assignments)[0];
  let current = start();
  const confirm = async (principal) => (await current.review({ ...target, forceReview: true }, inventory, principal)).force.confirmation;
  const close = async (principal, forceConfirmation) => current.manual({ ...target, forceConfirmation }, inventory, principal);

  // A definitive failure rolls back suppression so a later natural exit is shown.
  local.autoCloseExecutor = async () => { throw new Failure(409, 'Native scope changed'); };
  await assert.rejects(close('first', await confirm('first')), /Native scope changed/);
  inventory.agents = [{ ...agent, exited: true, terminatedAt: ++now }];
  assert.deepEqual(readWorkspace().terminatedAgents.map(({ id }) => id), [agent.id]);
  inventory.agents = [agent];
  readWorkspace();

  // Another reader can observe the tombstone before the native reply.
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  local.autoCloseExecutor = async () => {
    started.resolve();
    return reply.promise;
  };
  const one = await confirm('first');
  const two = await confirm('second');
  const pending = close('first', one);
  await started.promise;
  await assert.rejects(close('second', two), /prior close|owns this Executor pane/);
  inventory.agents = [{ ...agent, exited: true, terminatedAt: ++now }];
  assert.deepEqual(readWorkspace().terminatedAgents, []);
  assert.equal(roster.terminated('local', agent.thread, now), null);
  reply.reject(new Failure(503, 'Reply lost', 'executor_close_uncertain'));
  await assert.rejects(pending, /Reply lost/);
  await current.stop();

  current = start();
  assert.deepEqual(readWorkspace().terminatedAgents, []);
  await current.tick();
  assert.equal(current.status().cases[0].state, 'closed');
  assert.deepEqual(readJson(join(directory, 'direction-dismissals.json')), [
    { node: 'local', id: agent.thread, instance: agent.id },
  ]);
  assert.equal(roster.taskExecutorHistory('local', candidate.executor).id, agent.id);
  assert.deepEqual(assignments[0], { ownerNode: 'local', ownerDirection: direction, executorNode: 'local',
    executorThread: agent.thread, task: 1, revision: 4, active: false });

  // The existing on-disk dismissal format survives reopening the thread.
  current = start();
  const reopened = { ...agent, id: 'agent-' + '5'.repeat(24), instanceStartedAt: now + 1000,
    pane: { key: '1.2.6.4', pane: '%6' } };
  inventory.agents = [reopened];
  readWorkspace();
  inventory.agents = [{ ...reopened, exited: true, terminatedAt: ++now }];
  assert.deepEqual(readWorkspace().terminatedAgents.map(({ id }) => id), [reopened.id]);
  await current.stop();
});
