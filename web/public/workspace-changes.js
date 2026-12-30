import { placePin, sessionPinKey } from './pin-order.js?v=WORKBENCH_CACHE_VERSION';

const catalogConfirmationMs = 15_000;

function pinMatches(scope, target) {
  return (item) => (scope === 'session' ? item.id : item.pane?.window) === target;
}

function pinned(machine, { scope, target }) {
  return scope === 'session' ? Boolean(machine.sidebar?.pinnedSessions?.includes(target))
    : Boolean(machine.pinnedAgents?.some(pinMatches(scope, target)));
}

// Apply edits to the newest catalog, never to a saved copy of the DOM or a
// pre-request snapshot. Only replace nodes and arrays affected by the edit.
function updatePins(machine, scope, transform) {
  if (scope === 'session' && !machine.sidebar) return machine;
  if (scope === 'session') {
    const keys = new Map((machine.sessions || []).map((item) => [item.id, sessionPinKey(item)]));
    const pinnedSessions = transform(machine.sidebar.pinnedSessions || [], (id) => keys.get(id));
    return { ...machine, sidebar: { ...machine.sidebar, pinnedSessions } };
  }
  return { ...machine, pinnedAgents: transform(machine.pinnedAgents || [], (pin) => pin.pinOrderKey) };
}

function updatePin(machine, { scope, target, pane, pinned: desired, relative, before }) {
  return updatePins(machine, scope, (pins, key) => {
    const matches = scope === 'session' ? (id) => id === target : pinMatches(scope, target);
    const others = pins.filter((pin) => !matches(pin));
    if (!desired) return others;
    const entry = (scope === 'session' ? machine.sessions : machine.agents)?.find((item) =>
      item.pane?.key === pane && pinMatches(scope, target)(item));
    const pin = pins.find(matches) ?? (scope === 'session' ? entry?.id : entry);
    if (!pin) return pins;
    const index = relative ? others.findIndex((item) => key(item) === relative) : -1;
    others.splice(index < 0 ? 0 : index + Number(!before), 0, pin);
    return others;
  });
}

function updateOrder(machine, edit) {
  return updatePins(machine, edit.scope, (pins, key) => placePin(pins, edit, key));
}

function updateFolder(machine, { key, group, unpin, arrange, relative, before }) {
  const drop = unpin || arrange;
  const item = machine.agents?.find((a) => a.id === drop.agent && a.pane?.key === drop.pane && a.organization?.key === key);
  if (!item) return machine;
  if (unpin) machine = updatePin(machine, { scope: 'agent', target: drop.window, pinned: false });
  const peers = machine.agents.filter((a) => a !== item && a.organization?.group === group && a.pane)
    .sort((a, b) => (a.displayIndex ?? a.pane.windowIndex) - (b.displayIndex ?? b.pane.windowIndex));
  const neighbor = relative && peers.find((a) => a.id === relative.agent && a.pane.key === relative.pane);
  const moving = item.organization.group !== group;
  if (!moving && !neighbor) return machine;
  const ordered = [...peers, item];
  const rows = neighbor ? placePin(ordered, { source: item.id, target: neighbor.id, before }, (a) => a.id) : ordered;
  const positions = new Map(rows.map((a, index) => [a, index]));
  const session = (neighbor || peers[0])?.session ?? item.session;
  return { ...machine, agents: machine.agents.map((a) => {
    if (!positions.has(a)) return a;
    const row = { ...a, displayIndex: positions.get(a) };
    if (a !== item || !moving) return row;
    return { ...row, session, organization: { ...a.organization, group,
      tags: [...new Set([group, ...a.organization.tags || []])] } };
  }) };
}

const hasPane = (session, pane) => session.pane?.key === pane
  || session.windows?.some((window) => window.panes.some((item) => item.key === pane));

function closesAgent({ scope, pane, agent }) {
  return (item) => item.pane?.key === pane && (scope === 'pane' || item.id === agent);
}

function closesPin(payload) {
  const matchesAgent = closesAgent(payload);
  // A window pin temporarily uses the window ID when its Agent is gone but tmux still lists the window.
  return (item) => matchesAgent(item)
    || (payload.scope === 'agent' && item.kind === 'shell' && item.id === payload.window);
}

function withoutPane(session, pane) {
  if (!hasPane(session, pane)) return [session];
  const windows = (session.windows || []).map((window) => ({
    ...window, panes: window.panes.filter((item) => item.key !== pane),
  })).filter((window) => window.panes.length);
  const remaining = session.pane?.key === pane ? null : session.pane;
  const representative = remaining || windows[0]?.panes[0];
  return representative ? [{ ...session, windows, pane: representative }] : [];
}

function updateClose(machine, payload) {
  const matches = closesAgent(payload);
  const closesPinned = closesPin(payload);
  const removed = (machine.agents || []).filter(matches);
  const counts = new Map();
  for (const item of removed) counts.set(item.state, (counts.get(item.state) || 0) + 1);
  const stats = machine.sidebar?.stats?.map((item) => ({ ...item,
    count: Math.max(0, item.count - (counts.get(item.state) || 0)),
  }));
  return {
    ...machine,
    agents: (machine.agents || []).filter((item) => !matches(item)),
    pinnedAgents: (machine.pinnedAgents || []).filter((item) => !closesPinned(item)),
    sidebar: stats ? { ...machine.sidebar, stats } : machine.sidebar,
    sessions: payload.scope === 'pane'
      ? (machine.sessions || []).flatMap((session) => withoutPane(session, payload.pane)) : machine.sessions,
  };
}

