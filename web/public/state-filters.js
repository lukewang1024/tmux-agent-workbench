import { button, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function mountStateFilters({ label, states, names, onToggle }) {
  const element = make('div', 'state-filters');
  element.setAttribute('role', 'group');
  element.setAttribute('aria-label', label);
  const controls = new Map();
  for (const state of states) {
    const toggle = button('', 'filter-chip', () => onToggle(state));
    const dot = make('span', 'state-dot');
    const count = make('b', 'filter-count');
    toggle.dataset.tooltip = names[state];
    dot.setAttribute('aria-hidden', 'true');
    toggle.append(dot, count);
    element.append(toggle);
    controls.set(state, { toggle, dot, count });
  }
  return {
    element,
    render(entries) {
      for (const { state, count, color, enabled } of entries) {
        const control = controls.get(state);
        if (control.count.textContent !== String(count)) control.count.textContent = count;
        control.dot.style.setProperty('--state-color', color);
        control.toggle.setAttribute('aria-label', names[state] + ', ' + count);
        control.toggle.setAttribute('aria-pressed', String(enabled));
      }
    },
  };
}
