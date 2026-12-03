import { isAbsolute } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const maxFrame = 4 * 1024 * 1024;
const maxPrompt = 128 * 1024;

class DshAcpTransport {
  constructor(input, output, notify) {
    this.input = input;
    this.output = output;
    this.notify = notify;
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.pending = new Map();
    this.sequence = 0;
    this.read = (chunk) => this.receive(chunk);
    this.end = () => this.stop(new Error('DeepSeek Harness ACP transport closed.'));
    this.fail = (error) => this.stop(error);
    output.on('data', this.read);
    output.once('end', this.end);
    for (const stream of [input, output]) {
      stream.on('error', this.fail);
      stream.once('close', () => {
        stream.off('error', this.fail);
        this.end();
      });
    }
  }

  stop(error = new Error('DeepSeek Harness ACP connection closed.')) {
    if (this.error) return;
    this.error = error;
    this.output.off('data', this.read);
    this.output.off('end', this.end);
    // The process owner keeps responsibility for closing both streams.
    // Keep the data pipe drained and its error listener until the owner closes it.
    this.output.resume();
    this.buffer = '';
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  write(frame) {
    if (this.error) return;
    try {
      this.input.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n', (error) => {
        if (error) this.stop(error);
      });
    } catch (error) {
      this.stop(error);
    }
  }

  request(method, params, timeout) {
    if (this.error) return Promise.reject(this.error);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.stop(new Error(`DeepSeek Harness ACP request timed out (${method}).`)), timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  receive(chunk) {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let end;
    while ((end = this.buffer.indexOf('\n')) !== -1) {
      if (end > maxFrame) break;
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      if (!line.trim()) continue;
      try {
        this.dispatch(JSON.parse(line));
      } catch (error) {
        this.stop(error);
      }
      if (this.error) return;
    }
    if (this.buffer.length > maxFrame) this.stop(new Error('DeepSeek Harness ACP frame exceeds the read limit.'));
  }

  dispatch(frame) {
    if (frame?.jsonrpc !== '2.0') throw new Error('Invalid DeepSeek Harness ACP frame.');
    if (typeof frame.method === 'string') {
      if (Object.hasOwn(frame, 'id')) {
        if (frame.method === 'session/request_permission') {
          this.write({ id: frame.id, result: { outcome: { outcome: 'cancelled' } } });
        } else {
          this.write({ id: frame.id, error: { code: -32601, message: 'Method not supported by Workbench' } });
        }
      } else if (frame.method === 'session/update') {
        this.notify(frame.params);
      }
      return;
    }
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(frame.id);
    if (frame.error) {
      const error = new Error(typeof frame.error.message === 'string' ? frame.error.message : 'DeepSeek Harness ACP request failed.');
      error.rpcCode = frame.error.code;
      pending.reject(error);
    } else if (Object.hasOwn(frame, 'result')) {
      pending.resolve(frame.result);
    } else {
      pending.reject(new Error('Invalid DeepSeek Harness ACP response.'));
    }
  }
}

function selector(config, id) {
  const option = config?.find((entry) => entry?.id === id && entry.type === 'select');
  if (typeof option?.currentValue !== 'string' || !Array.isArray(option.options)) return null;
  const options = [];
  for (const item of option.options) {
    const grouped = Array.isArray(item?.options);
    for (const choice of grouped ? item.options : [item]) {
      if (typeof choice?.value !== 'string' || typeof choice.name !== 'string') continue;
      options.push({ value: choice.value, label: choice.name,
        ...(grouped && typeof item.name === 'string' && { group: item.name }) });
    }
  }
  return { current: option.currentValue, options };
}

function settingsFor(options) {
  const config = Array.isArray(options) ? options : [];
  return { model: selector(config, 'model'), effort: selector(config, 'reasoning_effort') };
}

function validId(id) {
  return typeof id === 'string' && id.trim().length > 0 && id.length <= 1024 && !/\p{Cc}/u.test(id);
}

