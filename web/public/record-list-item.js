import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

function recordStateBadge({ label, stale }) {
  const badge = make('span', 'record-state');
  badge.setAttribute('aria-hidden', 'true');
  badge.toggleAttribute('data-stale', Boolean(stale));
  if (label) badge.dataset.tooltip = label;
  badge.append(make('span', 'state-dot'));
  return badge;
}

// A list can replace its rows while the user has focus in an action menu.
// Capture the stable control key before removing the old invoker.
export function preserveRecordListFocus(root, dismissMenu, fallback) {
  const invoker = dismissMenu?.(root);
  const focused = invoker || document.activeElement;
  const key = root.contains(focused) ? focused.dataset.listItemFocus : undefined;
  return () => {
    if (!key) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) return;
    const control = root.querySelector('[data-list-item-focus="' + CSS.escape(key) + '"]') || fallback;
    control?.focus({ preventScroll: true });
    const pins = control?.closest('.pinned-list');
    if (pins?.clientHeight) {
      const row = control.getBoundingClientRect();
      const { top, bottom } = pins.getBoundingClientRect();
      const heading = control.closest('.pinned-records')?.querySelector(':scope > .subheading');
      if (row.top < Math.max(top, heading?.getBoundingClientRect().bottom ?? top) || row.bottom > bottom) {
        control.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
  };
}

export function recordStateCounts(summary, detailed = false) {
  const list = make('span', 'record-state-counts' + (detailed ? ' detailed' : ''));
  for (const { state, count, name, color } of summary) {
    const item = make('span', '', detailed ? name + ' ' + count : String(count));
    item.dataset.state = state;
    item.style.setProperty('--state-color', color);
    list.append(item);
  }
  return list;
}

export function recordListItem({
  className = '', openClass = '', title, subtitle, detail, icon, open, href, current,
  state, grip, menu, disclosure, expanded, focusId, menuChoice, count, summary, disabled = false,
}) {
  // Keep record selectors scoped to navigable entries, not their section headings.
  const section = count !== undefined;
  const row = make('div', 'record-item ' + (section ? '' : 'record-row ') + className);
  const control = 'record-primary ' + (section ? '' : 'record-open ') + openClass;
  const primary = href ? make('a', control) : button('', control, open);
  if (disabled) primary.disabled = true;
  if (href) {
    primary.href = href;
    primary.addEventListener('click', (event) => {
      if (event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (open(event) !== false) event.preventDefault();
    });
  }
  if (current) primary.setAttribute('aria-current', 'true');
  if (menuChoice) primary.dataset.menuChoice = '';
  if (typeof expanded === 'boolean') primary.setAttribute('aria-expanded', String(expanded));
  if (focusId) primary.dataset.listItemFocus = focusId;
  primary.dataset.tooltipOverflow = '.record-copy b, .agent-meta, .agent-meta-context';
  const copy = make('span', 'record-copy');
  copy.append(make('b', '', title));
  if (subtitle) copy.append(typeof subtitle === 'string' ? make('span', 'agent-meta', subtitle) : subtitle);
  if (detail) copy.append(make('span', 'agent-meta', detail));
  primary.append(icon, copy);
  const group = make('div', 'record-title-group');
  group.append(primary);
  if (disclosure?.position === 'title') group.append(disclosure.control);
  row.append(group);
  if (disclosure?.position === 'after-title') row.append(disclosure.control);

  if (grip || state || section || menu) {
    const actions = make('div', 'record-actions');
    if (grip) {
      const handle = make('button', 'row-action pin-grip');
      handle.type = 'button';
      handle.setAttribute('aria-label', grip.label);
      handle.setAttribute('aria-description', grip.description);
      handle.setAttribute('aria-haspopup', 'dialog');
      handle.setAttribute('aria-expanded', 'false');
      handle.append(glyph('grip'));
      actions.append(handle);
      if (focusId) handle.dataset.listItemFocus = focusId + '/grip';
    }
    if (section) {
      const badge = make('span', 'record-count', String(count));
      badge.setAttribute('aria-hidden', 'true');
      if (summary?.length) {
        const label = summary.map(({ name, count }) => name + ' ' + count).join(' · ');
        const distribution = recordStateCounts(summary);
        distribution.setAttribute('aria-hidden', 'true');
        distribution.dataset.tooltip = badge.dataset.tooltip = label;
        primary.setAttribute('aria-description', label);
        actions.append(distribution);
      }
      actions.append(badge);
      primary.append(make('span', 'sr-only', String(count)));
    }
    if (state) {
      row.style.setProperty('--state-color', state.color);
      actions.append(recordStateBadge(state));
      if (state.label) primary.append(make('span', 'sr-only', state.label));
    }
    row.append(actions);
    menu?.(row, actions, primary);
  }
  row.addEventListener('click', (event) => {
    if (!event.target.closest('button, a, input')) primary.click();
  });
  return row;
}
