import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const startedAt = Math.round(Date.now() - process.uptime() * 1000);
const maxFrame = 8 * 1024 * 1024;
const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export default function workbenchSession(pi) {
  const dir = dirname(fileURLToPath(import.meta.url));
  const socket = join(dir, process.pid + '.sock');
  const metadata = join(dir, process.pid + '.json');
  let context;
  let server;
  let busy = false;
  let turn;
  let interruptResult;
  const liveTurn = () => turn && turn.thread === identity().id && !turn.stopping && !context.isIdle();
  pi.on('agent_start', (_event, ctx) => {
    if (!context || ctx.sessionManager.getSessionId() !== identity().id) return;
    turn = { id: randomUUID(), thread: identity().id, sent: new Set() };
  });
  pi.on('agent_end', (event, ctx) => {
    if (!turn || turn.thread !== ctx.sessionManager.getSessionId()) return;
    if (turn.stopping) interruptResult = { id: turn.id,
      state: event.messages?.at(-1)?.stopReason === 'aborted' ? 'cancelled' : 'unconfirmed' };
    turn = undefined;
  });
  const deliveries = new Map();

  const identity = () => ({ id: context.sessionManager.getSessionId(), filename: context.sessionManager.getSessionFile(),
    pid: process.pid, cwd: context.cwd, startedAt,
    features: { steering: true, followUp: true, interrupt: typeof context.abort === 'function', interruptRequiresTurn: true } });
  const modelId = (model) => model && model.provider + '/' + model.id;
  const availableModels = () => context.scopedModels?.length
    ? context.scopedModels.map(({ model }) => model) : context.modelRegistry.getAvailable();
  const modelLevels = (model) => model.reasoning ? thinkingLevels.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    return mapped !== null && (mapped !== undefined || !['xhigh', 'max'].includes(level));
  }) : [];
  const status = () => ({ model: modelId(context.model), label: context.model?.id, effort: pi.getThinkingLevel(),
    interruptTurnId: liveTurn() ? turn.id : null, interruptResult,
    ...(liveTurn() && !busy && !context.ui.getEditorText().trim() && {
      steerReady: true, steerTurnId: turn.id, followUpReady: true,
    }),
    leaf: context.sessionManager.getLeafId(), inputReady: !busy && context.isIdle() && !context.ui.getEditorText().trim() });

  async function handle(request) {
    if (!context || request.thread !== identity().id) return { error: 'session_changed' };
    if (request.method === 'status') return status();
    if (request.method === 'steer' || request.method === 'interrupt') {
      if (!liveTurn() || request.turnId !== turn.id || busy || context.ui.getEditorText().trim()) return { error: 'turn_changed' };
      const current = turn;
      if (request.method === 'interrupt') {
        if (typeof context.abort !== 'function') return { error: 'unsupported' };
        current.stopping = true;
        context.abort();
        return { accepted: true, interruptResult };
      }
      if (typeof request.text !== 'string' || !request.text.trim() || Buffer.byteLength(request.text) > 16384
          || !/^[a-f0-9-]{36}$/i.test(request.deliveryId) || current.sent.has(request.deliveryId)) return { error: 'invalid_prompt' };
      current.sent.add(request.deliveryId);
      await pi.sendUserMessage([{ type: 'text', text: request.text }], {
        deliverAs: request.followUp === true ? 'followUp' : 'steer', expandPromptTemplates: false,
      });
      return { accepted: true, turnId: current.id };
    }
    if (request.method === 'models') {
      const models = await availableModels();
      const pinned = process.env.WORKBENCH_TRAE_BRIDGE_MODEL;
      return { models: models.filter((model) => !pinned || modelId(model) === 'workbench-trae/' + pinned)
        .map((model) => ({ id: modelId(model), label: model.id, efforts: modelLevels(model) })) };
    }
    const deliveryId = request.method === 'send' ? request.deliveryId : null;
    if (deliveryId != null && (typeof deliveryId !== 'string' || !/^[a-f0-9:-]{1,80}$/i.test(deliveryId))) {
      return { error: 'invalid_prompt' };
    }
    if (deliveries.has(deliveryId)) {
      return deliveries.get(deliveryId) === request.text ? { accepted: true } : { error: 'invalid_prompt' };
    }
    if (busy || !context.isIdle() || context.ui.getEditorText().trim()) return { error: 'input_unavailable' };
    busy = true;
    try {
      if (request.method === 'send') {
        if (typeof request.text !== 'string' || !Array.isArray(request.images)) return { error: 'invalid_prompt' };
        const content = request.text ? [{ type: 'text', text: request.text }] : [];
        if (request.images.length > 3 || request.text.length > 64 * 1024) return { error: 'invalid_prompt' };
        for (const { mime, content: data } of request.images) {
          if (!/^image\/(?:png|jpeg|gif|webp)$/.test(mime) || typeof data !== 'string' || data.length > 360_000) {
            return { error: 'invalid_prompt' };
          }
          content.push({ type: 'image', mimeType: mime, data });
        }
        const previous = context.sessionManager.getLeafId();
        pi.sendUserMessage(content);
        for (let count = 0; count < 30; count++) {
          if (!context || request.thread !== identity().id) return { error: 'session_changed' };
          if (context.sessionManager.getLeafId() !== previous || !context.isIdle()) {
            if (deliveryId != null) deliveries.set(deliveryId, request.text);
            return { accepted: true };
          }
          await delay(60);
        }
        return { error: 'request_failed' };
      }
      if (request.method === 'settings') {
        if (process.env.WORKBENCH_TRAE_BRIDGE_MODEL) return { error: 'fixed_model' };
        const model = (await availableModels()).find((candidate) => modelId(candidate) === request.model);
        if (!model || request.thread !== identity().id || !context.isIdle() || context.ui.getEditorText().trim()) {
          return { error: 'input_unavailable' };
        }
        if (request.effort && !modelLevels(model).includes(request.effort)) return { error: 'invalid_setting' };
        if (!await pi.setModel(model)) return { error: 'model_unavailable' };
        if (request.effort) pi.setThinkingLevel(request.effort);
        return status();
      }
      return { error: 'unsupported' };
    } finally { busy = false; }
  }

  function listen() {
    rmSync(socket, { force: true });
    server = createServer((connection) => {
      let size = 0;
      let chunks = [];
      connection.setTimeout(5000, () => connection.destroy());
      connection.on('error', () => {});
      connection.on('data', async (chunk) => {
        if (!chunks) return;
        size += chunk.length;
        if (size > maxFrame) { connection.destroy(); return; }
        chunks.push(chunk);
        if (!chunk.includes(10)) return;
        const frame = Buffer.concat(chunks);
        chunks = null;
        try {
          const result = await handle(JSON.parse(frame.toString('utf8')));
          connection.end(JSON.stringify(result) + '\n');
        } catch { connection.end('{"error":"request_failed"}\n'); }
      });
    });
    server.on('error', () => {});
    server.listen(socket, () => chmodSync(socket, 0o600));
    server.unref();
  }

  pi.on('session_start', (_event, ctx) => {
    if (!ctx.hasUI) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    turn = interruptResult = undefined;
    context = ctx;
    const temp = metadata + '.tmp';
    writeFileSync(temp, JSON.stringify(identity()), { mode: 0o600 });
    renameSync(temp, metadata);
    if (!server) listen();
  });
  pi.on('session_shutdown', async () => {
    turn = interruptResult = undefined;
    context = null;
    deliveries.clear();
    rmSync(metadata, { force: true });
    if (server) await new Promise((resolve) => server.close(resolve));
    server = null;
  });
}
