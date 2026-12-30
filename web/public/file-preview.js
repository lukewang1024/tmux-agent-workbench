import { addCodeToolbars } from './code-block.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { bindMarkdownImage, embeddedImageURL, prepareEmbeddedImage } from './image-viewer.js?v=WORKBENCH_CACHE_VERSION';
import { workspaceLink } from './link-policy.js?v=WORKBENCH_CACHE_VERSION';
import { diagramFigure, renderMarkdownDiagrams } from './mermaid-preview.js?v=WORKBENCH_CACHE_VERSION';

const rasterImageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');
const sourceAliases = { jsonl: 'json', bashrc: 'bash', zshrc: 'bash' };
const embeddedRaster = /^data:image\/(?:png|jpeg|gif|webp);base64,/i;
const maxPreviewImages = 24;

function workspaceImageType(file) {
  // Older connectors return SVG files as UTF-8 text.
  if (file.mime === 'image/svg+xml' || (file.mime === 'text/plain' && /\.svg$/i.test(file.name))) return 'image/svg+xml';
  if (rasterImageTypes.has(file.mime)) return file.mime;
}

export function renderMarkdownAtLine(markdown, text, line) {
  if (!line || line > text.split(/\r\n|\r|\n/).length) return markdown.render(text);
  const env = {};
  const tokens = markdown.parse(text, env);
  const requested = line - 1;
  let match;
  let closest = Infinity;
  let span = Infinity;
  for (const token of tokens) {
    if (!token.map || token.hidden || token.type === 'inline') continue;
    const [start, end] = token.map;
    const distance = Math.max(start - requested, requested - end + 1, 0);
    if (distance < closest || (distance === closest && end - start <= span)) {
      match = token;
      closest = distance;
      span = end - start;
    }
  }
  match?.attrSet('data-file-line', String(line));
  return markdown.renderer.render(tokens, markdown.options, env);
}

export function revealWorkspaceLine(page) {
  requestAnimationFrame(() => {
    const anchor = page.querySelector('[data-file-line-pending]');
    if (!anchor?.getClientRects().length || !page.clientHeight) return;
    const offset = anchor.getBoundingClientRect().top - page.getBoundingClientRect().top;
    page.scrollTop += offset - Math.max(12, (page.clientHeight - anchor.offsetHeight) / 2);
    delete anchor.dataset.fileLinePending;
  });
}

function renderSourceFile(text, name, line) {
  const contents = text.replace(/\r\n?/g, '\n');
  const lineCount = contents.split('\n').length;
  const view = make('div', 'workspace-file-source');
  const gutter = make('pre', 'workspace-file-gutter', Array.from({ length: lineCount }, (_, index) => index + 1).join('\n'));
  gutter.setAttribute('aria-hidden', 'true');
  const pre = make('pre', 'workspace-file-text');
  const code = make('code');
  const extension = name.toLowerCase().split('.').at(-1);
  const language = Object.hasOwn(sourceAliases, extension) ? sourceAliases[extension] : extension;
  const highlighter = window.hljs;
  if (highlighter?.getLanguage(language)) {
    code.innerHTML = highlighter.highlight(contents, { language, ignoreIllegals: true }).value;
  } else code.textContent = contents;
  pre.append(code);
  view.append(gutter, pre);
  if (line && line <= lineCount) {
    const highlight = make('mark', 'workspace-file-line');
    highlight.setAttribute('aria-hidden', 'true');
    highlight.dataset.fileLinePending = '';
    highlight.style.setProperty('--line-index', line - 1);
    view.prepend(highlight);
  }
  return view;
}

function workspaceImages(article, fragment, base, { source, readFile, t }) {
  const pending = [];
  for (const image of fragment.querySelectorAll('img[src]')) {
    const href = image.getAttribute('src');
    const external = embeddedImageURL(href, base);
    if (external) {
      prepareEmbeddedImage(image, external, t);
      continue;
    }
    const local = workspaceLink(href);
    if (!local || source.entry && (local.path.startsWith('/') || pending.length >= maxPreviewImages)) {
      image.replaceWith(image.alt);
      continue;
    }
    const url = new URL(encodePath(local.path), base);
    image.removeAttribute('src');
    pending.push({ image, preview: bindMarkdownImage(image, t), path: decodeURIComponent(url.pathname) });
  }
  if (!pending.length) return;
  requestAnimationFrame(async () => {
    for (const { image, preview, path } of pending) {
      if (!article.isConnected) return;
      try {
        const file = await (source.entry ? readArchiveMember(source, readFile, path.slice(1)) : readFile(source.target, path));
        if (!article.isConnected) return;
        const mime = workspaceImageType(file);
        if (mime) {
          image.addEventListener('error', () => preview.replaceWith(image.alt), { once: true });
          image.src = 'data:' + mime + ';base64,' + file.content;
        } else preview.replaceWith(image.alt);
      } catch {
        if (article.isConnected) preview.replaceWith(image.alt);
      }
    }
  });
}

