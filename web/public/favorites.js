import { button, glyph, make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { favoriteFile, favoriteNameLimit, favoriteURL, validFavoriteEntry, validFavoriteFile } from './favorite-url.js?v=WORKBENCH_CACHE_VERSION';
import { preserveRecordListFocus, recordListItem } from './record-list-item.js?v=WORKBENCH_CACHE_VERSION';
import { menuAction as markMenuAction } from './menu-order.js?v=WORKBENCH_CACHE_VERSION';

const endpoint = '/api/favorites';
const pinEndpoint = endpoint + '/pin';
const refreshInterval = 7_500;

export function mountFavorites(host, { createButton, previewToggle, api, t, isActive, canAccess, available, notify,
  openEditor, isEditorOpen, closeEditor, openFavorite, activeFavorite, mountMenu, showMenu, closeMenu, dismissMenu, choice }) {
  const panel = make('div', 'favorites-panel');
  const list = make('div', 'favorites-list');
  const selectionBar = make('div', 'favorites-selection');
  const selectionCount = make('span');
  selectionCount.setAttribute('role', 'status');
  const cancel = button(t('cancel'), 'plain', () => cancelSelection());
  selectionBar.append(selectionCount, cancel);
  const selectionMenu = mountMenu(selectionBar, showSelectionMenu);
  selectionMenu.setAttribute('aria-label', t('favoriteSelectionActions'));
  const note = make('p', 'empty favorites-status');
  note.setAttribute('role', 'status');
  const writeNote = make('p', 'sheet-note favorites-status');
  writeNote.setAttribute('role', 'status');
  const form = make('form', 'workspace-form favorites-form');
  form.id = 'favorite-form';
  const url = make('input');
  url.type = 'text';
  url.required = true;
  url.maxLength = 8192;
  url.autocomplete = 'off';
  url.spellcheck = false;
  const locationNote = make('p', 'sheet-note', t('favoriteFileLocation'));
  locationNote.id = 'favorite-file-location';
  url.setAttribute('aria-describedby', locationNote.id);
  const name = make('input');
  name.maxLength = favoriteNameLimit;
  name.autocomplete = 'off';
  const urlLabel = make('label', '', t('favoriteLinkURL'));
  const nameLabel = make('label', '', t('favoriteLinkName'));
  urlLabel.append(url);
  nameLabel.append(name);
  const retry = button(t('favoriteRetry'), 'plain favorite-retry', () => void refresh());
  const submit = make('button', 'primary', t('favoriteSave'));
  submit.type = 'submit';
  form.append(urlLabel, locationNote, nameLabel, writeNote,
    sheetActions(button(t('cancel'), 'plain', () => closeEditor()), submit));
  panel.append(note, retry, selectionBar, list);
  host.append(panel);

  let session = new AbortController();
  let blocked = false;
  let snapshot;
  let reading;
  let timer;
  let writing = false;
  let selected;
  let selectionOrigin;
  const enabled = () => canAccess() && !blocked;
  const canUse = () => enabled() && available();
  const canEdit = () => canUse() && !writing;
  const visible = () => canUse() && isActive() && !document.hidden;
  const current = (scope) => scope === session && canAccess();
  const favoriteRows = () => [...list.querySelectorAll('.favorite-row')];
  const findRow = (id) => favoriteRows().find((row) => row.dataset.favorite === id);

  function controls() {
    const disabled = !canUse() || writing;
    submit.disabled = disabled;
    if (isActive()) createButton.disabled = previewToggle.disabled = disabled;
    retry.disabled = !canUse() || Boolean(reading);
    for (const control of list.querySelectorAll('button, input')) control.disabled = disabled;
    for (const control of selectionBar.querySelectorAll('button')) control.disabled = disabled;
    selectionMenu.disabled = disabled || !list.childElementCount;
    paintSelection();
    previewChanged();
  }

  function previewChanged() {
    const active = activeFavorite();
    for (const row of favoriteRows()) {
      const link = row.querySelector('.record-open');
      if (row.dataset.favorite === active) link.setAttribute('aria-current', 'true');
      else link.removeAttribute('aria-current');
    }
  }

  function focusTarget(invoker) {
    const id = invoker?.closest('.favorite-row')?.dataset.favorite;
    return findRow(id)?.querySelector('.record-open') || createButton;
  }

  function status(message = '', failed = false) {
    note.textContent = message;
    retry.hidden = !failed;
  }

  function paintSelection() {
    selectionBar.hidden = !selected;
    if (!selected) return;
    selectionCount.textContent = t('favoritesSelected', { count: selected.size });
    for (const row of favoriteRows()) {
      const checked = selected.has(row.dataset.favorite);
      row.toggleAttribute('data-selected', checked);
      row.querySelector('.favorite-pick').checked = checked;
    }
  }

  function select(id, checked) {
    if (!selected || !canEdit()) return;
    if (checked) selected.add(id);
    else selected.delete(id);
    paintSelection();
  }

  function startSelection(id) {
    closeMenu();
    selectionOrigin = id;
    selected = new Set([id]);
    renderRows();
    findRow(id)?.querySelector('.favorite-pick').focus({ preventScroll: true });
  }

  function cancelSelection(restoreFocus = true) {
    if (!selected) return false;
    const id = document.activeElement?.closest('.favorite-row')?.dataset.favorite || selectionOrigin;
    selected = selectionOrigin = undefined;
    renderRows();
    if (restoreFocus) (findRow(id)?.querySelector('.item-menu') || createButton).focus({ preventScroll: true });
    return true;
  }

  function menuAction(label, icon, run, purpose) {
    const action = choice(label, '', run);
    action.prepend(glyph(icon));
    return markMenuAction(action, purpose);
  }

  function editFromMenu(method, data, options) {
    closeMenu();
    return mutate(method, data, options);
  }

  function showRowMenu(item, anchor, trigger) {
    if (!canEdit() || selected || !isActive()) return false;
    const { id, name, pinned } = item;
    const pin = menuAction(t(pinned ? 'unpin' : 'pin'), 'pin',
      () => editFromMenu('POST', { ids: [id], pinned: !pinned }, { focusId: id, path: pinEndpoint }), 'pin');
    const pick = menuAction(t('favoriteSelectMany'), 'select', () => startSelection(id), 'organize');
    const remove = menuAction(t('remove'), 'close',
      () => editFromMenu('DELETE', { ids: [id] }, { focusId: id }), 'close');
    remove.setAttribute('aria-label', t('favoriteRemove', { name }));
    remove.classList.add('danger');
    showMenu(name, [pin, pick, remove], anchor, trigger);
    return true;
  }

  function showSelectionMenu(anchor, trigger) {
    if (!canEdit() || !selected || !isActive()) return false;
    const items = snapshot.links.filter(({ id }) => selected.has(id));
    const ids = items.map(({ id }) => id);
    const options = { focusId: selectionOrigin, exitSelection: true };
    const all = menuAction(t('favoriteSelectAll'), 'select', () => {
      closeMenu();
      selected = new Set(favoriteRows().map((row) => row.dataset.favorite));
      paintSelection();
    }, 'organize');
    all.disabled = ids.length === favoriteRows().length;
    const actions = [all];
    if (items.some(({ pinned }) => !pinned)) actions.push(menuAction(t('pin'), 'pin',
      () => editFromMenu('POST', { ids, pinned: true }, { ...options, path: pinEndpoint }), 'pin'));
    if (items.some(({ pinned }) => pinned)) actions.push(menuAction(t('unpin'), 'pin',
      () => editFromMenu('POST', { ids, pinned: false }, { ...options, path: pinEndpoint }), 'pin'));
    if (ids.length) {
      const remove = menuAction(t('favoriteRemoveSelected', { count: ids.length }), 'close',
        () => editFromMenu('DELETE', { ids }, options), 'close');
      remove.classList.add('danger');
      actions.push(remove);
    }
    showMenu(t('favoritesSelected', { count: ids.length }), actions, anchor, trigger);
    return true;
  }

  function favoriteRow(item) {
    const { id, url, name } = item;
    const address = item.kind === 'file' && validFavoriteFile(item.path, item.node, item.line)
      && (item.entry === undefined || validFavoriteEntry(item.entry))
      ? item : favoriteURL(url);
    if (!address) return [];

    const focusId = 'favorite/' + id;
    const icon = make('span', 'agent-tag');
    icon.append(glyph('attach'));
    icon.setAttribute('aria-hidden', 'true');
    const row = recordListItem({
      className: 'favorite-row', title: name, icon, focusId,
      subtitle: address.host || item.node + ' · ' + item.path + (item.entry ? ' / ' + item.entry : ''),
      href: selected ? undefined : address.href,
      open(event) {
        if (selected) select(id, !selected.has(id));
        else if (canUse()) return openFavorite(item, event.currentTarget);
        return true;
      },
      menu: !selected && ((row, actions) => mountMenu(row, (anchor, trigger) => showRowMenu(item, anchor, trigger), actions)),
    });
    row.dataset.favorite = id;
    row.setAttribute('role', 'listitem');
    const link = row.querySelector('.record-open');
    link.setAttribute('aria-label', name);
    if (selected) {
      const pick = make('input', 'favorite-pick');
      pick.type = 'checkbox';
      link.tabIndex = -1;
      pick.setAttribute('aria-label', t('favoriteSelect', { name }));
      pick.dataset.listItemFocus = focusId + '/pick';
      pick.addEventListener('change', () => select(id, pick.checked));
      row.prepend(pick);
    } else if (address.href) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    return [row];
  }

  function renderRows() {
    const restoreFocus = preserveRecordListFocus(list, () => dismissMenu(host), createButton);
    const oldPinnedScroll = list.querySelector('.pinned-records')?.scrollTop;
    const pinned = make('div');
    const rest = make('div');
    for (const group of [pinned, rest]) group.setAttribute('role', 'list');
    for (const item of snapshot?.links || []) (item.pinned ? pinned : rest).append(...favoriteRow(item));
    list.replaceChildren();
    if (pinned.childElementCount) {
      const section = make('section', 'pinned-records');
      section.append(make('h2', 'subheading', t('pinned')), pinned);
      list.append(section);
      section.scrollTop = oldPinnedScroll || 0;
    }
    if (rest.childElementCount) list.append(rest);
    if (selected) {
      const present = new Set(favoriteRows().map((row) => row.dataset.favorite));
      for (const id of selected) if (!present.has(id)) selected.delete(id);
    }
    controls();
    if (isActive()) restoreFocus();
  }

  function accept(next) {
    if (!Number.isSafeInteger(next?.revision) || !Array.isArray(next.links)) throw new Error('Invalid favorites list.');
    if (snapshot && next.revision <= snapshot.revision) return false;
    snapshot = next;
    renderRows();
    return true;
  }

  function unavailable(error) {
    if (![403, 404].includes(error.status)) return false;
    reset(true);
    notify(t('favoritesUnavailable'));
    return true;
  }

  async function refresh() {
    if (!visible() || reading) return;
    clearTimeout(timer);
    const scope = session;
    const request = reading = new AbortController();
    controls();
    if (!snapshot) status(t('favoritesLoading'));
    try {
      const next = await api(endpoint, 'GET', null, request.signal);
      if (!current(scope) || reading !== request) return;
      accept(next);
      status(list.children.length ? '' : t('favoritesEmpty'));
    } catch (error) {
      if (current(scope) && reading === request && !unavailable(error)) status(t('favoritesReadFailed'), true);
    } finally {
      if (reading === request) {
        reading = undefined;
        controls();
        if (visible()) timer = setTimeout(refresh, refreshInterval);
      }
    }
  }

  async function mutate(method, data, { fromEditor = false, focusId, exitSelection = false, path = endpoint } = {}) {
    if (!canEdit()) return false;
    const focusIndex = favoriteRows().findIndex((row) => row.dataset.favorite === focusId);
    const scope = session;
    writing = true;
    if (fromEditor) writeNote.textContent = '';
    controls();
    try {
      const next = await api(path, method, data, scope.signal);
      if (!current(scope)) return false;
      if (exitSelection) selected = selectionOrigin = undefined;
      if (!accept(next) && exitSelection) renderRows();
      status(list.children.length ? '' : t('favoritesEmpty'));
      if (method === 'DELETE') notify(t(data.ids.length > 1 ? 'favoritesRemoved' : 'favoriteRemoved', { count: data.ids.length }));
      if (path === endpoint && method === 'POST') notify(t(next.added ? 'favoriteSaved' : 'favoriteExists'));
      return true;
    } catch (error) {
      if (current(scope) && !unavailable(error)) {
        const message = t(error.code === 'favorites_full' ? 'favoritesFull'
          : error.code === 'invalid_favorite_url' ? 'favoriteInvalidURL'
          : error.code === 'invalid_favorite_name' ? 'favoriteInvalidName' : 'favoritesWriteFailed');
        if (fromEditor && isEditorOpen(form)) writeNote.textContent = message;
        else notify(message);
      }
      return false;
    } finally {
      if (current(scope)) {
        writing = false;
        controls();
        if (focusId && isActive() && document.activeElement === document.body) {
          const rows = favoriteRows();
          const nearest = rows[Math.min(Math.max(focusIndex, 0), rows.length - 1)];
          const existing = findRow(focusId)?.querySelector(selected ? '.favorite-pick' : '.item-menu');
          (existing || nearest?.querySelector('.record-open') || createButton).focus({ preventScroll: true });
        }
      }
    }
  }

  function save(link, title, fromEditor = false) {
    return mutate('POST', { ...(typeof link === 'string' ? { url: link } : link), name: title }, { fromEditor });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const address = favoriteURL(url.value) || favoriteFile(url.value);
    if (!address) { writeNote.textContent = t('favoriteInvalidURL'); url.focus(); return; }
    const saved = await save(address.href || address, name.value, true);
    if (!isEditorOpen(form)) return;
    if (saved) closeEditor();
    else submit.focus({ preventScroll: true });
  });

  function stopReading() {
    clearTimeout(timer);
    reading?.abort();
    reading = undefined;
  }
  const foreground = () => { if (visible()) void refresh(); else stopReading(); };
  document.addEventListener('visibilitychange', foreground);
  window.addEventListener('focus', foreground);
  window.addEventListener('pageshow', foreground);

  function reset(disabled = false) {
    session.abort();
    session = new AbortController();
    stopReading();
    blocked = disabled;
    snapshot = undefined;
    selected = selectionOrigin = undefined;
    writing = false;
    dismissMenu(host);
    if (isEditorOpen(form)) closeEditor();
    form.reset();
    list.replaceChildren();
    status(disabled ? t('favoritesUnavailable') : '');
    writeNote.textContent = '';
    controls();
  }

  status();
  controls();
  return {
    enabled: canUse,
    cancelSelection,
    focusTarget,
    previewChanged,
    save,
    reset,
    edit() {
      if (!canUse() || writing) return;
      form.reset();
      writeNote.textContent = '';
      openEditor(form);
      url.focus({ preventScroll: true });
    },
    availabilityChanged() {
      if (!canAccess()) reset();
      else {
        if (!isActive()) cancelSelection(false);
        controls();
        foreground();
      }
    },
  };
}
