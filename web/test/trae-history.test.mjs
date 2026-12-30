import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { nodeReplyLimit } from '../connector.mjs';
import { Auth } from '../auth.mjs';
import { traexFirstPromptReceipt } from '../executor-readback.mjs';
import { activeTraeRollouts, History } from '../history.mjs';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';
import { LocalNode } from '../tmux.mjs';

const sqlite = await import('node:sqlite').catch(() => null);
const playwright = process.platform === 'linux' && await import('playwright').catch(() => null);
const thread = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
const sibling = 'd5a27de3-936f-446e-9de1-797eaa1cfc00';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=';
const text = (value) => ({ type: 'text', text: value });

function createItems(store) {
  store.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE thread_items (
      thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL,
      rollout_ordinal INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, item_json TEXT NOT NULL,
      started_at_ms INTEGER, completed_at_ms INTEGER, updated_at_ordinal INTEGER NOT NULL DEFAULT 0,
      item_type TEXT NOT NULL DEFAULT '', PRIMARY KEY (thread_id, turn_id, item_id)
    );
    CREATE UNIQUE INDEX idx_thread_items_page ON thread_items(thread_id, rollout_ordinal);
  `);
}

function createProjection(store, ordinal, offset, headerOffset) {
  store.exec(`
    CREATE TABLE thread_history_projection_state (
      thread_id TEXT PRIMARY KEY, next_rollout_ordinal INTEGER, next_rollout_byte_offset INTEGER,
      canonical_projection_version INTEGER
    );
    CREATE TABLE thread_turns (
      thread_id TEXT, rollout_thread_id TEXT, rollout_raw_ordinal INTEGER, rollout_byte_offset INTEGER,
      rollout_end_thread_id TEXT, rollout_end_ordinal INTEGER, rollout_end_byte_offset INTEGER,
      turn_id TEXT, rollout_ordinal INTEGER, status TEXT
    );
  `);
  store.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?, ?, 3)').run(thread, ordinal, offset);
  store.prepare('INSERT INTO thread_turns (thread_id, rollout_thread_id, rollout_raw_ordinal, rollout_byte_offset, rollout_end_thread_id, rollout_end_ordinal, rollout_end_byte_offset) VALUES (?, ?, 1, ?, ?, ?, ?)').run(thread, thread, headerOffset, thread, ordinal - 1, offset);
}

async function fixture(t, cliVersion, { heldDatabase = true, writerLock = false, customProfile = false } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'wb-trae-canonical-')));
  const sessions = join(directory, 'sessions', '2026', '12', '10');
  await mkdir(sessions, { recursive: true });
  const rollout = join(sessions, `rollout-fixture-${thread}.jsonl`);
  const database = join(directory, 'thread_history_1.sqlite');
  const otherDatabase = join(directory, 'other', 'thread_history_1.sqlite');
  await mkdir(join(directory, 'other'));
  const db = new sqlite.DatabaseSync(database);
  const unboundDb = new sqlite.DatabaseSync(otherDatabase);
  createItems(db);
  createItems(unboundDb);
  const user = (id, value) => ({ type: 'userMessage', id, content: [text(value)], sourceContentKinds: ['user.text'] });
  const agent = (id, value) => ({ type: 'agentMessage', id, text: value, phase: 'commentary' });
  function insert(store, id, ordinal, item, itemType = item.type, turn = 'turn') {
    store.prepare(`INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal,
      created_at_ms, item_json, item_type) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, turn, item.id, ordinal,
      1796906221684 + ordinal, JSON.stringify(item), itemType);
  }
  insert(db, thread, 1, {
    ...user('user', 'Original prompt'),
    content: [
      text('Original prompt'), text('Generated skill contents'), text('Generated host context'),
      { type: 'image', url: 'data:image/png;base64,' + png },
      { type: 'localImage', path: '/private/path' },
    ],
    sourceContentKinds: ['user.text', 'skills.selected_skill_instructions', 'host.context', 'user.image', 'user.image'],
  });
  insert(db, thread, 2, agent('assistant', 'Original answer'));
  insert(db, thread, 3, { type: 'reasoning', id: 'reasoning', text: 'Private reasoning' });
  insert(db, thread, 4, { ...user('host', 'Generated context'), sourceContentKinds: ['host.context'] });
  insert(db, thread, 5, { ...user('mislabeled', 'Mislabeled input'), type: 'functionCallOutput' }, 'userMessage');
  insert(db, thread, 6, { ...user('misaligned', 'Misaligned provenance'), sourceContentKinds: ['host.context', 'user.text'] });
  insert(db, sibling, 1, user('user', 'Different thread in the same database'));
  insert(unboundDb, thread, 1, user('user', 'Same thread ID in an unheld database'));

  const records = [
    { type: 'session_meta', payload: { id: thread, session_id: thread, source: 'cli', thread_source: 'user',
      cli_version: cliVersion, history_mode: 'paginated', history_format: 'canonical_v1' } },
    { type: 'history_mutation', payload: { items: [{ type: 'message', role: 'user', text: 'Raw model context' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Original answer' }] } },
    { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: thread, thread_settings: {
      model: 'DeepSeek-V4-Pro', reasoning_effort: 'low', approval_policy: 'never', permission_profile: { type: 'disabled' },
    } } },
    { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: sibling, thread_settings: { model: 'wrong' } } },
  ];
  const lines = records.map((row) => JSON.stringify(row) + '\n');
  const contents = lines.join('');
  const offset = Buffer.byteLength(contents);
  const headerOffset = Buffer.byteLength(lines[0]);
  createProjection(db, lines.length, offset, headerOffset);
  await writeFile(rollout, contents);
  const env = { ...process.env, TRAECLI_HOME: customProfile ? join(directory, 'connector-default') : directory };
  const stdio = ['pipe', 'pipe', 'inherit'];
  const lock = join(directory, 'thread-writer-locks', thread + '.lock');
  if (writerLock) await mkdir(join(directory, 'thread-writer-locks'));
  const child = writerLock ? spawn('python3', ['-u', '-c', `
import fcntl
import sys
rollout = open(sys.argv[1], 'rb')
database = open(sys.argv[2], 'rb')
writer = open(sys.argv[3], 'wb')
fcntl.flock(writer, fcntl.LOCK_EX)
print('ready')
for line in sys.stdin:
    if line.strip() == 'close-db':
        database.close()
    elif line.strip() == 'unlock':
        fcntl.flock(writer, fcntl.LOCK_UN)
    elif line.strip() == 'share':
        fcntl.flock(writer, fcntl.LOCK_SH)
    elif line.strip() == 'lock':
        fcntl.flock(writer, fcntl.LOCK_EX)
    print('done')
`, rollout, database, lock], { env, stdio }) : spawn(process.execPath, ['-e', `
    for (const name of process.argv.slice(1)) require('node:fs').openSync(name, 'r');
    console.log('ready'); setInterval(() => {}, 1000);
  `, rollout, heldDatabase ? database : otherDatabase], { env, stdio });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    db.close();
    unboundDb.close();
    await rm(directory, { recursive: true, force: true });
  });
  await once(child.stdout, 'data');
  const processIdentity = { pid: child.pid };
  if (process.platform === 'darwin') {
    const start = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim();
    processIdentity.started_at_ticks = Date.parse(start + ' UTC') / 1000;
  } else {
    const stat = await readFile('/proc/' + child.pid + '/stat', 'utf8');
    const start = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
    Object.assign(processIdentity, { started_at_ticks: start, proc_start_ticks: start });
  }
  const pane = { pane: '%9', key: '1.2.9.4' };
  const session = { instance_id: 'trae', kind: 'trae', display_state: 'idle',
    target: { pane_id: pane.pane }, hook_session_id: thread,
    process: processIdentity };
  const node = new LocalNode({ core: '/bin/false' });
  node.history = new History(join(directory, 'codex'), join(directory, 'history-images'));
  node.historySourcesPath = join(directory, 'history-sources.json');
  node.snapshot = async () => ({ agents: [session], sessions: [] });
  node.panes = async () => [pane];
  node.tmux = async () => '';
  t.after(() => node.close());
  const command = async (value) => {
    const reply = once(child.stdout, 'data');
    child.stdin.write(value + '\n');
    assert.equal((await reply)[0].toString().trim(), 'done');
  };
  const stop = async () => {
    child.kill();
    await closed;
  };
  return { directory, node, session, pane, rollout, database, lock, command, stop, user, agent, offset,
    duplicateProjection: (store) => createProjection(store, lines.length, offset, headerOffset),
    setOffset: (cursor) => db.prepare('UPDATE thread_history_projection_state SET next_rollout_byte_offset = ?').run(cursor),
    setStream: (start, end) => db.prepare('UPDATE thread_turns SET rollout_thread_id = ?, rollout_end_thread_id = ?').run(start, end),
    add: (ordinal, item, turn) => insert(db, thread, ordinal, item, item.type, turn),
    addSibling: (ordinal, item) => insert(db, sibling, ordinal, item),
    update: (ordinal, item) => db.prepare(`UPDATE thread_items SET item_json = ?, updated_at_ordinal = ?
      WHERE thread_id = ? AND rollout_ordinal = ?`).run(JSON.stringify(item), ordinal + 1000, thread, ordinal),
  };
}

