import { button, glyph, make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { favoriteNameLimit, favoriteURL, favoriteURLLimit } from './favorite-url.js?v=WORKBENCH_CACHE_VERSION';

const endpoint = '/api/favorites';
const refreshInterval = 7_500;

export function mountFavorites(trigger, { dialog, api, t, show, close, isOpen, canAccess, available, notify }) {
  const panel = make('div', 'favorites-panel');
  const shared = make('p', 'sheet-note', t('favoritesShared'));
  const list = make('ul', 'favorites-list');
  const note = make('p', 'sheet-note favorites-status');
  note.setAttribute('role', 'status');
  const writeNote = make('p', 'sheet-note favorites-status');
  writeNote.setAttribute('role', 'status');
  const form = make('form', 'workspace-form favorites-form');
  const url = make('input');
  url.type = 'url';
  url.required = true;
  url.maxLength = favoriteURLLimit;
  url.autocomplete = 'off';
  url.spellcheck = false;
  const name = make('input');
  name.maxLength = favoriteNameLimit;
  name.autocomplete = 'off';
  const urlLabel = make('label', '', t('favoriteLinkURL'));
  const nameLabel = make('label', '', t('favoriteLinkName'));
  urlLabel.append(url);
  nameLabel.append(name);
  const add = button(t('favoriteAddLink'), 'secondary favorite-add', () => edit(true));
  add.prepend(glyph('plus'));
  const retry = button(t('favoriteRetry'), 'plain favorite-retry', () => void refresh());
  const submit = make('button', 'primary', t('favoriteSave'));
  submit.type = 'submit';
  form.append(urlLabel, nameLabel, sheetActions(button(t('cancel'), 'plain', () => edit(false, true)), submit));
  panel.append(shared, list, note, retry, writeNote, add, form);

  let session = new AbortController();
  let blocked = false;
  let snapshot;
  let reading;
  let timer;
  let writing = false;
  const enabled = () => canAccess() && !blocked;
  const canUse = () => enabled() && available();
  const visible = () => canUse() && isOpen() && !document.hidden;
  const current = (scope) => scope === session && canAccess();

  function controls() {
    trigger.hidden = !enabled();
    trigger.disabled = !available();
    add.disabled = submit.disabled = writing;
    retry.disabled = Boolean(reading);
    for (const control of list.querySelectorAll('button')) control.disabled = writing;
  }

  function edit(shown, focus = false) {
    add.hidden = shown;
    form.hidden = !shown;
    if (shown) url.focus();
    else {
      form.reset();
      if (focus && isOpen()) add.focus();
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
    const focused = document.activeElement?.closest('.favorite-row')?.dataset.favorite;
    list.replaceChildren(...next.links.flatMap(({ id, url, name }) => {
      const address = favoriteURL(url);
      if (!address) return [];
      const row = make('li', 'favorite-row');
      row.dataset.favorite = id;
      const link = make('a', 'favorite-link');
      link.href = address.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.setAttribute('aria-label', name);
      link.append(make('span', 'favorite-name', name), make('span', 'favorite-host', address.host));
      link.addEventListener('click', () => setTimeout(() => { if (isOpen()) close(); }, 0));
      const remove = button('', 'row-action favorite-remove', () => void mutate('DELETE', { id }));
      remove.disabled = writing;
      remove.setAttribute('aria-label', t('favoriteRemove', { name }));
      remove.dataset.tooltip = t('remove');
      remove.append(glyph('close'));
      row.append(link, remove);
      return [row];
    }));
    if (focused && isOpen()) {
      const row = [...list.children].find((row) => row.dataset.favorite === focused);
      (row?.querySelector('a') || add).focus({ preventScroll: true });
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
        if (isOpen()) writeNote.textContent = message;
        else notify(message);
      }
      return false;
    } finally {
      if (current(scope)) { writing = false; controls(); }
    }
  }

  function save(link, title) {
    return mutate('POST', { url: link, name: title });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const address = favoriteURL(url.value);
    if (!address) { writeNote.textContent = t('favoriteInvalidURL'); url.focus(); return; }
    if (await save(address.href, name.value) && isOpen()) edit(false, true);
  });

  trigger.addEventListener('click', () => {
    if (!canUse()) return;
    edit(false);
    writeNote.textContent = '';
    show(panel);
    void refresh();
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
  dialog.addEventListener('beforetoggle', ({ newState }) => { if (newState === 'closed') stopReading(); });
  dialog.addEventListener('close', () => { if (!isOpen()) stopReading(); });

  function reset(disabled = false) {
    if (isOpen()) close();
    session.abort();
    session = new AbortController();
    stopReading();
    blocked = disabled;
    snapshot = undefined;
    writing = false;
    edit(false);
    list.replaceChildren();
    status();
    writeNote.textContent = '';
    controls();
  }

  edit(false);
  status();
  controls();
  return { enabled: canUse, save, reset, availabilityChanged() {
    if (!canAccess()) reset();
    else { controls(); foreground(); }
  } };
}
