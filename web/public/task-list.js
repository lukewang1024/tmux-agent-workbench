import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { taskHref, taskStateLabel, taskStates } from './kanban-board.js?v=WORKBENCH_CACHE_VERSION';
import { mountPinOrder, placePin } from './pin-order.js?v=WORKBENCH_CACHE_VERSION';

export const taskSortOptions = {
  'number-asc': { label: 'taskNumberAscending', icon: 'sort-asc' },
  'number-desc': { label: 'taskNumberDescending', icon: 'sort-desc' },
  priority: { label: 'taskStatusPriority', icon: 'priority-sort' },
};

const defaultSort = 'number-desc';

export function mountTaskList(root, { t, read, writePin, movePin, openTask, onError, onFilterChange, onSortChange }) {
  const excluded = new Set();
  const pending = new Set();
  let rows;
  let sort = defaultSort;
  let selected;
  let editable;
  let request;
  let pendingOrder;
  let generation = 0;
  const pinOrder = mountPinOrder(root, {
    onCancel: render,
    async onMove(row, neighbor, before) {
      if (pendingOrder) {
        render();
        return;
      }
      const account = generation;
      const edit = { source: row.dataset.pinKey, target: neighbor.dataset.pinKey, before };
      pendingOrder = edit;
      render();
      try {
        await movePin(edit);
      } catch (error) {
        if (account === generation) onError(error.message);
      } finally {
        if (account === generation) {
          await refresh(true);
          if (account === generation) {
            pendingOrder = null;
            render();
          }
        }
      }
    },
  });
  function taskRow(task, reorderable = false) {
    const row = make('div', 'record-row task-row');
    row.dataset.task = task.id;
    const open = make('a', 'task-row-open');
    open.href = taskHref(task.id);
    if (String(task.id) === selected) open.setAttribute('aria-current', 'true');
    const icon = make('span', 'agent-tag');
    icon.append(glyph('select'));
    const title = make('span', 'record-copy');
    const state = taskStateLabel(t, task.state);
    title.append(make('b', '', task.title), make('span', 'agent-meta', '#' + task.id + ' · ' + state));
    open.append(icon, title);
    open.addEventListener('click', (event) => {
      if (event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      openTask(task);
    });
    row.dataset.taskState = task.state;
    const primary = make('div', 'record-title-group');
    primary.append(open);
    const actions = make('div', 'record-actions');
    if (reorderable) {
      row.dataset.pinKey = String(task.id);
      const grip = make('button', 'row-action pin-grip');
      grip.type = 'button';
      grip.setAttribute('aria-label', t('reorderPinnedTask', { task: task.title }));
      grip.setAttribute('aria-description', t('reorderPinnedTaskKeys'));
      grip.append(glyph('grip'));
      actions.append(grip);
    }
    const status = make('span', 'record-state');
    status.setAttribute('aria-hidden', 'true');
    status.append(make('span', 'state-dot'));
    actions.append(status);
    row.append(primary, actions);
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
      actions.append(pin);
    }
    return row;
  }

  function filterEntries() {
    const counts = new Map(taskStates.map((state) => [state, 0]));
    for (const task of rows || []) counts.set(task.state, (counts.get(task.state) || 0) + 1);
    return taskStates.map((state) => ({
      state, name: taskStateLabel(t, state), count: counts.get(state),
      color: 'var(--task-' + state + ')', enabled: !excluded.has(state),
    }));
  }

  function render() {
    onFilterChange();
    if (!rows || pinOrder.active) return;
    const focused = document.activeElement;
    const focusedRow = focused?.closest('.task-row');
    const visible = rows.filter(({ state }) => !excluded.has(state));
    const pins = visible.filter((task) => task.pinned);
    const pinned = pendingOrder ? placePin(pins, pendingOrder, (task) => String(task.id)) : pins;
    const regular = visible.filter((task) => !task.pinned);
    const content = [];
    if (pinned.length) {
      const group = make('section', 'pinned-records task-pinned');
      group.append(make('h2', 'subheading', t('pinned')),
        ...pinned.map((task) => taskRow(task, editable && pinned.length > 1)));
      content.push(group);
    }
    content.push(...regular.map((task) => taskRow(task)));
    if (!content.length) content.push(make('p', 'empty', t(rows.length ? 'taskFilteredEmpty' : 'kanbanEmpty')));
    root.replaceChildren(...content);
    if (focusedRow) {
      const selector = focused.matches('.pin-grip') ? '.pin-grip'
        : focused.matches('.task-row-pin') ? '.task-row-pin' : '.task-row-open';
      root.querySelector('[data-task="' + CSS.escape(focusedRow.dataset.task) + '"] ' + selector)?.focus({ preventScroll: true });
    }
  }

  function refresh(force = false) {
    if (request && !force) return;
    if (!rows && !request) root.replaceChildren(make('p', 'empty', t('kanbanLoading')));
    const operation = read();
    request = operation;
    return operation.then(({ tasks, sort: savedSort }) => {
      if (request !== operation) return;
      if (!Array.isArray(tasks)) throw new Error(t('tasksError'));
      const nextSort = Object.hasOwn(taskSortOptions, savedSort) ? savedSort : defaultSort;
      if (sort !== nextSort) {
        sort = nextSort;
        onSortChange();
      }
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
    get sort() { return sort; },
    filterEntries,
    refresh,
    toggleState(state) {
      if (!excluded.delete(state)) excluded.add(state);
      render();
    },
    show(id, canEdit) {
      if (selected === id && editable === canEdit) return;
      selected = id;
      editable = canEdit;
      render();
    },
    reset() {
      request = null;
      generation++;
      rows = undefined;
      sort = defaultSort;
      pendingOrder = null;
      pending.clear();
      excluded.clear();
      root.replaceChildren();
    },
  };
}
