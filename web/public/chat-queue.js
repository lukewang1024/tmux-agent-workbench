import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function mountChatQueue(trigger, { t, read, show, close, renderItem }) {
  const count = trigger.querySelector('span');
  let key = '';
  let state;
  let panel;

  function paint() {
    trigger.hidden = !state;
    const total = state?.items?.length;
    count.textContent = total || '';
    trigger.toggleAttribute('data-queued', total > 0);
    const label = total === undefined ? t('chatQueue') : t('chatQueueCount', { count: total });
    trigger.setAttribute('aria-label', label);
    trigger.dataset.tooltip = label;
    if (!panel?.isConnected) return;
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
    } catch {
      if (state !== current || current.error) return;
      current.items = undefined;
      current.error = true;
      paint();
    } finally {
      current.loading = false;
    }
  }

  trigger.addEventListener('click', () => {
    if (!state) return;
    panel = make('div', 'chat-queue-panel');
    show(panel);
    paint();
    refresh(true);
  });

  return {
    setTarget(target) {
      const nextKey = target ? JSON.stringify(target) : '';
      if (nextKey === key) return;
      if (panel?.isConnected) close();
      panel = undefined;
      key = nextKey;
      state = target ? { target } : undefined;
      paint();
      refresh();
    },
    refresh,
  };
}
