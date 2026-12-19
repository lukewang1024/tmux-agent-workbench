import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const tmuxModule = new URL('../tmux.mjs', import.meta.url).href;
const now = 1_800_000_000;
const quota = (updated_at, used_percent) => ({
  updated_at, payload: { rate_limits: { primary: { used_percent, window_minutes: 10080 } } },
});

test('Usage keeps the newest successful cache across gateway processes and bounds automatic probes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = join(root, 'tmux-agent-workbench', 'usage');
  const shared = join(cache, 'codex-limits.json');
  const mirror = join(cache, 'codex-limits.web.json');
  const command = join(root, 'usage.py');
  const result = join(root, 'result.json');
  const calls = join(root, 'calls');
  await mkdir(cache, { recursive: true });
  await writeFile(shared, JSON.stringify(quota(now - 601, 40)));
  await writeFile(command, `from pathlib import Path
root = Path(__file__).parent
with (root / 'calls').open('a') as log:
    log.write('query\\n')
print((root / 'result.json').read_text())
`);

  async function inGateway(scenario) {
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', `
      import { writeFile } from 'node:fs/promises';
      const { LocalNode } = await import(${JSON.stringify(tmuxModule)});
      let clock = ${now} * 1000;
      Date.now = () => clock;
      const node = new LocalNode({ usage: ${JSON.stringify(command)} });
      const read = () => node.request('usage', { refresh: false });
      const auto = () => node.request('usage', { refresh: true, automatic: true });
      const manual = () => node.request('usage', { refresh: true });
      const result = ${JSON.stringify(result)};
      ${scenario}
    `], { env: { ...process.env, XDG_STATE_HOME: root }, timeout: 10_000 });
    return JSON.parse(stdout);
  }
  const fresh = quota(now, 88);
  await writeFile(result, JSON.stringify(fresh));
  await mkdir(join(cache, 'codex.refresh-lock'));
  const [old, first, concurrent, throttled] = await inGateway(`
    const old = await read();
    const [first, concurrent] = await Promise.all([auto(), auto()]);
    console.log(JSON.stringify([old, first, concurrent, await auto()]));
  `);
  assert.deepEqual(old, { ...quota(now - 601, 40), stale: true });
  for (const response of [first, concurrent, throttled]) assert.deepEqual(response, { ...fresh, stale: false });
  assert.deepEqual(JSON.parse(await readFile(mirror)), fresh);
  assert.deepEqual(JSON.parse(await readFile(shared)), quota(now - 601, 40));
  assert.deepEqual(await inGateway('console.log(JSON.stringify(await read()));'), { ...fresh, stale: false });
  assert.equal(await readFile(calls, 'utf8'), 'query\n');

  await rm(join(cache, 'codex.refresh-lock'), { recursive: true });
  await writeFile(result, JSON.stringify(quota(now - 30, 45)));
  const next = quota(now + 62, 95);
  const [older, failed, backoff, recovered] = await inGateway(`
    const older = await manual();
    clock += 61_000;
    await writeFile(result, '{}');
    const failed = await auto();
    const backoff = await auto();
    clock += 1_000;
    await writeFile(result, ${JSON.stringify(JSON.stringify(next))});
    console.log(JSON.stringify([older, failed, backoff, await manual()]));
  `);
  assert.deepEqual(older, { ...fresh, stale: false });
  assert.deepEqual(failed, { ...fresh, stale: true, refresh_failed: true, failure_reason: 'invalid_response' });
  assert.deepEqual(backoff, { ...fresh, stale: true, refresh_failed: true, failure_reason: 'invalid_response' });
  assert.deepEqual(recovered, { ...next, stale: false });
  assert.equal(await readFile(calls, 'utf8'), 'query\n'.repeat(4));
  assert.deepEqual(JSON.parse(await readFile(shared)), next);
  assert.deepEqual(JSON.parse(await readFile(mirror)), next);

  await writeFile(shared, JSON.stringify(quota(now + 1, 40)));
  const restarted = await inGateway(`clock += 62_000; console.log(JSON.stringify(await auto()));`);
  assert.deepEqual(restarted, { ...next, stale: false });
  assert.equal(await readFile(calls, 'utf8'), 'query\n'.repeat(4));
  const expired = quota(now + 62, 95);
  expired.payload.rate_limits.primary.resets_at = now - 100;
  await writeFile(shared, JSON.stringify(expired));
  await writeFile(mirror, JSON.stringify(expired));
  assert.deepEqual(await inGateway('clock += 62_000; console.log(JSON.stringify(await read()));'),
    { ...expired, stale: true, reset_expired: true });
});

test('direct CLI launch finds its quota sampler without wrapper environment', async (t) => {
  const { spawn } = await import('node:child_process');
  const { createServer } = await import('node:net');
  const { chmod, cp, symlink } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'wb-direct-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const codex = join(root, 'codex');
  await writeFile(codex, `#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    if msg.get('id') == 1:
        print(json.dumps({'id': 1, 'result': {}}), flush=True)
    if msg.get('id') == 2:
        print(json.dumps({'id': 2, 'result': {'rateLimits': {'primary': {'usedPercent': 42, 'windowDurationMins': 300}}}}), flush=True)
`);
  await chmod(codex, 0o755);
  const port = await new Promise((resolve, reject) => {
    const socket = createServer().listen(0, '127.0.0.1', () => {
      const port = socket.address().port;
      socket.close(() => resolve(port));
    });
    socket.on('error', reject);
  });
  const source = new URL('..', import.meta.url).pathname;
  const staged = join(root, 'web-only');
  await cp(source, staged, { recursive: true, filter: (path) => !path.includes('/node_modules') });
  await symlink(join(source, 'node_modules'), join(staged, 'node_modules'));
  const env = { ...process.env, PATH: root + ':' + process.env.PATH, XDG_STATE_HOME: root };
  delete env.WORKBENCH_WEB_USAGE;
  const child = spawn(process.execPath, [join(staged, 'cli.mjs'), 'serve',
    '--origin', `http://localhost:${port}`, '--listen', `127.0.0.1:${port}`, '--state', join(root, 'web')],
  { env, stdio: 'ignore' });
  t.after(async () => { if (child.exitCode === null) { child.kill(); await new Promise((resolve) => child.once('exit', resolve)); } });
  let response;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { response = await fetch(`http://localhost:${port}/api/usage`, { method: 'POST', headers: { Origin: `http://localhost:${port}` } }); break; }
    catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
  }
  assert.ok(response, 'gateway started');
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.payload.rate_limits.primary.used_percent, 42);
  assert.equal(result.stale, false);
});
