'use strict';

const version = 'WORKBENCH_CACHE_VERSION';
const cacheName = 'workbench-shell-' + version;
const files = ['/', '/app.js', ...WORKBENCH_BROWSER_MODULES, '/reset.css', '/style.css', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png',
  '/manifest-light.webmanifest', '/manifest-dark.webmanifest',
  ...WORKBENCH_PROVIDER_ASSETS,
  '/vendor/passkeys.js', '/vendor/xterm.js', '/vendor/xterm.css', '/vendor/fit.js', '/vendor/markdown-it.js',
  '/vendor/readability.js', '/vendor/highlight.js', '/vendor/panzoom.js'];
const shell = new Set(files);
const workspacePath = new RegExp('WORKBENCH_WORKSPACE_PATH');
const liveBranding = new Set(['/manifest.webmanifest', '/manifest-light.webmanifest', '/manifest-dark.webmanifest', '/icon-192.png', '/icon-512.png']);
const appPage = (path) => path === '/' || workspacePath.test(path);

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(cacheName).then((cache) => cache.addAll(files)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys
    .filter((key) => key.startsWith('workbench-shell-') && key !== cacheName)
    .map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener('message', (event) => {
  if (event.data === 'workbench-version') event.source?.postMessage({ type: 'workbench-version', version });
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  const navigation = request.mode === 'navigate' && appPage(url.pathname);
  if (request.method !== 'GET' || url.origin !== location.origin || (!navigation && !shell.has(url.pathname))) return;
  if (!navigation && url.search && url.search !== '?v=' + version) return;
  event.respondWith(caches.open(cacheName).then(async (cache) => {
    if (!navigation && liveBranding.has(url.pathname)) {
      try {
        const response = await fetch(request);
        if (response.ok) await cache.put(url.pathname, response.clone());
        return response;
      } catch {
        return cache.match(url.pathname) || Response.error();
      }
    }
    if (navigation) {
      try {
        const response = await fetch(request, { signal: AbortSignal.timeout(2500) });
        if (response.ok) return response;
      } catch {
        // An installed app can still open its shell while the tunnel is down.
      }
    }
    const cached = await cache.match(navigation ? '/' : url.pathname);
    return cached || (navigation ? Response.error() : fetch(request));
  }));
});

function completionLink(href) {
  if (typeof href === 'string' && href.length <= 513 && href.startsWith('/#completion=')) {
    return new URL(href, self.location.origin);
  }
}

self.addEventListener('push', (event) => {
  let data;
  try { data = event.data?.json(); } catch { return; }
  const url = completionLink(data?.url);
  if (!url || typeof data.title !== 'string' || !data.title.trim() || data.title.length > 300) return;
  const body = typeof data.body === 'string' && data.body.length <= 320 ? data.body : undefined;
  event.waitUntil(self.registration.showNotification(data.title, {
    ...(body && { body }), icon: '/icon-192.png', tag: url.hash, data: { href: url.pathname + url.hash },
  }));
});

self.addEventListener('notificationclick', (event) => {
  const url = completionLink(event.notification.data?.href);
  if (!url) return;
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window' });
    for (const client of windows) {
      const candidate = new URL(client.url);
      if (candidate.origin !== url.origin || !appPage(candidate.pathname)) continue;
      try {
        const focused = await client.focus();
        focused.postMessage({ type: 'workbench-completion', href: url.pathname + url.hash });
        return;
      } catch {}
    }
    await self.clients.openWindow(url.href);
  })());
});
