import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadLaunchCatalog } from '../launch-adapters.mjs';
import { LocalNode } from '../tmux.mjs';

const providers = [
  { id: 'codex', name: 'Codex', efforts: ['none', 'minimal', 'low', 'xhigh', 'max', 'ultra'] },
  { id: 'claude', name: 'Claude Code', efforts: ['low', 'high', 'max'] },
  { id: 'opencode', name: 'OpenCode', efforts: [] },
  { id: 'antigravity', name: 'Antigravity', efforts: ['low', 'medium', 'high'] },
  { id: 'pi', name: 'Pi', efforts: ['off', 'low', 'high'] },
  { id: 'traex', name: 'Trae', efforts: ['low', 'high'] },
];
const codex = [
  { id: 'gpt-a', label: 'GPT A', efforts: ['low', 'ultra', 'ultra', 'unknown'] },
  { id: 'gpt-b', label: 'GPT B', efforts: ['low', 'max'] },
];

test('launch adapters publish model-specific options without leaking backend metadata', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-adapters-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = async (name, contents) => {
    const file = join(directory, name);
    await writeFile(file, '#!/bin/sh\n' + contents);
    await chmod(file, 0o700);
  };
  const response = JSON.stringify({ type: 'control_response', response: { request_id: 'models', response: {
    account: { email: 'private@example.invalid' },
    models: [null, { value: 'default' },
      { value: 'fable[1m]', displayName: 'Fable', supportedEffortLevels: ['low', 'max', 'ultra'] },
      { value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: ['low', 'high'] }],
  } } });
  await Promise.all([
    executable('claude', "IFS= read -r request\nprintf '%s\\n' '" + response + "'\n"),
    executable('opencode', "printf '%s\\n' 'opencode/model' 'no provider' 'bad/;name'\n"),
    executable('agy', "printf '%s\\n' 'Model ID   Name' 'gemini4-low   Gemini 4 (Low)' 'Not eligible'\n"),
    executable('pi', "printf '%s\\n' 'provider model context max-out thinking images' 'provider-a model-a 200K 32K yes no'\n"),
  ]);
  let codexReads = 0;
  const load = loadLaunchCatalog({ ...process.env, PATH: directory }, async () => { codexReads++; return codex; });
  const managed = await load({ providers }, 'managed');
  assert.equal(managed.providers.filter(({ managed }) => managed).length, 1);
  assert.deepEqual(managed.providers[1].models, []);
  const standalone = await load({ providers }, 'agent');
  assert.equal(codexReads, 1);
  assert.equal(JSON.stringify(standalone).includes('private@example.invalid'), false);
  const model = (provider, id) => standalone.providers.find(({ id: key }) => key === provider).models.find((item) => item.id === id);
  assert.deepEqual(model('codex', 'gpt-a').efforts, ['low', 'ultra']);
  assert.deepEqual(model('codex', 'gpt-b').efforts, ['low', 'max']);
  assert.deepEqual(model('claude', 'fable[1m]').efforts, ['low', 'max']);
  assert.deepEqual(model('claude', 'sonnet').efforts, ['low', 'high']);
  assert.deepEqual(model('opencode', 'opencode/model').efforts, []);
  assert.deepEqual(model('antigravity', 'gemini4-low').efforts, []);
  assert.deepEqual(model('pi', 'provider-a/model-a').efforts, []);
  assert.deepEqual(standalone.providers.at(-1).models, []);
});

test('the connector rejects an explicit effort without the matching model before launching', async () => {
  const node = new LocalNode({});
  node.launchOptions = async () => ({ providers: [{ id: 'codex', models: codex }] });
  for (const profile of [{ effort: 'ultra' }, { model: 'gpt-b', effort: 'ultra' }, { model: 'gpt-a', effort: 'none' }]) {
    await assert.rejects(node.launchProfile({ tool: 'codex', ...profile }, 'managed'), { status: 400 });
  }
  assert.deepEqual(await node.launchProfile({ tool: 'codex', model: 'gpt-b', effort: 'max' }, 'managed'),
    ['--profile={"tool":"codex","model":"gpt-b","effort":"max"}']);
  assert.deepEqual(await node.launchProfile({ tool: 'claude', model: 'custom' }, 'agent'),
    ['--profile={"tool":"claude","model":"custom"}']);
});
