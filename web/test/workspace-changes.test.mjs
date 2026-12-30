import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { WorkspaceChanges } from '../public/workspace-changes.js';

const pane = { key: '1.2.3.4', pane: '%3', window: '@1' };
const agent = { id: 'agent-1', title: 'First', pane, state: 'idle' };
const session = { id: '$1', pane, windows: [{ id: pane.window, panes: [pane] }] };
const machine = {
  id: 'local', snapshotAvailable: true, agents: [agent], sessions: [session],
  pinnedAgents: [], sidebar: { pinnedSessions: [], stats: [{ state: 'idle', count: 1 }] },
};

test('pin feedback stays visible across older catalogs and rollback uses the latest catalog', () => {
  const changes = new WorkspaceChanges();
  const payload = { node: machine.id, scope: 'agent', target: pane.window, pane: pane.key, pinned: true };
  changes.observe([machine]);
  const pin = changes.begin('pin', payload);
  assert.deepEqual(changes.view()[0].pinnedAgents, [agent]);
  assert.equal(changes.pinPending(payload), true);
  changes.commit(pin, {});
  assert.equal(changes.observe([machine]), false);
  assert.deepEqual(changes.view()[0].pinnedAgents, [agent]);
  assert.equal(changes.observe([{ ...machine, catalogStale: true, pinnedAgents: [agent] }]), false);
  assert.equal(changes.pinPending(payload), true);
  assert.equal(changes.observe([{ ...machine, pinnedAgents: [agent] }]), true);
  assert.equal(changes.pinPending(payload), false);

  const unpin = changes.begin('pin', { ...payload, pinned: false });
  const renamed = { ...agent, title: 'Renamed while unpinning' };
  changes.observe([{ ...machine, agents: [renamed], pinnedAgents: [renamed] }]);
  assert.deepEqual(changes.view()[0].pinnedAgents, []);
  changes.rollback(unpin);
  assert.deepEqual(changes.view()[0].pinnedAgents, [renamed]);
});

test('a bodyless conditional poll still expires unconfirmed edits against the last observed catalog', () => {
  const changes = new WorkspaceChanges();
  changes.observe([machine]);
  const edit = changes.begin('pin', { node: 'local', scope: 'agent', target: pane.window, pane: pane.key, pinned: true });
  changes.commit(edit);
  assert.equal(changes.observe(), false);
  assert.deepEqual(changes.view()[0].pinnedAgents, [agent]);
  edit.expires = Date.now() - 1;
  assert.equal(changes.observe(), true);
  assert.deepEqual(changes.view(), [machine]);
});

test('closing an Agent keeps the tmux Pane while closing the Pane removes its empty Session', () => {
  const changes = new WorkspaceChanges();
  changes.observe([{ ...machine, pinnedAgents: [agent] }]);
  const target = { node: machine.id, pane: pane.key };
  const closeAgent = changes.begin('close', { ...target, scope: 'agent', agent: agent.id });
  const [withoutAgent] = changes.view();
  assert.deepEqual(withoutAgent.agents, []);
  assert.deepEqual(withoutAgent.pinnedAgents, []);
  assert.deepEqual(withoutAgent.sessions, [session]);
  assert.equal(withoutAgent.sidebar.stats[0].count, 0);
  changes.rollback(closeAgent);
  const closePane = changes.begin('close', { ...target, scope: 'pane' });
  assert.deepEqual(changes.view()[0].sessions, []);
  changes.rollback(closePane);
  assert.deepEqual(changes.view()[0].sessions, [session]);
});

test('an Agent close hides its temporary Terminal pin without hiding other pins or the Session', () => {
  const changes = new WorkspaceChanges();
  const terminal = { id: pane.window, kind: 'shell', pane: { ...pane, key: '1.2.5.4', pane: '%5' } };
  const other = { id: '@2', kind: 'shell', pane: { key: '1.2.6.4', pane: '%6', window: '@2' } };
  const replacement = { ...agent, id: 'agent-2' };
  const live = { ...machine, pinnedAgents: [agent, other] };
  const transitioning = { ...live, agents: [], pinnedAgents: [terminal, other] };
  const payload = { node: machine.id, scope: 'agent', agent: agent.id, pane: pane.key, window: pane.window };

  changes.observe([live]);
  const failed = changes.begin('close', payload);
  changes.observe([transitioning]);
  assert.deepEqual(changes.view()[0].pinnedAgents, [other]);
  changes.observe([live]);
  changes.rollback(failed);
  assert.deepEqual(changes.view()[0].pinnedAgents, [agent, other]);

  const close = changes.begin('close', payload);
  changes.commit(close);
  assert.equal(changes.observe([transitioning]), false);
  assert.deepEqual(changes.view()[0].pinnedAgents, [other]);
  assert.deepEqual(changes.view()[0].sessions, [session]);
  assert.equal(changes.observe([{ ...live, agents: [replacement], pinnedAgents: [replacement, other] }]), true);
  assert.deepEqual(changes.view()[0].pinnedAgents, [replacement, other]);
});


