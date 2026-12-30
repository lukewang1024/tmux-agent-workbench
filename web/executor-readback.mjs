import { supportsTraexCanonicalHistory } from './protocol/traex-adapter.mjs';
import { codexCommands, codexComposer, codexInputBlock, codexInputScreen } from './codex.mjs';
import { readFile, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { conversationAdapter } from './conversation-adapters.mjs';
import { activeTraeRollouts, hasThread, History } from './history.mjs';
import { sessionControl } from './local-agent-session.mjs';
import { readOpenCodeStatus } from './opencode-session.mjs';
import { border, frame, stripStyle, traeTop } from './terminal-composer.mjs';
import { readTraeCanonical } from './trae-history.mjs';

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

export async function agentEnvironment(pid) {
  if (process.platform !== 'linux') return null;
  const bytes = await readFile(`/proc/${pid}/environ`, 'utf8');
  return Object.fromEntries(bytes.split('\0').flatMap((item) => {
    const separator = item.indexOf('=');
    return separator > 0 ? [[item.slice(0, separator), item.slice(separator + 1)]] : [];
  }));
}

export function traexLoginStatus(status, success) {
  if (/^not logged in[.!]?$/im.test(status)) return false;
  if (success && /^(?:logged in(?: (?:as|using) .+)?|已保存 TRAE 登录。)$/im.test(status)) return true;
  return null;
}

export async function traexAuthentication(pid, cwd) {
  try {
    const env = await agentEnvironment(pid);
    if (!env) return null;
    const executable = await readlink(`/proc/${pid}/exe`);
    if (!/^trae(?:x|cli)?(?:-[a-z0-9._-]+)?$/i.test(basename(executable))) return null;
    const { stdout, stderr, success = true } = await run(executable, ['login', 'status'], { cwd, env, timeout: 4000, maxBuffer: 16384 })
      .catch((error) => ({ stdout: error.stdout, stderr: error.stderr, success: false }));
    const status = [stdout, stderr].map((output) => (output || '').trim()).join('\n');
    return traexLoginStatus(status, success);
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

async function openCodeProviders({ cwd, env = process.env }) {
  const runOptions = { cwd, env, timeout: 4500, maxBuffer: 8 * 1024 * 1024 };
  const commands = [
    run('opencode', ['debug', 'config', '--pure'], runOptions),
    run('opencode', ['debug', 'paths', '--pure'], runOptions),
  ];
  const [configuration, paths] = await Promise.all(commands);
  const providers = JSON.parse(configuration.stdout).provider || {};
  const nativePath = (name) => paths.stdout.split('\n').find((line) => line.startsWith(name + ' '))
    ?.slice(name.length).trim();
  const read = async (directory, filename) => directory && JSON.parse(await readFile(join(directory, filename), 'utf8'));
  const [credentials, catalog] = await Promise.all([
    read(nativePath('data'), 'auth.json').catch(() => null),
    read(nativePath('cache'), 'models.json').catch(() => null),
  ]);
  return (id) => {
    if (id === 'opencode') return false;
    const key = providers[id]?.options?.apiKey;
    const hasKey = typeof key === 'string' && key.trim() && !key.startsWith('{env:') && !key.startsWith('{file:');
    const stored = credentials?.[id];
    const nativeAuth = (stored?.type === 'api' && Boolean(stored.key))
      || (stored?.type === 'oauth' && Boolean(stored.access || stored.refresh))
      || (stored?.type === 'wellknown' && Boolean(stored.token));
    const variables = providers[id]?.env || catalog?.[id]?.env;
    return Boolean(hasKey || nativeAuth || (Array.isArray(variables)
      && variables.some((name) => typeof name === 'string' && Boolean(env[name]))));
  };
}

export async function openCodeSwitchAvailable(cwd = process.cwd(), env = process.env) {
  const options = { cwd, env, timeout: 4500, maxBuffer: 1024 * 1024 };
  const [{ stdout }, hasCredentials] = await Promise.all([
    run('opencode', ['models', '--pure'], options), openCodeProviders(options),
  ]);
  return stripStyle(stdout).split('\n').some((line) => {
    const match = /^([-.\w]+)\/[^\s]+$/u.exec(line);
    return match && hasCredentials(match[1]);
  });
}

export async function switchProviderAccount(kind, model, pid, cwd) {
  if (typeof model !== 'string' || !model) return null;
  try {
    const env = await agentEnvironment(pid);
    if (!env) return null;
    const options = { cwd, env, timeout: 4500, maxBuffer: 8 * 1024 * 1024 };
    if (kind === 'pi') {
      const provider = model.split('/', 1)[0];
      const { stdout } = await run('pi', ['auth', 'check', '--model', model, '--json', '--no-refresh'], options);
      const status = JSON.parse(stdout);
      return status.provider === provider && status.status === 'ready' ? { model } : null;
    }
    if (kind === 'dsh') {
      const [provider, active] = JSON.parse(model);
      return provider === 'deepseek-official' && typeof active === 'string' && active && env.DEEPSEEK_API_KEY
        ? { model: provider + '/' + active } : null;
    }
    if (kind === 'opencode') {
      const [{ stdout }, hasCredentials] = await Promise.all([
        run('opencode', ['models', '--verbose', '--pure'], options), openCodeProviders(options),
      ]);
      const matches = openCodeModelMatches(stdout, model);
      return matches.length === 1 && hasCredentials(matches[0].split('/', 1)[0]) ? { model: matches[0] } : null;
    }
  } catch {}
  return null;
}

export function openCodeModelMatches(stdout, label) {
  const lines = stripStyle(stdout).split('\n');
  const combined = [];
  const exact = [];
  for (let index = 0; index + 2 < lines.length; index++) {
    const entry = lines[index].trim();
    if (!/^[-.\w]+\/[^\s]+$/u.test(entry) || lines[index + 1] !== '{') continue;
    const closing = lines.indexOf('}', index + 2);
    if (closing < 0) break;
    try {
      const model = JSON.parse(lines.slice(index + 1, closing + 1).join('\n'));
      if (entry !== `${model.providerID}/${model.id}` || typeof model.name !== 'string' || !model.name) continue;
      if (model.name === label || entry === label) exact.push(entry);
      else if (label.startsWith(model.name + ' ')) combined.push(entry);
    } catch {}
    index = closing;
  }
  return exact.length ? exact : combined;
}

function traexFirstScreen(screen) {
  const raw = screen.text.split('\n');
  const rows = raw.map(stripStyle);
  if (!rows.some((row) => /\bTRAE CLI \(v0\.(?:221|223|225)\.0\)/.test(row)) || screen.x !== 2) return null;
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

export function codexSwitchPermission(screen) {
  if (screen.cursorVisible !== false) return null;
  const rows = screen.text.split('\n').map((row) => stripStyle(row).trimEnd()).filter((row) => row.trim());
  const heading = rows.findLastIndex((row) => row.trimStart() === 'Update Model Permissions');
  if (heading < 0 || !/^\s*enter select\s*·\s*esc back$/.test(rows.at(-1))) return null;
  const labels = rows.slice(heading + 1, -1).flatMap((row) => {
    const match = /^\s*(?:›\s*)?\d+\. (Ask for approval|Approve for me|Full Access|Read Only) \(current\)(?:\s{2,}|$)/u.exec(row);
    return match ? [match[1]] : [];
  });
  if (labels.length !== 1) return null;
  return { 'Ask for approval': 'manual', 'Approve for me': 'automatic', 'Full Access': 'yolo', 'Read Only': 'read-only' }[labels[0]];
}

function switchCodexTerminal({ socket, pane, key }) {
  if (typeof socket !== 'string' || !socket.startsWith('/') || !/^%\d+$/.test(pane)
      || !/^\d+(?:\.\d+){3}$/.test(key)) throw new Error('Invalid Codex pane');
  const identity = '#{pid}.#{start_time}.#{s/%//:pane_id}.#{pane_pid}|#{pane_dead}|#{pane_in_mode}|#{window_active_clients}';
  const expected = `${key}|0|0|0`;
  const position = identity + '|#{cursor_y}|#{cursor_x}|#{cursor_flag}';
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 1000 })).stdout;
  const read = async () => {
    const output = await tmux('display-message', '-p', '-t', pane, position, ';', 'capture-pane', '-p', '-e', '-t', pane);
    const start = output.indexOf('\n');
    const location = output.slice(0, start);
    if (!location.startsWith(expected + '|')) throw new Error('Codex terminal changed');
    const [cursor, x, visible] = location.slice(expected.length + 1).split('|');
    return codexInputScreen({ text: output.slice(start + 1), cursor: Number(cursor), x: Number(x), cursorVisible: visible === '1' });
  };
  const guarded = async (action) => {
    const observed = await tmux('if-shell', '-F', '-t', pane, '#{==:' + identity + ',' + expected + '}',
      action, 'display-message -p unavailable');
    if (observed.trim()) throw new Error('Codex terminal changed');
  };
  const until = async (check) => {
    for (let attempt = 0; attempt < 13; attempt++) {
      const screen = await read();
      const answer = check(screen);
      if (answer) return answer;
      await delay(65);
    }
    return null;
  };
  return { read, until, send: (keys) => guarded('send-keys -t ' + pane + ' ' + keys),
    async paste(text) {
      const buffer = 'wb-switch-' + randomUUID();
      execFileSync('tmux', ['-S', socket, 'load-buffer', '-b', buffer, '-'], { input: text, timeout: 1000, stdio: ['pipe', 'ignore', 'ignore'] });
      try { await guarded('paste-buffer -r -p -d -b ' + buffer + ' -t ' + pane); }
      finally { await tmux('delete-buffer', '-b', buffer).catch(() => {}); }
    },
  };
}

export async function probeCodexSwitchPermission(request) {
  const command = '/permissions';
  try {
    const { read, send, until } = switchCodexTerminal(request);
    const before = await read();
    const visible = codexSwitchPermission(before);
    if (visible) return visible;
    if (!before.cursorVisible || codexInputBlock(before) || codexComposer(before) !== '') return null;
    await send('-l ' + command);
    const selected = (screen) => codexComposer(screen) === command
      && codexCommands(screen.text, screen.cursor + 15).some((item) => item.name === 'permissions' && item.selected);
    if (!await until(selected)) {
      if (codexComposer(await read()) === command) await send(Array.from(command, () => 'BSpace').join(' '));
      return null;
    }
    if (selected(await read())) await send('Enter');
    const mode = await until(codexSwitchPermission);
    if (!mode || codexSwitchPermission(await read()) !== mode) return null;
    await send('Escape');
    return await until((screen) => codexComposer(screen) === '' && !codexInputBlock(screen)) ? mode : null;
  } catch {
    return null;
  }
}

export async function primeCodexSwitch(request) {
  const { text } = request;
  if (typeof text !== 'string' || Buffer.byteLength(text) > 16_384 || !text.startsWith('[Workbench message] ')
      || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u.test(text)) return { started: false };
  const { read, until, send, paste } = switchCodexTerminal(request);
  const before = await read();
  if (!before.cursorVisible || codexInputBlock(before) || codexComposer(before) !== '') return { started: false };
  await paste(text);
  const input = (screen) => !codexInputBlock(screen) && Boolean(codexComposer(screen));
  if (await until(input) && input(await read())) await send('Enter');
  return { started: true };
}

export async function codexSwitchPromptReceipt({ pid, thread, text }) {
  if (!hasThread(thread) || typeof text !== 'string') return false;
  const env = await agentEnvironment(pid);
  const home = env?.CODEX_HOME || (env?.HOME && join(env.HOME, '.codex'));
  if (!home?.startsWith('/')) return false;
  const page = await new History(home).page(thread);
  return page.messages.some((message) => message.role === 'user' && message.text === text);
}

export function terminalReadback(kind, screen) {
  if (kind === 'codex') {
    const input = codexInputScreen({ ...screen, cursorVisible: screen.cursorVisible ?? true });
    return { inputReady: !codexInputBlock(input) && codexComposer(input) === '', permission: codexSwitchPermission(input),
      footer: screen.text.split('\n').slice(screen.cursor + 1).map(stripStyle).join('\n') };
  }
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

export async function traexFirstPromptReceipt(process, thread, text) {
  if (!hasThread(thread) || typeof text !== 'string' || !text.length) return null;
  const instance = 'first-prompt';
  const rollouts = await activeTraeRollouts([{ instance_id: instance, process, hook_session_id: thread }]);
  const source = rollouts.get(instance);
  if (source?.format !== 'trae-canonical' || !supportsTraexCanonicalHistory(source.cliVersion) || source.id !== thread) return null;
  const prompt = await readTraeCanonical(thread, source.binding, { submittedPrompt: text });
  return prompt && { thread, ordinal: prompt.ordinal };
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
    ...(kind === 'antigravity' && settings.switchYolo === true && { switchYolo: true }),
    authenticated: null,
  };
}

export async function localDeliver(kind, state, pid, cwd, text, deliveryId) {
  if (kind !== 'antigravity') throw new Error('Unsupported provider');
  return sessionControl(await localSource(kind, state, pid, cwd), 'send', { text, deliveryId });
}
