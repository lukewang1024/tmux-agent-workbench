import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadLaunchCatalog } from '../launch-adapters.mjs';
import { LocalNode } from '../tmux.mjs';

const providers = [
  { id: 'codex', name: 'Codex', efforts: ['none', 'minimal', 'low', 'xhigh', 'max', 'ultra'], managed: true },
  { id: 'claude', name: 'Claude Code', efforts: ['low', 'high', 'max'], managed: true },
  { id: 'claude-trae', name: 'Claude Code (Trae)', efforts: [], managed: true },
  { id: 'opencode', name: 'OpenCode', efforts: [], managed: true },
  { id: 'antigravity', name: 'Antigravity', efforts: ['low', 'medium', 'high'], managed: true },
  { id: 'gemini', name: 'Gemini CLI', efforts: [], managed: true },
  { id: 'pi', name: 'Pi', efforts: ['off', 'low', 'high'], managed: true },
  { id: 'traex', name: 'Trae', efforts: ['low', 'high'], managed: true },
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
    executable('claude-trae', "test \"$1\" = --workbench-models && printf '%s\\n' '[{\"id\":\"DeepSeek-V4.1-Flash\"}]'\n"),
    executable('traex', "IFS= read -r request\nprintf '%s\\n' '{\"id\":1,\"result\":{}}'\nIFS= read -r request\nIFS= read -r request\nprintf '%s\\n' '{\"id\":2,\"result\":{\"data\":[{\"model\":\"trae-model\",\"supportedReasoningEfforts\":[{\"reasoningEffort\":\"high\"}]}]}}'\n"),
    executable('opencode', 'test "$*" = models || exit 1\n'
      + "printf '%s\\n' 'opencode/model' 'no provider' 'bad/;name'\n"),
    executable('agy', "printf '%s\\n' 'Model ID   Name' 'gemini4-low\tGemini 4 (Low)' 'Not eligible'\n"),
    executable('gemini', "IFS= read -r request\n"
      + "printf '%s\\n' '{\"id\":1,\"result\":{\"protocolVersion\":1}}'\n"
      + "IFS= read -r request\n"
      + "printf '%s\\n' '{\"id\":2,\"result\":{\"models\":{\"availableModels\":[{\"modelId\":\"gemini-cli-model\",\"name\":\"Gemini model\"}]}}}'\n"),
    executable('pi', "printf '%s\\n' 'provider model context max-out thinking images' 'provider-a model-a 200K 32K yes no'\n"),
  ]);
  let codexReads = 0;
  const load = loadLaunchCatalog({ ...process.env, PATH: directory }, async () => { codexReads++; return codex; });
  const managed = await load({ providers }, 'managed');
  assert.equal(managed.providers.filter(({ managed }) => managed).length, providers.length);
  assert.ok(managed.providers.every(({ models }) => models.length));
  assert.equal(managed.providers.find(({ id }) => id === 'claude-trae').customModel, false);
  const legacy = await load({ providers: [{ ...providers[1], managed: false }] }, 'managed');
  assert.deepEqual(legacy.providers[0].models, []);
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
  assert.deepEqual(model('gemini', 'gemini-cli-model').efforts, []);
  assert.deepEqual(model('pi', 'provider-a/model-a').efforts, []);
  assert.deepEqual(model('claude-trae', 'DeepSeek-V4.1-Flash').efforts, []);
  assert.deepEqual(model('traex', 'trae-model').efforts, ['high']);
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
