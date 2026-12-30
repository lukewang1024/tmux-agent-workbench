import { isAbsolute } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const maxFrame = 4 * 1024 * 1024;
const maxPrompt = 128 * 1024;
const imageLimit = 1024 * 1024;
const runtimes = {
  dsh: { name: 'deepseek-harness-acp', effort: 'reasoning_effort' },
  antigravity: { name: 'Antigravity ACP Server', effort: 'thought_level', mode: 'mode' },
};

class AcpTransport {
  constructor(input, output, notify, authorize) {
    this.input = input;
    this.output = output;
    this.notify = notify;
    this.authorize = authorize;
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.pending = new Map();
    this.sequence = 0;
    this.read = (chunk) => this.receive(chunk);
    this.end = () => this.stop(new Error('ACP transport closed.'));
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

  stop(error = new Error('ACP connection closed.')) {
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
      const timer = timeout === undefined ? undefined
        : setTimeout(() => this.stop(new Error(`ACP request timed out (${method}).`)), timeout);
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
    if (this.buffer.length > maxFrame) this.stop(new Error('ACP frame exceeds the read limit.'));
  }

  dispatch(frame) {
    if (frame?.jsonrpc !== '2.0') throw new Error('Invalid ACP frame.');
    if (typeof frame.method === 'string') {
      if (Object.hasOwn(frame, 'id')) {
        if (frame.method === 'elicitation/create' && this.elicit) {
          this.elicit(frame.params, (result) => this.write({ id: frame.id, result: result ?? { action: 'cancel' } }));
        } else if (frame.method === 'session/request_permission') {
          const cancelled = { outcome: 'cancelled' };
          const respond = (optionId) => this.write({ id: frame.id, result: {
            outcome: optionId ? { outcome: 'selected', optionId } : cancelled,
          } });
          if (this.authorize) this.authorize(frame.params, respond);
          else respond();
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
      const error = new Error(typeof frame.error.message === 'string' ? frame.error.message : 'ACP request failed.');
      error.rpcCode = frame.error.code;
      pending.reject(error);
    } else if (Object.hasOwn(frame, 'result')) {
      pending.resolve(frame.result);
    } else {
      pending.reject(new Error('Invalid ACP response.'));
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

function settingsFor(options, runtime) {
  const config = Array.isArray(options) ? options : [];
  return { model: selector(config, 'model'), effort: selector(config, runtime.effort),
    ...(runtime.mode && { permission: selector(config, runtime.mode) }) };
}

function validId(id) {
  return typeof id === 'string' && id.trim().length > 0 && id.length <= 1024 && !/\p{Cc}/u.test(id);
}

// input is the caller-owned CLI's stdin and output is its stdout. For a
// standalone dsh --profile acp process dedicated to this connector, pass
// session: 'new' or session: { id } and an absolute cwd. Only the caller
// manages that process, its environment, and any storage ownership checks.
export const connectDshAcp = (options) => connectAgentAcp({ ...options, provider: 'dsh' });

export async function connectAgentAcp({ provider, input, output, cwd, session, onPermission, onForm,
  requestTimeoutMs = 15_000, promptTimeoutMs = 300_000, cancelTimeoutMs = 15_000 }) {
  const runtime = Object.hasOwn(runtimes, provider) && runtimes[provider];
  if (!runtime) throw new TypeError('Unknown Workbench ACP provider.');
  const create = session === 'new';
  const requestedId = create ? undefined : session?.id;
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0') || (!create && !validId(requestedId))) {
    throw new TypeError('A workspace and an explicit ACP session selection are required.');
  }
  for (const timeout of [requestTimeoutMs, promptTimeoutMs, cancelTimeoutMs]) {
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
      throw new TypeError('Invalid ACP timeout.');
    }
  }
  if (!input?.writable || !output?.readable) throw new TypeError('ACP requires writable stdin and readable stdout.');

  let id;
  let settings;
  let supportsImages = false;
  let promptSteers = false;
  let active;
  let closing;
  let settingQueue = Promise.resolve();
  const peer = new AcpTransport(input, output, (params) => {
    if (!id || params?.sessionId !== id) return;
    const update = params.update;
    // Count progress on this prompt, never unrelated session or configuration traffic.
    if (active && !active.cancelling && !active.permissions.size &&
        ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
      clearTimeout(active.timer);
      active.remaining = promptTimeoutMs;
      armPromptDeadline(active);
    }
    if (update?.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      settings = settingsFor(update.configOptions, runtime);
    }
    if (active && !active.cancelling && ['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
      try { Promise.resolve(active.onTool?.(structuredClone(update))).catch(() => {}); } catch { /* UI observers cannot break protocol delivery. */ }
    }
    if (!active || active.cancelling || update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text'
        || typeof update.content.text !== 'string') return;
    const text = update.content.text;
    if (active.text.length + text.length > maxFrame) {
      peer.stop(new Error('ACP reply exceeds the read limit.'));
      return;
    }
    active.text += text;
    if (active.onText) {
      try {
        Promise.resolve(active.onText(text)).catch(() => {});
      } catch { /* UI observers cannot break protocol delivery. */ }
    }
  }, onPermission && ((params, respond) => {
    const turn = active;
    if (!turn || turn.cancelling || params?.sessionId !== id || !Array.isArray(params.options)) {
      respond();
      return;
    }
    const options = params.options.slice(0, 8).filter((option) =>
      validId(option?.optionId) && typeof option?.name === 'string' && option.name.length > 0);
    if (!options.length) { respond(); return; }
    if (!turn.permissions.size) {
      clearTimeout(turn.timer);
      turn.remaining = Math.max(0, turn.deadline - performance.now());
    }
    const finish = (selected) => {
      if (!turn.permissions.delete(finish)) return;
      respond(options.some(({ optionId }) => optionId === selected) ? selected : undefined);
      if (active === turn && !turn.cancelling && !turn.permissions.size) armPromptDeadline(turn);
    };
    turn.permissions.add(finish);
    const { signal } = turn.approvals;
    Promise.resolve().then(() => {
      if (!signal.aborted) return onPermission(options, params.toolCall, signal);
    }).then(finish, () => finish());
  }));
  if (onForm) peer.elicit = (params, respond) => {
    const turn = active;
    if (!turn || turn.cancelling || params?.mode !== 'form'
        || (params.sessionId != null && params.sessionId !== id) || turn.permissions.size) return respond();
    clearTimeout(turn.timer);
    turn.remaining = Math.max(0, turn.deadline - performance.now());
    const finish = (answer) => {
      if (!turn.permissions.delete(finish)) return;
      respond(answer);
      if (active === turn && !turn.cancelling && !turn.permissions.size) armPromptDeadline(turn);
    };
    turn.permissions.add(finish);
    Promise.resolve().then(() => onForm(params, turn.approvals.signal)).then(finish, () => finish());
  };
  const request = (method, params, timeout = requestTimeoutMs) => peer.request(method, params, timeout);
  try {
    const info = await request('initialize', { protocolVersion: 1, clientCapabilities: onForm ? { elicitation: { form: {} } } : {} });
    const capabilities = info?.agentCapabilities?.sessionCapabilities;
    if (info?.agentInfo?.name !== runtime.name || info.protocolVersion !== 1
        || !capabilities?.close || (!create && !capabilities.resume)) {
      throw new Error('Expected a compatible ACP runtime for this Agent.');
    }
    // AGY 1.5.25+ yields the previous prompt when another prompt joins the same session.
    const version = /^1\.5\.(\d+)(?:$|[-+])/u.exec(info.agentInfo.version || '');
    promptSteers = provider === 'antigravity' && version && Number(version[1]) >= 25;
    supportsImages = info.agentCapabilities?.promptCapabilities?.image === true;
    const target = { cwd, mcpServers: [] };
    const opened = await (create ? request('session/new', target)
      : request('session/resume', { ...target, sessionId: requestedId }));
    if (!opened || typeof opened !== 'object' || Array.isArray(opened)
        || (!create && Object.hasOwn(opened, 'sessionId') && opened.sessionId !== requestedId)) {
      throw new Error('ACP did not confirm the selected session.');
    }
    id = create ? opened?.sessionId : requestedId;
    if (!validId(id)) throw new Error('ACP did not return a valid session ID.');
    settings = settingsFor(opened?.configOptions, runtime);
  } catch (error) {
    peer.stop(error);
    throw error;
  }

  function checkOpen() {
    if (closing || peer.error) throw peer.error || new Error('ACP session is closing.');
  }

  function armPromptDeadline(turn) {
    turn.deadline = performance.now() + turn.remaining;
    turn.timer = setTimeout(() => cancelPrompt(turn, new Error('ACP request timed out (session/prompt).')), turn.remaining);
  }

  function clearPermissions(turn) {
    turn.approvals.abort();
    for (const finish of turn.permissions) finish();
  }

  function cancelPrompt(turn, timeoutError) {
    if (turn.cancelling) return;
    turn.cancelling = true;
    turn.timeoutError = timeoutError;
    clearTimeout(turn.timer);
    peer.write({ method: 'session/cancel', params: { sessionId: id } });
    clearPermissions(turn);
    turn.timer = setTimeout(() => peer.stop(timeoutError || new Error('ACP cancellation timed out (session/prompt).')), cancelTimeoutMs);
  }

  function setChoice(key, configId, value) {
    const operation = settingQueue.then(async () => {
      checkOpen();
      if (!settings[key]?.options.some((option) => option.value === value)) {
        throw new Error(`ACP did not advertise this ${key} choice.`);
      }
      const response = await request('session/set_config_option', { sessionId: id, configId, value });
      if (!Array.isArray(response?.configOptions)) throw new Error('ACP did not return configuration options.');
      settings = settingsFor(response.configOptions, runtime);
      return structuredClone(settings);
    });
    settingQueue = operation.catch(() => {});
    return operation;
  }

  return Object.freeze({
    id,
    get open() { return !closing && !peer.error; },
    get features() {
      const open = !closing && !peer.error;
      return { model: open && Boolean(settings.model?.options.length), effort: open && Boolean(settings.effort?.options.length),
        images: open && supportsImages, permissions: open && Boolean(settings.permission?.options.length),
        mode: open && Boolean(settings.permission?.options.length) };
    },
    settings: () => structuredClone(settings),
    setModel: (value) => setChoice('model', 'model', value),
    setEffort: (value) => setChoice('effort', runtime.effort, value),
    setPermission: (value) => setChoice('permission', runtime.mode, value),
    get supportsSteering() { return Boolean(promptSteers); },
    get canSteer() {
      return Boolean(promptSteers && active && !closing && !peer.error && !active.cancelling
        && !active.permissions.size && active.flights.length === 1);
    },
    steer(text) {
      if (!this.canSteer || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 16384) return false;
      const turn = active;
      // Keep one deadline and one stream until both RPCs settle. Never resend
      // on a lost reply, or let a later turn inherit this turn's notifications.
      const flight = peer.request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text }] });
      turn.flights.push(flight);
      flight.catch((error) => peer.stop(error));
      return true;
    },
    async prompt(text, { onText, onTool, images = [] } = {}) {
      checkOpen();
      if (typeof text !== 'string' || (!text.trim() && !images.length) || Buffer.byteLength(text) > maxPrompt) {
        throw new TypeError('ACP requires a non-empty text prompt within the size limit.');
      }
      if (!Array.isArray(images) || images.length > 3 || (images.length && !supportsImages)) throw new TypeError('Unsupported ACP attachments.');
      const parts = text ? [{ type: 'text', text }] : [];
      for (const { mime, content } of images) {
        if (!/^image\/(?:png|jpeg|gif|webp)$/.test(mime) || typeof content !== 'string'
            || content.length > Math.ceil(imageLimit / 3) * 4
            || !content || Buffer.from(content, 'base64').toString('base64') !== content) {
          throw new TypeError('Invalid ACP image attachment.');
        }
        parts.push({ type: 'image', mimeType: mime, data: content });
      }
      if (onText !== undefined && typeof onText !== 'function') throw new TypeError('onText must be a function.');
      if (onTool !== undefined && typeof onTool !== 'function') throw new TypeError('onTool must be a function.');
      if (active) throw new Error('ACP is already processing a prompt.');
      const turn = { flights: [], text: '', onText, onTool, remaining: promptTimeoutMs, approvals: new AbortController(), permissions: new Set() };
      active = turn;
      armPromptDeadline(turn);
      let confirmed = false;
      try {
        turn.flights.push(peer.request('session/prompt', { sessionId: id, prompt: parts }));
        let result;
        while (turn.flights.length) {
          result = await turn.flights[0];
          if (typeof result?.stopReason !== 'string') throw new Error('ACP did not return a stop reason.');
          turn.flights.shift();
        }
        confirmed = true;
        if (turn.timeoutError) throw turn.timeoutError;
        return { text: turn.text, stopReason: result.stopReason };
      } catch (error) {
        // A session/update carries only a session ID. Wait for the original
        // prompt's response before opening a new turn on the same session.
        if ((turn.cancelling || turn.flights.length > 1) && !confirmed) peer.stop(turn.timeoutError || error);
        throw turn.timeoutError || error;
      } finally {
        active = undefined;
        clearTimeout(turn.timer);
        clearPermissions(turn);
      }
    },
    cancel() {
      checkOpen();
      if (active) cancelPrompt(active);
      return Boolean(active);
    },
    close() {
      closing ||= request('session/close', { sessionId: id }).finally(() => peer.stop());
      return closing;
    },
  });
}
