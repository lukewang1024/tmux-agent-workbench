import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function mountPicker(dialog, { root, choice }) {
  const sheet = mountSheet(dialog);
  const title = dialog.querySelector('#picker-title');
  const list = dialog.querySelector('#picker-options');

  function setPicker(trigger, label, options, value, update, { selectFirst = true } = {}) {
    const selected = options.find((option) => option.value === value) ?? (selectFirst ? options[0] : undefined);
    trigger.type = 'button';
    trigger.value = selected?.value || '';
    trigger.disabled = !options.length;
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-controls', dialog.id);
    trigger.setAttribute('aria-label', selected ? label + ' · ' + selected.label : label);
    trigger.dataset.tooltipOverflow = '.picker-value';
    if (trigger.textContent !== (selected?.label || label)) {
      trigger.replaceChildren(make('span', 'picker-value', selected?.label || label), glyph('down'));
    }
    trigger.onclick = () => {
      if (sheet.isOpen) return;
      title.textContent = label;
      list.replaceChildren();
      let group;
      for (const option of options) {
        if (option.group && option.group !== group) list.append(make('h3', 'subheading', option.group));
        group = option.group;
        const row = choice(option.label, '', () => {
          sheet.close();
          if (option.value === trigger.value) return;
          setPicker(trigger, label, options, option.value, update, { selectFirst });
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
