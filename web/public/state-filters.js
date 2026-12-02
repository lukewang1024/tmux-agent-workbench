import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function mountStateFilters(root, { onToggle }) {
  const toolbar = root.parentElement;
  const strip = root.querySelector('.state-filters');
  const trigger = root.querySelector('.state-filter-trigger');
  const popover = root.querySelector('.state-filter-popover');
  const fixedControls = [...toolbar.children].filter((control) => control !== root);
  const isOpen = () => popover.matches(':popover-open');
  let label;
  let inlineControls = new Map();
  let menuControls = new Map();

  function close() {
    if (isOpen()) popover.hidePopover();
  }

  function place() {
    const { right, bottom } = trigger.getBoundingClientRect();
    popover.style.setProperty('--filter-anchor', right + 'px');
    popover.style.setProperty('--filter-top', bottom + 5 + 'px');
  }

  function fit() {
    if (root.hidden || !toolbar.clientWidth) { close(); return; }
    const gap = parseFloat(getComputedStyle(toolbar).columnGap) || 0;
    const occupied = fixedControls.reduce((total, control) => {
      const width = control.offsetWidth;
      return total + (width ? width + gap : 0);
    }, 0);
    const compact = toolbar.clientWidth < strip.offsetWidth + occupied;
    const focus = document.activeElement;
    const changed = compact !== root.hasAttribute('data-compact');
    root.toggleAttribute('data-compact', compact);
    if (compact) {
      if (isOpen()) place();
      if (changed && strip.contains(focus)) trigger.focus({ preventScroll: true });
    } else {
      close();
      if (changed && (focus === trigger || popover.contains(focus))) {
        const control = inlineControls.get(focus.dataset.filter) || inlineControls.values().next().value;
        control?.button.focus({ preventScroll: true });
      }
    }
  }

  function controls(container, entries, inMenu) {
    container.replaceChildren();
    const result = new Map();
    for (const { state, name } of entries) {
      const toggle = button('', inMenu ? 'filter-option' : 'filter-chip', () => onToggle(state));
      const dot = make('span', 'state-dot');
      const count = make('b', 'filter-count');
      toggle.dataset.filter = state;
      if (!inMenu) toggle.dataset.tooltip = name;
      dot.setAttribute('aria-hidden', 'true');
      toggle.append(dot);
      if (inMenu) toggle.append(make('span', 'filter-name', name));
      toggle.append(count);
      if (inMenu) toggle.append(glyph('check'));
      container.append(toggle);
      result.set(state, { button: toggle, dot, count });
    }
    return result;
  }

  popover.addEventListener('beforetoggle', ({ newState }) => { if (newState === 'open') place(); });
  popover.addEventListener('toggle', ({ newState }) => {
    trigger.setAttribute('aria-expanded', String(newState === 'open'));
  });
  const observer = new ResizeObserver(fit);
  observer.observe(toolbar);
  observer.observe(strip);
  for (const control of fixedControls) observer.observe(control);
  return {
    close,
    reset() {
      close();
      label = undefined;
      inlineControls.clear();
      menuControls.clear();
      strip.replaceChildren();
      popover.replaceChildren();
      trigger.removeAttribute('data-filtered');
    },
    setVisible(visible) {
      root.hidden = !visible;
      fit();
    },
    render(groupLabel, entries) {
      if (label !== groupLabel) {
        close();
        label = groupLabel;
        for (const element of [strip, trigger, popover]) element.setAttribute('aria-label', label);
        trigger.dataset.tooltip = label;
        inlineControls = controls(strip, entries, false);
        menuControls = controls(popover, entries, true);
      }
      trigger.toggleAttribute('data-filtered', entries.some(({ enabled }) => !enabled));
      for (const { state, name, count, color, enabled } of entries) {
        for (const group of [inlineControls, menuControls]) {
          const control = group.get(state);
          if (control.count.textContent !== String(count)) control.count.textContent = count;
          control.dot.style.setProperty('--state-color', color);
          control.button.setAttribute('aria-label', name + ', ' + count);
          control.button.setAttribute('aria-pressed', String(enabled));
        }
      }
      fit();
    },
  };
}
