import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';

test('only the identical queued notice is treated as a retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-notice-'));
  const socket = join(root, 'app-server-control', 'app-server-control.sock');
  await mkdir(join(root, 'app-server-control'));
  const server = createServer();
  const websocket = new WebSocketServer({ server });
  const thread = randomUUID();
  const first = `[Workbench message] ${JSON.stringify({ id: randomUUID(), recipient: { thread } })}\nFirst progress`;
  const next = `[Workbench message] ${JSON.stringify({ id: randomUUID(), recipient: { thread } })}\nNext progress`;
  const input = (text) => ({ id: randomUUID(), input: [{ type: 'text', text }] });
  const data = [input(first), input('Human message')];
  websocket.on('connection', (client) => client.on('message', (raw) => {
    const message = JSON.parse(raw);
    if (message.id) client.send(JSON.stringify({
      id: message.id,
      result: message.method === 'thread/queue/list' ? { data, nextCursor: null } : {},
    }));
  }));
  await new Promise((resolve) => server.listen(socket, resolve));
  const check = (body) => new Promise((resolve, reject) => {
    const digest = createHash('sha256').update(body).digest('hex');
    const child = spawn(process.execPath, ['web/queued-notice.mjs', thread, digest], {
      cwd: new URL('../..', import.meta.url),
      env: { ...process.env, CODEX_HOME: root, WORKBENCH_WEB_CODEX_SOCKET: join(root, 'unrelated.sock') },
      stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('exit', resolve);
  });
  try {
    assert.equal(await check(first), 0);
    assert.equal(await check(next), 1);
    assert.equal(await check(first.replace('First progress', 'Changed progress')), 1);
    data.shift();
    assert.equal(await check(first), 1);
  } finally {
    websocket.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
