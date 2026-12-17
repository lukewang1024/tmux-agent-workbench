import { claudeAuthentication, localDeliver, localReadback, terminalReadback, traexAuthentication } from './executor-readback.mjs';
import { readFile } from 'node:fs/promises';

try {
  if (process.argv[2] === '--capabilities') {
    process.stdout.write(JSON.stringify({ acpDelivery: 1, traexFirstScreen: 1 }));
    process.exit(0);
  }
  if (process.argv[2] === '--claude-models') {
    const { readClaudeConversationModels } = await import('./launch-adapters.mjs');
    process.stdout.write(JSON.stringify(await readClaudeConversationModels(process.env)));
    process.exit(0);
  }
  const request = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const result = request.action === 'deliver'
    ? await localDeliver(request.kind, request.state, request.pid, request.cwd, request.text, request.deliveryId)
    : ['antigravity', 'dsh', 'pi'].includes(request.kind)
    ? await localReadback(request.kind, request.state, request.pid, request.cwd)
    : terminalReadback(request.kind, request.screen);
  if (!result) throw new Error('Unsupported provider');
  if (request.kind === 'claude' && result.authenticated !== false) {
    result.authenticated = await claudeAuthentication(request.pid, request.cwd);
  }
  if (request.kind === 'traex' && result.inputReady && request.checkAccount === true) {
    result.authenticated = await traexAuthentication(request.pid, request.cwd);
  }
  process.stdout.write(JSON.stringify(result));
} catch {
  process.exitCode = 1;
}
