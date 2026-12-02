// The path names the page. Workspace details use a per-tab reference so no
// Agent, machine or pane identifiers appear in the address bar.
const referencePattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
export const workspacePathPattern = new RegExp('^/(?:(agents|sessions)(?:/(' + referencePattern
  + '))?|(kanban|tasks)(?:/([1-9]\\d{0,15}))?)/?$');
const prefix = 'workbench.navigation-v1/';
const machineKey = prefix + 'machine';

export function parseWorkspacePath(path) {
  const match = workspacePathPattern.exec(path);
  if (!match) return null;
  return { route: match[1] || 'kanban', reference: match[2], task: match[3] === 'kanban' ? match[4] : undefined,
    selectedTask: match[3] === 'tasks' ? match[4] : undefined };
}

export function readWorkspaceView(reference, access) {
  if (!reference || !access) return null;
  try {
    const saved = JSON.parse(sessionStorage.getItem(prefix + reference));
    return saved?.access === access ? saved.view : null;
  } catch { return null; }
}

export function writeWorkspaceView(reference, access, view) {
  const { route, scope, opened, selected, up, conversation, pane, sessions, pinnedSessions, sessionWindows, agentTerminal } = view;
  const terminal = agentTerminal && { node: agentTerminal.node, pane: agentTerminal.pane };
  try {
    sessionStorage.setItem(prefix + reference, JSON.stringify({
      access, view: { route, scope, opened, selected, up, conversation, pane, sessions, pinnedSessions,
        sessionWindows, agentTerminal: terminal },
    }));
  } catch {}
}

export function readWorkspaceMachine(access) {
  try {
    const selected = JSON.parse(sessionStorage.getItem(machineKey));
    if (selected?.access === access && typeof selected.machine === 'string') return selected.machine;
  } catch {}
  return 'all';
}

export function writeWorkspaceMachine(access, machine) {
  try { sessionStorage.setItem(machineKey, JSON.stringify({ access, machine })); } catch {}
}

export function clearWorkspaceViews() {
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith(prefix)) sessionStorage.removeItem(key);
    }
  } catch {}
}
