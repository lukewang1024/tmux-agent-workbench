import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { bindMarkdownImage, embeddedImageURL } from './image-viewer.js?v=WORKBENCH_CACHE_VERSION';
import { workspaceLink } from './link-policy.js?v=WORKBENCH_CACHE_VERSION';
import { diagramFigure, renderMarkdownDiagrams } from './mermaid-preview.js?v=WORKBENCH_CACHE_VERSION';

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');
const sourceAliases = { jsonl: 'json', bashrc: 'bash', zshrc: 'bash' };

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
    highlight.style.setProperty('--line-index', line - 1);
    view.prepend(highlight);
    requestAnimationFrame(() => highlight.scrollIntoView({ block: 'center', inline: 'nearest' }));
  }
  return view;
}

function workspaceImages(article, fragment, base, { source, readFile, t }) {
  const pending = [];
  for (const image of fragment.querySelectorAll('img[src]')) {
    const href = image.getAttribute('src');
    const external = embeddedImageURL(href, base);
    if (external) {
      bindMarkdownImage(image, t);
      image.src = external.href;
      continue;
    }
    const local = workspaceLink(href);
    if (!local) { image.replaceWith(image.alt); continue; }
    const url = new URL(encodePath(local.path), base);
    image.removeAttribute('src');
    pending.push({ image, preview: bindMarkdownImage(image, t), path: decodeURIComponent(url.pathname) });
  }
  if (!pending.length) return;
  requestAnimationFrame(async () => {
    for (const { image, preview, path } of pending) {
      if (!article.isConnected) return;
      try {
        const file = await readFile(source.target, path);
        if (!article.isConnected) return;
        if (imageTypes.has(file.mime)) image.src = 'data:' + file.mime + ';base64,' + file.content;
        else preview.replaceWith(image.alt);
      } catch {
        if (article.isConnected) preview.replaceWith(image.alt);
      }
    }
  });
}

export function renderWorkspaceFile(file, source, { fileMarkdown, openLink, readFile, t }) {
  if (imageTypes.has(file.mime)) {
    const image = make('img', 'workspace-file-image');
    image.alt = file.name;
    image.src = 'data:' + file.mime + ';base64,' + file.content;
    return image;
  }
  const text = new TextDecoder().decode(Uint8Array.from(atob(file.content), (character) => character.charCodeAt(0)));
  if (!source.line && /\.(?:mmd|mermaid)$/i.test(file.name)) return diagramFigure(text, t);
  if (file.mime === 'text/markdown' && !source.line) {
    const article = make('article', 'message-content');
    const template = make('template');
    template.innerHTML = fileMarkdown.render(text);
    const base = 'file://' + encodePath(file.path);
    workspaceImages(article, template.content, base, { source, readFile, t });
    for (const link of template.content.querySelectorAll('a[href]')) {
      const href = link.getAttribute('href');
      const local = workspaceLink(href);
      try {
        const target = new URL(local ? encodePath(local.path) : href, base);
        if (local?.line) target.hash = 'L' + local.line;
        link.href = target.href;
      } catch { link.removeAttribute('href'); }
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    renderMarkdownDiagrams(template.content, t);
    article.append(template.content);
    article.addEventListener('click', (event) => {
      if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.target.closest('a[href]');
      if (link && openLink(link, source.target)) event.preventDefault();
    });
    return article;
  }
  return renderSourceFile(text, file.name, source.line);
}
