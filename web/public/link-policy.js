export const linkModes = ['balanced', 'browser', 'iframe'];
const preferenceKey = 'workbench.link-opening';
export const webDevMirror = 'web.developers.google.cn';
export const androidOrigin = 'https://developer.android.com';
export const androidMirrorHost = 'developer.android.google.cn';
const androidMirror = 'https://' + androidMirrorHost;
const githubOrigin = 'https://github.com';
const githubDocsOrigin = 'https://docs.github.com';
const mdnOrigin = 'https://developer.mozilla.org';
const readerOrigins = ['https://web.dev', 'https://' + webDevMirror];
const githubSections = new Set(['apps', 'collections', 'features', 'marketplace', 'orgs', 'settings', 'topics']);

// Browser-only rules apply to the domain and all of its subdomains.
const browserOnlyDomains = ['feishu.cn', 'feishuapp.cn', 'larkoffice.com', 'larksuite.com', 'cloud.bytedance.net'];
const appLinkClients = new Map([
  ['applink.feishu.cn', { host: 'applink.feishu.cn', label: 'openInFeishu' }],
  ['applink.larkoffice.com', { host: 'applink.feishu.cn', label: 'openInFeishu' }],
  ['applink.larksuite.com', { host: 'applink.larksuite.com', label: 'openInLark' }],
]);
const appLinkPaths = new Set([
  '/client/calendar/open',
  '/client/chat/chatter/add_by_link',
  '/client/chat/open',
  '/client/message/link/open',
  '/client/op/open',
  '/client/web_url/open',
]);
const previewAllowlist = new Map([
  [githubOrigin, githubSource],
  [githubDocsOrigin, githubDocsSource],
  [mdnOrigin, mdnSource],
  [androidOrigin, androidSource],
  [androidMirror, androidSource],
  ...readerOrigins.map((origin) => [origin, readerSource]),
]);

