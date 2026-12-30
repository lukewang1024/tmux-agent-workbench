import { isDirectionOwner } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';
import { confirmationBoard } from './confirmation-board.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { dispatchProfileLabel, dispatchSourceLabel, dispatchTierLabel } from './dispatch-form.js?v=WORKBENCH_CACHE_VERSION';

export function taskHref(id) { return id ? '/tasks/' + id : '/tasks'; }

export function kanbanTaskHref(id) {
  return '/kanban/' + id;
}

function assigneeHref(owner, executor, task) {
  const node = taskAssigneeNode(owner, executor);
  return '/?' + new URLSearchParams({
    direction: executor?.direction ?? owner?.direction ?? "",
    ...(executor && { executor: executor.thread, fromTask: task }),
    ...(node !== 'local' && { node }),
  });
}

export function taskAssigneeNode(owner, executor) { return (executor || owner)?.node ?? 'local'; }

export function taskDeliveryPending(task) { return Boolean(task.delivery && !task.delivery.queuedAt); }

export const taskStates = ['backlog', 'todo', 'in-progress', 'blocked', 'review', 'done', 'cancelled', 'archived'];
const mobilePriority = ['blocked', 'review', 'in-progress', 'todo', 'backlog', 'done', 'cancelled', 'archived'];

export function kanbanAssignee(agents, owner, executor) {
  if (executor ? !executor.thread : !owner?.direction) return null;
  const live = agents.filter((agent) => agent.pane?.key && !agent.exited && !agent.stale);
  let matches = live.filter((agent) => executor ? (agent.taskThread || agent.thread) === executor.thread
    : agent.direction === owner.direction && isDirectionOwner(agent));
  if (!matches.length && owner?.direction && executor && !executor.node && taskAssigneeNode(owner) === 'local') {
    // Older local tasks can predate the Agent's canonical thread ID.
    matches = live.filter((agent) => agent.direction === owner.direction && agent.threadAlias === executor.thread);
  }
  return matches.length === 1 ? matches[0] : null;
}

function assignee(task, t, openAssignee, machineName, executor) {
  const label = executor.title || executor.thread;
  const node = taskAssigneeNode(null, executor);
  const display = node === 'local' ? label : label + ' · ' + machineName(node);
  let feedback;
  const action = make('a', 'kanban-assignee report-author-link');
  action.href = assigneeHref(null, executor, task.id);
  action.append(glyph('terminal'), make('span', '', display));
  action.addEventListener('click', async (event) => {
    event.stopPropagation();
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (action.getAttribute('aria-busy') === 'true') return;
    feedback?.remove();
    action.setAttribute('aria-busy', 'true');
    try {
      if (!(await openAssignee(null, executor, action, task.id))) {
        feedback = make('span', 'kanban-assignee-error', t('kanbanAssigneeUnavailable'));
        feedback.setAttribute('role', 'status');
        action.after(feedback);
      }
    } finally {
      action.removeAttribute('aria-busy');
    }
  });
  action.setAttribute('aria-label', t('openAgentRole', {
    name: display, role: t('kanbanAssignee'),
  }));
  return action;
}

export function taskEnded(state) {
  return state === 'done' || state === 'cancelled' || state === 'archived';
}

export function taskStateLabel(t, state) {
  return t(taskStates.includes(state) ? 'kanbanState_' + state : 'unknownStatus');
}

function taskSource(source) {
  let url;
  try { url = new URL(source); } catch {}
  if (url && ['https:', 'http:'].includes(url.protocol)) {
    const link = make('a', 'kanban-task-source', url.host);
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }
  return make('span', 'kanban-task-source', source);
}

function taskTime(timestamp, formatTime) {
  if (!timestamp) return null;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.valueOf())) return null;
  const time = make('time', '', formatTime(date));
  time.dateTime = date.toISOString();
  return time;
}

