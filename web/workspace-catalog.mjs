import { LiveQueries, policies } from './queries.mjs';
import { createHash } from 'node:crypto';
import { sessionPinKey } from './public/pin-order.js';

const states = ['blocked', 'done', 'working', 'background', 'idle'];
const { fresh: freshFor, retain: retainFor } = policies.live;

// Compare the final, permission-filtered response, including stale/exit flags.
// The terminal stream owns cursor updates. Cursor motion in unrelated panes
// must not rebuild the browser's entire workspace list on every poll.
export function browserCatalog({ pending, ...result }, match) {
  const data = JSON.stringify(result, function (key, value) {
    if ((key === 'x' || key === 'y') && typeof this.pane === 'string' && typeof this.key === 'string') return;
    return value;
  });
  const tag = '"' + createHash('sha256').update(data).digest('hex') + '"';
  return { tag, pending, body: tag === match ? null : data };
}

export function withAssistantTitles(catalog, title) {
  const pinned = catalog.pinnedAgents || [];
  const assistants = new Set(pinned.filter((card) => card.assistant).map((card) => card.id));
  if (!assistants.size) return catalog;
  return {
    ...catalog,
    agents: catalog.agents?.map((agent) => assistants.has(agent.id) && !agent.manualTitle ? { ...agent, title } : agent),
    pinnedAgents: pinned.map((card) => card.assistant && !card.manualTitle ? { ...card, title } : card),
  };
}

function legacyPinKey(pin) {
  if (!pin.pane?.key || pin.exited || pin.stale) return undefined;
  return pin.thread ? 'thread/' + pin.thread : 'pane/' + pin.pane.key;
}

function orderPins(pins, savedOrder) {
  const order = Array.isArray(savedOrder) ? savedOrder : [];
  const rank = new Map(order.map((key, index) => [key, index]));
  return pins.sort((a, b) => (rank.get(a.pinOrderKey) ?? order.length) - (rank.get(b.pinOrderKey) ?? order.length));
}

export function orderedSessionPins(catalog, savedOrder) {
  const keys = new Map((catalog.sessions || []).map((session) => [session.id, sessionPinKey(session)]));
  return orderPins((catalog.sidebar?.pinnedSessions || []).map((id) => ({ id, pinOrderKey: keys.get(id) })), savedOrder);
}

function withoutRetainedSessions(catalog) {
  if (catalog.snapshotAvailable !== true || catalog.catalogStale || !catalog.sessions?.length) return catalog;
  // Older connectors expose the dead pane as a close target when group close is supported.
  const retained = new Set(catalog.sessions.filter((session) => !session.pane && session.windows?.length === 0
    && (session.retainedOnly === true || (session.canClose === true && session.closeKey))).map(({ id }) => id));
  if (!retained.size) return catalog;
  const visible = (id) => !retained.has(id);
  const sidebar = catalog.sidebar;
  return {
    ...catalog,
    sessions: catalog.sessions.filter(({ id }) => visible(id)),
    ...(sidebar && { sidebar: { ...sidebar,
      ...(sidebar.sessionRows && { sessionRows: sidebar.sessionRows.filter(visible) }),
      ...(sidebar.pinnedSessions && { pinnedSessions: sidebar.pinnedSessions.filter(visible) }),
    } }),
  };
}

export function orderedAgentPins(catalog, savedOrder, shared = false) {
  const other = [];
  for (const { fixedPin, ...pin } of catalog.pinnedAgents || []) {
    if (pin.session === 'Retrospective' && fixedPin && !pin.pinOrderKey && !pin.assistant) continue;
    if (pin.session === 'Inbox' && fixedPin && !pin.pinOrderKey && !pin.assistant) continue;
    const key = shared ? pin.pinOrderKey : legacyPinKey(pin);
    other.push({ ...pin, pinOrderKey: key });
  }
  return orderPins(other, savedOrder);
}

