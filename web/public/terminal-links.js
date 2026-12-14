import { wrappedCells } from './terminal-viewport.js?v=WORKBENCH_CACHE_VERSION';

const addresses = /(?<![a-z\d_+./:@%-])https?:\/\/(?!\/)[^\s<>"'`“”‘’「」『』【】《》。．，、；：！？（）［］｛｝\x00-\x1f\x7f]+/giu;
const closing = { ')': '(', ']': '[', '}': '}' };

function trimAddress(text) {
  const balance = { '(': 0, '[': 0, '{': 0 };
  for (const character of text) {
    if (Object.hasOwn(balance, character)) balance[character]++;
    else if (Object.hasOwn(closing, character)) balance[closing[character]]--;
  }
  let end = text.length;
  while (end) {
    const last = text[end - 1];
    const opening = closing[last];
    if (opening && balance[opening] < 0) balance[opening]++;
    else if (!/[.,;:!?]/.test(last)) break;
    end--;
  }
  return text.slice(0, end);
}

function lineStart(buffer, row) {
  while (row > 0 && buffer.getLine(row)?.isWrapped) row--;
  return row;
}

function readLinks(buffer, cols, row) {
  const cell = buffer.getNullCell();
  const rows = [];
  let text = '';
  let line = buffer.getLine(row);
  while (line) {
    const next = buffer.getLine(row + 1);
    const length = next?.isWrapped ? wrappedCells(buffer, row, cols) : cols;
    rows.push({ line, y: row + 1, offset: text.length, length });
    text += line.translateToString(false, 0, length);
    row++;
    line = next?.isWrapped ? next : undefined;
  }
  // String offsets count UTF-16 units, while xterm positions count screen cells.
  function position(index, end = false) {
    const { line, y, offset, length } = rows.findLast((item) => item.offset <= index);
    let remaining = index - offset;
    for (let col = 0; col < length;) {
      const item = line.getCell(col, cell);
      const width = item.getWidth() || 1;
      remaining -= item.getChars().length || 1;
      if (remaining < 0) return { x: col + (end ? width : 1), y };
      col += width;
    }
  }
  const links = [];
  for (const match of text.matchAll(addresses)) {
    if (match[0].length > 8192) continue;
    const address = trimAddress(match[0]);
    if (/[\\\p{Cf}]/u.test(address)) continue;
    let url;
    try { url = new URL(address); } catch { continue; }
    if (url.username || url.password || !/^https?:$/.test(url.protocol)) continue;
    links.push({ text: url.href, range: { start: position(match.index), end: position(match.index + address.length - 1, true) } });
  }
  return { links, next: row };
}

function linksOnRow({ buffer: { active }, cols }, y) {
  return readLinks(active, cols, lineStart(active, y - 1)).links
    .filter(({ range }) => range.start.y <= y && y <= range.end.y);
}

export function terminalLinks({ buffer: { active }, cols, rows }) {
  const first = active.viewportY;
  const last = Math.min(first + rows, active.length);
  const links = new Set();
  for (let row = lineStart(active, first); row < last;) {
    const group = readLinks(active, cols, row);
    for (const { text, range } of group.links) {
      if (range.end.y > first && range.start.y <= last) links.add(text);
    }
    row = group.next;
  }
  return [...links];
}

export function mountTerminalLinks(terminal, openLink, hint) {
  let press;
  const canFollow = (event) => event.button === 0 && (event.ctrlKey || event.metaKey)
    && !event.shiftKey && !event.altKey && terminal.modes.mouseTrackingMode === 'none';
  const moved = (event) => Math.hypot(press.clientX - event.clientX, press.clientY - event.clientY) > 4;
  terminal.element.addEventListener('mousedown', (event) => { press = canFollow(event) ? event : undefined; }, true);
  terminal.element.addEventListener('mousemove', (event) => { if (press && moved(event)) press = undefined; }, true);
  terminal.element.addEventListener('mouseup', () => { press = undefined; });
  terminal.element.addEventListener('mouseleave', () => { press = undefined; });
  terminal.registerLinkProvider({
    provideLinks(y, report) {
      if (terminal.modes.mouseTrackingMode !== 'none') return report(undefined);
      const links = linksOnRow(terminal, y).map(({ text, range }) => ({
        text, range,
        hover() { terminal.element.title = hint; },
        leave() { terminal.element.removeAttribute('title'); },
        activate(event) {
          if (!press || !canFollow(event) || moved(event) || terminal.hasSelection()) return;
          press = undefined;
          // A program may repaint the row while the pointer is over a cached link.
          if (linksOnRow(terminal, y).some((link) => link.text === text
              && link.range.start.y === range.start.y && link.range.start.x === range.start.x
              && link.range.end.y === range.end.y && link.range.end.x === range.end.x)) openLink(text);
        },
      }));
      report(links.length ? links : undefined);
    },
  });
}
