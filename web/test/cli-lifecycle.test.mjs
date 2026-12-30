import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { CliLifecycle, signInLink } from '../cli-lifecycle.mjs';
import { Queries } from '../queries.mjs';

async function fixture(t, kind, command) {
  const dir = await mkdtemp(join(tmpdir(), 'cli-probe-'));
  const entry = { kind, state: 'idle', thread: 'fixture' };
  const node = { chatAgent: async () => entry, agentProcesses: new WeakMap(), agentHistories: new WeakMap(),
    queries: new Queries(), env: { PATH: dir }, catalog: async () => ({ agents: [entry] }) };
  const lifecycle = new CliLifecycle(node);
  t.after(async () => { lifecycle.close(); await rm(dir, { recursive: true }); });
  await writeFile(join(dir, command), `#!${process.execPath}
switch (process.argv.slice(2).join(' ')) {
  case '--version': console.log('CLI 1.5.29'); break;
  case 'auth status --json': console.log(JSON.stringify({ loggedIn: false, email: 'private@example.com' })); process.exit(1); break;
  case 'login --status':
  case 'login status': console.error('Not logged in'); process.exit(1); break;
  case 'login --sso-device':
    console.log('https://login.example.test/device\\nUser code: ABCD-1234');
    setTimeout(() => {}, 5000); break;
  case 'login --device-auth':
    console.log('https://auth.openai.com/codex/device\\nABCD-1234');
    setTimeout(() => {}, 5000); break;
  case 'auth list --pure': console.log('2 credentials'); break;
  case 'login --no-browser':
  case 'auth login --claudeai':
    console.log('https://invalid.test/oauth?client_id=bad');
    console.log('https://' + (process.argv[2] === 'auth' ? 'claude.ai' : 'accounts.google.com') + '/oauth/authorize?client_id=test');
    process.stdin.on('data', (data) => process.exit(data.toString().trim() === 'fixture' ? 0 : 1)); break;
  case 'update --self --no-approve':
  case 'update': break;
  default: process.exit(2);
}`, { mode: 0o700 });
  const call = (operation, rest = {}) => lifecycle.handle({ agent: 'test', pane: '1.2.3.4', thread: 'fixture', operation, ...rest });
  const poll = async (job) => {
    for (let i = 0; i < 100; i++) {
      const res = await call('poll', { job });
      if (!['running', 'submitted'].includes(res.phase)) return res;
      await delay(25);
    }
    assert.fail('fixture timed out');
  };
  return { entry, node, call, poll };
}

test('CLI update rechecks idleness and consumes approval once', async (t) => {
  const { entry, node, call, poll } = await fixture(t, 'antigravity', 'agy');
  node.agentHistories.set(entry, { socket: 'local', features: { interactions: true, steering: true } });
  const info = await call('inspect');
  assert.equal(info.version, '1.5.29');
  assert.ok(info.capabilities.steering && info.capabilities.questions && info.update);
  const { ticket } = info;
  await assert.rejects(call('update', { ticket: 'fake' }));
  await assert.rejects(call('shell', { ticket }));
  entry.state = 'working';
  assert.equal((await call('inspect')).update, false);
  await assert.rejects(call('update', { ticket }));
  entry.state = 'idle';
  const { job } = await call('update', { ticket });
  assert.equal((await poll(job)).phase, 'finished');
  await assert.rejects(call('update', { ticket }));
});

test('device flow stays bound to the selected agent and job and supports cancellation', async (t) => {
  const { call, poll } = await fixture(t, 'codex', 'codex');
  const info = await call('inspect');
  assert.equal(info.auth, 'disconnected');
  assert.ok(info.login);
  const { job } = await call('login', info);
  await assert.rejects(call('poll', { agent: 'another', job }));
  await assert.rejects(call('login', info));
  assert.deepEqual(await poll(job), { phase: 'device', code: 'ABCD-1234' });
  assert.equal((await call('cancel', { job })).phase, 'cancelled');
  await assert.rejects(call('poll', { job }));
});

for (const [kind, command] of Object.entries({ claude: 'claude', opencode: 'opencode', pi: 'pi', dsh: 'dsh', trae: 'traex' })) {
  test(kind + ' advertises only supported lifecycle operations', async (t) => {
    const { call } = await fixture(t, kind, command);
    const info = await call('inspect');
    assert.equal(info.command, command);
    assert.equal(info.version, '1.5.29');
    assert.equal(info.update, ['claude', 'opencode', 'trae', 'pi'].includes(kind));
    assert.equal(info.login, ['trae', 'claude'].includes(kind));
    assert.equal(info.auth, ['claude', 'trae'].includes(kind) ? 'disconnected' : kind === 'opencode' ? 'configured' : null);
    assert.ok(!JSON.stringify(info).includes('private@example.com'));
    if (!info.login) await assert.rejects(call('login', { ticket: info.ticket }));
    if (kind === 'pi') assert.ok((await call('update', { ticket: info.ticket })).job);
    if (!info.update) await assert.rejects(call('update', { ticket: info.ticket }));
  });
}

test('a custom session without a default installation still shows capabilities and forbids mutations', async (t) => {
  const { call, node } = await fixture(t, 'codex', 'custom-codex');
  node.env.PATH = '';
  const info = await call('inspect');
  assert.equal(info.version, null);
  assert.equal(info.capabilities.images, true);
  assert.equal(info.ticket, undefined);
  await assert.rejects(call('login', { ticket: 'stale' }));
});

for (const [kind, command] of [['antigravity', 'agy'], ['claude', 'claude']]) {
  test(kind + ' authorization is one-shot and confined to provider and job', async (t) => {
    const { call, poll } = await fixture(t, kind, command);
    const info = await call('inspect');
    const { job } = await call('login', info);
    const pending = await poll(job);
    assert.equal(pending.phase, 'authorization');
    assert.equal(new URL(pending.link).host, command === 'agy' ? 'accounts.google.com' : 'claude.ai');
    await assert.rejects(call('authorize', { job, answer: 'fixture\nmore' }));
    await assert.rejects(call('authorize', { job: 'other', answer: 'fixture' }));
    await call('authorize', { job, answer: 'fixture' });
    await assert.rejects(call('authorize', { job, answer: 'fixture' }));
    assert.equal((await poll(job)).phase, 'finished');
    assert.equal(signInLink(command, 'https://accounts.google.com.test/oauth?client_id=x\n'), undefined);
  });
}

test('TraeX device authentication limits links and supports cancellation', async (t) => {
  const previous = process.env.WORKBENCH_TRAEX_LOGIN_HOSTS;
  process.env.WORKBENCH_TRAEX_LOGIN_HOSTS = 'login.example.test';
  t.after(() => {
    if (previous === undefined) delete process.env.WORKBENCH_TRAEX_LOGIN_HOSTS;
    else process.env.WORKBENCH_TRAEX_LOGIN_HOSTS = previous;
  });
  const { call, poll } = await fixture(t, 'trae', 'traex');
  const info = await call('inspect');
  const { job } = await call('login', info);
  const result = await poll(job);
  assert.equal(result.phase, 'device');
  assert.equal(result.link, 'https://login.example.test/device');
  assert.equal(result.code, 'ABCD-1234');
  await call('cancel', { job });
});