export class WorkspaceCatalog {

  #migrations = new WeakMap();

  constructor({ inventory, lookup, pinnedOrders, assistantTitle, wait = policies.live.wait, now = Date.now }) {
    this.inventory = inventory;
    this.lookup = lookup;
    this.pinnedOrders = pinnedOrders;
    this.assistantTitle = assistantTitle;
    this.live = new LiveQueries(lookup, wait, now);
    this.now = now;
  }

  async agentPins(machine, catalog, savedOrder) {
    const pins = catalog.pinnedAgents || [];
    if (typeof catalog.sharedPinOrder !== 'boolean') return orderedAgentPins(catalog, savedOrder);
    if (catalog.sharedPinOrder) this.#migrations.delete(machine);
    if (!catalog.sharedPinOrder && catalog.snapshotAvailable !== false && Array.isArray(savedOrder) && savedOrder.length) {
      // A legacy Web build can know a thread alias that was absent in Core.
      const aliases = new Map(pins.filter((pin) => pin.pinOrderKey).map((pin) => [legacyPinKey(pin), pin.pinOrderKey]));
      const order = [...new Set(savedOrder.map((key) => aliases.get(key) || key))];
      let seeding = this.#migrations.get(machine);
      if (!seeding) {
        seeding = Promise.resolve().then(() => machine.request('seed-pinned-agent-order', { order }));
        this.#migrations.set(machine, seeding);
        // A later retry can seed when the underlying Core operation failed.
        seeding.catch(() => {
          if (this.#migrations.get(machine) === seeding) this.#migrations.delete(machine);
        });
      }
      return orderedAgentPins(catalog, await seeding, true);
    }
    return orderedAgentPins(catalog, undefined, true);
  }

  confirmClose(id, target) {
    if (target?.scope !== 'agent' || typeof target.agent !== 'string' || typeof target.pane !== 'string') return;
    const matches = (item) => item.id === target.agent && item.pane?.key === target.pane;
    for (const entry of this.live.nodes.get(id)?.filters.values() || []) {
      const previous = entry.lastGood?.payload;
      if (!previous) continue;
      // Only derive the Window from a cached record with the exact Pane identity.
      const original = previous.agents?.find(matches) || previous.pinnedAgents?.find(matches);
      const shell = previous.pinnedAgents?.find((item) => item.kind === 'shell' && item.pane?.key === target.pane);
      const window = original?.pane?.window || shell?.pane?.window;
      const pinMatches = (item) => matches(item) || (item.kind === 'shell' && window && item.id === window);
      const payload = { ...previous,
        ...(previous.agents && { agents: previous.agents.filter((item) => !matches(item)) }),
        ...(previous.pinnedAgents && { pinnedAgents: previous.pinnedAgents.filter((item) => !pinMatches(item)) }),
      };
      entry.lastGood = { ...entry.lastGood, payload };
      if (entry.latest === previous) entry.latest = payload;
    }
  }

  // Gateway-only ordering changes neither membership nor observation time.
  // Update each filtered view without reviving a failed or invalidated read.
  reorderPins(id, scope, order) {
    // A pin could also have been added externally. Request a normal refresh
    // without discarding the warm view or interrupting a pending read.
    this.live.requestRefresh(id);
    for (const entry of this.live.nodes.get(id)?.filters.values() || []) {
      const good = entry.lastGood;
      if (!good) continue;
      const previous = good.payload;
      const payload = { ...previous };
      if (scope === 'session' && previous.sidebar) {
        payload.sidebar = { ...previous.sidebar, pinnedSessions: orderedSessionPins(previous, order).map(({ id }) => id) };
      } else if (scope === 'agent' && previous.pinnedAgents) {
        payload.pinnedAgents = orderPins([...previous.pinnedAgents], order);
      }
      entry.lastGood = { ...good, payload };
      if (entry.latest === previous) entry.latest = payload;
    }
  }

  invalidate(id) { this.live.invalidate(id); }
  forget(id, machine) { this.live.forget(id, machine); }

  #load(id, machine, hidden, entry) {
    return this.live.load(id, machine, entry, async (current) => {
      const raw = await machine.request('catalog', { hidden, ...(entry.reason === 'invalidated' && { fresh: true }) });
      if (!current()) return;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid workspace catalog');
      const display = withAssistantTitles(withoutRetainedSessions(raw), this.assistantTitle);
      const payload = {
        ...display,
        ...(display.agents && { agents: display.agents.map((agent) => {
          if (!agent.fixedPin) return agent;
          const { fixedPin, ...record } = agent;
          return record;
        }) }),
        ...(display.pinnedAgents && { pinnedAgents: typeof display.sharedPinOrder === 'boolean'
          ? await this.agentPins(machine, display, this.pinnedOrders('agent')[id])
          : orderedAgentPins(display, this.pinnedOrders('agent')[id]) }),
        ...(display.sidebar && { sidebar: { ...display.sidebar,
          pinnedSessions: orderedSessionPins(display, this.pinnedOrders('session')[id]).map(({ id }) => id) } }),
      };
      return payload;
    });
  }

