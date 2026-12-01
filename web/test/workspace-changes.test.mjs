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
  assert.equal(changes.observe([{ ...machine, pinnedAgents: [agent] }]), true);
  assert.equal(changes.pinPending(payload), false);

  const unpin = changes.begin('pin', { ...payload, pinned: false });
  const renamed = { ...agent, title: 'Renamed while unpinning' };
  changes.observe([{ ...machine, agents: [renamed], pinnedAgents: [renamed] }]);
  assert.deepEqual(changes.view()[0].pinnedAgents, []);
  changes.rollback(unpin);
  assert.deepEqual(changes.view()[0].pinnedAgents, [renamed]);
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

test('create acknowledgments are projected until each separate result is observed', () => {
  const changes = new WorkspaceChanges();
  changes.observe([machine]);
  const launch = changes.begin('agent', { node: machine.id }, 'New Session');
  const createPane = changes.begin('pane', { node: machine.id, session: session.id });
  assert.deepEqual(changes.view()[0].pendingAgents, ['New Session']);
  assert.equal(changes.view()[0].sessions[0].pendingPanes, 1);

  const newPane = { key: '1.2.5.6', pane: '%5', window: '@2', windowIndex: 2, windowName: 'Shell' };
  changes.commit(createPane, newPane);
  changes.observe([machine]);
  assert.deepEqual(changes.view()[0].sessions[0].windows[1].panes, [newPane]);
  const newAgent = { ...agent, id: 'agent-2', pane: { key: '1.2.7.8' } };
  changes.commit(launch, { pane: newAgent.pane });
  assert.deepEqual(changes.view()[0].pendingAgents, ['New Session']);
  assert.equal(changes.observe([{ ...machine, agents: [agent, newAgent] }]), true);
  assert.equal(changes.view()[0].pendingAgents, undefined);
  assert.equal(changes.view()[0].sessions[0].windows.length, 2);
});
