import { createHash } from 'node:crypto';
import { queueFiles } from './state-db.mjs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { withAntigravityLock } from './antigravity-native-terminal.mjs';
import { hasThread } from './history.mjs';
import { Failure, readJson, writeJson } from './state.mjs';

const outstanding = (entry) => ['waiting', 'probing', 'attempted', 'manual'].includes(entry.state);
// Old admission failures have no delivery attempt. Keep them recoverable, but
// never release an existing FIFO tail behind a paused head or a user hold.
const failedAdmission = (entry) => entry.state === 'manual' && !entry.barrier && ['terminal_process', 'input_unverified'].includes(entry.issue);
const pending = (entry) => outstanding(entry) && !(entry.detached && failedAdmission(entry));
const runnable = (entry) => entry?.state === 'waiting' && entry.issue !== 'cursor';
const inputCheckWindow = 30_000;
const receiptWait = 15_000;
const maxPending = 32;
const queueReceipt = (entry) => ({ queued: true, queueId: entry.id, submittedAt: entry.queuedAt,
  ...(entry.state === 'manual' && { manual: true }) });

// Only permanently paused messages can survive a confirmed close. Never
// allow a worker, pending send or ambiguous terminal write through this path.
function heldRevision(thread, entries) {
  const held = entries.filter(outstanding);
  if (!held.length || !held.every((item) => item.state === 'manual')) return null;
  return createHash('sha256').update(JSON.stringify([thread, held])).digest('hex');
}

export class AntigravityQueue {
  #directory;
  #advance;
  #timer;
  #activeProbe;
  #running = false;
  #closed = false;

  constructor(directory, advance) {
    this.#directory = directory;
    this.#advance = advance;
    this.#timer = setInterval(() => void this.poll(), 1_500).unref();
  }

  close() {
    this.#closed = true;
    clearInterval(this.#timer);
  }

  #file(thread) {
    if (!hasThread(thread)) throw new Failure(400, 'Invalid Antigravity queue thread.');
    return join(this.#directory, thread.toLowerCase() + '.json');
  }

  #locked(thread, operation) {
    const filename = this.#file(thread);
    return withAntigravityLock(filename + '.lock', () => {
      const entries = readJson(filename, []);
      return operation(entries, () => writeJson(filename, entries, { durable: true }));
    });
  }

