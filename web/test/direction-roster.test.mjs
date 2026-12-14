import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DirectionRoster } from '../direction-roster.mjs';
import { directionClosePlan } from '../direction-close.mjs';
import { directionForest } from '../public/direction-forest.js';

const owner = { id: 'same-id', thread: 'owner-thread', title: 'Owner', kind: 'codex',
  direction: 'owner-direction', expert: true, pane: { pane: '%1' }, state: 'idle' };
const executor = { id: 'same-id', thread: 'executor-thread', title: 'Executor', kind: 'codex',
  direction: 'remote-direction', state: 'idle', pane: { pane: '%1' } };
const assignment = { ownerNode: 'local', ownerDirection: owner.direction,
  executorNode: 'remote', executorThread: executor.thread, active: true };
function node(id, agents, at, options) {
  return { id, state: 'online', snapshotAvailable: true, agents, catalogObservedAt: at, ...options };
}

test('a terminated remote Executor survives restart under the task Owner', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'wb-direction-roster-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  let roster = new DirectionRoster(path);
  const snapshots = (agents, at, extra) => [node('local', [owner], at), node('remote', agents, at, extra)];
  roster.apply(snapshots([{ ...executor, thread: undefined }], 1_000));
  const live = roster.apply(snapshots([executor], 2_000), [assignment]);
  const tree = directionForest(live, [assignment], () => false);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].children[0].agent.thread, executor.thread);

  roster.apply(snapshots([], 3_000));
  assert.deepEqual(roster.apply(snapshots([], 6_000, { state: 'offline' }))[1].terminatedAgents, []);
  assert.deepEqual(roster.apply(snapshots([], 7_000, { catalogStale: true }))[1].terminatedAgents, []);
  assert.deepEqual(roster.apply(snapshots([], 8_000))[1].terminatedAgents, []);
  assert.deepEqual(roster.apply(snapshots([], 8_000))[1].terminatedAgents, []);
  const gone = roster.apply(snapshots([], 10_000));
  assert.equal(gone[1].terminatedAgents.length, 1);
  assert.equal(gone[1].terminatedAgents[0].terminatedAt, 10_000);
  assert.equal(gone[1].terminatedAgents[0].pane, undefined);

  roster = new DirectionRoster(path);
  const restarted = roster.apply(snapshots([], 11_000, { state: 'offline' }));
  const archivedTree = directionForest(restarted, [], () => false);
  assert.equal(archivedTree[0].children[0].agent.terminatedAt, 10_000);
  assert.equal(roster.dismiss('remote', executor.thread, 9_000, []), false);
  assert.equal(roster.dismiss('remote', executor.thread, 10_000, []), true);
  roster = new DirectionRoster(path);
  const afterDismissal = roster.apply(snapshots([], 11_000, { state: 'offline' }));
  assert.equal(directionForest(afterDismissal, [assignment], () => false)[0].children.length, 0);

  const resumed = roster.apply(snapshots([{ ...executor, id: 'replacement-id' }], 12_000));
  assert.deepEqual(resumed[1].terminatedAgents, []);
  assert.equal(directionForest(resumed, [assignment], () => false)[0].children[0].agent.id, 'replacement-id');
  assert.deepEqual(roster.apply(snapshots([{
    ...executor, thread: null, rosterThread: executor.thread, exited: true, terminatedAt: 13_000,
  }], 13_000))[1].terminatedAgents.map(({ terminatedAt }) => terminatedAt), [13_000]);
});

test('a live instance keeps its roster history while the thread binding is unavailable', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'wb-direction-roster-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const agent = { ...executor, kind: 'trae' };
  const unbound = { ...agent, thread: null };
  const snapshots = (current, at) => [node('local', current, at)];
  let roster = new DirectionRoster(path);
  roster.apply(snapshots([agent], 1_000));
  roster.apply(snapshots([unbound], 2_000));
  assert.deepEqual(roster.apply(snapshots([unbound], 5_000))[0].terminatedAgents, []);
  roster = new DirectionRoster(path);
  assert.deepEqual(roster.apply(snapshots([unbound], 8_000))[0].terminatedAgents, []);
  assert.deepEqual(roster.apply(snapshots([agent], 11_000))[0].terminatedAgents, []);
  const ended = { ...unbound, exited: true, terminatedAt: 12_000 };
  assert.deepEqual(roster.apply(snapshots([ended], 12_000))[0].terminatedAgents.map(({ id, thread, terminatedAt }) =>
    ({ id, thread, terminatedAt })), [{ id: agent.id, thread: agent.thread, terminatedAt: 12_000 }]);
  assert.deepEqual(roster.apply(snapshots([unbound], 13_000))[0].terminatedAgents, []);
});

