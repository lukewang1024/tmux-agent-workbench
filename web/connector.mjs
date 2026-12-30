import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { promptBodyLimit } from './prompt-images.mjs';
import { requirePeerTaskCall, startTaskBridge, taskBridgeRequest } from './shared-tasks.mjs';
import { Failure, parseOrigin } from './state.mjs';
import { reconcileRules } from './agent-rules.mjs';

export const nodeProtocol = '1';
export const nodeReplyLimit = 2 * 1024 * 1024;
const headers = (id, credential) => ({
  'x-workbench-node': id,
  'x-workbench-protocol': nodeProtocol,
  authorization: 'Bearer ' + credential,
});

export async function enrollNode(gateway, invite) {
  const origin = parseOrigin(gateway).origin;
  const response = await fetch(origin + '/node/enroll', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ invite }),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Failure(response.status, 'Node pairing failed. Check the gateway and invitation.');
  return { ...await response.json(), gateway: origin };
}

function send(socket, value, maxBytes = Infinity) {
  if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 2 * 1024 * 1024) {
    throw new Failure(503, 'Connection is unavailable.');
  }
  const payload = JSON.stringify(value);
  if (Buffer.byteLength(payload) > maxBytes) {
    throw new Failure(413, 'The node response exceeds the supported size.');
  }
  socket.send(payload);
}

function fitHistoryReply(id, result) {
  const { messages } = result ?? {};
  if (!Array.isArray(messages) || messages.length === 0) return result;
  // Reserve space for the envelope and the exclusive numeric cursor. Retain
  // the newest complete records so a subsequent page resumes at the cut.
  const envelope = Buffer.byteLength(JSON.stringify({ id, result: { ...result, messages: [], before: Number.MAX_SAFE_INTEGER } }));
  let bytes = envelope;
  let first = messages.length;
  let retained = messages;
  while (first > 0) {
    const message = messages[first - 1];
    let size = Buffer.byteLength(JSON.stringify(message));
    // A single oversized Thought can still pass through as a marked preview.
    if (size + envelope > nodeReplyLimit && typeof message.thoughtText === 'string') {
      const { thoughtText, ...preview } = message;
      size = Buffer.byteLength(JSON.stringify(preview));
      if (retained === messages) retained = messages.slice();
      retained[first - 1] = preview;
    }
    if (first < messages.length) size++;
    if (bytes + size > nodeReplyLimit) break;
    bytes += size;
    first--;
  }
  if (first === 0) return retained === messages ? result : { ...result, messages: retained };
  if (first === messages.length) return result;
  const before = messages[first].id;
  if (!Number.isSafeInteger(before) || before <= 0) return result;
  return {
    ...result,
    messages: retained.slice(first),
    before,
    ...(result.stopped && { stopped: result.stopped.filter((id) => id >= before) }),
    ...(result.turnTimings && { turnTimings: result.turnTimings.filter(({ id }) => id >= before) }),
  };
}

export class RemoteNode {
  pending = new Map();

  constructor(socket, removed, current = () => true, rulesPublication) {
    this.socket = socket;
    this.authorized = () => {
      try { return current(); } catch { return false; }
    };
    socket.on('message', (data) => {
      if (!this.authorized()) { socket.terminate(); return; }
      try {
        const message = JSON.parse(data);
        if (message.rules === 'publication' && rulesPublication
            && typeof message.id === 'string' && /^[a-f0-9-]{36}$/.test(message.id)) {
          try {
            send(socket, { id: message.id, rules: 'publication', result: rulesPublication() }, 17 * 1024);
          } catch {
            send(socket, { id: message.id, rules: 'publication', error: true });
          }
          return;
        }
        const record = this.pending.get(message.id);
        if (!record) return;
        this.pending.delete(message.id);
        clearTimeout(record.timer);
        if (message.error) {
          const { status, message: reason, code } = message.error;
          const errorStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502;
          record.reject(new Failure(errorStatus, typeof reason === 'string' ? reason.slice(0, 300) : 'The node operation failed.',
            typeof code === 'string' && /^[a-z_]{1,48}$/.test(code) ? code : undefined));
        } else record.resolve(message.result);
      } catch {
        socket.close(1002, 'Invalid node reply');
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      for (const record of this.pending.values()) {
        clearTimeout(record.timer);
        record.reject(new Failure(503, 'The node disconnected.'));
      }
      this.pending.clear();
      removed();
    });
  }

  request(method, args = {}) {
    if (!this.authorized()) {
      this.socket.terminate();
      return Promise.reject(new Failure(503, 'The node credential has been revoked.'));
    }
    if (this.pending.size >= 64) return Promise.reject(new Failure(429, 'The node is busy.'));
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Failure(504, 'The node did not respond.'));
      }, ['switch-agent', 'switch-agent-handoff'].includes(method) ? 50_000 : method === 'agent-switch-options' ? 25_000
        : method === 'usage' ? 25_000 : ['launch', 'add-subdirection'].includes(method) ? 105_000 : 10_000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        send(this.socket, { id, method, args });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
}

