import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const hook = fileURLToPath(new URL('../../lib/termux-web-hook.sh', import.meta.url));
const supportsTmux = process.platform !== 'win32'
  && spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0;

test('tmux session starts only Termux Web services bound to its socket', { skip: !supportsTmux }, async (t) => {
  const prefix = await mkdtemp(join(tmpdir(), 'wb-sv-'));
  const socket = join(prefix, 's');
  const env = { ...process.env, PREFIX: prefix, TMUX: '' };
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], { env });
  t.after(async () => {
    spawnSync('tmux', ['-S', socket, 'kill-server'], { env, stdio: 'ignore' });
    await rm(prefix, { recursive: true, force: true });
  });
  const bin = join(prefix, 'bin');
  await mkdir(bin);
  for (const [name, body] of [
    ['tmux', 'exec tmux "$@"'],
    ['service-daemon', 'exit 0'],
    ['sv', 'printf "%s\\n" "$*" >> "$PREFIX/starts"'],
  ]) {
    await writeFile(join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  }
  const service = 'tmux-agent-workbench-web-personal';
  for (const [name, target] of [[service, socket], ['tmux-agent-workbench-web-other', socket + '-other']]) {
    const directory = join(prefix, 'var/service', name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'down'), '');
    await writeFile(join(directory, 'web-socket'), target + '\n');
  }
  tmux('new-session', '-d', '-s', 'initial');
  execFileSync('sh', [hook, 'register', socket], { env });
  tmux('new-session', '-d', '-s', 'next');
  let starts;
  for (let attempt = 0; attempt < 30 && !starts; attempt++) {
    try { starts = await readFile(join(prefix, 'starts'), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!starts) await delay(50);
  }
  assert.equal(starts, '-w 8 start ' + service + '\n');
  assert.equal(await readFile(join(prefix, 'var/service', service, 'down'), 'utf8'), '');
});

test('Termux setup installs missing packages and runs npm with the Web lockfile', { skip: process.platform === 'win32' }, async (t) => {
  const prefix = await mkdtemp(join(tmpdir(), 'wb-web-deps-'));
  t.after(() => rm(prefix, { recursive: true, force: true }));
  const bin = join(prefix, 'bin');
  await mkdir(bin);
  const env = { ...process.env, PREFIX: prefix };
  delete env.TMUX_AGENT_WORKBENCH_NODE;
  await writeFile(join(bin, 'pkg'), [
    '#!/bin/sh',
    'printf "%s\\n" "$*" > "$PREFIX/packages"',
    'printf "%s\\n" "#!/bin/sh" "exit 0" > "$PREFIX/bin/node"',
    'printf "%s\\n" "#!/bin/sh" \'printf "%s\\n" "$*" > "$PREFIX/npm-args"\' > "$PREFIX/bin/npm"',
    'chmod 700 "$PREFIX/bin/node" "$PREFIX/bin/npm"',
    '',
  ].join('\n'), { mode: 0o700 });
  const helper = fileURLToPath(new URL('../../lib/termux-web-setup.sh', import.meta.url));
  const repo = join(prefix, 'checkout with spaces');
  execFileSync('sh', ['-c', '. "$1"; workbench_termux_web_dependencies "$2" 0', 'setup', helper, repo], { env });
  assert.equal(await readFile(join(prefix, 'packages'), 'utf8'), 'install -y nodejs npm tmux termux-services\n');
  assert.equal(await readFile(join(prefix, 'npm-args'), 'utf8'), 'ci --omit=dev --prefix ' + join(repo, 'web') + '\n');
});
