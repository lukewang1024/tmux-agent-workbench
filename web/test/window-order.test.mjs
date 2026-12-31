import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalNode } from '../tmux.mjs';
import { Queries } from '../queries.mjs';
import { orderWindows } from '../window-order.mjs';

test('real tmux reorders Agent slots without switching focus or disturbing pins and unrelated windows', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-order-'));
  const socket = join(dir, 'test.sock');
  const tmux = (args) => execFileSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], { encoding: 'utf8' }).trim();
  tmux(['new-session', '-ds', 'test', 'sleep 60']);
  t.after(async () => {
    try { tmux(['kill-server']); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  for (let i = 1; i < 6; i++) tmux(['new-window', '-d', 'sleep 60']);
  const order = () => tmux(['list-windows', '-F', '#{window_id}']).split('\n');
  const [a, b, pin, shell, c, other] = order();
  const agents = order().map((id) => ({ id, pane: { window: id, key: id } }));
  const local = Object.create(LocalNode.prototype);
  local.tmux = tmux;
  local.queries = new Queries(() => 0);
  const cachedOrder = () => local.queries.read('sidebarSnapshot', '', order);
  assert.deepEqual(await cachedOrder(), order());
  local.catalog = async () => {
    for (const { pane } of agents) {
      const [session, key, index] = tmux(['display-message', '-p', '-t', pane.window,
        '#{session_id} #{pane_id} #{window_index}']).split(' ');
      Object.assign(pane, { session, pane: key, windowIndex: Number(index) });
    }
    return { snapshotAvailable: true, agents: agents.filter((item) => item.id !== shell),
      pinnedAgents: [agents[5], agents[2]].map((item) => ({ ...item, pinOrderKey: item.id })) };
  };
  const move = (id, relative, before) => local.orderAgentWindow({ agent: id, pane: id,
    relative: { agent: relative, pane: relative }, before });
  await move(c, a, true);
  assert.deepEqual(await cachedOrder(), order());
  assert.deepEqual(order(), [c, a, pin, shell, b, other]);
  assert.equal(tmux(['display-message', '-p', '#{window_id}']), a);
  await move(c, b, false);
  assert.deepEqual(order(), [a, b, pin, shell, c, other]);
  await assert.rejects(move(a, pin, false));
  local.coreCommand = async () => {};
  assert.deepEqual(await cachedOrder(), order());
  await local.movePinnedAgent({ active: [pin, other], source: other, target: pin, before: true });
  assert.deepEqual(await cachedOrder(), order());
  assert.deepEqual(order(), [a, b, other, shell, c, pin]);
  const stale = [agents[1].pane, agents[0].pane];
  tmux(['swap-window', '-d', '-s', a, '-t', c]);
  await assert.rejects(orderWindows(tmux, stale));
  assert.deepEqual(order(), [c, b, other, shell, a, pin]);
});
