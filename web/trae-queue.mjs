import { execFile } from 'node:child_process';
import { mkdir, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Failure, writeJson } from './state.mjs';

const run = promisify(execFile);
const accepted = /^Queued message ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) for thread ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.$/im;
const uncertain = () => new Failure(503, 'Could not confirm the TraeX queue. Check the Agent terminal before sending again.', 'trae_queue_unconfirmed');

export async function enqueueTraePrompt({ directory, requestId, fingerprint, thread, text, prepare }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, requestId.toLowerCase() + '.json');
  const saved = await readFile(path, 'utf8').catch((error) => error.code === 'ENOENT' ? undefined : null);
  if (saved !== undefined) {
    let receipt;
    try { receipt = JSON.parse(saved); } catch { throw uncertain(); }
    if (!receipt) throw uncertain();
    if (receipt.fingerprint !== fingerprint) throw new Failure(409, 'A message request ID was reused with different content.');
    if (receipt.result) return receipt.result;
    throw uncertain();
  }
  const { executable, cwd, env, after } = await prepare();
  // Record the attempt before contacting the native queue. The CLI creates its
  // own message ID and cannot deduplicate a retry after an ambiguous failure.
  let file;
  try {
    file = await open(path, 'wx', 0o600);
    await file.writeFile(JSON.stringify({ fingerprint }));
    await file.sync();
  } catch { throw uncertain(); }
  finally { await file?.close(); }
  let output;
  try {
    ({ stdout: output } = await run(executable, ['queue', '--thread', thread, '--message=' + text],
      { cwd, env, timeout: 2500, maxBuffer: 32 * 1024 }));
  } catch { throw uncertain(); }
  const resultId = output.match(accepted);
  if (!resultId || resultId[2] !== thread) throw uncertain();
  const result = { queued: true, queueId: resultId[1], submittedAt: Date.now(), ...(after !== undefined && { after }) };
  // Losing the confirmation can retain the attempt without allowing a second
  // enqueue, even when the connector process is replaced.
  try { writeJson(path, { fingerprint, result }); } catch {}
  return result;
}
