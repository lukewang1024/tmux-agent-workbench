import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { managedHarness, upgradeHarness } from '../managed-cli.mjs';

test('managed DSH upgrade checks ownership, version and activity and retains the previous release', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-managed-'));
  t.after(() => rm(dir, { recursive: true }));
  const env = { XDG_DATA_HOME: dir };
  const root = join(dir, 'tmux-agent-workbench/providers');
  const entry = 'node_modules/@deepseek-ai/dsh/lib/bin.js';
  const old = join(root, 'deepseek-harness-1', entry);
  await mkdir(dirname(old), { recursive: true });
  await writeFile(old, 'previous');
  const path = join(dir, 'dsh');
  await symlink(old, path);
  const target = await managedHarness(path, env);
  assert.ok(target);
  const npm = join(dir, 'npm');
  await writeFile(npm, `#!${process.execPath}
const fs = require('node:fs');
if (!process.argv.includes('--ignore-scripts') || !process.argv.includes('@deepseek-ai/dsh@latest')) process.exit(2);
fs.mkdirSync('${dirname(entry)}', { recursive: true });
fs.writeFileSync('${dirname(dirname(entry))}/package.json', JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.1.0' }));
fs.writeFileSync('${entry}', '#!${process.execPath}\\nconsole.log("1.1.0")', { mode: 0o700 });`, { mode: 0o700 });
  await assert.rejects(upgradeHarness(target, npm, env, '2.0.0', async () => true));
  await assert.rejects(upgradeHarness(target, npm, env, '1.0.0', async () => false));
  assert.equal(await realpath(path), old);
  await upgradeHarness(target, npm, env, '1.0.0', async () => true);
  assert.notEqual(await realpath(path), old);
  assert.equal(await realpath(old), old);
});
