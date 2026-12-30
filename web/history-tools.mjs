const callTypes = new Set(['function_call', 'custom_tool_call']);
const outputTypes = new Set(['function_call_output', 'custom_tool_call_output']);
const turnBoundaries = new Set(['task_started', 'task_complete', 'turn_started', 'turn_completed', 'turn_aborted', 'user_message']);
const toolName = /^[\w.:-]{1,150}$/;
const maxInvocation = 12_000;
const maxOutput = 24_000;
const confirmationRequest = /\bconfirmations[\s'",]+request\b/;
const keyPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const resultId = /\\*"id\\*"\s*:\s*\\*"([0-9a-f-]{36})\\*"/gi;

export function recordedToolInvocation(input) {
  if (input == null) return {};
  const value = typeof input === 'string' ? input : JSON.stringify(input, null, 2);
  return typeof value === 'string' && value.trim()
    ? { invocation: value.slice(0, maxInvocation), ...(value.length > maxInvocation && { invocationTruncated: true }) } : {};
}

export function recordedToolOutput(output) {
  return typeof output === 'string'
    ? { output: output.slice(0, maxOutput), ...(output.length > maxOutput && { outputTruncated: true }) } : {};
}

function execKind(item) {
  if (typeof item?.name !== 'string') return null;
  const name = item.name.replace(/^functions\./, '');
  if (name === 'exec' && item.type === 'custom_tool_call') return 'script';
  if (name === 'exec_command' && item.type === 'function_call') return 'command';
  return null;
}

function execInvocation(item, kind) {
  let text;
  if (kind === 'script') text = item.input;
  if (kind === 'command' && typeof item.arguments === 'string') {
    try { text = JSON.parse(item.arguments)?.cmd; } catch {}
  }
  if (typeof text !== 'string' || !text.trim()) return {};
  return { invocation: text.slice(0, maxInvocation), ...(text.length > maxInvocation && { invocationTruncated: true }) };
}

function consoleOutput(text, kind) {
  if (kind === 'script' && /^Script (?:error|failed)(?::|\r?\n|$)/.test(text)) return { output: text, failed: true };
  const boundary = /\r?\n(?:Final output|Output):\r?\n/.exec(text);
  if (!boundary) return { output: text };
  const header = text.slice(0, boundary.index);
  const output = text.slice(boundary.index + boundary[0].length);
  if (kind === 'command' && header.startsWith('Chunk ID:')) {
    const exit = /^Process exited with code (-?\d+)\r?$/m.exec(header);
    if (exit && Number.isSafeInteger(Number(exit[1]))) return { output, exitCode: Number(exit[1]) };
  }
  if (kind === 'script' && /^Script completed(?:\r?\n|$)/.test(header)) {
    let command;
    try { command = JSON.parse(output); } catch {}
    if (typeof command?.output === 'string' && typeof command.wall_time_seconds === 'number'
        && Object.hasOwn(command, 'chunk_id') && Number.isSafeInteger(command.exit_code)) {
      return { output: command.output, exitCode: command.exit_code };
    }
    return { output };
  }
  return { output: text };
}

export function execResult(call, result) {
  if (call?.type !== 'response_item' || result?.type !== 'response_item') return null;
  const item = call.payload;
  const value = result.payload;
  const kind = execKind(item);
  const resultType = kind === 'script' ? 'custom_tool_call_output' : 'function_call_output';
  if (!kind || value?.type !== resultType || typeof item.call_id !== 'string' || !item.call_id
      || value.call_id !== item.call_id) return null;
  const text = typeof value.output === 'string' ? value.output
    : Array.isArray(value.output) ? value.output
      .filter((part) => ['text', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string')
      .map(({ text }) => text).join('\n') : '';
  const { output, ...status } = consoleOutput(text, kind);
  return { ...status, output: output.slice(0, maxOutput), ...(output.length > maxOutput && { outputTruncated: true }) };
}

function receiptIds(output) {
  const texts = Array.isArray(output) ? output.map((part) => part?.text) : [output];
  const ids = new Set();
  for (const text of texts) {
    if (typeof text !== 'string' || !text.includes('"id')) continue;
    for (const [, id] of text.matchAll(resultId)) {
      if (keyPattern.test(id)) ids.add(id);
      if (ids.size >= 16) return [...ids];
    }
  }
  return [...ids];
}

// History pages are scanned from the latest bytes toward the earliest messages.
export class HistoryTools {
  #calls = [];
  #outputs = new Map();
  #following;
  #currentTurn;
  runningNames = [];

  constructor(latest) { this.#currentTurn = latest; }

  #attach(message) {
    if (message && this.#calls.length) message.tools = [...this.#calls.reverse(), ...(message.tools || [])];
    this.#calls = [];
  }

  observe(row, message, offset) {
    const item = row?.payload;
    if (message?.role === 'user' || row?.type === 'event_msg' && turnBoundaries.has(item?.type)) {
      this.finish();
      this.#following = undefined;
      this.#outputs.clear();
      this.#currentTurn = false;
      return;
    }
    if (message?.role === 'assistant') {
      this.#attach(message);
      this.#following = message;
      if (message.phase === 'final_answer') this.#currentTurn = false;
      return;
    }
    if (row?.type !== 'response_item' || typeof item?.call_id !== 'string' || !item.call_id) return;
    if (outputTypes.has(item.type)) {
      this.#outputs.set(item.call_id, { offset, time: Date.parse(row.timestamp), receipts: receiptIds(item.output) });
      return;
    }
    if (!callTypes.has(item.type) || typeof item.name !== 'string' || !toolName.test(item.name)) return;
    const result = this.#outputs.get(item.call_id);
    const elapsed = result?.time - Date.parse(row.timestamp);
    const state = result ? 'finished' : this.#currentTurn ? 'running' : 'unconfirmed';
    const kind = execKind(item);
    const invocation = execInvocation(item, kind);
    const fromRequest = kind && result && Number.isFinite(result.time)
      && confirmationRequest.test(invocation.invocation || '');
    this.#outputs.delete(item.call_id);
    if (state === 'running') this.runningNames.push(item.name);
    this.#calls.push({ id: offset, name: item.name, state, ...(elapsed >= 0 && { elapsed }),
      ...(kind && result && { resultOffset: result.offset }), ...invocation,
      ...(fromRequest && { confirmationRequestAt: result.time,
        ...(result.receipts.length > 0 && { confirmationRequests: result.receipts }) }) });
  }

  finish() { this.#attach(this.#following); }
}
