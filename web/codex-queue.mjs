import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Failure } from './state.mjs';

export function codexQueueSocket(env) {
  const home = env.CODEX_HOME || join(homedir(), '.codex');
  return env.WORKBENCH_WEB_CODEX_SOCKET || join(home, 'app-server-control', 'app-server-control.sock');
}

export function readCodexQueue(path, threadId) {
  return new Promise((resolve, reject) => {
    // The App Server control WebSocket is local and may have a path with spaces.
    const socket = new WebSocket('ws://localhost/', {
      createConnection: () => createConnection(path), handshakeTimeout: 2000,
      maxPayload: 16 * 1024 * 1024,
    });
    const items = new Map();
    const cursors = new Set();
    let id = 1;
    let settled = false;
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.terminate();
      if (error) reject(new Failure(503, 'The message queue is unavailable.'));
      else resolve([...items.values()]);
    }
    const timeout = setTimeout(() => finish(true), 2500);
    const send = (message) => socket.send(JSON.stringify(message), (error) => {
      if (error) finish(true);
    });
    socket.on('error', () => finish(true));
    socket.on('close', () => finish(true));
    socket.once('open', () => send({
      id, method: 'initialize',
      params: { clientInfo: { name: 'workbench-web', version: '1' }, capabilities: { experimentalApi: true } },
    }));
    function page(cursor) {
      send({ id: ++id, method: 'thread/queue/list', params: { threadId, limit: 50, ...(cursor && { cursor }) } });
    }
    socket.on('message', (raw) => {
      let response;
      try { response = JSON.parse(raw); } catch { finish(true); return; }
      if (response?.id !== id || response.method || settled) return;
      if (response.error || !response.result) { finish(true); return; }
      if (id === 1) {
        send({ method: 'initialized' });
        page();
        return;
      }
      const { data, nextCursor } = response.result;
      if (!Array.isArray(data)) { finish(true); return; }
      for (const entry of data) {
        if (typeof entry?.id !== 'string' || !Array.isArray(entry.input)) { finish(true); return; }
        const text = entry.input.filter((part) => part?.type === 'text' && typeof part.text === 'string')
          .map(({ text }) => text).join('\n');
        const attachments = entry.input.filter((part) => part?.type && part.type !== 'text').length;
        items.set(entry.id, { id: entry.id, text, attachments });
      }
      if (!nextCursor) { finish(false); return; }
      if (typeof nextCursor !== 'string' || cursors.has(nextCursor)) { finish(true); return; }
      cursors.add(nextCursor);
      page(nextCursor);
    });
  });
}
