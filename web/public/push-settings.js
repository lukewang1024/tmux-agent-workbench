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
  let registration;
  let subscription;
  let publicKey;
  let enabled = false;
  let busy = false;

  function paint() {
    button.textContent = t(enabled ? 'pushDisable' : 'pushEnable');
    button.disabled = busy || !publicKey || (!enabled && Notification.permission === 'denied');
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
      const id = device();
      const path = '/api/push' + (id ? '?' + new URLSearchParams({ device: id }) : '');
      const config = await api(path);
      subscription = await registration.pushManager.getSubscription();
      enabled = Boolean(config.enabled && subscription && Notification.permission === 'granted'
        && config.endpointId === await endpointId(subscription));
      if (config.enabled && !enabled) await api('/api/push', 'DELETE', { device: id });
      publicKey = config.publicKey;
      describe();
    } catch {
      status.textContent = t('pushUnavailable');
    } finally {
      busy = false;
      paint();
    }
  }

  button.addEventListener('click', async () => {
    if (busy || !publicKey) return;
    busy = true;
    paint();
    try {
      if (enabled) {
        await api('/api/push', 'DELETE', { device: device() });
        enabled = false;
        if (subscription && await subscription.unsubscribe().catch(() => false)) subscription = null;
      } else {
        const id = device() || crypto.randomUUID();
        localStorage.setItem(keyName, id);
        const applicationServerKey = vapidBytes(publicKey);
        const currentKey = new Uint8Array(subscription?.options?.applicationServerKey);
        if (subscription && (currentKey.length !== applicationServerKey.length
            || currentKey.some((byte, index) => byte !== applicationServerKey[index]))) {
          await subscription.unsubscribe();
          subscription = null;
        }
        // subscribe() can prompt for permission. Call it from this button's gesture.
        subscription ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
        await api('/api/push', 'POST', { device: id, subscription: subscription.toJSON() });
        enabled = true;
      }
      describe();
    } catch (error) {
      if (error.code === 'push-owner') {
        // The browser kept a subscription made with another passkey.
        // A new explicit opt-in can use a fresh endpoint and device ID.
        try {
          await subscription?.unsubscribe();
          subscription = null;
          localStorage.removeItem(keyName);
        } catch {}
      }
      const label = Notification.permission === 'denied' ? 'pushBlocked'
        : error.code === 'push-endpoint' ? 'pushProviderUnsupported' : 'pushChangeFailed';
      status.textContent = t(label);
    } finally {
      busy = false;
      paint();
    }
  });

  return {
    refresh,
    device,
    async clearBrowser() {
      if (!device() || !isSupported()) return;
      try {
        const registered = await navigator.serviceWorker.getRegistration();
        const current = await registered?.pushManager.getSubscription();
        await current?.unsubscribe();
      } catch {}
    },
  };
}
