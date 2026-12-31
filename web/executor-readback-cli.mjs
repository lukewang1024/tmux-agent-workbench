import { agentEnvironment, antigravityAuthentication, claudeAuthentication, codexSwitchPromptReceipt, localDeliver, localReadback, openCodeSwitchAvailable, primeCodexSwitch, probeCodexSwitchPermission, terminalReadback,
  switchProviderAccount, traexAuthentication, traexFirstPromptReceipt } from './executor-readback.mjs';
import { readFile, readlink } from 'node:fs/promises';
import { deliverNativeAntigravity, nativeAntigravityReceipt, readNativeAntigravity,
  selectNativeAntigravityManual } from './antigravity-native-terminal.mjs';
import { normalizeAntigravityModel } from './antigravity-session.mjs';
import { readAntigravityConversationModels } from './launch-adapters.mjs';

async function readNativeSettings(request) {
  const result = await readNativeAntigravity(request);
  if (!result?.inputReady || request.permissionOnly === true) return result;
  const account = request.checkAccount === true ? antigravityAuthentication(request.pid, request.cwd) : null;
  if (request.nativeStartup && (!request.nativeStartup.model || request.nativeStartup.label)) {
    const { model, label } = request.nativeStartup;
    result.authenticated = await account;
    if (model && [model, label].some((candidate) => normalizeAntigravityModel(candidate) === normalizeAntigravityModel(result.model))) result.model = model;
    return result;
  }
  const options = async () => {
    const [executable, env] = await Promise.all([
      readlink('/proc/' + request.pid + '/exe').catch(() => null),
      agentEnvironment(request.pid).catch(() => null),
    ]);
    if (!executable || !env) return [];
    return readAntigravityConversationModels({ ...env, TERM: 'dumb', NO_COLOR: '1' }, executable).catch(() => []);
  };
  const [authenticated, choices] = await Promise.all([account, result.model ? options() : []]);
  const model = choices.find(({ label, id, presets }) => [label, id, ...Object.values(presets || {})]
    .some((value) => normalizeAntigravityModel(value) === normalizeAntigravityModel(result.model)));
  result.authenticated = authenticated;
  result.model = model?.id ?? null;
  if (!result.model) result.inputReady = false;
  return result;
}

try {
  if (process.argv[2] === '--capabilities') {
    const traexHistory = process.platform === 'linux' && await import('node:sqlite').then(() => true, () => false);
    process.stdout.write(JSON.stringify({ acpDelivery: 1, traexFirstScreen: 1, antigravityStartupAuth: 1,
      switchPermissionReadback: 1,
      protocolLayer: 1, traexProtocolAdapter: 1, osc7501Shadow: 1, relayAckFloor: 1,
      ...(process.platform === 'linux' && { claudeSwitchReadback: 1, providerSwitchReadback: 1, nativeAntigravity: 1 }),
      ...(traexHistory && { traexFirstPromptReceipt: 1 }) }));
    process.exit(0);
  }
  if (process.argv[2] === '--check-opencode-switch') {
    process.stdout.write(JSON.stringify(await openCodeSwitchAvailable()));
    process.exit(0);
  }
  if (process.argv[2] === '--claude-models') {
    const { readClaudeConversationModels } = await import('./launch-adapters.mjs');
    process.stdout.write(JSON.stringify(await readClaudeConversationModels(process.env)));
    process.exit(0);
  }
  if (['--opencode-models', '--pi-models'].includes(process.argv[2])) {
    const { readDispatchModels } = await import('./launch-adapters.mjs');
    process.stdout.write(JSON.stringify(await readDispatchModels(process.argv[2].split('-')[2], process.env)));
    process.exit(0);
  }
  if (process.argv[2] === '--agy-models') {
    const { readAntigravityConversationModels } = await import('./launch-adapters.mjs');
    const models = await readAntigravityConversationModels(process.env);
    const choices = models.flatMap(({ id, label, efforts, presets }) => [
      { id, label, efforts },
      ...Object.entries(presets || {}).map(([effort, preset]) => ({ id: preset, label, efforts: [effort] })),
    ]);
    process.stdout.write(JSON.stringify(choices));
    process.exit(0);
  }
  const request = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const nativeAgy = { nativeAgyReadback: readNativeSettings, nativeAgyDeliver: deliverNativeAntigravity,
    nativeAgyReceipt: nativeAntigravityReceipt, nativeAgyManual: selectNativeAntigravityManual };
  if (Object.hasOwn(nativeAgy, request.action)) {
    const result = await nativeAgy[request.action](request);
    if (result) process.stdout.write(JSON.stringify(result));
    else process.exitCode = 1;
    process.exit();
  }
  if (request.action === 'probeCodexSwitchPermission') {
    const permission = await probeCodexSwitchPermission(request);
    process.stdout.write(JSON.stringify({ permission }));
    process.exit(0);
  }
  if (request.action === 'primeCodexSwitch' || request.action === 'confirmCodexSwitch') {
    const result = request.action === 'primeCodexSwitch' ? await primeCodexSwitch(request)
      : { received: await codexSwitchPromptReceipt(request) };
    process.stdout.write(JSON.stringify(result));
    process.exit(0);
  }
  if (request.action === 'confirmTraexPrompt') {
    const receipt = await traexFirstPromptReceipt(request.process, request.thread, request.text);
    process.stdout.write(JSON.stringify(receipt));
    process.exit(0);
  }
  const result = request.action === 'deliver'
    ? await localDeliver(request.kind, request.state, request.pid, request.cwd, request.text, request.deliveryId)
    : ['antigravity', 'dsh', 'pi'].includes(request.kind)
    ? await localReadback(request.kind, request.state, request.pid, request.cwd)
    : terminalReadback(request.kind, request.screen);
  if (!result) throw new Error('Unsupported provider');
  if (request.kind === 'antigravity' && result.inputReady && request.checkAccount === true) {
    result.authenticated = await antigravityAuthentication(request.pid, request.cwd);
  }
  if (request.kind === 'claude' && !request.permissionOnly && result.authenticated !== false) {
    result.authenticated = await claudeAuthentication(request.pid, request.cwd);
  }
  if (request.kind === 'traex' && result.inputReady && request.checkAccount === true) {
    result.authenticated = await traexAuthentication(request.pid, request.cwd);
  }
  if (request.switching === true && result.inputReady && ['dsh', 'pi', 'opencode'].includes(request.kind)) {
    const profile = await switchProviderAccount(request.kind, result.model, request.pid, request.cwd);
    result.authenticated = profile !== null;
    if (profile) result.model = profile.model;
  }
  process.stdout.write(JSON.stringify(result));
} catch {
  process.exitCode = 1;
}
