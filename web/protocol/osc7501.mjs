// Shadow-mode OSC 7501 (Program Status Protocol) parser and hook precedence rules.
// By default probeReplyEnabled is false so Claude Code does not suppress window title glyphs.

export const OSC_7501_PREFIX = '\x1b]7501;';
export const MAX_OSC_7501_BYTES = 8 * 1024;
export const HOOK_SILENCE_FALLBACK_MS = 120_000;

export const APP_TO_AGENT_KIND = Object.freeze({
  'claude-code': 'claude',
  claude: 'claude',
  codex: 'codex',
  traecli: 'traex',
  trae: 'traex',
  traex: 'traex',
  'grok-build': 'grok',
  grok: 'grok',
  'kimi-code': 'kimi',
  kimi: 'kimi',
  'kiro-cli': 'kiro',
  kiro: 'kiro',
  'qodercli': 'qoder',
  'qoderclicn': 'qoder',
  vibe: 'mistral-vibe',
  pi: 'pi',
  omp: 'omp',
  antigravity: 'antigravity',
  agy: 'antigravity',
});

const KNOWN_STATES = new Set(['idle', 'working', 'blocked', 'waiting', 'done', 'error', 'clear']);

export function normalizeAppKind(app) {
  if (typeof app !== 'string') return undefined;
  const trimmed = app.trim().toLowerCase();
  return APP_TO_AGENT_KIND[trimmed] ?? (trimmed || undefined);
}

export function parseOsc7501Body(body) {
  const trimmed = String(body ?? '').trim();
  if (trimmed === '?') return { kind: 'probe' };
  const record = { kind: 'status' };
  for (const part of trimmed.split(/[:;]/u)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const value = part.slice(eq + 1).trim();
    if (!value) continue;
    if (key === 'state') record.state = KNOWN_STATES.has(value) ? value : 'unknown';
    else if (key === 'app') {
      record.app = value;
      record.agentKind = normalizeAppKind(value);
    } else if (key === 'status' || key === 'block' || key === 'reason') {
      record.blockKind = value;
    } else if (key === 'msg') {
      record.msg = value.slice(0, 512);
    } else if (key === 'progress') {
      record.progress = value.slice(0, 64);
    }
  }
  return record.state ? record : null;
}

/**
 * Stateful streaming OSC 7501 extractor.
 * Never swallows non-7501 escapes, and drops oversized/unterminated frames safely.
 */
export class Osc7501Parser {
  #pending = '';
  #maxBytes;
  #probeReplyEnabled;

  constructor({ maxBytes = MAX_OSC_7501_BYTES, probeReplyEnabled = false } = {}) {
    this.#maxBytes = maxBytes;
    this.#probeReplyEnabled = probeReplyEnabled === true;
  }

  get probeReplyEnabled() {
    return this.#probeReplyEnabled;
  }

  push(chunk) {
    const input = this.#pending + String(chunk ?? '');
    this.#pending = '';
    const events = [];
    const replies = [];
    let display = '';
    let cursor = 0;

    while (cursor < input.length) {
      const start = input.indexOf(OSC_7501_PREFIX, cursor);
      if (start < 0) {
        const tail = input.slice(cursor);
        let holdFrom = input.length;
        for (let n = Math.min(OSC_7501_PREFIX.length - 1, tail.length); n > 0; n--) {
          if (OSC_7501_PREFIX.startsWith(tail.slice(tail.length - n))) {
            holdFrom = input.length - n;
            break;
          }
        }
        display += input.slice(cursor, holdFrom);
        this.#pending = input.slice(holdFrom);
        break;
      }

      display += input.slice(cursor, start);
      const bodyStart = start + OSC_7501_PREFIX.length;
      const bel = input.indexOf('\x07', bodyStart);
      const st = input.indexOf('\x1b\\', bodyStart);
      const end = bel >= 0 && st >= 0 ? Math.min(bel, st) : (bel >= 0 ? bel : st);
      if (end < 0) {
        const candidate = input.slice(start);
        if (Buffer.byteLength(candidate, 'utf8') > this.#maxBytes) {
          display += candidate.replaceAll('\x1b', '\u241b');
          this.#pending = '';
        } else {
          this.#pending = candidate;
        }
        break;
      }

      const endLen = end === st ? 2 : 1;
      const frameBytes = Buffer.byteLength(input.slice(start, end + endLen), 'utf8');
      if (frameBytes > this.#maxBytes) {
        display += input.slice(start, end + endLen).replaceAll('\x1b', '\u241b');
      } else {
        const parsed = parseOsc7501Body(input.slice(bodyStart, end));
        if (parsed?.kind === 'probe') {
          events.push(parsed);
          if (this.#probeReplyEnabled) replies.push('\x1b]7501;ok\x07');
        } else if (parsed) {
          events.push(parsed);
        }
      }
      cursor = end + endLen;
    }

    return { display, events, replies };
  }

  reset() {
    this.#pending = '';
  }
}

/**
 * Decide whether an OSC 7501 report should take precedence over the current hook row.
 * Returns { winner: 'hook' | 'osc', reason, yieldEndsAt }.
 * Mirrors Orca's src/main/agent-hooks/server/program-status/hook-precedence.ts.
 */
export function resolveHookPrecedence({
  hook,
  osc,
  now = Date.now(),
  oscWorkingSince,
  silenceFallbackMs = HOOK_SILENCE_FALLBACK_MS,
}) {
  if (!osc || osc.kind !== 'status' || osc.state === 'clear') {
    return { winner: hook ? 'hook' : 'osc', reason: hook ? 'no_osc' : 'empty', yieldEndsAt: undefined };
  }
  if (!hook || hook.origin !== 'hook' || hook.providerSessionOnly === true) {
    return { winner: 'osc', reason: 'no_active_hook', yieldEndsAt: undefined };
  }
  const sameAgent = !osc.agentKind || !hook.agentKind || osc.agentKind === hook.agentKind;
  if (!sameAgent && hook.state === 'done') {
    return { winner: 'osc', reason: 'different_agent_after_done', yieldEndsAt: undefined };
  }
  if (osc.state === hook.state) {
    return { winner: 'hook', reason: 'same_state', yieldEndsAt: Infinity };
  }
  // Antigravity lacks a PermissionRequest hook; OSC waiting/blocked overrides working immediately.
  if (hook.agentKind === 'antigravity' && sameAgent && hook.state === 'working'
      && (osc.state === 'waiting' || osc.state === 'blocked')) {
    return { winner: 'osc', reason: 'antigravity_missing_permission_hook', yieldEndsAt: undefined };
  }
  // Settled turns (especially Codex/TraeX background commands) only yield to work started after doneAt.
  if (hook.state === 'done' && (osc.state === 'working' || osc.state === 'waiting' || osc.state === 'blocked')) {
    const doneAt = hook.evidenceObservedAt ?? hook.receivedAt ?? 0;
    if (oscWorkingSince === undefined || oscWorkingSince <= doneAt) {
      return { winner: 'hook', reason: 'settled_turn_prior_work', yieldEndsAt: Infinity };
    }
    if (osc.state === 'waiting' || osc.state === 'blocked') {
      return { winner: 'osc', reason: 'new_wait_after_done', yieldEndsAt: undefined };
    }
  }
  const yieldEndsAt = (hook.receivedAt ?? 0) + silenceFallbackMs;
  if (now >= yieldEndsAt) {
    return { winner: 'osc', reason: 'hook_silence_fallback', yieldEndsAt };
  }
  return { winner: 'hook', reason: 'hook_precedence', yieldEndsAt };
}
