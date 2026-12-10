import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function matchesSelection(selected, value) {
  return selected.size === 0 || selected.has(value);
}

export function changeSelection(selected, value) {
  if (value === undefined) selected.clear();
  else if (!selected.delete(value)) selected.add(value);
}

export function mountStateFilters(root, { showAll, onChange }) {
  const trigger = root.querySelector('.state-filter-trigger');
  const popover = root.querySelector('.state-filter-popover');
  let signature;
  let controls = new Map();
  let resets = new Map();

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
      resets.clear();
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
        const activeReset = document.activeElement?.dataset.filterReset;
        controls = new Map();
        resets = new Map();
        popover.replaceChildren();
        for (const { key, label, entries } of groups) {
          const section = make('div', 'filter-section');
          section.setAttribute('role', 'group');
          section.setAttribute('aria-label', label);
          const header = make('div', 'filter-section-header');
          const reset = button(showAll, 'filter-reset', () => {
            if (reset.getAttribute('aria-disabled') !== 'true') onChange(key);
          });
          reset.dataset.filterReset = key;
          resets.set(key, reset);
          header.append(make('div', 'subheading', label), reset);
          section.append(header);
          for (const { state, name } of entries) {
            const id = key + '/' + state;
            const toggle = button('', 'filter-option', () => onChange(key, state));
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
        (controls.get(active)?.toggle || resets.get(activeReset))?.focus({ preventScroll: true });
      }
      let filtered = false;
      for (const { key, entries, active = entries.some(({ selected }) => selected) } of groups) {
        if (active) filtered = true;
        resets.get(key).setAttribute('aria-disabled', String(!active));
        for (const { state, name, count, color, selected } of entries) {
          const control = controls.get(key + '/' + state);
          control.count.textContent = count ?? '';
          control.dot.style.setProperty('--state-color', color);
          control.toggle.setAttribute('aria-label', count == null ? name : name + ', ' + count);
          control.toggle.setAttribute('aria-pressed', String(Boolean(selected)));
        }
      }
      trigger.toggleAttribute('data-filtered', filtered);
    },
  };
}
