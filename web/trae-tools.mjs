const invocationLimit = 12_000;
const outputLimit = 24_000;
const toolName = /^[\w.:-]{1,150}$/;

export const traeToolTypes = [
  'commandExecution', 'terminalInteraction', 'fileChange', 'mcpToolCall',
  'dynamicToolCall', 'collabAgentToolCall', 'webSearch', 'imageView', 'imageGeneration',
];

const states = new Map([
  ['inProgress', 'running'], ['completed', 'finished'], ['failed', 'failed'],
  ['declined', 'declined'], ['backgrounded', 'backgrounded'],
]);

function commandName(item) {
  if (item.source === 'unifiedExecStartup') return 'Bash';
  if (item.source === 'agent' && typeof item.command === 'string') {
    // The canonical record uses labels such as "Read …" and "Skill(…)"
    // for abstract tools that the native CLI projects as command executions.
    const label = /^(Read)(?:\s|$)|^['"]?(Skill)\(/u.exec(item.command);
    if (label) return label[1] || label[2];
  }
  return item.type;
}

export function traeTool(item, row) {
  if (item.type === 'commandExecution' && item.source === 'userShell') return;
  const name = item.type === 'commandExecution' ? commandName(item)
    : typeof item.tool === 'string' && toolName.test(item.tool) ? item.tool : item.type;
  const id = row.rollout_ordinal + 1;
  const state = states.get(item.status) || 'unconfirmed';
  const revision = row.updated_at_ordinal;
  const elapsed = item.durationMs;
  return { id, name, state,
    ...(Number.isSafeInteger(elapsed) && elapsed >= 0 && { elapsed }),
    resultOffset: id,
    ...(Number.isSafeInteger(revision) && { resultRevision: revision }),
  };
}

function textContent(parts, type) {
  if (!Array.isArray(parts)) return;
  const lines = parts.filter((part) => part?.type === type && typeof part.text === 'string').map(({ text }) => text);
  if (lines.length) return lines.join('\n');
}

function commandOutput(item) {
  const raw = item.rawOutput;
  if (typeof item.aggregatedOutput === 'string') return item.aggregatedOutput;
  if (typeof raw?.aggregated_output === 'string') return raw.aggregated_output;
  const streams = [raw?.stdout, raw?.stderr].filter((text) => typeof text === 'string');
  if (streams.length) return streams.filter(Boolean).join('\n');
}

export function traeToolResult(item) {
  const result = {};
  let output;
  if (item.type === 'commandExecution' || item.type === 'terminalInteraction') {
    const command = item.command ?? item.rawOutput?.command;
    if (typeof command === 'string' && command.trim()) {
      result.invocation = command.slice(0, invocationLimit);
      if (command.length > invocationLimit) result.invocationTruncated = true;
    }
    if (item.type === 'commandExecution') {
      output = commandOutput(item);
      const exitCode = item.exitCode ?? item.rawOutput?.exit_code;
      if (Number.isSafeInteger(exitCode)) result.exitCode = exitCode;
    }
  } else if (item.type === 'mcpToolCall') {
    output = item.error?.message ?? textContent(item.result?.content, 'text');
    if (item.result?.isError === true) result.failed = true;
  } else if (item.type === 'dynamicToolCall') {
    output = textContent(item.contentItems, 'inputText');
    if (item.success === false) result.failed = true;
  } else if (item.type === 'fileChange') output = item.stderr;
  if (typeof output === 'string') {
    result.output = output.slice(0, outputLimit);
    if (output.length > outputLimit) result.outputTruncated = true;
  }
  return result;
}
