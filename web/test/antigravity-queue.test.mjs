import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { AntigravityQueue } from '../antigravity-queue.mjs';
import { withAntigravityLock } from '../antigravity-native-terminal.mjs';
import { antigravityQueueCheckpoint, observeQueuedAntigravityInput } from '../antigravity-session.mjs';
import { fileURLToPath } from 'node:url';
import { PromptJournal } from '../protocol/runtime.mjs';
import { LocalNode } from '../tmux.mjs';

async function until(queue, check) {
  const deadline = performance.now() + 4000;
  while (performance.now() < deadline) {
    if (check()) return;
    await queue.poll();
    await delay(35);
  }
  assert.ok(check(), 'the durable queue did not reach the expected state');
}

test('Antigravity holds a lost submission across restart even when identical external text appears', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-agy-queue-'));
  const thread = randomUUID();
  const first = { id: randomUUID(), thread, text: 'first', fingerprint: 'first' };
  const second = { id: randomUUID(), thread, text: 'second', fingerprint: 'second' };
  const attempts = [];
  let externalReceipt;
  let ready = false;
  let queue;
  t.after(async () => { queue?.close(); await rm(root, { recursive: true, force: true }); });

  const advance = async (entry, mark) => {
    if (entry.state === 'attempted') return externalReceipt;
    if (!ready) return { issue: 'draft' };
    mark();
    attempts.push(entry.id);
    if (entry.id === first.id) throw new Error('reply lost after input reached the terminal');
    return { ordinal: 2 };
  };
  queue = new AntigravityQueue(root, advance);
  const accepted = await queue.enqueue(first);
  assert.deepEqual(await queue.enqueue(first), accepted);
  await assert.rejects(queue.enqueue({ ...first, fingerprint: 'changed' }), { status: 409 });
  await queue.enqueue(second);
  await until(queue, () => queue.items(thread)[0]?.agyQueue === 'draft');
  assert.deepEqual(queue.items(thread).map(({ text }) => text), ['first', 'second']);
  await assert.rejects(queue.whenEmpty(thread, () => assert.fail('must not overtake the queue')), { code: 'agy_queue_waiting' });

  ready = true;
  await until(queue, () => attempts.length === 1);
  assert.equal(queue.items(thread)[0].agyQueue, 'confirming');
  queue.close();
  queue = new AntigravityQueue(root, advance);
  assert.deepEqual(await queue.enqueue(first), accepted);
  externalReceipt = { ordinal: 1 };
  await queue.poll();
  assert.deepEqual(attempts, [first.id]);
  assert.deepEqual(queue.items(thread).map(({ text }) => text), ['first', 'second']);
  await assert.rejects(queue.remove(thread, first.id, false), { status: 409 });
  await assert.rejects(queue.remove(thread, first.id, true), { status: 409 });
  const later = Date.now() + 20_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal(queue.items(thread)[0].agyQueue, 'unconfirmed');
  assert.deepEqual(await queue.remove(thread, first.id, true), { text: 'first' });
  await until(queue, () => queue.items(thread).length === 0);
  assert.deepEqual(attempts, [first.id, second.id]);
  await assert.rejects(queue.enqueue(first), { code: 'agy_queue_removed' });
  assert.equal(await queue.whenEmpty(thread, () => 'open'), 'open');
});

test('Antigravity can retry a proven pre-input conflict and remove an unsubmitted entry', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-agy-queue-'));
  const thread = randomUUID();
  const first = { id: randomUUID(), thread, text: 'first', fingerprint: 'first' };
  const second = { id: randomUUID(), thread, text: 'second', fingerprint: 'second' };
  let guardPassed = false;
  const sent = [];
  const queue = new AntigravityQueue(root, (entry, mark) => {
    assert.equal(entry.state, 'waiting');
    mark();
    if (!guardPassed) return { notWritten: true, issue: 'draft' };
    sent.push(entry.id);
    return { ordinal: 1 };
  });
  t.after(async () => { queue.close(); await rm(root, { recursive: true, force: true }); });
  await queue.enqueue(first);
  await queue.enqueue(second);
  await until(queue, () => queue.items(thread)[0]?.agyQueue === 'draft');
  assert.deepEqual(await queue.remove(thread, second.id, false), { text: second.text });
  await assert.rejects(queue.enqueue(second), { code: 'agy_queue_removed' });
  guardPassed = true;
  await until(queue, () => queue.items(thread).length === 0);
  assert.deepEqual(sent, [first.id]);
});

test('the Node-owned Antigravity lock survives the flock helper exit', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-agy-queue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = join(root, 'input.lock');
  const compete = () => execFileSync('flock', ['-n', '-E', '42', lock, 'true']);
  await withAntigravityLock(lock, async () => {
    assert.throws(compete, { status: 42 });
    await delay(30);
    assert.throws(compete, { status: 42 });
  });
  assert.doesNotThrow(compete);
});

test('a manual Antigravity recovery holds the original head and survives restart', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-agy-queue-'));
  const thread = randomUUID();
  const first = { id: randomUUID(), thread, text: 'first', fingerprint: 'first' };
  const second = { id: randomUUID(), thread, text: 'second', fingerprint: 'second' };
  let queue = new AntigravityQueue(root, () => ({ issue: 'placeholder' }));
  t.after(async () => { queue.close(); await rm(root, { recursive: true, force: true }); });
  await queue.enqueue(first);
  await queue.enqueue(second);
  await assert.rejects(queue.hold(thread, second.id), { status: 409 });
  assert.deepEqual(await queue.hold(thread, first.id), { held: true });
  queue.close();
  const forwarded = [];
  queue = new AntigravityQueue(root, (entry, mark) => {
    forwarded.push(entry.id);
    mark();
    return { ordinal: 2 };
  });
  assert.deepEqual(await queue.hold(thread, first.id), { held: true });
  await queue.poll();
  assert.equal(queue.items(thread)[0].agyQueue, 'manual');
  assert.deepEqual(forwarded, []);
  await queue.remove(thread, first.id, false);
  await until(queue, () => queue.items(thread).length === 0);
  assert.deepEqual(forwarded, [second.id]);
});

