import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';

export function mountSettings(dialog, { canOpen, beforeOpen, onOpen }) {
  const sheet = mountSheet(dialog);
  dialog.querySelector('#settings-close').addEventListener('click', sheet.close);
  function open(trigger) {
    if (!canOpen() || sheet.isOpen) return;
    beforeOpen();
    dialog.querySelector('.settings-content').scrollTop = 0;
    sheet.open({ trigger });
    onOpen();
  }
  return { open, close: sheet.close, get isOpen() { return sheet.isOpen; } };
}
