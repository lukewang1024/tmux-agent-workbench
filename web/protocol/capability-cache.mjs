// TTL-based, LRU-bounded capability probe cache with concurrent probe coalescing.
// Modeled after Orca's CodexAppServerCapabilityCache so in-place CLI upgrades
// self-heal after TTL expiry or explicit invalidation without restarting Workbench.

export const DEFAULT_CAPABILITY_TTL_MS = 30 * 60_000;
export const DEFAULT_CAPABILITY_MAX_ENTRIES = 256;

export function capabilityKey({ host = 'local', cli, binPath = '', version = '' }) {
  if (typeof cli !== 'string' || !cli) throw new TypeError('cli is required');
  return `${host}\0${cli}\0${binPath}\0${version}`;
}

export class CapabilityProbeCache {
  #ttlMs;
  #maxEntries;
  #now;
  #entries = new Map();
  #inflight = new Map();

  constructor({
    ttlMs = DEFAULT_CAPABILITY_TTL_MS,
    maxEntries = DEFAULT_CAPABILITY_MAX_ENTRIES,
    now = () => Date.now(),
  } = {}) {
    this.#ttlMs = ttlMs;
    this.#maxEntries = maxEntries;
    this.#now = now;
  }

  get(target) {
    const key = typeof target === 'string' ? target : capabilityKey(target);
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (this.#now() >= entry.expiresAt) {
      this.#entries.delete(key);
      return undefined;
    }
    // Refresh LRU order.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(target, value, ttlMs = this.#ttlMs) {
    const key = typeof target === 'string' ? target : capabilityKey(target);
    this.#entries.delete(key);
    this.#entries.set(key, { value, expiresAt: this.#now() + ttlMs });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      this.#entries.delete(oldest);
    }
    return value;
  }

  async resolve(target, probe, { ttlMs = this.#ttlMs, force = false } = {}) {
    const key = typeof target === 'string' ? target : capabilityKey(target);
    if (!force) {
      const cached = this.get(key);
      if (cached !== undefined) return cached;
      const pending = this.#inflight.get(key);
      if (pending) return pending;
    }
    const promise = Promise.resolve().then(probe).then((value) => {
      this.set(key, value, ttlMs);
      return value;
    }).finally(() => {
      if (this.#inflight.get(key) === promise) this.#inflight.delete(key);
    });
    this.#inflight.set(key, promise);
    return promise;
  }

  invalidate(target) {
    if (target === undefined) {
      this.#entries.clear();
      return;
    }
    const key = typeof target === 'string' ? target : capabilityKey(target);
    this.#entries.delete(key);
  }

  invalidateCli(cli, host = 'local') {
    const prefix = `${host}\0${cli}\0`;
    for (const key of this.#entries.keys()) {
      if (key.startsWith(prefix)) this.#entries.delete(key);
    }
  }

  size() {
    return this.#entries.size;
  }
}