test('nested Antigravity submissions fail before acceptance and never enter the automatic worker',
  { skip: process.platform !== 'linux' }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wb-agy-shell-queue-'));
    const thread = randomUUID();
    const requestId = randomUUID();
    const identity = { pid: 57, started_at_ticks: 1234 };
    const entry = { id: 'native', kind: 'antigravity', state: 'unknown', thread, pane: { key: '1.2.3.56' } };
    const source = { id: thread, format: 'antigravity', filename: '/fixture/transcript' };
    const forbidden = () => assert.fail('The AGY child must never receive unattended input through its shell.');
    let queue = new AntigravityQueue(root, forbidden);
    t.after(async () => { queue.close(); await rm(root, { recursive: true, force: true }); });
    const local = { antigravityQueue: queue, agentHistories: new WeakMap([[entry, source]]),
      agentProcesses: new WeakMap([[entry, identity]]), chatAgent: async () => entry,
      antigravityQueueSource: LocalNode.prototype.antigravityQueueSource, deliverLocalSessionPrompt: forbidden };
    const args = { agent: entry.id, pane: entry.pane.key, thread, requestId, text: 'Hold safely for manual delivery' };
    for (const state of ['unknown', 'working', 'idle']) {
      entry.state = state;
      await assert.rejects(LocalNode.prototype.queueAntigravityPrompt.call(local, args),
        { status: 409, code: 'agy_queue_unavailable' });
    }
    assert.deepEqual(queue.items(thread), []);
    await assert.rejects(readFile(join(root, thread + '.json')), { code: 'ENOENT' });
    await assert.rejects(queue.resume(thread, requestId), { status: 409 });
    assert.deepEqual(await LocalNode.prototype.advanceAntigravityQueue.call(local, { ...args, identity, source }, forbidden, forbidden),
      { manual: 'terminal_process' });
  });

for (const change of ['before polling', 'before recovery', 'after marking the attempt', 'during a cursor probe', 'during a settings change']) {
  test(`Antigravity protects a Working queue when input becomes unknown ${change}`,
    { skip: process.platform !== 'linux' }, async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'wb-agy-unverified-'));
      const local = new LocalNode({ socket: join(root, 'private.sock') });
      const thread = randomUUID();
      const requestId = randomUUID();
      const filename = join(root, 'brain', thread, '.system_generated', 'logs', 'transcript.jsonl');
      await mkdir(dirname(filename), { recursive: true });
      await writeFile(filename, '');
      const stat = await readFile('/proc/self/stat', 'utf8');
      const identity = { pid: process.pid, started_at_ticks: 1, proc_start_ticks: Number(stat.split(') ')[1].split(' ')[19]) };
      const pane = { key: `1.2.3.${identity.pid}`, pane: '%3', session: '$1', window: '@2' };
      const entry = { id: 'native', kind: 'antigravity', state: 'working', thread, pane, conversation: 'terminal' };
      const advance = (...args) => local.advanceAntigravityQueue(...args);
      const directory = join(root, 'queue');
      local.antigravityQueue.close();
      local.antigravityQueue = new AntigravityQueue(directory, advance);
      t.after(async () => { local.close(); await rm(root, { recursive: true, force: true }); });
      local.chatAgent = async () => entry;
      local.agentProcesses.set(entry, identity);
      local.agentHistories.set(entry, { id: thread, format: 'antigravity', filename });
      local.verifyQueuedAntigravityProcess = async () => {};
      let marked = false;
      local.deliverLocalSessionPrompt = (current, prompt) => {
        const mark = prompt.queued.mark;
        prompt.queued.mark = () => { mark(); marked = true; };
        return local.deliverTerminalPrompt(current, prompt);
      };
      const rule = '─'.repeat(92);
      const duringProbe = change === 'during a cursor probe';
      const duringSettings = change === 'during a settings change';
      local.agentScreen = async () => {
        if (marked && change === 'after marking the attempt') entry.state = 'unknown';
        const input = duringProbe ? '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)' : '>';
        return { text: ['Previous output', rule, input, rule, '? for shortcuts   Gemini Helium · high'].join('\n'),
          bracketed: true, cursorVisible: true, cursor: 2, x: 2, cols: 92, windowViewers: 0 };
      };
      let writes = 0;
      let keys = 0;
      const journal = () => readFile(join(directory, thread + '.json'), 'utf8').then(JSON.parse);
      local.tmux = async (args) => {
        assert.ok(duringProbe && keys === 0);
        assert.match(args[5], / Right /);
        assert.equal((await journal())[0].state, 'probing');
        keys += 1;
        entry.state = 'unknown';
        return 'workbench-cursor-probed';
      };
      local.changePermission = async (_target, _held, queued) => {
        assert.ok(duringSettings);
        assert.equal((await journal())[0].state, 'probing');
        entry.state = 'unknown';
        return local.operateTerminalMenu(entry, {}, (menu) => menu.press('Enter', () => true), queued);
      };
      local.paste = async (_pane, _input, { check }) => {
        await check();
        writes += 1;
        throw new Error('The terminal unexpectedly received input.');
      };

      const text = 'Preserve this queued fixture message.';
      const target = { agent: entry.id, pane: pane.key, thread, requestId };
      const receipt = await local.queueAntigravityPrompt({ ...target, text, ...(duringSettings && { settings: { permission: 'default' } }) });
      assert.equal(receipt.manual, undefined);
      await until(local.antigravityQueue, () => local.antigravityQueue.items(thread)[0]?.agyQueue === 'waiting');
      if (change.startsWith('before ')) {
        entry.state = 'unknown';
        await until(local.antigravityQueue, () => local.antigravityQueue.items(thread)[0]?.agyQueue === 'probing');
        const [waiting] = await journal();
        assert.equal(waiting.state, 'waiting');
        assert.ok(waiting.checkUntil > Date.now());
        assert.equal(marked, false);
        assert.equal(writes, 0);
        local.antigravityQueue.close();
        if (change === 'before polling') {
          waiting.checkUntil = Date.now() - 1;
          await writeFile(join(directory, thread + '.json'), JSON.stringify([waiting]));
        }
        local.antigravityQueue = new AntigravityQueue(directory, advance);
        if (change === 'before recovery') {
          local.tmux = async () => `${identity.pid}|0`;
          local.paste = async (_, input, { check }) => {
            await check();
            assert.equal(input.toString(), text);
            writes++;
            const writtenAfter = Date.now();
            await writeFile(filename, JSON.stringify({ step_index: 42, type: 'USER_INPUT', source: 'USER_EXPLICIT',
              status: 'DONE', created_at: new Date().toISOString(), content: '<USER_REQUEST>' + input + '</USER_REQUEST>' }) + '\n');
            return { writtenAfter };
          };
          entry.state = 'idle';
          await local.antigravityQueue.poll();
          await local.antigravityQueue.poll();
          assert.equal(writes, 1);
          assert.equal((await journal())[0].state, 'observed');
          assert.equal((await journal())[0].id, requestId);
          assert.equal((await journal())[0].ordinal, 43);
          return;
        }
      } else entry.state = 'idle';
      const pause = change === 'before polling' ? 'input_unverified' : 'manual';
      await until(local.antigravityQueue, () => local.antigravityQueue.items(thread)[0]?.agyQueue === pause);
      assert.equal(marked, duringProbe || change === 'after marking the attempt');
      assert.equal(keys, duringProbe ? 1 : 0);
      assert.equal(writes, 0);
      const [durable] = await journal();
      assert.equal(durable.state, 'manual');
      assert.equal(durable.attemptedAt, undefined);

      local.antigravityQueue.close();
      local.antigravityQueue = new AntigravityQueue(directory, advance);
      await assert.rejects(local.manageAntigravityPrompt(target, 'resume'), { code: 'agy_queued_input_unverified' });
      entry.state = 'idle';
      await assert.rejects(local.manageAntigravityPrompt(target, 'resume'), { status: 409 });
      await local.antigravityQueue.poll();
      assert.deepEqual(local.antigravityQueue.items(thread), [{ id: requestId, text, attachments: 0, agyQueue: pause }]);
      assert.equal(writes, 0);
    });
}

