import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function matchesSelection(selected, value) {
  return selected.size === 0 || selected.has(value);
}

export function changeSelection(selected, value) {
  if (value === undefined) selected.clear();
  else if (!selected.delete(value)) selected.add(value);
}

// All grouped filter and view menus share the same scrolling boundary.
export function filterSection(label, ...actions) {
  const section = make('div', 'filter-section');
  section.setAttribute('role', 'group');
  section.setAttribute('aria-label', label);
  const header = make('div', 'sheet-section-head filter-section-header');
  header.append(make('div', 'subheading', label), ...actions);
  section.append(header);
  return section;
}

export function mountStateFilters(root, { showAll, onChange }) {
  const trigger = root.querySelector('[aria-haspopup="dialog"]');
  const sheet = mountSheet(root.querySelector('dialog'));
  const options = root.querySelector('.state-filter-options');
  let signature;
  let controls = new Map();
  let resets = new Map();

  sheet.bind(trigger, () => sheet.open({ anchor: trigger, menu: true, adaptive: true }));
  return {
    close: sheet.close,
    reset() {
      sheet.close();
      signature = undefined;
      controls.clear();
      resets.clear();
      options.replaceChildren();
      trigger.removeAttribute('data-filtered');
    },
    setVisible(visible) {
      root.hidden = !visible;
      if (!visible) sheet.close();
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
        options.replaceChildren();
        for (const { key, label, entries, invert, resetLabel } of groups) {
          const reset = button(resetLabel || showAll, 'filter-reset', () => {
            if (reset.getAttribute('aria-disabled') !== 'true') onChange(key);
          });
          reset.dataset.filterReset = key;
          resets.set(key, reset);
          const actions = invert ? [button(invert.label, 'filter-reset', () => invert.run(key)), reset] : [reset];
          const section = filterSection(label, ...actions);
          section.dataset.filterGroup = key;
          for (const { state, name } of entries) {
            const id = key + '/' + state;
            const toggle = button('', 'sheet-row filter-option', () => onChange(key, state));
            const dot = make('span', 'state-dot');
            const count = make('b', 'filter-count');
            toggle.dataset.filter = state;
            toggle.dataset.filterKey = id;
            dot.setAttribute('aria-hidden', 'true');
            toggle.append(dot, make('span', 'filter-name', name), count, glyph('check'));
            section.append(toggle);
            controls.set(id, { toggle, dot, count });
          }
          options.append(section);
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
