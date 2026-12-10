import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import { connectAgentAcp, connectDshAcp } from '../acp-session.mjs';

const cwd = join(tmpdir(), 'dsh-workspace');
const id = 'operator-chosen-session';
const options = (model = 'flash', effort = 'high') => [
  { id: 'model', type: 'select', currentValue: model,
    options: [{ group: 'dsh', name: 'DeepSeek', options: [{ value: 'flash', name: 'Flash' }, { value: 'pro', name: 'Pro' }] }] },
  { id: 'reasoning_effort', type: 'select', currentValue: effort,
    options: [{ value: 'high', name: 'High' }, { value: 'max', name: 'Max' }] },
];
const initialize = {
  protocolVersion: 1, agentInfo: { name: 'deepseek-harness-acp' },
  agentCapabilities: { sessionCapabilities: { close: {}, resume: {} }, promptCapabilities: { image: false } },
};

function mocked(t, handle, greeting = initialize) {
  const input = new PassThrough();
  const output = new PassThrough();
  const calls = [];
  const responses = new Map();
  const lines = createInterface({ input });
  t.after(() => {
    lines.close();
    input.destroy();
    output.destroy();
  });
  const frame = (fields, splitText) => {
    const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n');
    if (!splitText) return output.write(bytes);
    const offset = bytes.indexOf(splitText) + 1;
    assert(offset > 0);
    output.write(bytes.subarray(0, offset));
    output.write(bytes.subarray(offset));
  };
  const reply = (request, result) => frame({ id: request.id, result });
  const event = (sessionId, update, splitText) => frame({ method: 'session/update', params: { sessionId, update } }, splitText);
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    if (!message.method) {
      responses.set(message.id, message);
      return;
    }
    calls.push(message);
    if (message.method === 'initialize') reply(message, greeting);
    else if (message.method === 'session/close') reply(message, {});
    else handle(message, { frame, reply, event });
  });
  return { input, output, calls, responses, frame, reply, event,
    connect: (session = 'new', extra) => connectDshAcp({ input, output, cwd, session, requestTimeoutMs: 1000, ...extra }) };
}

test('opens an explicit session and serializes validated model and effort changes', async (t) => {
  const fake = mocked(t, (request, { reply }) => {
    if (request.method === 'session/new') reply(request, { sessionId: id, configOptions: options() });
    else if (request.params.configId === 'model') reply(request, { configOptions: options('pro') });
    else reply(request, { configOptions: options('pro', 'max') });
  });
  const session = await fake.connect();
  assert.equal(session.id, id);
  assert.deepEqual(fake.calls[1].params, { cwd, mcpServers: [] });
  assert.deepEqual(session.features, { model: true, effort: true, images: false, permissions: false, mode: false });
  assert.deepEqual(session.settings().model.options[1], { value: 'pro', label: 'Pro', group: 'DeepSeek' });
  session.settings().model.current = 'untrusted UI edit';
  assert.equal(session.settings().model.current, 'flash');
  await assert.rejects(session.setModel('unadvertised-model'), /did not advertise/);
  await Promise.all([session.setModel('pro'), session.setEffort('max')]);
  assert.deepEqual(fake.calls.slice(2).map(({ params }) => params), [
    { sessionId: id, configId: 'model', value: 'pro' },
    { sessionId: id, configId: 'reasoning_effort', value: 'max' },
  ]);
  assert.equal(session.settings().model.current, 'pro');
  assert.equal(session.settings().effort.current, 'max');
  assert.equal(session.close(), session.close());
  await session.close();
  await assert.rejects(session.prompt('too late'), /closed/);
});

test('resumes only the supplied ID and never falls back to creating a session', async (t) => {
  const fake = mocked(t, (request, { frame }) => {
    assert.equal(request.method, 'session/resume');
    assert.deepEqual(request.params, { sessionId: id, cwd, mcpServers: [] });
    frame({ id: request.id, error: { code: -32602, message: 'session is already active' } });
  });
  await assert.rejects(fake.connect({ id }), { message: /already active/, rpcCode: -32602 });
  assert.deepEqual(fake.calls.map(({ method }) => method), ['initialize', 'session/resume']);
});

test('requires an explicit session selection and rejects a conflicting resume result', async (t) => {
  const fake = mocked(t, (request, { reply }) => {
    assert.equal(request.method, 'session/resume');
    reply(request, { sessionId: 'another-session' });
  });
  await assert.rejects(fake.connect({}), /explicit ACP session selection/);
  assert.equal(fake.calls.length, 0);
  await assert.rejects(fake.connect({ id }), /did not confirm the selected session/);
  assert.deepEqual(fake.calls.map(({ method }) => method), ['initialize', 'session/resume']);
});