test('an unverified Antigravity cursor pauses across restart until the user resumes', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-agy-queue-'));
  const thread = randomUUID();
  const first = { id: randomUUID(), thread, text: 'first', fingerprint: 'first' };
  const second = { id: randomUUID(), thread, text: 'second', fingerprint: 'second' };
  let queue = new AntigravityQueue(root, (_entry, mark) => { mark(); return { notWritten: true, issue: 'cursor' }; });
  t.after(async () => { queue.close(); await rm(root, { recursive: true, force: true }); });
  await queue.enqueue(first);
  await until(queue, () => queue.items(thread)[0]?.agyQueue === 'cursor');
  await assert.rejects(queue.enqueue(second), { code: 'agy_queue_unavailable' });
  queue.close();
  const forwarded = [];
  queue = new AntigravityQueue(root, (entry, mark) => { mark(); forwarded.push(entry.id); return { ordinal: forwarded.length }; });
  await queue.poll();
  assert.deepEqual(forwarded, []);
  assert.deepEqual(queue.items(thread).map(({ id }) => id), [first.id]);
  await assert.rejects(queue.resume(thread, second.id), { status: 409 });
  assert.deepEqual(await queue.resume(thread, first.id), { resumed: true });
  await queue.enqueue(second);
  await until(queue, () => queue.items(thread).length === 0);
  assert.deepEqual(forwarded, [first.id, second.id]);
});

test('resuming a crashed Antigravity probe while Checking holds the message even after returning to Idle',
  { skip: process.platform !== 'linux' }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wb-agy-unverified-resume-'));
    const local = new LocalNode({ socket: join(root, 'private.sock') });
    t.after(async () => { local.close(); await rm(root, { recursive: true, force: true }); });
    const thread = randomUUID();
    const requestId = randomUUID();
    const text = 'Keep this message after the restart.';
    const pane = { key: '1.2.3.57' };
    const entry = { id: 'native', kind: 'antigravity', state: 'unknown', thread, pane };
    local.chatAgent = async () => entry;
    local.agentHistories.set(entry, { id: thread, format: 'antigravity' });
    local.agentProcesses.set(entry, { pid: 57, started_at_ticks: 1234 });
    await writeFile(join(root, thread + '.json'), JSON.stringify([{ id: requestId, text, state: 'probing' }]));
    local.antigravityQueue.close();
    let attempts = 0;
    local.antigravityQueue = new AntigravityQueue(root, () => { attempts += 1; });
    const target = { agent: entry.id, pane: pane.key, thread, requestId };
    assert.deepEqual(local.antigravityQueue.items(thread).map(({ agyQueue }) => agyQueue), ['cursor']);
    await assert.rejects(local.manageAntigravityPrompt(target, 'resume'), { code: 'agy_queued_input_unverified' });
    entry.state = 'idle';
    await assert.rejects(local.manageAntigravityPrompt(target, 'resume'), { status: 409 });
    await local.antigravityQueue.poll();
    assert.deepEqual(local.antigravityQueue.items(thread), [{ id: requestId, text, attachments: 0, agyQueue: 'manual' }]);
    assert.equal(attempts, 0);
  });

