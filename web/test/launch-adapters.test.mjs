import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { loadLaunchCatalog, modelCatalogCache, readTraeConversationModels } from '../launch-adapters.mjs';
import { antigravityModelChoices } from '../public/antigravity-models.js';
import { LocalNode } from '../tmux.mjs';
import { CoreCapabilities, isUnsupportedNodeOperation } from '../node-compat.mjs';
import { Failure } from '../state.mjs';

const providers = [
  { id: 'codex', name: 'Codex', efforts: ['none', 'minimal', 'low', 'xhigh', 'max', 'ultra'], managed: true },
  { id: 'claude', name: 'Claude Code', efforts: ['low', 'high', 'max'], managed: true },
  { id: 'opencode', name: 'OpenCode', efforts: [], managed: true },
  { id: 'antigravity', name: 'Antigravity', efforts: ['low', 'medium', 'high'], managed: true },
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
  const traeResponse = JSON.stringify({ id: 2, result: { data: [
    { model: 'trae-model', supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
      businessMetadata: { load: { load_percent: 156, queue_size: 44 }, backend: 'private' } },
    { model: 'trae-zero', businessMetadata: { load: { load_percent: 0 } } },
    { model: 'trae-unavailable', businessMetadata: { load: null } },
    { model: 'trae-invalid', businessMetadata: { load: { load_percent: -42 } } },
  ] } });
  await Promise.all([
    executable('claude', "IFS= read -r request\nprintf '%s\\n' '" + response + "'\n"),
    executable('traex', "IFS= read -r request\nprintf '%s\\n' '{\"id\":1,\"result\":{}}'\nIFS= read -r request\nIFS= read -r request\nprintf '%s\\n' '" + traeResponse + "'\n"),
    executable('opencode', 'test "$*" = models || exit 1\n'
      + "printf '%s\\n' 'opencode/model' 'no provider' 'bad/;name'\n"),
    executable('agy', "printf '%s\\n' 'Model ID   Name' 'gemini4-low\tGemini 4 (Low)' 'Not eligible'\n"),
    executable('pi', "printf '%s\\n' 'provider model context max-out thinking images' 'provider-a model-a 200K 32K yes no'\n"),
  ]);
  let codexReads = 0;
  const load = loadLaunchCatalog({ ...process.env, PATH: directory }, async () => { codexReads++; return codex; });
  const managed = await load({ providers }, 'managed');
  assert.equal(managed.providers.filter(({ managed }) => managed).length, providers.length);
  assert.ok(managed.providers.every(({ models }) => models.length));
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
  assert.deepEqual(model('pi', 'provider-a/model-a').efforts, ['off', 'low', 'high']);
  assert.deepEqual(model('traex', 'trae-model').efforts, ['high']);
  const loads = [{ id: 'trae-model', loadPercent: 156 }, { id: 'trae-zero', loadPercent: 0 },
    { id: 'trae-unavailable', loadPercent: undefined }, { id: 'trae-invalid', loadPercent: undefined }];
  const projectLoads = (models) => models.map(({ id, loadPercent }) => ({ id, loadPercent }));
  assert.deepEqual(projectLoads(standalone.providers.find(({ id }) => id === 'traex').models), loads);
  assert.deepEqual(projectLoads(await readTraeConversationModels({ ...process.env, PATH: directory })), loads);
  assert.equal(JSON.stringify(standalone).includes('queue_size'), false);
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

test('the connector sends native defaults when receiving or reusing a bridge profile', async () => {
  const node = new LocalNode({});
  const legacy = { tool: 'opencode-trae', model: 'workbench-trae/DeepSeek-V4.1-Flash', effort: 'high' };
  node.coreLaunchOptions = async () => ({ providers: [{ id: 'claude' }], lastAgent: legacy });
  const args = ['--profile={"tool":"opencode","preset":"single"}'];
  assert.deepEqual(await node.launchProfile(legacy, 'managed'), args);
  assert.deepEqual(await node.launchProfile(undefined, 'agent'), args);
  assert.deepEqual(await node.launchProfile(undefined, 'managed'), []);
  node.coreLaunchOptions = async () => ({ providers: [{ id: 'pi-trae' }, { id: 'pi' }] });
  assert.deepEqual(await node.launchProfile(undefined, 'managed'), ['--profile={"tool":"pi","preset":"single"}']);
  await assert.rejects(node.launchProfile(undefined, 'managed', true), { status: 409 });
});

test('explicit Core capabilities take precedence over adapters and the older Codex defaults', async () => {
  let probes = 0;
  const load = loadLaunchCatalog({ PATH: '' }, () => { probes++; return codex; });
  const source = { providers: [
    { id: 'codex', managed: false, controls: [], models: [] },
    { id: 'claude', managed: true, modelWritable: false, models: [{ id: 'sonnet' }] },
    { id: 'configured', managed: true, models: [{ id: 'chosen', efforts: ['high'] }] },
  ], models: [{ id: 'legacy-model' }] };
  const { providers, models } = await load(source, 'agent');
  assert.deepEqual(providers[0], { id: 'codex', name: 'codex', managed: false, controls: [], models: [] });
  assert.deepEqual(providers[1].models, []);
  assert.equal(providers[1].customModel, false);
  assert.deepEqual(providers[2].models, [{ id: 'chosen', label: 'chosen', efforts: ['high'] }]);
  assert.deepEqual(models, []);
  assert.equal(probes, 0);
});

test('Core compatibility shares help probes and preserves the legacy sidebar and node replies', async () => {
  const calls = [];
  const oldCore = new CoreCapabilities(async (args) => {
    calls.push(args);
    if (args.includes('--sidebar')) throw Object.assign(new Error(), { stderr: "error: unexpected argument '--sidebar'" });
    if (args.includes('--help')) return 'Usage: tmux-agent-workbench-core web-confirmations skip';
    return JSON.stringify({ schema_version: 1, agents: [], sessions: [] });
  });
  assert.deepEqual(await Promise.all([
    oldCore.supports(['web-confirmations', 'skip']), oldCore.supports(['web-confirmations', 'skip']),
  ]), [true, true]);
  await oldCore.snapshot(['snapshot', '--json'], ['idle']);
  await oldCore.snapshot(['snapshot', '--json'], []);
  assert.deepEqual(calls, [
    ['web-confirmations', 'skip', '--help'], ['snapshot', '--json', '--sidebar', '--hide-state', 'idle'],
    ['snapshot', '--json'], ['snapshot', '--json'],
  ]);
  assert.equal(isUnsupportedNodeOperation(new Failure(400, 'Unknown node operation.')), true);
  assert.equal(isUnsupportedNodeOperation(new Failure(400, 'Different wording', 'unsupported_node_operation')), true);
  assert.equal(isUnsupportedNodeOperation(new Failure(401, 'Unknown node operation.')), false);
});

test('Core rename capability distinguishes an old binary from a temporarily failed probe', async (t) => {
  const args = ['web-rename-agent'];
  let time = 0;
  let condition = 'unavailable';
  let calls = 0;
  t.mock.method(Date, 'now', () => time);
  const capabilities = new CoreCapabilities(async () => {
    calls++;
    if (condition === 'unavailable') throw new Error('temporary failure');
    if (condition === 'old') throw Object.assign(new Error(), { stderr: "error: unrecognized subcommand 'web-rename-agent'" });
    return 'Usage: tmux-agent-workbench-core web-rename-agent';
  });
  assert.deepEqual(await Promise.all([capabilities.supportStatus(args), capabilities.supports(args)]), [null, false]);
  assert.equal(calls, 1);
  time += 1_010;
  condition = 'old';
  assert.equal(await capabilities.supportStatus(args), false);
  time += 1_010;
  condition = 'available';
  assert.equal(await capabilities.supportStatus(args), false);
  assert.equal(calls, 2);
  capabilities.invalidate(args);
  assert.equal(await capabilities.supportStatus(args), true);
  assert.equal(calls, 3);
});

test('model catalogs share an in-flight probe and allow a fresh attempt after failure', async () => {
  const catalog = modelCatalogCache();
  const { promise, resolve } = Promise.withResolvers();
  const first = catalog('provider', () => promise);
  const retry = () => [{ id: 'available' }];
  assert.equal(catalog('provider', retry), first);
  resolve([]);
  assert.deepEqual(await first, []);
  const recovered = catalog('provider', retry);
  assert.deepEqual(await recovered, [{ id: 'available' }]);
  assert.equal(catalog('provider', () => []), recovered);
  const refreshed = catalog('provider', () => [{ id: 'fresh' }], 0);
  assert.equal(catalog('provider', retry, 0), refreshed);
  assert.deepEqual(await refreshed, [{ id: 'fresh' }]);
});

test('Trae retries app-server model discovery and recovers after repeated empty responses', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-trae-catalog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = join(directory, 'traex');
  const attempts = join(directory, 'attempts');
  await writeFile(binary, `#!/bin/sh
IFS= read -r request
printf '%s\\n' '{"id":1,"result":{}}'
IFS= read -r request
IFS= read -r request
printf 'probe\\n' >> "$TEST_TRAE_ATTEMPTS"
if [ "$(wc -l < "$TEST_TRAE_ATTEMPTS")" -lt 4 ]; then
  printf '%s\\n' '{"id":2,"result":{"data":[]}}'
else
  printf '%s\\n' '{"id":2,"result":{"data":[{"id":"trae-model"}]}}'
fi
`);
  await chmod(binary, 0o700);
  const load = loadLaunchCatalog({ ...process.env, PATH: directory + delimiter + process.env.PATH, TEST_TRAE_ATTEMPTS: attempts });
  const options = { providers: [providers.find(({ id }) => id === 'traex')] };
  assert.deepEqual((await load(options, 'managed')).providers[0].models, []);
  const expected = [{ id: 'trae-model', label: 'trae-model', efforts: [] }];
  assert.deepEqual((await load(options, 'managed')).providers[0].models, expected);
  assert.deepEqual((await load(options, 'managed')).providers[0].models, expected);
  assert.equal((await readFile(attempts, 'utf8')).trim().split('\n').length, 4);
});

