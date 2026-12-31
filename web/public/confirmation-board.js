import { activityStatus, bindTextareaEnter, button, glyph, make, systemMessageCard, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function confirmationBoard({ t, read, items: initialItems, update, openAgent, canSkip, taskAction, isCurrent, changed, formatTime }) {
  const panel = make('div', 'confirmation-board');
  const list = make('div', 'confirmation-list');
  const alert = make('p', 'message-error');
  alert.hidden = true;
  alert.setAttribute('role', 'status');
  const drafts = new Map();
  const expanded = new Set();
  let current = initialItems;
  const keepSettled = initialItems !== undefined;
  let next;
  let revision = 0;
  let busy = false;
  let request;
  let readError;
  let denied = false;
  let pageCount = 1;
  let focusId;
  panel.append(alert, list);

  function report(error) {
    alert.textContent = error?.message || '';
    alert.hidden = !error;
  }

  function itemRow(item) {
    const [requester] = item.participants;
    const response = item.resolution;
    const skipped = item.skippedAt != null;
    const waiting = response?.awaitingDelivery?.length > 0;
    const entry = make('details', 'confirmation-item');
    entry.dataset.confirmationId = item.id;
    entry.dataset.state = skipped ? 'skipped' : response ? 'answered' : 'pending';
    systemMessageCard(entry, waiting || entry.dataset.state === 'pending' ? 'attention' : 'standard');
    entry.open = expanded.has(item.id);
    entry.addEventListener('toggle', () => {
      if (!entry.isConnected) return;
      if (entry.open) expanded.add(item.id);
      else expanded.delete(item.id);
    });
    const summary = make('summary');
    summary.dataset.confirmationControl = 'summary';
    const labels = make('div', 'confirmation-title');
    labels.append(make('b', '', item.title), make('small', '', requester.title));
    if (Number.isSafeInteger(item.createdAt) && item.createdAt > 0) {
      const date = new Date(item.createdAt);
      if (Number.isFinite(date.valueOf())) {
        const time = make('time', 'confirmation-created', t('confirmationRequestedAt', { time: formatTime(date) }));
        time.dateTime = date.toISOString();
        labels.append(time);
      }
    }
    summary.append(labels);
    if (waiting) summary.append(make('span', 'confirmation-awaiting', t('confirmationDeliveryPending')));
    else if (keepSettled) summary.append(make('span', 'confirmation-status',
      t(skipped ? 'confirmationSkipped' : response ? 'confirmationAnswered' : 'confirmationPending')));
    const body = make('div', 'confirmation-body');
    body.append(make('p', 'confirmation-message', item.message));
    const agent = button(t('confirmationOpenAgent'), 'plain', () => openAgent(requester, item));
    agent.dataset.confirmationControl = 'agent';
    agent.prepend(glyph('next'));
    const links = make('div', 'confirmation-links');
    links.append(agent);
    const task = taskAction?.(requester, item);
    if (task) links.append(task);
    body.append(links);
    if (response) {
      const answer = make('div', 'confirmation-answer');
      const attribution = response.via === 'kanban' ? t('confirmationAnsweredFromKanban')
        : t('confirmationAnsweredFrom', { agent: response.from.title });
      answer.append(make('b', '', attribution),
        make('p', 'confirmation-message', response.message));
      body.append(answer);
      if (waiting && update) {
        const retry = button(t('confirmationRetry'), 'secondary', () => submit(item.id, { retry: true }));
        retry.dataset.confirmationControl = 'retry';
        retry.disabled = busy;
        body.append(retry);
      }
    } else if (!skipped && update) {
      const form = make('form', 'confirmation-form');
      const input = make('textarea', 'scrollable');
      input.dataset.confirmationControl = 'answer';
      input.rows = 3;
      input.required = true;
      input.enterKeyHint = 'send';
      input.value = drafts.get(item.id) || '';
      input.placeholder = t('confirmationAnswerPlaceholder');
      const label = make('label', '', t('confirmationAnswer'));
      label.append(input);
      const send = make('button', 'primary', t('confirmationSend'));
      send.dataset.confirmationControl = 'send';
      send.type = 'submit';
      send.disabled = busy;
      bindTextareaEnter(input, () => { if (!send.disabled) form.requestSubmit(send); });
      input.addEventListener('input', () => drafts.set(item.id, input.value));
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (input.value.trim()) submit(item.id, { message: input.value.trim() });
      });
      const actions = sheetActions(send);
      actions.classList.add('confirmation-actions');
      if (canSkip?.()) {
        const skip = button(t('confirmationSkip'), 'plain confirmation-skip', () => submit(item.id, { skip: true }));
        skip.dataset.confirmationControl = 'skip';
        skip.disabled = busy;
        actions.append(skip);
      }
      if (item.taskId) label.append(make('small', 'sheet-note', t('confirmationApprovalHint')));
      form.append(label, actions);
      body.append(form);
    }
    entry.append(summary, body);
    return entry;
  }

  function paint() {
    if (!current?.length) {
      if (read && !current) {
        list.replaceChildren(readError
          ? activityStatus(readError.message, { retry: button(t('refresh'), 'secondary', () => load(undefined, true)) })
          : activityStatus(t('confirmationLoading'), { loading: true }));
      } else {
        list.replaceChildren(make('p', 'sheet-note', t(current ? 'confirmationNoPending' : 'confirmationLoading')));
      }
      return;
    }
    const view = current.map(itemRow);
    if (next) {
      const more = button(t('confirmationMore'), 'plain confirmation-more', () => load(next));
      more.disabled = busy;
      view.push(more);
    }
    list.replaceChildren(...view);
    reveal();
  }

  const visible = () => panel.isConnected && (!isCurrent || isCurrent());

  async function load(before, force = false) {
    if (busy || request || !visible()) return;
    const version = ++revision;
    const reading = request = new AbortController();
    if (force && readError) {
      readError = undefined;
      paint();
    }
    const accepts = () => revision === version && !reading.signal.aborted && visible();
    try {
      let page = await read(before, reading.signal);
      if (!accepts()) return;
      const existing = before ? current || [] : [];
      const seen = new Set(existing.map(({ id }) => id));
      const items = [...existing];
      const append = ({ items: incoming }) => {
        if (!Array.isArray(incoming)) throw new Error(t('requestFailed'));
        for (const item of incoming) {
          if (!seen.has(item.id)) items.push(item);
          seen.add(item.id);
        }
      };
      append(page);
      if (before) pageCount++;
      else {
        for (let index = 1; index < pageCount && page.next; index++) {
          page = await read(page.next, reading.signal);
          if (!accepts()) return;
          append(page);
        }
      }
      const unchanged = next === page.next && JSON.stringify(current) === JSON.stringify(items);
      current = items;
      next = page.next;
      const hadDenial = denied;
      denied = false;
      readError = undefined;
      report();
      if (!unchanged) paintKeepingFocus();
      if (hadDenial || !unchanged) changed?.();
    } catch (error) {
      if (!accepts()) return;
      if (error.status === 403) {
        denied = true;
        current = next = undefined;
        pageCount = 1;
        drafts.clear();
        expanded.clear();
        changed?.();
      }
      if (!current) {
        if (readError?.message === error.message) return;
        readError = error;
        report();
        paint();
      } else if (before) {
        report(error);
      }
    } finally {
      if (request === reading) request = undefined;
    }
  }

  function pause() {
    revision++;
    request?.abort();
    request = undefined;
    focusId = null;
  }

  async function submit(id, fields) {
    if (busy) return;
    busy = true;
    pause();
    const version = revision;
    report();
    const row = list.children[current.findIndex((entry) => entry.id === id)];
    const hadFocus = row?.contains(document.activeElement);
    for (const control of list.querySelectorAll('button.secondary, button.primary, .confirmation-more, .confirmation-skip')) {
      control.disabled = true;
    }
    let failed = false;
    try {
      const item = await update(id, fields);
      if (isCurrent && (revision !== version || !visible())) return;
      drafts.delete(id);
      if (keepSettled || item.resolution?.awaitingDelivery?.length) {
        expanded.add(id);
        current = current.map((entry) => entry.id === id
          ? { ...(entry.node !== undefined && { node: entry.node }), ...item } : entry);
      } else {
        expanded.delete(id);
        current = current.filter((entry) => entry.id !== id);
      }
    } catch (error) {
      if (isCurrent && (revision !== version || !visible())) return;
      failed = true;
      report(error);
    } finally {
      const active = document.activeElement;
      const restoreFocus = keepSettled && hadFocus && (row.contains(active) || active === document.body)
        && panel.closest('dialog[open]');
      busy = false;
      paint();
      if (visible()) changed?.();
      if (restoreFocus) {
        const updated = list.children[current.findIndex((entry) => entry.id === id)];
        const control = failed && updated?.querySelector('textarea, button.secondary');
        (control || updated?.querySelector('summary'))?.focus({ preventScroll: true });
      }
      if (read && visible()) load();
    }
  }

  function reveal() {
    if (!focusId || !panel.isConnected) return;
    const entry = [...list.children].find((row) => row.dataset.confirmationId === focusId);
    if (!entry) return;
    expanded.add(focusId);
    entry.open = true;
    entry.querySelector('summary').focus();
    focusId = null;
  }

  function paintKeepingFocus() {
    const active = document.activeElement;
    const row = list.contains(active) && active.closest('[data-confirmation-id]');
    const control = row && active.dataset.confirmationControl;
    const selection = active instanceof HTMLTextAreaElement
      ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
    paint();
    if (!control) return;
    const nextRow = [...list.children].find((entry) => entry.dataset.confirmationId === row.dataset.confirmationId);
    const nextControl = nextRow?.querySelector('[data-confirmation-control="' + control + '"]');
    (nextControl || nextRow?.querySelector('summary'))?.focus({ preventScroll: true });
    if (selection && nextControl instanceof HTMLTextAreaElement) nextControl.setSelectionRange(...selection);
  }

  function replaceItems(items) {
    if (!keepSettled || busy || JSON.stringify(items) === JSON.stringify(current)) return;
    current = items;
    paintKeepingFocus();
  }

  paint();
  return {
    panel,
    get pendingCount() { return denied ? 0 : next ? undefined : current?.length; },
    get updating() { return busy; },
    get version() { return revision; },
    replaceItems,
    focus(id) { focusId = id; reveal(); },
    pause,
    refresh(reopen = false) { if (read) load(undefined, reopen); },
  };
}