test('a killed Antigravity worker never repeats a probe before changing settings or after recording an attempt',
  { skip: process.platform !== 'linux' }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wb-agy-queue-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const script = `
      import assert from 'node:assert/strict';
      import { mkdir, readFile, writeFile } from 'node:fs/promises';
      import { dirname, join } from 'node:path';
      import { setTimeout as delay } from 'node:timers/promises';
      import { AntigravityQueue } from ${JSON.stringify(new URL('../antigravity-queue.mjs', import.meta.url).href)};
      import { LocalNode } from ${JSON.stringify(new URL('../tmux.mjs', import.meta.url).href)};
      const [directory, thread, id, stage] = process.argv.slice(1);
      const local = new LocalNode({ socket: join(directory, 'fixture.sock') });
      const pane = { key: '1.2.3.' + process.pid, pane: '%3', window: '@2', session: '$1' };
      const agent = { id: 'fixture', kind: 'antigravity', conversation: 'terminal', state: 'idle', thread, pane };
      const stat = await readFile('/proc/self/stat', 'utf8');
      const identity = { pid: process.pid, started_at_ticks: 1, proc_start_ticks: Number(stat.split(') ')[1].split(' ')[19]) };
      const source = { id: thread, format: 'antigravity', filename: join(directory, 'brain', thread, '.system_generated', 'logs', 'transcript.jsonl') };
      await mkdir(dirname(source.filename), { recursive: true });
      await writeFile(source.filename, '');
      local.agentHistories.set(agent, source);
      local.agentProcesses.set(agent, identity);
      local.chatAgent = async () => agent;
      local.verifyQueuedAntigravityProcess = async () => {};
      const line = '─'.repeat(92);
      local.agentScreen = async () => ({ text: ['Prior output', line,
        '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)', line,
        '? for shortcuts     auto · Gemini Helium · high'].join('\\n'),
        x: 2, cursor: 2, cols: 92, bracketed: true, cursorVisible: true, windowViewers: 0 });
      async function interrupted() {
        const [entry] = JSON.parse(await readFile(join(directory, thread + '.json'), 'utf8'));
        assert.equal(entry.state, 'probing');
        assert.equal(Number.isSafeInteger(entry.attemptedAt), stage === 'after-attempt');
        await writeFile(join(directory, 'interrupted'), stage);
        process.kill(process.pid, 'SIGKILL');
      }
      local.tmux = async (args) => {
        assert.match(args[5], / Right /);
        if (stage !== 'during-settings') await interrupted();
        return 'workbench-cursor-probed';
      };
      local.changePermission = async () => { assert.equal(stage, 'during-settings'); await interrupted(); };
      local.paste = async (_pane, _input, { check }) => { await check(); assert.fail('The worker must stop before paste.'); };
      const queue = new AntigravityQueue(directory, (entry, mark, beginProbe) => local.deliverTerminalPrompt(agent, {
        text: entry.text, images: [], settings: stage === 'after-attempt' ? undefined : { permission: 'default' }, target: {},
        queued: { identity, source, mark, beginProbe },
      }));
      await queue.enqueue({ id, thread, text: 'Keep this message queued', fingerprint: id });
      await delay(8000);
      assert.fail('The fixture did not reach the targeted queue stage: ' + stage);
    `;
    for (const stage of ['before-settings', 'during-settings', 'after-attempt']) {
      const directory = join(root, stage);
      await mkdir(directory);
      const thread = randomUUID();
      const first = randomUUID();
      const second = randomUUID();
      const child = spawn(process.execPath, ['--input-type=module', '--eval', script, directory, thread, first, stage],
        { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, XDG_STATE_HOME: directory } });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      assert.deepEqual(await once(child, 'close'), [null, 'SIGKILL'], stage + '\n' + stderr);
      assert.equal(await readFile(join(directory, 'interrupted'), 'utf8'), stage);
      const forwarded = [];
      const queue = new AntigravityQueue(directory, (entry, mark) => {
        mark();
        forwarded.push(entry.id);
        return { ordinal: forwarded.length };
      });
      try {
        const later = { id: second, thread, text: 'Requeue once resumed', fingerprint: second };
        await assert.rejects(queue.enqueue(later), { code: 'agy_queue_unavailable' });
        await queue.poll();
        assert.deepEqual(forwarded, []);
        assert.deepEqual(queue.items(thread).map(({ id, agyQueue }) => [id, agyQueue]), [[first, 'cursor']]);
        await queue.resume(thread, first);
        await queue.enqueue(later);
        await until(queue, () => queue.items(thread).length === 0);
        assert.deepEqual(forwarded, [first, second]);
      } finally { queue.close(); }
    }
  });

