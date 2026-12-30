import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import { connectAgentAcp, connectDshAcp } from '../acp-session.mjs';
import { LocalNode } from '../tmux.mjs';
import { sessionControl } from '../local-agent-session.mjs';
import { parseAcpHistory } from '../acp-workbench-session.mjs';

test('ACP history reconstructs streaming text and tool state after reload', () => {
  const rows = [
    { id: 1, role: 'user', text: 'Hi' },
    { id: 2, role: 'assistant', text: '' },
    { id: 3, target: 2, update: { type: 'text', text: 'First ' } },
    { id: 4, target: 2, update: { type: 'tool', toolCallId: 'x', title: 'Read file', status: 'in_progress', input: 'file' } },
    { id: 5, target: 2, update: { type: 'text', text: 'second' } },
    { id: 6, target: 2, update: { type: 'tool', toolCallId: 'x', status: 'completed', output: 'result' } },
    { id: 7, target: 2, update: { type: 'finish' } },
  ];
  const body = rows.map(JSON.stringify).join('\n') + '\n';
  const partial = parseAcpHistory(rows.slice(0, 4).map(JSON.stringify).join('\n') + '\n');
  assert.equal(partial[1].text, 'First ');
  assert.equal(partial[1].tools[0].state, 'running');
  const restored = parseAcpHistory(body);
  assert.equal(restored[1].text, 'First second');
  assert.deepEqual(restored[1].tools[0], { id: 4, callId: 'x', name: 'Read file', state: 'finished', invocation: 'file', invocationTruncated: false, output: 'result', outputTruncated: false });
  assert.equal(parseAcpHistory(body + '{incomplete').length, 2);
});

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
    session: 'new', promptTimeoutMs: 30, cancelTimeoutMs: 30 });
  await assert.rejects(session.prompt('fixture input'), { message: 'ACP request timed out (session/prompt).' });
  assert.deepEqual(fake.calls.map(({ method }) => method), ['initialize', 'session/new', 'session/prompt', 'session/cancel']);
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
  const tools = [];
  const prompt = session.prompt('fixture input', { onText: (text) => observed.push(text), onTool: (tool) => tools.push(tool) });
  await assert.rejects(session.prompt('second prompt'), /already processing/);
  const request = fake.calls.at(-1);
  assert.deepEqual(request.params, { sessionId: id, prompt: [{ type: 'text', text: 'fixture input' }] });
  const chunk = (text) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  fake.event('different-session', chunk('unrelated'));
  fake.event('different-session', { sessionUpdate: 'tool_call', toolCallId: 'unrelated' });
  fake.event(id, { sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Read file', status: 'pending' });
  fake.event(id, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' });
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
  assert.deepEqual(tools.map(({ sessionUpdate, toolCallId }) => [sessionUpdate, toolCallId]),
    [['tool_call', 'tool-1'], ['tool_call_update', 'tool-1']]);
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
  const session = await fake.connect('new', { promptTimeoutMs: 25, cancelTimeoutMs: 25 });
  await assert.rejects(session.prompt('may have reached the provider'), /timed out/);
  await assert.rejects(session.prompt('must not retry'), /timed out/);
  assert.equal(session.open, false);
  assert.equal(session.features.model, false);
  assert.equal(fake.calls.filter(({ method }) => method === 'session/prompt').length, 1);
  assert.equal(fake.calls.filter(({ method }) => method === 'session/cancel').length, 1);
});

test('a permission answer arriving after the prompt completes is cancelled once', async (t) => {
  const fake = mocked(t, (request, { reply }) => {
    if (request.method === 'session/new') reply(request, { sessionId: id });
  });
  const answer = Promise.withResolvers();
  const prompted = Promise.withResolvers();
  const session = await fake.connect('new', { onPermission: (_options, _tool, signal) => {
    prompted.resolve(signal);
    return answer.promise;
  } });
  const prompt = session.prompt('wait for permission');
  const request = fake.calls.at(-1);
  fake.frame({ id: 'approval', method: 'session/request_permission', params: { sessionId: id,
    options: [{ optionId: 'allow', name: 'Allow' }] } });
  const signal = await prompted.promise;
  fake.reply(request, { stopReason: 'end_turn' });
  await prompt;
  assert.equal(signal.aborted, true);
  assert.deepEqual(fake.responses.get('approval').result, { outcome: { outcome: 'cancelled' } });
  answer.resolve('allow');
  await delay(0);
  assert.deepEqual(fake.responses.get('approval').result, { outcome: { outcome: 'cancelled' } });
  await session.close();
});

test('managed AGY restores input after permission and confirmed cancellation, or keeps an uncertain session read-only',
  { timeout: 10_000 }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'wb-agy-'));
    const profile = join(directory, 'agy-acp');
    const launcher = join(directory, 'fake-agy');
    const audit = join(directory, 'acp.jsonl');
    await mkdir(profile);
    t.after(() => rm(directory, { recursive: true, force: true }));
    await Promise.all(['acp-workbench-terminal.mjs', 'acp-session.mjs'].map((file) =>
      copyFile(new URL('../' + file, import.meta.url), join(profile, file))));
    await writeFile(launcher, `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
if (process.argv[2] !== 'acp') process.exit(1);
const write = (frame) => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
const reply = (id, result) => write({ id, result });
const chunk = (text) => write({ method: 'session/update', params: { sessionId: 'native',
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
const tool = (update) => write({ method: 'session/update', params: { sessionId: 'native', update } });
let turn;
let input;
let permissionMode = 'default';
const options = () => [{ id: 'model', type: 'select', currentValue: 'gemini',
  options: [{ value: 'gemini', name: 'Gemini' }] }, { id: 'mode', type: 'select', currentValue: permissionMode,
  options: [{ value: 'default', name: 'Default' }, { value: 'auto', name: 'Auto' }] }];
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  appendFileSync(${JSON.stringify(audit)}, JSON.stringify(message) + '\\n');
  const { id, method, params, result } = message;
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.29' },
      agentCapabilities: { sessionCapabilities: { close: {} } } });
  } else if (method === 'session/new') {
    reply(id, { sessionId: 'native', configOptions: options() });
  } else if (method === 'session/set_config_option') {
    permissionMode = params.value;
    reply(id, { configOptions: options() });
  } else if (method === 'session/prompt') {
    if (params.prompt[0].text === 'healthy steer') reply(turn, { stopReason: 'end_turn' });
    turn = id;
    input = params.prompt[0].text;
    if (input === 'form') write({ id: 'form', method: 'elicitation/create', params: { mode: 'form',
      message: 'Choose files', requestedSchema: { required: ['names'], properties: {
        names: { type: 'array', items: { enum: ['a', 'b'] } }, note: { type: 'string' }, include: { type: 'boolean' },
      } } } });
    else if (input.startsWith('approval')) write({ id: 'approval-' + turn, method: 'session/request_permission',
      params: { sessionId: 'native', toolCall: { title: input }, options: [{ optionId: 'allow', name: 'Allow' }] } });
    else if (input.startsWith('healthy')) { chunk('Reply to ' + input);
      tool({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read fixture', status: 'in_progress', rawInput: { path: 'fixture' } });
      tool({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'text', text: 'done' }] });
      reply(turn, { stopReason: 'end_turn' }); }
  } else if (result?.action === 'accept') {
    reply(turn, { stopReason: 'end_turn' });
  } else if (result?.outcome?.outcome === 'selected') {
    chunk('Approved');
    reply(turn, { stopReason: 'end_turn' });
  } else if (method === 'session/cancel' && input !== 'stuck') {
    setTimeout(() => {
      chunk('discard late chunk');
      reply(turn, { stopReason: 'cancelled' });
    }, 120);
  }
});
`, { mode: 0o700 });
    const processUnderTest = spawn(process.execPath,
      [join(profile, 'acp-workbench-terminal.mjs'), launcher, '', JSON.stringify({ promptTimeoutMs: 350, cancelTimeoutMs: 500 })],
      { cwd: directory, stdio: ['pipe', 'pipe', 'pipe'] });
    const done = once(processUnderTest, 'close');
    t.after(async () => {
      if (processUnderTest.exitCode === null && processUnderTest.signalCode === null) {
        processUnderTest.stdin.end();
        await Promise.race([done, delay(1500, null, { ref: false })]);
        if (processUnderTest.exitCode === null && processUnderTest.signalCode === null) processUnderTest.kill('SIGKILL');
      }
      await done;
    });
    let output = '';
    for (const stream of [processUnderTest.stdout, processUnderTest.stderr]) stream.on('data', (chunk) => { output += chunk; });
    const waitFor = async (check) => {
      const until = Date.now() + 4000;
      do {
        const result = await check();
        if (result) return result;
        await delay(10);
      } while (Date.now() < until);
      assert.fail('Timed out waiting for terminal state:\n' + output);
    };
    const markerPath = join(profile, processUnderTest.pid + '.json');
    const marker = await waitFor(() => readFile(markerPath, 'utf8').then(JSON.parse, () => null));
    assert.equal(marker.features.interruptRequiresTurn, true);
    const source = { ...marker, socket: join(profile, processUnderTest.pid + '.sock') };
    assert.ok(marker.features.interactions && marker.features.steering);
    const node = new LocalNode({});
    t.after(() => node.close());
    const target = { agent: 'fixture', thread: marker.id, pane: '1.2.3.4' };
    const entry = { id: target.agent, thread: marker.id, pane: { key: target.pane }, kind: 'antigravity', state: 'working' };
    node.agentHistories.set(entry, source);
    node.agentProcesses.set(entry, { pid: processUnderTest.pid });
    node.agentScreen = async () => null;
    node.chatAgent = async () => entry;
    node.verify = async () => entry.pane;
    let receipt;
    node.journal = { available: () => true, replay: () => receipt,
      begin: () => ({ finish: (value) => { receipt = value; } }) };
    const control = (method, args) => sessionControl(source, method, args);
    const send = (text) => control('send', { text });
    const ready = () => control('status').then(({ inputReady }) => inputReady);
    const requests = () => readFile(audit, 'utf8').then((body) => body.trim().split('\n').map(JSON.parse));

    assert.equal(await ready(), true);
    assert.equal((await control('status')).interruptTurnId, null);
    await assert.rejects(control('interrupt'), /active turn changed/);
    await send('healthy first');
    await waitFor(async () => await ready() && output.includes('Reply to healthy first'));
    const recorded = parseAcpHistory(await readFile(marker.filename, 'utf8'));
    assert.equal(recorded.at(-1).text, 'Reply to healthy first');
    assert.equal(recorded.at(-1).tools[0].name, 'Read fixture');
    assert.equal(recorded.at(-1).tools[0].state, 'finished');
    assert.match(recorded.at(-1).tools[0].output, /done/);

    await send('approval allowed');
    await waitFor(() => output.includes('Permission > '));
    await delay(410);
    assert.equal(await ready(), false);
    await assert.rejects(send('never send while waiting'), { code: 'agent_terminal_draft' });
    processUnderTest.stdin.write('1\n');
    await waitFor(async () => await ready() && output.includes('Approved'));

    await send('approval web');
    const decision = await waitFor(async () => (await control('status')).decision);
    assert.equal(decision.kind, 'permission');
    const answer = { key: decision.key, turn: decision.turn, action: 'answer', index: 0 };
    await assert.rejects(control('decide', { ...answer, key: 'stale' }));
    await assert.rejects(control('steer', { turnId: decision.turn, text: 'blocked', deliveryId: marker.id }));
    assert.equal((await node.settings(target)).decision.key, decision.key);
    await assert.rejects(node.decideAcp({ ...target, ...answer, key: marker.id }), { code: 'picker_changed' });
    assert.deepEqual(await node.decideAcp({ ...target, ...answer }), { answered: true });
    await assert.rejects(control('decide', answer));
    await waitFor(ready);
    await send('form');
    const form = await waitFor(async () => (await control('status')).decision);
    const payload = { key: form.key, turn: form.turn, action: 'answer' };
    await assert.rejects(control('decide', { ...payload, answers: [[], 'hi', 0] }));
    await assert.rejects(control('decide', { ...payload, answers: [[3], 'hi', 0] }));
    await control('decide', { ...payload, answers: [[0, 1], 'hi', 1] });
    await waitFor(ready);
    assert.deepEqual((await requests()).find((entry) => entry.id === 'form').result,
      { action: 'accept', content: { names: ['a', 'b'], note: 'hi', include: false } });
    await send('running');
    const turn = await waitFor(async () => (await control('status')).steerTurnId);
    await assert.rejects(control('steer', { turnId: 'wrong', text: 'stale', deliveryId: marker.id }));
    const steer = { turnId: turn, text: 'healthy steer', deliveryId: marker.id };
    assert.equal((await node.settings(target)).steerTurnId, turn);
    const request = { ...target, requestId: marker.id, turnId: turn, text: steer.text };
    const result = await node.steerPrompt(request);
    assert.ok(result.steered && result.localAdmission && result.turnId === turn);
    assert.deepEqual(await node.steerPrompt(request), result);
    await assert.rejects(control('steer', steer));
    await waitFor(ready);
    const beforeCancel = output.length;
    await send('approval cancelled');
    await waitFor(() => output.slice(beforeCancel).includes('Permission > '));
    const { interruptTurnId: turnId } = await control('status');
    assert.match(turnId, /^[0-9a-f-]{36}$/);
    await assert.rejects(control('interrupt', { turnId: 'another-turn' }), /active turn changed/);
    assert.deepEqual(await Promise.all([control('interrupt', { turnId }), control('interrupt', { turnId })]),
      [{ accepted: true }, { accepted: true }]);
    assert.equal((await control('status')).interruptTurnId, null);
    await waitFor(async () => await ready() && /Antigravity > $/u.test(output.slice(beforeCancel)));
    assert.deepEqual((await control('status')).interruptResult, { id: turnId, state: 'cancelled' });
    assert.deepEqual(await control('interrupt', { turnId }), { interruptResult: { id: turnId, state: 'cancelled' } });

    await send('late');
    await assert.rejects(control('interrupt', { turnId }), /active turn changed/);
    await waitFor(async () => (await requests()).filter(({ method }) => method === 'session/cancel').length === 2);
    await assert.rejects(send('never send during recovery'), { code: 'agent_terminal_draft' });
    await waitFor(ready);
    await send('healthy after timeout');
    await waitFor(async () => await ready() && output.includes('Reply to healthy after timeout'));

    await send('stuck');
    await waitFor(() => output.includes('This session is read-only.'));
    const status = await control('status');
    assert.equal(status.inputReady, false);
    assert.equal(status.modelWritable, false);
    await assert.rejects(send('never send on closed connection'), { code: 'agent_acp_unavailable' });
    await assert.rejects(control('interrupt'), { code: 'agent_acp_unavailable' });
    processUnderTest.stdin.write('never send from terminal either\n');

    const frames = await requests();
    assert.deepEqual(frames.filter(({ method }) => method === 'session/prompt').map(({ params }) => params.prompt[0].text),
      ['healthy first', 'approval allowed', 'approval web', 'form', 'running', 'healthy steer', 'approval cancelled', 'late', 'healthy after timeout', 'stuck']);
    assert.equal(frames.filter(({ method }) => method === 'session/cancel').length, 3);
    assert.deepEqual(frames.filter(({ result }) => result?.outcome).map(({ result }) => result.outcome),
      [{ outcome: 'selected', optionId: 'allow' }, { outcome: 'selected', optionId: 'allow' }, { outcome: 'cancelled' }]);
    assert.doesNotMatch(output, /discard late chunk/);
    const approvalCancel = frames.findIndex(({ method }) => method === 'session/cancel');
    assert.deepEqual(frames[approvalCancel].params, { sessionId: 'native' });
    assert.equal(frames[approvalCancel + 1].result?.outcome?.outcome, 'cancelled');
    const history = parseAcpHistory(await readFile(marker.filename, 'utf8'));
    assert.equal(history.filter(({ role }) => role === 'user').length, 10);
    assert.equal(history.filter(({ text }) => text.includes('timed out')).length, 2);
    assert.match(history.at(-1).text, /session is read-only/);
    processUnderTest.stdin.write('/exit\n');
    assert.deepEqual(await done, [0, null]);
    await assert.rejects(readFile(markerPath), { code: 'ENOENT' });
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

test('session/update events renew the ACP idle prompt timeout', async (t) => {
  const fake = mocked(t, (request, { reply, event }) => {
    if (request.method === 'session/new') reply(request, { sessionId: id });
    if (request.method === 'session/prompt') {
      const text = request.params.prompt[0].text;
      if (text === 'streaming') {
        for (let step = 1; step <= 4; step += 1) {
          setTimeout(() => event(id, {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: String(step) },
          }), step * 25);
        }
        setTimeout(() => reply(request, { stopReason: 'end_turn' }), 125);
      } else {
        setTimeout(() => reply(request, { stopReason: 'end_turn' }), 80);
      }
    }
  }, { ...initialize, agentInfo: { name: 'Antigravity ACP Server' } });
  const session = await connectAgentAcp({ provider: 'antigravity', input: fake.input, output: fake.output, cwd,
    session: 'new', promptTimeoutMs: 60, cancelTimeoutMs: 30 });
  const reply = await session.prompt('streaming');
  assert.equal(reply.text, '1234');
  assert.equal(reply.stopReason, 'end_turn');
});
