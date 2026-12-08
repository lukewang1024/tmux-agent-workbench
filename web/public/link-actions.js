import { openContextMenu } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { workspaceLink } from './link-policy.js?v=WORKBENCH_CACHE_VERSION';

function linkAddress(link) {
  const href = link.getAttribute('href') || '';
  if (/^(?:https?:)?\/\//i.test(href)) return { text: link.href, browser: link.href };
  if (workspaceLink(href) || /^mailto:/i.test(href)) return { text: href };
  return null;
}

export function createLinkActions({ t, showMenu, closeMenu, notify }) {
  function prepare(link) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    if (!linkAddress(link)) return;
    link.dataset.linkActions = '';
    link.setAttribute('aria-haspopup', 'dialog');
  }

  function open(event) {
    const link = event.target.closest('a[data-link-actions]');
    if (!link) return false;
    return menu(event, link, linkAddress(link));
  }

  function menu(event, trigger, address) {
    if (!address) return false;
    event.preventDefault();
    event.stopPropagation();
    const copy = button('', 'sheet-row', async () => {
      closeMenu();
      try {
        await navigator.clipboard.writeText(address.text);
        notify(t('linkCopied'));
      } catch {
        notify(t('copyLinkFailed'));
      }
    });
    copy.append(glyph('copy'), make('span', 'choice', t('copyLink')));
    const actions = [copy];
    if (address.browser) {
      const browser = make('a', 'sheet-row');
      browser.href = address.browser;
      browser.target = '_blank';
      browser.rel = 'noopener noreferrer';
      browser.append(glyph('external'), make('span', 'choice', t('openInBrowser')));
      browser.addEventListener('click', () => setTimeout(closeMenu, 0));
      actions.push(browser);
    }
    openContextMenu(event, trigger, (anchor) => showMenu(t('linkActions'), actions, anchor, trigger, { drawer: !anchor }));
    return true;
  }

  return {
    prepare, open,
    openTab(event, tab, trigger) {
      if (tab.url) return menu(event, trigger, { text: tab.url.href, browser: tab.url.href });
      if (tab.source.kind === 'file' && tab.source.href) return menu(event, trigger, { text: tab.source.href });
      return false;
    },
  };
}