test('the installed LocalNode queue persists unknown input before a killed probe or settings change can unwind',
  { skip: process.platform !== 'linux' }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wb-agy-crash-local-node-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const script = `
      import assert from 'node:assert/strict';
      import { createHash } from 'node:crypto';
      import fs from 'node:fs';
      import { mkdir, readFile, writeFile } from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { dirname, join } from 'node:path';
      import { setTimeout as delay } from 'node:timers/promises';
      import { LocalNode } from ${JSON.stringify(new URL('../tmux.mjs', import.meta.url).href)};
      const [directory, thread, id, stage, recoveryId] = process.argv.slice(1);
      const socket = join(directory, 'fixture.sock');
      const socketId = createHash('sha256').update(socket).digest('hex').slice(0, 16);
      const journal = join(directory, 'tmux-agent-workbench', 'agy-message-queue-' + socketId, thread + '.json');
      const stored = () => JSON.parse(fs.readFileSync(journal, 'utf8'))[0];
      const local = new LocalNode({ socket });
      const stat = await readFile('/proc/self/stat', 'utf8');
      const identity = recoveryId ? stored().identity : {
        pid: process.pid, started_at_ticks: 1, proc_start_ticks: Number(stat.split(') ')[1].split(' ')[19]),
      };
      const pane = { key: '1.2.3.' + identity.pid, pane: '%3', window: '@2', session: '$1' };
      const agent = { id: 'fixture', kind: 'antigravity', conversation: 'terminal', state: 'idle', thread, pane };
      const source = { id: thread, format: 'antigravity', filename: join(directory, 'brain', thread, '.system_generated', 'logs', 'transcript.jsonl') };
      local.agentHistories.set(agent, source);
      local.agentProcesses.set(agent, identity);
      local.chatAgent = async () => agent;
      local.verifyQueuedAntigravityProcess = async () => {};
      const target = { agent: agent.id, pane: pane.key, thread };
      const queue = local.antigravityQueue;

      if (recoveryId) {
        const forwarded = [];
        local.deliverLocalSessionPrompt = async (_entry, { text, queued }) => {
          queued.mark();
          forwarded.push(text);
          return { queueObservation: { ordinal: forwarded.length } };
        };
        const second = { ...target, requestId: recoveryId, text: 'Second' };
        await assert.rejects(local.queueAntigravityPrompt(second), { code: 'agy_queue_unavailable' });
        await queue.poll();
        assert.deepEqual(forwarded, []);
        assert.deepEqual(queue.items(thread).map(({ id, agyQueue }) => [id, agyQueue]), [[id, 'manual']]);
        await assert.rejects(local.manageAntigravityPrompt({ ...target, requestId: id }, 'resume'), { status: 409 });
        assert.deepEqual(forwarded, []);
        await local.manageAntigravityPrompt({ ...target, requestId: id }, 'remove');
        await local.queueAntigravityPrompt(second);
        for (let counter = 0; counter < 100 && queue.items(thread).length; counter++) {
          await queue.poll();
          await delay(35);
        }
        assert.deepEqual(forwarded, ['Second']);
        local.close();
      } else {
        await mkdir(dirname(source.filename), { recursive: true });
        await writeFile(source.filename, '');
        const line = '─'.repeat(92);
        local.agentScreen = async () => ({ text: ['Prior output', line,
          '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)', line,
          '? for shortcuts     auto · Gemini Helium · high'].join('\\n'),
          x: 2, cursor: 2, cols: 92, bracketed: true, cursorVisible: true, windowViewers: 0 });
        local.deliverLocalSessionPrompt = (entry, prompt) => local.deliverTerminalPrompt(entry, prompt);
        function becomeUnknown() {
          assert.equal(stored().state, 'probing');
          assert.equal(Number.isSafeInteger(stored().attemptedAt), stage === 'cursor');
          agent.state = 'unknown';
        }
        local.tmux = async (args) => {
          assert.match(args[5], / Right /);
          if (stage === 'cursor') becomeUnknown();
          return 'workbench-cursor-probed';
        };
        local.changePermission = async (_args, _held, queued) => {
          assert.equal(stage, 'settings');
          becomeUnknown();
          return local.operateTerminalMenu(agent, {}, (menu) => menu.press('Enter', () => true), queued);
        };
        local.paste = async (_pane, _input, { check }) => { await check(); assert.fail('The worker must stop before paste.'); };

        // Interrupt the actual journal's completed directory flush, before
        // the worker can return from its input check or perform cleanup.
        let inInputCheck = 0;
        const verify = local.verifyQueuedAntigravityEditor.bind(local);
        local.verifyQueuedAntigravityEditor = async (...args) => {
          inInputCheck += 1;
          try { return await verify(...args); }
          finally { inInputCheck -= 1; }
        };
        const flush = fs.fsyncSync;
        fs.fsyncSync = (descriptor) => {
          flush(descriptor);
          if (fs.readlinkSync('/proc/self/fd/' + descriptor) !== dirname(journal) || stored().state !== 'manual') return;
          assert.ok(inInputCheck, 'the durable hold must precede input-check unwinding');
          assert.equal(stored().issue, 'input_unverified');
          fs.writeFileSync(join(directory, 'interrupted'), stage);
          process.kill(process.pid, 'SIGKILL');
        };
        syncBuiltinESMExports();
        const settings = stage === 'settings' ? { permission: 'default' } : undefined;
        await local.queueAntigravityPrompt({ ...target, requestId: id, text: 'First', settings });
        await delay(8000);
        assert.fail('The queue never persisted the manual hold during ' + stage);
      }
    `;
    for (const stage of ['cursor', 'settings']) {
      const directory = join(root, stage);
      await mkdir(directory);
      const thread = randomUUID();
      const first = randomUUID();
      const args = ['--input-type=module', '--eval', script, directory, thread, first, stage];
      const env = { ...process.env, XDG_STATE_HOME: directory };
      const child = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe'], env });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      assert.deepEqual(await once(child, 'close'), [null, 'SIGKILL'], stage + '\n' + stderr);
      assert.equal(await readFile(join(directory, 'interrupted'), 'utf8'), stage);
      execFileSync(process.execPath, [...args, randomUUID()], { env, timeout: 9000 });
    }
  });

test('an Antigravity history observation must be the first input after the write boundary', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-agy-queue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID();
  const filename = join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  await mkdir(dirname(filename), { recursive: true });
  const source = { id, filename, format: 'antigravity' };
  const now = Date.now();
  const event = (step_index, text, time = now) => JSON.stringify({ step_index, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: new Date(time).toISOString(),
    content: '<USER_REQUEST>' + text + '</USER_REQUEST>' }) + '\n';
  const queued = 'queued <USER_REQUEST>prompt</USER_REQUEST>';
  await writeFile(filename, event(0, queued));
  const checkpoint = await antigravityQueueCheckpoint(source);
  assert.equal(await observeQueuedAntigravityInput(source, queued, checkpoint, now), null);
  await writeFile(filename, event(1, 'terminal entered something else') + event(2, queued), { flag: 'a' });
  assert.deepEqual(await observeQueuedAntigravityInput(source, queued, checkpoint, now), { observed: true });
  const next = await antigravityQueueCheckpoint(source);
  await writeFile(filename, event(3, queued, now - 1), { flag: 'a' });
  assert.deepEqual(await observeQueuedAntigravityInput(source, queued, next, now), { observed: true });
  const current = await antigravityQueueCheckpoint(source);
  await writeFile(filename, event(4, queued), { flag: 'a' });
  assert.deepEqual(await observeQueuedAntigravityInput(source, queued, current, now), { observed: true, ordinal: 5 });
});

