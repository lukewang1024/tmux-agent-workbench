export function wrappedCells(buffer, row, cols) {
  const last = buffer.getLine(row)?.getCell(cols - 1);
  // Xterm leaves one empty cell when a wide glyph wraps onto the next row.
  return last?.getWidth() === 1 && !last.getChars()
    && buffer.getLine(row + 1)?.getCell(0)?.getWidth() === 2 ? cols - 1 : cols;
}

function scrollToLine(terminal, line) {
  const viewport = terminal._core?._viewport;
  if (viewport?.scrollToLine) {
    // The public API scrolls relative to the old pixel position, which can
    // still represent a different row after the cell height changes.
    viewport.scrollToLine(line, true);
    return;
  }
  terminal.scrollToLine(line);
  // The first scroll can synchronize xterm's pixel offset with the buffer
  // position after a row-count change. Use the resulting row for the correction.
  if (terminal.buffer.active.viewportY !== line) terminal.scrollToLine(line);
}

function resolveLine(buffer, anchor, cols) {
  if (!anchor.marker || anchor.marker.isDisposed) return;
  let line = anchor.marker.line;
  let offset = anchor.offset;
  while (buffer.getLine(line + 1)?.isWrapped) {
    const cells = wrappedCells(buffer, line, cols);
    if (offset < cells) break;
    offset -= cells;
    line++;
  }
  return line;
}

export class TerminalViewport {
  #anchor;
  #frame;
  #lastOffset;

  constructor(terminal, view = {}) {
    this.terminal = terminal;
    this.view = view;
  }

  #offset() {
    const row = this.view.lastVisibleRow?.();
    return Number.isFinite(row) ? Math.max(0, Math.min(this.terminal.rows - 1, row)) : this.terminal.rows - 1;
  }

  observe() { this.#lastOffset = this.#offset(); }

  userMoved() {
    // A pending resize must not undo a newer scroll or pan by the user.
    this.#anchor?.marker?.dispose();
    this.#anchor = undefined;
    cancelAnimationFrame(this.#frame);
    this.#frame = undefined;
    this.observe();
  }

  #capture() {
    const { terminal } = this;
    const buffer = terminal.buffer.active;
    const visibleOffset = this.#lastOffset ?? this.#offset();
    if (buffer.viewportY === buffer.baseY && visibleOffset === terminal.rows - 1) {
      return { follow: true, type: buffer.type };
    }
    const last = Math.min(buffer.length - 1, buffer.viewportY + visibleOffset);
    if (last < 0) return;
    let start = last;
    while (start > 0 && buffer.getLine(start)?.isWrapped) start--;
    const marker = terminal.registerMarker(start - buffer.baseY - buffer.cursorY);
    let offset = buffer.getLine(last + 1)?.isWrapped ? wrappedCells(buffer, last, terminal.cols) - 1 : Infinity;
    for (let row = start; row < last; row++) offset += wrappedCells(buffer, row, terminal.cols);
    return { type: buffer.type, marker, offset };
  }

  layoutChanging() {
    this.#anchor ??= this.#capture();
    // Xterm 6 syncs the viewport after row-count changes. Font and line-height
    // changes also need new pixel scroll bounds before restoring the anchor.
    this.terminal._core?._viewport?.queueSync?.();
    cancelAnimationFrame(this.#frame);
    // Xterm synchronizes its scrollbar dimensions on a render frame after resize.
    this.#frame = requestAnimationFrame(() => {
      this.#frame = requestAnimationFrame(() => this.#restore());
    });
  }

  #restore() {
    const { terminal } = this;
    const buffer = terminal.buffer.active;
    const anchor = this.#anchor;
    this.#anchor = undefined;
    if (anchor?.type === buffer.type) {
      if (anchor.follow) {
        scrollToLine(terminal, buffer.baseY);
        this.view.follow?.();
      } else {
        const line = resolveLine(buffer, anchor, terminal.cols);
        if (line >= 0) scrollToLine(terminal, Math.max(0, Math.min(buffer.baseY, line - this.#offset())));
      }
    }
    this.observe();
    anchor?.marker?.dispose();
  }

  reset() {
    this.#anchor?.marker?.dispose();
    this.#anchor = undefined;
    this.#lastOffset = undefined;
    cancelAnimationFrame(this.#frame);
  }
}
