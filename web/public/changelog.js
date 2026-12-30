import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';

const storageKey = 'workbench-changelog-v1';
const leaseKey = storageKey + '-lease';
const valid = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

export function mountChangelog(dialog, { api, t, revision, canOpen }) {
  const sheet = mountSheet(dialog);
  const content = dialog.querySelector('#changelog-content');
  let pending;
  let automatic = false;
  let releaseLock;
  let timer;
  let generation = 0;
  let checking = false;
  let storageFailed = false;
  const tab = crypto.randomUUID();
  const read = () => {
    try {
      const stored = localStorage.getItem(storageKey);
      if (stored === null) { storageFailed = false; return null; }
      const data = JSON.parse(stored);
      if (!valid(data?.seen)) { storageFailed = true; return null; }
      storageFailed = false;
      return data;
    } catch { storageFailed = true; return null; }
  };
  const write = (data) => { try { localStorage.setItem(storageKey, JSON.stringify(data)); return true; } catch { storageFailed = true; return false; } };
  const message = (key) => { content.replaceChildren(); const text = document.createElement('p'); text.textContent = t(key); content.append(text); };
  function failed(retry) {
    message('changelogUnavailable');
    const button = document.createElement('button'); button.className = 'secondary'; button.textContent = t('changelogRetry');
    button.type = 'button'; button.addEventListener('click', retry); content.append(button);
  }
  async function show(from, auto, trigger) {
    const id = ++generation;
    automatic = auto;
    pending = null;
    message('changelogLoading');
    sheet.open({ trigger });
    if (!valid(revision)) { failed(() => show(from, auto, trigger)); return; }
    if (!from && storageFailed) return failed(() => show(from, auto, trigger));
    try {
      let result = await api(from ? '/api/changelog?from=' + encodeURIComponent(from) : '/api/changelog?recent');
      if (id !== generation || !sheet.isOpen) return;
      const recent = from && result.revision === revision && result.changes === null;
      if (recent) {
        result = await api('/api/changelog?recent');
        if (id !== generation || !sheet.isOpen) return;
      }
      if (result.revision !== revision || !Array.isArray(result.changes)) return failed(() => show(from, auto, trigger));
      if (auto && read()?.seen === revision) { sheet.close(); return; }
      if (!result.changes.length) {
        if (recent) return failed(() => show(from, auto, trigger));
        if (from && read()?.seen === from) pending = { from, to: revision };
        if (auto) { sheet.close(); return; }
        message('changelogNone');
        return;
      }
      content.replaceChildren();
      const range = document.createElement('p');
      range.textContent = recent ? t('changelogRecentOnly') : !from ? t('changelogRecent') : t('changelogRange', { from: from.slice(0, 8), to: revision.slice(0, 8) });
      const list = document.createElement('ul');
      for (const change of result.changes) {
        if (!valid(change.id) || typeof change.title !== 'string') throw new Error('Invalid change record');
        const item = document.createElement('li'); item.textContent = change.title; list.append(item);
      }
      content.append(range, list);
      if (from && read()?.seen === from) pending = { from, to: revision };
    } catch { if (id === generation && sheet.isOpen) failed(() => show(from, auto, trigger)); }
  }
  dialog.querySelector('#changelog-close').addEventListener('click', sheet.close);
  dialog.addEventListener('close', () => {
    generation++;
    if (pending) {
      const data = read();
      if (data?.seen === pending.from) write({ seen: pending.to, lastFrom: pending.from });
      pending = null;
    }
    automatic = false;
    releaseLock?.(); releaseLock = undefined;
  });
  window.addEventListener('storage', (event) => {
    if (event.key === storageKey && pending && read()?.seen === pending.to) { pending = null; sheet.close(); }
  });
  async function auto() {
    if (!canOpen() || document.hidden || !valid(revision) || checking) return;
    if (document.querySelector('dialog[open]')) { clearTimeout(timer); timer = setTimeout(auto, 1500); return; }
    const data = read();
    if (!data) { if (!storageFailed) write({ seen: revision }); return; }
    if (data.seen === revision) return;
    const run = async () => {
      const latest = read();
      if (!latest || latest.seen === revision || !canOpen()) return;
      if (document.querySelector('dialog[open]')) { timer = setTimeout(auto, 1500); return; }
      await new Promise((resolve) => { releaseLock = resolve; show(latest.seen, true); });
    };
    checking = true;
    try {
      if (navigator.locks?.request) {
        await navigator.locks.request(storageKey, { ifAvailable: true }, (lock) => {
          if (!lock) { timer = setTimeout(auto, 3000); return; }
          return run();
        });
        return;
      }
      // Older browsers have no Web Locks. A renewable lease expires when a tab disappears.
      const lease = JSON.parse(localStorage.getItem(leaseKey) || 'null');
      if (lease?.expires > Date.now() && lease.id !== tab) { timer = setTimeout(auto, 3000); return; }
      localStorage.setItem(leaseKey, JSON.stringify({ id: tab, expires: Date.now() + 30_000 }));
      await new Promise((resolve) => setTimeout(resolve, 80));
      if (JSON.parse(localStorage.getItem(leaseKey) || 'null')?.id !== tab) return;
      const heartbeat = setInterval(() => {
        try {
          if (JSON.parse(localStorage.getItem(leaseKey) || 'null')?.id === tab)
            localStorage.setItem(leaseKey, JSON.stringify({ id: tab, expires: Date.now() + 30_000 }));
        } catch {}
      }, 10_000);
      try { await run(); } finally {
        clearInterval(heartbeat);
        if (JSON.parse(localStorage.getItem(leaseKey) || 'null')?.id === tab) localStorage.removeItem(leaseKey);
      }
    } catch { /* If coordination fails, keep the previous version unacknowledged. */ }
    finally { checking = false; }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && automatic) { pending = null; sheet.close(); }
    else if (!document.hidden) auto();
  });
  window.addEventListener('online', auto);
  return {
    start() { clearTimeout(timer); timer = setTimeout(auto, 0); },
    open(trigger) { const data = read(); show(data?.seen === revision ? data.lastFrom : data?.seen, false, trigger); },
    close() { clearTimeout(timer); pending = null; sheet.close(); },
  };
}
