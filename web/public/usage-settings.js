import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const interval = 60_000;

export function mountUsageSettings(dialog, { api, t, language, canRead, canWrite }) {
  const refresh = dialog.querySelector('#usage-refresh');
  const target = dialog.querySelector('#usage-windows');
  const note = dialog.querySelector('#usage-note');
  const percentage = new Intl.NumberFormat(language, { style: 'percent' });
  let latest;
  let timer;
  let request;
  let refreshDenied = false;
  const active = () => dialog.open && !document.hidden && canRead();
  const writable = () => canWrite() && !refreshDenied;

  function paint(result) {
    if (result?.updated_at < latest?.updated_at) return;
    if (latest && result?.updated_at === latest.updated_at) {
      note.textContent = result.stale ? t('lastRecordedUsage') : '';
      return;
    }
    const limits = result?.payload?.rate_limits;
    const windows = [limits?.primary, limits?.secondary, limits?.individual_limit].filter((window) =>
      Number.isFinite(window?.used_percent) && Number.isFinite(window.window_minutes) && window.window_minutes > 0);
    if (!Number.isFinite(result?.updated_at) || !windows.length) {
      note.textContent = t(latest ? 'lastRecordedUsage' : 'noUsage');
      return;
    }
    latest = result;
    target.replaceChildren(...windows.map((window) => {
      const remaining = Math.max(0, Math.min(100, Math.round(100 - window.used_percent)));
      const minutes = window.window_minutes;
      const title = minutes === 10080 ? t('weeklyWindow')
        : minutes % 60 === 0 ? t('hourWindow', { count: minutes / 60 }) : t('minuteWindow', { count: minutes });
      const row = make('div', 'metric');
      const head = make('div', 'metric-head');
      head.append(make('span', '', title), make('strong', '', t('quotaRemaining', { percent: percentage.format(remaining / 100) })));
      const meter = make('meter');
      meter.max = 100;
      meter.value = remaining;
      meter.setAttribute('aria-label', t('quotaMeter', { window: title }));
      row.append(head, meter);
      if (window.resets_at) {
        const date = new Date(window.resets_at * 1000).toLocaleString(language);
        row.append(make('p', 'reset', t('quotaReset', { date })));
      }
      return row;
    }));
    note.textContent = result.stale ? t('lastRecordedUsage') : '';
  }

  function cancel() {
    clearTimeout(timer);
    request?.abort();
    request = undefined;
    refresh.disabled = false;
  }

  function clear() {
    latest = undefined;
    target.replaceChildren();
    note.textContent = '';
  }

  async function load(manual = false) {
    if (!active() || (manual && !writable())) return;
    cancel();
    const current = request = new AbortController();
    const { signal } = current;
    refresh.disabled = manual;
    const read = async (method) => {
      const path = method === 'POST' && !manual ? '/api/usage?automatic=1' : '/api/usage';
      const result = await api(path, method, null, signal);
      if (!active()) current.abort();
      signal.throwIfAborted();
      paint(result);
      return result;
    };
    try {
      if (!manual) {
        const result = await read('GET');
        if (!writable() || (!result?.stale && Date.now() - result?.updated_at * 1_000 < interval)) return;
      }
      try {
        await read('POST');
      } catch (error) {
        if (signal.aborted || error.status !== 403) throw error;
        refreshDenied = true;
        refresh.hidden = true;
        await read('GET');
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 403) clear();
      note.textContent = !manual && latest ? t('lastRecordedUsage') : error.message;
    } finally {
      if (request === current) {
        request = undefined;
        refresh.disabled = false;
        if (active()) timer = setTimeout(load, interval);
      }
    }
  }

  function update() {
    cancel();
    refresh.hidden = !writable();
    if (!canRead()) clear();
    if (active()) void load();
  }

  refresh.addEventListener('click', () => void load(true));
  dialog.addEventListener('close', () => { if (!dialog.open) cancel(); });
  document.addEventListener('visibilitychange', update);
  return {
    open() { refreshDenied = false; update(); },
    update,
    reset() { cancel(); clear(); refreshDenied = false; },
  };
}
