import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function modelPickerOption({ id, label, loadPercent }, t, { lowercase = false } = {}) {
  const name = label || id;
  return { value: id, label: lowercase ? name.toLowerCase() : name,
    detail: Number.isSafeInteger(loadPercent) && loadPercent >= 0 ? t('modelLoad', { percent: loadPercent }) : '' };
}

export function mountPicker(dialog, { root, choice }) {
  const sheet = mountSheet(dialog);
  const title = dialog.querySelector('#picker-title');
  const list = dialog.querySelector('#picker-options');

  function setPicker(trigger, label, options, value, update, { selectFirst = true, placeholder = label } = {}) {
    const selected = options.find((option) => option.value === value) ?? (selectFirst ? options[0] : undefined);
    const text = selected?.label ?? placeholder;
    trigger.type = 'button';
    trigger.value = selected?.value || '';
    trigger.disabled = !options.length;
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-controls', dialog.id);
    trigger.setAttribute('aria-label', text === label ? label : label + ' · ' + text);
    trigger.dataset.tooltipOverflow = '.picker-value';
    if (trigger.textContent !== text) {
      trigger.replaceChildren(make('span', 'picker-value', text), glyph('down'));
    }
    trigger.onclick = () => {
      if (sheet.isOpen) return;
      title.textContent = label;
      list.replaceChildren();
      let group;
      for (const option of options) {
        if (option.group && option.group !== group) list.append(make('h3', 'subheading', option.group));
        group = option.group;
        const row = choice(option.label, option.detail || '', () => {
          sheet.close();
          if (option.value === trigger.value) return;
          setPicker(trigger, label, options, option.value, update, { selectFirst, placeholder });
          update?.(option.value);
        });
        row.setAttribute('aria-current', String(option.value === trigger.value));
        list.append(row);
      }
      const host = trigger.closest('dialog:is([open], :popover-open)') || root;
      if (dialog.parentElement !== host) host.append(dialog);
      sheet.open({ anchor: trigger, trigger, menu: true, adaptive: true });
    };
  }

  return { get isOpen() { return sheet.isOpen; }, close: sheet.close, set: setPicker };
}