test('TraeX 0.225 confirms the exact first user prompt only in the active native thread', {
  skip: process.platform !== 'linux' || !sqlite,
}, async (t) => {
  const { session, user, update, add, addSibling, stop } = await fixture(t, '0.225.0');
  const original = '[Workbench message] {"version":1}\nContinue with the isolated task.';
  update(1, {
    ...user('user', original),
    content: [text('Generated context'), text(original)],
    sourceContentKinds: ['host.context', 'user.text'],
  });
  addSibling(8, user('other', 'Sibling prompt'));
  const confirm = (text, id = thread, process = session.process) => traexFirstPromptReceipt(process, id, text);
  assert.deepEqual(await confirm(original.replace('\n', '\r\n')), { thread, ordinal: 1 });
  assert.equal(await confirm(original.split('\n')[1]), null);
  assert.equal(await confirm('Generated context'), null);
  assert.equal(await confirm('Sibling prompt', sibling), null);
  assert.equal(await confirm(original, thread, { ...session.process,
    proc_start_ticks: session.process.proc_start_ticks + 1 }), null);
  update(4, user('host', original));
  assert.equal(await confirm(original), null);
  update(4, user('host', 'A later user prompt'));
  assert.equal(await confirm('A later user prompt'), null);
  await stop();
  assert.equal(await confirm(original), null);
});

