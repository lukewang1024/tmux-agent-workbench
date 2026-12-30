import { ViewCache, deadline } from './refresh.js?v=WORKBENCH_CACHE_VERSION';
import { activityStatus, button, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function mountChatQueue({ t, read, changed, renderItem }) {
  const panel = make('div', 'chat-queue-panel');
  const unsent = make('div', 'chat-unsent-panel');
  const isFailure = (item) => ['terminal_process', 'input_unverified'].includes(item.agyQueue);
  function list(items) {
    const rows = make('ol', 'chat-queue-items');
    rows.append(...items.map((item, index) => {
      const row = make('li');
      row.append(renderItem(item, index));
      return row;
    }));
    return rows;
  }
  const cache = new ViewCache();
  let key = '';
  let state;

  function paint() {
    const failed = state?.saved?.items.filter(isFailure) || [];
    unsent.replaceChildren(...(failed.length ? [list(failed)] : []));
    if (!state) {
      panel.replaceChildren();
      return;
    }
    const items = state.saved?.items.filter((item) => !isFailure(item));
    const total = items?.length;
    if (total) {
      panel.replaceChildren(list(items));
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
    current.next = deadline('queue');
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
    unsent,
    get unsentCount() { return state?.saved?.items.filter(isFailure).length || 0; },
    get count() { return state?.saved?.items.filter((item) => !isFailure(item)).length; },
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
