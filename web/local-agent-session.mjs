import { readFile, readlink, stat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { basename, isAbsolute, join } from 'node:path';
import { hasThread, sameProcess } from './process-identity.mjs';
import { Failure, workbenchState } from './state.mjs';

export async function discoverLocalSession(agent, profile, { includeNativeId = false } = {}) {
  const { process: identity, target } = agent;
  if (!Number.isSafeInteger(identity?.pid) || identity.pid < 1) return null;
  const { pid } = identity;
  const directory = join(workbenchState, profile);
  const marker = await readFile(join(directory, pid + '.json'), 'utf8').then(JSON.parse, () => null).catch(() => null);
  // Native sessions have no ACP marker. Only probe a process for a possible
  // binding, and still verify it before using any marker data.
  if (marker?.pid !== pid || !await sameProcess(identity)) return null;
  const socket = join(directory, pid + '.sock');
  const socketInfo = await stat(socket).catch(() => null);
  const cwd = process.platform === 'linux' ? await readlink('/proc/' + pid + '/cwd').catch(() => null) : target.current_path;
  if (cwd && marker.cwd === cwd && hasThread(marker.id) && isAbsolute(marker.filename || '')
      && (basename(marker.filename) === marker.id + '.jsonl' || basename(marker.filename).endsWith('_' + marker.id + '.jsonl'))
      && Math.abs(marker.startedAt - identity.started_at_ticks * 1000) < 3000
      && socketInfo?.isSocket() && socketInfo.uid === process.getuid?.() && !(socketInfo.mode & 0o077)) {
    return { id: marker.id, cwd, filename: marker.filename, socket,
      ...(includeNativeId && { nativeId: marker.nativeId }),
      ...(marker.features && { features: marker.features }) };
  }
  return null;
}

export function sessionControl(source, method, fields = {}) {
  if (!source?.socket) return Promise.reject(new Failure(409, 'Open this Agent terminal to control the session.'));
  return new Promise((resolve, reject) => {
    const socket = createConnection(source.socket);
    const unavailable = () => new Failure(409, 'The Agent session did not confirm the operation.');
    let chunks = '';
    socket.setEncoding('utf8');
    socket.setTimeout(4500, () => socket.destroy(unavailable()));
    socket.on('error', (error) => reject(error instanceof Failure ? error : unavailable()));
    socket.on('end', () => reject(unavailable()));
    socket.on('connect', () => socket.write(JSON.stringify({ ...fields, thread: source.id, method }) + '\n'));
    socket.on('data', (chunk) => {
      chunks += chunk;
      if (chunks.length > 512 * 1024) { socket.destroy(unavailable()); return; }
      if (!chunks.endsWith('\n')) return;
      try {
        const result = JSON.parse(chunks);
        if (result.error === 'input_unavailable') {
          reject(new Failure(409, 'Finish the draft in the terminal or wait for the active turn.', 'agent_terminal_draft'));
        } else if (result.error === 'session_unavailable') {
          reject(new Failure(409, 'This ACP session is read-only. Open a new Agent to continue.', 'agent_acp_unavailable'));
        } else if (result.error === 'turn_changed') {
          reject(new Failure(409, 'The active turn changed. Try again if it is still running.', 'acp_turn_changed'));
        } else if (result.error) reject(unavailable());
        else resolve(result);
      } catch { reject(unavailable()); }
      finally { socket.destroy(); }
    });
  });
}
