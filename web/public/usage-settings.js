import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const interval = 60_000;

export function mountUsageSettings(dialog, { api, t, language, canRead, canWrite }) {
  const refresh = dialog.querySelector('#usage-refresh');
  const target = dialog.querySelector('#usage-windows');
  const note = dialog.querySelector('#usage-note');
  const providers = dialog.querySelector('#usage-providers');
  const percentage = new Intl.NumberFormat(language, { style: 'percent' });
  const count = new Intl.NumberFormat(language);
  const shortDate = new Intl.DateTimeFormat(language, { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const fullDate = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'long' });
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

  function compactName(name) {
    return name.split(' · ').map((part) => {
      if (/^Gemini Models$/i.test(part)) return 'Gemini';
      if (/^Claude and GPT models$/i.test(part)) return 'Claude + GPT';
      if (/^Weekly Limit Remaining$/i.test(part)) return t('usageDaysShort', { count: count.format(7) });
      if (/^Five Hour Limit Remaining$/i.test(part)) return t('usageHoursShort', { count: count.format(5) });
      return part;
    }).join(' · ');
  }

  function quotaRow(name, shortName, remaining, resetsAt) {
    const timestamp = Number.isFinite(resetsAt) && resetsAt > 0 ? new Date(resetsAt * 1000) : null;
    const hasReset = timestamp && Number.isFinite(timestamp.getTime());
    const expandable = hasReset || shortName !== name;
    const row = make(expandable ? 'details' : 'div', 'quota-row');
    const line = make(expandable ? 'summary' : 'div', 'quota-line');
    const label = make('span', 'quota-label', shortName);
    if (shortName !== name) {
      label.setAttribute('aria-hidden', 'true');
      line.append(label, make('span', 'sr-only', name));
    } else line.append(label);
    const meter = make('meter'); meter.max = 100; meter.value = remaining;
    meter.setAttribute('aria-label', t('quotaMeter', { window: name }));
    const text = percentage.format(remaining / 100);
    meter.setAttribute('aria-valuetext', t('quotaRemaining', { percent: text }));
    const value = make('strong', 'quota-value', text);
    value.setAttribute('aria-label', t('quotaRemaining', { percent: text }));
    const reset = make(hasReset ? 'time' : 'span', 'quota-reset', hasReset ? shortDate.format(timestamp) : '—');
    if (hasReset) {
      reset.dateTime = timestamp.toISOString();
      reset.setAttribute('aria-label', t('quotaReset', { date: fullDate.format(timestamp) }));
    } else reset.setAttribute('aria-label', t('usageResetUnknown'));
    line.append(meter, value, reset); row.append(line);
    if (expandable) {
      const expanded = make('div', 'quota-detail');
      if (shortName !== name) expanded.append(make('span', '', name));
      expanded.append(make('span', '', hasReset ? t('quotaReset', { date: fullDate.format(timestamp) }) : t('usageResetUnknown')));
      row.append(expanded);
    }
    return row;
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
      const shortName = minutes % 1440 === 0 ? t('usageDaysShort', { count: count.format(minutes / 1440) })
        : minutes % 60 === 0 ? t('usageHoursShort', { count: count.format(minutes / 60) })
          : t('usageMinutesShort', { count: count.format(minutes) });
      return quotaRow(title, shortName, remaining, window.resets_at);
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
    const grid = make('div', 'quota-grid');
    for (const item of result.windows) {
      if (!Number.isFinite(item.remaining)) continue;
      const name = typeof item.label === 'string' ? item.label : provider;
      grid.append(quotaRow(name, compactName(name), item.remaining, item.resets_at));
    }
    body.append(grid);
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
