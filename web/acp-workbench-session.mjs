import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { imageType } from './file-preview.mjs';
import { discoverLocalSession, sessionControl } from './local-agent-session.mjs';
import { Failure, workbenchState } from './state.mjs';
import { hasThread } from './history.mjs';

const readLimit = 32 * 1024 * 1024;
const imageLimit = 1024 * 1024;
const profiles = { antigravity: 'agy-acp', dsh: 'dsh-live' };

export function archivedAcpSource(source, thread, kind) {
  const profile = profiles[kind];
  if (!profile || !source?.socket || !hasThread(thread) || source.id !== thread) return null;
  const path = join(workbenchState, profile, thread + '.jsonl');
  return source.filename === path ? { id: thread, filename: path, acpArchive: true } : null;
}

async function records(source) {
  if (!source.acpArchive) await sessionControl(source, 'status');
  const path = await realpath(source.filename).catch(() => null);
  if (path !== source.filename) throw new Failure(404, 'Agent history is unavailable.');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
      throw new Failure(404, 'Agent history is unavailable.');
    }
    const { size } = info;
    if (size > readLimit) throw new Failure(409, 'Agent history exceeds the read limit.');
    const bytes = Buffer.alloc(size);
    const { bytesRead } = await file.read(bytes);
    return bytes.toString('utf8', 0, bytesRead).split('\n').slice(0, -1).flatMap((line) => {
      try {
        const row = JSON.parse(line);
        if (Number.isSafeInteger(row.id) && ['user', 'assistant'].includes(row.role) && typeof row.text === 'string') return [row];
      } catch { /* An incomplete chunk does not produce a visible row. */ }
      return [];
    });
  } finally { await file.close(); }
}

export const acpWorkbenchSession = Object.freeze({
  required: true,
  discover(agent) { return discoverLocalSession(agent, profiles[agent.kind]); },
  features(source) {
    if (!source?.socket) return;
    const { images, interrupt, permission } = source.features || {};
    return { images: images === true, interrupt: interrupt === true, permission: permission === true };
  },
  async page(source, before) {
    const messages = (await records(source)).filter(({ id }) => !(before > 0) || id < before);
    const page = messages.slice(-35).map(({ id, role, text, time, attachments }) => ({
      id, role, text, time, ...(attachments?.length && { images: attachments.length, imagePlaceholderIds: [] }),
    }));
    return { messages: page, before: page.length < messages.length ? page[0].id : null };
  },
  async image(source, message, index) {
    const unavailable = () => new Failure(404, 'Image is unavailable.');
    if (!Number.isSafeInteger(message) || message < 1 || !Number.isSafeInteger(index) || index < 0 || index > 2) throw unavailable();
    const mime = (await records(source)).find(({ id, role }) => id === message && role === 'user')?.attachments?.[index];
    if (!mime) throw unavailable();
    const path = join(dirname(source.filename), source.id + '.' + message + '.' + index + '.img');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
    if (!file) throw unavailable();
    try {
      const { size } = await file.stat();
      if (!size || size > imageLimit) throw unavailable();
      const bytes = await file.readFile();
      if (bytes.length !== size || imageType(bytes) !== mime) throw unavailable();
      return { mime, content: bytes.toString('base64') };
    } finally { await file.close(); }
  },
});
