import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

function tabIcon(source) {
  return ({ terminal: 'terminal', file: 'file', skill: 'select-text', diagram: 'preview-panel' })[source.kind] || 'link';
}

function bindMiddleClose(element, close) {
  element.addEventListener('mousedown', (event) => {
    if (event.button === 1) event.preventDefault();
  });
  element.addEventListener('auxclick', (event) => {
    if (event.button !== 1) return;
    event.preventDefault();
    close();
  });
}

export function mountLinkTabs(slot, { t, selectTab, closeTab, onTabMenu, onHold }) {
  const strip = slot.querySelector('.link-tabs');
  const trigger = slot.querySelector('.link-tab-trigger');
  const triggerLabel = trigger.querySelector('.picker-value');
  const picker = slot.querySelector('.link-tab-picker');
  const list = picker.querySelector('.link-tab-options');
  const sheet = mountSheet(picker);
  let tabs = new Map();
  let selected = '';

  function focusCurrent() {
    const current = sheet.isOpen ? list.querySelector('[aria-current="true"]')
      : slot.hasAttribute('data-compact') ? trigger : strip.querySelector('[aria-selected="true"]');
    current?.focus();
  }

  function fit() {
    if (!strip.clientWidth) return;
    // The strip stays laid out, off the accessibility tree, in compact mode.
    const compact = strip.scrollWidth > strip.clientWidth;
    const changed = slot.hasAttribute('data-compact') !== compact;
    const hadFocus = changed && slot.contains(document.activeElement);
    slot.toggleAttribute('data-compact', compact);
    if (!compact) sheet.close();
    if (hadFocus) focusCurrent();
  }

  function rows(vertical) {
    return Array.from(tabs, ([key, tab]) => {
      const current = key === selected;
      const controls = make('div', 'link-tab');
      const title = button(tab.label, vertical ? 'link-tab-title sheet-row' : 'link-tab-title', () => {
        if (vertical) sheet.close();
        selectTab(key);
      });
      title.replaceChildren(glyph(tabIcon(tab.source)), make('span', 'link-tab-label', tab.label));
      title.dataset.tooltip = tab.url?.href || tab.source.entry || tab.source.path || '';
      title.dataset.tooltipOverflow = '.link-tab-label';
      if (vertical) {
        title.setAttribute('aria-current', String(current));
      } else {
        controls.setAttribute('role', 'presentation');
        title.id = tab.id + '-tab';
        title.setAttribute('role', 'tab');
        title.setAttribute('aria-selected', String(current));
        title.tabIndex = current ? 0 : -1;
      }
      if (tab.page) title.setAttribute('aria-controls', tab.id);
      const remove = button('', 'link-tab-close', () => closeTab(key));
      remove.dataset.tooltip = t('closeLinkTab', { page: tab.label });
      remove.setAttribute('aria-label', remove.dataset.tooltip);
      remove.append(glyph('close'));
      const menu = (event) => {
        if (vertical && picker.open) sheet.close();
        onTabMenu(event, key, vertical ? trigger : title);
      };
      onHold(controls, (event) => {
        if (event.target.closest('.link-tab-close')) return false;
        menu(event);
      }, menu);
      bindMiddleClose(controls, () => closeTab(key, { preserveFocus: true }));
      controls.append(title, remove);
      return controls;
    });
  }

  function moveTab(event) {
    const buttons = [...event.currentTarget.querySelectorAll('.link-tab-title')];
    const index = buttons.indexOf(event.target);
    if (index < 0) return;
    const target = {
      ArrowLeft: (index + buttons.length - 1) % buttons.length,
      ArrowRight: (index + 1) % buttons.length,
      Home: 0,
      End: buttons.length - 1,
    }[event.key];
    if (!Number.isInteger(target)) return;
    event.preventDefault();
    buttons[target].click();
  }

  sheet.bind(trigger, () => {
    list.replaceChildren(...rows(true));
    sheet.open({ anchor: trigger, menu: true, adaptive: true, align: 'start' });
  });
  const compactMenu = (event) => {
    if (!tabs.has(selected)) return false;
    sheet.close();
    onTabMenu(event, selected, trigger);
  };
  onHold(trigger, compactMenu, compactMenu);
  bindMiddleClose(trigger, () => closeTab(selected, { preserveFocus: true }));
  strip.addEventListener('keydown', moveTab);
  new ResizeObserver(fit).observe(slot);

  return {
    closePicker: sheet.close,
    focusCurrent,
    render(entries, current) {
      tabs = entries;
      selected = current;
      const label = tabs.get(current)?.label || '';
      triggerLabel.textContent = label;
      trigger.querySelector('.link-tab-kind')?.remove();
      if (tabs.has(current)) {
        const icon = glyph(tabIcon(tabs.get(current).source));
        icon.classList.add('link-tab-kind');
        trigger.prepend(icon);
      }
      trigger.setAttribute('aria-label', t('rightPanelTabs') + ' · ' + label);
      strip.replaceChildren(...rows(false));
      fit();
      if (sheet.isOpen) {
        const hadFocus = list.contains(document.activeElement);
        list.replaceChildren(...rows(true));
        if (hadFocus) focusCurrent();
      }
    },
  };
}
