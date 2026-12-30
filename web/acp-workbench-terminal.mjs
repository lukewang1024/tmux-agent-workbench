import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, createReadStream, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { connectAgentAcp } from './acp-session.mjs';

const [, , launcher, initial, optionsJson] = process.argv;
const directory = dirname(fileURLToPath(import.meta.url));
const provider = basename(directory) === 'agy-acp' ? 'antigravity' : 'dsh';
const name = provider === 'antigravity' ? 'Antigravity' : 'DeepSeek Harness';
const promptLabel = (provider === 'dsh' ? 'DeepSeek' : name) + ' > ';
const options = optionsJson ? JSON.parse(optionsJson) : {};
if (options.yolo && (provider !== 'antigravity' || options.yolo !== true)) {
  throw new Error('Unsupported ACP YOLO launch option.');
}
const resume = options.resume;
if (resume && (initial
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(resume.workbenchId)
    || !/^[a-z0-9_-]{1,128}$/i.test(resume.nativeId))) {
  throw new Error('Invalid Workbench ACP continuation.');
}
const id = resume?.workbenchId || randomUUID();
const filename = join(directory, id + '.jsonl');
const metadata = join(directory, process.pid + '.json');
const socket = join(directory, process.pid + '.sock');
const cwd = process.cwd();
const startedAt = Math.round(Date.now() - process.uptime() * 1000);
const child = spawn(launcher, provider === 'antigravity'
  ? (options.yolo === true ? ['--dangerously-skip-permissions', 'acp'] : ['acp']) : ['--profile', 'acp'],
  { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
const sanitize = (text) => text.replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]/g, '');
const maxRequest = 4 * 1024 * 1024 + 256 * 1024;
const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
let stopping = false;
let busy = false;
let endpoint;
let input;
let connection;
let backendExit;
let unavailable = false;
let next = 0;
let permission;
let activeTurn;
let lastInterrupt;
let hookQueue = Promise.resolve();
const deliveries = new Map();

child.on('error', (error) => child.stdout.destroy(error));
const exited = new Promise((resolve) => {
  child.once('close', (status, signal) => { backendExit = { status, signal }; resolve(); });
});
const { promise: stopped, resolve: finishStop } = Promise.withResolvers();

function publish(state, event, reason) {
  if (terminal) process.stdout.write('\x1b]2;Workbench ' + provider + ' ' + state + '\x07');
  if (!event || !isAbsolute(options.core || '') || !/^%\d+$/.test(process.env.TMUX_PANE || '')) return;
  const payload = JSON.stringify({ session_id: id, agent_pid: process.pid, reason_category: reason });
  hookQueue = hookQueue.then(() => new Promise((resolve) => {
    const hook = spawn(options.core, ['hook', 'ingest', provider, event], { stdio: ['pipe', 'ignore', 'ignore'] });
    hook.stdin.on('error', () => {});
    hook.on('error', resolve);
    hook.on('exit', resolve);
    hook.stdin.end(payload);
    hook.unref();
  }));
}

function append(role, text, images = []) {
  const message = ++next;
  images.forEach(({ content }, index) => writeFileSync(join(directory, id + '.' + message + '.' + index + '.img'),
    Buffer.from(content, 'base64'), { mode: 0o600, flag: 'wx' }));
  const record = { id: message, role, text: text.slice(0, 32_000), time: new Date().toISOString(),
    ...(images.length && { attachments: images.map(({ mime }) => mime) }) };
  appendFileSync(filename, JSON.stringify(record) + '\n', { mode: 0o600 });
  return message;
}

function appendUpdate(message, update) {
  appendFileSync(filename, JSON.stringify({ id: ++next, target: message, update }) + '\n', { mode: 0o600 });
}

function canSend() {
  return connection.open && !stopping && !backendExit && !busy && !input?.line?.trim();
}

function choice(selector, selected = selector?.current) {
  return selector?.options.find(({ value }) => value === selected);
}