// input is the caller-owned CLI's stdin and output is its stdout. For a
// standalone dsh --profile acp process dedicated to this connector, pass
// session: 'new' or session: { id } and an absolute cwd. Only the caller
// manages that process, its environment, and any storage ownership checks.
export async function connectDshAcp({ input, output, cwd, session,
  requestTimeoutMs = 15_000, promptTimeoutMs = 300_000 }) {
  const create = session === 'new';
  const requestedId = create ? undefined : session?.id;
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0') || (!create && !validId(requestedId))) {
    throw new TypeError('A workspace and an explicit DeepSeek Harness ACP session selection are required.');
  }
  for (const timeout of [requestTimeoutMs, promptTimeoutMs]) {
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
      throw new TypeError('Invalid DeepSeek Harness ACP timeout.');
    }
  }
  if (!input?.writable || !output?.readable) throw new TypeError('DeepSeek Harness ACP requires writable stdin and readable stdout.');

  let id;
  let settings;
  let active;
  let closing;
  let settingQueue = Promise.resolve();
  const peer = new DshAcpTransport(input, output, (params) => {
    if (!id || params?.sessionId !== id) return;
    const update = params.update;
    if (update?.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      settings = settingsFor(update.configOptions);
    }
    if (!active || update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text'
        || typeof update.content.text !== 'string') return;
    const text = update.content.text;
    if (active.text.length + text.length > maxFrame) {
      peer.stop(new Error('DeepSeek Harness ACP reply exceeds the read limit.'));
      return;
    }
    active.text += text;
    if (active.onText) {
      try {
        Promise.resolve(active.onText(text)).catch(() => {});
      } catch { /* UI observers cannot break protocol delivery. */ }
    }
  });
  const request = (method, params, timeout = requestTimeoutMs) => peer.request(method, params, timeout);
  try {
    const info = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const capabilities = info?.agentCapabilities?.sessionCapabilities;
    if (info?.agentInfo?.name !== 'deepseek-harness-acp' || info.protocolVersion !== 1
        || !capabilities?.close || (!create && !capabilities.resume)) {
      throw new Error('Expected a compatible DeepSeek Harness ACP runtime.');
    }
    const target = { cwd, mcpServers: [] };
    const opened = await (create ? request('session/new', target)
      : request('session/resume', { ...target, sessionId: requestedId }));
    if (!opened || typeof opened !== 'object' || Array.isArray(opened)
        || (!create && Object.hasOwn(opened, 'sessionId') && opened.sessionId !== requestedId)) {
      throw new Error('DeepSeek Harness ACP did not confirm the selected session.');
    }
    id = create ? opened?.sessionId : requestedId;
    if (!validId(id)) throw new Error('DeepSeek Harness ACP did not return a valid session ID.');
    settings = settingsFor(opened?.configOptions);
  } catch (error) {
    peer.stop(error);
    throw error;
  }

  function checkOpen() {
    if (closing || peer.error) throw peer.error || new Error('DeepSeek Harness ACP session is closing.');
  }

  function setChoice(key, configId, value) {
    const operation = settingQueue.then(async () => {
      checkOpen();
      if (!settings[key]?.options.some((option) => option.value === value)) {
        throw new Error(`DeepSeek Harness ACP did not advertise this ${key} choice.`);
      }
      const response = await request('session/set_config_option', { sessionId: id, configId, value });
      if (!Array.isArray(response?.configOptions)) throw new Error('DeepSeek Harness ACP did not return configuration options.');
      settings = settingsFor(response.configOptions);
      return structuredClone(settings);
    });
    settingQueue = operation.catch(() => {});
    return operation;
  }

  return Object.freeze({
    id,
    get features() {
      const open = !closing && !peer.error;
      return { model: open && Boolean(settings.model?.options.length), effort: open && Boolean(settings.effort?.options.length),
        images: false, permissions: false, mode: false };
    },
    settings: () => structuredClone(settings),
    setModel: (value) => setChoice('model', 'model', value),
    setEffort: (value) => setChoice('effort', 'reasoning_effort', value),
    async prompt(text, { onText } = {}) {
      checkOpen();
      if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > maxPrompt) {
        throw new TypeError('DeepSeek Harness ACP requires a non-empty text prompt within the size limit.');
      }
      if (onText !== undefined && typeof onText !== 'function') throw new TypeError('onText must be a function.');
      if (active) throw new Error('DeepSeek Harness ACP is already processing a prompt.');
      active = { text: '', onText };
      try {
        const result = await request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text }] }, promptTimeoutMs);
        if (typeof result?.stopReason !== 'string') throw new Error('DeepSeek Harness ACP did not return a stop reason.');
        return { text: active.text, stopReason: result.stopReason };
      } finally {
        active = undefined;
      }
    },
    close() {
      closing ||= request('session/close', { sessionId: id }).finally(() => peer.stop());
      return closing;
    },
  });
}
