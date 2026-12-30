import { openContextMenu } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { appLinkClient, workspaceLink } from './link-policy.js?v=WORKBENCH_CACHE_VERSION';
import { favoriteNameLimit, favoriteURL, validFavoriteFile } from './favorite-url.js?v=WORKBENCH_CACHE_VERSION';
import { menuAction } from './menu-order.js?v=WORKBENCH_CACHE_VERSION';

function linkAddress(link) {
  const href = link.getAttribute('href') || '';
  if (/^(?:https?:)?\/\//i.test(href)) return { text: link.href, browser: link.href };
  if (workspaceLink(href) || /^mailto:/i.test(href)) return { text: href };
  return null;
}

export function createLinkActions({ t, showMenu, closeMenu, notify, favorites, target, resolveFile }) {
  function prepare(link) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    if (!linkAddress(link)) return;
    link.dataset.linkActions = '';
    link.setAttribute('aria-haspopup', 'dialog');
    const client = appLinkClient(link.getAttribute('href'));
    if (client) {
      const label = t(client.label);
      const open = make('a', 'chat-client-link', label);
      open.href = client.href;
      open.rel = 'noreferrer';
      const name = link.textContent.trim();
      if (name && !/^https?:\/\//i.test(name)) open.setAttribute('aria-label', t('openClientLinkFor', { label, name }));
      link.after(' ', open);
    }
  }

  function open(event) {
    const link = event.target.closest('a[data-link-actions]');
    if (!link) return false;
    const address = linkAddress(link);
    if (!address) return false;
    menu(event, link, t('linkActions'), linkItems(address, link.textContent, target(link)));
    return true;
  }

  function linkItems(address, title, sourceTarget, entry) {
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
    menuAction(copy, 'access');
    const actions = [copy];
    if (address.browser) {
      const browser = make('a', 'sheet-row');
      browser.href = address.browser;
      browser.target = '_blank';
      browser.rel = 'noopener noreferrer';
      browser.append(glyph('external'), make('span', 'choice', t('openInBrowser')));
      menuAction(browser, 'access');
      browser.addEventListener('click', () => setTimeout(closeMenu, 0));
      actions.push(browser);
    }
    const local = address.local || (!address.browser && (!/^file:/i.test(address.text) || /^file:\/\/\//i.test(address.text))
      && workspaceLink(address.text));
    const node = sourceTarget?.node;
    const favorite = address.browser ? favoriteURL(address.browser)?.href
      : local && validFavoriteFile(local.path, node, local.line || undefined)
        ? { kind: 'file', node, path: local.path, ...(local.line && { line: local.line }), ...(entry && { entry }) } : null;
    const unsupportedFile = local && node && !favorite;
    if (title !== undefined && favorites.enabled() && (favorite || unsupportedFile)) {
      const save = button('', 'sheet-row', async () => {
        closeMenu();
        let item = favorite;
        if (unsupportedFile) {
          try {
            const result = await resolveFile(sourceTarget, local.path);
            if (!validFavoriteFile(result.path, node, local.line || undefined)) throw new Error();
            item = { kind: 'file', node, path: result.path, ...(local.line && { line: local.line }), ...(entry && { entry }) };
          } catch {
            notify(t('favoriteFileResolveFailed'));
            return;
          }
        }
        void favorites.save(item, title.trim().replace(/\s+/g, ' ').slice(0, favoriteNameLimit));
      });
      save.append(glyph('priority-sort'), make('span', 'choice', t('favoriteSaveLink')));
      menuAction(save, 'pin');
      actions.push(save);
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
        menuAction(row, label === 'refresh' ? 'access' : 'close');
        items.push(row);
      }
      if (tab.url) items.push(...linkItems({ text: tab.url.href, browser: tab.url.href }, tab.label));
      else if (tab.source.kind === 'file' && tab.source.href) {
        items.push(...linkItems({ text: tab.source.href }, tab.label, tab.source.target));
      }
      else if (tab.source.kind === 'file') {
        const { path, line, entry, target } = tab.source;
        items.push(...linkItems({ text: path, local: { path, line } }, tab.label, target, entry));
      }
      menu(event, trigger, tab.label, items);
    },
  };
}
