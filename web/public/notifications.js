import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make, systemMessageCard } from './dom.js?v=WORKBENCH_CACHE_VERSION';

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
  const bannerBody = byId('notification-body');
  const bannerQuote = byId('notification-quote');
  const bannerReason = byId('notification-reason');
  const bannerNodes = byId('notification-nodes');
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
  let issuesDismissed = false;
  let paused = false;
  let preferredIssue;
  let nodeStatuses = [];
  let nodeNotice;
  let announcedNodeNotice;
  const dismissedNodes = new Map();

  const canPresent = (item) => Boolean(item && (item === nodeNotice || item.feedback || items.get(item.key) === item));

  function renderVisibility() { banner.hidden = !current || sheet.isOpen || paused; }

  function paintAction(control, action) {
    control.hidden = !action;
    control.textContent = action?.label || '';
    control.disabled = Boolean(action?.disabled);
  }

  function paintText(element, value) {
    element.hidden = !value;
    if (element.textContent !== (value || '')) element.textContent = value || '';
  }

  function present(item) {
    clearTimeout(timeout);
    const previousFocus = banner.contains(document.activeElement) ? document.activeElement : null;
    current = item;
    renderVisibility();
    const issue = Boolean(item?.issue);
    const nodes = item?.nodes;
    systemMessageCard(banner, issue ? 'warning' : nodes ? 'compact' : null);
    banner.toggleAttribute('data-issue', issue);
    banner.toggleAttribute('data-node-status', Boolean(nodes));
    paintText(bannerContext, issue && item.source);
    paintText(bannerQuote, issue && item.message);
    paintText(bannerReason, issue && item.reason);
    bannerNodes.hidden = !nodes;
    bannerNodes.replaceChildren(...(nodes || []).map(({ name, status }) => {
      const line = make('li');
      line.append(make('strong', '', name), make('span', '', status));
      return line;
    }));
    bannerBody.hidden = !nodes && (!issue || (!item.message && !item.reason));
    const dismissLabel = t(nodes ? 'dismissNodeStatus' : 'dismissNotification');
    dismiss.setAttribute('aria-label', dismissLabel);
    dismiss.dataset.tooltip = dismissLabel;
    if (!item) {
      bannerTitle.textContent = '';
      announcement.textContent = '';
      if (previousFocus) {
        const fallback = trigger.getClientRects().length ? trigger : byId('detail-name');
        fallback?.focus({ preventScroll: true });
      }
      return;
    }
    if (issue || nodes) bannerTitle.removeAttribute('role');
    else bannerTitle.setAttribute('role', 'status');
    if (bannerTitle.textContent !== item.title) bannerTitle.textContent = item.title;
    const spoken = issue ? [item.title, item.source].filter(Boolean).join('. ')
      : nodes && item !== announcedNodeNotice
        ? [item.title, ...nodes.map(({ name, status }) => name + ' ' + status)].join('. ') : '';
    if (nodes) announcedNodeNotice = item;
    if (announcement.textContent !== spoken) announcement.textContent = spoken;
    bannerIcon.replaceChildren(glyph(item.icon || 'bell'));
    paintAction(bannerAction, issue ? item.actions[0]
      : item.action && { label: item.actionLabel, disabled: item.busy });
    paintAction(secondary, issue && item.actions[1]);
    paintAction(issueList, issue && { label: t('chatViewIssues', { count: issues.length }) });
    dismiss.hidden = Boolean(item.required && !issue);
    if (previousFocus && (previousFocus.hidden || previousFocus.disabled)) {
      [issueList, bannerAction, secondary, dismiss].find((control) => !control.hidden && !control.disabled)?.focus({ preventScroll: true });
    }
    if (!item.required && !nodes) timeout = setTimeout(showNext, toastDuration);
  }

  function showNext() {
    const restore = current?.urgent;
    present(pending.shift() || nodeNotice);
    if (restore) render();
  }

  function updateNodeNotice() {
    const nodes = nodeStatuses.filter(({ id, status }) => dismissedNodes.get(id) !== status);
    const previous = nodeNotice?.nodes || [];
    if (nodes.length === previous.length && nodes.every(({ id, name, status }, index) =>
      id === previous[index].id && name === previous[index].name && status === previous[index].status)) return;
    nodeNotice = nodes.length ? { title: t('nodeStatusToast'), nodes } : undefined;
    if (!current || current.nodes) render();
  }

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

  function revealIssue(key) {
    const item = items.get(key);
    if (!item?.issue) return false;
    sheet.close();
    preferredIssue = key;
    issuesDismissed = false;
    present(item);
    return true;
  }

  function render() {
    const update = items.get(updateKey);
    const notices = [...items.values()].filter((item) => item !== update).reverse();
    trigger.toggleAttribute('data-chat-issues', Boolean(issues.length));
    const required = (!issuesDismissed && (items.get(preferredIssue) || items.get(issues[0])))
      || notices.find((item) => item.required && !item.issue);
    if (required && current !== required && !current?.urgent) {
      if (canPresent(current) && !current.required && !current.nodes) pending.unshift(current);
      present(required);
    } else if (!canPresent(current) || (current?.nodes && pending.length)) showNext();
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
        const id = 'notification-issue-' + position;
        const heading = make('h3', '', item.title);
        const source = make('p', 'notification-context', item.source);
        heading.id = id;
        source.id = id + '-source';
        row.setAttribute('aria-labelledby', id);
        row.append(heading, source);
        if (item.message) row.append(make('blockquote', 'chat-quote notification-quote', item.message));
        if (item.reason) row.append(make('p', 'notification-reason', item.reason));
        const actions = make('div', 'notification-actions');
        const show = button(t('chatShowIssue'), 'plain', () => {
          if (revealIssue(item.key)) dismiss.focus({ preventScroll: true });
        });
        show.dataset.issueAction = item.key + '/show';
        show.setAttribute('aria-describedby', id + ' ' + source.id);
        actions.append(show);
        item.actions.forEach((action, index) => {
          const control = button(action.label, 'plain', (event) => activateIssue(item, index, event.currentTarget));
          control.disabled = Boolean(action.disabled);
          control.dataset.issueAction = item.key + '/' + index;
          control.setAttribute('aria-describedby', source.id);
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
    if (focused) {
      const control = [...list.querySelectorAll('[data-issue-action]')].find((button) =>
        button.dataset.issueAction === focused && !button.disabled);
      (control || byId('notification-heading')).focus({ preventScroll: true });
    }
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
    if (current?.nodes) {
      for (const { id, status } of current.nodes) dismissedNodes.set(id, status);
      updateNodeNotice();
      return;
    }
    if (current?.issue) issuesDismissed = true;
    showNext();
  });
  banner.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !(current?.issue || current?.nodes)) return;
    event.preventDefault();
    event.stopPropagation();
    dismiss.click();
  });
  clear.addEventListener('click', () => {
    for (const item of items.values()) if (canClear(item)) drop(item.key);
    render();
  });
  render();
  return {
    setIssues(next) {
      // Delivery text belongs to its immutable request ID.
      const signature = JSON.stringify(next.map(({ key, title, source, reason, target, actions }) =>
        [key, title, source, reason, target, actions.map(({ label, disabled }) => [label, disabled])]));
      if (signature === issueSignature) return;
      issueSignature = signature;
      if (next.some(({ key }) => !items.has(key))) {
        issuesDismissed = false;
        preferredIssue = undefined;
      }
      for (const key of issues) drop(key);
      issues = next.map(({ key }) => key);
      if (!issues.includes(preferredIssue)) preferredIssue = undefined;
      for (const item of next) insert({ ...item, issue: true, required: true, icon: 'bell' });
      render();
    },
    revealIssue,
    setNodeStatuses(next) {
      nodeStatuses = next;
      for (const [id, status] of dismissedNodes) {
        if (!next.some((node) => node.id === id && node.status === status)) dismissedNodes.delete(id);
      }
      updateNodeNotice();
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
    feedback(title, urgent = false) {
      if (urgent && title) {
        if (current && !current.required && !current.nodes && !current.urgent) pending.unshift(current);
        present({ title, feedback: true, urgent: true });
        return;
      }
      if (!title || current?.title === title || pending.some((notice) => notice.title === title)) return;
      const queued = pending.filter((notice) => notice.feedback);
      if (queued.length >= feedbackLimit) pending.splice(pending.indexOf(queued[0]), 1);
      pending.push({ title, feedback: true });
      if (!current || current.nodes) showNext();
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
      issuesDismissed = false;
      preferredIssue = undefined;
      nodeStatuses = [];
      nodeNotice = announcedNodeNotice = undefined;
      dismissedNodes.clear();
      for (const item of items.values()) if (!item.public) drop(item.key);
      pending = pending.filter((notice) => !notice.feedback);
      if (current?.feedback) present();
      sheet.close();
      render();
    },
  };
}
