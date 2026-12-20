import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const completionKey = (node, id, pane) => JSON.stringify([node, id, pane]);
const toastDuration = 7000;
const feedbackLimit = 20;
const updateKey = 'app-update';
const canClear = (item) => item.key !== updateKey && !item.required;

export class CompletionTracker {
  #observed = new Map();

  observe(nodes) {
    const added = [];
    const removed = [];
    for (const node of nodes) {
      if (node.state !== 'online' || !node.snapshotAvailable || node.catalogStale) continue;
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
  const sheet = mountSheet(popover);
  const list = byId('notification-list');
  const clear = byId('notification-clear');
  const banner = byId('toast');
  const bannerTitle = byId('notification-title');
  const announcement = byId('notification-announcement');
  const bannerContext = byId('notification-context');
  const bannerIcon = byId('notification-icon');
  const bannerAction = byId('notification-action');
  const secondary = byId('notification-secondary');
  const issueList = byId('notification-issues');
  const dismiss = byId('notification-dismiss');
  const completions = new CompletionTracker();
  const items = new Map();
  let pending = [];
  let current;
  let timeout;
  let issues = [];
  let issueSignature;
  let minimized = false;
  let paused = false;
  let preferredIssue;

  const canPresent = (item) => Boolean(item && (item.feedback || items.get(item.key) === item));

  function renderVisibility() { banner.hidden = !current || sheet.isOpen || paused; }

  function paintAction(control, action) {
    control.hidden = !action;
    control.textContent = action?.label || '';
    control.disabled = Boolean(action?.disabled);
  }

  function present(item) {
    clearTimeout(timeout);
    const previousFocus = banner.contains(document.activeElement) ? document.activeElement : null;
    current = item;
    renderVisibility();
    if (!item) {
      bannerTitle.textContent = '';
      bannerContext.textContent = '';
      announcement.textContent = '';
      if (previousFocus) {
        const fallback = trigger.getClientRects().length ? trigger : byId('detail-name');
        fallback?.focus({ preventScroll: true });
      }
      return;
    }
    const compact = item.issue && minimized;
    banner.toggleAttribute('data-issue', Boolean(item.issue));
    banner.toggleAttribute('data-compact', Boolean(compact));
    if (item.issue) bannerTitle.removeAttribute('role');
    else bannerTitle.setAttribute('role', 'status');
    const title = compact ? t('chatNeedsAttention') : item.title;
    if (bannerTitle.textContent !== title) bannerTitle.textContent = title;
    const spoken = !item.issue ? '' : !compact && item.detail ? item.detail + '. ' + title : title;
    if (announcement.textContent !== spoken) announcement.textContent = spoken;
    bannerContext.hidden = compact || !item.issue || !item.detail;
    if (bannerContext.textContent !== (item.detail || '')) bannerContext.textContent = item.detail || '';
    bannerIcon.replaceChildren(glyph(item.icon || 'bell'));
    paintAction(bannerAction, compact ? null : item.issue ? item.actions[0]
      : item.action && { label: item.actionLabel, disabled: item.busy });
    paintAction(secondary, !compact && item.issue && item.actions[1]);
    paintAction(issueList, item.issue && { label: t('chatViewIssues', { count: issues.length }) });
    dismiss.hidden = compact || Boolean(item.required && !item.issue);
    dismiss.setAttribute('aria-label', t(item.issue ? 'minimizeChatIssue' : 'dismissNotification'));
    dismiss.dataset.tooltip = dismiss.getAttribute('aria-label');
    if (previousFocus && (previousFocus.hidden || previousFocus.disabled)) {
      [issueList, bannerAction, secondary, dismiss].find((control) => !control.hidden && !control.disabled)?.focus();
    }
    if (!item.required) timeout = setTimeout(showNext, toastDuration);
  }

  function showNext() { present(pending.shift()); }

  function activate(item) {
    if (!item?.action || item.busy || items.get(item.key) !== item) return;
    sheet.close();
    item.action();
  }

  function activateIssue(item, index, trigger) {
    const action = item?.actions?.[index];
    if (!action || action.disabled || items.get(item.key) !== item) return;
    sheet.close();
    action.run(trigger);
  }

  function render() {
    const update = items.get(updateKey);
    const notices = [...items.values()].filter((item) => item !== update).reverse();
    const required = items.get(preferredIssue) || items.get(issues[0]) || notices.find((item) => item.required);
    if (required && current !== required) {
      if (canPresent(current) && !current.required) pending.unshift(current);
      present(required);
    } else if (!canPresent(current)) showNext();
    else if (required?.issue && current === required) present(current);
    badge.hidden = !notices.length;
    badge.textContent = notices.length <= 99 ? String(notices.length) : '99+';
    trigger.setAttribute('aria-label', notices.length ? t('unreadNotifications', { count: notices.length }) : t('notifications'));
    updateTrigger.hidden = !update;
    updateBadge.hidden = !update;
    navigationTrigger.setAttribute('aria-label', update ? t('mainNavigation') + ' · ' + t('updateReady') : t('mainNavigation'));
    clear.disabled = !notices.some(canClear);
    const focused = list.contains(document.activeElement) && document.activeElement.dataset.issueAction;
    list.replaceChildren(...notices.map((item, position) => {
      if (item.issue) {
        const row = make('section', 'notification-issue');
        row.append(make('strong', '', item.detail), make('p', '', item.title));
        const actions = make('div', 'notification-actions');
        const id = 'notification-issue-' + position;
        row.firstElementChild.id = id;
        item.actions.forEach((action, index) => {
          const control = button(action.label, 'plain', (event) => activateIssue(item, index, event.currentTarget));
          control.disabled = Boolean(action.disabled);
          control.dataset.issueAction = item.key + '/' + index;
          control.setAttribute('aria-describedby', id);
          actions.append(control);
        });
        row.append(actions);
        return row;
      }
      const row = item.action ? button('', 'notification-row', () => activate(item)) : make('div', 'notification-row');
      if (item.busy) row.disabled = true;
      const copy = make('span', 'row-copy');
      copy.append(make('b', '', item.title));
      const detail = [item.detail, item.actionLabel].filter(Boolean).join(' · ');
      if (detail) copy.append(make('small', '', detail));
      row.append(glyph(item.icon || 'bell'), copy);
      if (item.action) row.append(glyph('next'));
      return row;
    }));
    if (focused) [...list.querySelectorAll('[data-issue-action]')].find((control) =>
      control.dataset.issueAction === focused && !control.disabled)?.focus({ preventScroll: true });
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

  sheet.bind(trigger, () => sheet.open({ anchor: trigger, adaptive: true }));
  popover.addEventListener('toggle', renderVisibility);
  popover.addEventListener('close', renderVisibility);
  bannerAction.addEventListener('click', () => current?.issue ? activateIssue(current, 0, bannerAction) : activate(current));
  secondary.addEventListener('click', () => activateIssue(current, 1, secondary));
  sheet.bind(issueList, () => {
    sheet.open({ trigger: issueList, adaptive: true });
    renderVisibility();
  });
  updateTrigger.addEventListener('click', () => activate(items.get(updateKey)));
  dismiss.addEventListener('click', () => {
    if (!current?.issue) return showNext();
    minimized = true;
    present(current);
  });
  clear.addEventListener('click', () => {
    for (const item of items.values()) if (canClear(item)) drop(item.key);
    render();
  });
  render();
  return {
    setIssues(next) {
      const signature = JSON.stringify(next.map(({ key, title, detail, actions }) =>
        [key, title, detail, actions.map(({ label, disabled }) => [label, disabled])]));
      if (signature === issueSignature) return;
      issueSignature = signature;
      if (next.some(({ key }) => !items.has(key))) {
        minimized = false;
        preferredIssue = undefined;
      }
      for (const key of issues) drop(key);
      issues = next.map(({ key }) => key);
      if (!issues.includes(preferredIssue)) preferredIssue = undefined;
      for (const item of next) insert({ ...item, issue: true, required: true, icon: 'bell' });
      render();
    },
    revealIssue(key) {
      const item = items.get(key);
      if (!item?.issue) return;
      preferredIssue = key;
      minimized = false;
      present(item);
    },
    pause(value) { paused = value; renderVisibility(); },
    setAppUpdate(version) {
      if (!version) {
        if (drop(updateKey)) render();
      } else if (items.get(updateKey)?.version !== version) {
        publish({ key: updateKey, version, title: t('updateReady'), icon: 'upgrade', public: true,
          actionLabel: t('reloadApp'), action: reloadApp });
      }
    },
    feedback(title) {
      if (!title || current?.title === title || pending.some((notice) => notice.title === title)) return;
      const queued = pending.filter((notice) => notice.feedback);
      if (queued.length >= feedbackLimit) pending.splice(pending.indexOf(queued[0]), 1);
      pending.push({ title, feedback: true });
      if (!current) showNext();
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
    hide: sheet.close,
    resetAccount() {
      completions.reset();
      issues = [];
      issueSignature = undefined;
      minimized = false;
      preferredIssue = undefined;
      for (const item of items.values()) if (!item.public) drop(item.key);
      pending = pending.filter((notice) => !notice.feedback);
      if (current?.feedback) present();
      sheet.close();
      render();
    },
  };
}