  async enqueue(prompt, refusal) {
    const result = await this.#locked(prompt.thread, (entries, save) => {
      const old = entries.find(({ id }) => id === prompt.id);
      if (old) {
        if (old.fingerprint !== prompt.fingerprint) throw new Failure(409, 'A message request ID was reused with different content.');
        if (old.state === 'removed') throw new Failure(409, 'This queued message was removed.', 'agy_queue_removed');
        return queueReceipt(old);
      }
      // Check duplicates first: a lost reply must not turn an accepted request
      // into a second message when the agent state changes.
      const active = entries.filter(pending);
      if (active.every(failedAdmission)) {
        for (const item of active) item.detached = true;
      }
      if (refusal || entries.filter(pending).some((item) => item.state === 'probing' || item.state === 'manual'
          || item.state === 'waiting' && ['target', 'cursor'].includes(item.issue)
          || item.state === 'attempted' && Date.now() - item.attemptedAt >= receiptWait)) {
        throw new Failure(409, 'Antigravity cannot deliver this message automatically. Nothing was queued.', 'agy_queue_unavailable');
      }
      if (entries.filter(pending).length >= maxPending) {
        throw new Failure(409, 'The Antigravity message queue is full.', 'agy_queue_full');
      }
      const entry = { ...prompt, state: 'waiting', queuedAt: Date.now() };
      entries.push(entry);
      save();
      return queueReceipt(entry);
    });
    void this.poll();
    return result;
  }

  whenEmpty(thread, send) {
    return this.#locked(thread, (entries) => {
      if (entries.some((item) => pending(item) && !failedAdmission(item))) {
        throw new Failure(409, 'Add this message to the Antigravity queue to preserve delivery order.', 'agy_queue_waiting');
      }
      return send();
    });
  }

  reviewClose(thread) {
    const entries = readJson(this.#file(thread), []);
    return { thread, items: this.#describe(entries), heldRevision: heldRevision(thread, entries) };
  }

  withHeldMessages(thread, revision, close) {
    return this.#locked(thread, (entries) => {
      if (!revision || heldRevision(thread, entries) !== revision) {
        throw new Failure(409, 'The message queue changed. Review Close Agent again.', 'close_queue_changed');
      }
      // Leave the records in their original thread, including attachments.
      return close();
    });
  }

  items(thread) {
    return this.#describe(readJson(this.#file(thread), []));
  }

  #describe(entries) {
    return entries.filter(outstanding).map(({ id, text, images, state, issue, attemptedAt, barrier, steer }) => ({
      id, text, attachments: images?.length || 0, agyQueue: barrier ? 'manual' : state === 'probing' ? (id === this.#activeProbe ? 'probing' : 'cursor')
        : state === 'waiting' && steer && !issue ? 'steering'
        : state === 'waiting' || state === 'manual' ? issue || state
        : Date.now() - attemptedAt >= receiptWait ? 'unconfirmed' : 'confirming',
    }));
  }

  async hold(thread, id, issue) {
    if (!hasThread(id)) throw new Failure(400, 'Invalid queued message ID.');
    return this.#locked(thread, (entries, save) => {
      const entry = entries.find(pending);
      if (entry?.id !== id.toLowerCase() || !['waiting', 'probing', 'manual'].includes(entry.state)) {
        throw new Failure(409, 'The first queued message has changed. Refresh the queue.');
      }
      if (entry.state !== 'manual') {
        entry.barrier = true;
        entry.state = 'manual';
        if (issue) entry.issue = issue;
        else delete entry.issue;
        delete entry.attemptedAt;
        save();
      }
      return { held: true };
    });
  }

  async resume(thread, id) {
    if (!hasThread(id)) throw new Failure(400, 'Invalid queued message ID.');
    const result = await this.#locked(thread, (entries, save) => {
      const entry = entries.find(pending);
      if (entry?.id !== id.toLowerCase() || !(entry.state === 'probing' || entry.state === 'waiting' && entry.issue === 'cursor')) {
        throw new Failure(409, 'The paused message has changed. Refresh the queue.');
      }
      entry.state = 'waiting';
      delete entry.issue;
      delete entry.attemptedAt;
      save();
      return { resumed: true };
    });
    void this.poll();
    return result;
  }

  async remove(thread, id, unconfirmed) {
    if (!hasThread(id)) throw new Failure(400, 'Invalid queued message ID.');
    return this.#locked(thread, (entries, save) => {
      const index = entries.findIndex((entry) => entry.id === id.toLowerCase());
      const entry = entries[index];
      if (!entry || !outstanding(entry) || entry.state === 'attempted'
          && (!unconfirmed || Date.now() - entry.attemptedAt < receiptWait)) {
        throw new Failure(409, 'The queued message has changed. Refresh the queue.');
      }
      entries[index] = { id: entry.id, fingerprint: entry.fingerprint, queuedAt: entry.queuedAt, state: 'removed' };
      save();
      return { text: entry.text };
    });
  }

  async poll() {
    if (this.#running || this.#closed) return;
    this.#running = true;
    try {
      const files = queueFiles(this.#directory) ?? await readdir(this.#directory).catch(() => []);
      for (const file of files) {
        if (this.#closed) break;
        const thread = file.slice(0, -5);
        if (!file.endsWith('.json') || !hasThread(thread) || !runnable(readJson(this.#file(thread), []).find(pending))) continue;
        await this.#locked(thread, async (entries, save) => {
          if (this.#closed) return;
          const index = entries.findIndex(pending);
          if (index < 0 || !runnable(entries[index])) return;
          const entry = entries[index];
          const requireOpen = () => {
            if (this.#closed) throw new Failure(503, 'The Antigravity queue worker is shutting down.');
            if (entry.state === 'manual') throw new Failure(409, 'The message is held for manual sending.');
          };
          const holdManually = (issue) => {
            if (entry.state === 'manual' && entry.issue === issue) return;
            // A catalog refresh can briefly lose the state between Working and
            // Idle. Only recheck untouched input. Never replay a probe or write.
            if (issue === 'input_unverified' && entry.state === 'waiting' && !entry.attemptedAt) {
              if (!entry.checkUntil) {
                entry.checkUntil = Date.now() + inputCheckWindow;
                entry.issue = 'probing';
                save();
              }
              if (Date.now() < entry.checkUntil) return;
            }
            delete entry.checkUntil;
            // An interrupted probe or write requires explicit reconciliation.
            entry.barrier = entry.state === 'probing' || entry.state === 'attempted';
            entry.state = 'manual';
            entry.issue = issue;
            delete entry.attemptedAt;
            save();
          };
          const mark = () => {
            requireOpen();
            // Persist the attempt before touching the composer. After a lost
            // outcome, a later identical native entry cannot prove delivery.
            Object.assign(entry, { state: 'attempted', attemptedAt: Date.now() });
            delete entry.issue;
            save();
          };
          const beginProbe = () => {
            requireOpen();
            // A parent setting change can already own this pause. A nested
            // cursor check must keep it until the entire change has finished.
            if (entry.state === 'probing') return;
            const previous = entry.state;
            entry.state = 'probing';
            save();
            this.#activeProbe = entry.id;
            return () => {
              if (entry.state !== 'probing') return;
              entry.state = previous;
              save();
              this.#activeProbe = undefined;
            };
          };
          // A restart must not silently extend the recovery window.
          if (entry.checkUntil && Date.now() >= entry.checkUntil) return holdManually('input_unverified');
          let result;
          try { result = await this.#advance(entry, mark, beginProbe, holdManually); }
          finally { this.#activeProbe = undefined; }
          if (entry.state === 'manual') return;
          if (result?.manual) return holdManually(result.manual);
          if (entry.state === 'probing') return;
          if (entry.checkUntil) {
            delete entry.checkUntil;
            save();
          }
          if (result?.ordinal) {
            entries[index] = { id: entry.id, fingerprint: entry.fingerprint, queuedAt: entry.queuedAt,
              state: 'observed', ordinal: result.ordinal };
            save();
          } else if (result?.notWritten) {
            entry.state = 'waiting';
            entry.issue = result.issue;
            delete entry.attemptedAt;
            save();
          } else if (entry.state === 'waiting' && result?.issue !== entry.issue) {
            entry.issue = result?.issue;
            save();
          }
        }).catch(() => {});
      }
    } catch {
      // The request remains durable and a subsequent poll can recover it.
    } finally { this.#running = false; }
  }
}