test('a timed-out Antigravity prompt reports the shared ACP operation', async (t) => {
  const fake = mocked(t, (request, { reply }) => {
    if (request.method === 'session/new') reply(request, { sessionId: id });
  }, { ...initialize, agentInfo: { name: 'Antigravity ACP Server' } });
  const session = await connectAgentAcp({ provider: 'antigravity', input: fake.input, output: fake.output, cwd,
    session: 'new', promptTimeoutMs: 30 });
  await assert.rejects(session.prompt('fixture input'), { message: 'ACP request timed out (session/prompt).' });
  assert.deepEqual(fake.calls.map(({ method }) => method), ['initialize', 'session/new', 'session/prompt']);
});

test('prompt routes only this session’s text, declines permission, and reports the stop reason', async (t) => {
  const fake = mocked(t, (request, { reply }) => {
    if (request.method === 'session/new') reply(request, { sessionId: id });
    else assert.equal(request.method, 'session/prompt');
  });
  const session = await fake.connect();
  assert.deepEqual(session.settings(), { model: null, effort: null });
  await assert.rejects(session.prompt([{ type: 'image' }]), /non-empty text/);

  const observed = [];
  const prompt = session.prompt('fixture input', { onText: (text) => observed.push(text) });
  await assert.rejects(session.prompt('second prompt'), /already processing/);
  const request = fake.calls.at(-1);
  assert.deepEqual(request.params, { sessionId: id, prompt: [{ type: 'text', text: 'fixture input' }] });
  const chunk = (text) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  fake.event('different-session', chunk('unrelated'));
  fake.event(id, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'reasoning' } });
  fake.event(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'image' } });
  fake.event(id, chunk('你好'), '好');
  fake.event(id, chunk(' Workbench'));
  fake.event(id, { sessionUpdate: 'config_option_update', configOptions: options('pro') });
  fake.frame({ id: 'approval', method: 'session/request_permission',
    params: { sessionId: id, options: [{ optionId: 'unsafe', kind: 'allow_always' }] } });
  fake.frame({ id: 'other', method: 'fs/read_text_file', params: { path: '/would-be-read' } });
  fake.reply(request, { stopReason: 'end_turn' });

  assert.deepEqual(await prompt, { text: '你好 Workbench', stopReason: 'end_turn' });
  assert.deepEqual(observed, ['你好', ' Workbench']);
  assert.equal(session.settings().model.current, 'pro');
  assert.deepEqual(fake.responses.get('approval').result, { outcome: { outcome: 'cancelled' } });
  assert.equal(fake.responses.get('other').error.code, -32601);
  await session.close();
});

