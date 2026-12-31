import { media } from './workspace-layout.js?v=WORKBENCH_CACHE_VERSION';
import { recordListItem } from './record-list-item.js?v=WORKBENCH_CACHE_VERSION';
import { changeSelection } from './state-filters.js?v=WORKBENCH_CACHE_VERSION';
import { animateChange, button, make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const pins = '@pins';
const history = '@history';
const other = '@other';
function section(agent) {
  const info = agent.organization;
  return agent.terminatedAt || info?.history ? history : info?.group || other;
}

export function agentSections({ t, root, paint, canWrite, mountSectionMenu, sectionStates, onFilter }) {
  let view, folded = new Set([history]), foldedSearch = new Set();
  const selected = new Set();
  let visible = [], options = [];
  let group, toggleLabel, closedFilter = false;
  function matches(agent) {
    return !selected.size || Boolean(agent.organization?.tags?.some((name) => selected.has(name)));
  }
  function change(name) {
    onFilter?.();
    changeSelection(selected, name);
    foldedSearch.clear();
    paint();
  }
  function invert() {
    onFilter?.();
    for (const [name] of options) changeSelection(selected, name);
    foldedSearch.clear();
    paint();
  }
  // Only user folds animate. Skip rows clipped by the sticky pinned area
  // and cap the number of independently composited rows per snapshot.
  function visibleRows(includePins) {
    const result = new Map();
    const bounds = root.getBoundingClientRect();
    const rail = root.querySelector('.pinned-list');
    const bottom = rail && !rail.hidden ? rail.getBoundingClientRect().bottom : bounds.top;
    function collect(area, start, end) {
      for (const row of area.querySelectorAll('.record-item')) {
        if (result.size >= 16) return;
        const rect = row.getBoundingClientRect();
        if (rect.bottom <= start || !rect.height) continue;
        if (rect.top >= end) break;
        const section = row.dataset.sectionKey;
        const node = section && (row.closest('[data-folder-node]')?.dataset.folderNode || row.closest('[data-pinned-for]')?.dataset.pinnedFor);
        const key = section ? JSON.stringify([node, section]) : row.querySelector('[data-record]')?.dataset.record;
        if (key) result.set(key, { row, top: rect.top });
      }
    }
    if (includePins && bottom > bounds.top) collect(rail, bounds.top, bottom);
    collect(root.querySelector('.list-rows'), bottom, bounds.bottom);
    return result;
  }

  let folding;
  function fold(update, includePins = true) {
    folding?.skipTransition();
    if (document.hidden || document.documentElement.dataset.motion !== 'full') return update();
    const previous = visibleRows(includePins);
    // Touch can begin a drag on the very next event. Keep the DOM update
    // synchronous instead of deferring it to a snapshot callback.
    if (!root.startViewTransition || matchMedia(media.touch).matches) {
      update();
      for (const [key, { row, top }] of visibleRows(includePins)) {
        const old = previous.get(key);
        const offset = old ? Math.max(-32, Math.min(32, old.top - top)) : -14;
        if (offset) animateChange(row, { opacity: old ? .7 : 0, transform: 'translateY(' + offset + 'px)' });
      }
      return;
    }
    const names = new Map();
    const marked = [];
    function mark(rows) {
      for (const [key, { row }] of rows) {
        if (!names.has(key)) names.set(key, 'sidebar-item-' + names.size);
        row.style.viewTransitionName = names.get(key);
        marked.push(row);
      }
    }
    mark(previous);
    const transition = root.startViewTransition(() => { update(); mark(visibleRows(includePins)); });
    folding = transition;
    transition.ready.catch(() => {});
    transition.finished.finally(() => {
      if (folding !== transition) return;
      folding = undefined;
      for (const row of marked) row.style.removeProperty('view-transition-name');
    });
  }
  function toggle() {
    const set = selected.size || closedFilter ? foldedSearch : folded;
    const close = visible.some((key) => !set.has(key));
    for (const key of visible) close ? set.add(key) : set.delete(key);
    save();
    fold(paint);
  }
  function save() {
    try { localStorage.setItem(view, JSON.stringify([...folded])); } catch {}
  }
  function prepare(entries, accessView, enabled, unsent, closed = false, target, reveal = false) {
    group = toggleLabel = undefined;
    if (!enabled) return entries;
    const key = 'workbench.agent-groups.' + accessView;
    if (view !== key) {
      view = key;
      selected.clear();
      foldedSearch.clear();
      folded = new Set([history]);
      try { const saved = JSON.parse(localStorage.getItem(view)); if (Array.isArray(saved)) folded = new Set(saved); } catch {}
    }
    if (closed !== closedFilter) {
      closedFilter = closed;
      foldedSearch.clear();
    }
    const counts = new Map();
    for (const { agent } of entries) {
      for (const name of new Set(agent.organization?.tags)) counts.set(name, (counts.get(name) || 0) + 1);
    }
    for (const name of selected) if (!counts.has(name)) counts.set(name, 0);
    options = [...counts].sort(([a, n], [b, m]) => m - n || a.localeCompare(b));
    const filtered = selected.size
      ? entries.filter((entry) => entry === target || matches(entry.agent))
      : entries;
    if (reveal && target && !unsent) {
      const set = selected.size || closedFilter ? foldedSearch : folded;
      if (set.delete(target.pin === undefined ? section(target.agent) : pins)) save();
    }
    group = {
      key: 'tags', label: t('agentTags'), resetLabel: t('resetAgentTags'),
      invert: { label: t('invertAgentTags'), run: invert },
      entries: options.map(([state, count]) => ({
        state, name: state, count, selected: selected.has(state), color: 'var(--accent)',
      })),
    };
    visible = [...new Set(filtered.map(({ agent, pin }) => pin === undefined ? section(agent) : pins))];
    if (!unsent && visible.length) toggleLabel = t(visible.some((key) => !(selected.size || closedFilter ? foldedSearch : folded).has(key)) ? 'collapseAgentGroups' : 'expandAgentGroups');
    return filtered;
  }
  function sectionHead(key, name, items, unsent, ended = []) {
    const summary = sectionStates(items);
    const set = selected.size || closedFilter ? foldedSearch : folded;
    const pinned = key === pins;
    const arrow = make('span', 'agent-chevron', '›');
    arrow.setAttribute('aria-hidden', 'true');
    function toggleSection(header, only = false) {
      if (only) {
        for (const id of visible) if (id !== key) set.add(id);
        set.delete(key);
      } else if (set.has(key)) set.delete(key);
      else set.add(key);
      save();
      const y = header.getBoundingClientRect().top;
      const parent = header.closest(pinned ? '.pinned-list' : '.list-content');
      const selector = pinned ? '.pin-section-heading' : '.agent-section-heading';
      const index = [...parent.querySelectorAll(selector)].indexOf(header);
      fold(() => {
        paint();
        const next = parent.querySelectorAll(selector)[index];
        if (next) {
          if (!pinned) parent.scrollTop += next.getBoundingClientRect().top - y;
          next.focus({ preventScroll: true });
          if (next.ariaExpanded !== header.ariaExpanded) {
            animateChange(next.querySelector('.agent-chevron'), {
              transform: header.ariaExpanded === 'true' ? 'rotate(90deg)' : 'rotate(0deg)',
            });
          }
        }
      }, pinned || only);
    }
    const row = recordListItem({
      className: 'agent-section-head', openClass: 'agent-section-heading' + (pinned ? ' pin-section-heading' : ''),
      title: name, count: items.length, summary, icon: arrow, expanded: unsent || !set.has(key), disabled: unsent,
      open: (event) => toggleSection(event.currentTarget),
      menu: (!unsent || ended.length) ? (row, actions, header) => {
        const isolate = !unsent && visible.length > 1 ? () => toggleSection(header, true) : null;
        mountSectionMenu(row, actions, header, name, isolate, ended, summary);
      } : null,
    });
    row.dataset.sectionKey = 'section/' + key;
    return row;
  }
  function render(tree, entries, append, unsent) {
    const groups = new Map();
    for (const entry of entries) {
      if (entry.pin !== undefined) continue;
      const key = section(entry.agent);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }
    for (const [key, items] of [...groups].sort(([a], [b]) => Number(a === history) - Number(b === history) || a.localeCompare(b, 'zh'))) {
      const name = key === history ? t('agentHistoryGroup') : key === other ? t('otherAgents') : key;
      const set = selected.size || closedFilter ? foldedSearch : folded;
      const open = unsent || !set.has(key);
      const group = make('section', 'agent-section');
      if (!unsent && key !== history && key !== other) group.dataset.agentFolder = key;
      const ended = key === history && canWrite?.() ? items.filter(({ agent, dismissed }) => agent.terminatedAt && !dismissed) : [];
      group.append(sectionHead(key, name, items, unsent, ended));
      if (open) for (const entry of items) append(group, entry, 0);
      tree.append(group);
    }
  }
  function pinHeader(rack, items, unsent) {
    const heading = rack.querySelector('.subheading');
    const set = selected.size || closedFilter ? foldedSearch : folded;
    const open = unsent || !set.has(pins);
    heading.replaceChildren(sectionHead(pins, heading.textContent, items, unsent));
    return open;
  }
  return {
    prepare, render, pinHeader, change, toggle, matches,
    get group() { return group; },
    get toggleLabel() { return toggleLabel; },
    hide() { group = toggleLabel = undefined; },
  };
}

export function editAgentSection({ info, t, showSheet, close, trigger, save }) {
  const form = make('form', 'workspace-form');
  function field(label, value, placeholder, max) {
    const input = make('input');
    input.maxLength = max;
    input.placeholder = placeholder;
    input.value = value || '';
    const row = make('label', '', t(label));
    row.append(input);
    form.append(row);
    return input;
  }
  const title = field('sidebarGoal', info.custom?.title, info.title, 80);
  const group = field('agentPrimaryGroup', info.custom?.group, info.group, 32);
  if (info.custom?.group) {
    const reset = button(t('useAutomaticFolder', { folder: info.automaticGroup || info.group }), 'plain', () => {
      group.value = '';
      group.dispatchEvent(new Event('input'));
      group.focus();
    });
    form.append(reset);
  }
  const tags = field('agentExtraTags', info.custom?.tags.join(', '), t('agentTagsHint'), 396);
  const note = make('p', 'sheet-note', t('agentOrganizationHint') + ' ' + info.tags.join(' · '));
  note.setAttribute('role', 'status');
  const submit = make('button', 'primary', t('saveAgentOrganization'));
  submit.type = 'submit';
  form.append(note, sheetActions(button(t('cancel'), 'secondary', close), submit));
  let confirmAutomatic;
  group.addEventListener('input', () => {
    confirmAutomatic = undefined;
    submit.textContent = t('saveAgentOrganization');
    note.textContent = t('agentOrganizationHint') + ' ' + info.tags.join(' · ');
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (info.custom?.group && !group.value.trim() && !confirmAutomatic) {
      confirmAutomatic = JSON.stringify([info.custom.group, info.automaticGroup || '']);
      note.textContent = t('confirmAutomaticFolder', { from: info.custom.group, to: info.automaticGroup || info.group });
      submit.textContent = t('confirmFolderChange');
      return;
    }
    submit.disabled = true;
    try {
      await save({ key: info.key, confirmAutomatic, title: title.value, group: group.value, tags: tags.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean) });
      if (form.isConnected) close();
    } catch (error) { note.textContent = error.message; submit.disabled = false; }
  });
  showSheet(t('organizeAgent'), [form], { trigger, adaptive: true });
}
