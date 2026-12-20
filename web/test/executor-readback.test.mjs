import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { antigravityAuthentication, claudeAuthentication, localDeliver, localReadback, terminalReadback } from '../executor-readback.mjs';

const line = '──────────────────────────';

test('terminal startup readback preserves unknown fields and rejects overlays', () => {
  const screen = { text: ['▝▜██████▀  Opus 5.5 · API Usage Billing', line, '❯', line,
    '  ⏵⏵ auto mode on'].join('\n'), cursor: 2, x: 2 };
  assert.deepEqual(terminalReadback('claude', screen), {
    inputReady: true, model: 'Opus 5.5', effort: null, permission: 'auto', authenticated: null,
  });
  assert.equal(terminalReadback('claude', { text: 'Accessing workspace:\n❯ No, exit', cursor: 1, x: 1 }).inputReady, false);
  assert.equal(terminalReadback('claude', { ...screen, text: screen.text.replace('❯', '❯ draft'), x: 7 }).inputReady, false);
  assert.equal(terminalReadback('claude', { ...screen, text: screen.text.replace(line, 'Not logged in · run /login\n' + line), cursor: 3 }).authenticated, false);
});

test('TraeX first screen reads only the verified idle placeholder and footer', () => {
  const banner = '  █ ◆ ◆ █  TRAE CLI (v0.221.0)';
  const prompt = '\x1b[1m❯\x1b[0m \x1b[2mExplain this codebase\x1b[0m';
  const rows = [banner, '', line, prompt, line, '  DeepSeek-V4-Pro medium · /tmp/work', '  ? for shortcuts'];
  const screen = { text: rows.join('\n'), cursor: 3, x: 2 };
  assert.deepEqual(terminalReadback('traex', screen), {
    inputReady: true, model: 'DeepSeek-V4-Pro', effort: 'medium', permission: null, authenticated: null,
  });
  assert.equal(terminalReadback('traex', { ...screen, text: screen.text.replace(prompt, '❯ Explain this codebase') }).inputReady, false);
  assert.equal(terminalReadback('traex', { ...screen, text: screen.text.replace(banner, 'TRAE CLI (v0.220.0)') }).inputReady, false);
  assert.equal(terminalReadback('traex', { ...screen, text: screen.text.replace(banner, banner + '\nHooks need review'), cursor: 4 }).inputReady, false);
});

test('TraeX current footer verifies the model and effort without accepting a draft', () => {
  const text = ['',
    '  █ ─ ─ █  TRAE CLI (v0.223.0)', '', line,
    '\x1b[1m❯\x1b[0m \x1b[2mExplain this codebase\x1b[0m',
    line, '  DeepSeek-V4.1-Flash-1214 medium · Context 100% unused · /work', '  ? for shortcuts'].join('\n');
  assert.deepEqual(terminalReadback('traex', { text, cursor: 4, x: 2 }), {
    inputReady: true, model: 'DeepSeek-V4.1-Flash-1214', effort: 'medium', permission: 'default', authenticated: null,
  });
  assert.equal(terminalReadback('traex', { text: text.replace('Explain this codebase', 'My draft'), cursor: 4, x: 10 }).inputReady, false);
});

test('Claude authentication checks the launched process environment', { skip: process.platform !== 'linux' }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-auth-'));
  const executable = join(directory, 'claude');
  await writeFile(executable, '#!/bin/sh\nprintf \'{"apiProvider":"firstParty","loggedIn":false}\\n\'\nexit 1\n', { mode: 0o700 });
  const env = { ...process.env, PATH: directory, HOME: directory, CLAUDE_CONFIG_DIR: join(directory, 'config') };
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) delete env[key];
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env, stdio: 'ignore' });
  await once(child, 'spawn');
  t.after(async () => {
    child.kill();
    await once(child, 'exit');
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal(await claudeAuthentication(child.pid, directory), false);
  await mkdir(env.CLAUDE_CONFIG_DIR);
  await writeFile(join(env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ apiKeyHelper: 'fixture' }));
  assert.equal(await claudeAuthentication(child.pid, directory), null);
});

test('Antigravity verifies login in the launched process environment', { skip: process.platform !== 'linux' }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-agy-auth-'));
  const executable = join(directory, 'agy');
  const env = { ...process.env, PATH: directory, HOME: directory };
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env, stdio: 'ignore' });
  await once(child, 'spawn');
  t.after(async () => {
    child.kill();
    await once(child, 'exit');
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal(await antigravityAuthentication(child.pid, directory), null);
  for (const status of [0, 1, 2]) {
    await writeFile(executable, '#!/bin/sh\n[ "$1:$2" = login:--status ] || exit 7\nexit ' + status + '\n', { mode: 0o700 });
    assert.equal(await antigravityAuthentication(child.pid, directory), [true, false, null][status]);
  }
});

test('ACP readback binds the status to the process marker and private socket', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'wb-startup-'));
  const directory = join(state, 'agy-acp');
  await mkdir(directory);
  const pid = process.pid;
  const id = randomUUID();
  const deliveryId = randomUUID();
  const message = 'first line\nsecond line\nthird line';
  const socket = join(directory, `${pid}.sock`);
  const server = createServer((client) => client.once('data', (data) => {
    const request = JSON.parse(data);
    if (request.method === 'send') {
      assert.deepEqual(request, { thread: id, method: 'send', text: message, deliveryId });
      client.end(JSON.stringify({ accepted: true }) + '\n');
    } else {
      assert.deepEqual(request, { thread: id, method: 'status' });
      client.end(JSON.stringify({ inputReady: true, model: 'model', permission: { id: 'default' } }) + '\n');
    }
  }));
  await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve));
  await chmod(socket, 0o600);
  await writeFile(join(directory, `${pid}.json`), JSON.stringify({ pid, id, cwd: state }));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(state, { recursive: true, force: true });
  });
  assert.deepEqual(await localReadback('antigravity', state, pid, state), {
    inputReady: true, model: 'model', effort: null, permission: 'default', authenticated: null,
  });
  assert.deepEqual(await localDeliver('antigravity', state, pid, state, message, deliveryId), { accepted: true });
  await assert.rejects(localDeliver('antigravity', state, pid, '/different', message, deliveryId));
  await assert.rejects(localReadback('antigravity', state, pid, '/different'));
});
