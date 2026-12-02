import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { taskInMachine } from './kanban-board.js?v=WORKBENCH_CACHE_VERSION';
import { primaryShortcut } from './shortcuts.js?v=WORKBENCH_CACHE_VERSION';

const normalize = (text) => text.normalize('NFKC').toLowerCase();

function searchIndex(machines) {
  const entries = new Map();
  for (const machine of machines) {
    const workerNames = new Map((machine.sidebar?.agentRows || [])
      .filter(({ worker }) => worker?.name).map(({ id, worker }) => [id, worker.direction ? worker.title : worker.name]));
    for (const [route, records] of [
      ['agents', [...(machine.pinnedAgents || []), ...(machine.agents || [])]],
      ['sessions', machine.sessions || []],
    ]) {
      for (const { id, title, kind, pane, worker } of records) {
        const name = route === 'agents' ? workerNames.get(id) || worker?.title || title : title;
        if (!name) continue;
        const key = JSON.stringify([route, machine.id, id, pane?.key]);
        entries.set(key, { key, id, route, kind, name, node: machine.id, machine: machine.name,
          pane: pane?.key, searchable: normalize(name) });
      }
    }
  }
  return [...entries.values()];
}

const categories = { commands: 'searchCommands', agents: 'agents', sessions: 'sessions', kanban: 'searchTasks' };

