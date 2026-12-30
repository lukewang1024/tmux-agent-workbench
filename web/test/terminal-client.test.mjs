import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { LocalNode, supportsTerminalClientVersion } from '../tmux.mjs';

test('older or unknown tmux versions do not enable per-window client resizing', () => {
  assert.equal(supportsTerminalClientVersion('3.2a'), false);
  assert.equal(supportsTerminalClientVersion('3.3a'), true);
  assert.equal(supportsTerminalClientVersion('4.0'), true);
  assert.equal(supportsTerminalClientVersion('unknown'), false);
});

test('closing a fitted viewer restores the size while another ignore-size viewer remains', { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-shared-fit-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const id = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'fixture', '-x', '100', '-y', '35', '/bin/sh');
  const pane = (await local.panes()).find((entry) => entry.pane === id);
  const fitted = await local.watchOpen(pane.key, false, true);
  await local.watchResize(fitted.watch, 40, 20);
  const observer = await local.watchOpen(pane.key, false);
  local.watchClose(fitted.watch);
  await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', id, '#{window_width}x#{window_height}'), '100x35'));
  await local.watchInput(observer.watch, 'echo SHARED_OK', { submit: true });
  await t.waitFor(async () => assert.match(await tmux('capture-pane', '-p', '-t', id), /SHARED_OK/));
  local.watchClose(observer.watch);
  await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', pane.session, '#{session_attached}'), '0'));
  const linked = await local.watchOpen(pane.key, false, true);
  await local.watchResize(linked.watch, 45, 22);
  await tmux('new-session', '-d', '-s', 'other');
  await tmux('link-window', '-s', pane.window, '-t', 'other:');
  local.watchClose(linked.watch);
  await t.waitFor(async () => assert.equal(await tmux('show-options', '-pqv', '-t', id, '@workbench_web_view_owner'), ''));
  assert.equal(await tmux('display-message', '-p', '-t', id, '#{window_width}x#{window_height}'), '45x22');
});

