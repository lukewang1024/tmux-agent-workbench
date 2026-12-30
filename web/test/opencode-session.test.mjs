import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { activeOpenCodeSessions, archiveOpenCodeBinding, archivedOpenCodeSource, openCodeSessionAdapter, openCodeSettings, readOpenCodeHistory, readOpenCodeImage } from '../opencode-session.mjs';

const run = promisify(execFile);
const sqlite = await import('node:sqlite').catch(() => null);
const canBind = process.platform === 'linux' && sqlite && spawnSync('tmux', ['-V']).status === 0;
const session = 'ses_dc3575a89ffeAAAAAAAAAAAAAA';
const sibling = 'ses_dc3575a89ffeBBBBBBBBBBBBBB';
const child = 'ses_dc3575a89ffeCCCCCCCCCCCCCC';
const time = 1796314015139;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=';
const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const data = (mime, content) => ({ type: 'file', mime, url: 'data:' + mime + ';base64,' + content });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'wb-opencode-'));
  const socket = join(root, 'tmux.sock');
  const tmux = async (...args) => (await run('tmux', ['-S', socket, ...args], { timeout: 3000 })).stdout.trim();
  const dbFile = join(root, 'native.db');
  const db = new sqlite.DatabaseSync(dbFile);
  t.after(async () => {
    db.close();
    await tmux('kill-server').catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, version TEXT, revert TEXT, directory TEXT, parent_id TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);
    CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, data TEXT);
  `);
  const insertSession = db.prepare("INSERT INTO session VALUES (?, ?, '1.19.6', NULL, ?, ?)");
  insertSession.run(session, 'Original session', root, null);
  insertSession.run(sibling, 'Other session in the same workspace', root, null);
  insertSession.run(child, 'Background child session', root, session);
  const insertMessage = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
  const insertPart = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)');
  const message = (id, owner, timestamp, role, parts, extra) => {
    insertMessage.run(id, owner, timestamp, JSON.stringify({ role, ...extra }));
    for (const [suffix, part] of parts) insertPart.run(id + '_' + suffix, owner, id, JSON.stringify(part));
  };

  await mkdir(join(root, 'tracker'));
  const program = join(root, 'opencode');
  const script = join(root, 'terminal.mjs');
  const ready = join(root, 'ready');
  await symlink(process.execPath, program);
  await writeFile(script, `
    import { openSync, writeFileSync } from 'node:fs';
    openSync(process.env.OPENCODE_DB, 'r');
    writeFileSync(process.env.TEST_OPENCODE_READY, JSON.stringify({ pid: process.pid, pane: process.env.TMUX_PANE }));
    setInterval(() => {}, 1000);
  `);
  await tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'fixture', '-c', root,
    '-e', 'OPENCODE_DB=' + dbFile, '-e', 'TEST_OPENCODE_READY=' + ready,
    '-e', 'TMUX_ASSISTANT_RESURRECT_DIR=' + join(root, 'tracker'), program, script);
  let identity;
  for (let i = 0; !identity && i < 100; i++) {
    identity = await readFile(ready, 'utf8').then(JSON.parse).catch(() => null);
    if (!identity) await delay(20);
  }
  assert.ok(identity, 'the isolated pane started');
  const { pid, pane } = identity;
  const { stdout } = await run('/bin/ps', ['-o', 'lstart=', '-p', String(pid)],
    { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
  const agent = { kind: 'opencode', instance_id: 'fixture', target: { pane_id: pane }, hook_session_id: session,
    process: { pid, executable: await realpath(program), started_at_ticks: Date.parse(stdout.trim() + ' UTC') / 1000 } };
  const tracker = join(root, 'tracker', 'opencode-' + pid + '.json');
  const track = (id, reportedPane = pane) => writeFile(tracker, JSON.stringify({
    tool: 'opencode', pid, session_id: id, env: { tmux_pane: reportedPane },
  }));
  const title = (text) => tmux('select-pane', '-t', pane, '-T', 'OC | ' + text);
  const active = (entry = agent) => activeOpenCodeSessions([entry], { socket });
  await track(session);
  await title('Original session');
  return { db, agent, socket, tracker, track, title, active, message };
}

test('binds the exact foreground OpenCode session and rejects stale or ambiguous evidence', { skip: !canBind }, async (t) => {
  const { db, agent, socket, tracker, track, title, active, message } = await fixture(t);
  message('msg_AA', session, time, 'user', [['1', { type: 'text', text: 'Original prompt' }]]);
  message('msg_BB', sibling, time + 1, 'user', [['1', { type: 'text', text: 'Other prompt' }]]);
  const old = (await active()).get(agent.instance_id);
  assert.deepEqual(old, { id: session, format: 'opencode' });
  const adapterSource = await openCodeSessionAdapter.discover(agent, { TMUX_AGENT_WORKBENCH_TMUX_SOCKET: socket });
  assert.deepEqual(adapterSource, old);
  assert.equal((await openCodeSessionAdapter.history.page(adapterSource)).messages[0].text, 'Original prompt');
  await assert.rejects(readOpenCodeHistory({ ...old }), { status: 409 });
  assert.equal((await active({ ...agent, process: { ...agent.process, started_at_ticks: 1 } })).size, 0);
  assert.equal(await openCodeSessionAdapter.discover(agent, { TMUX_AGENT_WORKBENCH_TMUX_SOCKET: socket + '.different' }), null);

  await track(child);
  assert.equal((await active()).get(agent.instance_id)?.id, session);
  await title('Other session in the same workspace');
  assert.equal((await active()).size, 0);
  await assert.rejects(readOpenCodeHistory(old), { status: 409 });

  await track(sibling, '%12345');
  assert.equal((await active()).size, 0);
  await track(sibling);
  await utimes(tracker, 1, 1);
  assert.equal((await active()).size, 0);
  await track(sibling);
  const current = (await active()).get(agent.instance_id);
  assert.equal(current?.id, sibling);
  assert.equal((await readOpenCodeHistory(current)).messages[0].text, 'Other prompt');

  const repeated = 'Two different sessions with matching terminal title prefix';
  db.prepare('UPDATE session SET title = ? WHERE id = ?').run(repeated + ' A', sibling);
  db.prepare('UPDATE session SET title = ? WHERE id = ?').run(repeated + ' B', child);
  await title(repeated.slice(0, 37) + '…');
  assert.equal((await active()).size, 0);
  await assert.rejects(readOpenCodeHistory(current), { status: 409 });
});

test('paginates in chronological order and serves validated attachments in native part order', { skip: !canBind }, async (t) => {
  const { db, agent, active, message } = await fixture(t);
  const text = (line) => ({ type: 'text', text: line });
  message('msg_00B', session, time, 'assistant', [['1', text('Same timestamp, second')]]);
  message('msg_00A', session, time, 'user', [
    ['70', data('image/png', png)], ['20', text('[Image 1] [Image 2] First caption')], ['60', data('image/png', gif)],
    ['30', data('image/gif', gif)], ['50', { ...text('Synthetic text'), synthetic: true }],
    ['40', text('Second caption')], ['80', { type: 'file', mime: 'image/png', url: 'file:///tmp/example.png' }],
  ]);
  message('msg_00C', session, time + 1, 'assistant', [['1', { type: 'reasoning', text: 'Hidden reasoning' }]]);
  for (let i = 44; i >= 5; i--) message('msg_' + i, session, time + i, 'user', [['1', text('Prompt ' + i)]]);
  message('msg_foreign', sibling, time + 1, 'user', [['1', data('image/png', png)]]);
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('foreign_part', sibling, 'msg_00A', JSON.stringify(data('image/png', png)));

  const source = (await active()).get(agent.instance_id);
  const latest = await readOpenCodeHistory(source);
  assert.equal(latest.messages.length, 35);
  assert.equal(latest.messages.at(-1).text, 'Prompt 44');
  const earlier = await readOpenCodeHistory(source, latest.before);
  assert.equal(earlier.before, null);
  const all = [...earlier.messages, ...latest.messages];
  assert.equal(all.length, 42);
  assert.ok(all.every((reading, i) => !i || reading.id > all[i - 1].id));
  const [first, second] = all;
  assert.equal(first.text, 'First caption\nSecond caption');
  assert.equal(first.timestamp, first.time);
  assert.equal(second.text, 'Same timestamp, second');
  assert.equal(first.images, 2);
  assert.deepEqual(await readOpenCodeImage(source, first.id, 0), { mime: 'image/gif', content: gif });
  assert.deepEqual(await readOpenCodeImage(source, first.id, 1), { mime: 'image/png', content: png });
  await assert.rejects(readOpenCodeImage(source, first.id, 2), { status: 404 });
  await assert.rejects(readOpenCodeImage(source, first.id + 2048, 0), { status: 404 });

  db.prepare('UPDATE session SET revert = ? WHERE id = ?').run(JSON.stringify({ messageID: 'msg_00B' }), session);
  assert.deepEqual((await readOpenCodeHistory(source)).messages, [first]);
  await assert.rejects(readOpenCodeImage(source, second.id, 0), { status: 404 });
});

test('reads OpenCode tools and their text results from the selected session only', { skip: !canBind }, async (t) => {
  const { agent, active, message, title, track } = await fixture(t);
  const part = (tool, state) => ({ type: 'tool', tool, state });
  message('msg_tools', session, time, 'assistant', [
    ['1', part('read', { status: 'completed', input: { filePath: 'example.txt' }, output: 'fixture text', time: { start: 10, end: 20 } })],
    ['2', part('grep', { status: 'error', input: { pattern: 'fixture' }, error: 'fixture error' })],
    ['3', part('bash', { status: 'running', input: { command: 'pwd' } })],
  ]);
  message('msg_other', sibling, time, 'assistant', [['1', part('read', { status: 'completed', output: 'other session' })]]);
  const source = (await active()).get(agent.instance_id);
  const { messages: [row] } = await readOpenCodeHistory(source);
  assert.equal(row.text, '');
  assert.deepEqual(row.tools.map(({ id, name, state, resultOffset }) => [id, name, state, resultOffset]), [
    [1, 'read', 'finished', row.id], [2, 'grep', 'failed', row.id], [3, 'bash', 'running', undefined],
  ]);
  const result = (call) => openCodeSessionAdapter.history.toolResult(source, call, row.id);
  assert.equal((await result(1)).output, 'fixture text');
  const failed = await result(2);
  assert.equal(failed.output, 'fixture error');
  assert.equal(failed.failed, true);
  await assert.rejects(result(3), { status: 404 });
  await track(sibling);
  await title('Other session in the same workspace');
  await assert.rejects(result(1), { status: 404 });
});

test('OpenCode partial text uses the final message cursor and requires a live-history request', { skip: !canBind }, async (t) => {
  const { db, agent, active, message } = await fixture(t);
  message('msg_stream', session, time, 'assistant', [['1', { type: 'text', text: 'First chunk' }]], { time: { created: time } });
  const source = (await active()).get(agent.instance_id);
  const read = (options) => readOpenCodeHistory(source, undefined, options).then(({ messages: [row] }) => row);
  const partial = await read({ includeLive: true });
  assert.equal(partial.streaming, true);
  assert.equal((await read()).streaming, undefined);
  db.prepare('UPDATE part SET data = ? WHERE session_id = ? AND message_id = ?')
    .run(JSON.stringify({ type: 'text', text: 'Full answer' }), session, 'msg_stream');
  db.prepare('UPDATE message SET data = ? WHERE session_id = ? AND id = ?')
    .run(JSON.stringify({ role: 'assistant', time: { created: time, completed: time + 3 } }), session, 'msg_stream');
  const completed = await read({ includeLive: true });
  assert.equal(completed.id, partial.id);
  assert.equal(completed.text, 'Full answer');
  assert.equal(completed.streaming, undefined);
});

test('reads the actual composer model, variant and TUI auto-approval without advertising writes or speed', async () => {
  const screen = (footer) => ({ text: [
    '  ┃  Ask anything…', '  ┃', '  ┃  ' + footer, '  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀', '     tab agents  ctrl+p commands',
  ].join('\n') });
  const readonly = { modelWritable: false, permissionWritable: false, speedModes: [] };
  assert.deepEqual(await openCodeSettings(null, screen('Build · DeepSeek-V4.1-Flash Trae Bridge')), {
    ...readonly, model: 'DeepSeek-V4.1-Flash Trae Bridge', label: 'DeepSeek-V4.1-Flash Trae Bridge', effort: null,
    permission: { id: 'Configured permissions', mode: 'configured' },
  });
  assert.deepEqual(await openCodeSettings(null, screen('Build \x1b[2mauto\x1b[0m · First Fixture Fixture · low')), {
    ...readonly, model: 'First Fixture Fixture', label: 'First Fixture Fixture', effort: 'low',
    permission: { id: 'Auto-approve', mode: 'auto', labelKey: 'permission_autoShort' },
  });
  assert.equal(openCodeSessionAdapter.readStatus(screen('Build · Workbench fixture Fixture                       master')).label,
    'Workbench fixture Fixture');
  assert.equal(openCodeSessionAdapter.readStatus(screen('Build · First Fixture Fixture · low                 master')).effort, 'low');
  assert.deepEqual(await openCodeSettings(null, { text: 'Build auto · model · fast' }), readonly);
  assert.deepEqual(openCodeSessionAdapter.readStatus(screen('Build · First Fixture Fixture')).speedModes, []);
});

test('confirms native OpenCode image badges in the active bracketed composer', () => {
  const badge = (index) => '\x1b[1m\x1b[38;2;10;10;10m\x1b[48;2;245;167;66m[Image ' + index + ']\x1b[0m';
  const screen = (draft, cursor = 1) => ({ cursor, x: 25, cols: 100, bracketed: true, text: [
    '  ┃', '  ┃  ' + draft, '  ┃', '  ┃  Build · Fixture Vision Fixture', '  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
  ].join('\n') });
  const images = badge(1) + ' ' + badge(2);
  assert.equal(openCodeSessionAdapter.imageCount(screen(images)), 2);
  assert.equal(openCodeSessionAdapter.imageCount(screen(badge(1))), 1);
  assert.equal(openCodeSessionAdapter.imageCount(screen('[Image 1] [Image 2]')), null);
  assert.equal(openCodeSessionAdapter.imageCount(screen(images + ' Other draft text')), null);
  assert.equal(openCodeSessionAdapter.imageCount(screen(badge(2))), null);
  assert.equal(openCodeSessionAdapter.imageCount(screen(images, 4)), null);
  assert.equal(openCodeSessionAdapter.imageCount({ ...screen(images), bracketed: false }), null);
});


test('ended OpenCode history reopens only the database and session previously bound to its live terminal', { skip: !canBind }, async (t) => {
  const { agent, socket, active, message } = await fixture(t);
  message('msg_AA', session, time, 'user', [['1', { type: 'text', text: 'Original prompt' }]]);
  message('msg_BB', sibling, time + 1, 'user', [['1', { type: 'text', text: 'Different thread' }]]);
  const live = (await active()).get(agent.instance_id);
  const binding = archiveOpenCodeBinding(live);
  assert.equal(binding.id, session);
  assert.equal(archivedOpenCodeSource(binding, sibling), null);
  await run('tmux', ['-S', socket, 'kill-server']);
  await assert.rejects(readOpenCodeHistory(live), { status: 409 });
  const archived = archivedOpenCodeSource(binding, session);
  assert.deepEqual((await readOpenCodeHistory(archived)).messages.map(({ text }) => text), ['Original prompt']);
  const moved = binding.filename + '.moved';
  await rename(binding.filename, moved);
  await symlink(moved, binding.filename);
  await assert.rejects(readOpenCodeHistory(archived), { status: 409 });
});
