// The path names the page. Workspace details use a per-tab reference so no
// Agent, machine or pane identifiers appear in the address bar.
const referencePattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
export const workspacePathPattern = new RegExp('^/(?:(agents|sessions)(?:/(' + referencePattern
  + '))?|(kanban|tasks)(?:/([1-9]\\d{0,15}))?|(favorites))/?$');
const prefix = 'workbench.navigation-v1/';
const viewOptionsKey = prefix + 'options';
const sidebarExpansionKey = prefix + 'sidebar-expansion';

export function parseWorkspacePath(path) {
  const match = workspacePathPattern.exec(path);
  if (!match) return null;
  return { route: match[1] || match[5] || 'kanban', reference: match[2], task: match[3] === 'kanban' ? match[4] : undefined,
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
  const { route, scope, opened, selected, up, conversation, pane, agentTerminal } = view;
  const terminal = agentTerminal && { node: agentTerminal.node, pane: agentTerminal.pane };
  try {
    sessionStorage.setItem(prefix + reference, JSON.stringify({
      access, view: { route, scope, opened, selected, up, conversation, pane, agentTerminal: terminal },
    }));
  } catch {}
}

export function readWorkspaceOptions(access) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(viewOptionsKey));
    if (saved?.access === access) return saved.options || {};
  } catch {}
  return {};
}

export function writeWorkspaceOptions(access, options) {
  try { sessionStorage.setItem(viewOptionsKey, JSON.stringify({ access, options })); } catch {}
}

export function readSidebarExpansion(access) {
  if (!access) return null;
  for (const name of ['localStorage', 'sessionStorage']) {
    try {
      const saved = JSON.parse(window[name].getItem(sidebarExpansionKey));
      if (saved?.access === access) return saved.expansion;
    } catch {}
  }
  return null;
}

export function writeSidebarExpansion(access, expansion) {
  if (!access) return;
  for (const name of ['localStorage', 'sessionStorage']) {
    try {
      window[name].setItem(sidebarExpansionKey, JSON.stringify({ access, expansion }));
      return;
    } catch {}
  }
}

export function clearSidebarExpansion(access) {
  for (const name of ['localStorage', 'sessionStorage']) {
    try {
      const storage = window[name];
      if (!access || JSON.parse(storage.getItem(sidebarExpansionKey))?.access === access) {
        storage.removeItem(sidebarExpansionKey);
      }
    } catch {}
  }
}

export function clearWorkspaceViews() {
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith(prefix)) sessionStorage.removeItem(key);
    }
  } catch {}
}
