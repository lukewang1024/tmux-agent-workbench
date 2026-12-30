import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';

// Keep the directory in sync with sections that appear after sign-in or node discovery.
function mountSectionNavigation(nav, content) {
  const entries = [...content.querySelectorAll(':scope > .settings-section')].map((section) => {
    const title = section.querySelector('h3');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'plain';
    button.textContent = title.dataset.nav || title.textContent;
    section.id ||= title.id + '-section';
    button.setAttribute('aria-controls', section.id);
    button.addEventListener('click', () => {
      content.scrollTop += section.getBoundingClientRect().top - content.getBoundingClientRect().top;
      // Several short sections at the end can share the same scroll position.
      selectedTop = content.scrollTop;
      select(button);
    });
    nav.append(button);
    return { section, button };
  });
  let selectedTop;
  function select(active) {
    if (!active || active.hasAttribute('aria-current')) return;
    nav.querySelector('[aria-current]')?.removeAttribute('aria-current');
    active.setAttribute('aria-current', 'location');
    if (nav.scrollWidth > nav.clientWidth) {
      nav.scrollLeft += active.getBoundingClientRect().left - nav.getBoundingClientRect().left
        - (nav.clientWidth - active.offsetWidth) / 2;
    } else active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function track() {
    if (selectedTop === content.scrollTop || !content.clientHeight) return;
    selectedTop = undefined;
    const visible = entries.filter(({ section }) => !section.hidden);
    const top = content.getBoundingClientRect().top;
    const atEnd = content.scrollTop > 0 && content.scrollHeight - content.clientHeight - content.scrollTop < 2;
    select((atEnd ? visible.at(-1) : visible.findLast(({ section }) => section.getBoundingClientRect().top <= top + 2)
      || visible[0])?.button);
  }
  function sync() {
    for (const { section, button } of entries) button.hidden = section.hidden;
    selectedTop = undefined;
    track();
  }
  const observer = new MutationObserver(sync);
  for (const { section } of entries) observer.observe(section, { attributeFilter: ['hidden'] });
  content.addEventListener('scroll', track, { passive: true });
  return sync;
}

export function mountSettings(dialog, { canOpen, beforeOpen, onOpen }) {
  const sync = mountSectionNavigation(dialog.querySelector('.settings-nav'), dialog.querySelector('.settings-content'));
  const sheet = mountSheet(dialog);
  dialog.querySelector('#settings-close').addEventListener('click', sheet.close);
  function open(trigger) {
    if (!canOpen() || sheet.isOpen) return;
    beforeOpen();
    sheet.open({ trigger });
    // The scroll container acquires a layout box when the dialog opens.
    dialog.querySelector('.settings-content').scrollTop = 0;
    onOpen();
    sync();
  }
  return { open, close: sheet.close, get isOpen() { return sheet.isOpen; } };
}
