import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const maxMachineWidth = 104;

export function mountStateFilters(root, { states, names, onToggle }) {
  const toolbar = root.parentElement;
  const strip = root.querySelector('#state-filters');
  const trigger = root.querySelector('#state-filter-trigger');
  const popover = root.querySelector('#state-filter-popover');
  const machine = toolbar.querySelector('#machine');
  const machineName = machine.querySelector('b');
  const fixedControls = [...toolbar.children].filter((control) => control !== root && control !== machine);
  const isOpen = () => popover.matches(':popover-open');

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
    const occupied = fixedControls.reduce((width, control) => width + control.offsetWidth, 0);
    // Leave room for the machine label before offering four inline counts.
    const machineWidth = Math.min(maxMachineWidth, machine.offsetWidth - machineName.offsetWidth + machineName.scrollWidth);
    const compact = toolbar.clientWidth < strip.offsetWidth + occupied + (fixedControls.length + 1) * gap + machineWidth;
    const focus = document.activeElement;
    const changed = compact !== root.hasAttribute('data-compact');
    root.toggleAttribute('data-compact', compact);
    if (compact) {
      if (isOpen()) place();
      if (changed && strip.contains(focus)) trigger.focus({ preventScroll: true });
    } else {
      close();
      if (changed && (focus === trigger || popover.contains(focus))) {
        (inlineControls.get(focus.dataset.filter) || inlineControls.get(states[0])).button.focus({ preventScroll: true });
      }
    }
  }

  function controls(container, inMenu) {
    const result = new Map();
    for (const state of states) {
      const toggle = button('', inMenu ? 'filter-option' : 'filter-chip', () => onToggle(state));
      const name = names[state];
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

  const inlineControls = controls(strip, false);
  const menuControls = controls(popover, true);
  popover.addEventListener('beforetoggle', ({ newState }) => { if (newState === 'open') place(); });
  popover.addEventListener('toggle', ({ newState }) => {
    trigger.setAttribute('aria-expanded', String(newState === 'open'));
  });
  const observer = new ResizeObserver(fit);
  observer.observe(toolbar);
  observer.observe(strip);
  return {
    close,
    setVisible(visible) {
      root.hidden = !visible;
      fit();
    },
    render(entries) {
      trigger.toggleAttribute('data-filtered', entries.some(({ enabled }) => !enabled));
      for (const { state, count, color, enabled } of entries) {
        for (const group of [inlineControls, menuControls]) {
          const control = group.get(state);
          if (control.count.textContent !== String(count)) control.count.textContent = count;
          control.dot.style.setProperty('--state-color', color);
          control.button.setAttribute('aria-label', names[state] + ', ' + count);
          control.button.setAttribute('aria-pressed', String(enabled));
        }
      }
      fit();
    },
  };
}
