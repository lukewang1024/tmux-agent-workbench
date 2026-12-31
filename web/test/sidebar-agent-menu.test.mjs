import test from 'node:test';
import assert from 'node:assert/strict';
import { runAction } from '../sidebar-agent-menu.mjs';
import { sidebarMenu } from '../public/menu-order.js';

function fixture(extra = {}) {
  const item = { id: 'a', kind: 'codex', chatFeatures: { cliLifecycle: true }, chat: true, thread: 't',
    pane: { pane: '%1', window: '@2', key: '1.2.3.4' }, organization: { key: 'k', group: 'Work' }, ...extra };
  const machine = { id: 'local', state: 'online', agents: [item] };
  const writes = [];
  const perform = (action, ...answers) => runAction([action, 'a', '%1', '@2', 'en'], {
    print() {},
    ask() { const value = answers.shift(); return typeof value === 'function' ? value(item) : value; },
    async api(path, body) {
      if (!body) return structuredClone({ nodes: [machine] });
      writes.push({ path, body });
      return { command: 'codex', capabilities: {}, version: 'test' };
    },
  });
  return { item, machine, writes, perform };
}

test('controls follow live CLI capabilities and the selected pane', async () => {
  const { perform, item, machine, writes } = fixture();
  assert.deepEqual(sidebarMenu(item, machine), ['cli', 'organize', 'switch']);
  await perform('cli', '');
  assert.equal(writes[0].body.operation, 'inspect');
  assert.equal(writes[0].body.pane, item.pane.key);
  item.pane.teamPane = true;
  assert.ok(!sidebarMenu(item, machine).includes('switch'));
  item.stale = true;
  await assert.rejects(perform('cli'), /changed/);
});

test('organization saves one guarded edit, rejects a new thread and confirms automatic placement', async () => {
  const { perform, writes } = fixture({ organization: { key: 'k', custom: { group: 'Work' }, automaticGroup: 'App' } });
  await perform('organize', 'Title', '-', 'UI，Web', 'y', 'y');
  assert.deepEqual(writes[0], { path: 'agents/organization', body: { key: 'k', title: 'Title', group: '', tags: ['UI','Web'],
    confirmAutomatic: '["Work","App"]' } });
  await assert.rejects(perform('organize', '', '', '', item => { item.thread = 'new'; return 'y'; }), /changed/);
  assert.equal(writes.length, 1);
});

test('peer handoff and prompt share a request and never close the old pane from the menu', async () => {
  const { perform, writes } = fixture();
  await perform('switch', '1', 'keep context', 'n');
  assert.equal(writes.length, 0);
  await perform('switch', '1', 'keep context', 'y');
  assert.deepEqual(writes.map(w => w.path), ['peer-handoff','prompt']);
  assert.equal(writes[0].body.requestId, writes[1].body.requestId);
  assert.match(writes[1].body.text, /--require-accept --target traex-machine/);
  assert.match(writes[1].body.text, /keep context/);
});

test('retry and cancel use the displayed handoff marker', async () => {
  const { item, perform, writes } = fixture();
  item.pane.handoff = { profile: 'agy-machine', marker: 'm', phase: 'blocked' };
  await perform('progress', '1', 'y');
  await perform('progress', '2', 'y');
  assert.deepEqual(writes.map(w => [w.body.action, w.body.expected]), [['retry','m'],['cancel','m']]);
});