test('exclusive tmux client resizes only its window and restores size after disconnect', { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-terminal-client-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const paneId = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'fixture', '-x', '100', '-y', '35', '/bin/sh');
  const window = await tmux('display-message', '-p', '-t', paneId, '#{window_id}');
  const other = await tmux('new-window', '-dPF', '#{window_id}', '-t', 'fixture:', '/bin/sh');
  await tmux('resize-window', '-t', other, '-x', '120', '-y', '40');
  await tmux('set-option', '-t', 'fixture', 'default-size', '130x42');
  const pane = (await local.panes()).find((entry) => entry.pane === paneId);
  const opened = await local.watchOpen(pane.key, false, true);
  assert.equal(opened.exclusiveView, true);
  await assert.rejects(local.watchOpen(pane.key, false, true), /already being viewed/);
  await local.watchResize(opened.watch, 40, 20);
  assert.equal(await tmux('display-message', '-p', '-t', window, '#{window_width}x#{window_height}'), '40x20');
  assert.equal(await tmux('display-message', '-p', '-t', other, '#{window_width}x#{window_height}'), '120x40');
  const created = await tmux('new-window', '-dPF', '#{window_id}', '-t', 'fixture:', '/bin/sh');
  assert.equal(await tmux('display-message', '-p', '-t', created, '#{window_width}x#{window_height}'), '130x42');
  const originalTmux = local.tmux.bind(local);
  let sibling;
  local.tmux = async (args, ...rest) => {
    if (!sibling && args[0] === 'if-shell' && args.some((arg) => String(arg).includes('WORKBENCH_VIEW_RESIZED'))) {
      sibling = await tmux('split-window', '-dPF', '#{pane_id}', '-t', paneId, '/bin/sh');
    }
    return originalTmux(args, ...rest);
  };
  await local.watchResize(opened.watch, 48, 20);
  assert.ok(sibling, 'the split must occur between the size check and the guarded tmux command');
  local.tmux = originalTmux;
  await local.watchResize(opened.watch, 48, 20);
  const splitFrame = await local.watchRead(opened.watch, opened.seq);
  assert.equal(splitFrame.panelResizable, false, 'a new split must keep the viewer open and report the fit limit');
  assert.equal(await tmux('display-message', '-p', '-t', window, '#{window_width}x#{window_height}'), '40x20');
  await tmux('kill-pane', '-t', sibling);
  local.watchClose(opened.watch);
  await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', window, '#{window_width}x#{window_height}'), '100x35'), { timeout: 5000, interval: 50 });
  assert.equal(await tmux('show-options', '-wqv', '-t', window, 'window-size'), '');
  assert.equal(await tmux('show-options', '-pqv', '-t', paneId, '@workbench_web_view_owner'), '');
  const next = await local.watchOpen(pane.key, false, true);
  await local.watchResize(next.watch, 55, 25);
  local.watches.get(next.watch).stream.kill('SIGKILL');
  await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', window, '#{window_width}x#{window_height}'), '100x35'), { timeout: 5000, interval: 50 });
  assert.equal(await tmux('show-options', '-wqv', '-t', window, 'window-size'), '');
  local.watchClose(next.watch);
  const again = await local.watchOpen(pane.key, false, true);
  await local.watchResize(again.watch, 45, 22);
  const native = spawn('tmux', ['-S', socket, '-C', 'attach-session', '-t', 'fixture'], { stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    await t.waitFor(async () => assert.ok((await tmux('list-clients', '-F', '#{client_pid}')).split('\n').includes(String(native.pid))));
    const client = (await tmux('list-clients', '-F', '#{client_pid}|#{client_name}')).split('\n').map((line) => line.split('|')).find(([pid]) => pid === String(native.pid))[1];
    await tmux('refresh-client', '-t', client, '-C', window + ':90x30');
    await assert.rejects(local.watchResize(again.watch, 38, 19), /shared|multiple|changed/);
    await assert.rejects(local.watchInput(again.watch, 'DO_NOT_SEND', { literal: true }), /Another client attached/);
    await tmux('copy-mode', '-t', paneId);
    await assert.rejects(local.watchScroll(again.watch, 'up', 1, 1, 1), /another client attached/i);
    await tmux('send-keys', '-t', paneId, '-X', 'cancel');
    assert.doesNotMatch(await tmux('capture-pane', '-p', '-t', paneId), /DO_NOT_SEND/);
    local.watchClose(again.watch);
    await t.waitFor(async () => assert.equal(await tmux('show-options', '-pqv', '-t', paneId, '@workbench_web_view_owner'), ''));
    // Older tmux includes the Workbench client in sizing until it detaches.
    await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', window, '#{window_width}x#{window_height}'), '90x30'));
    await assert.rejects(local.watchOpen(pane.key, false, true), /already being viewed/);
  } finally { native.stdin.end(); await new Promise((resolve) => native.once('exit', resolve)); }
  const inherited = await local.watchOpen(pane.key, false, true);
  await local.watchResize(inherited.watch, 50, 22);
  await tmux('set-option', '-w', '-t', window, 'window-size', 'smallest');
  local.watchClose(inherited.watch);
  await t.waitFor(async () => assert.equal(await tmux('show-options', '-pqv', '-t', paneId, '@workbench_web_view_owner'), ''));
  assert.equal(await tmux('show-options', '-wqv', '-t', window, 'window-size'), 'smallest');
  await tmux('set-option', '-wu', '-t', window, 'window-size');
  await tmux('resize-window', '-t', window, '-x', '100', '-y', '35');
  await tmux('set-option', '-wu', '-t', window, 'window-size');
  const childSource = `import { LocalNode } from ${JSON.stringify(new URL('../tmux.mjs', import.meta.url).href)};
    const node = new LocalNode({ socket: process.env.WB_TEST_SOCKET });
    const pane = (await node.panes()).find((item) => item.pane === process.env.WB_TEST_PANE);
    const view = await node.watchOpen(pane.key, false, true);
    await node.watchResize(view.watch, 42, 21);
    console.log('READY');
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', childSource], {
    env: { ...process.env, WB_TEST_SOCKET: socket, WB_TEST_PANE: paneId }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const [data] = await once(child.stdout, 'data');
    assert.match(data.toString(), /READY/);
    assert.equal(await tmux('display-message', '-p', '-t', window, '#{window_width}x#{window_height}'), '42x21');
    child.kill('SIGKILL');
    await once(child, 'exit');
    await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', window, '#{window_width}x#{window_height}'), '100x35'), { timeout: 5000, interval: 50 });
    assert.equal(await tmux('show-options', '-wqv', '-t', window, 'window-size'), '');
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});

test('exclusive resize preserves output on both sides of a screen capture', { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-terminal-order-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const paneId = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'fixture', '-x', '100', '-y', '35', '/bin/sh');
  const pane = (await local.panes()).find((entry) => entry.pane === paneId);
  const opened = await local.watchOpen(pane.key, false, true);
  await local.watchResize(opened.watch, 40, 20);
  const watch = local.watches.get(opened.watch);
  const capture = local.controlCapture.bind(local);
  let inserted = false;
  local.controlCapture = async (...args) => {
    if (inserted) return capture(...args);
    inserted = true;
    await tmux('send-keys', '-t', paneId, "printf 'before-capture-unique\\n'", 'Enter');
    await t.waitFor(() => assert.ok(watch.seq > opened.seq));
    const result = await capture(...args);
    const boundary = watch.seq;
    await tmux('send-keys', '-t', paneId, "printf 'after-capture-unique\\n'", 'Enter');
    await t.waitFor(() => assert.ok(watch.seq > boundary));
    return result;
  };
  const first = await local.watchRead(opened.watch, opened.seq);
  assert.match(Buffer.from(first.data, 'base64').toString(), /before-capture-unique/);
  const snapshot = await local.watchRead(opened.watch, first.seq);
  assert.ok(snapshot.initial);
  const last = await local.watchRead(opened.watch, snapshot.seq);
  assert.match(Buffer.from(last.data, 'base64').toString(), /after-capture-unique/);
  await tmux('copy-mode', '-t', paneId);
  const originalTmux = local.tmux.bind(local);
  let cancelled = false;
  local.tmux = async (args, ...rest) => {
    if (!cancelled && args[0] === 'if-shell' && args.some((arg) => String(arg).includes('WORKBENCH_SCROLL_OK'))) {
      cancelled = true;
      await tmux('send-keys', '-t', paneId, '-X', 'cancel');
    }
    return originalTmux(args, ...rest);
  };
  await local.watchScroll(opened.watch, 'up', 1, 1, 1);
  assert.ok(cancelled, 'copy mode must exit between verification and scrolling');
  local.tmux = originalTmux;
  await local.watchInput(opened.watch, 'STILL_CONNECTED', { literal: true });
  await t.waitFor(async () => assert.match(await tmux('capture-pane', '-p', '-t', paneId), /STILL_CONNECTED/));
});


test('an unsupported real tmux is rejected before attaching', { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-old-tmux-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const old = async (...args) => (await run('/usr/bin/tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const version = await old('-V').catch(() => '');
  if (!/^tmux 2\./.test(version)) { await rm(directory, { recursive: true, force: true }); return t.skip('system tmux is not the legacy fixture'); }
  await symlink('/usr/bin/tmux', join(directory, 'tmux'));
  const local = new LocalNode({ socket });
  local.env.PATH = directory + ':' + process.env.PATH;
  t.after(async () => { local.close(); await old('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  await old('-f', '/dev/null', 'new-session', '-d', '-s', 'fixture', '-x', '100', '-y', '35', '/bin/sh');
  local.pane = async () => ({ session: 'fixture' });
  await assert.rejects(local.watchOpen('fixture', false, true), (error) => error.code === 'terminal_version_unsupported');
  assert.equal(await old('display-message', '-p', '-t', 'fixture', '#{session_attached}'), '0');
  assert.equal(await old('display-message', '-p', '-t', 'fixture', '#{window_width}x#{window_height}'), '100x35');
});

test('active tmux clients fit the pane while preserving window borders and other windows', { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-terminal-active-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const paneId = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'fixture', '-x', '100', '-y', '35', '/bin/sh');
  const window = await tmux('display-message', '-p', '-t', paneId, '#{window_id}');
  await tmux('set-option', '-w', '-t', window, 'pane-border-status', 'top');
  const other = await tmux('new-window', '-dPF', '#{window_id}', '-t', 'fixture:', '/bin/sh');
  await tmux('resize-window', '-t', other, '-x', '120', '-y', '40');
  const pane = (await local.panes()).find((entry) => entry.pane === paneId);
  assert.equal(pane.rows, 34);
  const opened = await local.watchOpen(pane.key, false, true);
  local.watches.get(opened.watch).requiresActiveSize = true;
  await local.watchResize(opened.watch, 40, 20);
  assert.equal(await tmux('display-message', '-p', '-t', paneId, '#{pane_width}x#{pane_height}|#{window_width}x#{window_height}'), '40x20|40x21');
  assert.equal(await tmux('display-message', '-p', '-t', other, '#{window_width}x#{window_height}'), '120x40');
  local.watchClose(opened.watch);
  await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', paneId, '#{window_width}x#{window_height}|#{pane_height}'), '100x35|34'));
  assert.equal(await tmux('show-options', '-wqv', '-t', window, 'window-size'), '');
  assert.equal(await tmux('display-message', '-p', '-t', other, '#{window_width}x#{window_height}'), '120x40');
  await tmux('set-option', '-w', '-t', window, 'window-size', 'manual');
  const fixed = await local.watchOpen(pane.key, false, true);
  assert.equal(fixed.panelResizable, false, 'a user-fixed window must stay fixed');
  await local.watchResize(fixed.watch, 50, 20);
  assert.equal(await tmux('display-message', '-p', '-t', window, '#{window_width}x#{window_height}'), '100x35');
  local.watchClose(fixed.watch);
});

test('terminal fitting resolves inherited session defaults and rejects an unavailable value', { timeout: 25_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-terminal-default-'));
  const socket = join(directory, 'tmux.sock');
  const run = promisify(execFile);
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 5000 })).stdout.trim();
  const local = new LocalNode({ socket });
  t.after(async () => { local.close(); await tmux('kill-server').catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const id = await tmux('-f', '/dev/null', 'new-session', '-dPF', '#{pane_id}', '-s', 'inherited', '-x', '100', '-y', '35', '/bin/sh');
  await tmux('set-option', '-g', 'default-size', '137x44');
  await tmux('set-option', '-u', '-t', 'inherited', 'default-size');
  assert.equal(await tmux('show-options', '-v', '-t', 'inherited', 'default-size'), '');
  assert.equal(await tmux('display-message', '-p', '-t', 'inherited', '#{default-size}'), '137x44');
  await tmux('new-session', '-d', '-s', 'other', '-x', '111', '-y', '37', '/bin/sh');
  const pane = (await local.panes()).find((entry) => entry.pane === id);
  const other = await tmux('display-message', '-p', '-t', 'other', '#{window_width}x#{window_height}');
  const opened = await local.watchOpen(pane.key, false, true);
  await local.watchResize(opened.watch, 40, 20);
  assert.equal(await tmux('display-message', '-p', '-t', id, '#{pane_width}x#{pane_height}'), '40x20');
  assert.equal(await tmux('display-message', '-p', '-t', 'other', '#{window_width}x#{window_height}'), other);
  const created = await tmux('new-window', '-dPF', '#{window_id}', '-t', 'inherited:', '/bin/sh');
  assert.equal(await tmux('display-message', '-p', '-t', created, '#{window_width}x#{window_height}'), '137x44');
  local.watchClose(opened.watch);
  await t.waitFor(async () => assert.equal(await tmux('display-message', '-p', '-t', id, '#{window_width}x#{window_height}'), '100x35'));
  const again = await local.watchOpen(pane.key, false, true);
  const call = local.tmux.bind(local);
  for (const invalid of ['', '80x']) {
    local.tmux = (args, ...rest) => args[0] === 'display-message' && args.at(-1) === '#{default-size}' ? Promise.resolve(invalid) : call(args, ...rest);
    await assert.rejects(local.watchResize(again.watch, 40, 20), /default size could not be verified/);
    assert.equal(await tmux('display-message', '-p', '-t', id, '#{window_width}x#{window_height}'), '100x35');
  }
  local.watchClose(again.watch);
});
