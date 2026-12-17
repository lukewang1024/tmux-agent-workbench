import { AgentRole, agentRole, agentRoleLabel, agentRoleTitle, executorCountLabel } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { recordListItem } from './record-list-item.js?v=WORKBENCH_CACHE_VERSION';

function subtitle(item, role, { t, sidebar, pinnedSection, kindName }) {
  if (item.sessionRecord) {
    return [t('agentCount', { count: item.agentCount }), item.branch].filter(Boolean).join(' · ');
  }
  if (role === AgentRole.Owner) {
    const count = item.team?.workers;
    const executors = Number.isSafeInteger(count) && count > 0 ? executorCountLabel(t, count) : '';
    return [agentRoleLabel(t, role), executors].filter(Boolean).join(' · ');
  }
  const label = agentRoleLabel(t, role) || item.worker?.title || kindName;
  if (pinnedSection && role === AgentRole.Executor && item.session) return [label, item.session].join(' · ');
  return [label, sidebar?.sort !== 'grouped' ? item.session : ''].filter(Boolean).join(' · ');
}

function disclosure(item, { t, sessionExpanded, teamExpanded, toggleSession, toggleTeam }, focusId) {
  const session = item.sessionRecord;
  if (session ? !item.windows?.length : !((item.team?.visibleWorkers ?? item.team?.workers) > 0)) return null;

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
  return control;
}

export function agentListItem(item, options) {
  const { t, key, current, sidebar, icon, state, pinnedSection, pinnedMember, open, mountMenu, dismissable,
    title: titleOverride, metadata, menuChoice = false,
    nested = item.worker?.direction && !pinnedSection } = options;
  const role = agentRole(item);
  const name = titleOverride ?? (item.worker?.direction ? item.worker.title : item.worker?.name || item.title);
  const title = item.manualTitle || agentRoleTitle(t, name, role);
  const context = [
    metadata ?? subtitle(item, role, options), options.showHost && item.host,
  ].filter(Boolean).join(' · ');
  const meta = make('span', 'agent-meta');
  if (item.confirmationCount > 0) {
    if (context) meta.append(make('span', 'agent-meta-context', context), ' · ');
    meta.append(make('span', 'record-confirmation-count', t('confirmationCount', { count: item.confirmationCount })));
  } else meta.textContent = context;
  const focusId = key + (pinnedSection ? '/pinned' : pinnedMember ? '/pinned-member' : '/row');
  const toggle = menuChoice ? null : disclosure(item, options, focusId + '/toggle');
  const canPin = sidebar && item.pane && !item.fixedPin && (!item.worker || item.worker.direction);
  const hasAgent = !item.sessionRecord && item.pane && item.kind !== 'shell';
  const directionAgent = !item.sessionRecord && item.direction && role;
  const row = recordListItem({
    className: [
      item.worker && 'worker-row',
      nested && 'direction-member-row',
      role === AgentRole.Owner && 'expert-row',
      item.sessionRecord && 'session-record',
    ].filter(Boolean).join(' '),
    openClass: 'agent-row',
    title, subtitle: meta, detail: item.exited && t('agentExited'), icon, open, current,
    state, focusId, menuChoice,
    expanded: item.sessionRecord && toggle ? options.sessionExpanded : undefined,
    disclosure: toggle && {
      control: toggle,
      position: item.sessionRecord || item.team?.direction ? 'title' : 'after-title',
    },
    grip: !menuChoice && options.reorderable && {
      label: item.sessionRecord ? t('reorderPinnedSession', { session: title }) : t('reorderPinnedAgent', { agent: title }),
      description: t(item.sessionRecord ? 'reorderPinnedSessionKeys' : 'reorderPinnedAgentKeys'),
    },
    menu: !menuChoice && (directionAgent || (item.terminatedAt ? dismissable : canPin || hasAgent || (item.sessionRecord && typeof item.canClose === 'boolean')))
      ? mountMenu : null,
  });
  const primary = row.querySelector('.record-open');
  primary.dataset.record = key;
  if (options.unsentKey) {
    const badge = make('span', 'record-unsent', t('unsentBadge'));
    badge.dataset.unsentConversation = options.unsentKey;
    badge.hidden = !options.unsent;
    primary.append(badge);
  }
  return row;
}
