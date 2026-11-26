import { actionMenuAnchor } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function createLinkActions({ t, showMenu, closeMenu, notify }) {
  function prepare(link) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    if (!/^(?:https?:)?\/\//i.test(link.getAttribute('href') || '')) return;
    link.dataset.linkActions = '';
    link.setAttribute('aria-haspopup', 'dialog');
  }

  function open(event) {
    const link = event.target.closest('a[data-link-actions]');
    if (!link) return false;
    event.preventDefault();
    const url = link.href;
    const copy = button('', 'sheet-row', async () => {
      closeMenu();
      try {
        await navigator.clipboard.writeText(url);
        notify(t('linkCopied'));
      } catch {
        notify(t('copyLinkFailed'));
      }
    });
    copy.append(glyph('copy'), make('span', 'choice', t('copyLink')));
    const browser = make('a', 'sheet-row');
    browser.href = url;
    browser.target = '_blank';
    browser.rel = 'noopener noreferrer';
    browser.append(glyph('external'), make('span', 'choice', t('openInBrowser')));
    browser.addEventListener('click', closeMenu);
    const anchor = event.type === 'contextmenu' ? actionMenuAnchor(event, link) : null;
    showMenu(t('linkActions'), [copy, browser], anchor, link, { drawer: !anchor });
    return true;
  }

  return { prepare, open };
}
