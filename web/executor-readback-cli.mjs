import { claudeAuthentication, localReadback, terminalReadback } from './executor-readback.mjs';
import { readFile } from 'node:fs/promises';

try {
  const request = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const result = ['antigravity', 'dsh', 'pi'].includes(request.kind)
    ? await localReadback(request.kind, request.state, request.pid, request.cwd)
    : terminalReadback(request.kind, request.screen);
  if (!result) throw new Error('Unsupported provider');
  if (request.kind === 'claude' && result.authenticated !== false) {
    result.authenticated = await claudeAuthentication(request.pid, request.cwd);
  }
  process.stdout.write(JSON.stringify(result));
} catch {
  process.exitCode = 1;
}
