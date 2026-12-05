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
