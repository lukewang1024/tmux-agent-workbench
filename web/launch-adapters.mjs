import { antigravityModelChoices } from './public/antigravity-models.js';
import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { launchModels, normalizeLaunchOptions, providerSupportsLaunch } from './launch-options.mjs';

const run = promisify(execFile);
const modelId = /^(?!-)[a-z0-9._/+:@-]{1,128}$/i;
export const modelLoadMaxAge = 15_000;
const plain = (text) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
const command = async (tool, args, env, cwd = homedir(), timeout = 3500) => (await run(tool, args, {
  cwd, env, encoding: 'utf8', timeout, maxBuffer: 256 * 1024,
})).stdout;

function commandFromFd(fd, args, env, cwd, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn('/proc/self/fd/3', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe', fd] });
    const chunks = [];
    let size = 0, failure;
    const timer = setTimeout(() => { failure = new Error('Model query timed out'); child.kill('SIGKILL'); }, timeout);
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) { failure = new Error('Model query output too large'); child.kill('SIGKILL'); }
      else chunks.push(chunk);
    });
    child.stderr.resume();
    child.on('error', (error) => { failure = error; });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (failure || code !== 0) reject(failure || new Error('Model query failed'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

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

function claudeModels(env, project = (models) => models.filter((item) => item.value !== 'default').map((item) => ({
  id: item.value, label: item.displayName, efforts: item.supportedEffortLevels,
}))) {
  // Read-only SDK initialization, without sending a prompt or creating a session on disk.
  return queryModels('claude', ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--setting-sources', 'user'],
  env, { type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }, (message) => {
    if (message?.type !== 'control_response' || message.response?.request_id !== 'models') return;
    const models = message.response.response?.models;
    return project((Array.isArray(models) ? models : []).filter((item) => typeof item?.value === 'string'));
  });
}

export async function readClaudeConversationModels(env) {
  return claudeModels(env, (models) => models.flatMap((model) => {
    if (!modelId.test(model.value) || typeof model.displayName !== 'string') return [];
    const efforts = [...new Set((Array.isArray(model.supportedEffortLevels) ? model.supportedEffortLevels : [])
      .filter((effort) => /^(?:low|medium|high|xhigh|max)$/.test(effort)))];
    const resolved = typeof model.resolvedModel === 'string' && modelId.test(model.resolvedModel) ? model.resolvedModel : null;
    return [{ id: model.value, label: model.displayName.slice(0, 100), resolved, efforts,
      defaultEffort: efforts.includes('medium') ? 'medium' : efforts[0] || null, fast: model.supportsFastMode === true }];
  }));
}

function queryTraeModels(env, executable) {
  return queryModels(executable, ['app-server', '--listen', 'stdio://', '-c', 'mcp_servers={}', '-c', 'features.hooks=false'],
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
      return (Array.isArray(models) ? models : []).filter((item) => item && !item.hidden).map((item) => {
        const loadPercent = item.businessMetadata?.load?.load_percent;
        return {
          id: item.model || item.id, label: item.displayName, defaultEffort: item.defaultReasoningEffort,
          maxMode: Number.isSafeInteger(item.maxContextWindow) && item.maxContextWindow > item.contextWindow
            && item.defaultReasoningEffort !== 'none',
          efforts: Array.isArray(item.supportedReasoningEfforts)
            ? item.supportedReasoningEfforts.map((effort) => effort?.reasoningEffort || effort) : [],
          ...(Number.isSafeInteger(loadPercent) && loadPercent >= 0 && { loadPercent }),
        };
      });
    });
}

async function traeModels(env, executable = 'traex') {
  const models = await queryTraeModels(env, executable);
  return models.length ? models : queryTraeModels(env, executable);
}

export async function readTraeConversationModels(env, executable) {
  const models = new Map();
  for (const { id, label, efforts, defaultEffort, maxMode, loadPercent } of await traeModels(env, executable)) {
    if (typeof id !== 'string' || !modelId.test(id)) continue;
    // The interactive picker uses Standard/Max for context variants. Its
    // reasoning menu is separate on versions that advertise reasoning levels.
    const levels = [...new Set(efforts.filter((effort) => /^(?:none|minimal|low|medium|high|xhigh|max|ultra)$/.test(effort)))];
    models.set(id, { id, label: typeof label === 'string' ? label.slice(0, 100) : id,
      efforts: levels.length ? levels : ['standard', ...(maxMode ? ['max'] : [])],
      defaultEffort: levels.includes(defaultEffort) ? defaultEffort : levels[0] || 'standard',
      effortLabelKey: levels.length ? 'thinkingLevel' : 'modelMode', ...(loadPercent !== undefined && { loadPercent }) });
  }
  return [...models.values()];
}

async function opencodeModels(env) {
  const output = await command('opencode', ['models', '--pure'], env)
    .catch(() => command('opencode', ['models'], env));
  return plain(output).split('\n').map((line) => line.trim())
    .filter((id) => id.includes('/')).map((id) => ({ id }));
}

async function antigravityModels(env, executable = 'agy', fd) {
  // Each row is an installed CLI model ID, including variants whose IDs carry an effort.
  const queryEnv = { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  const output = fd == null ? await command(executable, ['models'], queryEnv, env.HOME || homedir(), 4800)
    : await commandFromFd(fd, ['models'], queryEnv, env.HOME || homedir(), 4800);
  return plain(output).split('\n').flatMap((line) => {
    const [, id, label] = /^\s*([a-z0-9][a-z0-9._:-]*)(?:\t+| {2,})(\S.*)$/i.exec(line) || [];
    return id && id.toLowerCase() !== 'id' && id.toLowerCase() !== 'slug' ? [{ id, label }] : [];
  });
}

export async function readAntigravityConversationModels(env, executable, fd) {
  const rows = await antigravityModels(env, executable, fd);
  return antigravityModelChoices(rows.filter(({ id }) => modelId.test(id)));
}

async function piModels(env) {
  const output = await command('pi', ['--list-models'], env);
  return plain(output).split('\n').flatMap((line) => {
    const [, provider, model] = /^\s*(\S+)\s+(\S+)\s+\d+\S*\s+\d+\S*\s+(?:yes|no)\s+(?:yes|no)\s*$/i.exec(line) || [];
    return provider && model ? [{ id: provider + '/' + model,
      efforts: /\syes\s+(yes|no)\s*$/i.test(line) ? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] : [] }] : [];
  });
}

// Providers share the launch form, while each adapter selects its own metadata source.
const adapters = {
  codex: { load: (_, readCodex) => readCodex() },
  claude: { load: (env) => claudeModels(env) },
  opencode: { load: opencodeModels },
  antigravity: { load: (env) => antigravityModels(env) },
  pi: { load: piModels },
  traex: { load: (env) => traeModels(env), modelMaxAge: modelLoadMaxAge },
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
    const { loadPercent } = model;
    result.set(id, { id, label: label || id, efforts: [...new Set(efforts)],
      ...(Number.isSafeInteger(loadPercent) && loadPercent >= 0 && { loadPercent }) });
    if (result.size >= 500) break;
  }
  return [...result.values()];
}

