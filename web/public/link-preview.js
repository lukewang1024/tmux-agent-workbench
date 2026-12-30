import { addCodeToolbars } from './code-block.js?v=WORKBENCH_CACHE_VERSION';
import { renderWorkspaceFile, revealWorkspaceLine } from './file-preview.js?v=WORKBENCH_CACHE_VERSION';
import { embeddedImageURL, prepareEmbeddedImage, renderMarkdownContent } from './image-viewer.js?v=WORKBENCH_CACHE_VERSION';
import { androidMirrorHost, androidOrigin, githubMarkdownEndpoint } from './link-policy.js?v=WORKBENCH_CACHE_VERSION';
import { diagramFigure, renderMarkdownDiagrams } from './mermaid-preview.js?v=WORKBENCH_CACHE_VERSION';
import { readerArticle } from './reader-preview.js?v=WORKBENCH_CACHE_VERSION';

const filesPerPage = 30;
const maxDiffPages = 3000 / filesPerPage;
const temporaryStatuses = new Set([408, 500, 502, 503, 504]);

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function action(label, click) {
  const button = element('button', 'secondary link-load-button', label);
  button.type = 'button';
  button.addEventListener('click', click);
  return button;
}

class PreviewError extends Error {}

export function previewResponseError(response, mime, endpoint) {
  if (response.ok && response.headers.get('content-type')?.split(';', 1)[0] === mime) return null;
  const github = String(endpoint).startsWith('https://api.github.com/');
  if (response.status === 429 || (github && response.status === 403
      && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) {
    return 'linkPreviewRateLimit';
  }
  if (temporaryStatuses.has(response.status)) return 'linkPreviewTemporary';
  return 'linkPreviewUnavailable';
}

async function publicContent(endpoint, accept, mime, { signal, onUnauthorized }) {
  let response;
  const sameOrigin = typeof endpoint === 'string' && endpoint.startsWith('/api/');
  try {
    response = await fetch(endpoint, {
      credentials: sameOrigin ? 'same-origin' : 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { accept },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
  } catch (error) {
    throw new PreviewError(error.name === 'TimeoutError' ? 'linkPreviewTemporary' : 'linkPreviewUnavailable');
  }
  if (sameOrigin && response.status === 401 && !signal.aborted) onUnauthorized();
  const error = previewResponseError(response, mime, endpoint);
  if (error) throw new PreviewError(error);
  return response;
}

async function loadContent(status, read, t, url) {
  status.textContent = t('loadingLinkPreview');
  try {
    status.replaceWith(...await read());
  } catch (error) {
    const known = error instanceof PreviewError;
    const message = known ? error.message : url ? 'linkPreviewUnavailable' : 'linkPreviewFailed';
    status.replaceChildren(element('p', '', t(message)));
    const actions = element('div', 'link-preview-actions');
    if (url) {
      const original = element('a', 'secondary link-load-button', t('openInBrowser'));
      original.href = url.href;
      original.target = '_blank';
      original.rel = 'noopener noreferrer';
      actions.append(original);
    }
    if (['linkPreviewTemporary', 'filePreviewFavoriteOffline'].includes(message) || (!known && !url)) {
      actions.append(action(t('retryLinkPreview'), () => loadContent(status, read, t, url)));
    }
    if (actions.childElementCount) status.append(actions);
  }
}

function statusBlock() {
  const status = element('div', 'link-preview-status');
  status.setAttribute('role', 'status');
  return status;
}

async function downloadWorkspaceFile(source, { downloadFile, signal }) {
  const chunks = [];
  let offset = 0;
  let expected;
  do {
    const part = await downloadFile(source.target, source.path, offset, expected?.version);
    if (signal.aborted) return;
    expected ??= { size: part.size, version: part.version, name: part.name };
    if (!Number.isSafeInteger(part.size) || part.size < 0 || part.size !== expected.size
        || typeof part.version !== 'string' || !part.version || part.version !== expected.version
        || typeof part.name !== 'string' || !part.name || part.name !== expected.name
        || typeof part.content !== 'string') throw new Error('Invalid file download response.');
    const bytes = Uint8Array.from(atob(part.content), (character) => character.charCodeAt(0));
    if (offset + bytes.length > expected.size || (!bytes.length && offset < expected.size)) {
      throw new Error('Incomplete file download.');
    }
    chunks.push(bytes);
    offset += bytes.length;
  } while (offset < expected.size);

  const url = URL.createObjectURL(new Blob(chunks, { type: 'application/octet-stream' }));
  try {
    const link = element('a');
    link.href = url;
    link.download = expected.name;
    link.click();
  } finally {
    // Let the browser consume the Blob URL after dispatching the download.
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

function fileDownloadPanel(source, options, message) {
  const { t, signal } = options;
  const status = statusBlock();
  const hint = message ? t(message) : '';
  const feedback = element('p', '', hint);
  feedback.hidden = !hint;
  const actions = element('div', 'link-preview-actions');
  const download = action(t(source.entry ? 'downloadArchive' : 'downloadFile'), async () => {
    download.disabled = true;
    feedback.hidden = false;
    feedback.textContent = t('fileDownloading');
    try {
      await downloadWorkspaceFile(source, options);
      feedback.textContent = hint;
      feedback.hidden = !hint;
    } catch (error) {
      if (signal.aborted) return;
      const key = error.code === 'unsupported_node_operation' || error.message === 'Unknown node operation.'
        ? 'fileDownloadUpdateNode' : error.status === 413 ? 'fileDownloadTooLarge' : 'fileDownloadFailed';
      feedback.textContent = t(key);
    } finally { download.disabled = false; }
  });
  actions.append(download);
  status.append(feedback, actions);
  return status;
}

function diffFile(file, t) {
  const details = element('details', 'link-diff-file');
  const summary = element('summary');
  const counts = element('span', 'link-diff-counts');
  counts.append(element('span', 'link-diff-add', '+' + file.additions), element('span', 'link-diff-remove', '−' + file.deletions));
  summary.append(element('span', 'link-diff-path', file.filename), counts);
  details.append(summary);
  details.addEventListener('toggle', () => {
    if (!details.open || details.childElementCount > 1) return;
    if (typeof file.patch !== 'string') {
      details.append(element('p', 'link-preview-status', t('githubPatchUnavailable')));
      return;
    }
    const patch = element('pre', 'link-diff-patch');
    const code = element('code');
    for (const line of file.patch.split('\n')) {
      const style = { '+': 'link-diff-add', '-': 'link-diff-remove', '@': 'link-diff-hunk' }[line[0]];
      code.append(element('span', style, line + '\n'));
    }
    patch.append(code);
    details.append(patch);
  });
  return details;
}

function renderDiff(page, source, url, t, readPublic) {
  const status = statusBlock();
  page.append(element('h2', 'link-diff-heading', source.label), status);
  async function read(number) {
    const endpoint = new URL(source.endpoint);
    endpoint.search = new URLSearchParams({ per_page: filesPerPage, page: number });
    const response = await readPublic(endpoint, 'application/vnd.github+json', 'application/json');
    const files = await response.json();
    const entries = files.map((file) => diffFile(file, t));
    if (!entries.length && number === 1) entries.push(element('p', 'link-preview-status', t('githubNoChanges')));
    if (number < maxDiffPages && /;\s*rel="next"/.test(response.headers.get('link') || '')) {
      const more = statusBlock();
      const loadMore = action(t('githubLoadFiles'), () => loadContent(more, () => read(number + 1), t, url));
      more.append(loadMore);
      entries.push(more);
    }
    return entries;
  }
  loadContent(status, () => read(1), t, url);
}

function linkFrame(label, sandbox) {
  const frame = element('iframe', 'link-frame');
  frame.title = label;
  frame.referrerPolicy = 'no-referrer';
  frame.setAttribute('sandbox', sandbox);
  return frame;
}

export function syncFrameAppearance(frameDocument) {
  const root = frameDocument?.documentElement;
  if (!root?.classList.contains('workbench-link-frame')) return;
  root.dataset.theme = document.documentElement.dataset.theme;
  root.dataset.motion = document.documentElement.dataset.motion;
}

function renderContentFrame(page, { label, onKeydown }, render) {
  // The parent builds the preview and owns its interactions. The frame runs no scripts.
  const frame = linkFrame(label, 'allow-same-origin allow-popups allow-popups-to-escape-sandbox');
  frame.srcdoc = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<main class="link-document scrollable" tabindex="0"></main>';
  frame.addEventListener('load', () => {
    const frameDocument = frame.contentDocument;
    const content = frameDocument?.querySelector('main');
    if (!content) return;
    frameDocument.documentElement.classList.add('workbench-link-frame');
    frameDocument.documentElement.lang = document.documentElement.lang;
    syncFrameAppearance(frameDocument);
    const policy = frameDocument.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = "default-src 'none'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; img-src data: https:";
    const style = frameDocument.createElement('link');
    style.rel = 'stylesheet';
    style.href = new URL('./style.css?v=WORKBENCH_CACHE_VERSION', import.meta.url).href;
    frameDocument.head.append(policy, style);
    frameDocument.addEventListener('keydown', onKeydown);
    render(content);
  }, { once: true });
  page.append(frame);
}

function articleSections(article) {
  const sections = new Map();
  for (const heading of article.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
    const slug = heading.textContent.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replace(/ /g, '-');
    let name = slug;
    for (let count = 1; sections.has(name); count++) name = slug + '-' + count;
    sections.set(name, heading);
  }
  return (hash) => {
    if (!hash) return false;
    let name;
    try { name = decodeURIComponent(hash.slice(1)); } catch { return false; }
    const heading = sections.get(name);
    heading?.scrollIntoView({ block: 'start' });
    return Boolean(heading);
  };
}

function mdnMarkdown(raw) {
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw);
  const title = /^title:[ \t]*([^\r\n]+)/m.exec(frontMatter?.[1] || '')?.[1].trim().replace(/^(['"])(.*)\1$/, '$2');
  const body = raw.slice(frontMatter?.[0].length || 0).replace(/{{\s*[\w]+(?:\(([^{}\r\n]*)\))?\s*}}/g, (_macro, args = '') => {
    const labels = [...args.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
    return labels[1] || labels[0] || '';
  });
  return title ? '# ' + title + '\n\n' + body : body;
}

function prepareImages(fragment, source, origin, t) {
  for (const image of fragment.querySelectorAll('img[src]')) {
    const base = source.raw || (source.mdn ? source.endpoint : origin);
    let url = embeddedImageURL(image.getAttribute('src'), base);
    if (source.android && url?.origin === androidOrigin) url.hostname = androidMirrorHost;
    if (url?.origin === 'https://github.com') {
      const rawPath = url.pathname.match(/^(\/[^/]+\/[^/]+)\/(?:blob|raw)(\/.+)$/);
      if (rawPath) url = new URL(rawPath[1] + rawPath[2], 'https://raw.githubusercontent.com');
    }
    prepareEmbeddedImage(image, url, t);
  }
}

let readmeMarkdown;

function renderReadme(raw, base) {
  if (!readmeMarkdown) {
    // Parse GitHub's inline HTML syntax, but omit raw HTML from the preview.
    readmeMarkdown = window.markdownit({ html: true, linkify: true });
    readmeMarkdown.renderer.rules.html_block = () => '';
    readmeMarkdown.renderer.rules.html_inline = () => '';
  }
  return { html: readmeMarkdown.render(raw), base };
}

async function readGitHubReadme(source, url, readPublic) {
  const repository = url.pathname.replace(/\/$/, '');
  const path = repository + '/blob/HEAD/README.md';
  const base = new URL(path, url.origin);
  try {
    const response = await readPublic(source.endpoint, 'application/vnd.github+json', 'application/json');
    const { content, encoding, size, name, html_url: htmlURL } = await response.json();
    if (encoding !== 'base64' || !content || size > 512 * 1024) throw new PreviewError('linkPreviewUnavailable');
    const raw = new TextDecoder().decode(Uint8Array.from(atob(content), (char) => char.charCodeAt(0)));
    const documentURL = typeof htmlURL === 'string' && htmlURL.toLowerCase().startsWith((url.origin + repository + '/blob/').toLowerCase())
      ? new URL(htmlURL) : base;
    if (!/\.(?:md|markdown|mdown|mkdn|mkd|mdwn)$/i.test(name)) return { plain: raw, base: documentURL };
    return renderReadme(raw, documentURL);
  } catch (error) {
    // Public root READMEs can also be fetched without the REST API's anonymous quota.
    try {
      const response = await readPublic(githubMarkdownEndpoint(path), 'text/plain');
      return renderReadme(await response.text(), base);
    } catch { throw error; }
  }
}

async function readArticle(source, url, markdown, readPublic) {
  if (source.kind === 'readme') return readGitHubReadme(source, url, readPublic);
  const response = await readPublic(source.endpoint, source.mime);
  const raw = await response.text();
  return { html: markdown.render(source.mdn ? mdnMarkdown(raw) : raw), base: url };
}

function bindArticleLinks(article, url, base, openLink) {
  const jump = articleSections(article);
  for (const link of article.querySelectorAll('a[href]')) {
    const href = link.getAttribute('href');
    let target;
    try { target = new URL(href, href.startsWith('#') ? url : base); } catch { continue; }
    link.href = target.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  article.addEventListener('click', (event) => {
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest('a[href]');
    if (!link) return;
    if ((link.origin === url.origin && link.pathname === url.pathname && jump(link.hash)) || openLink(link)) {
      event.preventDefault();
    }
  });
  requestAnimationFrame(() => jump(url.hash));
}

function renderArticle(page, source, url, { t, markdown, openLink }, readPublic) {
  const status = statusBlock();
  page.append(status);
  loadContent(status, async () => {
    if (source.kind === 'reader') {
      const response = await readPublic(source.endpoint, 'text/plain');
      const article = readerArticle(await response.text(), url, t);
      if (!article) throw new PreviewError('linkPreviewUnavailable');
      bindArticleLinks(article, url, url, openLink);
      return [article];
    }
    const { html, plain, base } = await readArticle(source, url, markdown, readPublic);
    const article = element('article', 'message-content');
    if (plain !== undefined) {
      const pre = element('pre');
      pre.append(element('code', '', plain));
      article.append(pre);
      addCodeToolbars(article, t);
      return [article];
    }
    const template = element('template');
    template.innerHTML = html;
    prepareImages(template.content, source, base, t);
    renderMarkdownDiagrams(template.content, t);
    addCodeToolbars(template.content, t);
    article.append(template.content);
    bindArticleLinks(article, url, base, openLink);
    return [article];
  }, t, url);
}

async function readFilePreview(source, readFile) {
  const { target, path, entry } = source;
  if (!entry) return readFile(target, path);

  const readEntry = (archiveVersion) => readFile(target, path, { archiveEntry: entry, archiveVersion });
  if (source.archiveVersion) {
    try {
      return await readEntry(source.archiveVersion);
    } catch (error) {
      if (error.code !== 'archive_changed') throw error;
    }
  }
  const { archive } = await readFile(target, path);
  if (!archive?.version) throw new PreviewError('archiveEntryChanged');
  const file = await readEntry(archive.version);
  source.archiveVersion = archive.version;
  return file;
}

export function createLinkPage(url, source, options) {
  const local = ['file', 'diagram', 'skill'].includes(source.kind);
  const page = element('section', local ? 'link-page link-document scrollable' : 'link-page link-framed');
  if (source.kind === 'diagram') {
    page.append(diagramFigure(source.text, options.t));
    return page;
  }
  if (source.kind === 'skill') {
    const status = statusBlock();
    page.append(status);
    loadContent(status, async () => {
      const response = await publicContent(source.endpoint, 'application/json', 'application/json', options);
      const { text } = await response.json();
      const article = element('article', 'message-content');
      renderMarkdownContent(article, options.fileMarkdown.render(text), options.t);
      for (const block of article.querySelectorAll('pre, table')) block.classList.add('scrollable');
      for (const link of article.querySelectorAll('a[href]')) {
        if (/^https?:\/\//i.test(link.getAttribute('href'))) {
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        } else link.removeAttribute('href');
      }
      return [article];
    }, options.t);
    return page;
  }
  if (source.kind === 'external') {
    const status = statusBlock();
    status.textContent = options.t('favoriteBrowserExternal');
    page.append(status);
    return page;
  }
  if (source.kind === 'iframe') {
    const status = statusBlock();
    const load = action(options.t('loadExternalPage', { host: url.host }), (event) => {
      if (!event.isTrusted || !load.isConnected) return;
      const frame = linkFrame(options.label, 'allow-scripts allow-forms');
      frame.src = url.href;
      if (options.favoritePreview) {
        const fallback = element('div', 'favorite-frame-fallback');
        const original = element('a', '', options.t('openInBrowser'));
        original.href = url.href;
        original.target = '_blank';
        original.rel = 'noopener noreferrer';
        fallback.append(element('span', '', options.t('favoriteBrowserEmbedHint')), original);
        page.classList.add('favorite-frame-page');
        status.replaceWith(fallback, frame);
      } else status.replaceWith(frame);
      frame.focus({ preventScroll: true });
    });
    status.append(load);
    if (options.favoritePreview) status.append(element('p', '', options.t('favoriteBrowserEmbedHint')));
    page.append(status);
    return page;
  }
  if (source.kind === 'file') {
    const status = statusBlock();
    const readFile = (target, path, args) => options.readFile(target, path, args, options.signal);
    page.append(status);
    loadContent(status, async () => {
      try {
        const file = await readFilePreview(source, readFile);
        if (source.entry && file.entry !== source.entry) throw new PreviewError('filePreviewUpdateNode');
        const content = await renderWorkspaceFile(file, source, { ...options, readFile });
        if (content instanceof HTMLIFrameElement) {
          page.classList.remove('link-document', 'scrollable');
          page.classList.add('link-framed');
        }
        if (source.line) revealWorkspaceLine(page);
        if (file.archive) return [fileDownloadPanel(source, options), content];
        return [content];
      } catch (error) {
        if (error.status === 413 || error.code === 'file_preview_unsupported') {
          const message = error.status === 413 ? 'filePreviewTooLarge' : 'filePreviewUnsupported';
          return [fileDownloadPanel(source, options, message)];
        }
        if (error instanceof PreviewError) throw error;
        const key = error.code === 'unsupported_node_operation' || error.message === 'Unknown node operation.' ? 'filePreviewUpdateNode'
          : source.target.favorite && [503, 504].includes(error.status) ? 'filePreviewFavoriteOffline'
          : error.code === 'archive_changed' ? 'archiveEntryChanged'
          : error.code === 'archive_entry_missing' ? 'archiveEntryMissing'
          : error.code === 'file_preview_outside' ? 'filePreviewOutside'
          : error.code === 'file_preview_access_denied' ? 'filePreviewAccessDenied'
          : { 403: 'filePreviewRestricted', 404: 'filePreviewMissing', 413: 'filePreviewTooLarge',
              415: 'filePreviewUnsupported', 503: 'linkPreviewTemporary' }[error.status];
        if (key) throw new PreviewError(key);
        throw error;
      }
    }, options.t);
    return page;
  }
  const readPublic = (endpoint, accept, mime = accept) => publicContent(endpoint, accept, mime, options);
  renderContentFrame(page, options, (content) => {
    if (source.kind === 'diff') renderDiff(content, source, url, options.t, readPublic);
    else renderArticle(content, source, url, options, readPublic);
  });
  return page;
}
