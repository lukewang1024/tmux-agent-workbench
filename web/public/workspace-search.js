import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { primaryShortcut } from './shortcuts.js?v=WORKBENCH_CACHE_VERSION';

const normalize = (text) => text.normalize('NFKC').toLowerCase();

function searchIndex(machines) {
  const entries = new Map();
  for (const machine of machines) {
    const workerNames = new Map((machine.sidebar?.agentRows || [])
      .filter(({ worker }) => worker?.name).map(({ id, worker }) => [id, worker.name]));
    for (const [route, records] of [
      ['agents', [...(machine.pinnedAgents || []), ...(machine.agents || [])]],
      ['sessions', machine.sessions || []],
    ]) {
      for (const { id, title, kind, pane } of records) {
        const name = route === 'agents' ? workerNames.get(id) || title : title;
        if (!name) continue;
        const key = JSON.stringify([route, machine.id, id, pane?.key]);
        entries.set(key, { key, id, route, kind, name, node: machine.id, machine: machine.name,
          pane: pane?.key, searchable: normalize(name) });
      }
    }
  }
  return [...entries.values()];
}

export function mountWorkspaceSearch(dialog, trigger, { t, language, mobile, canOpen, beforeOpen, openRecord, mark }) {
  const sheet = mountSheet(dialog);
  const input = dialog.querySelector('input');
  const list = dialog.querySelector('[role="listbox"]');
  const status = dialog.querySelector('[role="status"]');
  const closeButton = dialog.querySelector('#search-close');
  const collator = new Intl.Collator(language, { sensitivity: 'base', numeric: true });
  const shortcut = primaryShortcut('k');
  trigger.title = t('searchWorkspace') + ' · ' + shortcut.label;
  trigger.setAttribute('aria-keyshortcuts', shortcut.aria);
  let entries = [];
  let results = [];
  let selected = -1;

  function select(index, scroll = false) {
    const previous = list.children[selected];
    previous?.setAttribute('aria-selected', 'false');
    selected = index;
    const current = list.children[index];
    if (current) {
      current.setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', current.id);
      if (scroll) current.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  }

  function activate(entry) {
    if (!canOpen()) return;
    sheet.close();
    openRecord(entry);
  }

  function render(reset = false) {
    const query = normalize(input.value.trim());
    const words = query.split(/\s+/);
    const previous = reset ? undefined : results[selected]?.key;
    const score = (name) => name === query ? 0 : name.startsWith(query) ? 1 : 2;
    results = query ? entries.filter(({ searchable }) => words.every((word) => searchable.includes(word)))
      .sort((one, two) => score(one.searchable) - score(two.searchable)
        || collator.compare(one.name, two.name) || collator.compare(one.machine, two.machine)) : [];
    list.replaceChildren(...results.map((entry, index) => {
      const row = button('', 'search-result', () => activate(entry));
      row.id = 'workspace-search-result-' + index;
      row.tabIndex = -1;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', 'false');
      const copy = make('span', 'row-copy');
      copy.append(make('b', '', entry.name), make('small', '', [entry.machine, t(entry.route === 'agents' ? 'agent' : 'session')].join(' · ')));
      row.append(mark(entry), copy, glyph('next'));
      return row;
    }));
    list.hidden = !results.length;
    status.hidden = !query || Boolean(results.length);
    status.textContent = status.hidden ? '' : t('noSearchResults');
    input.setAttribute('aria-expanded', String(Boolean(results.length)));
    selected = -1;
    select(results.length ? Math.max(0, results.findIndex(({ key }) => key === previous)) : -1);
    if (reset) list.scrollTop = 0;
  }

  function open() {
    if (!canOpen()) return;
    if (sheet.isOpen) { input.focus({ preventScroll: true }); return; }
    beforeOpen();
    input.value = '';
    render(true);
    const visibleTrigger = trigger.getClientRects().length > 0;
    const width = parseFloat(getComputedStyle(dialog).getPropertyValue('--search-width'));
    const anchor = mobile.matches ? null : visibleTrigger ? trigger : { x: Math.max(8, (innerWidth - width) / 2), y: 56 };
    sheet.open({ anchor, trigger: visibleTrigger ? trigger : undefined });
  }

  trigger.addEventListener('click', open);
  closeButton.addEventListener('click', sheet.close);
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
  const reset = () => {
    if (sheet.isOpen) return;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    input.value = '';
    list.replaceChildren();
    results = [];
    selected = -1;
  };
  dialog.addEventListener('close', reset);
  dialog.addEventListener('toggle', reset);

  return {
    get isOpen() { return sheet.isOpen; },
    close: sheet.close,
    update(machines) {
      entries = searchIndex(machines);
      if (sheet.isOpen) render();
    },
  };
}
