import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DirectionRoster } from '../direction-roster.mjs';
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

test('a pending card handoff does not put its live Executor back under the source Owner', () => {
  const nextOwner = { ...owner, id: 'next-owner', direction: 'new-direction' };
  const moved = { ...executor, id: 'moved-executor', direction: nextOwner.direction, pane: { pane: '%2' } };
  const oldAssignment = { ...assignment, executorNode: 'local', executorDirection: owner.direction };
  const tree = directionForest([node('local', [owner, nextOwner, moved], 1)], [oldAssignment], () => false);
  assert.deepEqual(tree.find(({ agent }) => agent.id === owner.id).children, []);
  assert.equal(tree.find(({ agent }) => agent.id === nextOwner.id).children[0].agent, moved);
});

test('a same-node subdirection retains its tmux parent and cyclic relationships stay visible', () => {
  const parent = { ...executor, id: 'parent', direction: owner.direction, pane: { pane: '%2' } };
  const child = { ...executor, id: 'child', direction: owner.direction, pane: { pane: '%3', directionParent: '%2' } };
  const tree = directionForest([node('local', [owner, parent, child], 1)], [], () => false);
  assert.equal(tree[0].children[0].children[0].agent.id, 'child');
  const cycle = directionForest([node('local', [{ ...parent, pane: { pane: '%2', directionParent: '%3' } }, child], 1)], [], () => false);
  assert.equal(cycle.length, 2);
});

test('pinned Executors and pin-only records remain visible in their saved order', () => {
  const pinnedOnly = { id: 'standalone-pin', title: 'Terminal', state: 'unknown' };
  const pinnedExecutor = { ...executor, pinOrderKey: 'executor-pin' };
  const machines = [
    node('local', [owner], 1),
    node('remote', [executor], 1, { pinnedAgents: [pinnedOnly, pinnedExecutor] }),
  ];
  for (const scope of [machines, machines.slice(1)]) {
    const tree = directionForest(scope, [assignment], () => true, 'prioritized');
    assert.deepEqual(tree.map(({ agent, pin }) => [agent.id, pin]), [[pinnedOnly.id, 0], [executor.id, 1]]);
  }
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
