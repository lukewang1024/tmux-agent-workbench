import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const completionKey = (node, id, pane) => JSON.stringify([node, id, pane]);
const toastDuration = 7000;
const feedbackLimit = 20;
const updateKey = 'app-update';
const seenUpdateKey = 'workbench.seenAppUpdate';
const canClear = (item) => item.key !== updateKey && !item.required;

export class CompletionTracker {
  #observed = new Map();

  observe(nodes) {
    const added = [];
    const removed = [];
    for (const node of nodes) {
      if (node.state !== 'online' || !node.snapshotAvailable) continue;
      const previous = this.#observed.get(node.id);
      const current = new Map();
      for (const agent of node.agents || []) {
        if (!agent.pane?.key || agent.exited) continue;
        const key = completionKey(node.id, agent.id, agent.pane.key);
        current.set(key, agent.state);
        if (previous?.get(key) !== 'working' || agent.state !== 'done') continue;
        added.push({ key, node: node.id, machine: node.name, id: agent.id, pane: agent.pane.key, title: agent.title });
      }
      for (const [key, state] of previous || []) {
        if (state === 'done' && current.get(key) !== 'done') removed.push(key);
      }
      this.#observed.set(node.id, current);
    }
    const available = new Set(nodes.map(({ id }) => id));
    for (const [node, previous] of this.#observed) {
      if (available.has(node)) continue;
      for (const [key, state] of previous) if (state === 'done') removed.push(key);
      this.#observed.delete(node);
    }
    return { added, removed };
  }

