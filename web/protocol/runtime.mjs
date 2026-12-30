import { createHash } from 'node:crypto';
import { lstat, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readControl } from '../codex-control.mjs';
import { Failure } from '../state.mjs';
import { document } from '../state-db.mjs';
import { TraexRpcAdapter, supportsTraexCanonicalHistory } from './traex-adapter.mjs';
import { createReceipt } from './receipts.mjs';

const digest = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const unavailable = () => new Failure(409, 'The current turn cannot accept instructions. Refresh the conversation.', 'steer_unavailable');
const uncertain = () => new Failure(503, 'Delivery is unconfirmed. Check the conversation before continuing.', 'steer_unconfirmed');

export function incarnation(identity) {
  return identity && digest(identity.pid, identity.proc_start_ticks, identity.started_at_ticks);
}

// No message text, images, process environment or addresses are stored.
// The same database transaction reserves a request ID and, for steering,
// the current turn. Losing a reply must not result in another native write.
export class PromptJournal {
  constructor(root) { this.root = root; }

  replay(id, fingerprint) {
    const doc = document(join(this.root, 'prompt-receipts', id + '.json'));
    const previous = doc?.db.get.get(doc.key);
    if (!previous) return;
    const saved = JSON.parse(previous.body);
    if (saved.fingerprint !== fingerprint) throw new Failure(409, 'Message ID already used for another request.');
    if (!saved.result) throw uncertain();
    return saved.result;
  }

  begin(id, fingerprint, turn) {
    const doc = document(join(this.root, 'prompt-receipts', id + '.json'));
    if (!doc) {
      if (turn) throw unavailable();
      return {};
    }
    const { db, key } = doc;
    const lock = turn && 'prompt-receipts/turn-' + digest(...turn) + '.json';
    const claim = JSON.stringify({ fingerprint, at: Date.now() });
    return db.transaction(() => {
      const replay = this.replay(id, fingerprint);
      if (replay) return { replay };
      if (lock && !db.claim.run(lock, claim).changes) throw uncertain();
      if (!db.claim.run(key, claim).changes) throw uncertain();
      return {
        finish: (result) => db.transaction(() => {
          if (lock) db.release.run(lock, claim);
          if (!db.release.run(key, claim).changes) throw uncertain();
          if (result) db.put.run(key, JSON.stringify({ fingerprint, result }));
        }),
      };
    });
  }

  available() { return Boolean(document(join(this.root, 'prompt-receipts', 'probe.json'))); }
}

export function queueReceipt(requestId, provider, result) {
  if (!result?.queued) return result;
  return { ...result, protocolReceipt: { requestId, provider, stages: [result.manual ? 'held' : 'queued'] } };
}

export function accepted(requestId, entry, identity, result) {
  const receipt = createReceipt({ requestId, provider: entry.kind, processIncarnation: incarnation(identity),
    generation: 1, observation: identity ? 'supported' : 'unsupported' });
  return { ...result, protocolReceipt: receipt };
}

// Only use the daemon beside the process-bound canonical database. Never
// start another daemon, resume a thread, or try a terminal paste on failure.
export async function steeringSocket(source, thread) {
  if (source?.format !== 'trae-canonical' || !supportsTraexCanonicalHistory(source.cliVersion)
      || source.binding?.id !== thread || !source.binding.database) return;
  const path = join(dirname(source.binding.database), 'app-server-control', 'app-server-control.sock');
  const info = await lstat(path).catch(() => null);
  if (info?.isSocket() && info.uid === process.getuid() && await source.binding.verify()) return path;
}

async function activeThread(request, thread) {
  const { thread: live } = await request('thread/read', { threadId: thread, includeTurns: false });
  return live?.id === thread && live.status?.type === 'active'
    && Array.isArray(live.status.activeFlags) && !live.status.activeFlags.length;
}

export async function codexSteeringReady(path, thread) {
  const info = await stat(path).catch(() => null);
  if (!info?.isSocket() || info.uid !== process.getuid()) return false;
  return readControl(path, 'Unavailable Codex control.', (request) => activeThread(request, thread)).catch(() => false);
}

async function codexSteer(request, { threadId, expectedTurnId, submissionId, input, processIncarnation }) {
  try {
    const response = await request('turn/steer', { threadId, expectedTurnId, input, clientUserMessageId: submissionId });
    if (response.turnId !== expectedTurnId) return { disposition: 'dirty_unknown' };
    return { disposition: 'submitted', turnId: expectedTurnId, receipt: createReceipt({
      requestId: submissionId, provider: 'codex', processIncarnation, generation: 1,
    }) };
  } catch (error) {
    if (error.code === -32601 || error.data?.codexErrorInfo?.activeTurnNotSteerable) return { disposition: 'untouched' };
    throw error;
  }
}

export async function steer({ provider = 'traex', path, thread, turn, text, id, identity, verify, reserve }) {
  let attempted = false;
  let journal;
  try {
    return await readControl(path, 'Unavailable steering transport.', async (request, connected) => {
      if (!await activeThread(request, thread)) throw unavailable();
      const after = await verify();
      if (!connected()) throw unavailable();
      journal = reserve();
      if (journal.replay) return journal.replay;
      const adapter = provider === 'codex' ? { steerTurn: (params) => codexSteer(request, params) }
        : new TraexRpcAdapter({ request });
      attempted = true;
      const result = await adapter.steerTurn({
        threadId: thread, expectedTurnId: turn, submissionId: id,
        input: [{ type: 'text', text, text_elements: [] }], processIncarnation: incarnation(identity),
      });
      if (result.disposition === 'untouched') {
        journal.finish();
        attempted = false;
        throw unavailable();
      }
      if (result.disposition !== 'submitted' || result.turnId !== turn) throw uncertain();
      const response = { steered: true, turnId: turn, submittedAt: Date.now(), after, protocolReceipt: result.receipt };
      journal.finish(response);
      return response;
    });
  } catch (error) {
    if (attempted || error.code === 'steer_unconfirmed') throw uncertain();
    throw unavailable();
  }
}