test('a guarded Antigravity queue sends from a native placeholder and leaves literal lookalike text untouched',
  { skip: process.platform !== 'linux' }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wb-agy-queue-'));
    const local = new LocalNode({ socket: join(root, 'private.sock') });
    t.after(async () => { local.close(); await rm(root, { recursive: true, force: true }); });
    const thread = randomUUID();
    const filename = join(root, 'brain', thread, '.system_generated', 'logs', 'transcript.jsonl');
    await mkdir(dirname(filename), { recursive: true });
    const text = 'A queued fixture message';
    const event = (step_index, prompt) => JSON.stringify({ step_index, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
      created_at: new Date().toISOString(), content: '<USER_REQUEST>' + prompt + '</USER_REQUEST>' }) + '\n';
    await writeFile(filename, event(0, 'Prior message'));
    const stat = await readFile('/proc/self/stat', 'utf8');
    const identity = { pid: process.pid, started_at_ticks: 1, proc_start_ticks: Number(stat.split(') ')[1].split(' ')[19]) };
    const pane = { key: `1.2.3.${identity.pid}`, pane: '%3', window: '@4', session: '$5' };
    const agent = { id: 'fixture', kind: 'antigravity', state: 'idle', chat: true, conversation: 'terminal', pane, thread };
    const source = { id: thread, filename, format: 'antigravity' };
    local.agentProcesses.set(agent, identity);
    local.agentHistories.set(agent, source);
    local.chatAgent = async () => agent;
    local.verifyQueuedAntigravityProcess = async () => {};
    const line = '─'.repeat(92);
    const hint = '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)';
    let x = 2;
    let literal = true;
    let selected = true;
    let viewerAppears = false;
    let viewerCount = 0;
    let interruptedRead = false;
    let earlierOutput = 'Previous output';
    const movement = [];
    let writes = 0;
    let marked = 0;
    let probePending = false;
    local.agentScreen = async () => {
      if (interruptedRead) {
        interruptedRead = false;
        throw new Error('Transient fixture capture interruption');
      }
      return { text: [earlierOutput, line, selected ? `\x1b[7m${hint}\x1b[0m` : hint, line,
        '? for shortcuts     auto · Gemini Helium · high'].join('\n'),
        bracketed: true, cursorVisible: true, windowViewers: viewerCount, cursor: 2, x, cols: 92 };
    };
    local.tmux = async (args) => {
      if (args[0] === 'display-message') return `${identity.pid}|0\n`;
      assert.ok(args[4].includes('Auto mode'));
      const key = args[5].includes(' Right ') ? 'Right' : 'Left';
      assert.ok(args[5].includes(` ${key} `));
      assert.equal(probePending, true);
      movement.push(key);
      if (literal) x += key === 'Right' ? 1 : -1;
      if (literal && key === 'Right') {
        earlierOutput = 'Unrelated output repainted during the probe';
        interruptedRead = true;
        if (viewerAppears) viewerCount = 1;
      }
      return 'workbench-cursor-probed\n';
    };
    local.paste = async (_pane, _input, { check }) => {
      await check();
      const writtenAfter = Date.now();
      writes++;
      await writeFile(filename, event(1, text), { flag: 'a' });
      return { writtenAfter };
    };
    const submit = () => local.deliverTerminalPrompt(agent, { text, images: [], target: {}, queued: {
      identity, source, mark: () => marked++, beginProbe() {
        assert.equal(probePending, false);
        probePending = true;
        return () => { probePending = false; };
      },
    } });
    await assert.rejects(submit(), { code: 'agy_queued_placeholder' });
    assert.deepEqual({ movement, x, writes, marked }, { movement: [], x: 2, writes: 0, marked: 0 });
    selected = false;
    await assert.rejects(submit(), { code: 'agent_terminal_draft', queuedInputNotWritten: true });
    assert.deepEqual({ movement, x, writes, marked }, { movement: ['Right', 'Left'], x: 2, writes: 0, marked: 1 });
    assert.equal(probePending, false);
    literal = false;
    assert.deepEqual((await submit()).queueObservation, { ordinal: 2 });
    assert.deepEqual({ movement, x, writes, marked }, { movement: ['Right', 'Left', 'Right'], x: 2, writes: 1, marked: 2 });
    assert.equal(probePending, false);
    literal = true;
    viewerAppears = true;
    await assert.rejects(submit(), { code: 'agy_queued_cursor_unverified', queuedInputNotWritten: true });
    assert.deepEqual({ movement, x, writes, marked }, { movement: ['Right', 'Left', 'Right', 'Right'], x: 3, writes: 1, marked: 3 });
    assert.equal(probePending, true);
  });

test('Antigravity leaves a queued message on hold after a pane process or transcript changes', async () => {
  const thread = randomUUID();
  const entry = { thread, state: 'idle', pane: {} };
  const identity = { pid: 47, started_at_ticks: 123 };
  const source = { filename: '/fixture/native-history' };
  const prompt = { thread, identity, source, state: 'waiting' };
  let verifiedSource = source;
  const unexpected = () => assert.fail('A changed identity must not write terminal input or create an attempt.');
  const node = { chatAgent: async () => entry, deliverLocalSessionPrompt: unexpected,
    antigravityQueueSource: () => verifiedSource, agentProcesses: new WeakMap([[entry, { ...identity, started_at_ticks: 124 }]]) };
  assert.deepEqual(await LocalNode.prototype.advanceAntigravityQueue.call(node, prompt, unexpected), { issue: 'target' });
  node.agentProcesses.set(entry, identity);
  verifiedSource = { filename: '/fixture/different-history' };
  assert.deepEqual(await LocalNode.prototype.advanceAntigravityQueue.call(node, prompt, unexpected), { issue: 'target' });
});