function taskRelations({ id, t, href, openTask, listCandidates, write, reload, isCurrent }) {
  const rows = make('ul', 'kanban-relation-list');
  const field = make('div', 'kanban-relations');
  const feedback = make('p', 'kanban-relation-hint');
  feedback.setAttribute('role', 'status');
  feedback.hidden = true;
  const picker = make('div', 'kanban-relation-picker');
  picker.hidden = true;
  const search = make('input');
  search.type = 'search';
  search.placeholder = t('kanbanSearchRelations');
  search.setAttribute('aria-label', search.placeholder);
  const results = make('div', 'kanban-relation-results');
  const hint = make('p', 'kanban-relation-hint');
  hint.setAttribute('role', 'status');
  let related = [];
  let candidates;
  let searchRequest;
  let saving = false;
  const add = button(t('kanbanAddRelation'), 'plain', () => {
    picker.hidden = false;
    add.hidden = true;
    search.value = '';
    feedback.hidden = true;
    search.focus({ preventScroll: true });
    findCandidates();
  });
  const cancel = button(t('cancel'), 'plain', () => closePicker());
  picker.append(search, hint, results, cancel);
  field.append(rows, feedback);
  if (write) field.append(add, picker);

  function closePicker() {
    picker.hidden = true;
    add.hidden = false;
    add.focus({ preventScroll: true });
  }

  function paintResults() {
    if (picker.hidden) return;
    results.replaceChildren();
    if (!candidates) {
      hint.textContent = t(searchRequest ? 'kanbanLoading' : 'kanbanRelationsLoadError');
      if (!searchRequest) results.append(button(t('refresh'), 'plain', findCandidates));
      return;
    }
    const query = search.value.normalize('NFKC').trim().toLowerCase();
    const matches = candidates.filter((task) => String(task.id) !== String(id)
      && !related.some((entry) => entry.id === task.id)
      && (!query || task.title.normalize('NFKC').toLowerCase().includes(query)
        || String(task.id) === query.replace(/^#/, ''))).slice(0, 12);
    hint.textContent = matches.length ? '' : t('kanbanNoRelationMatches');
    for (const task of matches) {
      const choose = button(task.title, 'search-result', () => save(task, true));
      choose.append(make('small', '', '#' + task.id + ' · ' + taskStateLabel(t, task.state)));
      results.append(choose);
    }
  }

  function findCandidates() {
    if (!searchRequest) {
      candidates = undefined;
      searchRequest = listCandidates().then((tasks) => { candidates = tasks; })
        .catch(() => {}).finally(() => {
          searchRequest = null;
          paintResults();
        });
    }
    paintResults();
  }

  async function save(task, linked) {
    if (saving) return;
    saving = true;
    field.setAttribute('aria-busy', 'true');
    feedback.hidden = true;
    try {
      await write(task.id, linked);
      if (!field.isConnected || !isCurrent()) return;
      if (linked) closePicker();
      else if (rows.contains(document.activeElement)) add.focus({ preventScroll: true });
      await reload();
    } catch {
      if (!field.isConnected || !isCurrent()) return;
      feedback.textContent = t('kanbanRelationSaveError');
      feedback.hidden = false;
    } finally {
      saving = false;
      field.removeAttribute('aria-busy');
    }
  }

  function paintRows() {
    rows.replaceChildren();
    for (const task of related) {
      const item = make('li', 'kanban-relation');
      const title = task.missing ? t('kanbanMissingRelation', { id: task.id }) : task.title;
      const text = make(task.missing ? 'span' : 'a', 'kanban-relation-info', title);
      if (!task.missing) {
        text.href = href(task.id);
        text.addEventListener('click', (event) => {
          if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          openTask(task);
        });
        const state = taskStateLabel(t, task.state);
        text.append(make('small', '', '#' + task.id + ' · ' + state
          + (task.offline ? ' · ' + t('kanbanRelationOffline') : '')));
      }
      item.append(text);
      if (write) {
        const removeLabel = t('kanbanRemoveRelation', { title });
        const remove = button('', 'plain kanban-relation-remove', () => save(task, false));
        remove.setAttribute('aria-label', removeLabel);
        remove.title = removeLabel;
        remove.append(glyph('close'));
        item.append(remove);
      }
      rows.append(item);
    }
  }

  search.addEventListener('input', paintResults);
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && !saving) {
      event.preventDefault();
      results.querySelector('button')?.click();
    }
  });
  return {
    field,
    render(items) {
      if (JSON.stringify(items) !== JSON.stringify(related)) {
        related = items;
        paintRows();
        paintResults();
      }
    },
  };
}

