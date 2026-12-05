import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalNode } from '../tmux.mjs';

const thread = 'c5a27de3-936f-446e-9de1-797eaa1cfc00';
const otherThread = 'c5a27de3-936f-446e-9de1-797eaa1cfc01';
const requestId = 'c5a27de3-936f-446e-9de1-797eaa1cfc99';
const settings = { model: 'fixture-a', effort: 'high', permission: 'mode:ask' };
const image = (byte) => ({ mime: 'image/png',
  content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, byte]).toString('base64') });
const target = { agent: 'agent', thread, pane: '1.2.3.4' };

function sender(node, defaults = target) {
  return (change = {}) => {
    const args = { ...defaults, requestId, text: 'Fixture text', settings, images: [image(1), image(2)], ...change };
    return node.sendPrompt(args.agent, args.thread, args.text, args.pane, args.requestId, args.settings, args.images);
  };
}

test('a prompt ID shares one delivery and rejects a changed target, body, attachment or setting', async () => {
  const node = new LocalNode({});
  const { promise, resolve } = Promise.withResolvers();
  let deliveries = 0;
  node.deliverPrompt = async () => { deliveries++; return promise; };
  const send = sender(node);
  const first = send();
  const duplicate = send({ settings: { permission: settings.permission, effort: settings.effort, model: settings.model } });
  for (const changed of [
    { agent: 'other' }, { pane: '1.2.3.5' }, { thread: otherThread }, { thread: null }, { text: 'Another text' },
    { images: [image(2), image(1)] }, { images: [image(1), image(3)] }, { images: [] },
    { settings: { ...settings, model: 'fixture-b' } }, { settings: { ...settings, effort: 'low' } },
    { settings: { ...settings, permission: 'mode:approve' } }, { settings: null },
  ]) await assert.rejects(send(changed), { status: 409 }, JSON.stringify(changed));
  const receipt = { after: 123, settingsApplied: true };
  resolve(receipt);
  assert.deepEqual(await Promise.all([first, duplicate, send()]), [receipt, receipt, receipt]);
  assert.equal(deliveries, 1);
});

test('first-thread promotion is limited to the verified original process and the first bound thread', async () => {
  const node = new LocalNode({});
  const unbound = { thread: null };
  const changed = { thread: otherThread };
  const bound = { thread };
  const process = { pid: 42, started_at_ticks: 100 };
  node.agentProcesses.set(unbound, process);
  node.agentProcesses.set(bound, { ...process });
  node.agentProcesses.set(changed, { ...process, started_at_ticks: 101 });
  node.chatAgent = async (_agent, id) => id === thread ? bound : changed;
  let deliveries = 0;
  node.deliverPrompt = async (_agent, _thread, _text, _pane, _settings, _images, bind) => {
    deliveries++;
    bind(unbound);
    return { submittedAt: 123 };
  };
  const send = sender(node, { ...target, thread: null });
  const receipt = await send();
  await assert.rejects(send({ thread: otherThread }), { status: 409 });
  assert.deepEqual(await send({ thread }), receipt);
  node.agentProcesses.set(changed, process);
  await assert.rejects(send({ thread: otherThread }), { status: 409 });
  assert.deepEqual(await send(), receipt);
  assert.equal(deliveries, 1);
});

test('an explicit retry after a delivery rejection and a legacy request without an ID still work', async () => {
  const node = new LocalNode({});
  let attempts = 0;
  node.deliverPrompt = async () => {
    if (++attempts === 1) throw new Error('fixture delivery rejected');
    return { after: attempts };
  };
  const send = sender(node);
  await assert.rejects(send(), /fixture delivery rejected/);
  assert.deepEqual(await send(), { after: 2 });
  assert.deepEqual(await send({ requestId: undefined }), { after: 3 });
  assert.deepEqual(await send({ requestId: undefined }), { after: 4 });
  assert.deepEqual(await send(), { after: 2 });
});
