import { button, glyph, make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { favoriteFile, favoriteNameLimit, favoriteURL, validFavoriteEntry, validFavoriteFile } from './favorite-url.js?v=WORKBENCH_CACHE_VERSION';

const endpoint = '/api/favorites';
const refreshInterval = 7_500;

export function mountFavorites(host, { dialog, api, t, showPicker, closePicker, isPickerOpen, isActive, canAccess, available, notify,
  openFavorite, canResume, resume }) {
  const panel = make('div', 'favorites-panel');
  const shared = make('p', 'sheet-note', t('favoritesShared'));
  const list = make('ul', 'favorites-list');
  const note = make('p', 'sheet-note favorites-status');
  note.setAttribute('role', 'status');
  const writeNote = make('p', 'sheet-note favorites-status');
  writeNote.setAttribute('role', 'status');
  const form = make('form', 'workspace-form favorites-form');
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
  const add = button(t('favoriteAddLink'), 'secondary favorite-add', () => edit(true));
  add.prepend(glyph('plus'));
  const openTabs = button(t('resumeFavoriteBrowser'), 'plain favorite-retry', (event) => resume(event.currentTarget));
  const retry = button(t('favoriteRetry'), 'plain favorite-retry', () => void refresh());
  const submit = make('button', 'primary', t('favoriteSave'));
  submit.type = 'submit';
  form.append(urlLabel, locationNote, nameLabel, sheetActions(button(t('cancel'), 'plain', () => edit(false, true)), submit));
  const actions = make('div', 'favorites-actions');
  actions.append(add, openTabs);
  panel.append(actions, form, writeNote, shared, note, retry, list);
  host.append(panel);

  let session = new AbortController();
  let blocked = false;
  let snapshot;
  let reading;
  let timer;
  let writing = false;
  let pageScroll;
  const enabled = () => canAccess() && !blocked;
  const canUse = () => enabled() && available();
  const presenting = () => isActive() || isPickerOpen();
  const visible = () => canUse() && presenting() && !document.hidden;
  const current = (scope) => scope === session && canAccess();

  function controls() {
    const disabled = !canUse() || writing;
    add.disabled = submit.disabled = disabled;
    retry.disabled = !canUse() || Boolean(reading);
    for (const control of list.querySelectorAll('button')) control.disabled = disabled;
    const hadFocus = document.activeElement === openTabs;
    openTabs.hidden = panel.parentElement !== host || !canResume();
    if (openTabs.hidden && hadFocus && isActive()) add.focus({ preventScroll: true });
  }

  function edit(shown, focus = false) {
    add.hidden = shown;
    form.hidden = !shown;
    if (shown) url.focus();
    else {
      form.reset();
      if (focus && presenting()) add.focus();
    }
  }

  function status(message = '', failed = false) {
    note.textContent = message;
    retry.hidden = !failed;
  }

  function accept(next) {
    if (!Number.isSafeInteger(next?.revision) || !Array.isArray(next.links)) throw new Error('Invalid favorites list.');
    if (snapshot && next.revision <= snapshot.revision) return;
    snapshot = next;
    const focused = document.activeElement;
    const focusedId = focused?.closest('.favorite-row')?.dataset.favorite;
    list.replaceChildren(...next.links.flatMap((item) => {
      const { id, url, name } = item;
      const address = item.kind === 'file' && validFavoriteFile(item.path, item.node, item.line)
        && (item.entry === undefined || validFavoriteEntry(item.entry))
        ? item : favoriteURL(url);
      if (!address) return [];
      const row = make('li', 'favorite-row');
      row.dataset.favorite = id;
      const link = make(address.href ? 'a' : 'button', 'favorite-link');
      if (address.href) {
        link.href = address.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
      } else link.type = 'button';
      link.setAttribute('aria-label', name);
      link.append(make('span', 'favorite-name', name), make('span', 'favorite-host',
        address.host || item.node + ' · ' + item.path + (item.entry ? ' / ' + item.entry : '')));
      link.addEventListener('click', (event) => {
        if (address.href && (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
        event.preventDefault();
        if (!canUse()) return;
        if (isPickerOpen()) closePicker();
        openFavorite(item, link);
      });
      const remove = button('', 'row-action favorite-remove', () => void mutate('DELETE', { id }));
      remove.disabled = writing;
      remove.setAttribute('aria-label', t('favoriteRemove', { name }));
      remove.dataset.tooltip = t('remove');
      remove.append(glyph('close'));
      row.append(link, remove);
      return [row];
    }));
    if (focusedId && presenting()) {
      const row = [...list.children].find((row) => row.dataset.favorite === focusedId);
      const selector = focused.classList.contains('favorite-remove') ? '.favorite-remove' : '.favorite-link';
      (row?.querySelector(selector) || add).focus({ preventScroll: true });
    }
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

  async function mutate(method, data) {
    if (!canUse() || writing) return false;
    const focusedRow = document.activeElement?.closest('.favorite-row');
    const removedIndex = method === 'DELETE' && focusedRow?.dataset.favorite === data.id
      ? [...list.children].indexOf(focusedRow) : -1;
    const scope = session;
    writing = true;
    writeNote.textContent = '';
    controls();
    try {
      const next = await api(endpoint, method, data, scope.signal);
      if (!current(scope)) return false;
      accept(next);
      status(list.children.length ? '' : t('favoritesEmpty'));
      notify(t(method === 'DELETE' ? 'favoriteRemoved' : next.added ? 'favoriteSaved' : 'favoriteExists'));
      return true;
    } catch (error) {
      if (current(scope) && !unavailable(error)) {
        const message = t(error.code === 'favorites_full' ? 'favoritesFull'
          : error.code === 'invalid_favorite_url' ? 'favoriteInvalidURL'
          : error.code === 'invalid_favorite_name' ? 'favoriteInvalidName' : 'favoritesWriteFailed');
        if (presenting()) writeNote.textContent = message;
        else notify(message);
      }
      return false;
    } finally {
      if (current(scope)) {
        writing = false;
        controls();
        if (removedIndex >= 0 && presenting() && document.activeElement === document.body) {
          const row = list.children[Math.min(removedIndex, list.children.length - 1)];
          const selector = row?.dataset.favorite === data.id ? '.favorite-remove' : '.favorite-link';
          (row?.querySelector(selector) || add).focus({ preventScroll: true });
        }
      }
    }
  }

  function save(link, title) {
    return mutate('POST', { ...(typeof link === 'string' ? { url: link } : link), name: title });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const address = favoriteURL(url.value) || favoriteFile(url.value);
    if (!address) { writeNote.textContent = t('favoriteInvalidURL'); url.focus(); return; }
    if (await save(address.href || address, name.value) && presenting()) edit(false, true);
  });

  function openPicker(invoker) {
    if (!canUse()) return;
    const scroller = host.closest('.list-content');
    pageScroll = scroller.scrollTop;
    edit(false);
    writeNote.textContent = '';
    showPicker(panel, invoker);
    controls();
    void refresh();
  }

  function stopReading() {
    clearTimeout(timer);
    reading?.abort();
    reading = undefined;
  }
  const foreground = () => { if (visible()) void refresh(); else stopReading(); };
  document.addEventListener('visibilitychange', foreground);
  window.addEventListener('focus', foreground);
  window.addEventListener('pageshow', foreground);
  function restorePage() {
    if (panel.parentElement === host) return;
    host.append(panel);
    host.closest('.list-content').scrollTop = pageScroll;
    controls();
    queueMicrotask(foreground);
  }
  dialog.addEventListener('beforetoggle', ({ newState }) => {
    if (newState === 'closed') restorePage();
  });
  dialog.addEventListener('close', () => {
    if (!isPickerOpen()) restorePage();
  });

  function reset(disabled = false) {
    if (isPickerOpen()) closePicker();
    session.abort();
    session = new AbortController();
    stopReading();
    blocked = disabled;
    snapshot = undefined;
    writing = false;
    edit(false);
    list.replaceChildren();
    status(disabled ? t('favoritesUnavailable') : '');
    writeNote.textContent = '';
    controls();
  }

  edit(false);
  status();
  controls();
  return { enabled: canUse, openPicker, save, reset, availabilityChanged() {
    if (!canAccess()) reset();
    else { controls(); foreground(); }
  } };
}
