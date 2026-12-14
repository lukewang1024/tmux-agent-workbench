function lastVisibleRow(layout, scrollTop = layout.scrollTop) {
  return Math.max(0, Math.min(layout.rows - 1, Math.floor((layout.height + scrollTop) / layout.cell + 0.001) - 1));
}

export function wrappedCells(buffer, row, cols) {
  const last = buffer.getLine(row)?.getCell(cols - 1);
  // Xterm leaves one empty cell when a wide glyph wraps onto the next row.
  return last?.getWidth() === 1 && !last.getChars()
    && buffer.getLine(row + 1)?.getCell(0)?.getWidth() === 2 ? cols - 1 : cols;
}

function scrollToLine(terminal, line) {
  terminal.scrollToLine(line);
  // The first scroll can synchronize xterm's pixel offset with the buffer
  // position after a row-count change. Use the resulting row for the correction.
  if (terminal.buffer.active.viewportY !== line) terminal.scrollToLine(line);
}

function resolveLine(buffer, anchor, cols) {
  if (anchor.row !== undefined) return Math.min(anchor.row, buffer.length - 1);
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
  #layout;
  #anchor;
  #frame;
  #events = new AbortController();

  constructor(screen, grid, terminal) {
    this.screen = screen;
    this.grid = grid;
    this.terminal = terminal;
    this.#layout = this.#measure();
    screen.addEventListener('scroll', () => {
      const before = this.#layout;
      const after = this.#measure();
      // A viewport change can clamp scrollTop before ResizeObserver runs.
      if (!this.#anchor && before && after && before.height === after.height
          && before.cell === after.cell && before.rows === after.rows && before.outerMax === after.outerMax) {
        this.#layout = after;
      }
    }, { signal: this.#events.signal });
  }

  #measure() {
    const { screen, grid, terminal } = this;
    const { clientHeight, scrollTop } = screen;
    const bounds = grid.getBoundingClientRect();
    if (!clientHeight || !bounds.height) return;
    return {
      rows: terminal.rows, cell: bounds.height / terminal.rows, scrollTop,
      height: screen.getBoundingClientRect().top + screen.clientTop + clientHeight - bounds.top - scrollTop,
      outerMax: screen.scrollHeight - clientHeight,
    };
  }

  #capture() {
    const layout = this.#layout;
    if (!layout) return;
    const { terminal } = this;
    const buffer = terminal.buffer.active;
    if (buffer.viewportY === buffer.baseY && layout.outerMax - layout.scrollTop <= 1) {
      return { follow: true, type: buffer.type };
    }
    const last = Math.min(buffer.length - 1, buffer.viewportY + lastVisibleRow(layout));
    if (last < 0) return;
    const position = { type: buffer.type, outerRows: layout.scrollTop / layout.cell };
    // Full-screen programs in the alternate buffer do not use scrollback reflow.
    if (buffer.type === 'alternate') return { ...position, row: last };
    let start = last;
    while (start > 0 && buffer.getLine(start)?.isWrapped) start--;
    const marker = terminal.registerMarker(start - buffer.baseY - buffer.cursorY);
    let offset = buffer.getLine(last + 1)?.isWrapped ? wrappedCells(buffer, last, terminal.cols) - 1 : Infinity;
    for (let row = start; row < last; row++) offset += wrappedCells(buffer, row, terminal.cols);
    return { ...position, marker, offset };
  }

  layoutChanging() {
    this.#anchor ??= this.#capture();
    cancelAnimationFrame(this.#frame);
    // Xterm synchronizes its scrollbar dimensions on a render frame after resize.
    this.#frame = requestAnimationFrame(() => {
      this.#frame = requestAnimationFrame(() => this.#restore());
    });
  }

  #restore() {
    const layout = this.#measure();
    if (!layout) return;
    const { terminal, screen } = this;
    const buffer = terminal.buffer.active;
    const anchor = this.#anchor;
    this.#anchor = undefined;
    if (anchor?.type === buffer.type) {
      const line = resolveLine(buffer, anchor, terminal.cols);
      if (anchor.follow) {
        scrollToLine(terminal, buffer.baseY);
        screen.scrollTop = layout.outerMax;
      } else if (line >= 0) {
        // Preserve the outer scroll offset when possible and use the inner
        // scrollback for the remaining rows. Either layer may be at its limit.
        const preferredTop = Math.min(Math.round(anchor.outerRows * layout.cell), layout.outerMax);
        const inner = Math.max(0, Math.min(buffer.baseY, line - lastVisibleRow(layout, preferredTop)));
        const row = line - inner;
        scrollToLine(terminal, inner);
        screen.scrollTop = row === lastVisibleRow(layout, preferredTop) ? preferredTop
          : Math.max(0, Math.min(layout.outerMax, Math.ceil((row + 1) * layout.cell - layout.height)));
      }
    }
    anchor?.marker?.dispose();
    this.#layout = this.#measure();
  }

  reset() {
    this.#anchor?.marker?.dispose();
    this.#anchor = this.#layout = undefined;
    cancelAnimationFrame(this.#frame);
  }

  dispose() {
    this.reset();
    this.#events.abort();
  }
}
