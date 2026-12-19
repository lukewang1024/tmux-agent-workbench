import { isDirectionOwner } from './public/agent-roles.js';
import { sessionPinKey } from './public/pin-order.js';

const states = ['blocked', 'done', 'working', 'idle'];
const requestCooldown = 850;
const freshFor = 5_000;
const retainFor = 15_000;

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
  const fixed = [];
  const other = [];
  for (const { fixedPin, ...pin } of catalog.pinnedAgents || []) {
    if (pin.session === 'Inbox' && (isDirectionOwner(pin) || fixedPin)) {
      fixed.push({ ...pin, fixedPin: true, pinOrderKey: undefined });
      continue;
    }
    if (pin.session === 'Retrospective' && fixedPin && !pin.pinOrderKey && !pin.assistant) continue;
    const key = shared ? pin.pinOrderKey : legacyPinKey(pin);
    other.push({ ...pin, pinOrderKey: key });
  }
  return [...fixed, ...orderPins(other, savedOrder)];
}

export class WorkspaceCatalog {
  #nodes = new Map();
  #migrations = new WeakMap();

  constructor({ inventory, lookup, pinnedOrders, assistantTitle, wait = 300, now = Date.now }) {
    this.inventory = inventory;
    this.lookup = lookup;
    this.pinnedOrders = pinnedOrders;
    this.assistantTitle = assistantTitle;
    this.wait = wait;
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
    for (const entry of this.#nodes.get(id)?.filters.values() || []) {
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

  invalidate(id) {
    for (const entry of this.#nodes.get(id)?.filters.values() || []) {
      entry.next = 0;
      entry.refresh = null;
      entry.latest = undefined;
    }
  }

  forget(id, machine) {
    if (this.#nodes.get(id)?.machine === machine) this.#nodes.delete(id);
  }

  #entry(id, machine, key) {
    let state = this.#nodes.get(id);
    if (state?.machine !== machine) {
      state = { machine, filters: new Map() };
      this.#nodes.set(id, state);
    }
    if (!state.filters.has(key)) state.filters.set(key, { next: 0 });
    return state.filters.get(key);
  }

  #load(id, machine, hidden, entry) {
    if (entry.refresh || entry.next > this.now()) return entry.refresh?.visible;
    const refresh = {};
    entry.refresh = refresh;
    const current = () => entry.refresh === refresh && this.lookup(id) === machine;
    const task = Promise.resolve().then(async () => {
      if (!current()) return;
      const raw = await machine.request('catalog', { hidden });
      if (!current()) return;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid workspace catalog');
      const display = withAssistantTitles(withoutRetainedSessions(raw), this.assistantTitle);
      const payload = {
        ...display,
        ...(display.agents && { agents: display.agents.map((agent) => {
          if (!agent.fixedPin || agent.session === 'Inbox') return agent;
          const { fixedPin, ...record } = agent;
          return record;
        }) }),
        ...(display.pinnedAgents && { pinnedAgents: await this.agentPins(machine, display, this.pinnedOrders('agent')[id]) }),
        ...(display.sidebar && { sidebar: { ...display.sidebar,
          pinnedSessions: orderedSessionPins(display, this.pinnedOrders('session')[id]).map(({ id }) => id) } }),
      };
      if (!current()) return;
      entry.latest = payload;
      if (payload.snapshotAvailable !== false) entry.lastGood = { payload, at: this.now() };
    }).catch(() => {
      if (current()) entry.latest = undefined;
    }).finally(() => {
      if (!current()) return;
      entry.next = this.now() + requestCooldown;
      entry.refresh = null;
    });
    // All callers share both the query and its initial waiting period.
    refresh.visible = new Promise((resolve) => {
      const timer = setTimeout(resolve, this.wait);
      void task.then(() => { clearTimeout(timer); resolve(); });
    });
    return refresh.visible;
  }

  async read(requested, readRange, { observe = false } = {}) {
    const hidden = states.filter((state) => requested.includes(state));
    const key = hidden.join(',');
    const canRead = readRange();
    const allowed = new Set();
    const waits = [];
    for (const { id, state } of this.inventory()) {
      if (!canRead(id)) continue;
      allowed.add(id);
      const machine = state === 'online' && this.lookup(id);
      if (machine) waits.push(this.#load(id, machine, hidden, this.#entry(id, machine, key)));
    }
    await Promise.all(waits);
    const stillAllowed = readRange();
    const nodes = this.inventory().filter(({ id }) => allowed.has(id) && stillAllowed(id)).map((info) => {
      if (info.state !== 'online') return info;
      const state = this.#nodes.get(info.id);
      if (state?.machine !== this.lookup(info.id)) return { ...info, snapshotAvailable: false };
      const entry = state?.filters.get(key);
      const good = entry?.lastGood;
      const age = good ? this.now() - good.at : Infinity;
      // A regular refresh can outlast the HTTP wait. The previous successful
      // snapshot remains recent until its age, a failure, or a write says otherwise.
      if (age < freshFor && entry.latest === good.payload) return { ...good.payload, ...info, ...(observe && { catalogObservedAt: good.at }) };
      if (age < retainFor) return { ...good.payload, ...info, catalogStale: true };
      const unavailable = entry?.latest?.snapshotAvailable === false ? entry.latest : undefined;
      return { ...unavailable, ...info, snapshotAvailable: false };
    });
    return { nodes };
  }
}