test('a pending card handoff does not put its live Executor back under the source Owner', () => {
  const nextOwner = { ...owner, id: 'next-owner', direction: 'new-direction' };
  const moved = { ...executor, id: 'moved-executor', direction: nextOwner.direction, pane: { pane: '%2' } };
  const oldAssignment = { ...assignment, executorNode: 'local', executorDirection: owner.direction };
  const tree = directionForest([node('local', [owner, nextOwner, moved], 1)], [oldAssignment], () => false);
  assert.deepEqual(tree.find(({ agent }) => agent.id === owner.id).children, []);
  assert.equal(tree.find(({ agent }) => agent.id === nextOwner.id).children[0].agent, moved);
});

test('Owner counts include verified nested exits on offline hosts and exclude Checking Executors', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'wb-direction-ended-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const roster = new DirectionRoster(path);
  const hosted = { ...executor, direction: owner.direction, pane: { pane: '%1', directionHostOwner: 'local' } };
  const child = { ...hosted, id: 'child', thread: 'child-thread', pane: { pane: '%2', directionParent: '%1' } };
  const checking = { ...child, id: 'checking', thread: 'checking-thread', pane: { pane: '%3', directionParent: '%1' } };
  const snapshots = (agents, at, options) => [node('local', [owner], at), node('remote', agents, at, options)];
  roster.apply(snapshots([hosted, child, checking], 1000));
  const check = { ...checking, thread: null, stale: true, state: 'unknown' };
  const ended = { ...child, exited: true, terminatedAt: 2000 };
  roster.apply(snapshots([hosted, ended, check], 2000));
  roster.apply(snapshots([hosted, ended, check], 5000));
  const machines = roster.apply(snapshots([], 6000, { state: 'offline' }));
  assert.deepEqual(machines[1].terminatedAgents.map(({ id }) => id), [child.id]);
  const visible = () => true;
  assert.deepEqual(roster.endedDescendantCounts([], visible), new Map([['local', [[owner.id, 1]]]]));
  assert.equal(roster.endedDescendantCounts([], (id) => id === 'local').size, 0);
  const targets = roster.endedDescendants('local', owner.id, [], visible);
  assert.deepEqual(targets.map(({ id }) => id), [child.thread]);
  assert.deepEqual(roster.dismissEndedDescendants(targets, targets, [], visible), { dismissed: 1, skipped: 0 });
  assert.equal(roster.endedDescendantCounts([], visible).size, 0);
});

test('a same-node subdirection retains its tmux parent and cyclic relationships stay visible', () => {
  const parent = { ...executor, id: 'parent', direction: owner.direction, pane: { pane: '%2' } };
  const child = { ...executor, id: 'child', direction: owner.direction, pane: { pane: '%3', directionParent: '%2' } };
  const tree = directionForest([node('local', [owner, parent, child], 1)], [], () => false);
  assert.equal(tree[0].children[0].children[0].agent.id, 'child');
  const cycle = directionForest([node('local', [{ ...parent, pane: { pane: '%2', directionParent: '%3' } }, child], 1)], [], () => false);
  assert.equal(cycle.length, 2);
});

test('pinned Executors and pin-only records preserve their saved order within the selected states', () => {
  const pinnedOnly = { id: 'standalone-pin', title: 'Terminal', state: 'unknown' };
  const pinnedExecutor = { ...executor, pinOrderKey: 'executor-pin' };
  const machines = [
    node('local', [owner], 1),
    node('remote', [executor], 1, { pinnedAgents: [pinnedOnly, pinnedExecutor] }),
  ];
  for (const scope of [machines, machines.slice(1)]) {
    const pins = (hidden) => directionForest(scope, [assignment], hidden, 'prioritized')
      .filter(({ pin }) => pin !== undefined).map(({ agent, pin }) => [agent.id, pin]);
    assert.deepEqual(pins(() => false), [[pinnedOnly.id, 0], [executor.id, 1]]);
    assert.deepEqual(pins((state) => state !== 'idle'), [[executor.id, 1]]);
  }
});

test('pinning preserves ownership counts across nodes and state filters', () => {
  const second = { ...executor, id: 'second', thread: 'second-thread', state: 'blocked' };
  const assignments = [assignment, { ...assignment, executorThread: second.thread }];
  const machines = (pins) => [node('local', [owner], 1),
    node('remote', [executor, second], 1, { pinnedAgents: pins })];
  const ownerEntry = (pins, hidden = () => false) => directionForest(machines(pins), assignments, hidden)
    .find((entry) => entry.machine.id === 'local' && entry.agent.id === owner.id);
  assert.equal(ownerEntry([]).ownedChildren.length, 2);
  assert.equal(ownerEntry([executor]).ownedChildren.length, 2);
  assert.equal(ownerEntry([executor]).children.length, 1);
  assert.equal(ownerEntry([executor, second]).ownedChildren.length, 2);
  assert.equal(ownerEntry([executor, second]).children.length, 0);
  assert.equal(ownerEntry([], (state) => state === 'blocked').ownedChildren.length, 1);
  assert.equal(ownerEntry([executor], (state) => state === 'blocked').ownedChildren.length, 1);
  assert.equal(ownerEntry([]).children.length, 2);
});

