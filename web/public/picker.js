import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function modelPickerOption({ id, label, loadPercent }, t, { lowercase = false } = {}) {
  const name = label || id;
  return { value: id, label: lowercase ? name.toLowerCase() : name,
    detail: Number.isSafeInteger(loadPercent) && loadPercent >= 0 ? t('modelLoad', { percent: loadPercent }) : '' };
}

export function mountPicker(dialog, { root, choice }) {
  const sheet = mountSheet(dialog, { root });
  const title = dialog.querySelector('#picker-title');
  const list = dialog.querySelector('#picker-options');

  function setPicker(trigger, label, options, value, update, { selectFirst = true, placeholder = label, wrap = false } = {}) {
    if (!options.length && sheet.invoker === trigger) sheet.close();
    const selected = options.find((option) => option.value === value) ?? (selectFirst ? options[0] : undefined);
    const text = selected?.label ?? placeholder;
    trigger.type = 'button';
    trigger.value = selected?.value || '';
    trigger.disabled = !options.length;
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-controls', dialog.id);
    if (!trigger.hasAttribute('aria-expanded')) trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-label', text === label ? label : label + ' · ' + text);
    trigger.dataset.tooltipOverflow = '.picker-value';
    if (trigger.textContent !== text) {
      trigger.replaceChildren(make('span', 'picker-value', text), glyph('down'));
    }
    trigger.onclick = () => {
      if (sheet.isOpen) return;
      dialog.toggleAttribute('data-match-anchor', Boolean(trigger.closest('form, .workspace-form, .pane-form')));
      title.textContent = label;
      list.replaceChildren();
      let group;
      for (const option of options) {
        if (option.group && option.group !== group) list.append(make('h3', 'subheading', option.group));
        group = option.group;
        const row = choice(option.label, option.detail || '', () => {
          if (option.disabled || trigger.disabled) return;
          sheet.close();
          if (option.value === trigger.value) return;
          setPicker(trigger, label, options, option.value, update, { selectFirst, placeholder, wrap });
          update?.(option.value);
        });
        row.disabled = Boolean(option.disabled);
        row.toggleAttribute('data-wrap', wrap);
        row.setAttribute('aria-current', String(option.value === trigger.value));
        if (option.info) {
          const info = make('button', 'picker-info');
          info.type = 'button';
          info.setAttribute('aria-label', option.label + ' · ' + option.info);
          info.dataset.tooltip = option.info;
          info.dataset.tooltipTouch = '';
          info.append(make('span', '', 'i'));
          const group = make('div', 'picker-option-with-info');
          group.append(row, info);
          list.append(group);
        } else list.append(row);
      }
      sheet.open({ anchor: trigger, trigger, menu: true, adaptive: true });
    };
  }

  return { get isOpen() { return sheet.isOpen; }, close: sheet.close, set: setPicker };
}
