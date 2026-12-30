import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { taskDeliveryPending, taskHref, taskStateLabel, taskStates } from './kanban-board.js?v=WORKBENCH_CACHE_VERSION';
import { mountPinOrder, placePin } from './pin-order.js?v=WORKBENCH_CACHE_VERSION';
import { preserveRecordListFocus, recordListItem } from './record-list-item.js?v=WORKBENCH_CACHE_VERSION';
import { matchesSelection } from './state-filters.js?v=WORKBENCH_CACHE_VERSION';

export const taskSortOptions = {
  'number-asc': { label: 'taskNumberAscending', icon: 'sort-asc' },
  'number-desc': { label: 'taskNumberDescending', icon: 'sort-desc' },
  priority: { label: 'taskStatusPriority', icon: 'priority-sort' },
};

const defaultSort = 'number-desc';

export function mountTaskList(root, {
  t, read, writePin, movePin, openPinMenu, openTask, mountMenu, dismissMenu, focusFallback, onTasks, onError, onFilterChange, onSortChange,
  includesTask, selectedStates,
}) {
  const pinnedList = root.querySelector('.pinned-list');
  const regularList = root.querySelector('.list-rows');
  const pending = new Set();
  let rows;
  let sort = defaultSort;
  let selected;
  let editable;
  let request;
  let pendingOrder;
  let generation = 0;
  const pinOrder = mountPinOrder(root, {
    onMenu: openPinMenu,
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
        if (account === generation) await refresh(true, { renderRows: false });
      } catch (error) {
        if (account === generation) {
          onError(error.message);
          void refresh(true);
        }
      } finally {
        if (account === generation) {
          pendingOrder = null;
          render();
        }
      }
    },
  });
  async function togglePin(task) {
    if (pending.has(task.id)) return;
    const account = generation;
    pending.add(task.id);
    try {
      const { pinned } = await writePin(task.id, !task.pinned);
      if (account !== generation) return;
      const entry = rows?.find((item) => item.id === task.id);
      if (entry) entry.pinned = pinned;
      render();
      await refresh(true);
    } catch (error) {
      if (account === generation) onError(error.message);
    } finally {
      if (account === generation) pending.delete(task.id);
    }
  }

  function taskRow(task, reorderable = false) {
    const icon = make('span', 'agent-tag');
    icon.append(glyph('select'));
    const row = recordListItem({
      className: 'task-row',
      openClass: 'task-row-open',
      title: task.title,
      subtitle: ['#' + task.id, taskStateLabel(t, task.state),
        taskDeliveryPending(task) && t('kanbanNoticePending')].filter(Boolean).join(' · '),
      icon,
      href: taskHref(task.id),
      open: () => openTask(task),
      current: String(task.id) === selected,
      focusId: 'task/' + task.id,
      state: { color: 'var(--task-' + task.state + ')' },
      grip: reorderable && {
        label: t('reorderPinnedTask', { task: task.title }),
        description: t('reorderPinnedTaskKeys'),
      },
      menu: editable && ((row, actions) => mountMenu(row, actions, task, () => togglePin(task))),
    });
    row.dataset.task = task.id;
    if (reorderable) {
      row.dataset.pinKey = String(task.id);
      pinOrder.bindGrip(row.querySelector('.pin-grip'));
    }
    return row;
  }

  function filterEntries() {
    const counts = new Map(taskStates.map((state) => [state, 0]));
    for (const task of rows || []) {
      if (includesTask(task)) counts.set(task.state, (counts.get(task.state) || 0) + 1);
    }
    return taskStates.map((state) => ({
      state, name: taskStateLabel(t, state), count: counts.get(state),
      color: 'var(--task-' + state + ')', selected: selectedStates.has(state),
    }));
  }

  function render() {
    onFilterChange();
    if (!rows || pinOrder.active) return;
    pinOrder.cancel();
    const pinnedScroll = pinnedList.scrollTop;
    const restoreFocus = preserveRecordListFocus(root, dismissMenu, focusFallback);
    const visible = rows.filter((task) => includesTask(task) && matchesSelection(selectedStates, task.state));
    const pins = visible.filter((task) => task.pinned);
    const pinned = pendingOrder ? placePin(pins, pendingOrder, (task) => String(task.id)) : pins;
    const regular = visible.filter((task) => !task.pinned);
    pinnedList.hidden = !pinned.length;
    if (pinned.length) {
      const group = make('section', 'pinned-records task-pinned');
      group.append(make('h2', 'subheading', t('pinned')),
        ...pinned.map((task) => taskRow(task, editable && pinned.length > 1)));
      pinnedList.replaceChildren(group);
    } else pinnedList.replaceChildren();
    const content = regular.map((task) => taskRow(task));
    if (!pinned.length && !content.length) {
      content.push(make('p', 'empty', t(rows.length || selectedStates.size ? 'taskFilteredEmpty' : 'kanbanEmpty')));
    }
    regularList.replaceChildren(...content);
    pinnedList.scrollTop = pinnedScroll;
    restoreFocus();
  }

  function refresh(force = false, { renderRows = true } = {}) {
    if (request && !force) return;
    if (!rows && !request) regularList.replaceChildren(make('p', 'empty', t('kanbanLoading')));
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
      if (renderRows) render();
      onTasks?.(tasks);
    }).catch(() => {
      if (request === operation && !rows) {
        regularList.replaceChildren(make('p', 'empty', t('tasksError')), button(t('refresh'), 'secondary task-retry', () => refresh(true)));
      }
    }).finally(() => { if (request === operation) request = null; });
  }

  return {
    get sort() { return sort; },
    filterEntries,
    refresh,
    render,
    cancelPinOrder: pinOrder.cancel,
    show(id, canEdit) {
      if (selected === id && editable === canEdit) return;
      pinOrder.cancel();
      selected = id;
      editable = canEdit;
      render();
    },
    reset() {
      pinOrder.cancel();
      request = null;
      generation++;
      rows = undefined;
      sort = defaultSort;
      pendingOrder = null;
      pending.clear();
      pinnedList.hidden = true;
      pinnedList.replaceChildren();
      regularList.replaceChildren();
    },
  };
}
