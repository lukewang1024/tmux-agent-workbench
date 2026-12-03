import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { connectDshAcp } from './dsh-acp.mjs';

const [, , launcher, initial] = process.argv;
const directory = dirname(fileURLToPath(import.meta.url));
const id = randomUUID();
const filename = join(directory, id + '.jsonl');
const metadata = join(directory, process.pid + '.json');
const socket = join(directory, process.pid + '.sock');
const cwd = process.cwd();
const startedAt = Math.round(Date.now() - process.uptime() * 1000);
const child = spawn(launcher, ['--profile', 'acp'], { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
let stopping = false;
let busy = false;
let endpoint;
let input;
let connection;
let next = 0;

child.on('error', (error) => child.stdout.destroy(error));
let backendExit;
const exited = new Promise((resolve) => {
  child.once('close', (status, signal) => { backendExit = { status, signal }; resolve(); });
});

function append(role, text) {
  appendFileSync(filename, JSON.stringify({ id: ++next, role, text: text.slice(0, 32_000), time: new Date().toISOString() }) + '\n',
    { mode: 0o600 });
}

function ready() {
  return !stopping && !backendExit && !busy && !input?.line?.trim();
}

function status() {
  const { model, effort } = connection.settings();
  const selected = model?.options.find(({ value }) => value === model.current);
  return { inputReady: ready(), model: model?.current, label: selected?.label, effort: effort?.current,
    modelWritable: Boolean(connection.features.model) };
}

function models() {
  const { model, effort } = connection.settings();
  return (model?.options || []).map(({ value: id, label }) => ({
    id, label, efforts: (id === model.current ? effort?.options || [] : []).map(({ value }) => value),
  }));
}

async function send(text) {
  append('user', text);
  process.stdout.write('\n> ' + text + '\n\n');
  try {
    const reply = await connection.prompt(text, { onText: (chunk) => process.stdout.write(chunk.replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]/g, '')) });
    if (reply.text) append('assistant', reply.text);
  } catch (error) {
    const message = 'DeepSeek Harness: ' + error.message.replace(/\p{Cc}/gu, ' ').slice(0, 1200);
    append('assistant', message);
    process.stderr.write(message + '\n');
  } finally {
    process.stdout.write('\n');
    busy = false;
    if (!stopping) input?.prompt();
  }
}

async function request(message) {
  if (!connection || message.thread !== id) return { error: 'session_changed' };
  if (message.method === 'status') return status();
  if (message.method === 'models') return { models: models() };
  if (!ready()) return { error: 'input_unavailable' };
  if (message.method === 'send') {
    if (typeof message.text !== 'string' || !message.text.trim() || Buffer.byteLength(message.text) > 16_384
        || message.images?.length) return { error: 'invalid_prompt' };
    busy = true;
    void send(message.text);
    return { accepted: true };
  }
  if (message.method === 'settings') {
    const option = models().find(({ id }) => id === message.model);
    if (!option || message.effort && !option.efforts.includes(message.effort)) return { error: 'invalid_setting' };
    busy = true;
    try {
      if (connection.settings().model?.current !== option.id) await connection.setModel(option.id);
      if (message.effort && connection.settings().effort?.current !== message.effort) await connection.setEffort(message.effort);
      return status();
    } finally { busy = false; }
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
      if (frame.length > 48_000) { stream.destroy(); return; }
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
  rmSync(metadata, { force: true });
  endpoint?.close();
  input?.close();
  if (!backendExit) {
    await Promise.race([connection?.close().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1200))]);
    if (!backendExit) child.kill();
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void stop());

try {
  connection = await connectDshAcp({ input: child.stdin, output: child.stdout, cwd, session: 'new' });
  writeFileSync(filename, '', { mode: 0o600, flag: 'wx' });
  await listen();
  writeFileSync(metadata + '.tmp', JSON.stringify({ id, nativeId: connection.id, pid: process.pid, cwd, filename, startedAt }),
    { mode: 0o600, flag: 'wx' });
  renameSync(metadata + '.tmp', metadata);
  input = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY), prompt: 'DeepSeek > ' });
  input.on('line', (line) => {
    if (line.trim() === '/exit') { void stop(); return; }
    if (line.trim() && !busy && !stopping) { busy = true; void send(line); }
    else if (!stopping && !busy) input.prompt();
  });
  input.on('close', () => void stop());
  if (initial?.trim()) { busy = true; void send(initial); }
  else input.prompt();
  await exited;
} catch (error) {
  process.stderr.write('DeepSeek Harness: ' + error.message.replace(/\p{Cc}/gu, ' ').slice(0, 1200) + '\n');
  process.exitCode = 1;
} finally {
  await stop();
}
