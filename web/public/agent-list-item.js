import { AgentRole, agentRole, agentRoleLabel, agentRoleTitle, executorCountLabel } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make, restoreFocusOnFrame } from './dom.js?v=WORKBENCH_CACHE_VERSION';

function subtitle(item, role, { t, sidebar, pinnedSection, kindName }) {
  if (item.sessionRecord) {
    return [t('agentCount', { count: item.agentCount }), item.branch].filter(Boolean).join(' · ');
  }
  if (role === AgentRole.Owner) {
    const count = item.team?.workers;
    const owner = agentRoleLabel(t, role);
    return Number.isSafeInteger(count) && count > 0
      ? t('agentOwnerWithCount', { owner, executors: executorCountLabel(t, count) })
      : owner;
  }
  const label = agentRoleLabel(t, role) || item.worker?.title || kindName;
  if (pinnedSection && role === AgentRole.Executor && item.session) return [label, item.session].join(' · ');
  return [label, sidebar?.sort !== 'grouped' ? item.session : ''].filter(Boolean).join(' · ');
}

function disclosure(item, { t, focusKey, sessionExpanded, teamExpanded, toggleSession, toggleTeam }, focusId) {
  const session = item.sessionRecord;
  if (session ? !item.windows?.length : !(item.team?.workers > 0)) return null;

  const direction = item.team?.direction;
  const kind = session ? 'session-toggle' : direction ? 'team-toggle direction-toggle' : 'team-toggle';
  const expanded = session ? sessionExpanded : teamExpanded;
  const control = button('', 'row-action ' + kind, session ? toggleSession : toggleTeam);
  control.append(glyph(session ? 'next' : 'down'));
  if (!session && !direction) control.append(make('span', 'team-count', String(item.team.workers)));
  const label = session ? t(expanded ? 'collapseSession' : 'expandSession', { session: item.title })
    : t(direction ? 'directionWorkers' : 'teamWorkers',
      { executors: executorCountLabel(t, item.team.workers), blocked: item.team.blocked, done: item.team.done });
  control.setAttribute('aria-label', label);
  control.setAttribute('aria-expanded', String(expanded));
  control.dataset.listItemFocus = focusId;
  if (focusKey === focusId) restoreFocusOnFrame(control);
  return control;
}

export function agentListItem(item, options) {
  const { t, key, current, focusKey, sidebar, icon, state, color, pinned, pinnedSection, pinnedMember, open, mountMenu } = options;
  const role = agentRole(item);
  const container = make('div', 'record-row');
  container.classList.toggle('worker-row', Boolean(item.worker));
  container.classList.toggle('direction-member-row', Boolean(item.worker?.direction && !pinnedSection));
  container.classList.toggle('expert-row', role === AgentRole.Owner);
  container.classList.toggle('session-record', Boolean(item.sessionRecord));
  container.style.setProperty('--state-color', color);

  const row = button('', 'agent-row', open);
  row.dataset.tooltipOverflow = '.record-copy b, .agent-meta';
  row.dataset.record = key;
  row.dataset.listItemFocus = key + (pinnedSection ? '/pinned' : pinnedMember ? '/pinned-member' : '/row');
  if (current) row.setAttribute('aria-current', 'true');
  if (focusKey === row.dataset.listItemFocus) restoreFocusOnFrame(row);

  const copy = make('span', 'record-copy');
  const name = item.worker?.direction ? item.worker.title : item.worker?.name || item.title;
  const title = agentRoleTitle(t, name, role);
  copy.append(make('b', '', title), make('span', 'agent-meta', subtitle(item, role, options)));
  if (item.exited) copy.append(make('span', 'agent-meta', t('agentExited')));
  row.append(icon, copy);

  const primary = make('div', 'record-title-group');
  primary.append(row);
  const toggle = disclosure(item, options, row.dataset.listItemFocus + '/toggle');
  if (toggle && item.sessionRecord) row.setAttribute('aria-expanded', String(options.sessionExpanded));
  if (toggle && item.sessionRecord) container.append(toggle);
  if (toggle && item.team?.direction) primary.append(toggle);
  container.append(primary);
  if (toggle && !item.sessionRecord && !item.team?.direction) container.append(toggle);

  const actions = make('div', 'record-actions');
  if (options.reorderable) {
    const grip = make('button', 'row-action pin-grip');
    grip.type = 'button';
    grip.setAttribute('aria-label', t('reorderPinnedAgent', { agent: title }));
    grip.setAttribute('aria-description', t('reorderPinnedAgentKeys'));
    grip.dataset.listItemFocus = row.dataset.listItemFocus + '/grip';
    grip.append(glyph('grip'));
    actions.append(grip);
    if (focusKey === grip.dataset.listItemFocus) restoreFocusOnFrame(grip);
  }
  if (item.confirmationCount > 0) {
    const count = make('span', 'confirmation-badge', String(item.confirmationCount));
    count.dataset.tooltip = t('confirmationCount', { count: item.confirmationCount });
    count.setAttribute('aria-hidden', 'true');
    actions.append(count);
    row.append(make('span', 'sr-only', count.dataset.tooltip));
  }
  if (pinned && !pinnedSection && !pinnedMember) {
    const pin = glyph('pin');
    pin.classList.add('pin-marker');
    actions.append(pin);
    row.append(make('span', 'sr-only', t('pinned')));
  }
  const badge = make('span', 'record-state');
  badge.dataset.tooltip = state;
  badge.setAttribute('aria-hidden', 'true');
  badge.append(make('span', 'state-dot'));
  actions.append(badge);
  row.append(make('span', 'sr-only', state));
  container.append(actions);

  const canPin = sidebar && item.pane && !item.fixedPin && (!item.worker || item.worker.direction);
  const hasAgent = !item.sessionRecord && item.pane && item.kind !== 'shell';
  if (canPin || hasAgent) mountMenu(container, actions);
  container.addEventListener('click', (event) => {
    if (!event.target.closest('button')) open();
  });
  return container;
}