  reset() { this.#observed.clear(); }
}

export function mountNotifications(root, { t, openAgent, reloadApp }) {
  const byId = (id) => root.querySelector('#' + id);
  const trigger = byId('notification-trigger');
  const updateTrigger = byId('update-trigger');
  const navigationTrigger = byId('modules');
  const updateBadge = byId('navigation-update-badge');
  const badge = byId('notification-count');
  const popover = byId('notification-center');
  const list = byId('notification-list');
  const clear = byId('notification-clear');
  const banner = byId('toast');
  const bannerTitle = byId('notification-title');
  const bannerIcon = byId('notification-icon');
  const bannerAction = byId('notification-action');
  const dismiss = byId('notification-dismiss');
  const completions = new CompletionTracker();
  const items = new Map();
  let pending = [];
  let current;
  let timeout;
  let sequence = 0;
  let seenUpdateVersion;
  try { seenUpdateVersion = sessionStorage.getItem(seenUpdateKey); } catch {}

  const centerOpen = () => popover.matches(':popover-open');

  function hide() {
    if (centerOpen()) popover.hidePopover();
  }

  function renderVisibility() { banner.hidden = !current || centerOpen(); }

  function present(item) {
    clearTimeout(timeout);
    current = item;
    renderVisibility();
    if (!item) {
      bannerTitle.textContent = '';
      return;
    }
    bannerTitle.textContent = item.title;
    bannerIcon.replaceChildren(glyph(item.icon || 'bell'));
    bannerAction.hidden = !item.action;
    bannerAction.textContent = item.actionLabel || '';
    bannerAction.disabled = Boolean(item.busy);
    dismiss.hidden = Boolean(item.required);
    if (!item.required) timeout = setTimeout(showNext, toastDuration);
  }

  function showNext() { present(pending.shift()); }

  function activate(item) {
    if (!item?.action || item.busy || items.get(item.key) !== item) return;
    hide();
    item.action();
  }

  function renderUpdate() {
    const update = items.get(updateKey);
    const unread = Boolean(update && update.version !== seenUpdateVersion);
    updateTrigger.hidden = !update;
    updateBadge.hidden = !unread;
    navigationTrigger.setAttribute('aria-label', unread ? t('mainNavigation') + ' · ' + t('updateReady') : t('mainNavigation'));
  }

  function render() {
    const update = items.get(updateKey);
    const notices = [...items.values()].filter((item) => item !== update).reverse();
    if (update) notices.unshift(update);
    const required = notices.find((item) => item.required);
    if (required && current !== required) {
      if (current && items.get(current.key) === current) pending.unshift(current);
      present(required);
    } else if (!current || items.get(current.key) !== current) showNext();
    badge.hidden = !notices.length;
    badge.textContent = notices.length <= 99 ? String(notices.length) : '99+';
    trigger.setAttribute('aria-label', notices.length ? t('unreadNotifications', { count: notices.length }) : t('notifications'));
    renderUpdate();
    clear.disabled = !notices.some(canClear);
    list.replaceChildren(...notices.map((item) => {
      const row = item.action ? button('', 'notification-row', () => activate(item)) : make('div', 'notification-row');
      row.toggleAttribute('data-app-update', item === update);
      if (item.busy) row.disabled = true;
      const copy = make('span', 'row-copy');
      copy.append(make('b', '', item.title));
      const detail = [item.detail, item.actionLabel].filter(Boolean).join(' · ');
      if (detail) copy.append(make('small', '', detail));
      row.append(glyph(item.icon || 'bell'), copy);
      if (item.action) row.append(glyph('next'));
      return row;
    }));
    if (!notices.length) list.append(make('p', 'empty', t('noNotifications')));
  }

  function drop(key) {
    const item = items.get(key);
    if (!items.delete(key)) return false;
    pending = pending.filter((notice) => notice !== item);
    return true;
  }

  function insert(notice) {
    drop(notice.key);
    items.set(notice.key, notice);
    if (!notice.required) pending.push(notice);
  }

  function publish(notice) {
    insert(notice);
    render();
  }

  function place() {
    const { bottom, right, width } = trigger.getBoundingClientRect();
    if (!width) return hide();
    const popoverWidth = Math.min(330, innerWidth - 16);
    popover.style.setProperty('--notice-top', bottom + 5 + 'px');
    popover.style.setProperty('--notice-left', Math.min(innerWidth - popoverWidth - 8, Math.max(8, right - popoverWidth)) + 'px');
  }

  popover.addEventListener('beforetoggle', ({ newState }) => { if (newState === 'open') place(); });
  popover.addEventListener('toggle', ({ newState }) => {
    trigger.setAttribute('aria-expanded', String(newState === 'open'));
    renderVisibility();
  });
  new ResizeObserver(() => { if (centerOpen()) place(); }).observe(trigger.closest('.home-bar'));
  bannerAction.addEventListener('click', () => activate(current));
  updateTrigger.addEventListener('click', () => activate(items.get(updateKey)));
  dismiss.addEventListener('click', showNext);
  clear.addEventListener('click', () => {
    for (const item of items.values()) if (canClear(item)) drop(item.key);
    render();
  });
  render();
  return {
    setAppUpdate(version) {
      if (!version) {
        if (drop(updateKey)) render();
      } else if (items.get(updateKey)?.version !== version) {
        publish({ key: updateKey, version, title: t('updateReady'), icon: 'upgrade', public: true,
          actionLabel: t('reloadApp'), action: reloadApp });
      }
    },
    readAppUpdate() {
      const version = items.get(updateKey)?.version;
      if (!version || seenUpdateVersion === version) return;
      seenUpdateVersion = version;
      try { sessionStorage.setItem(seenUpdateKey, version); } catch {}
      renderUpdate();
    },
    feedback(title) {
      if (!title || current?.title === title || pending.some((notice) => notice.title === title)) return;
      const seen = [...items.values()].filter((notice) => notice.feedback);
      if (seen.length >= feedbackLimit) drop(seen[0].key);
      publish({ key: 'feedback:' + ++sequence, title, feedback: true });
    },
    observeAgents(nodes) {
      const { added, removed } = completions.observe(nodes);
      let changed = false;
      for (const key of removed) if (drop(key)) changed = true;
      for (const item of added) {
        insert({ key: item.key, title: t('agentFinished', { agent: item.title }), detail: item.machine,
          icon: 'check', actionLabel: t('openAgentNotice'), action: () => openAgent(item) });
      }
      if (added.length || changed) render();
    },
    readAgent(node, id, pane) { if (drop(completionKey(node, id, pane))) render(); },
    hide,
    resetAccount() {
      completions.reset();
      for (const item of items.values()) if (!item.public) drop(item.key);
      hide();
      render();
    },
  };
}
