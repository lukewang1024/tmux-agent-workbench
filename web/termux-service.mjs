import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const command = promisify(execFile);
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const managed = '# Managed by tmux-agent-workbench web setup';

function listenerAvailable(url) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || 80 });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', (error) => resolve(error.code === 'ECONNREFUSED'));
    socket.setTimeout(1000, () => { socket.destroy(); resolve(false); });
  });
}

export async function enableTermuxWebService(prefix, config, path, { restart = false } = {}) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(config.instance)) throw new Error('Invalid Termux Web instance name.');
  const service = 'tmux-agent-workbench-web-' + config.instance;
  const root = join(prefix, 'var/service');
  const directory = join(root, service);
  const run = join(directory, 'run');
  const down = join(directory, 'down');
  const launcher = fileURLToPath(new URL('../bin/tmux-agent-workbench-cli', import.meta.url));
  const listen = new URL('http://' + config.listen);
  let previous;
  try { previous = await readFile(run, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (previous === undefined) {
    if (!await listenerAvailable(listen)) {
      throw new Error(config.listen + ' is in use. Stop the existing gateway or choose another --port.');
    }
  } else if (!previous.split('\n').includes(managed)) {
    throw new Error('The Termux service already exists and is not managed by Web setup: ' + service);
  }
  const tmux = join(prefix, 'bin/tmux');
  const tmuxArgs = config.socket ? ['-S', config.socket] : [];
  const options = { timeout: 5000 };
  try { await command(tmux, [...tmuxArgs, 'has-session'], options); }
  catch { await command(tmux, [...tmuxArgs, 'new-session', '-Ad', '-s', 'workbench'], options); }
  const { stdout } = await command(tmux, [...tmuxArgs, 'display-message', '-p', '#{socket_path}'], options);
  const socket = stdout.trim();
  if (!socket.startsWith('/')) throw new Error('Could not resolve the tmux socket for the Web service.');
  const hook = fileURLToPath(new URL('../lib/termux-web-hook.sh', import.meta.url));
  const environment = Object.fromEntries(['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'WORKBENCH_WEB_TERMINAL_THEME']
    .filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  const script = [
    '#!' + join(prefix, 'bin/sh'),
    managed,
    'set -eu',
    'umask 077',
    'export HOME=' + quote(homedir()),
    'export PREFIX=' + quote(prefix),
    'export PATH="$HOME/.local/bin:$PREFIX/bin:/system/bin:${PATH:-}"',
    ...Object.entries(environment).map(([key, value]) => 'export ' + key + '=' + quote(value)),
    'unset TMUX',
    'exec ' + [join(prefix, 'bin/sh'), launcher, 'web', 'start', path, '--socket', socket].map(quote).join(' ') + ' 2>&1',
    '',
  ].join('\n');

  await mkdir(join(directory, 'log'), { recursive: true, mode: 0o700 });
  await symlink(join(prefix, 'share/termux-services/svlogger'), join(directory, 'log/run'))
    .catch((error) => { if (error.code !== 'EEXIST') throw error; });
  // Keep the runit service down at Termux startup. The tmux hook brings
  // it up for this socket, including after a reboot.
  await writeFile(down, '', { mode: 0o600 });
  await writeFile(join(directory, 'web-socket'), socket + '\n', { mode: 0o600 });
  await command('sh', [hook, 'register', socket], { env: { ...process.env, PREFIX: prefix }, timeout: 5000 });
  if (previous !== script) {
    const temporary = run + '.new-' + process.pid;
    try {
      await writeFile(temporary, script, { mode: 0o700, flag: 'wx' });
      await rename(temporary, run);
    } finally {
      await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  const env = { ...process.env, PREFIX: prefix, SVDIR: root, LOGDIR: join(prefix, 'var/log') };
  const sv = (...args) => command(join(prefix, 'bin/sv'), args, { env, timeout: 12_000 });
  // A newly installed termux-services package has not yet run its login hook.
  // start may report that runsvdir is already active, which is fine.
  await command(join(prefix, 'bin/service-daemon'), ['start'], { env, timeout: 5000 }).catch(() => {});
  try {
    const deadline = Date.now() + 7000;
    for (;;) {
      try { await sv('status', service); break; }
      catch (error) {
        if (Date.now() >= deadline) throw error;
        await delay(250);
      }
    }
    await sv('-w', '10', previous && (restart || previous !== script) ? 'restart' : 'start', service);
    const manifest = new URL('/manifest-light.webmanifest', listen);
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const response = await fetch(manifest, { signal: AbortSignal.timeout(500) });
        if (response.ok && (await response.json()).id === config.appId) return service;
      } catch {}
      await delay(250);
    }
    throw new Error('the gateway did not serve the expected PWA manifest');
  } catch (error) {
    if (!previous) {
      await sv('down', service).catch(() => {});
    }
    throw new Error('Web service ' + service + ' could not start: ' + error.message
      + '. Check ' + join(env.LOGDIR, 'sv', service, 'current') + '.', { cause: error });
  }
}
