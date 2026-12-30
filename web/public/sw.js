'use strict';

const version = 'WORKBENCH_CACHE_VERSION';
const cachePrefix = 'workbench-shell-';
const cacheName = cachePrefix + version;
const versionHeader = 'x-workbench-asset-version';
const versionQuery = '?v=' + version;
const files = ['/', '/app.js', ...WORKBENCH_BROWSER_MODULES, '/reset.css', '/style.css', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png',
  '/manifest-light.webmanifest', '/manifest-dark.webmanifest',
  ...WORKBENCH_PROVIDER_ASSETS,
  ...WORKBENCH_MATH_FONTS, '/vendor/katex.js', '/vendor/katex.css',
  '/vendor/passkeys.js', '/vendor/xterm.js', '/vendor/xterm.css', '/vendor/fit.js', '/vendor/terminal-unicode.js', '/vendor/markdown-it.js',
  '/vendor/readability.js', '/vendor/highlight.js', '/vendor/panzoom.js', '/vendor/zxing.js'];
const shell = new Set(files);
const workspacePath = new RegExp('WORKBENCH_WORKSPACE_PATH');
const liveBranding = new Set(['/manifest.webmanifest', '/manifest-light.webmanifest', '/manifest-dark.webmanifest', '/icon-192.png', '/icon-512.png']);
const appPage = (path) => path === '/' || workspacePath.test(path);

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const existing = await caches.has(cacheName);
    const cache = await caches.open(cacheName);
    const results = await Promise.allSettled(files.map(async (path) => {
      const response = await fetch(path, { cache: 'reload' });
      if (!response.ok || response.headers.get(versionHeader) !== version) {
        await response.body?.cancel();
        throw new Error('Workbench changed while downloading the app shell: ' + path);
      }
      await cache.put(path, response);
    }));
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) {
      if (!existing) await caches.delete(cacheName);
      throw failure.reason;
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const previous = (await caches.keys()).filter((key) => key.startsWith(cachePrefix) && key !== cacheName);
    // A document selected by the previous worker may still be loading its modules.
    await Promise.all(previous.slice(0, -1).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'workbench-version') event.source?.postMessage({ type: 'workbench-version', version });
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  const navigation = request.mode === 'navigate' && appPage(url.pathname);
  if (request.method !== 'GET' || url.origin !== location.origin) return;
  if (!navigation && url.search && url.search !== versionQuery) {
    const requestedVersion = /^\?v=([a-f0-9]{16})$/.exec(url.search)?.[1];
    if (requestedVersion) {
      event.respondWith(caches.match(url.pathname, { cacheName: cachePrefix + requestedVersion })
        .then((cached) => cached || fetch(request)));
    }
    return;
  }
  if (!navigation && !shell.has(url.pathname)) return;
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
      let response;
      try {
        response = await fetch(request, { signal: AbortSignal.timeout(2500) });
        if (response.ok && response.headers.get(versionHeader) === version) return response;
      } catch {
        // An installed app can still open its shell while the tunnel is down.
      }
      // Wait for the worker that has downloaded the new shell before opening its HTML.
      return (await cache.match('/')) || (response?.ok ? response : Response.error());
    }
    return (await cache.match(url.pathname)) || fetch(request);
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
