import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Failure } from './state.mjs';

export function codexControlSocket(env) {
  const home = env.CODEX_HOME || join(homedir(), '.codex');
  return env.WORKBENCH_WEB_CODEX_SOCKET || join(home, 'app-server-control', 'app-server-control.sock');
}

export function readControl(path, message, read) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket('ws://localhost/', {
      createConnection: () => createConnection(path), handshakeTimeout: 2000,
      maxPayload: 16 * 1024 * 1024,
    });
    let id = 0;
    let pending;
    let settled = false;
    const timeout = setTimeout(() => finish(new Error()), 2500);
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (pending) pending.reject(error || new Error());
      socket.terminate();
      if (error) reject(error instanceof Failure ? error : new Failure(503, message));
      else resolve(result);
    }
    function send(data) {
      socket.send(JSON.stringify(data), (error) => { if (error) finish(error); });
    }
    function request(method, params) {
      return new Promise((resolveRequest, rejectRequest) => {
        if (settled) return rejectRequest(new Error('Connection closed'));
        pending = { id: ++id, resolve: resolveRequest, reject: rejectRequest };
        send({ id, method, params });
      });
    }
    socket.on('error', finish);
    socket.on('close', () => finish(new Error()));
    socket.on('message', (raw) => {
      let response;
      try { response = JSON.parse(raw); } catch (error) { finish(error); return; }
      if (settled || !pending || response?.id !== pending.id || response.method) return;
      const { resolve: receive, reject: fail } = pending;
      pending = undefined;
      if (response.error || !response.result) fail(Object.assign(new Error(), {
        code: response.error?.code, data: response.error?.data,
      }));
      else receive(response.result);
    });
    socket.once('open', async () => {
      try {
        await request('initialize', { clientInfo: { name: 'workbench-web', version: '1' }, capabilities: { experimentalApi: true } });
        send({ method: 'initialized' });
        finish(null, await read(request, () => !settled));
      } catch (error) { finish(error); }
    });
  });
}

export function readCodexQueue(path, threadId) {
  return readControl(path, 'The message queue is unavailable.', async (request) => {
    const items = new Map();
    const cursors = new Set();
    let cursor;
    do {
      const { data, nextCursor } = await request('thread/queue/list', { threadId, limit: 50, ...(cursor && { cursor }) });
      if (!Array.isArray(data)) throw new Error();
      for (const entry of data) {
        if (typeof entry?.id !== 'string' || !Array.isArray(entry.input)) throw new Error();
        const text = entry.input.filter((part) => part?.type === 'text' && typeof part.text === 'string')
          .map(({ text }) => text).join('\n');
        const attachments = entry.input.filter((part) => part?.type && part.type !== 'text').length;
        items.set(entry.id, { id: entry.id, text, attachments });
      }
      if (!nextCursor) return [...items.values()];
      if (typeof nextCursor !== 'string' || cursors.has(nextCursor)) throw new Error();
      cursors.add(nextCursor);
      cursor = nextCursor;
    } while (cursor);
  });
}

export function codexDispatchRelease(path, threadId, { allowUnloaded = false, allowActive = false } = {}) {
  return readControl(path, 'The current Executor queue could not be verified.', async (request) => {
    const { data, nextCursor } = await request('thread/queue/list', { threadId, limit: 1 });
    if (!Array.isArray(data)) throw new Error();
    if (data.length || nextCursor != null) return 'queued';
    // The server removes a queue item after starting its turn. Read the
    // thread after the queue so a just-consumed assignment cannot look idle.
    const { thread } = await request('thread/read', { threadId });
    if (thread?.id !== threadId) return 'not-idle';
    if (thread.status?.type === 'idle') return 'idle';
    if (allowActive && thread.status?.type === 'active') return 'active';
    return allowUnloaded && thread.status?.type === 'notLoaded' ? 'unloaded' : 'not-idle';
  });
}

const goalStatuses = new Set(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']);

export function readCodexGoal(path, threadId) {
  return readControl(path, 'The conversation goal is unavailable.', async (request) => {
    const { goal } = await request('thread/goal/get', { threadId });
    if (goal === null) return null;
    if (goal?.threadId !== threadId || typeof goal.objective !== 'string' || !goalStatuses.has(goal.status)) throw new Error();
    return { objective: goal.objective, status: goal.status };
  });
}
