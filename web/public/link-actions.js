import { openContextMenu } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { workspaceLink } from './link-policy.js?v=WORKBENCH_CACHE_VERSION';
import { favoriteNameLimit, favoriteURL } from './favorite-url.js?v=WORKBENCH_CACHE_VERSION';

function linkAddress(link) {
  const href = link.getAttribute('href') || '';
  if (/^(?:https?:)?\/\//i.test(href)) return { text: link.href, browser: link.href };
  if (workspaceLink(href) || /^mailto:/i.test(href)) return { text: href };
  return null;
}

export function createLinkActions({ t, showMenu, closeMenu, notify, favorites }) {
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
    const address = linkAddress(link);
    if (!address) return false;
    menu(event, link, t('linkActions'), linkItems(address, link.textContent));
    return true;
  }

  function linkItems(address, title) {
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
      const url = title !== undefined && favorites.enabled() && favoriteURL(address.browser);
      if (url) {
        const save = button('', 'sheet-row', () => {
          closeMenu();
          void favorites.save(url.href, title.trim().replace(/\s+/g, ' ').slice(0, favoriteNameLimit));
        });
        save.append(glyph('priority-sort'), make('span', 'choice', t('favoriteSaveLink')));
        actions.push(save);
      }
    }
    return actions;
  }

  function menu(event, trigger, title, actions) {
    event.preventDefault();
    event.stopPropagation();
    openContextMenu(event, trigger, (anchor) => showMenu(title, actions, anchor, trigger));
  }

  return {
    prepare, open,
    openTab(event, tab, trigger, actions) {
      const items = [];
      for (const [label, action] of Object.entries(actions)) {
        if (!action) continue;
        const row = button('', 'sheet-row', () => {
          closeMenu();
          action();
        });
        row.append(glyph(label === 'refresh' ? 'refresh' : 'close'), make('span', 'choice', t(label)));
        items.push(row);
      }
      if (tab.url) items.push(...linkItems({ text: tab.url.href, browser: tab.url.href }));
      else if (tab.source.kind === 'file' && tab.source.href) items.push(...linkItems({ text: tab.source.href }));
      menu(event, trigger, tab.label, items);
    },
  };
}
