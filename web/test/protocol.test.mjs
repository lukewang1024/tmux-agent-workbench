import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CapabilityProbeCache,
  DeliveryReceiptTracker,
  GenerationFence,
  Osc7501Parser,
  RelayAckFloor,
  TraexRpcAdapter,
  canRetrySameGeneration,
  classifyTraexServerRequest,
  classifyTraexSubmissionResult,
  parseTraexVersion,
  resolveHookPrecedence,
  resolveSendTurnOwnership,
  supportsTraexCanonicalHistory,
  supportsTraexQueue,
  supportsTraexTerminalReadback,
} from '../protocol/index.mjs';

test('receipts track input_accepted -> turn_started, incarnation_replaced, and unconfirmed', () => {
  const tracker = new DeliveryReceiptTracker();
  const binding = { processIncarnation: 'p1', generation: 2 };
  const receipt = tracker.register({
    requestId: 'req-1',
    provider: 'traex',
    ...binding,
    baselineWorkingSequence: 4,
    baselineExplicitWorkingStartedAt: 100,
  });
  assert.deepEqual(receipt.stages, ['input_accepted']);
  assert.equal(tracker.observe(receipt, binding, { workingSequence: 4, explicitWorkingStartedAt: 100 }), null);

  const started = tracker.observe(receipt, binding, { workingSequence: 5, explicitWorkingStartedAt: 100 });
  assert.deepEqual(started.stages, ['input_accepted', 'turn_started']);
  assert.equal(started.confirmedBy, 'lifecycle');

  const receipt2 = tracker.register({ requestId: 'req-2', provider: 'traex', ...binding });
  const replaced = tracker.observe(receipt2, { processIncarnation: 'p2', generation: 2 }, null);
  assert.equal(replaced.observation, 'incarnation_replaced');
  assert.deepEqual(replaced.stages, ['input_accepted', 'incarnation_replaced']);

  const receipt3 = tracker.register({ requestId: 'req-3', provider: 'traex', ...binding });
  const unconfirmed = tracker.observe(receipt3, binding, null, { timedOut: true });
  assert.deepEqual(unconfirmed.stages, ['input_accepted', 'unconfirmed']);

  assert.equal(canRetrySameGeneration('untouched'), true);
  assert.equal(canRetrySameGeneration('flushed_invalid'), true);
  assert.equal(canRetrySameGeneration('submitted'), false);
  assert.equal(canRetrySameGeneration('dirty_unknown'), false);
});

