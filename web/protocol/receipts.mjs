// Unified prompt delivery receipt and submission disposition contract.
// Combines Orca's AgentPromptReceipts stage/incarnation model with Botmux's
// RunnerSubmissionDisposition retry-safety classification.

export const SUBMISSION_STAGES = Object.freeze([
  'input_accepted',
  'turn_started',
  'incarnation_replaced',
  'unconfirmed',
  'unsupported',
]);

export const SUBMISSION_DISPOSITIONS = Object.freeze([
  'submitted',
  'untouched',
  'flushed_invalid',
  'dirty_unknown',
]);

/** Only untouched writes and proven-invalid flushed frames may retry in the same generation. */
export function canRetrySameGeneration(disposition) {
  return disposition === 'untouched' || disposition === 'flushed_invalid';
}

export function createReceipt({
  requestId,
  provider,
  processIncarnation,
  generation,
  baselineWorkingSequence = 0,
  baselinePermissionSequence = 0,
  baselineExplicitWorkingStartedAt = null,
  observation = 'supported',
  createdAt = Date.now(),
}) {
  if (typeof requestId !== 'string' || !requestId) throw new TypeError('requestId is required');
  if (!Number.isInteger(generation) || generation < 0) throw new TypeError('generation must be a non-negative integer');
  const supported = observation === 'supported';
  return {
    requestId,
    provider: supported ? String(provider || 'unknown') : 'unsupported',
    observation: supported ? 'supported' : 'unsupported',
    processIncarnation: String(processIncarnation || ''),
    generation,
    baselineWorkingSequence,
    baselinePermissionSequence,
    baselineExplicitWorkingStartedAt,
    stages: supported ? ['input_accepted'] : ['input_accepted', 'unsupported'],
    createdAt,
  };
}

/**
 * Evaluate observed activity against a receipt baseline.
 * Returns a new receipt with updated terminal stage when proven, or null if still pending.
 */
export function evaluateReceipt(receipt, binding, activity, { timedOut = false } = {}) {
  if (!receipt || receipt.observation !== 'supported') return receipt;
  if (receipt.stages.includes('turn_started')
      || receipt.stages.includes('incarnation_replaced')
      || receipt.stages.includes('unconfirmed')) {
    return receipt;
  }
  if (!binding
      || binding.processIncarnation !== receipt.processIncarnation
      || binding.generation !== receipt.generation) {
    return {
      ...receipt,
      observation: 'incarnation_replaced',
      stages: [...receipt.stages, 'incarnation_replaced'],
    };
  }
  if (activity) {
    const lifecycleStarted = Number.isInteger(activity.workingSequence)
      && activity.workingSequence > receipt.baselineWorkingSequence;
    const hookStarted = typeof activity.explicitWorkingStartedAt === 'number'
      && activity.explicitWorkingStartedAt > (receipt.baselineExplicitWorkingStartedAt ?? -1);
    if (lifecycleStarted || hookStarted) {
      return {
        ...receipt,
        stages: [...receipt.stages, 'turn_started'],
        confirmedBy: hookStarted ? 'hook' : 'lifecycle',
      };
    }
  }
  if (timedOut) {
    return {
      ...receipt,
      stages: [...receipt.stages, 'unconfirmed'],
    };
  }
  return null;
}

export class DeliveryReceiptTracker {
  #receipts = new Map();
  #maxEntries;

  constructor({ maxEntries = 512 } = {}) {
    this.#maxEntries = maxEntries;
  }

  #key(processIncarnation, generation, requestId) {
    return `${processIncarnation}\0${generation}\0${requestId}`;
  }

  register(input) {
    const receipt = createReceipt(input);
    const key = this.#key(receipt.processIncarnation, receipt.generation, receipt.requestId);
    this.#receipts.set(key, receipt);
    while (this.#receipts.size > this.#maxEntries) {
      const oldest = this.#receipts.keys().next().value;
      this.#receipts.delete(oldest);
    }
    return receipt;
  }

  get(processIncarnation, generation, requestId) {
    return this.#receipts.get(this.#key(processIncarnation, generation, requestId)) ?? null;
  }

  observe(receipt, binding, activity, options) {
    const next = evaluateReceipt(receipt, binding, activity, options);
    if (!next) return null;
    const key = this.#key(receipt.processIncarnation, receipt.generation, receipt.requestId);
    if (this.#receipts.has(key)) this.#receipts.set(key, next);
    return next;
  }

  forget(processIncarnation, generation, requestId) {
    return this.#receipts.delete(this.#key(processIncarnation, generation, requestId));
  }

  size() {
    return this.#receipts.size;
  }
}
