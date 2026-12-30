import { subtitleParts } from './agent-subtitle.js?v=WORKBENCH_CACHE_VERSION';
import { AgentRole, agentRole, agentRoleTitle, executorCountLabel } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { recordListItem } from './record-list-item.js?v=WORKBENCH_CACHE_VERSION';

function subtitle(item, { t, kindName }) {
  if (item.sessionRecord) {
    return [t('agentCount', { count: item.agentCount }), item.branch].filter(Boolean).join(' · ');
  }
  return kindName || '';
}

function contextLine(item, options) {
  const meta = make('span', 'agent-meta');
  const context = make('span', 'agent-meta-context');
  const parts = subtitleParts(item.organization);
  if (!parts.length && !options.metadata) parts.push(['detail', subtitle(item, options)]);
  if (options.metadata) parts.push(['detail', options.metadata]);
  if (options.showHost && item.host) parts.push(['host', item.host]);
  for (const [type, text] of parts) {
    if (!text) continue;
    if (context.childElementCount) context.append(' · ');
    context.append(make('span', 'agent-context-' + type, text));
  }
  if (context.childElementCount) meta.append(context);
  if (item.confirmationCount > 0) {
    if (context.childElementCount) meta.append(' · ');
    meta.append(make('span', 'record-confirmation-count', options.t('confirmationCount', { count: item.confirmationCount })));
  }
  return meta;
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
    title: titleOverride, menuChoice = false,
    nested = item.worker?.direction && !pinnedSection } = options;
  const role = agentRole(item);
  const name = titleOverride ?? (item.worker?.direction ? item.worker.title : item.worker?.name || item.title);
  const info = item.organization;
  const title = info?.title || item.manualTitle || agentRoleTitle(t, name, role);
  const meta = contextLine(item, options);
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
    menu: !menuChoice && (directionAgent || (item.terminatedAt ? dismissable : canPin || hasAgent || (item.sessionRecord && typeof item.canClose === 'boolean')))
      ? mountMenu : null,
  });
  const primary = row.querySelector('.record-open');
  primary.dataset.record = key;
  if (info) primary.title = [title, meta.textContent, ...(info.goals || [])].filter(Boolean).join(' · ');
  if (options.unsentKey) {
    const badge = make('span', 'record-unsent', t('unsentBadge'));
    badge.dataset.unsentConversation = options.unsentKey;
    badge.hidden = !options.unsent;
    primary.append(badge);
  }
  return row;
}
