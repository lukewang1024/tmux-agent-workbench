// Shared visibility, event and recovery policy. Components supply the work,
// never a timer. Unavailable streams retain the ordinary polling cadence.
export function refreshScheduler({ workspace, board, activity, enabled }) {
  let stream, offered = false, retryAt = 0, pending, paused = false, tick = 0;
  const visible = () => !paused && !document.hidden;
  function stop() {
    stream?.close();
    stream = null;
    clearTimeout(pending);
  }
  function connect() {
    if (!visible() || !offered || !enabled() || !window.EventSource || Date.now() < retryAt || stream) return;
    const source = stream = new EventSource('/api/changes');
    source.onmessage = ({ data }) => {
      if (stream !== source || !visible() || !enabled()) return;
      if (data === 'board') board();
      workspace();
    };
    source.onerror = () => {
      source.close();
      if (source === stream) { stream = null; retryAt = Date.now() + 30_000; }
    };
  }
  function resume() {
    if (!visible()) return stop();
    connect();
    workspace();
  }
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('pagehide', () => { paused = true; stop(); });
  window.addEventListener('pageshow', () => { if (paused) { paused = false; resume(); } });
  setInterval(() => {
    if (!visible()) return;
    if (!enabled()) stop();
    else connect();
    workspace();
    if (++tick % 3 === 0) {
      activity();
      board();
    }
  }, 1000);
  return {
    offer(value) {
      offered = value;
      if (value) connect();
      else stop();
    },
    cancel() { clearTimeout(pending); },
    followUp(fn) {
      clearTimeout(pending);
      pending = setTimeout(() => { if (visible()) fn(); }, 300);
    },
  };
}

const lifetime = { queue: 2500, status: 5000, readiness: 1000, suggestions: 30_000, failed: 2000 };
export function deadline(policy) {
  if (!Object.hasOwn(lifetime, policy)) throw Error('Unregistered view policy');
  return Date.now() + lifetime[policy];
}

export class ViewCache extends Map {
  set(key, value) {
    if (this.size >= 64 && !this.has(key)) this.delete(this.keys().next().value);
    return super.set(key, value);
  }
  request(key, load, changed) {
    const previous = this.get(key);
    if (previous && previous.until > Date.now()) return previous;
    const item = { until: Infinity };
    this.set(key, item);
    item.job = load().then((value) => { item.options = value; }, (error) => { item.error = error.message; })
      .finally(() => {
        item.job = null;
        item.until = deadline(item.error ? 'failed' : 'suggestions');
        if (this.get(key) === item) changed();
      });
    return item;
  }
}
