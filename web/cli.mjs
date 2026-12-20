import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { defaultState, Failure, nodeName, parseOrigin, readJson, Store, writeJson } from './state.mjs';
import { listInstances, loadInstance, profiles, setupInstance } from './instances.mjs';
import { LocalNode } from './tmux.mjs';
import { AccessAudit } from './ingress.mjs';

process.env.TMUX_AGENT_WORKBENCH_WEB_DIR ??= dirname(fileURLToPath(import.meta.url));

const usage = 'Usage: tmux-agent-workbench web COMMAND\n\n'
  + '  setup                          Configure a named, isolated PWA instance\n'
  + '       [--purpose personal|work|other] [--instance ID] [--port PORT] [--socket PATH]\n'
  + '       On Termux, install dependencies and start a tmux-managed service unless --configure-only is set.\n'
  + '       App name and icon color can be changed later in Settings.\n'
  + '  start [INSTANCE]               Start an instance created by setup\n'
  + '  list                           List configured Web instances\n'
  + '  serve [--config PATH] [--origin URL] [--listen 127.0.0.1:PORT] [--name NAME] [--socket PATH]\n'
  + '        [--cert PATH --key PATH] [--fabric-node NAME=EXECUTOR] [--observe-snapshot]\n'
  + '        [--loopback-auth auto|off] [--trusted-proxy] [--shared-tasks] [--executor-auto-close on|off]\n'
  + '  invite --origin URL              Create a one-time Passkey enrollment link\n'
  + '         [--role owner|operator|viewer] [--node ID ...]\n'
  + '  node invite NAME                Create a one-time node invitation\n'
  + '  node join --gateway URL         Enroll this host (invitation read from stdin)\n'
  + '  node run [--socket PATH] [--observe-snapshot] [--shared-tasks]   Run the enrolled host connector\n'
  + '  node list | node revoke NAME    Inspect or revoke paired nodes\n'
  + '  node forget                     Remove this host’s saved connector credential\n\n'
  + 'Commands accept --state PATH to override the XDG state directory.\n'
  + 'Set WORKBENCH_WEB_TERMINAL_THEME to a JSON file with light and dark terminal palettes.\n';

function configuration(args) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      origin: { type: 'string' }, listen: { type: 'string' }, name: { type: 'string' },
      socket: { type: 'string' }, cert: { type: 'string' }, key: { type: 'string' },
      state: { type: 'string' }, gateway: { type: 'string' },
      config: { type: 'string' }, instance: { type: 'string' }, purpose: { type: 'string' },
      'app-name': { type: 'string' }, 'app-id': { type: 'string' }, profile: { type: 'string' },
      color: { type: 'string' }, port: { type: 'string' }, force: { type: 'boolean' }, 'configure-only': { type: 'boolean' },
      'fabric-node': { type: 'string', multiple: true },
      'observe-snapshot': { type: 'boolean' }, 'trusted-proxy': { type: 'boolean' },
      'shared-tasks': { type: 'boolean' },
      'executor-auto-close': { type: 'string' },
      'loopback-auth': { type: 'string' }, role: { type: 'string' }, node: { type: 'string', multiple: true },
    },
  });
}

async function inputSecret() {
  if (!process.stdin.isTTY) {
    // A pipe from SSH can be temporarily empty and nonblocking on macOS.
    const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of reader) {
      reader.close();
      return line.trim();
    }
    throw new Error('No invitation was provided.');
  }
  process.stderr.write('Node invitation: ');
  const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const reader = createInterface({ input: process.stdin, output, terminal: true });
  return new Promise((resolve, reject) => {
    reader.once('line', (line) => { resolve(line.trim()); reader.close(); });
    reader.once('SIGINT', () => reader.close());
    reader.once('close', () => { process.stderr.write('\n'); reject(new Error('Pairing canceled.')); });
  });
}

function local(values) {
  return new LocalNode({
    socket: values.socket,
    core: process.env.WORKBENCH_WEB_CORE,
    usage: process.env.WORKBENCH_WEB_USAGE || join(dirname(fileURLToPath(import.meta.url)), 'codex-limits.py'),
    observeSnapshot: values['observe-snapshot'],
    sharedTasks: values['shared-tasks'] === true,
  });
}

