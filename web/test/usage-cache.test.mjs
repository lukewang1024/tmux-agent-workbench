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
  assert.deepEqual(failed, { ...fresh, stale: true });
  assert.deepEqual(backoff, { ...fresh, stale: true });
  assert.deepEqual(recovered, { ...next, stale: false });
  assert.equal(await readFile(calls, 'utf8'), 'query\n'.repeat(4));
  assert.deepEqual(JSON.parse(await readFile(shared)), next);
  assert.deepEqual(JSON.parse(await readFile(mirror)), next);

  await writeFile(shared, JSON.stringify(quota(now + 1, 40)));
  const restarted = await inGateway(`clock += 62_000; console.log(JSON.stringify(await auto()));`);
  assert.deepEqual(restarted, { ...next, stale: false });
  assert.equal(await readFile(calls, 'utf8'), 'query\n'.repeat(4));
});