export function kanbanTaskDetails(id, {
  t, readTask, updateConfirmation, openRequester, openAssignee, machineName, renderText, formatTime, setTitle, href = kanbanTaskHref,
  adjustStatus, routeTask, listRelationCandidates, writeRelation, openRelatedTask, researchHelp = false, isCurrent = () => true,
}) {
  const panel = make('div', 'kanban-task-details');
  panel.dataset.noTooltip = '';
  let displayed;
  let confirmations;
  let confirmationSection;
  let confirmationId;
  let inFlight;
  let lastRead = 0;
  let latestSummary;
  let relations;
  let research;

  function researchDetails() {
    const command = 'agent-team direction research options --task ' + id;
    const details = make('details', 'kanban-task-section kanban-task-research');
    const feedback = make('span', 'sheet-note');
    feedback.setAttribute('role', 'status');
    const copy = button(t('kanbanResearchCopy'), 'plain', async () => {
      try {
        await navigator.clipboard.writeText(command);
        feedback.textContent = t('kanbanResearchCopied');
      } catch {
        feedback.textContent = t('kanbanResearchCopyFailed');
      }
    });
    details.append(make('summary', '', t('kanbanResearchTitle')),
      make('p', '', t('kanbanResearchHint')), make('code', '', command), copy, feedback);
    return details;
  }

  function activity(entry, label, showStatus = false, skipNote = false) {
    const item = make('div', 'kanban-event');
    const meta = make('div', 'kanban-event-meta');
    if (label) meta.append(make('strong', '', label));
    if (entry.actor) meta.append(make('span', '', entry.actor));
    const time = taskTime(entry.at, formatTime);
    if (time) meta.append(time);
    if (showStatus) meta.append(make('span', '', taskStateLabel(t, entry.state)));
    item.append(meta);
    if (entry.note && !skipNote) item.append(renderText(entry.note));
    if (entry.dispatch) {
      const receipt = entry.dispatch;
      const profile = dispatchProfileLabel(receipt.actual);
      const recommended = dispatchProfileLabel(receipt.recommended);
      item.append(make('p', '', t('dispatchReceipt', {
        tier: dispatchTierLabel(receipt.tier), profile,
      })), make('p', '', receipt.reason));
      if (recommended !== profile) item.append(make('p', '', t('dispatchRecommendation', { profile: recommended })));
      if (receipt.source) item.append(make('p', '', t('dispatchSource', { source: dispatchSourceLabel(t, receipt.source) })));
      if (receipt.overrideReason) item.append(make('p', '', t('dispatchOverrideReceipt', {
        reason: receipt.overrideReason,
      })));
    }
    return item;
  }

  function render(task) {
    const activeElement = document.activeElement;
    const activeLink = activeElement?.closest('a[href]');
    const hrefToRestore = panel.contains(activeLink) ? activeLink.getAttribute('href') : null;
    const state = make('span', 'kanban-task-state', taskStateLabel(t, task.state));
    state.dataset.state = task.state;
    const header = make('div', 'kanban-task-meta');
    const permalink = make('a', 'kanban-task-id', '#' + task.id);
    permalink.href = href(task.id);
    permalink.setAttribute('aria-label', t('kanbanOpenTask', { id: task.id }));
    header.append(permalink, state);
    if (adjustStatus && Number.isSafeInteger(task.revision)) {
      header.append(button(t(['cancelled', 'archived'].includes(task.state) ? 'kanbanReopenTask' : 'kanbanAdjustStatus'), 'plain', (event) =>
        adjustStatus(task, event.currentTarget, refresh)));
    }
    if (routeTask && !taskEnded(task.state) && Number.isSafeInteger(task.revision)) {
      header.append(button(t('dispatchTask'), 'plain', (event) => routeTask(task, event.currentTarget, refresh)));
    }
    const grid = make('div', 'kanban-task-layout');
    const main = make('div', 'kanban-task-content');
    const fields = make('dl', 'kanban-task-fields');
    const addField = (key, value) => {
      const field = make('div');
      const detail = make('dd');
      detail.append(value);
      field.append(make('dt', '', key), detail);
      fields.append(field);
    };

    addField(t('kanbanAssignee'), task.assignee ? assignee(task, t, openAssignee, machineName, task.assignee) : t('kanbanUnassigned'));
    if (task.topic?.length) addField(t('kanbanTopics'), task.topic.join(' · '));
    if (task.verification) addField(t('kanbanVerification'), task.verification);
    if (Array.isArray(task.relatedTasks) && (task.relatedTasks.length || writeRelation)) {
      relations ??= taskRelations({ id, t, href, openTask: openRelatedTask,
        listCandidates: listRelationCandidates, write: writeRelation, isCurrent,
        async reload() {
          await inFlight;
          return load();
        },
      });
      relations.render(task.relatedTasks);
      const row = make('div', 'kanban-relations-field');
      const detail = make('dd');
      detail.append(relations.field);
      row.append(make('dt', '', t('kanbanRelatedTasks')), detail);
      fields.append(row);
    }
    if (task.source && !/^workbench-web:[0-9a-f-]{36}$/i.test(task.source)) addField(t('kanbanSource'), taskSource(task.source));
    if (task.retrospective) addField(t('kanbanRetrospective'), '#' + task.retrospective);
    if (task.delivery) {
      const pending = taskDeliveryPending(task);
      const delivery = make('span', 'kanban-task-delivery', t(pending ? 'kanbanNoticePending' : 'kanbanNoticeQueued'));
      delivery.toggleAttribute('data-pending', pending);
      const time = taskTime(task.delivery.queuedAt, formatTime);
      if (time) delivery.append(time);
      addField(t('kanbanDelivery'), delivery);
    }

    const history = (task.history || []).slice().reverse();
    const latest = history.find((entry) => ['updated', 'progress', 'status-corrected'].includes(entry.kind) && entry.note?.trim());
    if (latest) {
      const update = make('section', 'kanban-task-section kanban-latest-update');
      update.append(make('h3', '', t('kanbanLatestUpdate')), activity(latest, '', latest.state !== task.state));
      main.append(update);
    }
    if (task.description?.trim()) {
      const brief = make('section', 'kanban-task-section');
      brief.append(make('h3', '', t('kanbanDescription')), renderText(task.description));
      main.append(brief);
    }
    if (researchHelp && /^(todo|in-progress|blocked|review)$/.test(task.state)
        && /^[1-9][0-9]*$/.test(String(id))) {
      research ??= researchDetails();
      main.append(research);
    }
    const items = task.confirmations || [];
    if (!confirmations && items.length) {
      confirmationSection = make('section', 'kanban-task-section');
      const heading = make('h3', '', t('kanbanConfirmations'));
      confirmationSection.setAttribute('aria-label', heading.textContent);
      confirmations = confirmationBoard({ t, items, formatTime,
        update: updateConfirmation, openAgent: openRequester, canSkip: () => displayed.confirmationSkip === true });
      confirmationSection.append(heading, confirmations.panel);
    } else confirmations?.replaceItems(items);
    const focused = confirmationSection?.contains(document.activeElement) ? document.activeElement : null;
    if (items.length) main.append(confirmationSection);
    if (history.length) {
      const timeline = make('section', 'kanban-task-section');
      const list = make('ol', 'kanban-history');
      const kinds = { created: 'kanbanEventCreated', assigned: 'kanbanEventAssigned',
        delegated: 'kanbanEventDelegated', updated: 'kanbanEventUpdated', progress: 'kanbanEventUpdated',
        'status-corrected': 'kanbanEventStatusCorrected',
        'retirement-cancelled': 'kanbanEventRetirementCancelled',
        'dispatch-routed': 'dispatchEventRouted',
        'execution-idle': 'kanbanExecutionIdle',
        'executor-unavailable': task.assignee ? 'kanbanExecutorUnavailable' : 'kanbanOwnerUnavailable' };
      for (const entry of history) {
        const row = make('li');
        row.append(activity(entry, t(Object.hasOwn(kinds, entry.kind) ? kinds[entry.kind] : 'kanbanEventUpdated'),
          true, entry === latest));
        list.append(row);
      }
      timeline.append(make('h3', '', t('kanbanHistory')), list);
      main.append(timeline);
    }
    grid.append(main, fields);
    panel.replaceChildren(header, grid);
    if (focused?.isConnected) focused.focus({ preventScroll: true });
    else if (relations?.field.contains(activeElement) && activeElement.isConnected) activeElement.focus({ preventScroll: true });
    else if (research?.contains(activeElement) && activeElement.isConnected) activeElement.focus({ preventScroll: true });
    else if (hrefToRestore) panel.querySelector('a[href="' + CSS.escape(hrefToRestore) + '"]')?.focus({ preventScroll: true });
    if (confirmationId && confirmations?.panel.isConnected) {
      confirmations.focus(confirmationId);
      confirmationId = null;
    }
  }

  function load(initialTask) {
    if (inFlight) return inFlight;
    if (!panel.isConnected || !isCurrent() || confirmations?.updating) return;
    const version = confirmations?.version;
    const summary = latestSummary;
    lastRead = Date.now();
    if (!displayed) {
      const loading = make('p', 'sheet-note', t('kanbanLoading'));
      loading.setAttribute('role', 'status');
      panel.replaceChildren(loading);
    }
    inFlight = Promise.resolve().then(() => initialTask || readTask(id)).then((task) => {
      if (!panel.isConnected || !isCurrent() || version !== confirmations?.version
          || confirmations?.updating || String(task.id) !== String(id) || task.revision < displayed?.revision
          || JSON.stringify(task) === JSON.stringify(displayed)) return;
      displayed = task;
      setTitle(task.title);
      render(task);
    }).catch(() => {
      if (displayed || !panel.isConnected || !isCurrent()) return;
      const error = make('p', 'sheet-note', t('kanbanTaskError'));
      error.setAttribute('role', 'status');
      panel.replaceChildren(error, button(t('refresh'), 'secondary', () => load()));
    }).finally(() => {
      inFlight = null;
      if (latestSummary !== summary) refresh();
    });
    return inFlight;
  }

  function refresh(summary) {
    if (summary) latestSummary = summary;
    if (latestSummary && displayed) {
      const versioned = latestSummary.revision != null && displayed.revision != null;
      const changed = versioned ? latestSummary.revision > displayed.revision
        : latestSummary.title != null && latestSummary.title !== displayed.title
          || latestSummary.state != null && latestSummary.state !== displayed.state;
      if (changed) return load();
    }
    // Confirmations may change independently of the task revision.
    if (Date.now() - lastRead >= 12000) return load();
  }
  return { panel, open: load, refresh, focusConfirmation(id) {
    if (confirmations?.panel.isConnected) confirmations.focus(id);
    else confirmationId = id;
  } };
}

