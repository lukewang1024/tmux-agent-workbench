import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { bindBackButton } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function mountProfile(dialog, trigger, { t, canOpen, beforeOpen, loadUsage, loadKeys, configureSettings }) {
  const sheet = mountSheet(dialog);
  const heading = dialog.querySelector('#profile-heading');
  const back = dialog.querySelector('#profile-back');
  const content = dialog.querySelector('.profile-content');
  const pages = [...dialog.querySelectorAll('[data-profile-page]')];
  const headings = { home: 'profile', keys: 'passkeys', settings: 'settings' };
  let page = 'home';

  function show(target) {
    page = target;
    for (const section of pages) section.hidden = section.dataset.profilePage !== target;
    back.hidden = target === 'home';
    heading.textContent = t(headings[target]);
    content.scrollTop = 0;
    if (target === 'keys') loadKeys();
    if (target === 'settings') configureSettings();
    if (sheet.isOpen) heading.focus({ preventScroll: true });
  }

  bindBackButton(back, () => show('home'));
  dialog.querySelector('#profile-close').addEventListener('click', sheet.close);
  dialog.querySelector('#profile-passkeys').addEventListener('click', () => show('keys'));
  dialog.querySelector('#profile-preferences').addEventListener('click', () => show('settings'));
  trigger.addEventListener('click', () => {
    if (!canOpen() || sheet.isOpen) return;
    beforeOpen();
    show('home');
    sheet.open({ trigger });
    loadUsage();
  });
  return {
    close: sheet.close,
    get isOpen() { return sheet.isOpen; },
    get page() { return page; },
  };
}