function secureWebViewURL(value) {
  if (!value || !/^https:\/\/[^/?#]/i.test(value) || /[\\\x00-\x20\x7f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

export function appLinkClient(href) {
  if (typeof href !== 'string' || /[\\\x00-\x20\x7f]|%(?:[01][\da-f]|7f)|%(?![\da-f]{2})/i.test(href)) return null;
  const match = /^https:\/\/([^/?#]+)(\/[^?#]*)([?#].*)?$/i.exec(href);
  if (!match) return null;
  const [, host, path, suffix = ''] = match;
  const client = appLinkClients.get(host.toLowerCase());
  if (!client || !appLinkPaths.has(path)) return null;
  const { searchParams } = new URL(href);
  // The landing page selects a different protocol for branded clients.
  if (searchParams.has('brand_t') || searchParams.getAll('lk_unique').includes('true')) return null;
  if (path === '/client/web_url/open') {
    const urls = searchParams.getAll('url');
    if (urls.length !== 1 || !secureWebViewURL(urls[0])) return null;
  }
  // Match the official launcher's regional host and keep the original encoding.
  return { href: 'lark://' + client.host + path + suffix, label: client.label };
}

export function linkPreviewSource(url, mode = 'balanced') {
  if (mode === 'browser' || url.username || url.password || !['https:', 'http:'].includes(url.protocol)) return null;
  const host = url.hostname.replace(/\.$/, '');
  if (browserOnlyDomains.some((domain) => host === domain || host.endsWith('.' + domain))) return null;
  return previewAllowlist.get(url.origin)?.(url) ?? (mode === 'iframe' ? { kind: 'iframe' } : null);
}

export function linkPreference() {
  try {
    const mode = localStorage.getItem(preferenceKey);
    if (linkModes.includes(mode)) return mode;
  } catch { /* Storage may be disabled. */ }
  return 'balanced';
}

export function saveLinkPreference(mode) {
  try { localStorage.setItem(preferenceKey, mode); } catch { /* Keep the current preference for this page. */ }
}

export function readerURL(url) {
  if (!readerOrigins.includes(url.origin) || url.username || url.password
      || url.pathname.length > 1024 || !/^\/(?:articles|learn)(?:\/[a-z\d_-]+)+\/?$/i.test(url.pathname)) return null;
  const result = new URL(url.pathname, url.origin);
  const language = url.searchParams.get('hl');
  if (/^[a-z]{2,3}(?:-[a-z\d]{2,8})*$/i.test(language || '')) result.searchParams.set('hl', language);
  return result;
}

export function githubMarkdownURL(path) {
  if (typeof path !== 'string' || path.length > 4096 || /[%](?:2f|5c|00)|[\\\x00-\x20\x7f?#]/i.test(path)) return null;
  const match = /^\/([a-z\d-]{1,39}\/[a-z\d_.-]{1,100})\/blob\/((?:[^/]+\/)+[^/]+\.(?:md|markdown))$/i.exec(path);
  if (!match) return null;
  const rawPath = '/' + match[1] + '/' + match[2];
  const url = new URL(rawPath, 'https://raw.githubusercontent.com');
  return url.pathname === rawPath ? url : null;
}

export function githubMarkdownEndpoint(path) {
  return '/api/github-markdown?' + new URLSearchParams({ path });
}

function githubSource({ pathname }) {
  const raw = githubMarkdownURL(pathname);
  if (raw) {
    return { kind: 'article', endpoint: githubMarkdownEndpoint(pathname),
      mime: 'text/plain', raw: raw.href };
  }
  const match = /^\/([a-z\d-]{1,39})\/([a-z\d_.-]{1,100})(?:\/pull\/([1-9]\d{0,14})\/files)?\/?$/i.exec(pathname);
  if (!match) return null;
  const [, owner, repo, pull] = match;
  if (githubSections.has(owner.toLowerCase())) return null;
  const endpoint = 'https://api.github.com/repos/' + owner + '/' + repo;
  if (!pull) return { kind: 'readme', endpoint: endpoint + '/readme' };
  return { kind: 'diff', label: owner + '/' + repo + ' #' + pull,
    endpoint: endpoint + '/pulls/' + pull + '/files' };
}

function githubDocsSource({ pathname }) {
  if (!/^\/[a-z]{2}(?:-[a-z]{2})?(?:\/[a-z\d][a-z\d.@_-]*){2,}\/?$/i.test(pathname)) return null;
  const endpoint = githubDocsOrigin + '/api/article/body?' + new URLSearchParams({ pathname: pathname.replace(/\/$/, '') });
  return { kind: 'article', endpoint, mime: 'text/markdown' };
}

function mdnSource({ pathname }) {
  const match = /^\/([a-z]{2}(?:-[a-z]{2})?)\/docs\/([a-z\d_-]+(?:\/[a-z\d_.-]+)*)\/?$/i.exec(pathname);
  if (!match) return null;
  const [, language, slug] = match.map((part) => part.toLowerCase());
  const repo = language === 'en-us' ? 'content' : 'translated-content';
  const endpoint = 'https://raw.githubusercontent.com/mdn/' + repo + '/main/files/' + language + '/' + slug + '/index.md';
  return { kind: 'article', endpoint, mime: 'text/plain', mdn: true };
}

function androidSource({ pathname }) {
  const endpoint = '/api/android-doc?' + new URLSearchParams({ path: pathname });
  return { kind: 'article', endpoint, mime: 'text/markdown', android: true };
}

function readerSource(url) {
  const reader = readerURL(url);
  if (!reader) return null;
  return { kind: 'reader', endpoint: '/api/reader-source?' + new URLSearchParams({ url: reader.href }) };
}

export function workspaceLink(href) {
  if (typeof href !== 'string' || !href || href.length > 8192 || /^[?#]|^\/\//.test(href)) return null;
  let address = href;
  if (/^[a-z][a-z\d+.-]*:/i.test(href)) {
    // A relative filename with a line suffix is also a valid Workbench link.
    if (!/^file:/i.test(href)) {
      if (!/^[^:/?#]+:\d+(?::\d+)?(?:#.*)?$/.test(href)) return null;
    } else {
      let url;
      try { url = new URL(href); } catch { return null; }
      if (url.hostname || url.search || !url.pathname.startsWith('/')) return null;
      address = url.pathname + url.hash;
    }
  }
  const [encoded, fragment] = address.split('#', 2);
  if (!encoded || encoded.includes('?')) return null;
  const suffix = /:(\d+)(?::\d+)?$/.exec(encoded);
  const line = Number(/^L(\d+)(?:-L?\d+)?$/i.exec(fragment || '')?.[1] || suffix?.[1]) || null;
  let path;
  try { path = decodeURIComponent(suffix ? encoded.slice(0, suffix.index) : encoded); } catch { return null; }
  if (!path || /[\x00-\x1f\x7f\\]/.test(path) || path.startsWith('//')) return null;
  return { path, line: Number.isSafeInteger(line) && line > 0 ? line : null };
}
