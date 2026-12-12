import { createHash } from 'node:crypto';
import { codexControlSocket, readCodexQueue } from './codex-control.mjs';

const [, , thread, digest] = process.argv;
try {
  const environment = { ...process.env };
  delete environment.WORKBENCH_WEB_CODEX_SOCKET;
  const queue = await readCodexQueue(codexControlSocket(environment), thread);
  const found = queue.some(({ text, attachments }) => attachments === 0
    && createHash('sha256').update(text).digest('hex') === digest);
  process.exitCode = found ? 0 : 1;
} catch {
  process.exitCode = 1;
}
