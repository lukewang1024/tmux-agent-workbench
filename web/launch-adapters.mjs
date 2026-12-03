import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const run = promisify(execFile);
const modelId = /^(?!-)[a-z0-9._/+:@-]{1,128}$/i;
const plain = (text) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
const command = async (tool, args, env) => (await run(tool, args, {
  cwd: homedir(), env, encoding: 'utf8', timeout: 3500, maxBuffer: 256 * 1024,
})).stdout;

function queryModels(tool, args, env, initialize, read, cwd = homedir()) {
  return new Promise((resolve) => {
    const child = spawn(tool, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const timer = setTimeout(() => finish([]), 4500);
    let finished = false;

    function finish(models) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.destroy();
      child.kill();
      resolve(models);
    }

    const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
    child.on('error', () => finish([]));
    child.on('close', () => finish([]));
    child.stdin.on('error', () => finish([]));
    lines.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      const models = read(message, send);
      if (models) finish(models);
    });
    send(initialize);
  });
}

function claudeModels(env) {
  // Read-only SDK initialization, without sending a prompt or creating a session on disk.
  return queryModels('claude', ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--setting-sources', 'user'],
  env, { type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }, (message) => {
    if (message?.type !== 'control_response' || message.response?.request_id !== 'models') return;
    const models = message.response.response?.models;
    return (Array.isArray(models) ? models : []).filter((item) => typeof item?.value === 'string' && item.value !== 'default').map((item) => ({
      id: item.value, label: item.displayName, efforts: item.supportedEffortLevels,
    }));
  });
}

function traeModels(env) {
  return queryModels('traex', ['app-server', '--listen', 'stdio://', '-c', 'mcp_servers={}', '-c', 'features.hooks=false'],
    env, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      clientInfo: { name: 'tmux-agent-workbench', version: '1.0.0' },
    } }, (message, send) => {
      if (message?.id === 1) {
        if (message.error) return [];
        send({ jsonrpc: '2.0', method: 'initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'model/list', params: { limit: 200 } });
      }
      if (message?.id !== 2) return;
      const models = message.result?.data;
      return (Array.isArray(models) ? models : []).filter((item) => item && !item.hidden).map((item) => ({
        id: item.model || item.id, label: item.displayName,
        efforts: Array.isArray(item.supportedReasoningEfforts)
          ? item.supportedReasoningEfforts.map((effort) => effort?.reasoningEffort || effort) : [],
      }));
    });
}

async function claudeTraeModels(env) {
  const output = JSON.parse(await command('claude-trae', ['--workbench-models'], env));
  return Array.isArray(output) ? output : [];
}

async function opencodeModels(env) {
  const output = await command('opencode', ['models', '--pure'], env)
    .catch(() => command('opencode', ['models'], env));
  return plain(output).split('\n').map((line) => line.trim())
    .filter((id) => id.includes('/')).map((id) => ({ id }));
}

async function antigravityModels(env) {
  // Each row is an installed CLI model ID, including variants whose IDs carry an effort.
  const output = await command('agy', ['models'], env);
  return plain(output).split('\n').flatMap((line) => {
    const [, id, label] = /^\s*([a-z0-9][a-z0-9._:-]*)(?:\t+| {2,})(\S.*)$/i.exec(line) || [];
    return id && id.toLowerCase() !== 'id' && id.toLowerCase() !== 'slug' ? [{ id, label }] : [];
  });
}

async function geminiModels(env) {
  const cwd = await mkdtemp(join(tmpdir(), 'workbench-gemini-models-'));
  try {
    return await queryModels('gemini', ['--acp'], env, {
      jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'tmux-agent-workbench', version: '1.0.0' },
      },
    }, (message, send) => {
      if (message?.id === 1) {
        if (message.error) return [];
        send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } });
      }
      if (message?.id !== 2) return;
      const models = message.result?.models?.availableModels;
      return (Array.isArray(models) ? models : []).map((model) => ({ id: model?.modelId, label: model?.name }));
    }, cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function piModels(env) {
  const output = await command('pi', ['--list-models'], env);
  return plain(output).split('\n').flatMap((line) => {
    const [, provider, model] = /^\s*(\S+)\s+(\S+)\s+\d+\S*\s+\d+\S*\s+(?:yes|no)\s+(?:yes|no)\s*$/i.exec(line) || [];
    return provider && model ? [{ id: provider + '/' + model }] : [];
  });
}

// Providers share the launch form, while each adapter selects its own metadata source.
const adapters = {
  codex: { managed: true, controls: ['permission', 'speed'], load: (_, readCodex) => readCodex() },
  claude: { load: claudeModels },
  'claude-trae': { load: claudeTraeModels, customModel: false },
  opencode: { load: opencodeModels },
  antigravity: { load: antigravityModels },
  gemini: { load: geminiModels },
  pi: { load: piModels },
  traex: { load: traeModels },
};

function projectModels(provider, models) {
  const result = new Map();
  for (const model of models) {
    const id = model?.id;
    if (typeof id !== 'string' || !modelId.test(provider.id === 'claude' ? id.replace(/\[1m\]$/, '') : id)
        || id.length > 128) continue;
    const label = typeof model.label === 'string' ? model.label.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 100) : '';
    const efforts = (Array.isArray(model.efforts) ? model.efforts : [])
      .filter((effort) => provider.efforts?.includes(effort));
    result.set(id, { id, label: label || id, efforts: [...new Set(efforts)] });
    if (result.size >= 500) break;
  }
  return [...result.values()];
}

export function loadLaunchCatalog(env, readCodex) {
  const recent = new Map();
  return async (options, target) => {
    const providers = await Promise.all((options.providers || []).map(async (provider) => {
      const adapter = adapters[provider.id] || {};
      const managed = provider.managed ?? Boolean(adapter.managed);
      const capabilities = { ...provider, managed, controls: adapter.controls || [],
        ...(adapter.customModel === false && { customModel: false }) };
      if (!adapter.load || (target !== 'agent' && !managed)) return {
        ...capabilities, models: [],
      };
      let cached = recent.get(provider.id);
      if (!cached || cached.until <= Date.now()) {
        const task = Promise.resolve().then(() => adapter.load(env, readCodex)).catch(() => []);
        cached = { task, until: Date.now() + 60_000 };
        recent.set(provider.id, cached);
      }
      return { ...capabilities, models: projectModels(provider, await cached.task) };
    }));
    return { ...options, providers, models: providers.find(({ id }) => id === 'codex')?.models || [] };
  };
}