export function kanbanCard(task, { t, openTask, openAssignee, machineName, previewText, showState = false }) {
  const card = make('article', 'kanban-card');
  card.dataset.noTooltip = '';
  const open = () => openTask(task, trigger);
  const trigger = make('a', 'kanban-open-task');
  trigger.href = kanbanTaskHref(task.id);
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.addEventListener('click', (event) => {
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    open();
  });
  const heading = make('span', 'kanban-card-title');
  const number = make('small', '', '#' + task.id);
  if (!showState) heading.append(number);
  heading.append(make('b', '', task.title));
  trigger.append(heading);
  if (showState) {
    trigger.classList.add('kanban-open-task-with-state');
    const metadata = make('span', 'kanban-card-meta');
    const state = make('span', 'kanban-task-state kanban-card-state', taskStateLabel(t, task.state));
    state.dataset.state = task.state;
    metadata.append(number, state);
    trigger.append(metadata);
  } else trigger.append(glyph('next'));
  card.append(trigger);
  if (task.assignee || task.topic?.length) {
    const links = make('div', 'kanban-owner');
    if (task.assignee) links.append(assignee(task, t, openAssignee, machineName, task.assignee));
    if (task.topic?.length) links.append(make('span', '', task.topic.join(' · ')));
    card.append(links);
  }
  const update = task.latestUpdate;
  const paused = task.executionPause === 'execution-idle' ? 'kanbanExecutionIdle'
    : task.executionPause === 'executor-unavailable'
      ? (task.assignee ? 'kanbanExecutorUnavailable' : 'kanbanOwnerUnavailable') : null;
  const text = previewText(update?.text || task.preview || '');
  const pending = taskDeliveryPending(task);
  if (paused || text || pending) {
    const preview = make('div', 'kanban-card-preview');
    if (paused) preview.append(make('b', 'kanban-preview-label', t(paused)));
    if (text) {
      if (update && !paused) {
        const needsAction = update.state === task.state && ['blocked', 'review'].includes(task.state);
        preview.append(make('b', 'kanban-preview-label', needsAction
          ? t(task.state === 'blocked' ? 'kanbanBlocker' : 'kanbanNeedsReview')
          : t('kanbanLatestUpdate')));
      }
      preview.append(make('p', '', text));
    }
    if (pending) {
      const delivery = make('span', 'kanban-task-delivery', t('kanbanNoticePending'));
      delivery.dataset.pending = '';
      preview.append(delivery);
    }
    card.append(preview);
  }
  card.addEventListener('click', (event) => { if (!event.target.closest('button, a')) open(); });
  return card;
}

