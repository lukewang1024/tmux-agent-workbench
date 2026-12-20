import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeInstanceIcon } from '../instance-icon.mjs';
import { availablePort, listInstances, loadInstance, profiles, setupInstance } from '../instances.mjs';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';

test('setup writes a named, isolated instance and custom color profile under XDG paths', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-instance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configHome = join(root, 'config');
  const stateHome = join(root, 'state');
  const { config, path } = await setupInstance({
    purpose: 'work', 'app-name': 'Studio Console', profile: 'custom', color: '#e16372', port: '7093',
  }, { directory: configHome, states: stateHome, ask: false, detectSocket: false });

  assert.equal(config.instance, 'studio-console');
  assert.equal(config.appName, 'Studio Console');
  assert.equal(config.appId, '/studio-console');
  assert.equal(config.color, '#E16372');
  assert.equal(config.listen, '127.0.0.1:7093');
  assert.equal(config.origin, 'http://localhost:7093');
  assert.equal(config.state, join(stateHome, 'studio-console'));
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), config);
  assert.equal((await loadInstance('studio-console', configHome)).config.appId, '/studio-console');
  assert.deepEqual((await listInstances(configHome)).map(({ instance }) => instance), ['studio-console']);
});

test('setup allocates a unique PWA identity while leaving the displayed name editable', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-instance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { directory: join(root, 'config'), states: join(root, 'state'), ask: false, detectSocket: false };
  const values = { purpose: 'personal', 'app-name': 'Personal Workbench', profile: 'blue', port: '7094' };
  const first = await setupInstance(values, options);
  const second = await setupInstance(values, options);
  assert.equal(first.config.instance, 'personal-workbench');
  assert.equal(second.config.instance, 'personal-workbench-2');
  assert.equal(second.config.appName, 'Personal Workbench');
  assert.equal(second.config.appId, '/personal-workbench-2');
});

test('Termux setup can reuse a named instance without changing its URL or identity', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-instance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { directory: join(root, 'config'), states: join(root, 'state'),
    ask: false, detectSocket: false, reuseExisting: true };
  const values = { purpose: 'personal', instance: 'phone', port: '7081' };
  const first = await setupInstance(values, options);
  const second = await setupInstance({ ...values, port: '7082' }, options);
  assert.equal(second.reused, true);
  assert.deepEqual(second.config, first.config);
  assert.equal(second.path, first.path);
});

test('setup keeps the initial prompts focused on purpose and stable PWA identity', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-instance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { config } = await setupInstance({ purpose: 'personal' }, {
    directory: join(root, 'config'), states: join(root, 'state'), ask: false, detectSocket: false,
  });
  assert.equal(config.instance, 'personal');
  assert.equal(config.appId, '/personal');
  assert.equal(config.appName, 'Personal Workbench');
  assert.equal(config.profile, 'blue');
});

