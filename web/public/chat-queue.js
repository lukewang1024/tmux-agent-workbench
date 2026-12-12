import { activityStatus, button, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function mountChatQueue({ t, read, changed, renderItem }) {
  const panel = make('div', 'chat-queue-panel');
  const cache = new Map();
  let key = '';
  let state;

  function paint() {
    if (!state) {
      panel.replaceChildren();
      return;
    }
    const total = state.saved?.items.length;
    if (total) {
      const list = make('ol', 'chat-queue-items');
      list.append(...state.saved.items.map((item) => {
        const row = make('li');
        row.append(renderItem(item));
        return row;
      }));
      panel.replaceChildren(list);
    } else {
      const note = total === 0 ? 'chatQueueEmpty' : state.error ? 'chatQueueUnavailable' : 'chatQueueLoading';
      panel.replaceChildren(activityStatus(t(note), {
        loading: note === 'chatQueueLoading',
        retry: note === 'chatQueueUnavailable' ? button(t('refresh'), 'secondary', () => refresh(true)) : undefined,
      }));
    }
  }

  async function refresh(force = false) {
    if (!state || document.hidden || state.request || (!force && Date.now() < state.next)) return;
    const current = state;
    const request = current.request = new AbortController();
    current.next = Date.now() + 2500;
    if (force && current.error) {
      current.error = false;
      paint();
    }
    try {
      const result = await read(current.target, request.signal);
      if (state !== current || request.signal.aborted) return;
      if (result.thread !== current.target.thread || !Array.isArray(result.items)) throw new Error('Invalid queue response');
      const fingerprint = JSON.stringify(result.items);
      current.error = false;
      if (current.saved?.fingerprint === fingerprint) return;
      current.saved = { node: current.target.node, items: result.items, fingerprint };
      cache.set(key, current.saved);
      paint();
      changed();
    } catch (error) {
      if (state !== current || request.signal.aborted) return;
      if (error.status === 403) {
        for (const [id, saved] of cache) if (saved.node === current.target.node) cache.delete(id);
        current.saved = undefined;
      } else if (current.clearOnFailure) {
        cache.delete(key);
        current.saved = undefined;
      }
      if (current.saved || current.error) return;
      current.error = true;
      paint();
      changed();
    } finally {
      if (current.request === request) current.request = undefined;
    }
  }

  function pause() {
    state?.request?.abort();
    if (state) state.request = undefined;
  }

  function setTarget(target, provider) {
    const nextKey = target ? JSON.stringify([target, provider]) : '';
    if (nextKey === key) return;
    pause();
    key = nextKey;
    state = target ? { target, saved: cache.get(key), clearOnFailure: provider === 'trae' || provider === 'traex' } : undefined;
    paint();
    refresh();
  }

  return {
    panel,
    get count() { return state?.saved?.items.length; },
    paint,
    setTarget,
    pause,
    reset() {
      setTarget(null);
      cache.clear();
    },
    refresh,
  };
}
