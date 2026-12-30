// First-class TraeX protocol adapter verified against `traecli 0.225.0` JSON Schema.
// Covers version/capability detection, safe turn/steer admission with GenerationFence,
// non-auto-approved user question requests, and TTL-cached capability probing.

import { CapabilityProbeCache } from './capability-cache.mjs';
import { GenerationFence } from './steering.mjs';
import { DeliveryReceiptTracker } from './receipts.mjs';

export const TRAEX_DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

const TRAEX_VERSION_RE = /^traecli\s+(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const RAW_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

// Verified TurnSubmissionRejectionKind values where the server explicitly did not admit the input.
export const SAFE_PRE_ACCEPT_REJECTIONS = Object.freeze(new Set([
  'superseded',
  'notIdle',
  'pendingTriggerTurn',
  'planMode',
  'noActiveTurn',
  'expectedTurnMismatch',
  'activeTurnNotSteerable',
  'outputSchemaMismatch',
  'emptyInput',
  'invalidRequest',
  'capacity',
  'policy',
]));

// Requests that must NEVER be auto-approved even when YOLO / bypass permissions are active.
export const TRAEX_NEVER_AUTO_APPROVE_METHODS = Object.freeze(new Set([
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
]));

export const TRAEX_APPROVAL_METHODS = Object.freeze(new Set([
  'item/permissions/requestApproval',
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
]));

export function parseTraexVersion(output) {
  const first = String(output ?? '').split(/\r?\n/u, 1)[0]?.trim() ?? '';
  const match = TRAEX_VERSION_RE.exec(first) ?? RAW_SEMVER_RE.exec(first);
  if (!match) return null;
  return {
    raw: `${match[1]}.${match[2]}.${match[3]}`,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/** Canonical SQLite history + first-prompt receipt introduced in traecli 0.225.0. */
export function supportsTraexCanonicalHistory(versionText) {
  const parsed = parseTraexVersion(versionText);
  return parsed !== null && compareSemver(parsed, { major: 0, minor: 225, patch: 0 }) >= 0;
}

/** Legacy terminal readback supported on traecli >= 0.221.0. */
export function supportsTraexTerminalReadback(versionText) {
  const parsed = parseTraexVersion(versionText);
  return parsed !== null && compareSemver(parsed, { major: 0, minor: 221, patch: 0 }) >= 0;
}

/** Queue SQLite table supported from traecli 0.211.1 onward. */
export function supportsTraexQueue(versionText) {
  const parsed = parseTraexVersion(versionText);
  return parsed !== null && compareSemver(parsed, { major: 0, minor: 211, patch: 1 }) >= 0;
}

export function buildTraexTurnSteerParams({ threadId, expectedTurnId, input, submissionId = null }) {
  if (typeof threadId !== 'string' || !threadId) throw new TypeError('threadId is required');
  if (typeof expectedTurnId !== 'string' || !expectedTurnId) throw new TypeError('expectedTurnId is required');
  if (!Array.isArray(input) || input.length === 0) throw new TypeError('input must be a non-empty array');
  return {
    threadId,
    expectedTurnId,
    input,
    ...(submissionId ? { submissionId } : {}),
  };
}

/**
 * Classify a TraeX turn/start or turn/steer response/rejection.
 * Maps to { steeringOutcome, disposition, shouldFence, rejectionKind }.
 * Remember: TraeX schema documents that submissionId does NOT deduplicate admissions,
 * so any ambiguous/transport/unknown error MUST fence the generation.
 */
export function classifyTraexSubmissionResult(response, error) {
  if (error) {
    const kind = error?.data?.rejectionKind
      ?? error?.data?.codexErrorInfo?.rejectionKind
      ?? (error?.data?.codexErrorInfo?.activeTurnNotSteerable ? 'activeTurnNotSteerable' : undefined)
      ?? error?.rejectionKind;
    if (error?.notDispatched === true) {
      return { steeringOutcome: 'failed', disposition: 'untouched', shouldFence: false, rejectionKind: kind ?? null };
    }
    if (typeof kind === 'string' && SAFE_PRE_ACCEPT_REJECTIONS.has(kind)) {
      const outcome = kind === 'activeTurnNotSteerable' || kind === 'notIdle' ? 'turnEndRequired' : 'promptRequired';
      return { steeringOutcome: outcome, disposition: 'untouched', shouldFence: false, rejectionKind: kind };
    }
    if (error?.code === -32601) {
      return { steeringOutcome: 'promptRequired', disposition: 'untouched', shouldFence: false, rejectionKind: 'unsupportedMethod' };
    }
    return { steeringOutcome: 'failed', disposition: 'dirty_unknown', shouldFence: true, rejectionKind: kind ?? 'unknown' };
  }

  const outcome = response?.submissionResult?.outcome;
  const rejectionKind = response?.submissionResult?.rejectionKind ?? null;
  if (outcome === 'steered' || outcome === 'started' || (!outcome && typeof response?.turnId === 'string')) {
    return { steeringOutcome: 'injected', disposition: 'submitted', shouldFence: false, turnId: response.turnId, rejectionKind: null };
  }
  if (outcome === 'rejected' && typeof rejectionKind === 'string' && SAFE_PRE_ACCEPT_REJECTIONS.has(rejectionKind)) {
    const next = rejectionKind === 'activeTurnNotSteerable' || rejectionKind === 'notIdle'
      ? 'turnEndRequired'
      : 'promptRequired';
    return { steeringOutcome: next, disposition: 'untouched', shouldFence: false, rejectionKind };
  }
  return { steeringOutcome: 'failed', disposition: 'dirty_unknown', shouldFence: true, rejectionKind: rejectionKind ?? 'unknown' };
}

/**
 * Classify a TraeX server->client RPC request.
 * User input questions and MCP elicitations must always surface to the user even in YOLO mode.
 */
export function classifyTraexServerRequest(method, params) {
  if (TRAEX_NEVER_AUTO_APPROVE_METHODS.has(method)) {
    return {
      category: method === 'item/tool/requestUserInput' ? 'question' : 'elicitation',
      autoApproveAllowed: false,
      method,
      params,
    };
  }
  if (TRAEX_APPROVAL_METHODS.has(method)) {
    return {
      category: 'approval',
      autoApproveAllowed: true,
      method,
      params,
    };
  }
  return {
    category: 'other',
    autoApproveAllowed: false,
    method,
    params,
  };
}

/**
 * Thin TraeX app-server RPC adapter integrating CapabilityProbeCache,
 * GenerationFence, and DeliveryReceiptTracker.
 */
export class TraexRpcAdapter {
  #request;
  #cache;
  #fence;
  #receipts;
  #timeoutMs;
  #host;
  #binPath;

  constructor({
    request,
    capabilityCache = new CapabilityProbeCache(),
    fence = new GenerationFence(),
    receipts = new DeliveryReceiptTracker(),
    timeoutMs = TRAEX_DEFAULT_REQUEST_TIMEOUT_MS,
    host = 'local',
    binPath = 'traex',
  }) {
    if (typeof request !== 'function') throw new TypeError('request transport function is required');
    this.#request = request;
    this.#cache = capabilityCache;
    this.#fence = fence;
    this.#receipts = receipts;
    this.#timeoutMs = timeoutMs;
    this.#host = host;
    this.#binPath = binPath;
  }

  get fence() { return this.#fence; }
  get receipts() { return this.#receipts; }
  get capabilityCache() { return this.#cache; }

  async probeCapabilities(versionText = '', { force = false } = {}) {
    const parsed = parseTraexVersion(versionText);
    return this.#cache.resolve(
      { host: this.#host, cli: 'traex', binPath: this.#binPath, version: parsed?.raw ?? 'unknown' },
      async () => ({
        version: parsed?.raw ?? null,
        canonicalHistory: supportsTraexCanonicalHistory(versionText),
        terminalReadback: supportsTraexTerminalReadback(versionText),
        sqliteQueue: supportsTraexQueue(versionText),
        osc7501Likely: parsed !== null && compareSemver(parsed, { major: 0, minor: 225, patch: 0 }) >= 0,
      }),
      { force },
    );
  }

  async steerTurn({ threadId, expectedTurnId, input, submissionId = null, processIncarnation = 'unknown' }) {
    this.#fence.assertOpen();
    const params = buildTraexTurnSteerParams({ threadId, expectedTurnId, input, submissionId });
    let response;
    let error;
    try {
      response = await this.#request('turn/steer', params, { timeoutMs: this.#timeoutMs });
    } catch (caught) {
      error = caught;
    }

    let classified = classifyTraexSubmissionResult(response, error);
    if (classified.disposition === 'submitted' && (classified.turnId !== expectedTurnId
        || response?.submissionResult?.outcome === 'started')) {
      classified = classifyTraexSubmissionResult(null, new Error('Unexpected steering receipt'));
    }
    const receipt = classified.disposition === 'submitted' && submissionId
      ? this.#receipts.register({
          requestId: submissionId,
          provider: 'traex',
          processIncarnation,
          generation: this.#fence.generation,
        })
      : null;

    if (classified.shouldFence) {
      this.#fence.fenceUnknown('turn/steer', classified.rejectionKind ?? 'unknown', { threadId, expectedTurnId, submissionId });
    }
    return { ...classified, receipt };
  }
}