test('closed Agent stays hidden across delayed stale catalogs and reconnect until confirmed', () => {
  const changes = new WorkspaceChanges();
  const payload = { node: machine.id, scope: 'agent', agent: agent.id, pane: pane.key, window: pane.window };
  const terminal = { id: pane.window, kind: 'shell', pane };
  const oldNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  try {
    changes.observe([{ ...machine, pinnedAgents: [agent] }]);
    changes.commit(changes.begin('close', payload));
    now += 60_000;
    changes.observe([{ ...machine, catalogStale: true, pinnedAgents: [agent] }]);
    assert.deepEqual(changes.view()[0].pinnedAgents, []);
    changes.observe([{ ...machine, agents: [], pinnedAgents: [terminal] }]);
    assert.deepEqual(changes.view()[0].pinnedAgents, []);
    const replacement = { ...agent, id: 'agent-2' };
    changes.observe([{ ...machine, agents: [replacement], pinnedAgents: [replacement] }]);
    assert.deepEqual(changes.view()[0].pinnedAgents, [replacement]);
  } finally { Date.now = oldNow; }
});


test('a failed explicit repin does not revive a closed Agent fallback', () => {
  const changes = new WorkspaceChanges();
  const terminal = { id: pane.window, kind: 'shell', pane };
  changes.observe([{ ...machine, agents: [], pinnedAgents: [terminal] }]);
  changes.commit(changes.begin('close', { node: machine.id, scope: 'agent', agent: agent.id, pane: pane.key, window: pane.window }));
  const payload = { node: machine.id, scope: 'agent', target: pane.window, pane: pane.key, pinned: true };
  const failed = changes.begin('pin', payload);
  changes.rollback(failed);
  assert.deepEqual(changes.view()[0].pinnedAgents, []);
  const successful = changes.begin('pin', payload);
  changes.commit(successful);
  assert.deepEqual(changes.view()[0].pinnedAgents, [terminal]);
});


test('a confirmed still-live Agent reappears when close does not complete', () => {
  const changes = new WorkspaceChanges();
  const oldNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  try {
    const live = { ...machine, pinnedAgents: [agent] };
    changes.observe([live]);
    changes.commit(changes.begin('close', { node: machine.id, scope: 'agent', agent: agent.id, pane: pane.key, window: pane.window }));
    now += 60_000;
    changes.observe([{ ...live, catalogStale: true }]);
    assert.deepEqual(changes.view()[0].agents, []);
    changes.observe([{ ...live, agents: [] }]);
    assert.deepEqual(changes.view()[0].pinnedAgents, [agent]);
    changes.observe([live]);
    assert.deepEqual(changes.view()[0].agents, [agent]);
    assert.deepEqual(changes.view()[0].pinnedAgents, [agent]);
  } finally { Date.now = oldNow; }
});

test('rapid pins paint immediately, serialize writes and settle together across stale reads', async () => {
  const changes = new WorkspaceChanges();
  const second = { id: 'second', pane: { window: '@2', key: '1.2.4.5' } };
  const live = { ...machine, agents: [agent, second] };
  changes.observe([live]);
  const gate = Promise.withResolvers();
  const calls = [];
  const start = (item) => {
    const edit = changes.begin('pin', { node: machine.id, scope: 'agent', target: item.pane.window,
      pane: item.pane.key, pinned: true });
    return changes.send(edit, async () => {
      calls.push(item.id);
      await gate.promise;
    }).then(() => changes.commit(edit));
  };
  const writes = [start(agent), start(second)];
  assert.deepEqual(calls, [agent.id]);
  assert.deepEqual(changes.view()[0].pinnedAgents, [second, agent]);
  gate.resolve();
  await Promise.all(writes);
  assert.deepEqual(calls, [agent.id, second.id]);
  assert.equal(changes.observe([{ ...live, pinnedAgents: [agent, second] }]), false);
  assert.deepEqual(changes.view()[0].pinnedAgents, [second, agent]);
  assert.equal(changes.observe([{ ...live, pinnedAgents: [second, agent] }]), true);
  changes.observe([live]);
  assert.deepEqual(changes.view()[0].pinnedAgents, []);
});