export function mountWorkspaceSearch(dialog, trigger, {
  t, language, canOpen, beforeOpen, commands, machines, canSearchTasks, taskScope, readTasks, openRecord, mark,
}) {
  const sheet = mountSheet(dialog);
  const input = dialog.querySelector('input');
  const list = dialog.querySelector('[role="listbox"]');
  const status = dialog.querySelector('[role="status"]');
  const clearButton = dialog.querySelector('#search-clear');
  const collator = new Intl.Collator(language, { sensitivity: 'base', numeric: true });
  const shortcut = primaryShortcut('k');
  trigger.dataset.tooltip = t('searchWorkspace') + ' · ' + shortcut.label;
  trigger.setAttribute('aria-keyshortcuts', shortcut.aria);
  let entries = [];
  let tasks = [];
  let loadedTaskScope;
  let taskRequest;
  let taskError = false;
  let results = [];
  let options = [];
  let selected = -1;

  function select(index, scroll = false) {
    const previous = options[selected];
    previous?.setAttribute('aria-selected', 'false');
    selected = index;
    const current = options[index];
    if (current) {
      current.setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', current.id);
      if (scroll) current.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  }

  function activate(entry) {
    if (!canOpen() || !entry || (entry.available && !entry.available())) return;
    sheet.close();
    if (entry.run) entry.run();
    else openRecord(entry);
  }

  function render(reset = false) {
    clearButton.hidden = !input.value;
    const query = normalize(input.value.trim());
    const words = query ? query.split(/\s+/) : [];
    const previous = reset ? undefined : results[selected]?.key;
    const idQuery = /^#?(\d+)$/.exec(query)?.[1];
    const exactTask = idQuery && tasks.some(({ id }) => String(id) === idQuery);
    const order = exactTask ? ['kanban', 'agents', 'sessions'] : Object.keys(categories);
    const score = (entry) => entry.route === 'kanban' && exactTask && String(entry.id) === idQuery ? -1
      : entry.searchable === query ? 0 : entry.searchable.startsWith(query) ? 1 : 2;
    const actions = commands.filter(({ available }) => available()).map((command) => {
      const name = typeof command.label === 'function' ? command.label() : t(command.label);
      return { ...command, name, route: 'commands', searchable: normalize(name) };
    });
    const matching = [...actions, ...entries, ...(query ? tasks : [])].filter((entry) =>
      words.every((word) => entry.searchable.includes(word)
        || (entry.route === 'kanban' && word.replace(/^#/, '') === String(entry.id))));
    results = [];
    options = [];
    const groups = [];
    for (const route of order) {
      const matches = matching.filter((entry) => entry.route === route)
        .sort((one, two) => score(one) - score(two)
          || collator.compare(one.name, two.name)
          || (route === 'kanban' ? two.id - one.id : collator.compare(one.machine, two.machine)));
      if (!matches.length) continue;
      const group = make('div', 'search-result-group');
      const heading = make('div', 'search-group-heading', t(categories[route]));
      heading.id = 'workspace-search-group-' + route;
      group.setAttribute('role', 'group');
      group.setAttribute('aria-labelledby', heading.id);
      group.append(heading);
      for (const entry of matches) {
        const row = button('', 'search-result', () => activate(entry));
        row.id = 'workspace-search-result-' + results.length;
        row.tabIndex = -1;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', 'false');
        const copy = make('span', 'row-copy');
        const meta = route === 'kanban'
          ? ['#' + entry.id, entry.state && t('kanbanState_' + entry.state)].filter(Boolean).join(' · ')
          : entry.machine;
        copy.append(make('b', '', entry.name));
        if (meta) copy.append(make('small', '', meta));
        row.append(entry.icon ? glyph(entry.icon) : mark(entry), copy, glyph('next'));
        options.push(row);
        results.push(entry);
        group.append(row);
      }
      groups.push(group);
    }
    list.replaceChildren(...groups);
    list.hidden = !results.length;
    const notice = query && taskRequest ? 'kanbanLoading'
      : query && taskError ? 'searchTasksUnavailable'
      : !results.length ? (query ? 'noSearchResults' : placeholder()) : '';
    status.hidden = !notice;
    status.textContent = notice ? t(notice) : '';
    input.setAttribute('aria-expanded', String(Boolean(results.length)));
    selected = -1;
    select(results.length ? Math.max(0, results.findIndex(({ key }) => key === previous)) : -1);
    if (reset) list.scrollTop = 0;
  }

  async function loadTasks(scope) {
    const request = Symbol();
    taskRequest = request;
    try {
      const { tasks: cards } = await readTasks(scope);
      if (request !== taskRequest || !sheet.isOpen) return;
      tasks = cards.filter((card) => taskInMachine(card, scope)).map(({ id, title, state }) => ({
        id, name: title, state, key: 'task-' + id, route: 'kanban', searchable: normalize(title),
      }));
    } catch {
      if (request !== taskRequest || !sheet.isOpen) return;
      taskError = true;
    }
    taskRequest = undefined;
    const id = /^#?(\d+)$/.exec(normalize(input.value.trim()))?.[1];
    render(Boolean(id && tasks.some((task) => String(task.id) === id)));
  }

  function updateTaskScope() {
    const scope = canSearchTasks() ? taskScope() : null;
    if (scope === loadedTaskScope) return;
    loadedTaskScope = scope;
    tasks = [];
    taskRequest = undefined;
    taskError = false;
    if (scope !== null) loadTasks(scope);
  }

  const placeholder = () => canSearchTasks() ? 'searchAllWithCommands' : 'searchRecordsWithCommands';

  function open() {
    if (!canOpen()) return;
    if (sheet.isOpen) { input.focus({ preventScroll: true }); return; }
    beforeOpen();
    clear();
    entries = searchIndex(machines());
    input.placeholder = t(placeholder());
    input.setAttribute('aria-label', input.placeholder);
    sheet.open({ trigger });
    updateTaskScope();
    render(true);
  }

  trigger.addEventListener('click', open);
  clearButton.addEventListener('pointerdown', (event) => {
    if (document.activeElement === input) event.preventDefault();
  });
  clearButton.addEventListener('click', () => {
    input.value = '';
    input.focus({ preventScroll: true });
    render(true);
  });
  input.addEventListener('input', () => render(true));
  list.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.target.closest('.search-result')) event.preventDefault();
  });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      sheet.close();
      return;
    }
    if (!results.length) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      activate(results[selected]);
    } else if (['ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault();
      const step = event.key === 'ArrowUp' ? -1 : 1;
      select((selected + step + results.length) % results.length, true);
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || !shortcut.matches(event) || !canOpen()) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) open();
  }, true);
  function clear() {
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    input.value = '';
    clearButton.hidden = true;
    list.replaceChildren();
    results = [];
    options = [];
    tasks = [];
    loadedTaskScope = undefined;
    taskRequest = undefined;
    taskError = false;
    selected = -1;
    status.textContent = '';
  }
  dialog.addEventListener('close', () => { if (!sheet.isOpen) clear(); });

  return {
    get isOpen() { return sheet.isOpen; },
    close: sheet.close,
    reset() {
      sheet.close();
      entries = [];
      clear();
    },
    update() {
      if (!sheet.isOpen) return;
      entries = searchIndex(machines());
      updateTaskScope();
      render();
    },
  };
}
