import { boardVersion } from './state-db.mjs';
// One instance per trust scope. Only raw, pre-authorization local projections
// may be shared within a node. Never store tokens, grants or transport responses.
export const policies = Object.freeze({
  board: { versioned: true, limit: 24 },
  topics: { versioned: true, limit: 1 },
  inventory: { ttl: 0, limit: 1 },
  sidebarSnapshot: { ttl: 850, limit: 4, fromStart: true },
  modelRoute: { ttl: 2000, limit: 64 },
  queue: { ttl: 0, limit: 64 },
  confirmations: { ttl: 850, limit: 1 },
  models: { ttl: 60_000, limit: 1 },
  capability: { ttl: 30_000, retry: 1000, limit: 64 },
  fabric: { ttl: 20_000, limit: 1 },
  goal: { ttl: 3000, limit: 100, wait: 200 },
  commands: { ttl: 30_000, limit: 64 },
  handoff: { ttl: 30_000, limit: 1 },
  live: { cooldown: 850, warm: 1500, fresh: 5000, retain: 15000, wait: 300 },
  sensitive: { bypass: true },
});

export class Queries {
  #groups = new Map();
  #stats = new Map();
  #timings = new Map();
  constructor(now = Date.now) { this.now = now; }
  // Only fixed stage names and durations, never node, thread or query keys.
  record(stage, elapsed, failed = false) {
    let timing = this.#timings.get(stage);
    if (!timing) {
      timing = { samples: [], count: 0, failures: 0 };
      this.#timings.set(stage, timing);
    }
    if (failed) timing.failures++;
    timing.samples[timing.count++ % 256] = elapsed;
  }
  async measure(stage, load) {
    const start = performance.now();
    let failed = false;
    try { return await load(); }
    catch (error) { failed = true; throw error; }
    finally { this.record(stage, performance.now() - start, failed); }
  }
  metrics() {
    const result = Object.fromEntries([...this.#stats].map(([name, data]) => [name, { ...data }]));
    for (const [stage, { samples, count, failures }] of this.#timings) {
      const sorted = [...samples].sort((a, b) => a - b);
      const percentile = (p) => Math.round(sorted[Math.ceil(p * sorted.length) - 1] ?? 0);
      result[stage] = { count, failures, samples: sorted.length, p50Ms: percentile(.5), p95Ms: percentile(.95), maxMs: percentile(1) };
    }
    return result;
  }
  counter(name) {
    if (!Object.hasOwn(policies, name)) throw Error('Unknown query policy');
    if (!this.#stats.has(name)) this.#stats.set(name, { hits: 0, joined: 0, loads: 0, failures: 0, elapsedMs: 0 });
    return this.#stats.get(name);
  }
  invalidate(name, key) {
    if (key === undefined) this.#groups.delete(name);
    else this.#groups.get(name)?.delete(key);
  }
  peek(name, key) { return this.#groups.get(name)?.get(key)?.value; }
  async observe(name, key, load) {
    const previous = this.peek(name, key);
    const task = this.read(name, key, load).catch(() => previous);
    if (previous !== undefined) return previous;
    let timer;
    try {
      return await Promise.race([task, new Promise((resolve) => { timer = setTimeout(resolve, policies[name].wait); })]);
    } finally { clearTimeout(timer); }
  }
  // New projections declare state dependencies here, not TTLs or invalidation calls.
  projection(board, args, load, dependsOn) {
    const version = boardVersion(board, dependsOn);
    return this.read('board', JSON.stringify([board, args, dependsOn]), load, version);
  }
  async read(name, key, load, version) {
    const policy = policies[name];
    if (!Object.hasOwn(policies, name) || name === 'live') throw Error('Expected a registered read policy');
    if (policy.bypass || (policy.versioned && version == null)) return load();
    if (!this.#groups.has(name)) this.#groups.set(name, new Map());
    const group = this.#groups.get(name);
    const stats = this.counter(name);
    const old = group.get(key);
    const start = this.now();
    if (old && old.version === version && (old.pending || start < old.expires)) {
      stats[old.pending ? 'joined' : 'hits']++;
      return old.task;
    }
    stats.loads++;
    if (!old && group.size >= policy.limit) group.delete(group.keys().next().value);
    const entry = { pending: true, version, value: old?.value };
    const discard = () => { if (group.get(key) === entry) group.delete(key); };
    group.set(key, entry);
    entry.task = new Promise((resolve) => resolve(load(old?.value))).then((value) => {
      entry.value = value;
      const observed = policy.fromStart ? start : this.now();
      entry.expires = policy.versioned ? Infinity : observed + (value == null && policy.retry || policy.ttl);
      if (!policy.versioned && (!policy.ttl || (value == null && !policy.retry))) discard();
      return value;
    }, (error) => {
      stats.failures++;
      discard();
      throw error;
    }).finally(() => {
      entry.pending = false;
      stats.elapsedMs += this.now() - start;
    });
    return entry.task;
  }
}

// Node replacement, mutation, and failed refreshes fence late results.
// Only the presentation layer decides which authorized fields to return.
export class LiveQueries {
  nodes = new Map();
  constructor(lookup, wait = policies.live.wait, now = Date.now) {
    this.queries = new Queries(now);
    this.lookup = lookup;
    this.wait = wait;
    this.now = now;
  }
  // A checkpoint signals new observations, not a confirmed mutation. Keep
  // the last good payload available and join a refresh already in progress.
  requestRefresh(id) {
    for (const entry of this.nodes.get(id)?.filters.values() || []) {
      if (!entry.refresh) entry.next = 0;
    }
  }

  invalidate(id) {
    for (const entry of this.nodes.get(id)?.filters.values() || []) {
      entry.next = 0;
      entry.refresh = null;
      entry.latest = undefined;
      entry.reason = 'invalidated';
    }
  }

  forget(id, machine) {
    if (this.nodes.get(id)?.machine === machine) this.nodes.delete(id);
  }

  entry(id, machine, key) {
    let state = this.nodes.get(id);
    if (state?.machine !== machine) {
      state = { machine, filters: new Map() };
      this.nodes.set(id, state);
    }
    if (!state.filters.has(key)) state.filters.set(key, { next: 0 });
    return state.filters.get(key);
  }

  load(id, machine, entry, load) {
    const stats = this.queries.counter('live');
    if (entry.refresh || entry.next > this.now()) {
      stats[entry.refresh ? 'joined' : 'hits']++;
      return entry.refresh?.visible;
    }
    stats.loads++;
    const started = this.now();
    const refresh = {};
    const began = performance.now();
    entry.refresh = refresh;
    const current = () => entry.refresh === refresh && this.lookup(id) === machine;
    const task = Promise.resolve().then(async () => {
      if (!current()) return;
      const payload = await load(current);
      if (!current()) return;
      entry.latest = payload;
      entry.reason = payload.snapshotAvailable === false ? 'unavailable' : undefined;
      if (payload.snapshotAvailable !== false) entry.lastGood = { payload, at: this.now() };
    }).catch(() => {
      stats.failures++;
      refresh.failed = true;
      if (current()) {
        entry.latest = undefined;
        entry.reason = 'failed';
      }
    }).finally(() => {
      stats.elapsedMs += this.now() - started;
      this.queries.record(id === 'local' ? 'gatewayLocal' : 'gatewayPeer', performance.now() - began, refresh.failed);
      if (!current()) return;
      entry.next = (entry.latest ? started : this.now()) + policies.live.cooldown;
      entry.refresh = null;
    });
    // All callers share both the query and its initial waiting period.
    refresh.visible = new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (current() && id === 'local') stats.localWaitExpired = (stats.localWaitExpired || 0) + 1;
        resolve();
      }, this.wait);
      void task.then(() => { clearTimeout(timer); resolve(); });
    });
    return refresh.visible;
  }

  warm(entry) {
    return entry.latest && entry.latest === entry.lastGood?.payload
      && this.now() - entry.lastGood.at < policies.live.warm;
  }
}
