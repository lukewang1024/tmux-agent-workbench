import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const run = promisify(execFile);
const modelId = /^(?!-)[a-z0-9._/+:@-]{1,128}$/i;
const plain = (text) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
const command = async (tool, args, env) => (await run(tool, args, {
  cwd: homedir(), env, encoding: 'utf8', timeout: 3500, maxBuffer: 256 * 1024,
})).stdout;

function claudeModels(env) {
  // Claude's read-only Agent SDK initialization, without a prompt or a session on disk.
  return new Promise((resolve) => {
    const child = spawn('claude', ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--verbose', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--setting-sources', 'user'],
    { cwd: homedir(), env, stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const timer = setTimeout(() => finish([]), 3500);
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

    child.on('error', () => finish([]));
    child.on('close', () => finish([]));
    child.stdin.on('error', () => finish([]));
    lines.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.type !== 'control_response' || message.response?.request_id !== 'models') return;
      const models = message.response.response?.models;
      finish((Array.isArray(models) ? models : []).filter((item) => typeof item?.value === 'string' && item.value !== 'default').map((item) => ({
        id: item.value, label: item.displayName, efforts: item.supportedEffortLevels,
      })));
    });
    child.stdin.write(JSON.stringify({
      type: 'control_request', request_id: 'models', request: { subtype: 'initialize' },
    }) + '\n');
  });
}

async function opencodeModels(env) {
  const output = await command('opencode', ['models', '--pure'], env);
  return plain(output).split('\n').map((line) => line.trim())
    .filter((id) => id.includes('/')).map((id) => ({ id }));
}

async function antigravityModels(env) {
  // Each row is an installed CLI model ID, including variants whose IDs carry an effort.
  const output = await command('agy', ['models'], env);
  return plain(output).split('\n').flatMap((line) => {
    const [, id, label] = /^\s*([a-z0-9][a-z0-9._:-]*)\s{2,}(\S.*)$/i.exec(line) || [];
    return id && id.toLowerCase() !== 'id' && id.toLowerCase() !== 'slug' ? [{ id, label }] : [];
  });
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
  opencode: { load: opencodeModels },
  antigravity: { load: antigravityModels },
  pi: { load: piModels },
  traex: {},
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
      const capabilities = { ...provider, managed, controls: adapter.controls || [] };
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
