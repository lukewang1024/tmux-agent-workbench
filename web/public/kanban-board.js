import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const states = ['backlog', 'todo', 'in-progress', 'blocked', 'review', 'done'];

export function kanbanAssignee(agents, owner, executor) {
  if (!owner?.direction || (executor && !executor.thread)) return null;
  const matches = agents.filter((agent) => agent.direction === owner.direction && agent.pane?.key
    && !agent.exited && !agent.stale && (executor
      ? agent.thread === executor.thread || agent.threadAlias === executor.thread
      : agent.expert));
  return matches.length === 1 ? matches[0] : null;
}

function assignees(task, t, openAssignee) {
  if (!task.owner) return null;
  function link(label, key, executor) {
    const action = button(label, 'kanban-assignee report-author-link', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openAssignee(task.owner, executor);
    });
    action.setAttribute('aria-label', t(key, { name: label }));
    return action;
  }
  const row = make('span', 'kanban-owner');
  row.append(link(task.owner.name, 'kanbanOpenOwner'));
  if (task.executor) row.append(document.createTextNode(' / '), link(task.executor.title, 'kanbanOpenExecutor', task.executor));
  return row;
}

export function kanbanTaskDetails(id, { t, readTask, openAssignee }, standalone = false) {
  const panel = make('div', standalone ? 'kanban-task-details' : 'kanban-card-body');
  const label = (state) => t('kanbanState_' + state);
  async function open() {
    panel.replaceChildren(make('p', 'sheet-note', t('kanbanLoading')));
    try {
      const item = await readTask(id);
      panel.replaceChildren();
      if (standalone) {
        panel.append(make('p', 'sheet-note', label(item.state)));
        const links = assignees(item, t, openAssignee);
        if (links) panel.append(links);
      }
      panel.append(make('p', 'kanban-description', item.description));
      if (item.history?.length) {
        const history = make('ul', 'kanban-history');
        for (const entry of item.history) {
          const row = make('li');
          row.append(make('b', '', label(entry.state)), make('span', '', entry.actor));
          if (entry.note) row.append(make('p', '', entry.note));
          history.append(row);
        }
        panel.append(make('h4', '', t('kanbanHistory')), history);
      }
    } catch {
      panel.replaceChildren(make('p', 'sheet-note', t('kanbanTaskError')),
        button(t('refresh'), 'secondary', open));
    }
  }
  return { panel, open };
}

export function kanbanBoard({ t, readPage, readTask, openAssignee }) {
  const panel = make('div', 'kanban-board');
  const toolbar = make('div', 'kanban-toolbar');
  const filter = make('select');
  filter.setAttribute('aria-label', t('kanbanStatus'));
  const label = (state) => t('kanbanState_' + state);
  for (const [value, text] of [['', t('kanbanAll')], ...states.map((state) => [state, label(state)])]) {
    const option = make('option', '', text);
    option.value = value;
    filter.append(option);
  }
  const refresh = button(t('refresh'), 'secondary', () => reset());
  const columns = make('div', 'kanban-columns');
  columns.tabIndex = 0;
  columns.setAttribute('role', 'region');
  columns.setAttribute('aria-label', t('kanban'));
  const feedback = make('p', 'sheet-note');
  feedback.setAttribute('role', 'status');
  const more = button(t('kanbanMore'), 'secondary', () => load(next));
  const footer = make('div', 'kanban-footer');
  footer.append(feedback, more);
  toolbar.append(make('span', 'kanban-scope', t('kanbanLocal')), filter, refresh);
  panel.append(toolbar, columns, footer);

  const lists = new Map();
  let generation = 0;
  let next;

  function card(task) {
    const details = make('details', 'kanban-card');
    const summary = make('summary');
    const heading = make('span', 'kanban-card-title');
    heading.append(make('small', '', '#' + task.id), make('b', '', task.title));
    summary.append(heading, glyph('down'));
    const links = assignees(task, t, openAssignee);
    if (links) summary.append(links);
    const body = kanbanTaskDetails(task.id, { t, readTask, openAssignee });
    details.append(summary, body.panel);
    details.addEventListener('toggle', () => {
      if (details.open && !body.panel.hasChildNodes()) body.open();
    });
    return details;
  }

  async function load(before) {
    const request = generation;
    more.hidden = true;
    feedback.textContent = t('kanbanLoading');
    try {
      const { tasks, next: cursor } = await readPage({ state: filter.value, before });
      if (generation !== request || !panel.isConnected) return;
      for (const task of tasks) lists.get(task.state)?.append(card(task));
      columns.dataset.loaded = 'true';
      feedback.textContent = '';
      next = cursor;
      more.textContent = t('kanbanMore');
      more.hidden = !next;
    } catch {
      if (generation !== request || !panel.isConnected) return;
      feedback.textContent = t('kanbanError');
      next = before;
      more.textContent = t('refresh');
      more.hidden = false;
    }
  }

  function reset() {
    generation += 1;
    next = undefined;
    lists.clear();
    delete columns.dataset.loaded;
    columns.replaceChildren();
    columns.scrollLeft = 0;
    for (const state of filter.value ? [filter.value] : states) {
      const lane = make('section', 'kanban-lane');
      lane.dataset.state = state;
      const items = make('div', 'kanban-cards');
      lane.append(make('h3', '', label(state)), items, make('p', 'kanban-empty', t('kanbanEmpty')));
      lists.set(state, items);
      columns.append(lane);
    }
    load();
  }

  filter.addEventListener('change', reset);
  return { panel, open: reset };
}