test('a new Agent receives the full goal via stdin independently of the session title', async (t) => {
  const local = new LocalNode({ socket: '/unused' });
  t.after(() => local.close());
  const target = { newSession: 'Check this', role: 'direction' };
  local.launchProfile = async () => [];
  const goal = 'Check this: 2.0;\n--profile=example';
  const calls = [];
  local.coreCommand = async (args, { input }) => {
    calls.push({ args, input });
    return JSON.stringify({ pane: '%5' });
  };
  local.panes = async () => [];
  for (const invalid of [' ', 'a\0b', 5, 'x'.repeat(16385)]) {
    await assert.rejects(local.launch({ ...target, goal: invalid }), { status: 400 });
  }
  await local.launch({ ...target, goal });
  assert.deepEqual(calls, [{ args: ['direction', 'create', '--name', target.newSession, '--goal-stdin', '--folder', '其他任务'], input: goal }]);
  await local.launch({ ...target, goal: goal + '\nFix Workbench' });
  assert.deepEqual(calls[1].args.slice(-2), ['--folder', '工作台']);
});

test('AGY groups only matching effort suffixes and retains distinct Orchestrators', () => {
  const rows = [
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
    { id: 'orchestrator-neon', label: 'Orchestrator (Neon)' },
    { id: 'orchestrator-carbon', label: 'Orchestrator (Carbon)' },
  ];
  const choices = antigravityModelChoices(rows);
  assert.deepEqual(choices.map(({ label }) => label), ['Claude Opus 5.5', 'Orchestrator (Neon)', 'Orchestrator (Carbon)']);
  assert.deepEqual(choices[0].efforts, ['low', 'high']);
  assert.equal(choices[0].presets.low, rows[1].id);
  assert.equal(choices[0].defaultEffort, 'high');
  assert.equal(antigravityModelChoices([...rows, { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' }]).length, 5);
});