const project = { pin: updatePin, order: updateOrder, folder: updateFolder, close: updateClose };

function matchesPosition(items, source, target, before) {
  const i = items.findIndex(source);
  const j = items.findIndex(target);
  return i >= 0 && j >= 0 && (before ? i < j : i > j);
}

function observed(machine, { kind, payload }) {
  if (!machine?.snapshotAvailable || machine.catalogStale) return false;
  if (kind === 'folder') {
    const drop = payload.unpin || payload.arrange;
    const items = machine.agents?.filter((a) => a.organization?.group === payload.group && a.pane)
      .sort((a, b) => a.pane.windowIndex - b.pane.windowIndex) || [];
    const source = (a) => a.id === drop.agent && a.pane.key === drop.pane;
    if (payload.unpin && pinned(machine, { scope: 'agent', target: drop.window })) return false;
    return payload.relative ? matchesPosition(items, source, (a) => a.id === payload.relative.agent, payload.before)
      : items.some(source);
  }
  if (payload.scope === 'pane') return !machine.sessions?.some((session) => hasPane(session, payload.pane));
  const matches = closesAgent(payload);
  return !machine.agents?.some(matches) && !machine.pinnedAgents?.some(closesPin(payload));
}

// Several writes can finish between two polls (e.g. pin A, then pin B).
// Confirm their combined order so acknowledging B cannot move A back above it.
function pinsSettled(machine, edits) {
  if (!machine?.snapshotAvailable || machine.catalogStale) return false;
  const session = edits[0].payload.scope === 'session';
  const pins = (node) => session ? node.sidebar?.pinnedSessions || [] : node.pinnedAgents || [];
  const current = pins(machine);
  const expected = pins(edits.reduce((node, { kind, payload }) => project[kind](node, payload), machine));
  return current.length === expected.length && current.every((pin, i) => pin === expected[i]);
}

export class WorkspaceChanges {
  #catalog = [];
  #edits = new Set();
  #writes = new Map();

  clear() {
    this.#catalog = [];
    this.#edits.clear();
    this.#writes.clear();
  }

  begin(kind, payload) {
    const edit = { kind, payload };
    this.#edits.add(edit);
    return edit;
  }

  // Project immediately, but preserve gesture order on the wire. Independent
  // machines and close confirmations do not wait for a sidebar write.
  async send(edit, write) {
    if (edit.kind === 'close') return write(edit.payload);
    const { node } = edit.payload;
    const previous = this.#writes.get(node);
    const request = (async () => {
      if (previous) await previous.catch(() => {});
      if (this.#edits.has(edit)) return write(edit.payload);
    })();
    this.#writes.set(node, request);
    try { return await request; }
    finally { if (this.#writes.get(node) === request) this.#writes.delete(node); }
  }

  pinPending({ node, scope, target, pinned }) {
    return [...this.#edits].some(({ kind, payload }) => kind === 'pin'
      && payload.node === node && payload.scope === scope && payload.target === target && payload.pinned === pinned);
  }

  commit(edit) {
    if (!this.#edits.has(edit)) return false;
    // A successful deliberate pin supersedes an earlier close of the window.
    if (edit.kind === 'pin' && edit.payload.scope === 'agent' && edit.payload.pinned) {
      for (const close of this.#edits) {
        if (close.kind === 'close' && close.payload.node === edit.payload.node
            && close.payload.window === edit.payload.target) this.#edits.delete(close);
      }
    }
    edit.expires = Date.now() + catalogConfirmationMs;
    return true;
  }

  rollback(edit) { return this.#edits.delete(edit); }

  // A conditional poll can confirm the previous catalog without a new body.
  observe(catalog = this.#catalog) {
    this.#catalog = catalog;
    let changed = false;
    const now = Date.now();
    const batches = new Map();
    for (const edit of this.#edits) {
      const machine = catalog.find(({ id }) => id === edit.payload.node);
      if (edit.kind === 'pin' || edit.kind === 'order') {
        if (!edit.expires) continue;
        if (now >= edit.expires) {
          this.#edits.delete(edit);
          changed = true;
          continue;
        }
        const key = edit.payload.scope + '/' + edit.payload.node;
        if (!batches.has(key)) batches.set(key, { machine, edits: [] });
        batches.get(key).edits.push(edit);
        continue;
      }
      const stillLive = edit.kind === 'close' && edit.payload.scope === 'agent'
        && machine?.snapshotAvailable && !machine.catalogStale
        && (machine.agents?.some(closesAgent(edit.payload))
          || machine.pinnedAgents?.some(closesAgent(edit.payload)));
      if (edit.expires && ((now >= edit.expires && (edit.kind !== 'close' || stillLive))
          || observed(machine, edit))) {
        this.#edits.delete(edit);
        changed = true;
      }
    }
    for (const { machine, edits } of batches.values()) {
      if (!pinsSettled(machine, edits)) continue;
      for (const edit of edits) this.#edits.delete(edit);
      changed = true;
    }
    return changed;
  }

  view() {
    if (!this.#edits.size) return this.#catalog;
    return this.#catalog.map((node) => {
      let machine = node;
      for (const { kind, payload } of this.#edits) {
        if (payload.node !== node.id) continue;
        machine = project[kind](machine, payload);
      }
      return machine;
    });
  }
}