test('dismissing a stopped Owner validates the whole direction before writing dismissals', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'wb-direction-dismiss-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const roster = new DirectionRoster(path);
  const stopped = (agent, when) => ({ ...agent, exited: true, terminatedAt: when });
  roster.apply([node('local', [owner], 1000), node('remote', [executor], 1000)], [assignment]);
  roster.apply([node('local', [stopped(owner, 2000)], 2000), node('remote', [executor], 2000)], [assignment]);
  assert.equal(roster.dismiss('local', owner.thread, 2000, [assignment], { cascade: 1 }), false);
  const snapshots = [node('local', [stopped(owner, 2000)], 3000), node('remote', [stopped(executor, 3000)], 3000)];
  roster.apply(snapshots, [assignment]);
  assert.throws(() => roster.dismiss('local', owner.thread, 2000, [assignment], {
    cascade: 1, authorize(id) { if (id === 'remote') throw new Error('forbidden'); },
  }), /forbidden/);
  assert.deepEqual(roster.apply(snapshots, [assignment]).map((machine) => machine.dismissedTerminations), [[], []]);
  assert.equal(roster.dismiss('local', owner.thread, 2000, [assignment], { cascade: 1 }), true);
  assert.deepEqual(new DirectionRoster(path).apply(snapshots, [assignment]).map((machine) =>
    machine.dismissedTerminations.map(({ id }) => id)), [[owner.thread], [executor.thread]]);
});

test('a manual close suppresses an exit and assignment history across restarts but not the next instance', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'wb-direction-manual-close-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const snapshots = (agents, at) => [node('local', [owner], at), node('remote', agents, at)];
  const taskExecutor = { thread: 'f3286d84-bdfb-8278-a35f-60efd3837751', direction: executor.direction };
  const bound = { ...executor, taskThread: taskExecutor.thread };
  const active = { ...assignment, executorThread: taskExecutor.thread };
  const retired = { ...active, terminatedAt: 2000 };
  let roster = new DirectionRoster(path);
  roster.apply(snapshots([bound], 1000), [active]);
  assert.equal(roster.taskExecutorHistory('remote', taskExecutor), null);
  roster.recordClose('remote', [bound]);
  roster = new DirectionRoster(path);
  const closed = roster.apply(snapshots([{ ...bound, exited: true, terminatedAt: 2000 }], 2000), [retired]);
  assert.deepEqual(closed[1].terminatedAgents, []);
  assert.equal(directionForest(closed, [retired], () => false)[0].children.length, 0);
  assert.equal(roster.terminated('remote', executor.thread, 2000, [retired]), null);
  assert.equal(roster.taskExecutorHistory('remote', taskExecutor).thread, executor.thread);
  assert.equal(roster.taskExecutorHistory('local', taskExecutor), null);
  assert.equal(roster.taskExecutorHistory('remote', { ...taskExecutor, direction: 'different' }), null);
  const replacement = { ...bound, id: 'new-instance' };
  const reopened = roster.apply(snapshots([replacement], 3000), [active]);
  assert.equal(directionForest(reopened, [active], () => false)[0].children[0].agent.id, replacement.id);
  assert.equal(roster.taskExecutorHistory('remote', taskExecutor), null);
  const naturalExit = roster.apply(snapshots([{ ...replacement, exited: true, terminatedAt: 4000 }], 4000), []);
  assert.equal(naturalExit[1].terminatedAgents[0].id, replacement.id);
});

test('direction close plans include pinned remote Executors and keep stopped records separate', () => {
  const root = { ...owner, pane: { ...owner.pane, key: '1.2.1.4' } };
  const peer = { ...executor, pane: { ...executor.pane, key: '3.4.1.6' } };
  const ended = { ...executor, id: 'ended', thread: 'ended-thread', terminatedAt: 1000 };
  const machines = [node('local', [root], 1), node('remote', [peer], 1, {
    pinnedAgents: [peer], terminatedAgents: [ended],
  })];
  const assignments = [assignment, { ...assignment, executorThread: ended.thread, terminatedAt: 1000 }];
  const plan = directionClosePlan(machines, assignments, 'local', root);
  assert.deepEqual(plan.executors.map(({ agent }) => agent.id), [peer.id]);
  assert.deepEqual(plan.stopped.map(({ agent }) => agent.id), [ended.id]);
  const newPeer = { ...peer, id: 'new-instance' };
  assert.notEqual(directionClosePlan([machines[0], node('remote', [newPeer], 2)], assignments, 'local', root).token, plan.token);
  assert.throws(() => directionClosePlan([machines[0], node('remote', [peer], 2, { state: 'offline' })],
    assignments, 'local', root), /cannot be verified/);
});
