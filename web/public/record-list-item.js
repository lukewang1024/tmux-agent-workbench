import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function recordStateBadge({ label, color }, { showLabel = false } = {}) {
  const badge = make('span', 'record-state');
  badge.style.setProperty('--state-color', color);
  const dot = make('span', 'state-dot');
  dot.setAttribute('aria-hidden', 'true');
  badge.append(dot);
  if (showLabel) {
    badge.append(make('span', 'record-state-label', label));
  } else {
    badge.setAttribute('aria-hidden', 'true');
    if (label) badge.dataset.tooltip = label;
  }
  return badge;
}

// A list can replace its rows while the user has focus in an action menu.
// Capture the stable control key before removing the old invoker.
export function preserveRecordListFocus(root, dismissMenu, fallback) {
  const invoker = dismissMenu?.(root);
  const focused = invoker || document.activeElement;
  const key = root.contains(focused) ? focused.dataset.listItemFocus : undefined;
  return () => {
    if (!key || focused.isConnected) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) return;
    const control = root.querySelector('[data-list-item-focus="' + CSS.escape(key) + '"]') || fallback;
    control?.focus({ preventScroll: true });
  };
}

export function recordListItem({
  className = '', openClass = '', title, subtitle, detail, icon, open, href, current,
  state, grip, menu, disclosure, expanded, focusId,
}) {
  const row = make('div', 'record-row ' + className);
  const primary = href ? make('a', 'record-open ' + openClass) : button('', 'record-open ' + openClass, open);
  if (href) {
    primary.href = href;
    primary.addEventListener('click', (event) => {
      if (event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      open(event);
    });
  }
  if (current) primary.setAttribute('aria-current', 'true');
  if (typeof expanded === 'boolean') primary.setAttribute('aria-expanded', String(expanded));
  if (focusId) primary.dataset.listItemFocus = focusId;
  primary.dataset.tooltipOverflow = '.record-copy b, .agent-meta';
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

  if (grip || state || menu) {
    const actions = make('div', 'record-actions');
    if (grip) {
      const handle = make('button', 'row-action pin-grip');
      handle.type = 'button';
      handle.setAttribute('aria-label', grip.label);
      handle.setAttribute('aria-description', grip.description);
      handle.append(glyph('grip'));
      actions.append(handle);
      if (focusId) handle.dataset.listItemFocus = focusId + '/grip';
    }
    if (state) {
      row.style.setProperty('--state-color', state.color);
      actions.append(recordStateBadge(state));
      if (state.label) primary.append(make('span', 'sr-only', state.label));
    }
    row.append(actions);
    menu?.(row, actions);
  }
  row.addEventListener('click', (event) => {
    if (!event.target.closest('button, a, input')) primary.click();
  });
  return row;
}