test('Trae canonical history reports the bound turn and advances when interrupted', {
  skip: !sqlite || !['linux', 'darwin'].includes(process.platform),
}, async (t) => {
  const { node, session, database } = await fixture(t, '0.221.0');
  const page = () => node.transcript(session.instance_id, null, thread);
  assert.equal((await page()).turn, undefined);
  const db = new sqlite.DatabaseSync(database);
  t.after(() => db.close());
  const id = 'f7a27de3-936f-446e-9de1-797eaa1cfc00';
  db.prepare('INSERT INTO thread_turns (thread_id, turn_id, rollout_ordinal, status) VALUES (?, ?, ?, ?)').run(thread, id, 1, 'inProgress');
  db.prepare('INSERT INTO thread_turns (thread_id, turn_id, rollout_ordinal, status) VALUES (?, ?, ?, ?)').run(sibling, sibling, 12, 'inProgress');
  const running = (await page()).turn;
  assert.deepEqual(running, { id, state: 'running', offset: 2 });
  db.prepare('UPDATE thread_turns SET status = ? WHERE turn_id = ?').run('interrupted', id);
  assert.deepEqual((await page()).turn, { id, state: 'stopped', offset: running.offset + 1 });
});

test('Trae canonical image history reuses only the Workbench receipt for the exact sent paths', {
  skip: process.platform !== 'linux' || !sqlite,
}, async (t) => {
  const { directory, node, session, rollout, add } = await fixture(t, '0.221.0');
  const localPath = join(directory, 'sent.png');
  const sentAt = Date.parse((await node.transcript(session.instance_id, null, thread)).messages[0].time);
  const native = (id, path, caption, provenance = 'user.image') => ({
    id, type: 'userMessage', content: [{ type: 'localImage', path }, text('[Image #1] ' + caption)],
    sourceContentKinds: ['user.image', 'user.image', provenance, 'user.text'],
  });
  await node.history.rememberImagePrompt(thread, rollout, 8, 'Workbench caption', [{ bytes: Buffer.from(png, 'base64') }],
    sentAt, [localPath]);
  add(8, native('accepted', localPath, 'Workbench caption'));
  add(9, native('foreign-path', join(directory, 'elsewhere.png'), 'Workbench caption'));
  add(10, native('private-context', localPath, 'private generated context', 'host.context'));
  node.history = new History(join(directory, 'codex'), join(directory, 'history-images'));
  const messages = (await node.transcript(session.instance_id, null, thread)).messages;
  assert.deepEqual(messages.slice(-2).map(({ id, images, imageFallback }) => [id, images, imageFallback]),
    [[9, 1, undefined], [10, 1, true]]);
  const image = { agent: session.instance_id, thread, message: 9, index: 0 };
  assert.deepEqual(await node.transcriptImage(image), { mime: 'image/png', content: png });
  await assert.rejects(node.transcriptImage({ ...image, message: 10 }), { status: 404 });
  await assert.rejects(node.transcriptImage({ ...image, thread: sibling }), { status: 404 });
});

