import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { embeddedImageURL, prepareEmbeddedImage } from './image-viewer.js?v=WORKBENCH_CACHE_VERSION';

const allowed = new Set(['a', 'article', 'b', 'blockquote', 'br', 'caption', 'code', 'dd', 'del', 'div', 'dl', 'dt',
  'em', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'kbd', 'li', 'ol', 'p', 'pre',
  's', 'samp', 'section', 'small', 'span', 'strong', 'sub', 'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul']);
const omitted = new Set(['audio', 'base', 'embed', 'form', 'iframe', 'link', 'meta', 'noscript', 'object', 'script',
  'source', 'style', 'svg', 'template', 'title', 'video']);

function readerLink(href, url) {
  try {
    const target = new URL(href, url);
    if (['https:', 'http:'].includes(target.protocol) && !target.username && !target.password) return target.href;
  } catch { /* The label remains readable. */ }
  return null;
}

const imageMarker = 'data-workbench-image';

function appendReaderContent(parent, children, url, t) {
  for (const node of children) {
    if (node.nodeType === Node.TEXT_NODE) { parent.append(node.textContent); continue; }
    if (node.nodeType !== Node.ELEMENT_NODE || omitted.has(node.localName)) continue;
    if (!t && node.localName === 'img') {
      const alt = node.getAttribute('alt') || '';
      const source = embeddedImageURL(node.getAttribute('src'), url);
      if (source) {
        // Readability receives a text placeholder without a resource attribute.
        const placeholder = parent.ownerDocument.createElement('span');
        placeholder.setAttribute(imageMarker, source.href);
        placeholder.textContent = alt;
        parent.append(placeholder);
      } else parent.append(alt);
      continue;
    }
    if (t && node.localName === 'span' && node.hasAttribute(imageMarker)) {
      const image = parent.ownerDocument.createElement('img');
      image.alt = node.textContent;
      parent.append(image);
      prepareEmbeddedImage(image, embeddedImageURL(node.getAttribute(imageMarker)), t);
      continue;
    }
    if (!allowed.has(node.localName)) { appendReaderContent(parent, node.childNodes, url, t); continue; }
    const clean = parent.ownerDocument.createElement(node.localName);
    if (!t) {
      // Readability uses these attributes to find the main article.
      for (const attribute of ['id', 'class']) {
        if (node.hasAttribute(attribute)) clean.setAttribute(attribute, node.getAttribute(attribute));
      }
    }
    if (clean.localName === 'a' && node.hasAttribute('href')) {
      const target = readerLink(node.getAttribute('href'), url);
      if (target) clean.href = target;
    }
    parent.append(clean);
    appendReaderContent(clean, node.childNodes, url, t);
  }
}

export function readerArticle(html, url, t) {
  const doc = document.implementation.createHTMLDocument();
  const input = doc.createElement('template');
  input.innerHTML = html;
  doc.title = input.content.querySelector('title')?.textContent || '';
  appendReaderContent(doc.body, input.content.childNodes, url);
  const parsed = new window.Readability(doc, { maxElemsToParse: 15000, disableJSONLD: true }).parse();
  if (!parsed?.content || !parsed.textContent?.trim()) return null;
  const extracted = make('template');
  extracted.innerHTML = parsed.content;
  const article = make('article', 'message-content');
  if (parsed.title && !extracted.content.querySelector('h1')) article.append(make('h1', '', parsed.title));
  appendReaderContent(article, extracted.content.childNodes, url, t);
  return article;
}
