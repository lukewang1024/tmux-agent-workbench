import { bindBackButton } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { favoriteURL } from './favorite-url.js?v=WORKBENCH_CACHE_VERSION';
import { revealWorkspaceLine } from './file-preview.js?v=WORKBENCH_CACHE_VERSION';
import { linkPreviewSource, workspaceLink } from './link-policy.js?v=WORKBENCH_CACHE_VERSION';
import { createLinkPage, syncFrameAppearance } from './link-preview.js?v=WORKBENCH_CACHE_VERSION';
import { mountLinkTabs } from './link-tabs.js?v=WORKBENCH_CACHE_VERSION';
import { refreshDiagramFigures } from './mermaid-preview.js?v=WORKBENCH_CACHE_VERSION';

export function mountRightPanel(panel, toggle, { t, markdown, fileMarkdown, getMode, readFile, downloadFile, mountTerminal,
  fullScreen, onVisibilityChange = () => {}, onTerminalChange = () => {}, onLayoutChange = () => {},
  onKeydown, onTabMenu, onUnauthorized, onHold, onTabsChange = () => {}, canToggleAgent, agentFocus, favoriteFocus, workspaceWelcome }) {
  const part = (id) => panel.querySelector('#' + id);
  const backButton = part('back-link-panel');
  const closeButton = part('close-link-panel');
  const openInBrowser = part('open-link-browser');
  const tabActions = part('link-tab-actions');
  const tabSlot = panel.querySelector('.link-tab-slot');
  const tabBar = mountLinkTabs(tabSlot, { t, selectTab, closeTab, onTabMenu: showTabMenu, onHold });
  const pages = part('link-pages');
  const empty = part('link-preview-empty');
  const welcomeHome = workspaceWelcome.parentElement;
  const agentView = { tabs: new Map(), selected: '', opener: null };
  const favoriteView = { tabs: new Map(), selected: '', opener: null };
  let view = agentView;
  let tabs = view.tabs;
  const announcedTerminals = new Set();
  let tools = new Map();
  let terminalOwner = '';
  let visible = false;
  let transition;
  let nextId = 0;
  const docked = () => view === favoriteView && !fullScreen.matches;

  function paintToggle() {
    const hasTools = view === agentView && tools.size > 0;
    const hidden = view === favoriteView ? docked() || tabs.size === 0
      : !canToggleAgent() || !(tabs.size || hasTools);
    const lostAgentFocus = hidden && view === agentView && document.activeElement === toggle;
    toggle.hidden = hidden;
    if (lostAgentFocus) agentFocus().focus({ preventScroll: true });
    toggle.setAttribute('aria-expanded', String(visible));
    toggle.toggleAttribute('data-tool-pending', hasTools);
    const label = t(visible ? 'closeRightPanel' : hasTools ? 'openRightPanelWithTerminal' : 'openRightPanel');
    toggle.dataset.tooltip = label;
    toggle.setAttribute('aria-label', label);
  }

  function mountPage(tab, current) {
    let page;
    if (tab.source.kind === 'terminal') {
      tab.terminal = mountTerminal(tab.source);
      page = tab.terminal.page;
    } else {
      tab.request = new AbortController();
      page = createLinkPage(tab.url, tab.source, {
        t, markdown, fileMarkdown, readFile, downloadFile, openLink, openArchiveEntry,
        onKeydown, onUnauthorized, label: tab.label, signal: tab.request.signal, favoritePreview: view === favoriteView,
      });
    }
    page.id = tab.id;
    page.setAttribute('role', 'tabpanel');
    page.setAttribute('aria-labelledby', tab.id + '-tab');
    page.tabIndex = 0;
    page.hidden = !current;
    pages.append(page);
    tab.page = page;
  }

  function renderTabs() {
    empty.hidden = view === favoriteView || tabs.size !== 0;
    if (view === favoriteView) workspaceWelcome.hidden = !docked() || tabs.size !== 0;
    const showing = visible || docked();
    const selectedTab = tabs.get(view.selected);
    openInBrowser.hidden = !selectedTab?.url;
    if (selectedTab?.url) openInBrowser.href = selectedTab.url.href;
    else openInBrowser.removeAttribute('href');
    for (const [key, tab] of tabs) {
      const current = key === view.selected;
      if (current && showing && !tab.page) mountPage(tab, true);
      if (tab.page) {
        tab.page.hidden = !current;
        if (current && showing) tab.terminal?.show();
        else tab.terminal?.close();
        if (current && tab.source.kind === 'file' && tab.source.line) revealWorkspaceLine(tab.page);
      }
    }
    showTabActions(showing ? selectedTab?.terminal?.actions : undefined);
    tabBar.render(tabs, view.selected);
    paintToggle();
    onTabsChange();
  }

  function showTabActions(actions) {
    if (tabActions.firstElementChild !== (actions || null)) tabActions.replaceChildren(...(actions ? [actions] : []));
    tabActions.hidden = !actions;
  }

  function focusOpener() {
    const { opener } = view;
    const focus = opener?.isConnected && !opener.hidden && !opener.disabled && opener.getClientRects().length ? opener
      : view === favoriteView ? favoriteFocus(opener) : toggle.hidden ? agentFocus() : toggle;
    focus.focus({ preventScroll: true });
  }

  function restore(open, returnFocus = false) {
    if (open && !tabs.size && view === agentView) restoreToolTabs();
    open = open && tabs.size > 0;
    if (!open && !visible && transition && returnFocus) return;
    const wasVisible = visible;
    visible = open;
    transition?.cancel();
    transition = undefined;
    panel.inert = false;
    if (!visible) tabBar.closePicker();
    paintToggle();
    if (docked()) {
      panel.hidden = false;
      onLayoutChange();
      renderTabs();
      return;
    }
    const animate = document.documentElement.dataset.motion === 'full';
    const rest = { opacity: 1, transform: 'translateX(0)' };
    const away = { opacity: 0, transform: 'translateX(8px)' };
    if (visible) {
      panel.hidden = false;
      onLayoutChange();
      renderTabs();
      if (!wasVisible && fullScreen.matches) backButton.focus({ preventScroll: true });
      if (!wasVisible && animate) transition = panel.animate([away, rest], { duration: 145, easing: 'ease-out' });
    } else {
      for (const tab of tabs.values()) tab.terminal?.close();
      function hide() {
        panel.hidden = true;
        showTabActions();
        panel.inert = false;
        onLayoutChange();
        onTabsChange();
        if (wasVisible && returnFocus) focusOpener();
      }
      if (wasVisible && returnFocus && animate && tabs.size) {
        panel.inert = true;
        const closing = panel.animate([rest, away], { duration: 130, easing: 'ease-in', fill: 'forwards' });
        transition = closing;
        closing.finished.then(() => {
          if (transition !== closing) return;
          transition = undefined;
          closing.cancel();
          hide();
        }).catch(() => {});
      } else if (!panel.hidden) hide();
    }
  }

  function show() {
    if (docked()) {
      renderTabs();
      return;
    }
    if (!visible) onVisibilityChange(true);
    restore(true);
    rememberTerminal();
  }

  function close() {
    if (!visible || docked()) return;
    restore(false, true);
    onVisibilityChange(false);
  }

  function addTab(key, label, source, url) {
    if (!tabs.has(key)) tabs.set(key, { id: 'link-preview-' + ++nextId, label, url, source, page: null });
  }

  function openTab(key, label, source, url, trigger, favoriteId) {
    const tab = tabs.get(key);
    if (view === agentView && source.kind === 'file' && tab) {
      removePage(tab);
      tab.source = source;
    } else addTab(key, label, source, url);
    if (favoriteId) tabs.get(key).favoriteId = favoriteId;
    if (trigger?.ownerDocument === panel.ownerDocument && !panel.contains(trigger)) view.opener = trigger;
    view.selected = key;
    show();
    if (source.kind !== 'terminal') tabBar.focusCurrent();
    return true;
  }

  function linkKey(target, path, entry, line) {
    return JSON.stringify([target.node, target.pane, target.thread, path.startsWith('/') ? null : target.message, path, entry, line]);
  }

  function openLink(link, target) {
    const href = link.getAttribute('href');
    const local = target && workspaceLink(href);
    const label = link.textContent.trim();
    if (local) {
      if (target.favorite && !local.path.startsWith('/')) return false;
      const source = { kind: 'file', target, href, ...local };
      const key = linkKey(target, local.path, null, local.line);
      return openTab(key, label || local.path.split('/').at(-1), source, undefined, link);
    }
    if (view === favoriteView) return openFavorite({ url: link.href, name: label }, link);
    let url;
    try { url = new URL(link.href); } catch { return false; }
    return openWebLink(url, { label, trigger: link });
  }

  function openWebLink(url, { label, trigger } = {}) {
    if (view !== agentView) return false;
    const source = linkPreviewSource(url, getMode());
    if (!source || url.origin === location.origin) return false;
    return openTab(source.kind + ':' + url.href, label || url.hostname, source, url, trigger);
  }

  function openFavorite(item, trigger) {
    if (view !== favoriteView) return false;
    if (item.kind === 'file') {
      const { node, path, entry } = item;
      if (typeof node !== 'string' || typeof path !== 'string' || !/^\/[^/]/.test(path)) return false;
      const line = Number.isSafeInteger(item.line) && item.line > 0 ? item.line : null;
      const target = { node, favorite: true };
      return openTab(linkKey(target, path, entry ?? null, line), item.name, { kind: 'file', target, path, entry, line }, undefined, trigger, item.id);
    }
    const url = favoriteURL(item.url);
    if (!url) return false;
    const source = url.origin !== location.origin && linkPreviewSource(url, getMode());
    if (!source) return false;
    return openTab('web:' + url.href, item.name || url.hostname, source, url, trigger, item.id);
  }

  function openArchiveEntry(source, entry, trigger, line = null) {
    const { target, path, archiveVersion } = source;
    const key = linkKey(target, path, entry, line);
    openTab(key, entry.split('/').at(-1), { kind: 'file', target, path, archiveVersion, entry, line }, null, trigger);
  }

  function selectTab(url) {
    view.selected = url;
    renderTabs();
    rememberTerminal();
    tabBar.focusCurrent();
  }

  function rememberTerminal() {
    const source = tabs.get(view.selected)?.source;
    onTerminalChange(source?.kind === 'terminal' && !source.tool
      ? { node: source.node, pane: source.pane.key, title: tabs.get(view.selected).label } : undefined);
  }

  function removePage(tab) {
    if (!tab) return;
    tab.terminal?.close();
    tab.request?.abort();
    tab.page?.remove();
    tab.page = null;
  }

  function addTerminal(key, source) {
    addTab(key, t('interactiveTerminalPane', { pane: source.pane.pane }), source);
    announcedTerminals.add(key);
  }

  function restoreToolTabs() {
    for (const [key, source] of tools) addTerminal(key, source);
    if (!view.selected) view.selected = tools.keys().next().value || '';
  }

  function syncTerminals(context, node, panes, { autoOpen = false } = {}) {
    const changedOwner = context !== terminalOwner;
    terminalOwner = context;
    tools = new Map(panes.map((pane) => ['tool:' + node + '/' + pane.key, { kind: 'terminal', node, pane, tool: true }]));
    let changed = false;
    for (const [key, tab] of tabs) {
      if (tab.source.kind !== 'terminal' || (tab.source.tool ? tools.has(key) : !changedOwner)) continue;
      removePage(tab);
      tabs.delete(key);
      changed = true;
    }
    if (view.selected && !tabs.has(view.selected)) view.selected = [...tabs.keys()].at(-1) || '';
    const incoming = [...tools].filter(([key]) => !announcedTerminals.has(key));
    if (incoming.length) {
      for (const [key, source] of incoming) addTerminal(key, source);
      if (!visible || !view.selected) view.selected = incoming[0][0];
      if (!visible && autoOpen) {
        view.opener = toggle;
        show();
      } else renderTabs();
    } else if (changed) {
      renderTabs();
      if (!view.selected) {
        if (changedOwner) restore(false);
        else close();
      } else if (visible) rememberTerminal();
    } else {
      paintToggle();
    }
    if (visible) tabs.get(view.selected)?.terminal?.updateAgentColor();
  }

  function openTerminal(node, pane, { context, label, trigger, takeInput = false, restoring = false } = {}) {
    if (context !== terminalOwner) syncTerminals(context, null, []);
    const key = pane.sidebarShellFor ? 'shell:' + node + '/' + pane.key : 'agent:' + node + '/' + pane.session;
    const old = tabs.get(key);
    if (old && old.source.pane.key !== pane.key) {
      removePage(old);
      tabs.delete(key);
    }
    const source = { kind: 'terminal', node, pane };
    if (restoring) {
      addTab(key, label, source);
      view.selected = key;
      restore(true);
    } else openTab(key, label, source, undefined, trigger);
    if (takeInput) tabs.get(key)?.terminal?.takeInput();
  }

  function closeTabs(keys, { preserveFocus = false } = {}) {
    const order = [...tabs.keys()];
    const index = order.indexOf(view.selected);
    const hadTabFocus = tabSlot.contains(document.activeElement);
    for (const key of keys) {
      removePage(tabs.get(key));
      tabs.delete(key);
    }
    if (tabs.size === order.length) return;
    const selectionChanged = !tabs.has(view.selected);
    if (selectionChanged) {
      view.selected = order.slice(index + 1).find((key) => tabs.has(key))
        ?? order.slice(0, index).findLast((key) => tabs.has(key)) ?? '';
    }
    renderTabs();
    if (view.selected) {
      rememberTerminal();
      if (selectionChanged || !preserveFocus || hadTabFocus) tabBar.focusCurrent();
    } else if (docked()) {
      tabBar.closePicker();
      focusOpener();
    } else close();
  }

  function closeTab(key, options) {
    closeTabs([key], options);
  }

  function showTabMenu(event, key, trigger) {
    const tab = tabs.get(key);
    if (!tab) return;
    const tabsToRight = () => {
      const order = [...tabs.keys()];
      const index = order.indexOf(key);
      return index < 0 ? [] : order.slice(index + 1);
    };
    onTabMenu(event, tab, trigger, {
      refresh: tab.source.kind === 'file' ? () => {
        if (tabs.get(key) !== tab) return;
        removePage(tab);
        if (visible || docked()) mountPage(tab, key === view.selected);
      } : undefined,
      closeTab: () => closeTab(key),
      closeOtherTabs: tabs.size > 1 ? () => {
        if (tabs.has(key)) closeTabs([...tabs.keys()].filter((other) => other !== key));
      } : undefined,
      closeTabsToRight: tabsToRight().length ? () => closeTabs(tabsToRight()) : undefined,
    });
  }

  panel.addEventListener('keydown', (event) => {
    if (event.key !== 'F6' || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey
        || !event.target.closest('.side-terminal')) return;
    event.preventDefault();
    event.stopPropagation();
    tabs.get(view.selected)?.terminal?.releaseInput();
    tabBar.focusCurrent();
  }, { capture: true });

  toggle.addEventListener('click', () => {
    if (toggle.hidden) return;
    view.opener = toggle;
    if (visible) {
      close();
      return;
    }
    if (view === agentView) restoreToolTabs();
    show();
    if (view === favoriteView) tabBar.focusCurrent();
  });
  bindBackButton(backButton, close);
  closeButton.addEventListener('click', close);
  fullScreen.addEventListener('change', () => {
    if (view === favoriteView) {
      const focused = document.activeElement;
      const mobilePreview = visible && tabs.size > 0;
      restore(mobilePreview);
      if (docked() && focused === backButton) tabBar.focusCurrent();
      else if (panel.hidden && panel.contains(focused)) focusOpener();
      else if (!docked() && mobilePreview && !panel.contains(focused)) backButton.focus({ preventScroll: true });
      return;
    }
    if (!visible) return;
    if (fullScreen.matches && (!panel.contains(document.activeElement) || document.activeElement === closeButton)) backButton.focus();
    else if (!fullScreen.matches && document.activeElement === backButton) closeButton.focus();
  });
  function activeFavorite() {
    return (visible || docked()) ? tabs.get(view.selected)?.favoriteId : undefined;
  }

  function clearView(target) {
    if (target === view) restore(false);
    for (const tab of target.tabs.values()) removePage(tab);
    target.tabs.clear();
    target.selected = '';
    target.opener = null;
    if (target === view) renderTabs();
  }

  return {
    get isOpen() { return visible && !docked(); },
    setFavoritesView(favorites) {
      const next = favorites ? favoriteView : agentView;
      if (next === view) return;
      for (const tab of tabs.values()) {
        if (tab.page) tab.page.hidden = true;
        tab.terminal?.close();
      }
      view = next;
      tabs = view.tabs;
      workspaceWelcome.hidden = true;
      (favorites ? panel : welcomeHome).append(workspaceWelcome);
      backButton.setAttribute('aria-label', t(favorites ? 'backToFavorites' : 'backToConversation'));
      restore(false);
      if (!docked()) renderTabs();
    },
    activeFavorite,
    resetFavorites() { clearView(favoriteView); },
    get hasTabs() { return tabs.size > 0; },
    get hasActiveTerminal() { return visible && tabs.get(view.selected)?.source.kind === 'terminal'; },
    syncTerminals,
    openTerminal,
    releaseInput({ node, pane }) {
      const tab = visible && tabs.get(view.selected);
      const source = tab?.source;
      if (source?.kind === 'terminal' && !source.tool && source.node === node && source.pane.key === pane) {
        return tab.terminal?.releaseInput();
      }
    },
    resumeTerminals() {
      if (visible) tabs.get(view.selected)?.terminal?.resume();
    },
    openLink, openWebLink,
    openFavorite,
    openSkill(name, endpoint, trigger) {
      return openTab('skill:' + endpoint, '$' + name, { kind: 'skill', endpoint }, undefined, trigger);
    },
    openDiagram(text, trigger) {
      return openTab('diagram:' + text, t('mermaidDiagram'), { kind: 'diagram', text }, undefined, trigger);
    },
    close,
    closeCurrentTab() { if (view.selected) closeTab(view.selected); else close(); },
    closeTabPicker: tabBar.closePicker,
    restore,
    updateAppearance(themeChanged) {
      if (themeChanged) refreshDiagramFigures(pages);
      if (themeChanged) for (const tab of tabs.values()) tab.terminal?.updateTheme();
      for (const frame of pages.querySelectorAll('iframe.link-frame[srcdoc]')) {
        syncFrameAppearance(frame.contentDocument);
        if (themeChanged && frame.contentDocument) refreshDiagramFigures(frame.contentDocument);
      }
    },
    reset() {
      clearView(agentView);
      clearView(favoriteView);
      announcedTerminals.clear();
      tools.clear();
      terminalOwner = '';
      paintToggle();
    },
  };
}
