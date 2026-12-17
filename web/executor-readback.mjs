import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { conversationAdapter } from './conversation-adapters.mjs';
import { sessionControl } from './local-agent-session.mjs';
import { readOpenCodeStatus } from './opencode-session.mjs';
import { border, frame, stripStyle, traeTop } from './terminal-composer.mjs';

const run = promisify(execFile);
const customAuth = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];

async function hasCredentialHelper(env, cwd) {
  const files = [];
  const config = env.CLAUDE_CONFIG_DIR || (env.HOME && join(env.HOME, '.claude'));
  if (config) files.push(join(config, 'settings.json'));
  for (let directory = resolve(cwd); ; directory = dirname(directory)) {
    files.push(join(directory, '.claude/settings.json'), join(directory, '.claude/settings.local.json'));
    if (dirname(directory) === directory) break;
  }
  for (const file of files) {
    try {
      const settings = JSON.parse(await readFile(file, 'utf8'));
      if (settings?.apiKeyHelper || customAuth.some((name) => settings?.env?.[name])) return true;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return true;
    }
  }
  return false;
}

async function agentEnvironment(pid) {
  if (process.platform !== 'linux') return null;
  const bytes = await readFile(`/proc/${pid}/environ`, 'utf8');
  return Object.fromEntries(bytes.split('\0').flatMap((item) => {
    const separator = item.indexOf('=');
    return separator > 0 ? [[item.slice(0, separator), item.slice(separator + 1)]] : [];
  }));
}

export async function traexAuthentication(pid, cwd) {
  try {
    const env = await agentEnvironment(pid);
    if (!env) return null;
    const { stdout, stderr } = await run('traex', ['login', 'status'], { cwd, env, timeout: 4000, maxBuffer: 16384 })
      .catch((error) => ({ stdout: error.stdout, stderr: error.stderr }));
    const status = [stdout, stderr].map((output) => (output || '').trim()).join('\n');
    if (/^logged in(?: (?:as|using) .+)?$/im.test(status)) return true;
    if (/^not logged in[.!]?$/im.test(status)) return false;
    return null;
  } catch {
    return null;
  }
}

export async function antigravityAuthentication(pid, cwd) {
  try {
    const env = await agentEnvironment(pid);
    if (!env) return null;
    await run('agy', ['login', '--status'], { cwd, env, timeout: 4000, maxBuffer: 16384 });
    return true;
  } catch (error) {
    return error.code === 1 ? false : null;
  }
}

export async function claudeAuthentication(pid, cwd) {
  try {
    const env = await agentEnvironment(pid);
    if (!env) return null;
    if (customAuth.some((name) => env[name]) || await hasCredentialHelper(env, cwd)) return null;
    const output = await run('claude', ['auth', 'status'], { cwd, env, timeout: 5000, maxBuffer: 16384 })
      .catch((error) => ({ stdout: error.stdout }));
    const status = JSON.parse(output.stdout);
    return status.apiProvider === 'firstParty' && typeof status.loggedIn === 'boolean' ? status.loggedIn : null;
  } catch {
    return null;
  }
}

function traexFirstScreen(screen) {
  const raw = screen.text.split('\n');
  const rows = raw.map(stripStyle);
  if (!rows.some((row) => /\bTRAE CLI \(v0\.(?:221|223)\.0\)/.test(row)) || screen.x !== 2) return null;
  if (rows.some((row) => /Hooks need review|Sign in to use TRAE CLI|Do you trust|^\s*[◆◈❖⋄✧✦]\s+\S/i.test(row))) return null;
  const box = frame({ raw, rows, cursor: screen.cursor, x: screen.x }, traeTop, border);
  if (!box || box.lines.length !== 1 || !/^❯(?:\s|$)/u.test(box.lines[0])) return null;
  const text = box.lines[0].slice(1).trim();
  const dim = /❯(?:\x1b\[[\d;:]*m)*[ \u00a0](?:\x1b\[[\d;:]*m)*\x1b\[(?:0;)?2(?:;\d+)*m/u;
  if (text && !dim.test(raw[box.before + 1])) return null;
  const [status, help] = box.footer.trimStart().split('\n');
  const match = /^(\S+)\s+(none|minimal|low|medium|high|xhigh|max|ultra)\s+·\s+(?:Context 100% unused\s+·\s+)?(?:\/|~|[A-Za-z]:[\\/])/i.exec(status);
  if (!match || !/^\s*\? for shortcuts\s*$/i.test(help || '')) return null;
  return { inputReady: true, model: match[1], effort: match[2].toLowerCase(), permission: null, authenticated: null };
}

export function terminalReadback(kind, screen) {
  const adapter = conversationAdapter(kind);
  if (!adapter?.read) return null;
  const input = adapter.read(screen);
  if (kind === 'traex' && !input) {
    const startup = traexFirstScreen(screen);
    if (startup) return startup;
  }
  const settings = kind === 'opencode' ? readOpenCodeStatus(screen) : adapter.controls?.read?.(screen);
  const permission = adapter.permissions?.read(screen) || settings?.permission;
  const nearby = screen.text.split('\n').slice(Math.max(0, screen.cursor - 4), screen.cursor + 5).join('\n');
  const loginBlocked = kind === 'claude' && /(?:not logged in|login expired|please (?:run \/login|log in)|authentication required)/i.test(nearby);
  return {
    inputReady: !loginBlocked && (input === 'empty' || input === 'placeholder'),
    model: settings?.model || null,
    effort: settings?.effort || null,
    permission: permission?.id || null,
    authenticated: loginBlocked ? false : null,
  };
}

async function localSource(kind, state, pid, cwd) {
  const profile = { antigravity: 'agy-acp', dsh: 'dsh-live', pi: 'pi-live' }[kind];
  if (!profile) throw new Error('Unsupported local session');
  const directory = join(state, profile);
  const marker = JSON.parse(await readFile(join(directory, `${pid}.json`), 'utf8'));
  const socket = join(directory, `${pid}.sock`);
  const info = await stat(socket);
  if (marker.pid !== pid || marker.cwd !== await realpath(cwd) || typeof marker.id !== 'string'
      || !info.isSocket() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error('The ACP session identity could not be verified.');
  }
  return { id: marker.id, socket };
}

export async function localReadback(kind, state, pid, cwd) {
  const settings = await sessionControl(await localSource(kind, state, pid, cwd), 'status');
  return {
    inputReady: settings.inputReady === true,
    model: settings.model || null,
    effort: settings.effort || null,
    permission: settings.permission?.id || null,
    authenticated: null,
  };
}

export async function localDeliver(kind, state, pid, cwd, text, deliveryId) {
  if (kind !== 'antigravity') throw new Error('Unsupported provider');
  return sessionControl(await localSource(kind, state, pid, cwd), 'send', { text, deliveryId });
}
