import { button, glyph, make, restoreFocusOnFrame } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function recordListItem({
  className = '', openClass = '', title, subtitle, detail, icon, open, href, current,
  state, grip, menu, disclosure, expanded, focusId, focusKey,
}) {
  const row = make('div', 'record-row ' + className);
  const primary = href ? make('a', 'record-open ' + openClass) : button('', 'record-open ' + openClass, open);
  if (href) {
    primary.href = href;
    primary.addEventListener('click', (event) => {
      if (event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      open();
    });
  }
  if (current) primary.setAttribute('aria-current', 'true');
  if (typeof expanded === 'boolean') primary.setAttribute('aria-expanded', String(expanded));
  if (focusId) {
    primary.dataset.listItemFocus = focusId;
    if (focusId === focusKey) restoreFocusOnFrame(primary);
  }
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
      if (focusId) {
        handle.dataset.listItemFocus = focusId + '/grip';
        if (handle.dataset.listItemFocus === focusKey) restoreFocusOnFrame(handle);
      }
    }
    if (state) {
      row.style.setProperty('--state-color', state.color);
      const badge = make('span', 'record-state');
      badge.setAttribute('aria-hidden', 'true');
      badge.append(make('span', 'state-dot'));
      actions.append(badge);
      if (state.label) {
        badge.dataset.tooltip = state.label;
        primary.append(make('span', 'sr-only', state.label));
      }
    }
    row.append(actions);
    const trigger = menu?.(row, actions);
    if (focusKey && trigger?.dataset.listItemFocus === focusKey) restoreFocusOnFrame(trigger);
  }
  row.addEventListener('click', (event) => {
    if (!event.target.closest('button, a')) primary.click();
  });
  return row;
}
