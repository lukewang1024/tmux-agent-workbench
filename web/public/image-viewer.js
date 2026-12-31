import { addCodeToolbars } from './code-block.js?v=WORKBENCH_CACHE_VERSION';
import { bindBackButton, button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const inset = 16;
const maxZoom = 4;
const zoomStep = 1.4;
const viewers = new Set();

export function embeddedImageURL(href, base) {
  if (typeof href !== 'string' || !href) return null;
  try {
    const url = new URL(href.startsWith('//') ? 'https:' + href : href, base);
    if (url.protocol === 'https:' && !url.username && !url.password) return url;
    if (url.protocol === 'data:' && href.length <= 1024 * 1024
        && /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z\d+/=]+$/i.test(href)) return url;
  } catch { /* Leave the alternative text in the preview. */ }
  return null;
}

function viewImage(image, opener, t) {
  openImageViewer(image, { label: image.alt || t('attachedImage'), closeLabel: t('closeImage'), opener, t });
}

export function imagePreviewButton(image, t, canOpen) {
  const preview = button('', 'image-preview', () => {
    if (!canOpen || canOpen()) viewImage(image, preview, t);
  });
  preview.dataset.tooltip = t('openImage');
  preview.setAttribute('aria-label', preview.dataset.tooltip);
  preview.setAttribute('aria-haspopup', 'dialog');
  image.draggable = false;
  image.replaceWith(preview);
  preview.append(image);
  return preview;
}

export function prepareEmbeddedImage(image, url, t, canLoad = () => true) {
  image.removeAttribute('src');
  image.removeAttribute('srcset');
  if (!url) {
    image.replaceWith(image.alt);
    return;
  }
  if (url.protocol === 'data:') {
    bindMarkdownImage(image, t);
    image.src = url.href;
    return;
  }

  const link = image.closest('a[href]');
  const placeholder = image.ownerDocument.createTextNode(image.alt);
  const load = button(t('loadExternalImage', { host: url.host }), 'secondary embedded-image-load', (event) => {
    if (!event.isTrusted || !load.isConnected || !canLoad()) return;
    event.stopPropagation();
    const focused = load.ownerDocument.activeElement === load;
    if (link) {
      placeholder.replaceWith(image);
      load.remove();
    } else load.replaceWith(image);
    const preview = bindMarkdownImage(image, t);
    image.src = url.href;
    if (focused) (link || preview).focus({ preventScroll: true });
  });
  if (link) {
    image.replaceWith(placeholder);
    link.after(load);
  } else {
    if (image.alt) load.prepend(image.alt + ' · ');
    image.replaceWith(load);
  }
}

export function renderMarkdownContent(body, html, t, canLoad) {
  const template = body.ownerDocument.createElement('template');
  template.innerHTML = html;
  for (const image of template.content.querySelectorAll('img[src]')) {
    prepareEmbeddedImage(image, embeddedImageURL(image.getAttribute('src')), t, canLoad);
  }
  addCodeToolbars(template.content, t);
  body.append(template.content);
}

export function closeImageViewers() {
  for (const close of viewers) close(false);
}

export function bindMarkdownImage(image, t) {
  image.referrerPolicy = 'no-referrer';
  image.loading = 'lazy';
  image.decoding = 'async';
  const link = image.closest('a[href]');
  if (!link) return imagePreviewButton(image, t);
  image.classList.add('linked-preview-image');
  if (link.childElementCount === 1 && !link.textContent.trim()) link.setAttribute('aria-haspopup', 'dialog');
  link.addEventListener('click', (event) => {
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !image.naturalWidth) return;
    if (event.target !== image && (event.detail || link.childElementCount !== 1 || link.textContent.trim())) return;
    event.preventDefault();
    event.stopPropagation();
    viewImage(image, link, t);
  });
  return image;
}

function iconButton(icon, label, action) {
  const control = button('', 'row-action', action);
  control.dataset.tooltip = label;
  control.setAttribute('aria-label', label);
  control.append(glyph(icon));
  return control;
}