function permissionCard() {
  return !input?.line && !stopping && connection.open && !activeTurn?.interrupt ? permission?.card : undefined;
}

function status() {
  const { model, effort, permission: permissionMode } = connection.settings();
  const selected = choice(model);
  const mode = choice(permissionMode);
  return { inputReady: canSend(), model: model?.current, label: selected?.label, effort: effort?.current,
    modelWritable: connection.features.model, permissionWritable: connection.features.permissions,
    ...(permissionCard() && { decision: permissionCard() }),
    ...(connection.canSteer && !permission && !input?.line && activeTurn && !activeTurn.interrupt
      && { steerReady: true, steerTurnId: activeTurn.id }),
    ...(provider === 'antigravity' && { switchYolo: options.yolo === true && mode?.value === 'auto' }),
    ...(provider === 'antigravity' && {
      interruptTurnId: connection.open && !stopping && activeTurn && !activeTurn.interrupt ? activeTurn.id : null,
      interruptResult: lastInterrupt,
    }),
    ...(mode && { permission: { id: mode.value, mode: mode.value, label: mode.label } }) };
}

function models() {
  const { model, effort } = connection.settings();
  return (model?.options || []).map(({ value: modelId, label }) => ({
    id: modelId, label, efforts: (modelId === model.current ? effort?.options || [] : []).map(({ value }) => value),
  }));
}

function endPermission(selected) {
  if (!permission) return;
  const wait = permission;
  permission = undefined;
  if (terminal && input.line) {
    // Readline ignores line-editing shortcuts in dumb terminals.
    input.line = '';
    input.cursor = 0;
  }
  input.setPrompt(promptLabel);
  wait.resolve(selected);
}

function formFields(schema) {
  if (!schema?.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) return;
  const fields = [];
  const required = schema.required ?? [];
  if (!Array.isArray(required) || required.some((key) => !Object.hasOwn(schema.properties, key))) return;
  for (const [key, property] of Object.entries(schema.properties)) {
    const label = [property?.title || key, property?.description].filter(Boolean).join('\n');
    if (fields.length === 12 || !key || key.length > 128 || label.length > 2000
        || /password|secret|token|api.?key|credential|密码|密钥|验证码/i.test(key + label)
        || property?.format === 'password' || property?.writeOnly) return;
    const type = property?.type;
    if (!['string', 'boolean', 'integer', 'number', 'array'].includes(type)) return;
    const item = type === 'array' ? property.items : property;
    const alternatives = item?.oneOf ?? item?.anyOf;
    if (alternatives && !Array.isArray(alternatives)) return;
    const options = type === 'boolean' ? [true, false] : item?.enum ?? alternatives?.map((value) => value.const);
    if (type === 'array' && !options) return;
    if (options && (!Array.isArray(options) || !options.length || options.length > 32 ||
        options.some((value) => !['string', 'boolean', 'number'].includes(typeof value) || String(value).length > 500))) return;
    fields.push({ key, label: sanitize(label), type, required: required.includes(key), options,
      labels: options?.map((value, index) => sanitize(String(alternatives?.[index]?.title ?? item.enumNames?.[index] ?? value)).slice(0, 500)) });
  }
  return fields.length ? fields : null;
}

function formResponse(fields, answers) {
  if (!Array.isArray(answers) || answers.length !== fields.length) return;
  const content = Object.create(null);
  for (const [index, field] of fields.entries()) {
    const value = answers[index];
    const { key, options, type } = field;
    if (value == null || value === '' || (Array.isArray(value) && !value.length)) {
      if (field.required) return;
      continue;
    }
    if (options) {
      const ids = type === 'array' ? value : [value];
      if (!Array.isArray(ids) || new Set(ids).size !== ids.length
          || !ids.every((id) => Number.isInteger(id) && id >= 0 && id < options.length)) return;
      content[key] = type === 'array' ? ids.map((id) => options[id]) : options[ids[0]];
    } else {
      if (typeof value !== 'string' || value.length > 4000 || !value.trim()) return;
      if (type === 'integer' && !Number.isSafeInteger(Number(value))) return;
      if (type === 'number' && !Number.isFinite(Number(value))) return;
      content[key] = type === 'string' ? value : Number(value);
    }
  }
  return { action: 'accept', content };
}