async function sendTaskRequest(gateway, config, input, signal) {
  const response = await fetch(gateway.origin + '/node/tasks', {
    method: 'POST',
    headers: { ...headers(config.id, config.credential), 'content-type': 'application/json' },
    body: JSON.stringify(taskBridgeRequest(input)),
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
  });
  const reply = await response.json();
  if (!response.ok) {
    throw new Failure(response.status, typeof reply.error === 'string' ? reply.error : 'The task gateway rejected the request.');
  }
  if (!Object.hasOwn(reply, 'result')) throw new Failure(502, 'Invalid task gateway response.');
  return reply.result;
}

export async function runConnector(config, local, signal, { sharedTasks = false } = {}) {
  const gateway = parseOrigin(config.gateway);
  if (signal.aborted) return;
  const bridge = sharedTasks && await startTaskBridge(local, 'connector', (input) => sendTaskRequest(gateway, config, input, signal));
  try {
    await maintainConnection(gateway, config, local, signal, sharedTasks);
  } finally {
    if (bridge) await bridge.close();
  }
}

async function maintainConnection(gateway, config, local, signal, sharedTasks) {
  const protocol = gateway.protocol === 'https:' ? 'wss:' : 'ws:';
  const destination = protocol + '//' + gateway.host + '/node/control';
  let backoff = 500;
  while (!signal.aborted) {
    const connected = await new Promise((resolve) => {
      const socket = new WebSocket(destination, {
        headers: headers(config.id, config.credential),
        maxPayload: promptBodyLimit + 1024, handshakeTimeout: 10_000, perMessageDeflate: false,
      });
      let online = false;
      let inFlight = 0;
      let lastPing = Date.now();
      let rulesReport;
      let nextRulesCheck = 0;
      let checkingRules = false;
      let pendingRules;
      const connection = new AbortController();
      const publication = () => new Promise((resolve) => {
        const id = randomUUID();
        const timeout = setTimeout(() => {
          pendingRules = null;
          resolve(undefined);
        }, 3000);
        const complete = (result) => {
          clearTimeout(timeout);
          pendingRules = null;
          resolve(result);
        };
        pendingRules = { id, complete };
        try { send(socket, { id, rules: 'publication' }); } catch { complete(undefined); }
      });
      const refreshRules = async () => {
        if (!online || checkingRules || Date.now() < nextRulesCheck) return;
        nextRulesCheck = Date.now() + 30_000;
        checkingRules = true;
        try {
          rulesReport = await reconcileRules(gateway, config, headers(config.id, config.credential),
            local, connection.signal, publication);
        } finally {
          checkingRules = false;
        }
      };
      const stop = () => socket.terminate();
      signal.addEventListener('abort', stop, { once: true });
      const timer = setInterval(() => {
        local.cleanup();
        if (Date.now() - lastPing > 35_000) socket.terminate();
        else void refreshRules();
      }, 5000);
      socket.on('ping', () => { lastPing = Date.now(); });
      socket.on('open', () => {
        online = true;
        process.stderr.write('Workbench node connected: ' + config.id + '\n');
        void refreshRules();
      });
      socket.on('error', () => {});
      socket.on('close', () => {
        clearInterval(timer);
        connection.abort();
        pendingRules?.complete(undefined);
        signal.removeEventListener('abort', stop);
        local.close();
        resolve(online);
      });
      socket.on('message', async (data) => {
        let packet;
        try { packet = JSON.parse(data); } catch { socket.close(1002, 'Invalid request'); return; }
        if (packet?.rules === 'publication') {
          if (pendingRules?.id === packet.id) pendingRules.complete(packet.result);
          return;
        }
        if (typeof packet?.id !== 'string' || typeof packet.method !== 'string' || !packet.args) return;
        if (inFlight >= 32) {
          try { send(socket, { id: packet.id, error: { status: 429, message: 'The node is busy.' } }); } catch {}
          return;
        }
        inFlight++;
        try {
          let result;
          if (packet.method === 'kanban-call') {
            if (!sharedTasks) throw new Failure(400, 'Shared tasks are disabled on this node.');
            requirePeerTaskCall(packet.args, config.id);
            result = await local.kanbanCall(packet.args);
          } else {
            if (!sharedTasks && ['executor-handoff-source', 'executor-handoff-target'].includes(packet.method)) {
              throw new Failure(400, 'Shared tasks are disabled on this node.');
            }
            result = await local.request(packet.method, packet.args);
            if (!sharedTasks && packet.method === 'catalog' && result?.executorHandoff) {
              const { executorHandoff, ...catalog } = result;
              result = catalog;
            }
            if (packet.method === 'catalog' && rulesReport?.node === config.id) {
              result = { ...result, rules: rulesReport };
            }
          }
          if (packet.method === 'history') result = fitHistoryReply(packet.id, result);
          send(socket, { id: packet.id, result }, nodeReplyLimit);
        } catch (error) {
          try {
            send(socket, { id: packet.id, error: error instanceof Failure
              ? { status: error.status, message: error.message.slice(0, 300), code: error.code }
              : { status: 502, message: 'Workbench could not complete the node operation.' } }, nodeReplyLimit);
          } catch {}
        } finally {
          inFlight--;
        }
      });
    });
    if (connected) backoff = 500;
    try { await delay(backoff + Math.random() * 250, undefined, { signal }); } catch { break; }
    backoff = Math.min(backoff * 2, 15_000);
  }
}
