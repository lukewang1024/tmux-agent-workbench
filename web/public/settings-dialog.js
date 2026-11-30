import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';

export function mountSettings(dialog, trigger, { canOpen, beforeOpen, onOpen }) {
  const sheet = mountSheet(dialog);
  dialog.querySelector('#settings-close').addEventListener('click', sheet.close);
  trigger.addEventListener('click', () => {
    if (!canOpen() || sheet.isOpen) return;
    beforeOpen();
    dialog.querySelector('.settings-content').scrollTop = 0;
    sheet.open({ trigger });
    onOpen();
  });
  return { close: sheet.close, get isOpen() { return sheet.isOpen; } };
}