for (const cliVersion of ['0.211.1', '0.221.0']) {
  test(`Trae ${cliVersion} canonical history reads the live projection and keeps stable pages after a new prompt`, {
    skip: process.platform !== 'linux' || !sqlite,
  }, async (t) => {
    const { node, session, pane, database, add, user, agent } = await fixture(t, cliVersion);
    const read = (before) => node.transcript(session.instance_id, before, thread);
    const [entry] = (await node.catalog(true)).agents;
    assert.equal(entry.thread, thread);
    assert.equal(entry.conversation, 'terminal');
    node.agentScreen = async () => ({ text: 'Native menu', cursor: 0, x: 0 });
    node.traeConversationModels = async () => [];
    const settings = await node.settings({ agent: entry.id, thread, pane: pane.key, summary: true });
    assert.equal(settings.model, 'DeepSeek-V4-Pro');
    assert.equal(settings.effort, 'low');
    assert.equal(settings.permission.id, 'full-access');
    assert.equal(settings.inputReady, false);
    const old = await read();
    assert.deepEqual(old.messages.map(({ role, text }) => [role, text]),
      [['user', 'Original prompt'], ['assistant', 'Original answer']]);
    assert.equal(old.messages[0].images, 2);
    assert.equal(old.messages[0].imageFallback, true);
    const image = { agent: entry.id, thread, message: old.messages[0].id, index: 0 };
    assert.deepEqual(await node.transcriptImage(image), { mime: 'image/png', content: png });
    await assert.rejects(node.transcriptImage({ ...image, thread: sibling }), { status: 404 });
    await assert.rejects(node.transcriptImage({ ...image, index: 1 }), { status: 404 });
    await assert.rejects(node.transcript(entry.id, null, sibling), { status: 409 });

    for (let ordinal = 7; ordinal < 42; ordinal++) add(ordinal, agent('message_' + ordinal, 'Same visible text'));
    const page = await read();
    const earlier = await read(page.before);
    assert.equal(page.messages.length, 35);
    assert.deepEqual(earlier, old);
    assert.ok(earlier.messages.at(-1).id < page.messages[0].id);
    assert.deepEqual(await read(), page);

    node.agentScreen = async () => ({ text: '────────\n❯\n────────\nDeepSeek · Context 100% left', cursor: 1, x: 2 });
    node.paste = async (target, bytes, { check, submit }) => {
      assert.equal(target, pane);
      assert.equal(submit, true);
      await check();
      add(42, user('new_prompt', bytes.toString()));
      add(43, agent('new_answer', 'New answer'));
    };
    const receipt = await node.sendPrompt(entry.id, thread, 'New prompt', pane.key);
    const refreshed = await read();
    assert.equal(refreshed.messages.at(-2).id, receipt.after);
    assert.deepEqual(refreshed.messages.slice(-2).map(({ text }) => text), ['New prompt', 'New answer']);
    assert.equal(refreshed.messages.filter(({ text }) => text === 'New prompt').length, 1);

    const source = (await activeTraeRollouts([session])).get(entry.id);
    await assert.rejects(node.history.page(sibling, undefined, source), { status: 409 });
    await assert.rejects(node.history.page(thread, undefined, { filename: source.filename, format: 'trae' }), { status: 409 });
    assert.equal((await activeTraeRollouts([{ ...session, hook_session_id: sibling }])).size, 0);
    assert.equal((await activeTraeRollouts([{ ...session, process: {
      ...session.process, proc_start_ticks: session.process.proc_start_ticks + 1,
    } }])).size, 0);
    await rename(database, database + '.replaced');
    await writeFile(database, 'replacement');
    await assert.rejects(node.history.page(thread, undefined, source), { status: 409 });
    assert.equal(await node.history.latestTraeSettings(source), null);
  });

  test(`Trae ${cliVersion} groups native tool calls, reads details and retains the same groups while paging`, {
    skip: process.platform !== 'linux' || !sqlite,
  }, async (t) => {
    const { node, session, add, addSibling, update, user, agent, database } = await fixture(t, cliVersion);
    const read = (before) => node.transcript(session.instance_id, before, thread);
    const detail = (call, result = call, selectedThread = thread) =>
      node.transcriptToolResult({ agent: session.instance_id, thread: selectedThread, call, result });
    const running = { type: 'commandExecution', id: 'running', source: 'unifiedExecStartup',
      command: 'printf "ready\\n"', status: 'inProgress', aggregatedOutput: null, exitCode: null,
      ...(cliVersion === '0.221.0' && { description: 'A summary that is different from the command' }) };
    add(10, user('tool-prompt', 'Use a tool'), 'tool-turn');
    add(11, running, 'tool-turn');
    const started = await read();
    assert.deepEqual(started.messages.at(-1).tools.map(({ id, name, state }) => [id, name, state]),
      [[12, 'Bash', 'running']]);
    assert.deepEqual(await detail(12), { invocation: running.command });

    update(11, { ...running, status: 'completed', aggregatedOutput: 'ready\n', exitCode: 0, durationMs: 57 });
    add(12, { type: 'commandExecution', id: 'failed', source: 'unifiedExecStartup', command: 'exit 7', status: 'failed',
      aggregatedOutput: null, rawOutput: { aggregated_output: 'failed\n', exit_code: 7 } }, 'tool-turn');
    add(13, agent('continuation', 'After the shell commands'), 'tool-turn');
    add(14, { type: 'mcpToolCall', id: 'mcp', tool: 'lookup', status: 'completed',
      result: { content: [{ type: 'text', text: 'recorded' }] } }, 'tool-turn');
    add(15, { type: 'commandExecution', id: 'denied', command: 'exit 9', status: 'declined' }, 'tool-turn');
    add(16, { type: 'commandExecution', id: 'human', source: 'userShell', command: 'owner command' }, 'tool-turn');
    add(17, { type: 'commandExecution', id: 'skill', source: 'agent', command: "'Skill(example)'", status: 'completed' }, 'tool-turn');
    addSibling(99, { type: 'commandExecution', id: 'foreign', command: 'foreign command', status: 'completed' });
    const complete = await read();
    assert.deepEqual(complete.messages.slice(-2).map(({ id, tools }) =>
      [id, tools.map(({ id, name, state }) => [id, name, state])]), [
      [12, [[12, 'Bash', 'finished'], [13, 'Bash', 'failed']]],
      [14, [[15, 'lookup', 'finished'], [16, 'commandExecution', 'declined'], [18, 'Skill', 'finished']]],
    ]);
    assert.ok(complete.messages.at(-2).tools[0].resultRevision > started.messages.at(-1).tools[0].resultRevision);
    assert.deepEqual(await detail(12), { invocation: running.command, exitCode: 0, output: 'ready\n' });
    assert.deepEqual(await detail(13), { invocation: 'exit 7', exitCode: 7, output: 'failed\n' });
    assert.deepEqual(await detail(15), { output: 'recorded' });
    assert.deepEqual(await detail(16), { invocation: 'exit 9' });
    await assert.rejects(detail(12, 13), { status: 404 });
    await assert.rejects(detail(12, 12, sibling), { status: 404 });
    await assert.rejects(detail(14), { status: 404 });
    await assert.rejects(detail(17), { status: 404 });
    await assert.rejects(detail(100), { status: 404 });

    for (let ordinal = 18; ordinal < 52; ordinal++) add(ordinal, agent('newer_' + ordinal, 'Later message'), 'later-turn');
    const current = await read();
    const older = await read(current.before);
    assert.equal(current.messages.length, 35);
    assert.deepEqual(current.messages[0], complete.messages.at(-1));
    assert.deepEqual(older.messages, complete.messages.slice(0, -1));
    assert.deepEqual(await read(), current);
    assert.deepEqual(await detail(13), { invocation: 'exit 7', exitCode: 7, output: 'failed\n' });
    const source = (await activeTraeRollouts([session])).get(session.instance_id);
    await rename(database, database + '.replaced');
    await assert.rejects(node.history.toolResult(thread, 12, 12, source.filename, source.format, source.binding), { status: 404 });
  });
}

