import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function mountChatQueue({ t, read, changed, renderItem }) {
  const panel = make('div', 'chat-queue-panel');
  let key = '';
  let state;

  function paint() {
    if (!panel.isConnected || !state) return;
    const total = state.items?.length;
    if (total) {
      const list = make('ol', 'chat-queue-items');
      list.append(...state.items.map((item) => {
        const row = make('li');
        row.append(renderItem(item));
        return row;
      }));
      panel.replaceChildren(make('p', 'sheet-note', t('chatQueueWaiting')), list);
    } else {
      const note = total === 0 ? 'chatQueueEmpty' : state.error ? 'chatQueueUnavailable' : 'chatQueueLoading';
      const status = make('p', 'sheet-note', t(note));
      status.setAttribute('role', 'status');
      panel.replaceChildren(status);
    }
  }

  async function refresh(force = false) {
    if (!state || document.hidden || state.loading || (!force && Date.now() < state.next)) return;
    const current = state;
    current.loading = true;
    current.next = Date.now() + 2500;
    try {
      const result = await read(current.target);
      if (state !== current) return;
      if (result.thread !== current.target.thread || !Array.isArray(result.items)) throw new Error('Invalid queue response');
      const fingerprint = JSON.stringify(result.items);
      if (!current.error && current.fingerprint === fingerprint) return;
      current.items = result.items;
      current.fingerprint = fingerprint;
      current.error = false;
      paint();
      changed();
    } catch {
      if (state !== current || current.error) return;
      current.items = undefined;
      current.error = true;
      paint();
      changed();
    } finally {
      current.loading = false;
    }
  }

  return {
    panel,
    get count() { return state?.items?.length; },
    paint,
    setTarget(target) {
      const nextKey = target ? JSON.stringify(target) : '';
      if (nextKey === key) return;
      panel.replaceChildren();
      key = nextKey;
      state = target ? { target } : undefined;
      paint();
      refresh();
    },
    refresh,
  };
}
