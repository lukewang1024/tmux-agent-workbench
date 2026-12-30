// Item-level relay ack floor for lossless streaming reconnects.
// Modeled after Orca's codex-relay-ack-floor.ts: open streamed items hold the ack floor
// until completed (or swept by turn end / thread close). If MAX_OPEN_ITEMS is reached,
// the oldest item is released with an explicit cut marker so replays never duplicate saved lines.

export const MAX_OPEN_RELAY_ITEMS = 256;

const STREAMED_ITEM_TYPES = new Set([
  'agentMessage',
  'reasoning',
  'commandExecution',
  'fileChange',
  'mcpToolCall',
]);

export class RelayAckFloor {
  #maxOpenItems;
  /** Insertion order matches sequence order. Map key -> { seq, threadId, itemId, turnId } */
  #open = new Map();
  /** Cut markers retained for ack responses until the item actually completes. */
  #cuts = new Map();
  #lastSeq = 0;

  constructor({ maxOpenItems = MAX_OPEN_RELAY_ITEMS } = {}) {
    this.#maxOpenItems = maxOpenItems;
  }

  #key(threadId, itemId) {
    return `${threadId}\0${itemId}`;
  }

  observe(seq, message) {
    if (!Number.isInteger(seq) || seq <= 0) return this.status();
    if (seq > this.#lastSeq) this.#lastSeq = seq;
    const method = message?.method;
    const params = message?.params ?? {};
    const threadId = typeof params.threadId === 'string' ? params.threadId : undefined;
    const turnId = typeof params.turnId === 'string' ? params.turnId : null;

    if (method === 'item/started' && threadId && params.item?.id && STREAMED_ITEM_TYPES.has(params.item.type)) {
      const key = this.#key(threadId, params.item.id);
      if (!this.#open.has(key)) {
        this.#open.set(key, { seq, threadId, itemId: params.item.id, turnId });
      }
      while (this.#open.size > this.#maxOpenItems) {
        const [oldestKey, oldest] = this.#open.entries().next().value;
        this.#open.delete(oldestKey);
        if (this.#cuts.size >= this.#maxOpenItems) this.#cuts.delete(this.#cuts.keys().next().value);
        this.#cuts.set(oldestKey, {
          kind: 'item_cut',
          turnId: oldest.turnId,
          threadId: oldest.threadId,
          itemId: oldest.itemId,
          throughSeq: seq,
        });
      }
    } else if (method === 'item/completed' && threadId && params.item?.id) {
      const key = this.#key(threadId, params.item.id);
      this.#open.delete(key);
      this.#cuts.delete(key);
    } else if ((method === 'turn/completed' || method === 'turn/aborted') && threadId) {
      for (const [key, entry] of this.#open) {
        if (entry.threadId === threadId && (turnId === null || entry.turnId === null || entry.turnId === turnId)) {
          this.#open.delete(key);
        }
      }
      for (const [key, cut] of this.#cuts) {
        if (cut.threadId === threadId && (!turnId || !cut.turnId || cut.turnId === turnId)) this.#cuts.delete(key);
      }
    } else if (method === 'thread/closed' && threadId) {
      for (const [key, entry] of this.#open) {
        if (entry.threadId === threadId) this.#open.delete(key);
      }
      for (const [key, cut] of this.#cuts) {
        if (cut.threadId === threadId) this.#cuts.delete(key);
      }
    }
    return this.status();
  }

  status() {
    const oldest = this.#open.values().next().value;
    return {
      ackFloor: oldest ? oldest.seq - 1 : this.#lastSeq,
      openCount: this.#open.size,
      cuts: [...this.#cuts.values()].map(({ turnId, ...cut }) => cut),
    };
  }
}

// The history API returns snapshots with stable, increasing message IDs.
// Keep the last mutable row inside the replay window until the turn settles.
export class HistoryReplay {
  #floor = new RelayAckFloor();
  #last = -1;

  commit(threadId, page) {
    const active = page.turn?.state === 'running';
    const last = page.messages.at(-1);
    for (const row of page.messages) {
      if (!Number.isSafeInteger(row.id) || row.id < 0) continue;
      this.#last = Math.max(this.#last, row.id);
      const pending = row.tools?.some((tool) => tool.state === 'running')
        || (active && row === last && row.role === 'assistant');
      const item = { id: String(row.id), type: row.tools?.length ? 'commandExecution' : 'agentMessage' };
      this.#floor.observe(row.id + 1, { method: pending ? 'item/started' : 'item/completed',
        params: { threadId, item } });
    }
    if (page.turn && !active) {
      this.#floor.observe(this.#last + 1, { method: 'turn/completed', params: { threadId } });
    }
  }

  async recover(page, read, current) {
    if (this.#last < 0 || !page.before) return page;
    const floor = this.#floor.status().ackFloor;
    const anchor = Math.min(this.#last, floor);
    const batches = [page];
    let cursor = page.before;
    // Bound work on a reconnect. For larger gaps leave a working "load older"
    // cursor at the oldest recovered page instead of skipping to stale history.
    while (Number.isSafeInteger(cursor) && cursor > anchor && batches.length < 8) {
      if (!current()) return;
      const earlier = await read(cursor);
      if (!current()) return;
      if (earlier.before != null && (!Number.isSafeInteger(earlier.before) || earlier.before >= cursor)) {
        throw new Error('History cursor did not advance.');
      }
      batches.push(earlier);
      cursor = earlier.before;
    }
    if (batches.length === 1) return page;
    batches.reverse();
    const messages = new Map();
    for (const batch of batches) for (const row of batch.messages) messages.set(row.id, row);
    return { ...page, messages: [...messages.values()], gapBefore: cursor > anchor ? cursor : null,
      turnTimings: batches.flatMap((batch) => batch.turnTimings || []),
      stopped: batches.flatMap((batch) => batch.stopped || []) };
  }
}
