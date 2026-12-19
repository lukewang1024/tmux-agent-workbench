// Touch scrolling starts immediately; holding still selects locally instead.
// The selection uses rendered text and never sends mouse input to tmux.
export function mountTerminalSelection(screen, viewing, signal, nativeMouse = () => false) {
  let timer;
  let start;
  let selecting = false;
  function clearTimer() { clearTimeout(timer); timer = undefined; }
  function caret(x, y) {
    const doc = screen.ownerDocument;
    let range = doc.caretRangeFromPoint?.(x, y);
    if (!range) {
      const position = doc.caretPositionFromPoint?.(x, y);
      if (position) { range = doc.createRange(); range.setStart(position.offsetNode, position.offset); range.collapse(true); }
    }
    if (range && screen.querySelector('.xterm-rows')?.contains(range.startContainer)) return range;
  }
  function selectWord(x, y) {
    const range = caret(x, y);
    const selection = screen.ownerDocument.getSelection();
    if (!range || !selection) return false;
    selection.removeAllRanges();
    selection.addRange(range);
    if (typeof selection.modify === 'function') {
      selection.modify('move', 'backward', 'word');
      selection.modify('extend', 'forward', 'word');
    }
    if (selection.isCollapsed && range.startContainer.nodeType === Node.TEXT_NODE && range.startContainer.length) {
      range.setEnd(range.startContainer, Math.min(range.startContainer.length, range.startOffset + 1));
      selection.removeAllRanges(); selection.addRange(range);
    }
    return !selection.isCollapsed;
  }
  signal.addEventListener('abort', clearTimer, { once: true });
  screen.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch' && start && !selecting
        && Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 5) {
      clearTimer();
      start = undefined;
    }
  }, { capture: true, signal });
  screen.addEventListener('mousedown', (event) => {
    if (viewing() && nativeMouse() && event.button === 0) event.stopPropagation();
  }, { capture: true, signal });
  return {
    start(event) {
      clearTimer();
      selecting = false;
      if (!viewing() || event.touches.length !== 1) return;
      const { clientX: x, clientY: y } = event.touches[0];
      start = { x, y };
      timer = setTimeout(() => { if (viewing() && start) selecting = selectWord(x, y); }, 500);
    },
    move(event) {
      if (!start || event.touches.length !== 1) { clearTimer(); return false; }
      const { clientX: x, clientY: y } = event.touches[0];
      if (selecting) {
        const range = caret(x, y);
        if (range) screen.ownerDocument.getSelection()?.extend(range.startContainer, range.startOffset);
        return true;
      }
      if (Math.hypot(x - start.x, y - start.y) >= 5) { clearTimer(); start = undefined; }
      return false;
    },
    end() { clearTimer(); start = undefined; const selected = selecting; selecting = false; return selected; },
  };
}