function htmlImageReference(href) {
  if (/^[a-z][a-z\d+.-]*:|^[\\/]/i.test(href)) return null;
  try { return decodeURIComponent(href.split(/[?#]/, 1)[0]) || null; }
  catch { return null; }
}

function entryPath(path, base) {
  return decodeURIComponent(new URL(encodePath(path), base).pathname.slice(1));
}

async function readArchiveMember(source, readFile, entry) {
  const file = await readFile(source.target, source.path, { archiveEntry: entry, archiveVersion: source.archiveVersion });
  if (file.entry === entry) return file;
  throw new Error('The node did not return the requested archive entry.');
}

async function renderHtmlFile(text, file, source, { readFile, signal, onKeydown }) {
  const template = make('template');
  template.innerHTML = text;
  const content = template.content;
  for (const node of content.querySelectorAll('base, meta, link, script, iframe, frame, object, embed, portal')) node.remove();
  for (const node of content.querySelectorAll('[srcset]')) node.removeAttribute('srcset');
  for (const link of content.querySelectorAll('a, area')) {
    const href = link.getAttribute('href')?.trim();
    link.removeAttribute('href');
    link.removeAttribute('xlink:href');
    link.removeAttribute('target');
    link.removeAttribute('ping');
    link.removeAttribute('download');
    if (href?.startsWith('#')) link.setAttribute('href', 'about:srcdoc' + href);
    if (/^https?:\/\//i.test(href || '')) {
      link.setAttribute('href', href);
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    }
  }
  const images = new Map();
  for (const image of content.querySelectorAll('img[src]')) {
    const href = image.getAttribute('src').trim();
    if (embeddedRaster.test(href)) continue;
    image.removeAttribute('src');
    const ref = htmlImageReference(href);
    if (!ref || (!images.has(ref) && images.size >= maxPreviewImages)) continue;
    if (!images.has(ref)) images.set(ref, []);
    images.get(ref).push(image);
  }
  await Promise.all([...images].map(async ([ref, elements]) => {
    if (signal?.aborted) return;
    try {
      const image = await (source.entry
        ? readArchiveMember(source, readFile, entryPath(ref, 'file:///' + encodePath(source.entry)))
        : readFile(source.target, file.path, { htmlImage: ref }));
      if (!rasterImageTypes.has(image.mime) || signal?.aborted) return;
      for (const element of elements) element.src = 'data:' + image.mime + ';base64,' + image.content;
    } catch { /* Keep the document and the image's alternative text available. */ }
  }));
  const frame = make('iframe', 'link-frame');
  frame.title = file.name;
  frame.referrerPolicy = 'no-referrer';
  // The parent handles navigation shortcuts. The sandbox never runs file scripts.
  frame.setAttribute('sandbox', 'allow-same-origin allow-popups allow-popups-to-escape-sandbox');
  frame.addEventListener('load', () => frame.contentDocument?.addEventListener('keydown', onKeydown), { once: true });
  frame.srcdoc = '<!doctype html><html><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'
    + '</head><body>' + template.innerHTML + '</body></html>';
  return frame;
}

function renderArchive({ entries, truncated, version }, source, { t, openArchiveEntry }) {
  const tree = new Map();
  for (const path of entries) {
    const folder = path.endsWith('/');
    const segments = (folder ? path.slice(0, -1) : path).split('/');
    let children = tree;
    for (const [index, name] of segments.entries()) {
      const directory = index < segments.length - 1 || folder;
      const key = directory ? name + '/' : name;
      if (!children.has(key)) children.set(key, { name, path, children: directory ? new Map() : null });
      children = children.get(key).children;
    }
  }

  function list(entries, root = false) {
    const items = make('ul', 'archive-tree');
    const sorted = [...entries.values()].sort((a, b) =>
      Number(Boolean(b.children)) - Number(Boolean(a.children)) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const { name, path, children } of sorted) {
      const item = make('li');
      if (children) {
        const folder = make('details');
        folder.open = root && sorted.length === 1;
        const label = make('summary');
        label.append(glyph('next'), glyph('sessions'), make('span', '', name));
        folder.append(label);
        if (children.size) {
          if (folder.open) folder.append(list(children));
          else {
            const reveal = () => {
              if (!folder.open) return;
              folder.removeEventListener('toggle', reveal);
              folder.append(list(children));
            };
            folder.addEventListener('toggle', reveal);
          }
        }
        item.append(folder);
      } else if (version) {
        item.append(button(name, 'archive-tree-file', ({ currentTarget }) => {
          openArchiveEntry({ ...source, archiveVersion: version }, path, currentTarget);
        }));
      } else item.append(make('div', 'archive-tree-file', name));
      items.append(item);
    }
    return items;
  }

  const view = make('section', 'archive-preview');
  view.setAttribute('aria-label', t('archiveContents'));
  if (tree.size) view.append(list(tree, true));
  if (truncated) view.append(make('p', 'link-preview-status', t('archivePreviewLimited')));
  else if (!tree.size) view.append(make('p', 'link-preview-status', t('archiveEmpty')));
  return view;
}

export function renderWorkspaceFile(file, source, options) {
  const { fileMarkdown, openLink, readFile, t } = options;
  if (file.archive) return renderArchive(file.archive, source, options);
  const mime = workspaceImageType(file);
  if (mime) {
    const image = make('img', 'workspace-file-image');
    image.alt = file.name;
    image.src = 'data:' + mime + ';base64,' + file.content;
    return image;
  }
  const text = new TextDecoder().decode(Uint8Array.from(atob(file.content), (character) => character.charCodeAt(0)));
  if (!source.line && file.mime === 'text/html') return renderHtmlFile(text, file, source, options);
  if (!source.line && /\.(?:mmd|mermaid)$/i.test(file.name)) return diagramFigure(text, t);
  if (file.mime === 'text/markdown') {
    const article = make('article', 'message-content');
    const template = make('template');
    template.innerHTML = renderMarkdownAtLine(fileMarkdown, text, source.line);
    const marker = template.content.querySelector('[data-file-line]');
    if (marker) {
      let block = marker.closest('pre') || marker;
      if (marker.matches('pre > code.language-mermaid')) {
        // Diagram rendering replaces the pre element. Keep the line target around it.
        const wrapper = make('div');
        block.replaceWith(wrapper);
        wrapper.append(block);
        block = wrapper;
      }
      block.classList.add('workspace-markdown-line');
      block.dataset.fileLinePending = '';
    }
    const base = source.entry ? 'file:///' + encodePath(source.entry) : 'file://' + encodePath(file.path);
    workspaceImages(article, template.content, base, { source, readFile, t });
    const archiveLinks = new WeakMap();
    for (const link of template.content.querySelectorAll('a[href]')) {
      const href = link.getAttribute('href');
      const local = workspaceLink(href);
      if (source.entry && local) {
        if (local.path.startsWith('/')) { link.removeAttribute('href'); continue; }
        archiveLinks.set(link, { entry: entryPath(local.path, base), line: local.line });
        link.setAttribute('href', '#');
        continue;
      }
      if (source.entry && !/^(?:https?:|mailto:)/i.test(href)) { link.removeAttribute('href'); continue; }
      try {
        const target = new URL(local ? encodePath(local.path) : href, base);
        if (local?.line) target.hash = 'L' + local.line;
        link.href = target.href;
      } catch { link.removeAttribute('href'); }
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    renderMarkdownDiagrams(template.content, t);
    addCodeToolbars(template.content, t);
    article.append(template.content);
    article.addEventListener('click', (event) => {
      const link = event.target.closest('a[href]');
      const archived = archiveLinks.get(link);
      if (archived) {
        event.preventDefault();
        options.openArchiveEntry(source, archived.entry, link, archived.line);
        return;
      }
      if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      if (link && openLink(link, source.target)) event.preventDefault();
    });
    return article;
  }
  return renderSourceFile(text, file.name, source.line);
}
