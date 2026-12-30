import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const revisionPattern = /^[0-9a-f]{40}$/;
const sourceRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const defaultRepos = [join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'tmux', 'plugins', 'tmux-agent-workbench'),
  join(homedir(), '.tmux', 'plugins', 'tmux-agent-workbench')];

async function git(repo, ...args) {
  const { stdout } = await run('git', ['-C', repo, ...args], {
    timeout: 8000, maxBuffer: 512 * 1024,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  return stdout;
}

// A staged installation carries an immutable source revision; a Git checkout
// may identify itself only while its tracked files match HEAD.
export async function createChangelog({ root = sourceRoot, repository } = {}) {
  let revision;
  let repo = root;
  for (const marker of ['source-commit', '.source-revision']) {
    try {
      const value = (await readFile(join(root, marker), 'utf8')).trim();
      if (marker === '.source-revision' && value === '$Format:%H$') continue;
      if (!revisionPattern.test(value) || (revision && revision !== value)) return { revision: null };
      revision = value; repo = repository || null;
    } catch (error) { if (error.code !== 'ENOENT') return { revision: null }; }
  }
  if (!revision) {
    try {
      if ((await git(root, 'status', '--porcelain', '--untracked-files=no')).trim()) return { revision: null };
      const value = (await git(root, 'rev-parse', '--verify', 'HEAD^{commit}')).trim();
      if (revisionPattern.test(value)) revision = value;
    } catch {}
  }
  if (!revision) return { revision: null };
  if (!repo) {
    for (const candidate of defaultRepos) {
      try {
        if ((await git(candidate, 'rev-parse', '--verify', revision + '^{commit}')).trim() === revision) { repo = candidate; break; }
      } catch {}
    }
  }
  try {
    if (!repo || (await git(repo, 'rev-parse', '--verify', revision + '^{commit}')).trim() !== revision) return { revision, compare: async () => null };
  } catch { return { revision, compare: async () => null }; }
  return {
    revision,
    compare: (previous) => revisionPattern.test(previous) ? history(previous) : Promise.resolve(null),
    recent: () => history(null),
  };
  async function history(previous) {
    if (previous === revision) return [];
    try {
      if (previous) {
        try {
          await git(repo, 'merge-base', '--is-ancestor', previous, revision);
        } catch {
          // A staged build may have been squash-merged under a different ID.
          // Only use a baseline with exactly the same tracked contents.
          const tree = (await git(repo, 'rev-parse', '--verify', previous + '^{tree}')).trim();
          const lineage = await git(repo, 'log', '--first-parent', '--max-count=501', '--format=%H %T', revision);
          const match = lineage.split('\n').find((line) => line.endsWith(' ' + tree));
          if (!match) return null;
          previous = match.split(' ')[0];
          if (previous === revision) return [];
        }
      }
      const log = await git(repo, 'log', '--reverse', previous ? '--max-count=501' : '--max-count=12', '--format=%H%x00%s%x00', previous ? previous + '..' + revision : revision);
      const parts = log.split('\0');
      const commits = [];
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const id = parts[i].trim(), title = parts[i + 1].trim();
        if (!revisionPattern.test(id) || !title) return null;
        commits.push({ id, title });
      }
      if (!commits.length || commits.length > 500 || commits.at(-1).id !== revision) return null;
      return commits;
    } catch { return null; }
  }
}
