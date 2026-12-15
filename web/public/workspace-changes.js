const catalogConfirmationMs = 15_000;

function pinMatches(scope, target) {
  return (item) => (scope === 'session' ? item.id : item.pane?.window) === target;
}

function pinned(machine, { scope, target }) {
  return scope === 'session' ? Boolean(machine.sidebar?.pinnedSessions?.includes(target))
    : Boolean(machine.pinnedAgents?.some(pinMatches(scope, target)));
}

function updatePin(machine, { scope, target, pane, pinned: desired }) {
  if (!machine.sidebar || pinned(machine, { scope, target }) === desired) return machine;
  if (scope === 'session') {
    const ids = machine.sidebar.pinnedSessions || [];
    if (desired && !machine.sessions?.some((item) => item.id === target && item.pane?.key === pane)) return machine;
    const pinnedSessions = desired ? [...ids, target] : ids.filter((id) => id !== target);
    return { ...machine, sidebar: { ...machine.sidebar, pinnedSessions } };
  }
  const cards = machine.pinnedAgents || [];
  const agent = machine.agents?.find((item) => item.pane?.key === pane && item.pane.window === target);
  const next = desired ? (agent ? [...cards, agent] : cards)
    : cards.filter((item) => !pinMatches(scope, target)(item));
  return { ...machine, pinnedAgents: next };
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

function observed(machine, { kind, payload }) {
  if (!machine?.snapshotAvailable || machine.catalogStale) return false;
  if (kind === 'pin') return pinned(machine, payload) === payload.pinned;
  if (payload.scope === 'pane') return !machine.sessions?.some((session) => hasPane(session, payload.pane));
  const matches = closesAgent(payload);
  return !machine.agents?.some(matches) && !machine.pinnedAgents?.some(closesPin(payload));
}

export class WorkspaceChanges {
  #catalog = [];
  #edits = new Set();

  clear() {
    this.#catalog = [];
    this.#edits.clear();
  }

  begin(kind, payload) {
    const edit = { kind, payload };
    this.#edits.add(edit);
    return edit;
  }

  pinPending({ node, scope, target }) {
    return [...this.#edits].some(({ kind, payload }) => kind === 'pin'
      && payload.node === node && payload.scope === scope && payload.target === target);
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

  observe(catalog) {
    this.#catalog = catalog;
    let changed = false;
    const now = Date.now();
    for (const edit of this.#edits) {
      const machine = catalog.find(({ id }) => id === edit.payload.node);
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
    return changed;
  }

  view() {
    if (!this.#edits.size) return this.#catalog;
    return this.#catalog.map((node) => {
      let machine = node;
      for (const { kind, payload } of this.#edits) {
        if (payload.node !== node.id) continue;
        if (kind === 'pin') machine = updatePin(machine, payload);
        if (kind === 'close') machine = updateClose(machine, payload);
      }
      return machine;
    });
  }
}
