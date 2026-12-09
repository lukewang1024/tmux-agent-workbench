import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function mountStateFilters(root, { onToggle }) {
  const trigger = root.querySelector('.state-filter-trigger');
  const popover = root.querySelector('.state-filter-popover');
  let signature;
  let controls = new Map();

  function close() {
    if (popover.matches(':popover-open')) popover.hidePopover();
  }

  function place() {
    const { right, bottom } = trigger.getBoundingClientRect();
    popover.style.setProperty('--filter-anchor', right + 'px');
    popover.style.setProperty('--filter-top', bottom + 5 + 'px');
  }

  popover.addEventListener('beforetoggle', ({ newState }) => { if (newState === 'open') place(); });
  popover.addEventListener('toggle', ({ newState }) => {
    trigger.setAttribute('aria-expanded', String(newState === 'open'));
  });
  new ResizeObserver(() => { if (popover.matches(':popover-open')) place(); }).observe(trigger.parentElement.parentElement);
  return {
    close,
    reset() {
      close();
      signature = undefined;
      controls.clear();
      popover.replaceChildren();
      trigger.removeAttribute('data-filtered');
    },
    setVisible(visible) {
      root.hidden = !visible;
      if (!visible) close();
    },
    render(groups) {
      const next = JSON.stringify(groups.map(({ key, label, entries }) => [key, label,
        entries.map(({ state, name }) => [state, name])]));
      if (signature !== next) {
        signature = next;
        const active = document.activeElement?.dataset.filterKey;
        controls = new Map();
        popover.replaceChildren();
        for (const { key, label, entries } of groups) {
          const section = make('div', 'filter-section');
          section.setAttribute('role', 'group');
          section.setAttribute('aria-label', label);
          section.append(make('div', 'subheading', label));
          for (const { state, name } of entries) {
            const id = key + '/' + state;
            const toggle = button('', 'filter-option', () => onToggle(key, state));
            const dot = make('span', 'state-dot');
            const count = make('b', 'filter-count');
            toggle.dataset.filter = state;
            toggle.dataset.filterKey = id;
            dot.setAttribute('aria-hidden', 'true');
            toggle.append(dot, make('span', 'filter-name', name), count, glyph('check'));
            section.append(toggle);
            controls.set(id, { toggle, dot, count });
          }
          popover.append(section);
        }
        controls.get(active)?.toggle.focus({ preventScroll: true });
      }
      trigger.toggleAttribute('data-filtered', groups.some(({ entries }) =>
        entries.some(({ enabled, filtering }) => filtering ?? !enabled)));
      for (const { key, entries } of groups) {
        for (const { state, name, count, color, enabled } of entries) {
          const control = controls.get(key + '/' + state);
          control.count.textContent = count ?? '';
          control.dot.style.setProperty('--state-color', color);
          control.toggle.setAttribute('aria-label', count == null ? name : name + ', ' + count);
          control.toggle.setAttribute('aria-pressed', String(enabled));
        }
      }
    },
  };
}
