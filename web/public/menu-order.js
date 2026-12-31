// Assign actions by purpose, never by translated text: creation, access,
// pinning, naming, other organization, filtering, then destructive actions.
// New actions belong in the closest category; equal ranks keep their order.
// Non-action elements are barriers so headings and existing groups stay intact.
const order = Object.freeze({ add: 10, access: 20, agentTerminal: 20, pin: 30, rename: 40, organize: 45, filter: 50, close: 90 });

export function menuAction(row, purpose) {
  if (!Object.hasOwn(order, purpose)) throw new TypeError('Unknown menu action purpose');
  row.dataset.menuPurpose = purpose;
  return row;
}

export function orderMenuActions(items) {
  const result = [];
  let group = [];
  function flush() {
    group.sort((a, b) => (order[a.dataset.menuPurpose] ?? order.organize) - (order[b.dataset.menuPurpose] ?? order.organize));
    result.push(...group);
    group = [];
  }
  for (const item of items) {
    if (item?.dataset?.menuPurpose || item?.classList?.contains('sheet-row')) group.push(item);
    else { flush(); result.push(item); }
  }
  flush();
  return result;
}

export function hasCliControls(item) {
  return Boolean(item.chat && !item.terminatedAt && !item.exited && !item.stale && item.pane?.key && item.chatFeatures?.cliLifecycle);
}

export function canSwitchPeer(item) {
  return Boolean(!item.direction && item.chat && item.thread && !item.exited && !item.stale
    && item.pane && !item.pane.teamPane && !item.pane.directionSubowner
    && ['codex', 'trae', 'traex', 'antigravity', 'opencode', 'claude'].includes(item.kind));
}

export function localMoves(item, machine) {
  if (!item.canMove || !item.pane) return [];
  return (machine.sessions || []).filter(s => s.moveDirection && s.moveDirection !== item.direction && s.id !== item.pane.session);
}

// Publish capabilities only. The local command resolves the live target again on selection.
export function sidebarMenu(item, machine) {
  const actions = [];
  if (hasCliControls(item)) actions.push('cli');
  if (item.fixedPin || (item.worker && !item.worker.direction)) actions.push('no-pin');
  if (item.direction && item.canRename) actions.push('rename');
  if (item.organization?.key) actions.push('organize');
  if (canSwitchPeer(item)) actions.push(item.pane.handoff ? 'progress' : 'switch');
  if (localMoves(item, machine).length) actions.push('move');
  return actions;
}

export const peerProfiles = [
  { value: 'traex-machine', label: 'TraeX' },
  { value: 'agy-machine', label: 'Antigravity (AGY)' },
  { value: 'codex-machine', label: 'Codex' },
  { value: 'claude-machine', label: 'Claude Code' },
];

export function peerHandoffText(profile, requestId, note) {
  return [
    'Please hand this work over now. Use the handoff skill if available with these exact options.',
    'Review all active cards, stop edits, and prepare a summary of objectives, progress, worktree, verification, remaining steps, risks and task IDs. Omit secrets.',
    'From your own pane run tmux-agent-workbench agent handoff --require-accept --target ' + profile
      + ' --request-id ' + requestId + ' with your summary on stdin via a quoted heredoc. Do not substitute profiles or close panes yourself.',
    'After launch stop work and yield to the successor. Report any failure and keep this session open.',
    note.trim() && 'Additional context: ' + note.trim(),
  ].filter(Boolean).join('\n');
}