test('prior failed AGY submissions remain readable without blocking or replaying on a new send',
  { skip: process.platform !== 'linux' }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wb-agy-failed-'));
    const thread = randomUUID();
    const failed = ['terminal_process', 'input_unverified'].map((issue) => ({
      thread, issue, state: 'manual', id: randomUUID(), text: issue, fingerprint: issue,
    }));
    await writeFile(join(root, thread + '.json'), JSON.stringify(failed));
    const delivered = [];
    const queue = new AntigravityQueue(root, (entry, mark) => {
      mark();
      delivered.push(entry.text);
      return { ordinal: 1 };
    });
    t.after(async () => { queue.close(); await rm(root, { recursive: true, force: true }); });
    await queue.whenEmpty(thread, () => delivered.push('direct'));
    await queue.enqueue({ id: randomUUID(), thread, text: 'next', fingerprint: 'next' });
    await until(queue, () => queue.items(thread).length === 2);
    assert.deepEqual(delivered, ['direct', 'next']);
    assert.deepEqual(queue.items(thread).map((row) => row.text), failed.map((row) => row.text));
    assert.deepEqual(await queue.remove(thread, failed[0].id), { text: failed[0].text });
  });

test('native AGY retains images over queue restart and deduplicates retries by payload', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-agy-media-'));
  const thread = randomUUID(), requestId = randomUUID();
  const identity = { pid: 17, started_at_ticks: 350 };
  const entry = { id: 'fixture', kind: 'antigravity', state: 'working', thread, pane: { key: '1.2.3.17' } };
  const local = new LocalNode({ socket: join(dir, 'test.sock') });
  local.antigravityQueue.close();
  t.after(async () => { local.close(); await rm(dir, { recursive: true, force: true }); });
  const start = () => new AntigravityQueue(dir, (...args) => local.advanceAntigravityQueue(...args));
  local.agentProcesses.set(entry, identity);
  local.agentHistories.set(entry, { id: thread, format: 'antigravity', filename: '/fixture/log' });
  local.chatAgent = async () => entry;
  local.antigravityQueue = start();
  const image = { mime: 'image/jpeg', content: Buffer.from([255, 216, 255, 10]).toString('base64') };
  const args = { agent: entry.id, thread, requestId, text: '', pane: entry.pane.key, images: [image] };
  const receipt = await local.queueAntigravityPrompt(args);
  await until(local.antigravityQueue, () => local.antigravityQueue.items(thread)[0]?.attachments === 1);
  local.antigravityQueue.close();
  local.antigravityQueue = start();
  assert.deepEqual(await local.queueAntigravityPrompt(args), receipt);
  await assert.rejects(local.queueAntigravityPrompt({ ...args, images: [image, image] }), { status: 409 });
  const writes = [];
  local.deliverLocalSessionPrompt = async (_, prompt) => {
    prompt.queued.mark();
    writes.push(prompt.images.map(({ bytes }) => bytes.toString('base64')));
    return { queueObservation: { ordinal: 4 } };
  };
  entry.state = 'idle';
  await until(local.antigravityQueue, () => !local.antigravityQueue.items(thread).length);
  assert.deepEqual(await local.queueAntigravityPrompt(args), receipt);
  assert.deepEqual(writes, [[image.content]]);
  assert.ok(!(await readFile(join(dir, thread + '.json'), 'utf8')).includes(image.content));
});

