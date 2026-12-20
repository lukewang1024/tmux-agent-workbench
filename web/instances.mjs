import { createServer } from 'node:net';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stderr } from 'node:process';

export const profiles = Object.freeze({
  blue: { label: 'Ocean Blue', color: '#4169E1' },
  green: { label: 'Evergreen', color: '#14836B' },
  amber: { label: 'Amber Glow', color: '#C47C19' },
  violet: { label: 'Amethyst', color: '#7656C9' },
});

const purposes = new Set(['personal', 'work', 'other']);
const hexColor = /^#[0-9a-fA-F]{6}$/;

export function configDirectory() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'tmux-agent-workbench', 'web-instances');
}

export function stateDirectory() {
  return join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'tmux-agent-workbench', 'web-instances');
}

export function slugify(value) {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'workbench';
}

export function configPath(instance, directory = configDirectory()) {
  if (isAbsolute(instance) || instance.endsWith('.json')) return resolve(instance);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(instance)) throw new Error('Use a simple instance name with letters, numbers, and hyphens.');
  return join(directory, instance + '.json');
}

function portAvailable(port) {
  return new Promise((resolvePort) => {
    const probe = createServer();
    probe.once('error', () => resolvePort(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolvePort(true)));
  });
}

export async function availablePort(start = 7080) {
  for (let port = start; port < Math.min(start + 100, 65536); port++) {
    if (await portAvailable(port)) return port;
  }
  throw new Error('No free localhost port was found in the next 100 ports.');
}

function defaultsForPurpose(purpose) {
  if (purpose === 'personal') return { instance: 'personal', name: 'Personal Workbench', profile: 'blue' };
  if (purpose === 'work') return { instance: 'work', name: 'Work Workbench', profile: 'green' };
  return { instance: 'workbench', name: 'Agent Workbench', profile: 'amber' };
}

async function promptValue(rl, label, fallback) {
  const answer = (await rl.question(label + (fallback ? ' [' + fallback + ']' : '') + ': ')).trim();
  return answer || fallback;
}

async function promptChoice(rl, label, choices, fallback) {
  for (;;) {
    const answer = await promptValue(rl, label, fallback);
    if (choices.includes(answer)) return answer;
    stderr.write('Choose one of: ' + choices.join(', ') + '.\n');
  }
}

async function tmuxSocket() {
  try {
    const { execFileSync } = await import('node:child_process');
    const socket = execFileSync('tmux', ['display-message', '-p', '#{socket_path}'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return socket || undefined;
  } catch {
    return undefined;
  }
}

export async function setupInstance(values, { directory = configDirectory(), states = stateDirectory(), ask = true, detectSocket = true, reuseExisting = false, startPort = 7080 } = {}) {
  let rl;
  const needPrompt = ask && stdin.isTTY && (!values.purpose || !values.instance);
  if (needPrompt) rl = createInterface({ input: stdin, output: stderr });
  try {
    let purpose = values.purpose;
    if (!purpose && rl) purpose = await promptChoice(rl, 'Purpose (personal/work/other)', [...purposes], 'personal');
    if (!purpose) purpose = 'personal';
    if (!purposes.has(purpose)) throw new Error('Use --purpose personal, work, or other.');
    const defaults = defaultsForPurpose(purpose);
    const instanceName = values.instance || (values['app-name'] ? values['app-name'] : rl
      ? await promptValue(rl, 'Instance ID (keeps this PWA separate)', defaults.instance)
      : defaults.instance);
    const appName = values['app-name'] || defaults.name;
    if (!appName.trim() || appName.length > 60) throw new Error('PWA name must contain 1 to 60 characters.');

    const profile = values.profile || (values.color ? 'custom' : defaults.profile);
    const color = profile === 'custom' ? values.color : profiles[profile]?.color;
    if (!color) throw new Error('Use --profile blue, green, amber, violet, or custom.');
    if (!hexColor.test(color)) throw new Error('Use a hex color such as #4169E1.');

    const explicitName = Boolean(values.instance || values.config);
    const baseSlug = slugify(instanceName);
    if (!baseSlug || baseSlug.length > 48) throw new Error('Instance name must contain letters or numbers.');
    let slug = baseSlug;
    let path;
    for (let suffix = 2; ; suffix++) {
      path = configPath(values.config || slug, directory);
      try {
        await readFile(path);
        if (values.force && explicitName) break;
        if (reuseExisting) return { ...(await loadInstance(path, directory)), reused: true };
        if (explicitName) throw new Error('Instance already exists: ' + path + ' (choose another --instance or use --force).');
        slug = baseSlug.slice(0, 44) + '-' + suffix;
      } catch (error) {
        if (error.code === 'ENOENT') break;
        throw error;
      }
    }

    const port = values.port ? Number(values.port) : await availablePort(startPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be between 1 and 65535.');
    const listen = values.listen || '127.0.0.1:' + port;
    const listenPort = Number(listen.split(':').at(-1));
    const origin = values.origin || 'http://localhost:' + listenPort;
    const appId = values['app-id'] || '/' + slug;
    if (!appId.startsWith('/') || appId.startsWith('//') || appId.includes('..') || /[?#\\]/.test(appId)) {
      throw new Error('PWA ID must be a safe path such as /personal-workbench.');
    }
    const state = values.state || join(states, slug);
    const config = {
      version: 1,
      instance: slug,
      purpose,
      appName: appName.trim(),
      appId,
      profile: profile === 'custom' ? 'custom' : profile,
      color: color.toUpperCase(),
      listen,
      origin,
      state,
      ...(values.socket ? { socket: values.socket } : detectSocket ? await tmuxSocket().then((socket) => socket ? { socket } : {}) : {}),
    };
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await mkdir(state, { recursive: true, mode: 0o700 });
    const temporary = path + '.new-' + process.pid;
    await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
    return { config, path };
  } finally {
    rl?.close();
  }
}

export async function loadInstance(instance, directory = configDirectory()) {
  const path = configPath(instance, directory);
  let config;
  try {
    config = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('No Web instance named "' + instance + '". Run tmux-agent-workbench web setup first.');
    throw error;
  }
  if (config.version !== 1 || typeof config.appName !== 'string' || typeof config.appId !== 'string'
      || !hexColor.test(config.color) || typeof config.listen !== 'string' || typeof config.origin !== 'string'
      || typeof config.state !== 'string') throw new Error('Invalid Web instance config: ' + path);
  return { config, path };
}

export async function listInstances(directory = configDirectory()) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const instances = [];
  for (const entry of entries.filter((item) => item.isFile() && item.name.endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name))) {
    try {
      const config = JSON.parse(await readFile(join(directory, entry.name), 'utf8'));
      if (config.version === 1 && typeof config.instance === 'string' && typeof config.appName === 'string') {
        let brand;
        try { brand = JSON.parse(await readFile(join(config.state, 'app-branding.json'), 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        instances.push({ instance: config.instance, purpose: config.purpose, appName: brand?.name || config.appName,
          profile: brand?.profile || config.profile, color: brand?.color || config.color, listen: config.listen,
          path: join(directory, entry.name) });
      }
    } catch {}
  }
  return instances;
}
