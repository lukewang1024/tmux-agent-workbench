import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalNode } from '../tmux.mjs';

test('terminal mouse input preserves bytes while excluding concurrent writes', async () => {
  const node = new LocalNode({ core: '/bin/false' });
  const pane = { key: '1.2.3.4', pane: '%3' };
  node.watches.set('terminal', { pane });
  node.verify = async (value) => value;
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let sent;
  node.tmux = async (args) => { sent = args; started.resolve(); await finish.promise; return ''; };
  const first = node.watchInput('terminal', '\x1b[M \xbf!', { binary: true });
  try {
    await started.promise;
    await assert.rejects(node.watchInput('terminal', 'x'), { status: 409 });
    assert.deepEqual(sent, ['send-keys', '-t', '%3', '-H', '1b', '5b', '4d', '20', 'bf', '21']);
  } finally {
    finish.resolve();
    await first;
  }
  assert.equal(node.terminalControls.has(pane.key), false);
  await assert.rejects(node.watchInput('terminal', '\x1b[M \xbf!', { binary: true, submit: true }), { status: 400 });
});