test('Trae canonical history rejects a matching database that its process does not hold', {
  skip: process.platform !== 'linux' || !sqlite,
}, async (t) => {
  const { node, session } = await fixture(t, '0.221.0', { heldDatabase: false });
  assert.equal((await node.catalog(true)).agents[0].thread, null);
  await assert.rejects(node.transcript(session.instance_id, null, thread), { status: 409 });
});

test('the native Trae profile locates canonical history and scopes the model catalog', {
  skip: process.platform !== 'linux' || !sqlite,
}, async (t) => {
  const { directory, node, session } = await fixture(t, '0.221.0', { customProfile: true });
  assert.equal((await node.catalog(true)).agents[0].thread, null);

  const profile = { HOME: join(directory, 'user'), TRAECLI_HOME: directory };
  node.readTraeProfiles = async (agents) => {
    assert.deepEqual(agents.map(({ process }) => process), [session.process]);
    return { [session.process.pid]: profile };
  };
  const [entry] = (await node.catalog(true)).agents;
  assert.equal(entry.thread, thread);
  assert.equal(JSON.stringify(entry).includes(directory), false);
  assert.equal((await node.transcript(entry.id, null, thread)).messages[0].text, 'Original prompt');
  // Darwin has no /proc executable override. The fixture's Linux child is Node.
  node.agentProcesses.delete(entry);
  node.terminalCatalog = async (key) => JSON.parse(key);
  node.env.TRAE_HOME = join(directory, 'connector-default');
  assert.deepEqual((await node.traeConversationModels(entry)).slice(2), [profile.HOME, null, profile.TRAECLI_HOME]);
});

test('Trae canonical history survives SQLite descriptor release and requires the live writer lock', {
  skip: process.platform !== 'linux' || !sqlite,
}, async (t) => {
  const { directory, node, session, command, add, agent, duplicateProjection } =
    await fixture(t, '0.221.0', { writerLock: true });
  const read = (before) => node.transcript(session.instance_id, before, thread);
  for (let ordinal = 7; ordinal < 42; ordinal++) add(ordinal, agent('message_' + ordinal, 'Paged reply'));
  const initial = await read();
  const older = await read(initial.before);
  const held = (await activeTraeRollouts([session])).get(session.instance_id);
  await command('close-db');
  delete session.hook_session_id;
  assert.equal((await node.catalog(true)).agents[0].thread, thread);
  assert.equal(await held.binding.verify(), true);
  assert.deepEqual(await read(), initial);
  assert.deepEqual(await read(initial.before), older);
  add(42, agent('later-message', 'A later reply'));
  assert.equal((await read()).messages.at(-1).text, 'A later reply');

  const duplicate = join(directory, 'thread_history_2.sqlite');
  const competing = new sqlite.DatabaseSync(duplicate);
  try {
    createItems(competing);
    duplicateProjection(competing);
  } finally { competing.close(); }
  assert.equal((await node.catalog(true)).agents[0].thread, null);
  await unlink(duplicate);

  const idle = (await activeTraeRollouts([session])).get(session.instance_id);
  const lockOwner = join(directory, 'thread-writer-locks', thread + '.owner.json');
  await writeFile(lockOwner, JSON.stringify({ pid: session.process.pid, process_name: 'TRAE CLI',
    process_start_id: 'linux:' + session.process.proc_start_ticks }));
  await command('unlock');
  assert.equal(await idle.binding.verify(), false);
  assert.equal((await node.catalog(true)).agents[0].thread, null);
  await assert.rejects(read(), { status: 409 });
});