test('managed AGY steers user text once during output, respecting approval, viewers and drafts',
  { skip: process.platform !== 'linux' }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wb-steer-'));
    const local = new LocalNode({ socket: join(root, 'private.sock') });
    t.after(async () => { local.close(); await rm(root, { recursive: true, force: true }); });
    local.env.XDG_STATE_HOME = root;
    local.antigravityQueue.close();
    const queue = local.antigravityQueue = new AntigravityQueue(join(root, 'queue'), (...args) => local.advanceAntigravityQueue(...args));
    const state = join(root, 'tmux-agent-workbench');
    await mkdir(join(state, 'kanban'), { recursive: true });
    await writeFile(join(state, 'kanban/topics.json'), '{}');
    execFileSync('python3', [fileURLToPath(new URL('../../bin/workbench-state-db.py', import.meta.url)), state]);
    local.journal = new PromptJournal(state);
    const thread = randomUUID();
    const filename = join(root, 'brain', thread, '.system_generated', 'logs', 'transcript.jsonl');
    const sidecar = join(root, 'tmux-agent-workbench', 'agy-live', process.pid + '.json');
    for (const path of [filename, sidecar]) await mkdir(dirname(path), { recursive: true });
    const stat = await readFile('/proc/self/stat', 'utf8');
    const identity = { pid: process.pid, started_at_ticks: 1, proc_start_ticks: Number(stat.split(') ')[1].split(' ')[19]) };
    const pane = { key: '1.2.3.' + process.pid, pane: '%3', window: '@4', session: '$5' };
    const agent = { id: 'fixture', kind: 'antigravity', state: 'working', conversation: 'terminal', pane, thread };
    const status = (approval) => writeFile(sidecar, JSON.stringify({ ...identity, pane: pane.pane, product: 'antigravity',
      managed: true, conversation_id: thread, agent_state: agent.state, tool_confirmation_pending: approval }));
    await status(true);
    const event = (step_index, prompt) => JSON.stringify({ step_index, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
      created_at: new Date().toISOString(), content: '<USER_REQUEST>' + prompt + '</USER_REQUEST>' }) + '\n';
    await writeFile(filename, event(0, 'Prior message'));
    local.agentProcesses.set(agent, identity);
    local.agentHistories.set(agent, { id: thread, filename, format: 'antigravity', nativeManaged: true });
    local.chatAgent = async () => agent;
    local.verifyQueuedAntigravityProcess = async () => {};
    const rule = '─'.repeat(92);
    let viewers = 1;
    let input = '> draft';
    let output = 0;
    local.agentScreen = async () => ({ text: [++output, rule, input, rule, 'esc to cancel   auto · Gemini Helium · high'].join('\n'),
      cursor: 2, x: 2, cols: 92, cursorVisible: true, bracketed: true, windowViewers: viewers });
    const writes = [];
    local.tmux = async () => process.pid + '|0\n';
    local.paste = async (_pane, data, { check, guardComposer }) => {
      await check();
      const writtenAfter = Date.now();
      writes.push([guardComposer, data.toString()]);
      await writeFile(filename, event(writes.length, data.toString()), { flag: 'a' });
      return { writtenAfter };
    };
    const request = { agent: agent.id, pane: pane.key, thread, requestId: randomUUID(), text: 'Change focus',
      defer: 'antigravity-fenced', steerIfBusy: true };
    const waitFor = (state) => until(queue, () => queue.items(thread)[0]?.agyQueue === state);
    const steer = { ...request, requestId: randomUUID(), nativeAgy: true };
    delete steer.defer;
    delete steer.steerIfBusy;
    const direct = () => local.request('steer-prompt', steer);
    await assert.rejects(direct(), { code: 'agy_terminal_approval' });
    assert.deepEqual(queue.items(thread), []);
    await local.queueAntigravityPrompt(request);
    await waitFor('approval');
    await status(false);
    await waitFor('viewer');
    viewers = 0;
    await waitFor('draft');
    assert.deepEqual(writes, []);
    input = '>';
    await waitFor(undefined);
    await local.queueAntigravityPrompt(request);
    const keys = [];
    local.paste = async (_pane, data, { check, guardComposer, submitKey }) => {
      await check();
      assert.equal(guardComposer, 'running');
      keys.push(submitKey);
      return { writtenAfter: Date.now() };
    };
    input = '> unsent draft';
    await assert.rejects(direct(), { code: 'agent_terminal_draft' });
    input = '>';
    const receipt = await direct();
    assert.equal(receipt.steered, true);
    assert.equal(receipt.localAdmission, true);
    assert.equal(receipt.protocolReceipt.requestId, steer.requestId);
    assert.deepEqual(await direct(), receipt);
    assert.deepEqual(queue.items(thread), []);
    assert.deepEqual(keys, ['M-m']);
    await writeFile(join(root, 'settings.json'), JSON.stringify({ queuedMessages: 'send-immediately' }));
    await local.request('steer-prompt', { ...steer, requestId: randomUUID() });
    assert.deepEqual(keys, ['M-m', 'Enter']);
    // A stale Working view must submit once with Enter on a now idle CLI.
    const runningScreen = local.agentScreen;
    const runningPaste = local.paste;
    agent.state = 'idle';
    await status(false);
    await writeFile(join(root, 'settings.json'), '{}');
    local.agentScreen = async () => ({ ...await runningScreen(),
      text: ['Finished', rule, '>', rule, '? for shortcuts'].join('\n') });
    const idleKeys = [];
    local.paste = async (_pane, data, { check, submitKey }) => {
      await check();
      idleKeys.push(submitKey);
      return { writtenAfter: Date.now() };
    };
    const stale = { ...steer, requestId: randomUUID() };
    const idleReceipt = await local.request('steer-prompt', stale);
    assert.equal(idleReceipt.steered, false);
    assert.equal(idleReceipt.localAdmission, true);
    agent.state = 'working';
    await status(false);
    local.agentScreen = runningScreen;
    local.paste = runningPaste;
    assert.deepEqual(await local.request('steer-prompt', stale), idleReceipt);
    assert.deepEqual(idleKeys, ['Enter']);
    const uncertain = { ...steer, requestId: randomUUID() };
    let attempts = 0;
    local.paste = async (_pane, data, { check }) => {
      await check();
      attempts++;
      throw new Error('Lost write acknowledgement');
    };
    for (let i = 0; i < 2; i++) {
      await assert.rejects(local.request('steer-prompt', uncertain), { code: 'steer_unconfirmed' });
    }
    assert.equal(attempts, 1);
    assert.deepEqual(queue.items(thread), []);
    await local.queueAntigravityPrompt({ ...request, requestId: randomUUID(), steerIfBusy: false });
    await queue.poll();
    await waitFor('waiting');
    await assert.rejects(local.request('steer-prompt', { ...steer, requestId: randomUUID() }), { code: 'agy_queue_waiting' });
    assert.deepEqual(keys, ['M-m', 'Enter']);
    assert.deepEqual(writes, [['running', request.text]]);
  });

test('force close only accepts the reviewed manual AGY queue and preserves held messages', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-held-close-'));
  const thread = randomUUID();
  const queue = new AntigravityQueue(root, async () => { throw Error('must not send'); });
  t.after(async () => { queue.close(); await rm(root, { recursive: true, force: true }); });
  const held = { id: randomUUID(), text: 'draft', state: 'manual', issue: 'input_unverified', thread };
  const write = (rows) => writeFile(join(root, thread + '.json'), JSON.stringify(rows));
  await write([held]);
  const revision = queue.reviewClose(thread).heldRevision;
  const agent = { id: 'example', pane: { key: '1.2.3.4' }, kind: 'antigravity', state: 'idle', thread };
  const args = { scope: 'agent', agent: agent.id, pane: agent.pane.key };
  const local = Object.create(LocalNode.prototype);
  let closed = 0;
  Object.assign(local, { antigravityQueue: queue, catalog: async () => ({ agents: [agent] }),
    antigravityQueueSource: () => true, dispatchRequest: () => ++closed });
  const { AgentOperations } = await import('../agent-operations.mjs');
  local.operations = new AgentOperations();
  const close = () => local.request('close-target', args);
  await assert.rejects(close(), { code: 'close_queue_pending' });
  args.heldClose = { revision, thread };
  agent.state = 'working';
  await assert.rejects(close());
  agent.state = 'idle';
  await write([held, { ...held, id: randomUUID() }]);
  await assert.rejects(close(), { code: 'close_queue_changed' });
  for (const state of ['waiting', 'probing', 'attempted']) {
    await write([{ ...held, state }]);
    assert.equal(queue.reviewClose(thread).heldRevision, null);
    await assert.rejects(close());
  }
  assert.equal(closed, 0);
  await write([held]);
  await close();
  assert.equal(closed, 1);
  assert.equal(queue.items(thread)[0].text, 'draft');
});
