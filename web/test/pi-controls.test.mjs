import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sessionControl } from '../local-agent-session.mjs';
import { LocalNode } from '../tmux.mjs';

test('Pi sends current and next-turn text, guards drafts, and stops only the matching generation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-controls-'));
  const handlers = new Map();
  const sender = [];
  const thread = randomUUID();
  let draft = '';
  let aborted = 0;
  const ctx = { cwd: dir, hasUI: true, isIdle: () => false,
    ui: { getEditorText: () => draft }, sessionManager: { getSessionId: () => thread, getLeafId: () => 'leaf',
      getSessionFile: () => join(dir, thread + '.jsonl') }, abort: () => { aborted++; } };
  const extension = join(dir, 'extension.mjs');
  await copyFile(new URL('../pi-workbench-extension.mjs', import.meta.url), extension);
  (await import(extension)).default({ on: (key, fn) => handlers.set(key, fn), getThinkingLevel: () => 'low',
    sendUserMessage: (parts, opts) => sender.push([parts[0].text, opts.deliverAs]) });
  const node = new LocalNode({});
  t.after(async () => { node.close(); await handlers.get('session_shutdown')(); await rm(dir, { recursive: true }); });
  handlers.get('session_start')({}, ctx);
  await delay(10);
  const source = { ...JSON.parse(await readFile(join(dir, process.pid + '.json'))), socket: join(dir, process.pid + '.sock') };
  const entry = { kind: 'pi', thread, state: 'working', id: 'fixture', pane: { key: '1.2.3.4' } };
  node.agentHistories.set(entry, source);
  node.agentProcesses.set(entry, { pid: process.pid });
  node.chatAgent = async () => entry;
  node.agentScreen = async () => null;
  node.verify = async () => entry.pane;
  node.journal = { available: () => true, replay: () => null, begin: () => ({ finish: () => {} }) };
  handlers.get('agent_start')({}, ctx);
  const status = await node.settings({ summary: true });
  assert.ok(status.followUpReady && status.steerReady && status.interruptTurnId === status.steerTurnId);
  const args = { agent: entry.id, pane: entry.pane.key, thread, turnId: status.steerTurnId, requestId: randomUUID(), text: 'now' };
  assert.equal((await node.steerPrompt(args)).localAdmission, true);
  await assert.rejects(node.steerPrompt(args));
  assert.equal((await node.steerPrompt({ ...args, requestId: randomUUID(), text: 'later', followUp: true })).followUp, true);
  assert.deepEqual(sender, [['now', 'steer'], ['later', 'followUp']]);
  draft = 'keep';
  await assert.rejects(node.steerPrompt({ ...args, requestId: randomUUID() }));
  await assert.rejects(node.interrupt(args));
  draft = '';
  assert.equal((await node.interrupt(args)).accepted, true);
  handlers.get('agent_end')({ messages: [{ stopReason: 'aborted' }] }, ctx);
  assert.equal((await sessionControl(source, 'status')).interruptResult.state, 'cancelled');
  handlers.get('agent_start')({}, ctx);
  await assert.rejects(node.interrupt(args));
  assert.equal(aborted, 1);
});
