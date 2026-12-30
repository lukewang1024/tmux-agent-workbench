import { addCodeToolbars } from './code-block.js?v=WORKBENCH_CACHE_VERSION';
import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { imagePreviewButton, renderMarkdownContent } from './image-viewer.js?v=WORKBENCH_CACHE_VERSION';
import { intactQR } from './qr-matrix.js?v=WORKBENCH_CACHE_VERSION';

const minSize = 21;
const maxSize = 177;
const quietZone = 4;
const pixelsPerModule = 8;
const halfBlocks = { ' ': [0, 0], '▀': [1, 0], '▄': [0, 1], '█': [1, 1] };
const textFences = new Set(['', 'text', 'plain', 'plaintext', 'txt']);

function terminalModules(source) {
  const lines = source.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  const width = lines[0].length;
  const height = lines.length;
  // Allow room for a terminal border while bounding work on long messages.
  if (height < 11 || height > 256 || width > 512 || lines.some((line) => line.length !== width)) return null;

  if (Math.abs(width - 2 * height) === 1 && lines.every((line) => /^[ ▀▄█]+$/.test(line))) {
    const rows = lines.flatMap((line) => [0, 1].map((half) => Uint8Array.from(line, (glyph) => halfBlocks[glyph][half])));
    // An odd-width symbol occupies an odd number of module rows. The terminal
    // character in the last line still encodes a second, unused half row.
    const padding = rows.pop();
    return padding.every((module) => module === padding[0]) ? rows : null;
  }

  if (width !== height && width !== 2 * height) return null;
  const alphabet = source.includes('█') ? /^[ █]+$/ : /^[ #]+$/;
  if (!lines.every((line) => alphabet.test(line))) return null;
  if (width === height) return lines.map((line) => Uint8Array.from(line, (glyph) => Number(glyph !== ' ')));

  const pairs = lines.map((line) => line.match(/../g));
  if (pairs.some((row) => row.some(([left, right]) => left !== right))) return null;
  return pairs.map((row) => Uint8Array.from(row, (pair) => Number(pair[0] !== ' ')));
}

function findersMatch(matrix) {
  const far = matrix.length - 7;
  for (const [left, top] of [[0, 0], [far, 0], [0, far]]) {
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 7; x++) {
        const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
        if (matrix[top + y][left + x] !== Number(ring !== 2)) return false;
      }
    }
  }
  return true;
}

function terminalQR(source) {
  const rows = terminalModules(source);
  if (!rows) return null;
  const height = rows.length;
  const width = rows[0].length;
  const candidates = [];
  for (const dark of [0, 1]) {
    const top = rows.findIndex((row) => row.includes(dark));
    const size = height - 2 * top;
    if (top < 0 || size < minSize || size > maxSize || (size - minSize) % 4) continue;
    // qrencode prints only complete character rows for its vertical border.
    const left = (width - size) / 2;
    const right = left + size;
    const bottom = top + size;
    if (rows.some((row, y) => y < top || y >= bottom ? row.includes(dark)
      : row.subarray(0, left).includes(dark) || row.subarray(right).includes(dark))) continue;
    const matrix = rows.slice(top, bottom).map((row) => row.slice(left, right).map((module) => Number(module === dark)));
    if (findersMatch(matrix)) candidates.push(matrix);
  }
  return candidates.length === 1 ? candidates[0] : null;
}

export function chatQR(markdown) {
  markdown.core.ruler.after('block', 'chat_qr', ({ tokens, src, env }) => {
    if (!env?.qrCandidates || !/[█▀▄]|##/.test(src)) return;
    const lines = src.split('\n');
    const original = env.source.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g);
    for (const token of tokens) {
      if (token.level || !token.map) continue;
      const [start, end] = token.map;
      let source;
      let raw;
      if (token.type === 'fence' && textFences.has(token.info.trim().toLowerCase())) {
        const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[end - 1]);
        if (end - start < 3 || !closing?.[1].startsWith(token.markup)) continue;
        source = token.content;
        raw = original.slice(start + 1, end - 1).join('');
      } else if (token.type === 'paragraph_open' && end - start >= 11) {
        source = lines.slice(start, end).join('\n');
        raw = original.slice(start, end).join('');
      } else continue;
      const matrix = terminalQR(source);
      if (!matrix) continue;
      token.attrSet('data-chat-qr-candidate', String(env.qrCandidates.length));
      env.qrCandidates.push({ matrix, raw });
    }
  });
}

function qrImage(matrix, t, canOpen) {
  const canvas = make('canvas');
  canvas.width = canvas.height = (matrix.length + 2 * quietZone) * pixelsPerModule;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) return null;
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#000';
  for (const [y, row] of matrix.entries()) {
    for (const [x, dark] of row.entries()) {
      if (dark) context.fillRect((x + quietZone) * pixelsPerModule, (y + quietZone) * pixelsPerModule,
        pixelsPerModule, pixelsPerModule);
    }
  }
  const image = make('img');
  image.alt = t('chatQRCode');
  image.dataset.chatQr = '';
  const preview = imagePreviewButton(image, t, canOpen);
  preview.dataset.tooltip = t('openChatQRCode');
  preview.setAttribute('aria-label', preview.dataset.tooltip);
  image.src = canvas.toDataURL();
  return preview;
}

export function renderChatMarkdown(body, markdown, source, t, canOpen) {
  const env = { source, qrCandidates: [] };
  renderMarkdownContent(body, markdown.render(source, env), t, canOpen);
  if (!env.qrCandidates.length) return;

  const blocks = [...body.querySelectorAll('[data-chat-qr-candidate]')].map((element) => {
    const candidate = env.qrCandidates[Number(element.dataset.chatQrCandidate)];
    delete element.dataset.chatQrCandidate;
    return { ...candidate, fallback: element.closest('.code-block') || element.closest('pre') || element };
  });
  // The decoder is served by Workbench. The module matrix stays in this page.
  import('./vendor/zxing.js?v=WORKBENCH_CACHE_VERSION').then(() => {
    for (const { matrix, raw, fallback } of blocks) {
      if (!fallback.isConnected || !intactQR(matrix, globalThis.ZXing)) continue;
      const image = qrImage(matrix, t, canOpen);
      if (!image) continue;
      const view = make('div', 'chat-qr');
      const original = make('details', 'chat-qr-source');
      const pre = make('pre', 'scrollable');
      pre.append(make('code', '', raw));
      original.append(make('summary', '', t('chatQRCodeSource')), pre);
      addCodeToolbars(original, t);
      view.append(image, original);
      fallback.replaceWith(view);
    }
  }).catch(() => {}); // If optional image rendering is unavailable, keep the original Markdown.
}
