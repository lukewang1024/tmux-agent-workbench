import { codexDispatchRelease } from './codex-control.mjs';

const [, , socket, thread] = process.argv;
try {
  const outcome = await codexDispatchRelease(socket, thread);
  process.exitCode = { idle: 0, queued: 2, 'not-idle': 3 }[outcome] ?? 1;
} catch {
  process.exitCode = 1;
}