export function modelCatalogCache() {
  const catalogs = new Map();
  return (key, load, maxAge = 60_000) => {
    const cached = catalogs.get(key);
    if (cached && Date.now() - cached.loadedAt < maxAge) return cached.task;
    const task = Promise.resolve().then(load).then((models) => Array.isArray(models) ? models : [], () => []);
    const entry = { task, loadedAt: Infinity };
    if (catalogs.size >= 30 && !cached) catalogs.delete(catalogs.keys().next().value);
    catalogs.set(key, entry);
    task.then((models) => {
      if (models.length) entry.loadedAt = Date.now();
      else if (catalogs.get(key) === entry) catalogs.delete(key);
    });
    return task;
  };
}

export async function readDispatchModels(id, env) {
  if (!['opencode', 'pi'].includes(id)) throw new Error('Unsupported model catalog');
  const models = await adapters[id].load(env);
  return projectModels({ id, efforts: models.flatMap((model) => model.efforts || []) }, models);
}

export function loadLaunchCatalog(env, readCodex) {
  const catalog = modelCatalogCache();
  return async (options, target) => {
    const normalized = normalizeLaunchOptions(options);
    const provided = new Map((Array.isArray(options?.providers) ? options.providers : []).filter(Boolean)
      .map((provider) => [provider.id, launchModels(provider, options)]));
    const providers = await Promise.all(normalized.providers.map(async (provider) => {
      if (!providerSupportsLaunch(provider, target)) return { ...provider, models: [] };
      if (provider.modelWritable === false) return provider;
      const adapter = Object.hasOwn(adapters, provider.id) && adapters[provider.id];
      if (!adapter?.load || provided.get(provider.id)) return provider;
      const models = await catalog(provider.id, () => adapter.load(env, readCodex), adapter.modelMaxAge);
      return { ...provider, models: projectModels(provider, models) };
    }));
    return { ...normalized, providers, models: providers.find(({ id }) => id === 'codex')?.models || [] };
  };
}
