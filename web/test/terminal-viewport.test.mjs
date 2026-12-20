import assert from 'node:assert/strict';
import test from 'node:test';
import { TerminalViewport } from '../public/terminal-viewport.js';

test('a newer user scroll is not overwritten by a queued layout restoration', (t) => {
  const originalRequest = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  let next = 0;
  const frames = new Map();
  globalThis.requestAnimationFrame = (callback) => { frames.set(++next, callback); return next; };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);
  t.after(() => { globalThis.requestAnimationFrame = originalRequest; globalThis.cancelAnimationFrame = originalCancel; });
  const buffer = { type: 'normal', viewportY: 10, baseY: 100, cursorY: 0, length: 200,
    getLine: () => ({ isWrapped: false, getCell: () => ({ getWidth: () => 1, getChars: () => 'x' }) }) };
  let marker;
  const terminal = { rows: 10, cols: 80, buffer: { active: buffer },
    registerMarker: (offset) => (marker = { line: buffer.baseY + buffer.cursorY + offset, isDisposed: false,
      dispose() { this.isDisposed = true; } }),
    _core: { _viewport: { queueSync() {}, scrollToLine(line) { buffer.viewportY = line; } } } };
  const view = new TerminalViewport(terminal);
  view.observe();
  view.layoutChanging();
  buffer.viewportY = 30;
  view.userMoved();
  for (const callback of [...frames.values()]) callback();
  assert.equal(buffer.viewportY, 30);
  assert.equal(marker.isDisposed, true);
  assert.equal(frames.size, 0);
});