test('generated PWA icons are valid PNGs with profile-specific output', () => {
  assert.equal(profiles.green.color, '#14836B');
  const blue = makeInstanceIcon(profiles.blue.color, 192);
  const green = makeInstanceIcon(profiles.green.color, 192);
  assert.deepEqual([...blue.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(blue.readUInt32BE(16), 192);
  assert.equal(blue.readUInt32BE(20), 192);
  assert.notDeepEqual(blue, green);
});

test('configured PWA identity and themed manifests are served by the Workbench gateway', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-manifest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(join(root, 'state'));
  const gateway = await startServer({
    store, local: { cleanup() {}, close() {} }, localName: 'fixture', listen: '127.0.0.1:0', origin: 'http://localhost:7080',
    appName: 'Personal Agents', appId: '/personal-agents', iconColor: '#4169E1',
  });
  t.after(() => gateway.close());
  const address = 'http://127.0.0.1:' + gateway.address.port;
  const manifest = await fetch(address + '/manifest.webmanifest').then((response) => response.json());
  assert.equal(manifest.id, '/personal-agents');
  assert.equal(manifest.name, 'Personal Agents');
  assert.equal(manifest.short_name, 'Personal Agents');
  assert.equal(manifest.theme_color, undefined);
  assert.equal(manifest.background_color, undefined);
  assert.ok(manifest.icons.every(({ src }) => src.endsWith('?brand=4169e1')));
  for (const [mode, color] of [['light', '#fafafa'], ['dark', '#282c34']]) {
    const themed = await fetch(address + '/manifest-' + mode + '.webmanifest').then((response) => response.json());
    assert.deepEqual(themed, { ...manifest, theme_color: color, background_color: color });
  }
  const icon = await fetch(address + '/icon-512.png').then((response) => response.arrayBuffer());
  assert.deepEqual([...Buffer.from(icon).subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
});

test('app name and icon profile save in Settings and update the installed PWA manifest', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-branding-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(join(root, 'state'));
  const port = await availablePort(17000);
  const origin = 'http://localhost:' + port;
  const options = {
    store, local: { cleanup() {}, close() {} }, localName: 'fixture', listen: '127.0.0.1:' + port,
    origin, appName: 'Personal Workbench', appId: '/personal', iconColor: '#4169E1', appProfile: 'blue',
  };
  let gateway = await startServer(options);
  const address = origin;
  t.after(() => gateway.close());

  const initial = await fetch(address + '/api/branding').then((response) => response.json());
  assert.deepEqual(initial, { name: 'Personal Workbench', profile: 'blue', color: '#4169E1', appId: '/personal' });
  const savedResponse = await fetch(address + '/api/branding', {
    method: 'PUT', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Mira Studio', profile: 'violet', color: '#7656C9' }),
  });
  assert.equal(savedResponse.status, 200);
  assert.equal((await savedResponse.json()).appId, '/personal');

  const manifestResponse = await fetch(address + '/manifest.webmanifest');
  const manifest = await manifestResponse.json();
  assert.equal(manifest.id, '/personal');
  assert.equal(manifest.name, 'Mira Studio');
  assert.equal(manifest.theme_color, undefined);
  const dark = await fetch(address + '/manifest-dark.webmanifest').then((response) => response.json());
  assert.deepEqual(dark, { ...manifest, theme_color: '#282c34', background_color: '#282c34' });
  assert.ok(manifest.icons.every(({ src }) => src.endsWith('?brand=7656c9')));
  assert.match(manifestResponse.headers.get('cache-control'), /no-cache/);
  const icon = await fetch(address + manifest.icons.find(({ sizes }) => sizes === '512x512').src)
    .then((response) => response.arrayBuffer());
  assert.equal(Buffer.from(icon).readUInt32BE(16), 512);
  assert.equal(Buffer.from(icon).readUInt32BE(20), 512);

  await gateway.close();
  gateway = await startServer(options);
  const restarted = await fetch(address + '/manifest.webmanifest').then((response) => response.json());
  assert.equal(restarted.name, 'Mira Studio');
  assert.deepEqual(restarted, manifest);
  assert.equal(restarted.id, '/personal');
});

test('launcher finds Termux Node in PREFIX when service PATH omits node', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-termux-node-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prefix = join(root, 'prefix');
  const bin = join(prefix, 'bin');
  await mkdir(bin, { recursive: true });
  await symlink(process.execPath, join(bin, 'node'));
  for (const utility of ['dirname', 'readlink']) {
    const path = execFileSync('/bin/sh', ['-c', 'command -v ' + utility], { encoding: 'utf8' }).trim();
    await symlink(path, join(bin, utility));
  }
  const repo = new URL('../../', import.meta.url).pathname;
  const env = {
    HOME: join(root, 'home'), PREFIX: prefix, PATH: bin, TERMUX_VERSION: 'test',
    XDG_DATA_HOME: join(root, 'data'), XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'),
  };
  const output = execFileSync('/bin/sh', [join(repo, 'bin/tmux-agent-workbench-cli'), 'web', '--help'], { env, encoding: 'utf8' });
  assert.match(output, /setup.*Configure a named/s);
  assert.deepEqual((await readdir(join(root, 'home')).catch(() => [])), []);
});