function askForm(params, signal) {
  const fields = formFields(params.requestedSchema);
  if (!fields || typeof params.message !== 'string' || params.message.length > 2000) return;
  return askPermission([], { title: params.message }, signal, fields);
}

function askPermission(choices, tool, signal, fields) {
  if (stopping || !input || permission || signal.aborted) return;
  return new Promise((resolve) => {
    const abort = () => endPermission();
    const detail = tool?.rawInput == null ? '' : JSON.stringify(tool.rawInput, null, 2);
    const title = String(tool?.title || 'Tool permission');
    const kind = fields ? 'form' : tool?.toolCallId?.startsWith?.('interaction_') ? 'question' : 'permission';
    const card = { kind, key: randomUUID(), title: sanitize(title), detail: sanitize(detail),
      turn: activeTurn?.id, options: choices.map(({ name }) => sanitize(name)), fields };
    permission = { choices, fields, card: JSON.stringify(card).length <= 60000 ? card : undefined, resolve: (selected) => {
      signal.removeEventListener('abort', abort);
      resolve(selected);
    } };
    signal.addEventListener('abort', abort, { once: true });
    publish('Blocked approval', 'permission', 'approval');
    process.stdout.write('\n' + sanitize(String(tool?.title || 'Tool permission')).slice(0, 200) + '\n');
    if (tool?.rawInput != null) process.stdout.write(sanitize(JSON.stringify(tool.rawInput, null, 2)).slice(0, 4000) + '\n');
    choices.forEach(({ name }, index) => process.stdout.write((index + 1) + '. ' + sanitize(name).slice(0, 200) + '\n'));
    if (fields) process.stdout.write('Answer in Workbench Chat.\n');
    process.stdout.write('0. Cancel\n');
    input.setPrompt('Permission > ');
    input.prompt();
  });
}

function interrupt(turnId) {
  const turn = activeTurn;
  if (!connection.open || !turn || (turnId !== undefined && turn.id !== turnId)) return false;
  if (turn.interrupt) return true;
  const wasWaiting = Boolean(permission);
  const accepted = connection.cancel();
  if (accepted) {
    turn.interrupt = true;
    if (wasWaiting) publish('Working', 'working');
  }
  return accepted;
}

function errorCategory(error) {
  const text = String(error?.message || '');
  if (/eligibility check failed|not eligible|account ineligible/i.test(text)) return 'account_ineligible';
  if (/no API key|not signed in|authentication required|not authenticated|unauthenticated|login required|credentials? (?:missing|not (?:found|configured))/i.test(text)) return 'authentication';
}

function providerReplyBlocker(text) {
  // AGY returns this account error as an assistant warning with end_turn.
  if (provider === 'antigravity' && /^\s*⚠\s+You do not have a valid license of this product\./u.test(text)) {
    return 'account_ineligible';
  }
}

function failSession() {
  if (unavailable || stopping) return;
  unavailable = true;
  publish('Blocked acp_unavailable', 'permission', 'acp_unavailable');
  terminateBackend();
}

