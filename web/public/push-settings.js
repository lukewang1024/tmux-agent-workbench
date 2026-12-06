const keyName = 'workbench-push-device';
const isSupported = () => window.isSecureContext && 'Notification' in window
  && 'serviceWorker' in navigator && 'PushManager' in window;

function device() {
  try { return localStorage.getItem(keyName) || undefined; } catch {}
}

function vapidBytes(key) {
  return Uint8Array.from(atob(key.replaceAll('-', '+').replaceAll('_', '/')), (value) => value.charCodeAt(0));
}

async function endpointId(subscription) {
  const bytes = new TextEncoder().encode(subscription.endpoint);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function mountPushSettings(root, { api, t, worker }) {
  const status = root.querySelector('#push-status');
  const button = root.querySelector('#push-toggle');
  const summaryRow = root.querySelector('#push-summary-row');
  const summaryToggle = root.querySelector('#push-summary');
  let includeSummary;
  let registration;
  let subscription;
  let publicKey;
  let enabled = false;
  let busy = false;
  let revision = 0;

  function paint() {
    button.textContent = t(enabled ? 'pushDisable' : 'pushEnable');
    button.disabled = busy || !publicKey || (!enabled && Notification.permission === 'denied');
    summaryRow.hidden = !enabled || !publicKey || typeof includeSummary !== 'boolean';
    summaryToggle.checked = includeSummary === true;
    summaryToggle.disabled = busy || summaryRow.hidden;
  }

  function describe() {
    status.textContent = t(enabled ? 'pushEnabled' : Notification.permission === 'denied' ? 'pushBlocked' : 'pushDisabled');
  }

  async function refresh() {
    if (busy) return;
    if (!isSupported()) {
      status.textContent = t('pushUnsupported');
      return;
    }
    const request = revision;
    publicKey = undefined;
    busy = true;
    paint();
    status.textContent = t('pushChecking');
    try {
      registration = await worker();
      if (!registration) throw new Error();
      if (!registration.active) {
        await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((_, reject) => AbortSignal.timeout(8000).addEventListener('abort', reject, { once: true })),
        ]);
      }
      if (request !== revision) return;
      const id = device();
      const path = '/api/push' + (id ? '?' + new URLSearchParams({ device: id }) : '');
      const config = await api(path);
      const current = await registration.pushManager.getSubscription();
      const matches = Boolean(config.enabled && current && Notification.permission === 'granted'
        && config.endpointId === await endpointId(current));
      if (request !== revision) return;
      if (config.enabled && !matches) await api('/api/push', 'DELETE', { device: id });
      if (request !== revision) return;
      subscription = current;
      enabled = matches;
      publicKey = config.publicKey;
      includeSummary = config.includeSummary;
      describe();
    } catch {
      if (request === revision) status.textContent = t('pushUnavailable');
    } finally {
      if (request === revision) {
        busy = false;
        paint();
      }
    }
  }

  button.addEventListener('click', async () => {
    if (busy || !publicKey) return;
    const request = revision;
    busy = true;
    paint();
    try {
      if (enabled) {
        await api('/api/push', 'DELETE', { device: device() });
        if (request !== revision) return;
        enabled = false;
        if (subscription && await subscription.unsubscribe().catch(() => false)) subscription = null;
      } else {
        if (Notification.permission === 'default') {
          status.textContent = t('pushPermissionRequest');
          const permission = await Notification.requestPermission();
          if (request !== revision) return;
          if (permission !== 'granted') {
            status.textContent = permission === 'denied' ? t('pushBlocked') : t('pushPermissionDismissed');
            return;
          }
        }
        const id = device() || crypto.randomUUID();
        localStorage.setItem(keyName, id);
        const applicationServerKey = vapidBytes(publicKey);
        const currentKey = new Uint8Array(subscription?.options?.applicationServerKey);
        if (subscription && (currentKey.length !== applicationServerKey.length
            || currentKey.some((byte, index) => byte !== applicationServerKey[index]))) {
          await subscription.unsubscribe();
          if (request !== revision) return;
          subscription = null;
        }
        // subscribe() can prompt for permission. Call it from this button's gesture.
        const current = subscription || await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
        if (request !== revision) {
          await current.unsubscribe().catch(() => {});
          return;
        }
        subscription = current;
        const config = await api('/api/push', 'POST', { device: id, subscription: current.toJSON() });
        if (request !== revision) return;
        includeSummary = config.includeSummary;
        enabled = true;
      }
      describe();
    } catch (error) {
      if (request !== revision) return;
      if (error.code === 'push-owner') {
        // The browser kept a subscription made with another passkey.
        // A new explicit opt-in can use a fresh endpoint and device ID.
        try {
          await subscription?.unsubscribe();
          if (request !== revision) return;
          subscription = null;
          localStorage.removeItem(keyName);
        } catch {}
      }
      const label = Notification.permission === 'denied' ? 'pushBlocked'
        : error.code === 'push-endpoint' ? 'pushProviderUnsupported' : 'pushChangeFailed';
      status.textContent = t(label);
    } finally {
      if (request === revision) {
        busy = false;
        paint();
      }
    }
  });

  summaryToggle.addEventListener('change', async () => {
    if (busy || summaryToggle.disabled) return;
    const request = revision;
    const previous = includeSummary;
    includeSummary = summaryToggle.checked;
    busy = true;
    paint();
    try {
      const config = await api('/api/push', 'POST', { device: device(), includeSummary });
      if (request !== revision) return;
      includeSummary = config.includeSummary;
      describe();
    } catch {
      if (request !== revision) return;
      includeSummary = previous;
      status.textContent = t('pushChangeFailed');
    } finally {
      if (request === revision) {
        busy = false;
        paint();
      }
    }
  });

  return {
    refresh,
    device,
    reset() {
      revision++;
      subscription = publicKey = includeSummary = undefined;
      enabled = busy = false;
      status.textContent = '';
      paint();
    },
    async clearBrowser() {
      if (!device() || !isSupported()) return;
      try {
        const registered = await navigator.serviceWorker.getRegistration();
        if (!registered) return;
        for (const notification of await registered.getNotifications()) {
          if (notification.tag.startsWith('#completion=')) notification.close();
        }
        const current = await registered.pushManager.getSubscription();
        await current?.unsubscribe();
      } catch {}
    },
  };
}
