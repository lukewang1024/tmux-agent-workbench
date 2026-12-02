import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { taskHref, taskStateLabel, taskStates } from './kanban-board.js?v=WORKBENCH_CACHE_VERSION';
import { mountStateFilters } from './state-filters.js?v=WORKBENCH_CACHE_VERSION';

export function mountTaskList(root, filterSlot, { t, read, writePin, openTask, onError }) {
  const excluded = new Set();
  const pending = new Set();
  let rows;
  let selected;
  let editable;
  let request;
  let generation = 0;
  const stateFilter = mountStateFilters(filterSlot, {
    states: taskStates,
    names: Object.fromEntries(taskStates.map((state) => [state, taskStateLabel(t, state)])),
    onToggle(state) {
      if (!excluded.delete(state)) excluded.add(state);
      render();
    },
  });

  function taskRow(task) {
    const row = make('div', 'task-row');
    row.dataset.task = task.id;
    const open = make('a', 'task-row-open');
    open.href = taskHref(task.id);
    open.setAttribute('aria-current', String(String(task.id) === selected));
    const dot = make('span', 'state-dot');
    dot.setAttribute('aria-hidden', 'true');
    const title = make('div', 'task-row-title');
    title.append(make('strong', '', task.title),
      make('small', '', '#' + task.id + ' · ' + taskStateLabel(t, task.state)));
    open.append(dot, title);
    open.addEventListener('click', (event) => {
      if (event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      openTask(task);
    });
    row.dataset.taskState = task.state;
    row.append(open);
    if (editable) {
      const pin = button('', 'row-action task-row-pin', async () => {
        if (pending.has(task.id)) return;
        const account = generation;
        pending.add(task.id);
        pin.setAttribute('aria-busy', 'true');
        try {
          const { pinned } = await writePin(task.id, !task.pinned);
          if (account !== generation) return;
          const entry = rows?.find((item) => item.id === task.id);
          if (entry) entry.pinned = pinned;
          render();
          refresh(true);
        } catch (error) {
          if (account === generation) onError(error.message);
        } finally {
          if (account === generation) pending.delete(task.id);
          pin.removeAttribute('aria-busy');
        }
      });
      pin.append(glyph('pin'));
      const label = t(task.pinned ? 'unpinTask' : 'pinTask', { id: task.id });
      pin.setAttribute('aria-label', label);
      pin.setAttribute('aria-pressed', String(Boolean(task.pinned)));
      pin.dataset.tooltip = label;
      row.append(pin);
    }
    return row;
  }

  function render() {
    const counts = new Map(taskStates.map((state) => [state, 0]));
    for (const task of rows || []) counts.set(task.state, (counts.get(task.state) || 0) + 1);
    stateFilter.render(taskStates.map((state) => ({
      state, count: counts.get(state), color: 'var(--task-' + state + ')', enabled: !excluded.has(state),
    })));
    if (!rows) return;
    const focused = document.activeElement;
    const focusedRow = focused?.closest('.task-row');
    const visible = rows.filter(({ state }) => !excluded.has(state));
    const pinned = visible.filter((task) => task.pinned);
    const regular = visible.filter((task) => !task.pinned);
    const content = [];
    if (pinned.length) {
      const group = make('section', 'task-pinned');
      group.append(make('h2', 'subheading', t('pinned')), ...pinned.map(taskRow));
      content.push(group);
    }
    content.push(...regular.map(taskRow));
    if (!content.length) content.push(make('p', 'empty', t(rows.length ? 'taskFilteredEmpty' : 'kanbanEmpty')));
    root.replaceChildren(...content);
    if (focusedRow) {
      const selector = focused.matches('.task-row-pin') ? '.task-row-pin' : '.task-row-open';
      root.querySelector('[data-task="' + CSS.escape(focusedRow.dataset.task) + '"] ' + selector)?.focus({ preventScroll: true });
    }
  }

  function refresh(force = false) {
    if (request && !force) return;
    if (!rows && !request) root.replaceChildren(make('p', 'empty', t('kanbanLoading')));
    const operation = read();
    request = operation;
    operation.then(({ tasks }) => {
      if (request !== operation) return;
      if (!Array.isArray(tasks)) throw new Error(t('tasksError'));
      if (JSON.stringify(tasks) === JSON.stringify(rows)) return;
      rows = tasks;
      render();
    }).catch(() => {
      if (request === operation && !rows) {
        root.replaceChildren(make('p', 'empty', t('tasksError')), button(t('refresh'), 'secondary task-retry', () => refresh(true)));
      }
    }).finally(() => { if (request === operation) request = null; });
  }

  return {
    closeFilters: stateFilter.close,
    refresh,
    show(id, canEdit) {
      stateFilter.setVisible(true);
      if (selected === id && editable === canEdit) return;
      selected = id;
      editable = canEdit;
      render();
    },
    reset() {
      request = null;
      generation++;
      rows = undefined;
      pending.clear();
      excluded.clear();
      root.replaceChildren();
      stateFilter.close();
    },
  };
}