async function send(text, images = []) {
  const turn = { id: randomUUID(), interrupt: false };
  activeTurn = turn;
  let blocker;
  let stopReason;
  let message;
  publish('Working', 'working');
  try {
    append('user', text, images);
    process.stdout.write('\n> ' + sanitize(text) + (images.length ? ' [' + images.length + ' image(s)]' : '') + '\n\n');
    message = append('assistant', '');
    let written = 0;
    turn.appendSteer = (text) => {
      appendUpdate(message, { type: 'finish' });
      append('user', text);
      message = append('assistant', '');
      written = 0;
      process.stdout.write('\n> ' + sanitize(text) + '\n');
    };
    const reply = await connection.prompt(text, { images, onText: (chunk) => {
      process.stdout.write(sanitize(chunk));
      const part = chunk.slice(0, Math.max(0, 32_000 - written));
      if (part) { written += part.length; appendUpdate(message, { type: 'text', text: part }); }
    }, onTool: (event) => {
      if (typeof event.toolCallId !== 'string' || event.toolCallId.length > 256) return;
      const stringify = (value) => {
        if (value == null) return undefined;
        try { return typeof value === 'string' ? value : JSON.stringify(value); } catch { return undefined; }
      };
      const input = stringify(event.rawInput);
      const output = stringify(event.content);
      appendUpdate(message, { type: 'tool', toolCallId: event.toolCallId,
        ...(typeof event.title === 'string' && { title: event.title.slice(0, 200) }),
        ...(typeof event.status === 'string' && { status: event.status }),
        ...(input != null && { input: input.slice(0, 4000), inputTruncated: input.length > 4000 }),
        ...(output != null && { output: output.slice(0, 4000), outputTruncated: output.length > 4000 }) });
    } });
    stopReason = reply.stopReason;
    blocker = providerReplyBlocker(reply.text);
  } catch (error) {
    blocker = errorCategory(error);
    if (!connection.open) failSession();
    const recovery = unavailable ? ' This session is read-only. Open a new Agent to continue.' : '';
    const message = name + ': ' + String(error.message).replace(/\p{Cc}/gu, ' ').slice(0, 1200) + recovery;
    append('assistant', message);
    process.stderr.write(message + '\n');
  } finally {
    if (message) appendUpdate(message, { type: 'finish' });
    if (provider === 'antigravity' && turn.interrupt) {
      lastInterrupt = { id: turn.id, state: stopReason === 'cancelled' ? 'cancelled' : 'unconfirmed' };
      if (lastInterrupt.state === 'cancelled') process.stdout.write('\n' + name + ': stopped.');
    }
    activeTurn = undefined;
    process.stdout.write('\n');
    busy = false;
    if (!stopping && connection.open) {
      if (blocker) publish('Blocked ' + blocker, 'permission', blocker);
      else publish('Idle', 'stop');
      input?.prompt();
    }
  }
}

async function applyLaunchSettings() {
  let { model, effort } = options;
  const selector = connection.settings().model;
  if (provider === 'antigravity' && model && !choice(selector, model)) {
    // agy models uses a combined CLI preset. ACP exposes two selectors.
    const preset = /^(.*)-(none|low|medium|high|xhigh|max)$/.exec(model);
    if (preset && choice(selector, preset[1])) {
      model = preset[1];
      effort ||= preset[2];
    }
  }
  if (model) await connection.setModel(model);
  if (effort) await connection.setEffort(effort);
  if (options.yolo === true) {
    await connection.setPermission('auto');
    if (connection.settings().permission?.current !== 'auto') {
      throw new Error('Antigravity did not confirm automatic permissions.');
    }
  } else if (provider === 'antigravity' && options.switchDefaultPermission === true) {
    if (connection.settings().permission?.current !== 'default') await connection.setPermission('default');
    if (connection.settings().permission?.current !== 'default') {
      throw new Error('Antigravity did not confirm manual permissions.');
    }
  } else if (provider === 'antigravity' && !resume) {
    if (connection.settings().permission?.current !== 'auto') await connection.setPermission('auto');
    if (connection.settings().permission?.current !== 'auto') {
      throw new Error('Antigravity did not confirm automatic permissions.');
    }
  }
}