test('macOS idle Trae history requires an exclusive lock held only by the rollout owner', {
  skip: process.platform !== 'darwin' || !sqlite,
}, async (t) => {
  const core = process.env.WORKBENCH_WEB_CORE || fileURLToPath(new URL('../../target/debug/tmux-agent-workbench', import.meta.url));
  if (!await access(core).then(() => true, () => false)) return t.skip('Build the local workbench core to exercise flock.');
  const { directory, node, session, lock, command } = await fixture(t, '0.221.0', { writerLock: true });
  node.core = core;
  const profiles = { [session.process.pid]: { TRAECLI_HOME: directory } };
  node.readTraeProfiles = async () => profiles;
  const writerLockHeld = node.traeWriterLockHeld.bind(node);
  const bindings = () => activeTraeRollouts([session], { profiles, writerLockHeld });
  assert.equal((await node.catalog(true)).agents[0].thread, thread);
  await command('close-db');
  const held = (await bindings()).get(session.instance_id);
  assert.equal(held?.id, thread);
  assert.equal((await node.transcript(session.instance_id, null, thread)).messages[0].text, 'Original prompt');
  await command('share');
  assert.equal(await held.binding.verify(), false);
  assert.equal((await bindings()).size, 0);
  await command('lock');
  assert.equal((await bindings()).size, 1);

  const foreign = spawn(process.execPath, ['-e', `
    require('node:fs').openSync(process.argv[1], 'r');
    console.log('ready'); setInterval(() => {}, 1000);
  `, lock], { stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(foreign, 'close');
  try {
    await once(foreign.stdout, 'data');
    assert.equal((await bindings()).size, 0);
  } finally {
    foreign.kill();
    await closed;
  }
});

test('Trae idle and archived reads check the canonical cursor against the same rollout stream', {
  skip: process.platform !== 'linux' || !sqlite,
}, async (t) => {
  const { node, session, pane, rollout, offset, command, setOffset, setStream, add } =
    await fixture(t, '0.221.0', { writerLock: true });
  pane.session = session.target.session_id = '$1';
  pane.direction = 'direction';
  add(7, { type: 'commandExecution', id: 'tool', command: 'printf fixture', status: 'completed' });
  await command('close-db');
  const live = () => node.transcript(session.instance_id, null, thread);
  const archived = () => node.archivedTranscript(thread, null, 'trae');
  const page = await live();
  const source = (await activeTraeRollouts([session])).get(session.instance_id);
  const image = { thread, message: page.messages[0].id, index: 0, archivedKind: 'trae' };
  const tool = { thread, call: 8, result: 8, archivedKind: 'trae' };
  await appendFile(rollout, '{}\nunfinished');
  assert.deepEqual(await live(), page);
  assert.deepEqual(await archived(), { ...page, taskThread: '9bb49078-3abd-8ee6-8073-711b7a630372' });
  assert.deepEqual(await node.transcriptImage(image), { mime: 'image/png', content: png });
  assert.deepEqual(await node.transcriptToolResult(tool), { invocation: 'printf fixture' });

  for (const invalid of [offset + 1, offset + 100]) {
    setOffset(invalid);
    await assert.rejects(live(), { status: 409 });
    await assert.rejects(node.history.page(thread, null, source), { status: 409 });
    await assert.rejects(archived(), { status: 404 });
    await assert.rejects(node.transcriptImage(image), { status: 404 });
    await assert.rejects(node.transcriptToolResult(tool), { status: 404 });
  }
  setOffset(offset + 3);
  node.rememberHistorySources([[thread, { kind: 'trae', source: { id: thread, filename: rollout, format: 'trae' } }]]);
  for (const pair of [[sibling, thread], [thread, sibling]]) {
    setStream(...pair);
    await assert.rejects(live(), { status: 409 });
    await assert.rejects(archived(), { status: 404 });
  }
  assert.equal(JSON.parse(await readFile(node.historySourcesPath, 'utf8'))[thread].source.format, 'trae');
  setStream(thread, thread);
  assert.deepEqual(await live(), page);
  assert.deepEqual(await archived(), { ...page, taskThread: '9bb49078-3abd-8ee6-8073-711b7a630372' });
});

test('Trae canonical archive survives exit, upgrades older index entries and reads related history', {
  skip: process.platform !== 'linux' || !sqlite,
}, async (t) => {
  const { directory, node, session, pane, rollout, database, add, agent, stop } = await fixture(t, '0.211.1');
  pane.session = session.target.session_id = '$1';
  pane.direction = 'direction';
  add(7, { type: 'commandExecution', id: 'tool', command: 'printf fixture', status: 'completed', aggregatedOutput: 'fixture' });
  for (let ordinal = 8; ordinal < 43; ordinal++) add(ordinal, agent('message_' + ordinal, 'Paged reply'));
  const latest = await node.transcript(session.instance_id, undefined, thread);
  const older = await node.transcript(session.instance_id, latest.before, thread);
  const registered = JSON.parse(await readFile(node.historySourcesPath, 'utf8'))[thread].source;
  assert.equal(registered.format, 'trae-canonical');
  assert.equal(registered.database, database);
  assert.equal(registered.binding, undefined);
  await stop();

  const restart = new LocalNode({ core: '/bin/false' });
  restart.historySourcesPath = node.historySourcesPath;
  restart.kanbanBridgeInfo = () => ({ socket: join(directory, 'bridge.sock'), marker: join(directory, 'bridge.json') });
  restart.kanbanCall = () => ({ deliveries: [] });
  const store = new Store(join(directory, 'archived-web'));
  const origin = 'http://localhost:7080';
  store.writeKeys([{ id: 'fixture-browser' }]);
  const cookie = new Auth(store, new URL(origin)).issueSession('fixture-browser').split(';')[0];
  const terminatedAt = 1000;
  await writeFile(join(store.directory, 'direction-roster.json'), JSON.stringify([
    { node: 'local', id: session.instance_id, direction: pane.direction, kind: 'trae', thread, terminatedAt },
  ]));
  const gateway = await startServer({ local: restart, localName: 'Fixture', store, origin, listen: '127.0.0.1:0', sharedTasks: true });
  try {
    const request = (path, fields) => fetch('http://127.0.0.1:' + gateway.address.port + '/api/' + path + '?' + new URLSearchParams({
      agent: thread, thread, terminatedAt, ...fields,
    }), { headers: { Cookie: cookie } });
    const read = async (fields, expected) => {
      const response = await request('history', fields);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), JSON.parse(JSON.stringify(expected)));
    };
    await read({}, latest);
    await read({ before: latest.before }, older);
    node.rememberHistorySources([[thread, { kind: 'trae', source: { id: thread, format: 'trae', filename: rollout } }]]);
    await read({ before: latest.before }, older);
    assert.deepEqual(JSON.parse(await readFile(node.historySourcesPath, 'utf8'))[thread].source, registered);

    const image = { message: older.messages[0].id, index: 0 };
    const picture = await request('history-image', image);
    assert.equal(picture.status, 200);
    assert.equal(picture.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await picture.arrayBuffer()).toString('base64'), png);
    const tool = { call: 8, result: 8 };
    const detail = await request('history-tool-result', tool);
    assert.equal(detail.status, 200);
    assert.deepEqual(await detail.json(), { invocation: 'printf fixture', output: 'fixture' });
    assert.equal((await request('history', { agent: sibling, thread: sibling })).status, 404);
    await rename(database, database + '.replaced');
    await writeFile(database, 'replacement');
    assert.equal((await request('history')).status, 404);
    assert.equal((await request('history-image', image)).status, 404);
    assert.equal((await request('history-tool-result', tool)).status, 404);
  } finally { await gateway.close(); }
});