export function openImageViewer(image, { width = image.naturalWidth, height = image.naturalHeight, label, closeLabel, t, opener }) {
  if (!(width > 0 && height > 0)) return;
  const dialog = make('dialog', 'image-viewer');
  dialog.setAttribute('aria-label', label);
  const header = make('header', 'toolbar image-viewer-toolbar');
  const back = make('button');
  back.type = 'button';
  back.setAttribute('aria-label', closeLabel);
  bindBackButton(back, () => dialog.close());
  const name = make('h2', 'image-viewer-title', label);
  const controls = make('div', 'image-viewer-controls');
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', t('viewerZoom'));
  const zoomOut = iconButton('minus', t('viewerZoomOut'), () => zoom(zoomState.getScale() / zoomStep));
  const zoomIn = iconButton('plus', t('viewerZoomIn'), () => zoom(zoomState.getScale() * zoomStep));
  const actual = button('1:1', 'row-action image-viewer-actual', () => zoom(1));
  actual.dataset.tooltip = t('viewerActualSize');
  actual.setAttribute('aria-label', actual.dataset.tooltip);
  const fitButton = iconButton('fit-diagram', t('viewerFit'), fit);
  const scaleLabel = make('output', 'image-viewer-scale');
  const percent = new Intl.NumberFormat(document.documentElement.lang, { style: 'percent' });
  controls.append(zoomOut, scaleLabel, zoomIn, actual, fitButton);
  header.append(back, name, controls);

  const viewport = make('div', 'image-viewer-viewport');
  viewport.tabIndex = 0;
  viewport.setAttribute('aria-label', label);
  const plane = image.cloneNode();
  plane.className = 'image-viewer-plane';
  plane.width = width;
  plane.height = height;
  plane.loading = 'eager';
  plane.draggable = false;
  viewport.append(plane);
  dialog.append(header, viewport);
  document.body.append(dialog);
  dialog.autofocus = true;
  dialog.showModal();
  const shortcuts = new AbortController();
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !dialog.open) return;
    event.preventDefault();
    event.stopPropagation();
    dialog.close();
  }, { capture: true, signal: shortcuts.signal });

  let fitScale;
  const zoomState = window.Panzoom(plane, {
    canvas: true, minScale: 0.001, maxScale: maxZoom, panOnlyWhenZoomed: true, cursor: 'grab',
  });

  function paintControls() {
    const scale = zoomState.getScale();
    zoomOut.disabled = scale <= fitScale;
    zoomIn.disabled = scale >= maxZoom;
    scaleLabel.value = percent.format(scale);
  }

  function keepInView() {
    const scale = zoomState.getScale();
    const pan = zoomState.getPan();
    const bound = (value, size, available) => {
      const limit = Math.max(0, (size * scale + inset * 2 - available) / 2) / scale;
      return Math.max(-limit, Math.min(limit, value));
    };
    zoomState.pan(bound(pan.x, width, viewport.clientWidth), bound(pan.y, height, viewport.clientHeight), { force: true });
  }

  function fit() {
    zoomState.zoom(fitScale);
    zoomState.pan(0, 0, { force: true });
  }

  function resize() {
    const { clientWidth, clientHeight } = viewport;
    if (!clientWidth || !clientHeight) return;
    const fitted = fitScale === undefined || zoomState.getScale() === fitScale;
    fitScale = Math.min(1, Math.max(1, clientWidth - inset * 2) / width, Math.max(1, clientHeight - inset * 2) / height);
    plane.style.marginLeft = (clientWidth - width) / 2 + 'px';
    plane.style.marginTop = (clientHeight - height) / 2 + 'px';
    zoomState.setOptions({ minScale: fitScale, startScale: fitScale });
    if (fitted || zoomState.getScale() <= fitScale) fit();
    else keepInView();
    paintControls();
  }

  function zoom(scale) {
    const rect = viewport.getBoundingClientRect();
    zoomState.zoomToPoint(Math.max(fitScale, Math.min(maxZoom, scale)), {
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
    });
    keepInView();
  }

  plane.addEventListener('panzoomchange', paintControls);
  plane.addEventListener('panzoomend', keepInView);
  viewport.addEventListener('wheel', zoomState.zoomWithWheel, { passive: false });
  viewport.addEventListener('keydown', (event) => {
    const step = 44 / zoomState.getScale();
    const offset = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[event.key];
    if (!offset) return;
    event.preventDefault();
    zoomState.pan(...offset, { relative: true });
    keepInView();
  });
  const observer = new ResizeObserver(resize);
  observer.observe(viewport);
  resize();

  function close(returnFocus) {
    if (!viewers.delete(close)) return;
    if (dialog.open) dialog.close();
    shortcuts.abort();
    observer.disconnect();
    zoomState.destroy();
    dialog.remove();
    if (returnFocus && opener.isConnected) opener.focus({ preventScroll: true });
  }
  viewers.add(close);
  dialog.addEventListener('close', () => close(true), { once: true });
}
