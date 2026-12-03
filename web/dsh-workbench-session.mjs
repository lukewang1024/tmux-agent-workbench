import { open, realpath } from 'node:fs/promises';
import { discoverLocalSession, sessionControl } from './local-agent-session.mjs';
import { Failure } from './state.mjs';

const readLimit = 32 * 1024 * 1024;
export const dshWorkbenchSession = Object.freeze({
  required: true,
  discover: (agent) => discoverLocalSession(agent, 'dsh-live'),
  async page(source, before) {
    const status = await sessionControl(source, 'status');
    const path = await realpath(source.filename).catch(() => null);
    if (!status || path !== source.filename) throw new Failure(404, 'DeepSeek Harness history is unavailable.');
    const file = await open(path, 'r');
    try {
      const { size } = await file.stat();
      if (size > readLimit) throw new Failure(409, 'DeepSeek Harness history exceeds the read limit.');
      const data = Buffer.alloc(size);
      const { bytesRead } = await file.read(data);
      const text = data.subarray(0, bytesRead).toString('utf8');
      const messages = text.split('\n').slice(0, -1).flatMap((line) => {
        try {
          const row = JSON.parse(line);
          return Number.isSafeInteger(row.id) && ['user', 'assistant'].includes(row.role) && typeof row.text === 'string'
            && (!(before > 0) || row.id < before) ? [row] : [];
        } catch { return []; }
      });
      const page = messages.slice(-35);
      return { messages: page, before: page.length < messages.length ? page[0].id : null };
    } finally { await file.close(); }
  },
  // DSH uses sequential timeline IDs. The receipt timestamp provides a lower
  // bound for matching optimistic messages during the first history refresh.
});