async function request(message) {
  if (!connection || message.thread !== id) return { error: 'session_changed' };
  if (message.method === 'status') return status();
  if (message.method === 'models') return { models: models() };
  if (message.method === 'permissions') {
    return { profiles: (connection.settings().permission?.options || []).map(({ value, label }) =>
      ({ id: value, mode: value, label })) };
  }
  if (!connection.open) return { error: 'session_unavailable' };
  if (message.method === 'decide') {
    const card = permissionCard();
    if (!card || card.key !== message.key || card.turn !== message.turn || card.turn !== activeTurn?.id) return { error: 'turn_changed' };
    let selected;
    if (message.action !== 'cancel') {
      if (message.action !== 'answer') return { error: 'invalid_prompt' };
      if (permission.fields) selected = formResponse(permission.fields, message.answers);
      else if (Number.isSafeInteger(message.index)) selected = permission.choices[message.index]?.optionId;
      if (selected == null) return { error: 'invalid_prompt' };
    }
    endPermission(selected);
    publish('Working', 'working');
    return { answered: true };
  }
  if (message.method === 'steer') {
    if (!activeTurn || activeTurn.id !== message.turnId || activeTurn.interrupt || permission || input?.line || stopping
        || !connection.canSteer || !activeTurn.appendSteer || !/^[a-f0-9-]{36}$/i.test(message.deliveryId)
        || typeof message.text !== 'string' || Buffer.byteLength(message.text) > 16384) return { error: 'turn_changed' };
    if (deliveries.has(message.deliveryId)) return { error: 'invalid_prompt' };
    if (!connection.steer(message.text)) return { error: 'turn_changed' };
    deliveries.set(message.deliveryId, message.text);
    activeTurn.appendSteer(message.text);
    return { accepted: true, turnId: activeTurn.id };
  }
  if (message.method === 'interrupt') {
    if (provider === 'antigravity') {
      const { turnId } = message;
      if (!turnId) return { error: 'turn_changed' };
      if (lastInterrupt?.id === turnId && !activeTurn) return { interruptResult: lastInterrupt };
      if (!interrupt(turnId)) return { error: 'turn_changed' };
      return { accepted: true };
    }
    return interrupt() ? { accepted: true } : { error: 'input_unavailable' };
  }
  const deliveryId = message.method === 'send' ? message.deliveryId : null;
  if (deliveryId != null && (typeof deliveryId !== 'string' || !/^[a-f0-9:-]{1,80}$/i.test(deliveryId))) {
    return { error: 'invalid_prompt' };
  }
  if (deliveries.has(deliveryId)) {
    return deliveries.get(deliveryId) === message.text ? { accepted: true } : { error: 'invalid_prompt' };
  }
  if (!canSend()) return { error: 'input_unavailable' };
  if (message.method === 'send') {
    const { text, images = [] } = message;
    if (typeof text !== 'string' || !Array.isArray(images) || (!text.trim() && !images.length)
        || Buffer.byteLength(text) > 16_384 || images.length > 3 || (images.length && !connection.features.images)
        || images.some((image) => !/^image\/(?:png|jpeg|gif|webp)$/.test(image?.mime)
          || typeof image.content !== 'string' || !image.content || image.content.length > 1398104
          || Buffer.from(image.content, 'base64').toString('base64') !== image.content)) {
      return { error: 'invalid_prompt' };
    }
    busy = true;
    if (deliveryId != null) deliveries.set(deliveryId, text);
    void send(text, images);
    return { accepted: true };
  }
  if (message.method === 'settings' || message.method === 'permission') {
    busy = true;
    try {
      if (message.method === 'permission') {
        await connection.setPermission(message.permission);
      } else {
        const option = models().find(({ id: modelId }) => modelId === message.model);
        if (!option || (message.effort && !option.efforts.includes(message.effort))) return { error: 'invalid_setting' };
        if (connection.settings().model?.current !== option.id) await connection.setModel(option.id);
        if (message.effort && connection.settings().effort?.current !== message.effort) await connection.setEffort(message.effort);
      }
    } catch (error) {
      if (!connection.open) failSession();
      throw error;
    } finally { busy = false; }
    return status();
  }
  return { error: 'unsupported' };
}