  async read(requested, readRange, { observe = false, progressive = false, background = false, ready } = {}) {
    const hidden = states.filter((state) => requested.includes(state));
    const key = hidden.join(',');
    const canRead = readRange();
    const allowed = new Set();
    const waits = [];
    let local;
    for (const { id, state } of this.inventory()) {
      if (!canRead(id)) continue;
      allowed.add(id);
      const machine = state === 'online' && this.lookup(id);
      if (!machine) continue;
      const entry = this.live.entry(id, machine, key);
      const wait = this.#load(id, machine, hidden, entry);
      waits.push(wait);
      if (id === 'local') {
        // A progressive poll may use the last good snapshot while discovery
        // runs. Never mask a mutation, failed request or stale connection.
        const warm = background && this.live.warm(entry);
        local = Promise.resolve(warm ? undefined : wait);
      }
    }
    // The browser can pick up a pending peer on a short follow-up. Keep the
    // bounded all-node wait for older clients and remote-only grants. Join any
    // concurrent roster read before rechecking grants and connector identity.
    await Promise.all([ready, progressive && local ? local : Promise.all(waits)]);
    const stillAllowed = readRange();
    let pending = false;
    const nodes = this.inventory().filter(({ id }) => allowed.has(id) && stillAllowed(id)).map((info) => {
      if (info.state !== 'online') return info;
      const state = this.live.nodes.get(info.id);
      if (state?.machine !== this.lookup(info.id)) return { ...info, snapshotAvailable: false };
      const entry = state?.filters.get(key);
      if (entry?.refresh) pending = true;
      const good = entry?.lastGood;
      const age = good ? this.now() - good.at : Infinity;
      // A regular refresh can outlast the HTTP wait. The previous successful
      // snapshot remains recent until its age, a failure, or a write says otherwise.
      if (age < freshFor && entry.latest === good.payload) return { ...good.payload, ...info, ...(observe && { catalogObservedAt: good.at }) };
      if (age < retainFor) {
        if (info.id === 'local') {
          const stats = this.live.queries.counter('live');
          const reason = entry.reason || 'expired';
          stats.lastLocalDelay = { at: this.now(), ageMs: age, reason, refreshing: Boolean(entry.refresh) };
          stats.localDelayed = { ...stats.localDelayed, [reason]: (stats.localDelayed?.[reason] || 0) + 1 };
        }
        return { ...good.payload, ...info, catalogStale: true };
      }
      const unavailable = entry?.latest?.snapshotAvailable === false ? entry.latest : undefined;
      return { ...unavailable, ...info, snapshotAvailable: false };
    });
    return { nodes, ...(progressive && pending && { pending: true }) };
  }
}
