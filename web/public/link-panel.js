import { bindBackButton } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { revealWorkspaceLine } from './file-preview.js?v=WORKBENCH_CACHE_VERSION';
import { linkPreviewSource, workspaceLink } from './link-policy.js?v=WORKBENCH_CACHE_VERSION';
import { createLinkPage, syncFrameAppearance } from './link-preview.js?v=WORKBENCH_CACHE_VERSION';
import { mountLinkTabs } from './link-tabs.js?v=WORKBENCH_CACHE_VERSION';
import { refreshDiagramFigures } from './mermaid-preview.js?v=WORKBENCH_CACHE_VERSION';

export function mountRightPanel(panel, toggle, { t, markdown, fileMarkdown, getMode, readFile, downloadFile, mountTerminal,
  fullScreen, onVisibilityChange, onTerminalChange, onLayoutChange, onKeydown, onTabMenu, onUnauthorized }) {
  const backButton = panel.querySelector('#back-link-panel');
  const closeButton = panel.querySelector('#close-link-panel');
  const openInBrowser = panel.querySelector('#open-link-browser');
  const tabSlot = panel.querySelector('.link-tab-slot');
  const tabBar = mountLinkTabs(tabSlot, { t, selectTab, closeTab, onTabMenu: showTabMenu });
  const pages = panel.querySelector('#link-pages');
  const empty = panel.querySelector('#link-preview-empty');
  const tabs = new Map();
  const announcedTerminals = new Set();
  let tools = new Map();
  let terminalOwner = '';
  let selected = '';
  let visible = false;
  let opener;
  let transition;
  let nextId = 0;

  function paintToggle() {
    toggle.setAttribute('aria-expanded', String(visible));
    toggle.toggleAttribute('data-tool-pending', tools.size > 0);
    const label = t(visible ? 'closeRightPanel' : tools.size ? 'openRightPanelWithTerminal' : 'openRightPanel');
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
        onKeydown, onUnauthorized, label: tab.label, signal: tab.request.signal,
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
    empty.hidden = tabs.size !== 0;
    const selectedTab = tabs.get(selected);
    openInBrowser.hidden = !selectedTab?.url;
    if (selectedTab?.url) openInBrowser.href = selectedTab.url.href;
    else openInBrowser.removeAttribute('href');
    for (const [key, tab] of tabs) {
      const current = key === selected;
      if (current && visible && !tab.page) mountPage(tab, true);
      if (tab.page) {
        tab.page.hidden = !current;
        if (current && visible) tab.terminal?.show();
        else tab.terminal?.close();
        if (current && tab.source.kind === 'file' && tab.source.line) revealWorkspaceLine(tab.page);
      }
    }
    tabBar.render(tabs, selected);
  }

  function restore(open, returnFocus = false) {
    if (!open && !visible && transition && returnFocus) return;
    const wasVisible = visible;
    visible = open;
    transition?.cancel();
    transition = undefined;
    panel.inert = false;
    if (!visible) tabBar.closePicker();
    paintToggle();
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
        panel.inert = false;
        onLayoutChange();
        if (wasVisible && returnFocus) (opener?.isConnected ? opener : toggle).focus({ preventScroll: true });
      }
      if (wasVisible && returnFocus && animate) {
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
    if (!visible) onVisibilityChange(true);
    restore(true);
    rememberTerminal();
  }

  function close() {
    if (!visible) return;
    restore(false, true);
    onVisibilityChange(false);
  }

  function addTab(key, label, source, url) {
    if (!tabs.has(key)) tabs.set(key, { id: 'link-preview-' + ++nextId, label, url, source, page: null });
  }

  function openTab(key, label, source, url, trigger) {
    const tab = tabs.get(key);
    if (source.kind === 'file' && tab) {
      removePage(tab);
      tab.source = source;
    } else addTab(key, label, source, url);
    if (trigger?.ownerDocument === panel.ownerDocument && !panel.contains(trigger)) opener = trigger;
    selected = key;
    show();
    tabBar.focusCurrent();
    return true;
  }

  function openLink(link, target) {
    const href = link.getAttribute('href');
    const local = target && workspaceLink(href);
    let source, url, key;
    if (local) {
      source = { kind: 'file', target, href, ...local };
      key = JSON.stringify([target.node, target.pane, target.thread, local.path, local.line]);
    } else {
      try { url = new URL(link.href); } catch { return false; }
      source = linkPreviewSource(url, getMode());
      if (!source || url.origin === location.origin) return false;
      key = source.kind + ':' + url.href;
    }
    const label = link.textContent.trim() || local?.path.split('/').at(-1) || url?.hostname;
    return openTab(key, label, source, url, link);
  }

  function openArchiveEntry(source, entry, trigger, line = null) {
    const { target, path, archiveVersion } = source;
    const key = JSON.stringify([target.node, target.pane, target.thread, path, entry, line]);
    openTab(key, entry.split('/').at(-1), { kind: 'file', target, path, archiveVersion, entry, line }, null, trigger);
  }

  function selectTab(url) {
    selected = url;
    renderTabs();
    rememberTerminal();
    tabBar.focusCurrent();
  }

  function rememberTerminal() {
    const source = tabs.get(selected)?.source;
    onTerminalChange(source?.kind === 'terminal' && !source.tool
      ? { node: source.node, pane: source.pane.key, title: tabs.get(selected).label } : undefined);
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

  function syncTerminals(context, node, panes, { autoOpen = false } = {}) {
    const changedOwner = context !== terminalOwner;
    terminalOwner = context;
    tools = new Map(panes.map((pane) => ['tool:' + node + '/' + pane.key, { kind: 'terminal', node, pane, tool: true }]));
    paintToggle();
    let changed = false;
    for (const [key, tab] of tabs) {
      if (tab.source.kind !== 'terminal' || (tab.source.tool ? tools.has(key) : !changedOwner)) continue;
      removePage(tab);
      tabs.delete(key);
      changed = true;
    }
    if (selected && !tabs.has(selected)) selected = [...tabs.keys()].at(-1) || '';
    const incoming = [...tools].filter(([key]) => !announcedTerminals.has(key));
    if (incoming.length) {
      for (const [key, source] of incoming) addTerminal(key, source);
      if (!visible || !selected) selected = incoming[0][0];
      if (!visible && autoOpen) {
        opener = toggle;
        show();
      } else renderTabs();
    } else if (changed) {
      renderTabs();
      if (!selected) {
        if (changedOwner) restore(false);
        else close();
      } else if (visible) rememberTerminal();
    } else if (visible) tabs.get(selected)?.terminal?.refreshPicker?.();
  }

  function openTerminal(node, pane, { context, label, trigger, takeInput = false, restoring = false } = {}) {
    if (context !== terminalOwner) syncTerminals(context, null, []);
    const key = 'agent:' + node + '/' + pane.session;
    const old = tabs.get(key);
    if (old && old.source.pane.key !== pane.key) {
      removePage(old);
      tabs.delete(key);
    }
    const source = { kind: 'terminal', node, pane };
    if (restoring) {
      addTab(key, label, source);
      selected = key;
      restore(true);
    } else openTab(key, label, source, undefined, trigger);
    if (takeInput) tabs.get(key)?.terminal?.takeInput();
  }

  function closeTabs(keys, { preserveFocus = false } = {}) {
    const order = [...tabs.keys()];
    const index = order.indexOf(selected);
    const hadTabFocus = tabSlot.contains(document.activeElement);
    for (const key of keys) {
      removePage(tabs.get(key));
      tabs.delete(key);
    }
    if (tabs.size === order.length) return;
    const selectionChanged = !tabs.has(selected);
    if (selectionChanged) {
      selected = order.slice(index + 1).find((key) => tabs.has(key))
        ?? order.slice(0, index).findLast((key) => tabs.has(key)) ?? '';
    }
    renderTabs();
    if (selected) {
      rememberTerminal();
      if (selectionChanged || !preserveFocus || hadTabFocus) tabBar.focusCurrent();
    } else {
      close();
    }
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
        if (visible) mountPage(tab, key === selected);
      } : undefined,
      closeTab: () => closeTab(key),
      closeOtherTabs: tabs.size > 1 ? () => {
        if (tabs.has(key)) closeTabs([...tabs.keys()].filter((other) => other !== key));
      } : undefined,
      closeTabsToRight: tabsToRight().length ? () => closeTabs(tabsToRight()) : undefined,
    });
  }

  toggle.addEventListener('click', () => {
    opener = toggle;
    if (visible) close();
    else {
      for (const [key, source] of tools) addTerminal(key, source);
      if (!selected) selected = tools.keys().next().value || '';
      show();
    }
  });
  bindBackButton(backButton, close);
  closeButton.addEventListener('click', close);
  fullScreen.addEventListener('change', () => {
    if (!visible) return;
    if (fullScreen.matches && (!panel.contains(document.activeElement) || document.activeElement === closeButton)) backButton.focus();
    else if (!fullScreen.matches && document.activeElement === backButton) closeButton.focus();
  });
  return {
    get isOpen() { return visible; },
    get hasActiveTerminal() { return visible && tabs.get(selected)?.source.kind === 'terminal'; },
    syncTerminals,
    openTerminal,
    releaseInput({ node, pane }) {
      const tab = visible && tabs.get(selected);
      const source = tab?.source;
      if (source?.kind === 'terminal' && !source.tool && source.node === node && source.pane.key === pane) {
        return tab.terminal?.releaseInput();
      }
    },
    resumeTerminals() {
      if (visible) tabs.get(selected)?.terminal?.resume();
    },
    openLink,
    openSkill(name, endpoint, trigger) {
      return openTab('skill:' + endpoint, '$' + name, { kind: 'skill', endpoint }, undefined, trigger);
    },
    openDiagram(text, trigger) {
      return openTab('diagram:' + text, t('mermaidDiagram'), { kind: 'diagram', text }, undefined, trigger);
    },
    close,
    closeCurrentTab() { if (selected) closeTab(selected); else close(); },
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
      restore(false);
      for (const tab of tabs.values()) removePage(tab);
      tabs.clear();
      announcedTerminals.clear();
      tools.clear();
      paintToggle();
      terminalOwner = '';
      selected = '';
      renderTabs();
      opener = null;
    },
  };
}