function listen() {
  endpoint = createServer((stream) => {
    let frame = '';
    stream.setEncoding('utf8');
    stream.setTimeout(6000, () => stream.destroy());
    stream.on('error', () => {});
    stream.on('data', (chunk) => {
      if (frame === null) return;
      frame += chunk;
      if (frame.length > maxRequest) { stream.destroy(); return; }
      if (!frame.endsWith('\n')) return;
      const raw = frame;
      frame = null;
      Promise.resolve().then(() => request(JSON.parse(raw))).then((result) => stream.end(JSON.stringify(result) + '\n'),
        () => stream.end('{"error":"request_failed"}\n'));
    });
  });
  return new Promise((resolve, reject) => {
    endpoint.once('error', reject);
    endpoint.listen(socket, () => {
      endpoint.off('error', reject);
      endpoint.on('error', () => {});
      chmodSync(socket, 0o600);
      resolve();
    });
  });
}

async function stop() {
  if (stopping) return;
  stopping = true;
  endPermission();
  rmSync(metadata, { force: true });
  endpoint?.close();
  input?.close();
  process.stdin.unref?.();
  finishStop();
  if (!backendExit) {
    await Promise.race([connection?.close().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1200))]);
    terminateBackend();
  }
}

function terminateBackend() {
  if (backendExit || child.killed) return;
  child.kill();
  const fallback = setTimeout(() => { if (!backendExit) child.kill('SIGKILL'); }, 1200);
  fallback.unref();
  void exited.then(() => clearTimeout(fallback));
}

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void stop());

try {
  connection = await connectAgentAcp({ provider, input: child.stdin, output: child.stdout, cwd, session: resume ? { id: resume.nativeId } : 'new',
    onPermission: askPermission, onForm: askForm, promptTimeoutMs: options.promptTimeoutMs, cancelTimeoutMs: options.cancelTimeoutMs });
  await applyLaunchSettings();
  if (resume) {
    const history = createInterface({ input: createReadStream(filename), crlfDelay: Infinity });
    for await (const line of history) {
      const { id: message } = JSON.parse(line);
      if (!Number.isSafeInteger(message) || message <= next) throw new Error('Invalid Workbench ACP history.');
      next = message;
    }
  } else {
    writeFileSync(filename, '', { mode: 0o600, flag: 'wx' });
  }
  await listen();
  writeFileSync(metadata + '.tmp', JSON.stringify({ id, nativeId: connection.id, pid: process.pid, cwd, filename, startedAt,
    features: { interactions: true, steering: connection.supportsSteering,
      images: connection.features.images, interrupt: true, permission: connection.features.permissions,
      ...(provider === 'antigravity' && { interruptRequiresTurn: true }) } }),
    { mode: 0o600, flag: 'wx' });
  renameSync(metadata + '.tmp', metadata);
  input = createInterface({ input: process.stdin, output: process.stdout, terminal, prompt: promptLabel });
  input.on('line', (line) => {
    if (permission) {
      const number = /^[0-8]$/.test(line.trim()) ? Number(line.trim()) : NaN;
      if (!Number.isInteger(number) || number > permission.choices.length) { input.prompt(); return; }
      if (number === 0) interrupt();
      else {
        endPermission(permission.choices[number - 1].optionId);
        publish('Working', 'working');
      }
      return;
    }
    if (line.trim() === '/exit') { void stop(); return; }
    if (!connection.open || busy || stopping) return;
    if (line.trim()) { busy = true; void send(line); }
    else input.prompt();
  });
  input.on('SIGINT', () => {
    if (busy) interrupt();
    else void stop();
  });
  input.on('close', () => void stop());
  publish('Idle');
  if (initial?.trim()) { busy = true; void send(initial); }
  else input.prompt();
  await exited;
  if (unavailable) await stopped;
} catch (error) {
  const blocker = errorCategory(error);
  if (blocker) publish('Blocked ' + blocker, 'permission', blocker);
  process.stderr.write(name + ': ' + String(error.message).replace(/\p{Cc}/gu, ' ').slice(0, 1200) + '\n');
  process.exitCode = 1;
} finally {
  await stop();
}