test('capability cache coalesces concurrent probes and expires by TTL', async () => {
  let clock = 1000;
  let calls = 0;
  const cache = new CapabilityProbeCache({ ttlMs: 500, now: () => clock });
  const target = { host: 'local', cli: 'traex', binPath: '/usr/bin/traex', version: '0.225.0' };
  const [a, b] = await Promise.all([
    cache.resolve(target, async () => ({ call: ++calls })),
    cache.resolve(target, async () => ({ call: ++calls })),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(cache.get(target), { call: 1 });
  clock += 500;
  assert.equal(cache.get(target), undefined);
  cache.set(target, { call: 99 });
  cache.invalidateCli('traex');
  assert.equal(cache.get(target), undefined);
});

test('osc7501 shadow parser handles split chunks, aliases, and keeps probes silent by default', () => {
  const shadow = new Osc7501Parser();
  assert.equal(shadow.probeReplyEnabled, false);
  const part1 = shadow.push('hello \x1b]7501;sta');
  const part2 = shadow.push('te=blocked:app=traecli:reason=permission:msg=approve bash\x07world');
  assert.equal(part1.display + part2.display, 'hello world');
  assert.deepEqual(part1.events, []);
  assert.equal(part2.events.length, 1);
  assert.deepEqual(part2.events[0], {
    kind: 'status',
    state: 'blocked',
    app: 'traecli',
    agentKind: 'traex',
    blockKind: 'permission',
    msg: 'approve bash',
  });

  const probeShadow = shadow.push('\x1b]7501;?\x1b\\');
  assert.equal(probeShadow.events[0].kind, 'probe');
  assert.deepEqual(probeShadow.replies, []);

  const replying = new Osc7501Parser({ probeReplyEnabled: true });
  const probeActive = replying.push('\x1b]7501;?\x07');
  assert.deepEqual(probeActive.replies, ['\x1b]7501;ok\x07']);
});

test('osc7501 oversized frame is neutralized without leaking raw escape', () => {
  const parser = new Osc7501Parser({ maxBytes: 32 });
  const out = parser.push(`\x1b]7501;state=working:msg=${'x'.repeat(80)}\x07ok`);
  assert.equal(out.events.length, 0);
  assert.ok(out.display.includes('\u241b]7501;'));
  assert.ok(out.display.endsWith('ok'));
});

test('hook precedence handles antigravity missing permission hook and settled turn guard', () => {
  assert.equal(
    resolveHookPrecedence({
      hook: { origin: 'hook', agentKind: 'antigravity', state: 'working', receivedAt: 1000 },
      osc: { kind: 'status', agentKind: 'antigravity', state: 'waiting' },
      now: 1500,
    }).winner,
    'osc',
  );
  assert.equal(
    resolveHookPrecedence({
      hook: { origin: 'hook', agentKind: 'traex', state: 'working', receivedAt: 1000 },
      osc: { kind: 'status', agentKind: 'traex', state: 'idle' },
      now: 5000,
    }).winner,
    'hook',
  );
  assert.equal(
    resolveHookPrecedence({
      hook: { origin: 'hook', agentKind: 'traex', state: 'working', receivedAt: 1000 },
      osc: { kind: 'status', agentKind: 'traex', state: 'idle' },
      now: 121_000,
    }).winner,
    'osc',
  );
  assert.equal(
    resolveHookPrecedence({
      hook: { origin: 'hook', agentKind: 'traex', state: 'done', receivedAt: 2000 },
      osc: { kind: 'status', agentKind: 'traex', state: 'working' },
      oscWorkingSince: 1500,
      now: 200_000,
    }).winner,
    'hook',
  );
});

test('send->turn ownership distinguishes sole turn, shared turn, edited, refused, and hostRestarted', () => {
  const journal = {
    items: [{ itemId: 't1', kind: 'turn', openedBy: 'm1', state: 'completed' }],
    submissions: [
      { clientMessageId: 'm1', dispatchState: 'accepted' },
      { clientMessageId: 'm2', dispatchState: 'accepted', answeredInTurn: { turnItemId: 't1' } },
      { clientMessageId: 'm3', queuedMessageId: 'q3', payloadFingerprint: 'fp-new', dispatchState: 'pending' },
      { clientMessageId: 'm4', dispatchState: 'rejected', rejection: { kind: 'policy', failure: true } },
      { clientMessageId: 'm5', dispatchState: 'rejected', rejection: { kind: 'hostRestarted' } },
    ],
  };
  assert.equal(resolveSendTurnOwnership(journal, { clientMessageId: 'm1' }).kind, 'shared');
  assert.equal(resolveSendTurnOwnership({
    items: journal.items,
    submissions: [journal.submissions[0]],
  }, { clientMessageId: 'm1' }).kind, 'turn');
  assert.equal(resolveSendTurnOwnership(journal, { clientMessageId: 'q3', fingerprint: 'fp-old' }).kind, 'edited');
  assert.equal(resolveSendTurnOwnership(journal, { clientMessageId: 'm4' }).kind, 'refused');
  assert.equal(resolveSendTurnOwnership(journal, { clientMessageId: 'm5' }).kind, 'unsent');
  assert.equal(resolveSendTurnOwnership(journal, { clientMessageId: 'missing' }).kind, 'unsent');
});

test('traex version checks, steer classification, YOLO question guard, and GenerationFence', async () => {
  assert.deepEqual(parseTraexVersion('traecli 0.226.0\ninstallation: internal\n'), {
    raw: '0.226.0', major: 0, minor: 226, patch: 0,
  });
  assert.equal(supportsTraexCanonicalHistory('traecli 0.225.0'), true);
  assert.equal(supportsTraexCanonicalHistory('traecli 0.226.0'), true);
  assert.equal(supportsTraexCanonicalHistory('traecli 0.223.0'), false);
  assert.equal(supportsTraexTerminalReadback('0.221.0'), true);
  assert.equal(supportsTraexTerminalReadback('0.220.0'), false);
  assert.equal(supportsTraexQueue('0.211.1'), true);

  assert.equal(classifyTraexServerRequest('item/tool/requestUserInput', {}).autoApproveAllowed, false);
  assert.equal(classifyTraexServerRequest('mcpServer/elicitation/request', {}).autoApproveAllowed, false);
  assert.equal(classifyTraexServerRequest('item/permissions/requestApproval', {}).autoApproveAllowed, true);

  assert.equal(
    classifyTraexSubmissionResult(null, { data: { rejectionKind: 'activeTurnNotSteerable' } }).steeringOutcome,
    'turnEndRequired',
  );
  assert.equal(
    classifyTraexSubmissionResult(null, { data: { rejectionKind: 'noActiveTurn' } }).shouldFence,
    false,
  );
  assert.equal(
    classifyTraexSubmissionResult(null, new Error('socket hang up')).shouldFence,
    true,
  );

  const calls = [];
  const adapter = new TraexRpcAdapter({
    fence: new GenerationFence(),
    request: async (method, params) => {
      calls.push({ method, params });
      if (calls.length === 1) return { turnId: 'turn-1', submissionResult: { outcome: 'steered' } };
      throw new Error('timeout');
    },
  });
  const ok = await adapter.steerTurn({
    threadId: 'th-1',
    expectedTurnId: 'turn-1',
    input: [{ type: 'text', text: 'adjust' }],
    submissionId: 'sub-1',
  });
  assert.equal(ok.steeringOutcome, 'injected');
  assert.equal(ok.disposition, 'submitted');
  assert.equal(adapter.fence.fenced, false);

  const bad = await adapter.steerTurn({
    threadId: 'th-1',
    expectedTurnId: 'turn-1',
    input: [{ type: 'text', text: 'risky' }],
    submissionId: 'sub-2',
  });
  assert.equal(bad.disposition, 'dirty_unknown');
  assert.equal(adapter.fence.fenced, true);
  await assert.rejects(() => adapter.steerTurn({
    threadId: 'th-1',
    expectedTurnId: 'turn-1',
    input: [{ type: 'text', text: 'blocked' }],
  }), { code: 'generation_fenced' });
});

test('relay ack floor holds open streamed items and emits cut markers past cap', () => {
  const floor = new RelayAckFloor({ maxOpenItems: 2 });
  assert.equal(floor.observe(1, { method: 'item/started', params: { threadId: 't', turnId: 'u1', item: { id: 'i1', type: 'agentMessage' } } }).ackFloor, 0);
  assert.equal(floor.observe(2, { method: 'item/started', params: { threadId: 't', turnId: 'u1', item: { id: 'i2', type: 'commandExecution' } } }).ackFloor, 0);
  const cut = floor.observe(3, { method: 'item/started', params: { threadId: 't', turnId: 'u1', item: { id: 'i3', type: 'reasoning' } } });
  assert.equal(cut.ackFloor, 1);
  assert.deepEqual(cut.cuts, [{ kind: 'item_cut', threadId: 't', itemId: 'i1', throughSeq: 3 }]);
  const done = floor.observe(4, { method: 'item/completed', params: { threadId: 't', item: { id: 'i1' } } });
  assert.deepEqual(done.cuts, []);
  const swept = floor.observe(5, { method: 'turn/completed', params: { threadId: 't', turnId: 'u1' } });
  assert.equal(swept.openCount, 0);
  assert.equal(swept.ackFloor, 5);
});
