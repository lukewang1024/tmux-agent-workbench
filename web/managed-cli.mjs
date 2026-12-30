import { lstat, mkdtemp, readFile, realpath, rename, rm, symlink, unlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const entry = 'node_modules/@deepseek-ai/dsh/lib/bin.js';
const version = /^(\d+)\.(\d+)\.(\d+)(?:-([a-zA-Z0-9.-]+))?$/;

export async function managedHarness(path, env) {
  const root = await realpath(join(env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'tmux-agent-workbench/providers'));
  const link = await lstat(path);
  const directory = await lstat(root);
  if (!link.isSymbolicLink() || link.uid !== process.getuid() || directory.uid !== link.uid || directory.mode & 0o022) return;
  const previous = await realpath(path);
  const part = relative(root, previous).split('/');
  if (!/^deepseek-harness-[\w.-]+$/.test(part.shift()) || part.join('/') !== entry) return;
  return { path, previous, root };
}

// A package manager never writes into an existing provider. Keep the old
// version for running processes, and switch only a verified Workbench link.
export async function upgradeHarness({ path, root, previous }, npm, env, current, stillIdle) {
  const stage = await mkdtemp(join(root, 'deepseek-harness-'));
  let promoted = false;
  try {
    const opts = { env, cwd: stage, timeout: 125000, maxBuffer: 262144 };
    await exec(npm, ['install', '--prefix', stage, '--ignore-scripts', '--no-fund', '--no-audit',
      '--engine-strict', '--registry=https://registry.npmjs.org/', '@deepseek-ai/dsh@latest'], opts);
    const next = join(stage, entry);
    const meta = JSON.parse(await readFile(join(dirname(next), '../package.json'), 'utf8'));
    const was = version.exec(current);
    const now = version.exec(meta.version);
    if (!was || !now || now[4] || meta.name !== '@deepseek-ai/dsh' || await realpath(next) !== next) throw Error('Invalid release');
    for (let i = 1; i <= 3; i++) {
      if (+now[i] < +was[i]) throw Error('Older release');
      if (+now[i] > +was[i]) break;
    }
    if (current === meta.version) return;
    const result = await exec(next, ['--version'], { ...opts, timeout: 6000 });
    if (result.stdout.trim() !== meta.version || !await stillIdle()) throw Error('Installation changed');
    const temp = path + '.new-' + randomUUID();
    await symlink(next, temp);
    try {
      if (await realpath(path) !== previous || !(await lstat(path)).isSymbolicLink()) throw Error('Installation changed');
      await rename(temp, path);
      promoted = true;
    } finally { await unlink(temp).catch(() => {}); }
  } finally {
    if (!promoted) await rm(stage, { recursive: true, force: true });
  }
}