export function kanbanBoard({ t, setPicker, paged, showEmpty, scopeName, machineName, readPage, openTask, openAssignee, previewText }) {
  const panel = make('div', 'kanban-board');
  const toolbar = make('div', 'kanban-toolbar');
  const filter = make('button', 'picker-button');
  const label = (state) => taskStateLabel(t, state);
  setPicker(filter, t('kanbanStatus'), [{ value: '', label: t('kanbanAll') },
    ...taskStates.map((state) => ({ value: state, label: label(state) }))], '', reset);
  const refresh = button(t('refresh'), 'secondary', () => reset());
  const columns = make('div', 'kanban-columns');
  columns.tabIndex = 0;
  columns.setAttribute('role', 'region');
  columns.setAttribute('aria-label', t('kanban'));
  const feedback = make('p', 'sheet-note');
  feedback.setAttribute('role', 'status');
  const more = button(t('kanbanMore'), 'secondary', () => {
    const state = displayedState();
    load(state, pages.get(state)?.next);
  });
  const footer = make('div', 'kanban-footer');
  footer.append(feedback, more);
  const emptyBoard = make('p', 'kanban-board-empty sheet-note', t('kanbanEmpty'));
  emptyBoard.hidden = true;
  const scopeLabel = make('span', 'kanban-scope', scopeName());
  toolbar.append(scopeLabel, filter, refresh);
  const navigation = make('nav', 'kanban-lane-navigation');
  navigation.setAttribute('aria-label', t('kanbanStatus'));
  const dots = taskStates.map((state) => {
    const dot = button('', 'kanban-lane-dot row-action', () => jumpTo(state));
    dot.setAttribute('aria-label', label(state));
    navigation.append(dot);
    return dot;
  });
  panel.append(toolbar, columns, emptyBoard, footer, navigation);

  const lanes = new Map();
  const pages = new Map();
  let current = 'blocked';
  let visible = [];
  let generation = 0;
  let preparing = false;
  let boardError = '';
  const displayedState = () => paged() ? current : filter.value;

  function paintFooter() {
    const page = pages.get(displayedState());
    feedback.textContent = preparing || page?.loading ? t('kanbanLoading') : boardError || page?.error || '';
    more.textContent = page?.error ? t('refresh') : t('kanbanMore');
    more.hidden = preparing || !page || page.loading || (!page.next && !page.error);
  }

  const cardOptions = { t, openTask, openAssignee, machineName, previewText };
  function appendTasks(tasks, state) {
    for (const task of tasks) {
      if (!state || task.state === state) lanes.get(task.state)?.items.append(kanbanCard(task, cardOptions));
    }
    for (const [key, { lane }] of lanes) {
      if (!state || state === key) lane.dataset.loaded = '';
    }
  }

  async function load(state, before) {
    if (pages.get(state)?.loading) return;
    const request = generation;
    const page = { loading: true, next: before };
    pages.set(state, page);
    paintFooter();
    try {
      const { tasks, next: cursor } = await readPage({ state, before });
      if (generation !== request || !panel.isConnected) return;
      appendTasks(tasks, state);
      page.next = cursor;
    } catch (error) {
      page.error = error.code === 'kanban_cancelled_unsupported' ? t('kanbanUpgradeForCancelled') : t('kanbanError');
    } finally {
      page.loading = false;
      if (generation === request && panel.isConnected) {
        if (paged() && !preparing) updateVisibleLanes();
        else paintFooter();
      }
    }
  }

  function activate(state) {
    current = state;
    for (const [index, key] of taskStates.entries()) {
      const lane = lanes.get(key)?.lane;
      if (lane) lane.inert = key !== state;
      if (key === state) dots[index].setAttribute('aria-current', 'true');
      else dots[index].removeAttribute('aria-current');
    }
    paintFooter();
  }

  function jumpTo(state) {
    const index = visible.indexOf(state);
    if (index < 0) return;
    columns.scrollLeft = index * columns.clientWidth;
    activate(state);
  }

  function updateVisibleLanes() {
    const populated = (state) => lanes.get(state).items.childElementCount > 0;
    const next = taskStates.filter((state) => showEmpty || populated(state) || pages.get(state)?.error);
    const changed = next.length !== visible.length || next.some((state, index) => state !== visible[index]);
    visible = next;
    for (const [index, state] of taskStates.entries()) {
      const shown = visible.includes(state);
      lanes.get(state).lane.hidden = !shown;
      dots[index].hidden = !shown;
    }
    columns.hidden = !visible.length;
    navigation.hidden = visible.length < 2;
    emptyBoard.hidden = Boolean(visible.length);
    if (changed && visible.length) {
      const firstWithTasks = mobilePriority.find(populated);
      jumpTo(visible.includes(current) ? current : firstWithTasks || visible[0]);
    } else paintFooter();
  }

  async function prepareMobile(request) {
    const live = () => generation === request && panel.isConnected;
    try {
      const { tasks, next } = await readPage({ state: '' });
      if (!live()) return;
      appendTasks(tasks);
      // Only lanes missing from a partial board page require their own read.
      // Reuse the shared cursor to page all tasks below those already shown.
      const older = [];
      for (const [state, { lane, items }] of lanes) {
        if (next && !items.childElementCount) {
          delete lane.dataset.loaded;
          older.push(load(state, next));
        } else pages.set(state, { next });
      }
      await Promise.all(older);
      if (!live()) return;
      preparing = false;
      updateVisibleLanes();
    } catch (error) {
      if (!live()) return;
      preparing = false;
      boardError = error.code === 'kanban_cancelled_unsupported' ? t('kanbanUpgradeForCancelled') : t('kanbanError');
      paintFooter();
    }
  }

  function reset() {
    generation += 1;
    pages.clear();
    lanes.clear();
    visible = [];
    boardError = '';
    const paging = paged();
    preparing = paging;
    panel.toggleAttribute('data-paged', paging);
    filter.hidden = paging;
    columns.hidden = paging;
    emptyBoard.hidden = true;
    navigation.hidden = true;
    columns.replaceChildren();
    for (const state of !paging && filter.value ? [filter.value] : taskStates) {
      const lane = make('section', 'kanban-lane');
      lane.dataset.state = state;
      const items = make('div', 'kanban-cards');
      lane.append(make('h3', '', label(state)), items, make('p', 'kanban-empty', t('kanbanEmpty')));
      lanes.set(state, { lane, items });
      columns.append(lane);
    }
    if (paging) {
      paintFooter();
      prepareMobile(generation);
    } else {
      columns.scrollLeft = 0;
      load(filter.value);
    }
  }

  columns.addEventListener('scroll', () => {
    if (!paged() || !columns.clientWidth) return;
    const state = visible[Math.round(columns.scrollLeft / columns.clientWidth)];
    if (state && state !== current) activate(state);
  }, { passive: true });
  return {
    panel, reset,
    updateScopeName() { scopeLabel.textContent = scopeName(); },
    setShowEmpty(value) {
      showEmpty = value;
      if (paged() && !preparing && !boardError) updateVisibleLanes();
    },
  };
}