test('AGY uses advertised image, model and permission controls and can cancel a turn', async (t) => {
  const configOptions = [...options().map((item) => item.id === 'reasoning_effort' ? { ...item, id: 'thought_level' } : item),
    { id: 'mode', type: 'select', currentValue: 'default', options: [
      { value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' },
    ] }];
  let turn;
  const fake = mocked(t, (request, { reply }) => {
    if (request.method === 'session/new') reply(request, { sessionId: id, configOptions });
    if (request.method === 'session/set_config_option') {
      const option = configOptions.find(({ id: key }) => key === request.params.configId);
      option.currentValue = request.params.value;
      reply(request, { configOptions });
    }
    if (request.method === 'session/prompt') turn = request;
    if (request.method === 'session/cancel') reply(turn, { stopReason: 'cancelled' });
  }, { ...initialize, agentInfo: { name: 'Antigravity ACP Server' },
    agentCapabilities: { ...initialize.agentCapabilities, promptCapabilities: { image: true } } });
  const session = await connectAgentAcp({ provider: 'antigravity', input: fake.input, output: fake.output, cwd, session: 'new',
    onPermission: (choices) => choices.find(({ optionId }) => optionId === 'once')?.optionId });
  assert.equal(session.features.images, true);
  assert.equal(session.features.permissions, true);
  await session.setEffort('max');
  await session.setPermission('plan');
  assert.equal(session.settings().effort.current, 'max');
  assert.equal(session.settings().permission.current, 'plan');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2h0AAAAASUVORK5CYII=';
  const prompt = session.prompt('Describe the image', { images: [{ mime: 'image/png', content: png }] });
  fake.frame({ id: 'permission', method: 'session/request_permission', params: { sessionId: id,
    options: [{ optionId: 'once', name: 'Allow once' }], toolCall: { title: 'Read project state' } } });
  await delay(0);
  assert.deepEqual(fake.responses.get('permission').result, { outcome: { outcome: 'selected', optionId: 'once' } });
  assert.deepEqual(turn.params.prompt, [
    { type: 'text', text: 'Describe the image' }, { type: 'image', mimeType: 'image/png', data: png },
  ]);
  assert.equal(session.cancel(), true);
  assert.equal((await prompt).stopReason, 'cancelled');
  await session.close();
});

test('a timed-out prompt invalidates the transport to avoid replaying an uncertain turn', async (t) => {
  const fake = mocked(t, (request, { reply }) => {
    if (request.method === 'session/new') reply(request, { sessionId: id });
  });
  const session = await fake.connect('new', { promptTimeoutMs: 25 });
  await assert.rejects(session.prompt('may have reached the provider'), /timed out/);
  await assert.rejects(session.prompt('must not retry'), /timed out/);
  assert.equal(session.features.model, false);
  assert.equal(fake.calls.filter(({ method }) => method === 'session/prompt').length, 1);
});

const realBin = process.env.WORKBENCH_TEST_DSH_BIN;

function messagesResponse(model) {
  const events = [
    { type: 'message_start', message: { id: 'fixture-response', model, usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'fixture answer' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

test('published DSH 0.2.2-rc.5 runs the connector against a loopback model and resumes settings', {
  skip: !realBin && 'set WORKBENCH_TEST_DSH_BIN to the pinned package lib/bin.js', timeout: 90_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-dsh-acp-test-'));
  const requests = [];
  const server = createServer(async (request, response) => {
    try {
      let body = '';
      for await (const chunk of request) body += chunk;
      const parsed = JSON.parse(body);
      requests.push(parsed);
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(messagesResponse(parsed.model));
    } catch {
      response.writeHead(500).end();
    }
  });
  const children = [];
  const stop = async (child) => {
    child.stdin.end();
    await Promise.race([child.done, delay(1500, null, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.race([child.done, delay(1500, null, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await child.done;
  };
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const loopback = 'http://127.0.0.1:' + server.address().port;
    const keys = ['PATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
    const env = Object.fromEntries(keys.filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
    for (const key of ['NO_PROXY', 'no_proxy']) env[key] = [process.env[key], '127.0.0.1', 'localhost'].filter(Boolean).join(',');
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'DSH_HOME', 'DSH_AGENTS_HOME']) {
      env[key] = join(directory, key.toLowerCase());
    }
    env.DSH_TELEMETRY_DISABLED = '1';
    env.DEEPSEEK_API_KEY = 'synthetic-loopback-test';
    env.DEEPSEEK_BASE_URL = loopback;

    const version = await promisify(execFile)(process.execPath, [realBin, '--version'], { cwd: directory, env, timeout: 15_000 });
    assert.equal(version.stdout.trim(), '0.2.2-rc.5');
    const start = async (session) => {
      const child = spawn(process.execPath, [realBin, '--profile', 'acp'], { cwd: directory, env, stdio: ['pipe', 'pipe', 'ignore'] });
      child.done = once(child, 'close').catch(() => {});
      children.push(child);
      const client = await connectDshAcp({ input: child.stdin, output: child.stdout, cwd: directory,
        session, requestTimeoutMs: 20_000, promptTimeoutMs: 25_000 });
      return { child, client };
    };

    const { child, client } = await start('new');
    const selected = client.settings().model;
    const alternate = selected.options.find((option) => option.value !== selected.current);
    assert(alternate);
    await client.setModel(alternate.value);
    const effort = client.settings().effort;
    const alternateEffort = effort.options.find((option) => option.value !== effort.current);
    assert(alternateEffort);
    await client.setEffort(alternateEffort.value);

    const chunks = [];
    assert.deepEqual(await client.prompt('fixture input', { onText: (text) => chunks.push(text) }),
      { text: 'fixture answer', stopReason: 'end_turn' });
    assert.equal(chunks.join(''), 'fixture answer');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, JSON.parse(alternate.value)[1]);
    await client.close();
    await stop(child);

    const reopened = await start({ id: client.id });
    assert.equal(reopened.client.id, client.id);
    assert.equal(reopened.client.settings().model.current, alternate.value);
    assert.equal(reopened.client.settings().effort.current, alternateEffort.value);
    assert.equal(requests.length, 1);
    await reopened.client.close();
  } finally {
    await Promise.all(children.map(stop));
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    await rm(directory, { recursive: true, force: true });
  }
});
