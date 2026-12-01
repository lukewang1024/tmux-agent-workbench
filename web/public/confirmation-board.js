import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function confirmationBoard({ t, read, update, openAgent }) {
  const panel = make('div', 'confirmation-board');
  const tabs = make('div', 'confirmation-tabs');
  const list = make('div', 'confirmation-list');
  const alert = make('p', 'message-error');
  alert.hidden = true;
  alert.setAttribute('role', 'status');
  const drafts = new Map();
  const expanded = new Set();
  let resolved = false;
  let current;
  let next;
  let revision = 0;
  let busy = false;
  let reading = false;
  let pageCount = 1;
  const pendingButton = button(t('confirmationPending'), 'secondary', () => switchTab(false));
  const resolvedButton = button(t('confirmationResolved'), 'secondary', () => switchTab(true));
  tabs.append(pendingButton, resolvedButton);
  panel.append(tabs, alert, list);

  function report(error) {
    alert.textContent = error?.message || '';
    alert.hidden = !error;
  }

  function switchTab(showResolved) {
    if (showResolved === resolved || busy) return;
    resolved = showResolved;
    current = undefined;
    next = undefined;
    pageCount = 1;
    reading = false;
    report();
    paint();
    load();
  }

  function itemRow(item) {
    const [requester] = item.participants;
    const response = item.resolution;
    const waiting = response?.awaitingDelivery?.length > 0;
    const entry = make('details', 'confirmation-item');
    entry.open = expanded.has(item.id);
    entry.addEventListener('toggle', () => {
      if (!entry.isConnected) return;
      if (entry.open) expanded.add(item.id);
      else expanded.delete(item.id);
    });
    const summary = make('summary');
    const labels = make('div', 'confirmation-title');
    labels.append(make('b', '', item.title), make('small', '', requester.title));
    summary.append(labels);
    if (waiting) summary.append(make('span', 'confirmation-awaiting', t('confirmationDeliveryPending')));
    const body = make('div', 'confirmation-body');
    body.append(make('p', 'confirmation-message', item.message));
    const agent = button(t('confirmationOpenAgent'), 'plain', () => openAgent(requester));
    agent.prepend(glyph('next'));
    body.append(agent);
    if (response) {
      const answer = make('div', 'confirmation-answer');
      answer.append(make('b', '', t('confirmationAnsweredFrom', { agent: response.from.title })),
        make('p', 'confirmation-message', response.message));
      body.append(answer);
      if (waiting && update) {
        const retry = button(t('confirmationRetry'), 'secondary', () => submit(item.id, { retry: true }));
        retry.disabled = busy;
        body.append(retry);
      }
    } else if (update) {
      const form = make('form', 'confirmation-form');
      const input = make('textarea', 'scrollable');
      input.rows = 3;
      input.required = true;
      input.value = drafts.get(item.id) || '';
      input.placeholder = t('confirmationAnswerPlaceholder');
      const label = make('label', '', t('confirmationAnswer'));
      label.append(input);
      const send = make('button', 'primary', t('confirmationSend'));
      send.type = 'submit';
      send.disabled = busy;
      input.addEventListener('input', () => drafts.set(item.id, input.value));
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (input.value.trim()) submit(item.id, { message: input.value.trim() });
      });
      form.append(label, send);
      body.append(form);
    }
    entry.append(summary, body);
    return entry;
  }

  function paint() {
    pendingButton.setAttribute('aria-pressed', String(!resolved));
    resolvedButton.setAttribute('aria-pressed', String(resolved));
    if (!current?.length) {
      const key = current ? resolved ? 'confirmationNoResolved' : 'confirmationNoPending' : 'confirmationLoading';
      list.replaceChildren(make('p', 'sheet-note', t(key)));
      return;
    }
    const view = current.map(itemRow);
    if (next) {
      const more = button(t('confirmationMore'), 'secondary', () => load(next));
      more.disabled = busy;
      view.push(more);
    }
    list.replaceChildren(...view);
  }

  async function load(before) {
    const version = ++revision;
    reading = true;
    try {
      let page = await read({ resolved, before });
      if (revision !== version || !panel.isConnected) return;
      const existing = before ? current || [] : [];
      const seen = new Set(existing.map(({ id }) => id));
      const items = [...existing];
      const append = ({ items: incoming }) => {
        for (const item of incoming) {
          if (!seen.has(item.id)) items.push(item);
          seen.add(item.id);
        }
      };
      append(page);
      if (before) pageCount++;
      else {
        for (let index = 1; index < pageCount && page.next; index++) {
          page = await read({ resolved, before: page.next });
          if (revision !== version || !panel.isConnected) return;
          append(page);
        }
      }
      const unchanged = next === page.next && JSON.stringify(current) === JSON.stringify(items);
      current = items;
      next = page.next;
      if (!unchanged) paint();
    } catch (error) {
      if (revision === version && panel.isConnected) {
        if (!current) { current = []; paint(); }
        report(error);
      }
    } finally {
      if (revision === version) reading = false;
    }
  }

  async function submit(id, fields) {
    if (busy) return;
    busy = true;
    revision++;
    reading = false;
    report();
    paint();
    try {
      const item = await update(id, fields);
      drafts.delete(id);
      expanded.add(id);
      resolved = !item.resolution?.awaitingDelivery?.length;
      current = undefined;
      next = undefined;
      pageCount = 1;
      paint();
    } catch (error) {
      report(error);
    } finally {
      busy = false;
      if (panel.isConnected) {
        paint();
        load();
      }
    }
  }

  paint();
  return { panel, refresh: () => { if (panel.isConnected && !busy && !reading) load(); } };
}
