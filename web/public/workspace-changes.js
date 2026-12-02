export const catalogConfirmationMs = 15_000;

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
const hasAgent = (machine, pane) => pane && machine.agents?.some((item) => item.pane?.key === pane && !item.exited);

function closesAgent({ scope, pane, agent }) {
  return (item) => item.pane?.key === pane && (scope === 'pane' || item.id === agent);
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
  const removed = (machine.agents || []).filter(matches);
  const counts = new Map();
  for (const item of removed) counts.set(item.state, (counts.get(item.state) || 0) + 1);
  const stats = machine.sidebar?.stats?.map((item) => ({ ...item,
    count: Math.max(0, item.count - (counts.get(item.state) || 0)),
  }));
  return {
    ...machine,
    agents: (machine.agents || []).filter((item) => !matches(item)),
    pinnedAgents: (machine.pinnedAgents || []).filter((item) => !matches(item)),
    sidebar: stats ? { ...machine.sidebar, stats } : machine.sidebar,
    sessions: payload.scope === 'pane'
      ? (machine.sessions || []).flatMap((session) => withoutPane(session, payload.pane)) : machine.sessions,
  };
}

function addPane(session, pane) {
  if (!pane) return { ...session, pendingPanes: (session.pendingPanes || 0) + 1 };
  if (session.windows?.some((window) => window.panes.some((item) => item.key === pane.key))) return session;
  const windows = [...(session.windows || [])];
  const index = windows.findIndex((window) => window.id === pane.window);
  if (index < 0) windows.push({ id: pane.window, index: pane.windowIndex, title: pane.windowName, panes: [pane] });
  else windows[index] = { ...windows[index], panes: [...windows[index].panes, pane] };
  return { ...session, windows, pane: session.pane || pane };
}

function addSession(machine, name, pane) {
  if (machine.sessions?.some((session) => session.id === pane.session)) {
    return { ...machine, sessions: machine.sessions.map((session) =>
      session.id === pane.session ? addPane(session, pane) : session) };
  }
  const session = addPane({ id: pane.session, title: name, agentCount: 0 }, pane);
  const sidebar = machine.sidebar?.sessionRows ? {
    ...machine.sidebar, sessionRows: [...machine.sidebar.sessionRows, session.id],
  } : machine.sidebar;
  return { ...machine, sessions: [...(machine.sessions || []), session], sidebar };
}

function observed(machine, { kind, payload, receipt }) {
  if (!machine?.snapshotAvailable) return false;
  if (kind === 'pin') return pinned(machine, payload) === payload.pinned;
  if (kind === 'agent') return hasAgent(machine, receipt.pane.key);
  if (kind === 'pane' || kind === 'session') {
    const id = kind === 'pane' ? payload.session : receipt.session;
    return machine.sessions?.some((session) => session.id === id && hasPane(session, receipt.key));
  }
  if (payload.scope === 'pane') return !machine.sessions?.some((session) => hasPane(session, payload.pane));
  const matches = closesAgent(payload);
  return !machine.agents?.some(matches) && !machine.pinnedAgents?.some(matches);
}

export class WorkspaceChanges {
  #catalog = [];
  #edits = new Set();

  clear() {
    this.#catalog = [];
    this.#edits.clear();
  }

  begin(kind, payload, detail) {
    const edit = { kind, payload, detail };
    this.#edits.add(edit);
    return edit;
  }

  pinPending({ node, scope, target }) {
    return [...this.#edits].some(({ kind, payload }) => kind === 'pin'
      && payload.node === node && payload.scope === scope && payload.target === target);
  }

  commit(edit, receipt) {
    if (!this.#edits.has(edit)) return false;
    if (edit.kind === 'agent' && !receipt.pane) this.#edits.delete(edit);
    else {
      edit.receipt = receipt;
      edit.expires = Date.now() + catalogConfirmationMs;
    }
    return true;
  }

  rollback(edit) { return this.#edits.delete(edit); }

  observe(catalog) {
    this.#catalog = catalog;
    let changed = false;
    const now = Date.now();
    for (const edit of this.#edits) {
      if (edit.receipt && (now >= edit.expires || observed(catalog.find(({ id }) => id === edit.payload.node), edit))) {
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
      for (const { kind, payload, receipt, detail } of this.#edits) {
        if (payload.node !== node.id) continue;
        if (kind === 'pin') machine = updatePin(machine, payload);
        if (kind === 'close') machine = updateClose(machine, payload);
        if (kind === 'agent' && !hasAgent(machine, receipt?.pane?.key)) {
          machine = { ...machine, pendingAgents: [...(machine.pendingAgents || []), detail] };
        }
        if (kind === 'pane') machine = { ...machine, sessions: (machine.sessions || []).map((session) =>
          session.id === payload.session ? addPane(session, receipt) : session) };
        if (kind === 'session' && receipt) machine = addSession(machine, payload.name, receipt);
      }
      return machine;
    });
  }
}