test('TraeX long tool runs use stable groups and every call survives paging and refresh', {
  skip: process.platform !== 'linux' || !sqlite,
}, async (t) => {
  const { node, session, add, user, agent } = await fixture(t, '0.221.0');
  const read = (before) => node.transcript(session.instance_id, before, thread);
  const start = 1_099_510_000_000;
  const groupSize = 128;
  const initialCount = groupSize * 36 + groupSize - 1;
  const name = 'x'.repeat(150);
  const turn = 'long-turn';
  add(start - 2, user('long_prompt', 'Long turn'), turn);
  add(start - 1, agent('long_intro', 'Starting tools'), turn);
  function addTool(index) {
    add(start + index, index === 0
      ? { type: 'commandExecution', id: 'large', source: 'unifiedExecStartup', status: 'completed',
        command: 'printf a', aggregatedOutput: 'a'.repeat(4 * 1024 * 1024) }
      : { type: 'mcpToolCall', id: 'tool-' + index, tool: name, status: 'completed', durationMs: Number.MAX_SAFE_INTEGER }, turn);
  }
  for (let index = 0; index < initialCount; index++) addTool(index);
  const first = await read();
  const firstIds = first.messages.map(({ id }) => id);
  assert.equal(first.messages.length, 35);
  assert.equal(first.messages.at(-1).tools.length, groupSize - 1);
  assert.ok(Number.isSafeInteger(first.before));
  assert.ok(Buffer.byteLength(JSON.stringify({ id: 'response', result: first })) < nodeReplyLimit);

  addTool(initialCount);
  const filled = await read();
  assert.deepEqual(filled.messages.map(({ id }) => id), firstIds);
  assert.equal(filled.messages.at(-1).tools.length, groupSize);
  addTool(initialCount + 1);
  const refreshed = await read();
  assert.deepEqual(refreshed.messages.slice(0, -1).map(({ id }) => id), firstIds.slice(1));
  assert.equal(refreshed.messages.at(-1).tools.length, 1);
  const older = await read(refreshed.before);
  assert.equal(older.before, null);
  assert.deepEqual(older.messages.find(({ id }) => id === start).tools[0].name, 'Bash');
  const ids = [...older.messages, ...refreshed.messages].flatMap(({ tools }) => (tools || []).map(({ id }) => id));
  assert.deepEqual(ids, Array.from({ length: initialCount + 2 }, (_, index) => start + index + 1));
  await assert.rejects(node.transcriptToolResult({ agent: session.instance_id, thread, call: start + 1, result: start + 1 }), { status: 404 });
});

