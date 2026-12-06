import assert from 'node:assert/strict';
import test from 'node:test';
import { mountPushSettings } from '../public/push-settings.js';

function replaceGlobal(name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  return () => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name];
}

test('background notification setup asks permission before subscribing and explains dismissal', async (t) => {
  const events = [];
  const elements = new Map();
  for (const id of ['#push-status', '#push-toggle', '#push-summary-row', '#push-summary']) {
    const listeners = new Map();
    elements.set(id, {
      checked: false,
      disabled: false,
      hidden: false,
      textContent: '',
      addEventListener: (type, listener) => listeners.set(type, listener),
      async fire(type) { await listeners.get(type)?.(); },
    });
  }
  const root = { querySelector: (selector) => elements.get(selector) };
  const status = elements.get('#push-status');
  const button = elements.get('#push-toggle');
  const permission = { value: 'default', answer: 'granted' };
  const notification = {
    get permission() { return permission.value; },
    async requestPermission() {
      events.push('permission');
      permission.value = permission.answer;
      return permission.answer;
    },
  };
  const storage = new Map();
  const subscription = {
    options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
    toJSON: () => ({ endpoint: 'https://push.example/subscription', keys: { p256dh: 'fixture', auth: 'fixture' } }),
    async unsubscribe() { return true; },
  };
  const registration = { active: {}, pushManager: {
    async getSubscription() { return null; },
    async subscribe() { events.push('subscribe'); return subscription; },
  } };
  const restore = [
    replaceGlobal('window', { isSecureContext: true, PushManager: function PushManager() {}, Notification: true }),
    replaceGlobal('navigator', { serviceWorker: {} }),
    replaceGlobal('Notification', notification),
    replaceGlobal('localStorage', {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    }),
  ];
  t.after(() => restore.reverse().forEach((undo) => undo()));

  const api = async (path, method = 'GET') => {
    if (path === '/api/push' && method === 'GET') return { enabled: false, publicKey: 'AQID' };
    if (path === '/api/push' && method === 'POST') return { includeSummary: false };
    assert.fail(`unexpected API request: ${method} ${path}`);
  };
  const translate = (key) => ({
    pushEnable: 'Enable', pushDisable: 'Disable', pushChecking: 'Checking', pushDisabled: 'Disabled',
    pushPermissionRequest: 'Allow notifications in the browser prompt.',
    pushPermissionDismissed: 'Permission was not granted. Tap Enable to try again.',
    pushBlocked: 'Notifications are blocked.', pushEnabled: 'Enabled', pushChangeFailed: 'Failed',
    pushProviderUnsupported: 'Provider unsupported',
  })[key] ?? key;

  const settings = mountPushSettings(root, { api, t: translate, worker: async () => registration });
  await settings.refresh();
  assert.equal(button.disabled, false);

  permission.answer = 'default';
  await button.fire('click');
  assert.equal(status.textContent, 'Permission was not granted. Tap Enable to try again.');
  assert.deepEqual(events, ['permission']);

  permission.answer = 'granted';
  await button.fire('click');
  assert.deepEqual(events, ['permission', 'permission', 'subscribe']);
  assert.equal(status.textContent, 'Enabled');
});
