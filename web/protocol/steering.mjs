// Steering outcome contract, strict send->turn ownership, and unknown-outcome generation fence.
// Combines Orca's AcpSessionSteering / structuredAgentSessionSendTurn with Botmux's
// codex-app-runner fenceUnknown safety invariant.

export const STEERING_OUTCOMES = Object.freeze([
  'injected',
  'promptRequired',
  'turnEndRequired',
  'failed',
]);

export const SEND_OWNERSHIP_KINDS = Object.freeze([
  'unsent',
  'edited',
  'pending',
  'turn',
  'shared',
  'refused',
  'none',
]);

/**
 * Determine which root turn a client send strictly owns without guessing.
 * A turn is marked 'shared' whenever another send may have entered it.
 *
 * journal: {
 *   items: Array<{ itemId, kind: 'submission' | 'turn', clientMessageId?, turnId?, state?, openedBy? }>,
 *   submissions: Array<{
 *     clientMessageId,
 *     queuedMessageId?,
 *     payloadFingerprint?,
 *     dispatchState: 'pending' | 'accepted' | 'rejected' | 'unknown',
 *     rejection?: { kind?: string, failure?: boolean },
 *     answeredInTurn?: { turnItemId: string },
 *     recovered?: boolean,
 *     plannedTurnItemId?: string,
 *   }>
 * }
 */
export function resolveSendTurnOwnership(journal, send) {
  const submissions = Array.isArray(journal?.submissions) ? journal.submissions : [];
  const items = Array.isArray(journal?.items) ? journal.items : [];
  const { clientMessageId, fingerprint } = send ?? {};

  const submission = submissions.findLast((entry) => entry.queuedMessageId === clientMessageId)
    ?? submissions.find((entry) => entry.clientMessageId === clientMessageId);
  if (!submission) return { kind: 'unsent' };

  if (submission.queuedMessageId === clientMessageId
      && fingerprint !== undefined
      && submission.payloadFingerprint !== fingerprint) {
    return { kind: 'edited' };
  }

  const openedIndex = items.findIndex((item) => item.kind === 'turn' && item.openedBy === submission.clientMessageId);
  if (openedIndex >= 0) {
    const turn = items[openedIndex];
    const contaminated = submissions.some((other) => {
      if (other.clientMessageId === submission.clientMessageId) return false;
      if (other.answeredInTurn?.turnItemId === turn.itemId) return true;
      if (other.plannedTurnItemId === turn.itemId && other.dispatchState !== 'rejected') return true;
      return false;
    });
    return contaminated
      ? { kind: 'shared', turnItemId: turn.itemId, state: turn.state }
      : { kind: 'turn', turnItemId: turn.itemId, state: turn.state };
  }

  switch (submission.dispatchState) {
    case 'rejected':
      if (submission.rejection?.failure === true) {
        return { kind: 'refused', rejection: submission.rejection };
      }
      if (submission.queuedMessageId === clientMessageId || submission.rejection?.kind === 'hostRestarted') {
        return { kind: 'unsent' };
      }
      return { kind: 'none' };
    case 'accepted':
      if (submission.answeredInTurn?.turnItemId) {
        const joined = items.find((item) => item.kind === 'turn' && item.itemId === submission.answeredInTurn.turnItemId);
        return { kind: 'shared', ...(joined && { turnItemId: joined.itemId, state: joined.state }) };
      }
      if (submission.plannedTurnItemId) return { kind: 'shared' };
      return { kind: 'pending' };
    case 'unknown':
      return submission.recovered ? { kind: 'none' } : { kind: 'pending' };
    case 'pending':
    default:
      return { kind: 'pending' };
  }
}

/**
 * Freezes a runner generation whenever a turn/start or turn/steer outcome is ambiguous.
 * Prevents duplicate admissions even when a CLI does not deduplicate client submission IDs
 * (for example, TraeX 0.225.0 documents that TurnSteerParams.submissionId does not deduplicate).
 */
export class GenerationFence {
  #generation = 1;
  #fenced = null;

  get generation() {
    return this.#generation;
  }

  get fenced() {
    return this.#fenced !== null;
  }

  get reason() {
    return this.#fenced;
  }

  fenceUnknown(operation, category, detail = {}) {
    if (!this.#fenced) {
      this.#fenced = {
        generation: this.#generation,
        operation: String(operation),
        category: String(category),
        detail,
        fencedAt: Date.now(),
      };
    }
    return this.#fenced;
  }

  assertOpen() {
    if (this.#fenced) {
      const error = new Error(`Generation ${this.#generation} is fenced after ambiguous ${this.#fenced.operation} (${this.#fenced.category})`);
      error.code = 'generation_fenced';
      error.fence = this.#fenced;
      throw error;
    }
  }

  advanceGeneration() {
    this.#generation += 1;
    this.#fenced = null;
    return this.#generation;
  }
}