test('TraeX Tool use refreshes an open result and lets chat read details on older pages', {
  skip: !sqlite || !playwright, timeout: 30_000,
}, async (t) => {
  const { directory, node, session, pane, command, add, update, user, agent } = await fixture(t, '0.221.0', { writerLock: true });
  session.kind = 'traex';
  session.display_state = 'working';
  node.agentScreen = async () => ({ text: 'Native menu', cursor: 0, x: 0 });
  node.traeConversationModels = async () => [];
  add(7, user('earlier-prompt', 'Earlier native prompt'), 'earlier');
  add(8, { type: 'commandExecution', id: 'earlier-command', command: 'exit 9', status: 'declined' }, 'earlier');
  for (let ordinal = 9; ordinal < 43; ordinal++) add(ordinal, agent('message_' + ordinal, 'Filler message'), 'middle');
  add(43, user('later-prompt', 'Latest native prompt'), 'latest');
  const running = { type: 'commandExecution', id: 'active-command', source: 'unifiedExecStartup',
    command: 'printf failed; exit 7', status: 'inProgress' };
  add(44, running, 'latest');
  const port = await new Promise((resolve, reject) => {
    const socket = createServer();
    socket.on('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const { port } = socket.address();
      socket.close((error) => error ? reject(error) : resolve(port));
    });
  });
  const origin = 'http://localhost:' + port;
  const gateway = await startServer({ local: node, localName: 'Fixture', store: new Store(join(directory, 'web')),
    origin, listen: '127.0.0.1:' + port });
  let browser;
  try {
    browser = await playwright.chromium.launch({
      ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    await page.goto(origin + '/agents');
    await page.locator(`[data-record="local/${session.instance_id}/${pane.key}"]`).click();
    const transcript = page.locator('#messages');
    const details = page.locator('#tool-detail');
    const openTool = async (id, name) => {
      const row = transcript.locator(`article[data-history-id="${id}"]`);
      await row.getByText('Tool use · 1').click();
      await row.getByRole('button', { name }).click();
      await details.waitFor();
    };
    await openTool(45, /Bash Running/);
    await details.getByText(running.command, { exact: true }).waitFor();
    assert.equal(await details.locator('#tool-result-exit').isHidden(), true);
    await command('close-db');
    update(44, { ...running, status: 'failed', aggregatedOutput: 'recorded stderr', exitCode: 7 });
    await details.getByText('Exit code 7', { exact: true }).waitFor();
    await details.getByText('recorded stderr', { exact: true }).waitFor();
    assert.equal(await details.locator('#tool-detail-state').textContent(), 'Failed');
    await page.keyboard.press('Escape');
    const olderPage = page.waitForResponse((reply) => {
      const url = new URL(reply.url());
      return url.pathname === '/api/history' && url.searchParams.has('before') && reply.ok();
    });
    await page.locator('#history').evaluate((scroller) => { scroller.scrollTop = 0; scroller.dispatchEvent(new Event('scroll')); });
    await olderPage;
    await transcript.getByText('Earlier native prompt', { exact: true }).waitFor();
    await openTool(9, /commandExecution Declined/);
    await details.getByText('exit 9', { exact: true }).waitFor();
    await details.getByText('Output is unavailable.', { exact: true }).waitFor();
    assert.equal(await details.locator('#tool-result-exit').isHidden(), true);
    assert.equal(await transcript.locator('article[data-history-id="45"]').count(), 1);
  } finally {
    await browser?.close();
    await gateway.close();
  }
});
