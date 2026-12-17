import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { LocalNode } from '../tmux.mjs';

const run = promisify(execFile);

test('side shell is isolated from the Agent and reused by verified identity', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-side-shell-'));
  const socket = join(dir, 'tmux.sock');
  const tmux = (...args) => run('tmux', ['-S', socket, ...args]);
  t.after(async () => { await tmux('kill-server').catch(() => {}); await rm(dir, { recursive: true, force: true }); });
  await tmux('new-session', '-d', '-s', 'fixture', '-x', '120', '-y', '40', '-c', dir);
  const node = new LocalNode({ socket });
  const [agentPane] = await node.panes();
  node.catalog = async () => ({ agents: [{ id: 'agent', pane: agentPane }] });
  const input = { agent: 'agent', pane: agentPane.key, session: agentPane.session };
  const [shell, concurrent] = await Promise.all([node.sidebarShell(input), node.sidebarShell(input)]);
  assert.notEqual(shell.pane, agentPane.pane);
  assert.equal(shell.key, concurrent.key);
  assert.equal(shell.sidebarShellFor, agentPane.key);
  assert.equal(shell.cwd, dir);
  assert.equal((await node.sidebarShell(input)).key, shell.key);
  await tmux('send-keys', '-t', shell.pane, 'printf side-shell-marker', 'Enter');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.match((await tmux('capture-pane', '-p', '-t', shell.pane)).stdout, /side-shell-marker/);
  assert.doesNotMatch((await tmux('capture-pane', '-p', '-t', agentPane.pane)).stdout, /side-shell-marker/);
  await assert.rejects(node.sidebarShell({ ...input, agent: 'wrong' }), /Agent changed/);
  const peer = new LocalNode({ socket });
  peer.catalog = node.catalog;
  const original = node.openLockedSidebarShell.bind(node);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  node.openLockedSidebarShell = async (entry) => { entered.resolve(); await release.promise; return original(entry); };
  const first = node.sidebarShell(input);
  await entered.promise;
  try { await assert.rejects(peer.sidebarShell(input), /request is in progress/); }
  finally { release.resolve(); }
  assert.equal((await first).key, shell.key);
  assert.equal((await peer.sidebarShell(input)).key, shell.key);
  await tmux('kill-pane', '-t', shell.pane);
  const replacement = await node.sidebarShell(input);
  assert.notEqual(replacement.key, shell.key);
  assert.equal(replacement.sidebarShellFor, agentPane.key);
});