function stopSignal() {
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
  return controller.signal;
}

async function main() {
  const [verb, ...args] = process.argv.slice(2);
  if (!verb || verb === 'help' || verb === '--help' || args.includes('--help')) {
    process.stdout.write(usage);
    return;
  }
  const { values, positionals } = configuration(args);

  if (verb === 'setup' && positionals.length === 0) {
    const prefix = process.env.PREFIX;
    const termuxService = Boolean(prefix && (process.env.TERMUX_VERSION || prefix.startsWith('/data/data/com.termux/'))
      && !values['configure-only']);
    const { config, path, reused } = await setupInstance(values, { reuseExisting: termuxService, startPort: termuxService ? 7081 : 7080 });
    process.stdout.write((reused ? 'Using ' : 'Created ') + config.appName
      + ' (' + config.instance + ', ' + config.profile + ', ' + config.color + ').\n'
      + 'Config: ' + path + '\nState:  ' + config.state + '\n');
    if (termuxService) {
      const { enableTermuxWebService } = await import('./termux-service.mjs');
      const service = await enableTermuxWebService(prefix, config, path, { restart: values.force });
      process.stdout.write('Running at ' + config.origin + '/\n'
        + 'Termux service: ' + service + ' (starts with tmux)\n');
    } else {
      process.stdout.write('Start:  tmux-agent-workbench web start ' + config.instance + '\n');
    }
    return;
  }
  if (verb === 'list' && positionals.length === 0) {
    const instances = await listInstances();
    if (!instances.length) {
      process.stdout.write('No Web instances yet. Run tmux-agent-workbench web setup.\n');
      return;
    }
    for (const item of instances) process.stdout.write(item.instance + '\t' + item.purpose + '\t' + item.appName
      + '\t' + item.profile + ' ' + item.color + '\t' + item.listen + '\n');
    return;
  }

  let configured = {};
  let effectiveValues = values;
  if ((verb === 'start' || verb === 'serve') && (values.config || verb === 'start')) {
    const instance = values.config || positionals[0] || values.instance || process.env.TMUX_AGENT_WORKBENCH_WEB_INSTANCE;
    if (!instance) throw new Error('Choose an instance: tmux-agent-workbench web start INSTANCE.');
    if (positionals.length > (verb === 'start' && !values.config ? 1 : 0)) throw new Error(usage);
    const loaded = await loadInstance(instance);
    configured = {
      origin: loaded.config.origin,
      listen: loaded.config.listen,
      state: loaded.config.state,
      socket: loaded.config.socket,
      'app-name': loaded.config.appName,
      'app-id': loaded.config.appId,
      profile: loaded.config.profile,
      color: loaded.config.color,
    };
    effectiveValues = { ...configured, ...values };
  } else if (verb === 'start') {
    throw new Error(usage);
  } else if (verb === 'serve' && positionals.length) {
    throw new Error(usage);
  }

  if (verb === 'profiles' && positionals.length === 0) {
    for (const [key, value] of Object.entries(profiles)) process.stdout.write(key + '\t' + value.label + '\t' + value.color + '\n');
    process.stdout.write('custom\tCustom color\tChoose with --color #RRGGBB\n');
    return;
  }

  const state = effectiveValues.state || defaultState;
  const store = new Store(state);
  const connector = join(state, 'connector.json');

  if ((verb === 'serve' || verb === 'start') && positionals.length <= 1) {
    const { startServer } = await import('./server.mjs');
    const fabric = (effectiveValues['fabric-node'] || []).map((entry) => {
      const [name, executor, ...rest] = entry.split('=');
      if (!executor || rest.length) throw new Failure(400, 'Use --fabric-node NAME=EXECUTOR.');
      return [nodeName(name), executor];
    });
    const origin = effectiveValues.origin || 'http://localhost:7080';
    const loopbackAuth = effectiveValues['loopback-auth'] ?? 'auto';
    if (!['auto', 'off'].includes(loopbackAuth)) throw new Failure(400, 'Use --loopback-auth auto or off.');
    const executorAutoClose = effectiveValues['executor-auto-close'] ?? 'on';
    if (!['on', 'off'].includes(executorAutoClose)) throw new Failure(400, 'Use --executor-auto-close on or off.');
    const signal = stopSignal();
    const service = await startServer({
      local: local(effectiveValues), localName: effectiveValues.name || hostname(), store,
      listen: effectiveValues.listen || '127.0.0.1:7080', origin, cert: effectiveValues.cert, key: effectiveValues.key, fabric,
      terminalTheme: process.env.WORKBENCH_WEB_TERMINAL_THEME,
      loopbackAuth: loopbackAuth === 'auto', trustedProxy: effectiveValues['trusted-proxy'] === true,
      sharedTasks: effectiveValues['shared-tasks'] === true,
      executorAutoClose: executorAutoClose === 'on',
      appName: effectiveValues['app-name'] || process.env.TMUX_AGENT_WORKBENCH_WEB_APP_NAME,
      appId: effectiveValues['app-id'] || process.env.TMUX_AGENT_WORKBENCH_WEB_APP_ID,
      iconColor: effectiveValues.color || process.env.TMUX_AGENT_WORKBENCH_WEB_COLOR,
      appProfile: effectiveValues.profile,
    });
    process.stderr.write('Workbench Web listening on ' + service.address.address + ':' + service.address.port + ' for ' + origin + '\n');
    if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    await service.close();
    return;
  }

  if (verb === 'invite' && positionals.length === 0) {
    const origin = parseOrigin(values.origin || 'http://localhost:7080').origin;
    const grant = values.role === undefined && values.node === undefined ? undefined
      : { role: values.role ?? 'owner', ...(values.node && { nodes: values.node }) };
    const link = store.issuePasskeyLink(origin, grant);
    new AccessAudit(store.directory).record({ event: 'host.passkey.invite', actor: 'host', status: 201 });
    process.stdout.write(link.url + '\n');
    return;
  }

  if (verb === 'node') {
    const [action, name, ...extra] = positionals;
    if (extra.length) throw new Error(usage);
    if (action === 'invite' && name) {
      if (store.enrolled(name)) throw new Failure(409, 'Revoke the existing node before pairing again.');
      process.stdout.write(store.issue('node', nodeName(name)) + '\n');
      return;
    }
    if (action === 'list' && !name) {
      process.stdout.write(JSON.stringify(store.listNodes().map(({ id, enrolled }) => ({ id, enrolled })), null, 2) + '\n');
      return;
    }
    if (action === 'revoke' && name) {
      if (!store.revokeNode(name)) throw new Failure(404, 'Paired node not found.');
      new AccessAudit(store.directory).record({ event: 'host.node.revoke', actor: 'host', node: name, status: 200 });
      process.stdout.write('Revoked ' + name + '\n');
      return;
    }
    if (action === 'forget' && !name) {
      if (!store.forgetConnector()) throw new Failure(404, 'No local connector credential.');
      process.stdout.write('Local connector credential removed.\n');
      return;
    }
    if (action === 'join' && !name) {
      if (readJson(connector)) throw new Failure(409, 'This state directory already has a paired connector.');
      if (!values.gateway) throw new Failure(400, 'Provide --gateway URL.');
      const { enrollNode } = await import('./connector.mjs');
      const registered = await enrollNode(values.gateway, await inputSecret());
      writeJson(connector, registered);
      process.stdout.write('Paired ' + registered.id + '. Start it with tmux-agent-workbench web node run.\n');
      return;
    }
    if (action === 'run' && !name) {
      const config = readJson(connector);
      if (!config) throw new Failure(404, 'Pair this machine with web node join first.');
      const { runConnector } = await import('./connector.mjs');
      await runConnector(config, local(values), stopSignal(), { sharedTasks: values['shared-tasks'] === true });
      return;
    }
  }
  throw new Error(usage);
}

main().catch((error) => {
  const message = error.code === 'ERR_MODULE_NOT_FOUND'
    ? 'Run npm ci in the tmux-agent-workbench web directory to install the optional Web dependencies.'
    : error.message;
  process.stderr.write('Workbench Web: ' + message + '\n');
  process.exitCode = 1;
});
