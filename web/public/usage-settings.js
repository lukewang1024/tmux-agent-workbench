import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const interval = 60_000;

export function mountUsageSettings(dialog, { api, t, language, canRead, canWrite }) {
  const refresh = dialog.querySelector('#usage-refresh');
  const target = dialog.querySelector('#usage-windows');
  const note = dialog.querySelector('#usage-note');
  const providers = dialog.querySelector('#usage-providers');
  const percentage = new Intl.NumberFormat(language, { style: 'percent' });
  let latest;
  let timer;
  let request;
  let refreshDenied = false;
  const active = () => dialog.open && !document.hidden && canRead();
  const writable = () => canWrite() && !refreshDenied;

  const failureText = (reason) => {
    const reasons = { sampler_unavailable: 'usageSamplerUnavailable', timeout: 'usageTimeout', no_quota: 'usageNoQuota', authentication_or_upstream: 'usageAuthOrUpstream', invalid_response: 'usageInvalidResponse' };
    return reason ? ' · ' + t(reasons[reason] || 'usageProviderFailed') : '';
  };

  function status(result, failed = false) {
    const date = new Date(result.updated_at * 1_000).toLocaleString(language);
    const key = failed || result.refresh_failed ? 'usageRefreshFailed' : result.reset_expired ? 'usageResetExpired' : result.stale ? 'usageStaleAt' : 'usageUpdatedAt';
    note.textContent = t(key, { date });
    if (failed || result.refresh_failed) note.textContent += failureText(result.failure_reason);
  }

  function paint(result) {
    if (result?.updated_at < latest?.updated_at) {
      if (result.refresh_failed) status({ ...latest, failure_reason: result.failure_reason }, true);
      return;
    }
    if (latest && result?.updated_at === latest.updated_at) {
      latest = result;
      status(result);
      return;
    }
    const limits = result?.payload?.rate_limits;
    const windows = [limits?.primary, limits?.secondary, limits?.individual_limit].filter((window) =>
      Number.isFinite(window?.used_percent) && Number.isFinite(window.window_minutes) && window.window_minutes > 0);
    if (!Number.isFinite(result?.updated_at) || !windows.length) {
      if (latest) status({ ...latest, failure_reason: result?.failure_reason }, !!result?.refresh_failed);
      else note.textContent = t(result?.refresh_failed ? 'usageRefreshFailedEmpty' : 'noUsage') + failureText(result?.failure_reason);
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
    status(result);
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
    for (const provider of ['agy', 'traex']) paintProvider(provider, { reason: 'not_sampled' });
  }

  function paintProvider(provider, result) {
    const section = providers.querySelector(`[data-provider="${provider}"]`);
    const body = section.querySelector('.usage-provider-body');
    body.replaceChildren();
    if (result?.status !== 'ok' || !Array.isArray(result.windows) || !Number.isFinite(result.updated_at)) {
      const reasons = { not_installed: 'usageNotInstalled', unsupported: 'usageUnsupported', not_signed_in: 'usageNotSignedIn', timeout: 'usageTimeout', no_quota: 'usageNoQuota', authentication_or_upstream: 'usageAuthOrUpstream', not_sampled: 'usageNotSampled', invalid_response: 'usageInvalidResponse' };
      body.append(make('p', 'quota-note', t(reasons[result?.reason] || 'usageProviderFailed')));
      return;
    }
    for (const item of result.windows) {
      if (!Number.isFinite(item.remaining)) continue;
      const row = make('div', 'metric');
      const name = typeof item.label === 'string' ? item.label : provider;
      const head = make('div', 'metric-head');
      head.append(make('span', '', name), make('strong', '', t('quotaRemaining', { percent: percentage.format(item.remaining / 100) })));
      const meter = make('meter'); meter.max = 100; meter.value = item.remaining;
      meter.setAttribute('aria-label', t('quotaMeter', { window: name }));
      row.append(head, meter);
      if (item.resets_at) row.append(make('p', 'reset', t('quotaReset', { date: new Date(item.resets_at * 1000).toLocaleString(language) })));
      body.append(row);
    }
    body.append(make('p', 'quota-note', t(result.stale ? 'usageResetExpired' : 'usageUpdatedAt', { date: new Date(result.updated_at * 1000).toLocaleString(language) })));
    if (result.stale) body.append(make('p', 'quota-note', t('usageResetExpiredHelp')));
  }

  for (const [provider, title] of [['agy', 'AGY'], ['traex', 'TraeX']]) {
    const section = make('section', 'usage-extra'); section.dataset.provider = provider;
    section.append(make('h4', '', title), make('div', 'usage-provider-body'));
    providers.append(section);
  }

  async function load(manual = false) {
    if (!active() || (manual && !writable())) return;
    cancel();
    const current = request = new AbortController();
    const { signal } = current;
    refresh.disabled = manual;
    const extras = Promise.all(['agy', 'traex'].map(async (provider) => {
      try {
        const method = writable() ? 'POST' : 'GET';
        const query = new URLSearchParams({ provider, ...(method === 'POST' && !manual ? { automatic: '1' } : {}) });
        const result = await api('/api/usage?' + query, method, null, signal);
        if (!signal.aborted && active()) paintProvider(provider, result);
      } catch (error) {
        if (!signal.aborted && active()) paintProvider(provider, { reason: error.status === 403 ? 'not_sampled' : 'refresh_failed' });
      }
    }));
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
      if (latest) status(latest, true);
      else note.textContent = error.message;
    } finally {
      await extras;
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
