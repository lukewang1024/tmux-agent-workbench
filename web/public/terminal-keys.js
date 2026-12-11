const connectWorkbench = 'ssh-connect --workbench';

// From dotfiles config/termux/termux.properties. Keep SSH in its upper-left
// slot, and leave the Android keyboard slot empty to align the arrows.
const layout = [
  [connectWorkbench, '🖥'],
  ['Esc', '⎋', 'Ctrl+C', '^c'],
  ['Tab', '↹', 'Ctrl+Y', '^y'],
  ['`', '`', '~', '~'],
  ['$', '$', '%', '%'],
  ['\\', '＼', '|', '|'],
  ['[', '[', '{', '{'],
  ['↑', '↑', 'Ctrl+R', '^r'],
  [']', ']', '}', '}'],
  ['Backspace', '⌫', 'Delete', '⌦'],
  ['PageUp', '⇞', 'Ctrl+Z', '^z'],
  null,
  ['Ctrl', '⌃', 'Ctrl+D', '^d'],
  ['Alt', '⌥', 'Ctrl+K', '^k'],
  ['Shift', '⇧', 'Ctrl+U', '^u'],
  ['-', '-', '_', '_'],
  ['/', '/', '?', '?'],
  ['←', '←', 'Home', '↤'],
  ['↓', '↓', 'Ctrl+L', '^l'],
  ['→', '→', 'End', '↦'],
  ['Enter', '⏎', 'Space', '␣'],
  ['PageDown', '⇟', 'Paste', '📋'],
];

const labels = {
  Esc: 'terminalEscape', Backspace: 'terminalBackspace', Delete: 'terminalDelete',
  Home: 'terminalHome', End: 'terminalEnd', Space: 'terminalSpace', Enter: 'enter',
  '↑': 'arrowUp', '↓': 'arrowDown', '←': 'arrowLeft', '→': 'arrowRight',
  PageUp: 'pageUp', PageDown: 'pageDown', Paste: 'terminalPaste',
};
const modifiers = new Set(['Ctrl', 'Alt', 'Shift']);
const cursorKeys = { '↑': 'A', '↓': 'B', '←': 'D', '→': 'C', Home: 'H', End: 'F' };
const tildeKeys = { Delete: 3, PageUp: 5, PageDown: 6 };
const shiftedSymbols = Object.fromEntries([...'`1234567890-=[]\\;\',./'].map((key, index) =>
  [key, '~!@#$%^&*()_+{}|:"<>?'[index]]));
const simpleKeys = { Esc: '\x1b', Tab: '\t', Enter: '\r', Space: ' ' };
const swipeDistance = 18;
const repeatDelay = 400;
const repeatInterval = 80;

export function terminalTextInput(data, { ctrl, alt, shift }) {
  if (shift && data.length === 1) {
    if (data === '\t') data = '\x1b[Z';
    else if (/^[a-z]$/i.test(data)) data = data.toUpperCase();
    else data = shiftedSymbols[data] ?? data;
  }
  if (ctrl && data.length === 1) {
    const code = data.charCodeAt(0);
    if (code >= 97 && code <= 122) data = String.fromCharCode(code - 96);
    else if (code >= 64 && code <= 95) data = String.fromCharCode(code - 64);
    else if (data === ' ') data = '\0';
    else if (data === '?') data = '\x7f';
  }
  return alt ? '\x1b' + data : data;
}

export function terminalKeyInput(key, state, applicationCursor) {
  if (key === connectWorkbench) return key + '\r';
  if (key.startsWith('Ctrl+')) return terminalTextInput(key.slice(5), { ctrl: true });
  const { ctrl, alt, shift } = state;
  const modifier = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
  if (cursorKeys[key]) {
    const prefix = modifier > 1 ? '[1;' + modifier : applicationCursor ? 'O' : '[';
    return '\x1b' + prefix + cursorKeys[key];
  }
  if (tildeKeys[key]) return '\x1b[' + tildeKeys[key] + (modifier > 1 ? ';' + modifier : '') + '~';
  if (key === 'Backspace') return (alt ? '\x1b' : '') + (ctrl ? '\b' : '\x7f');
  return terminalTextInput(simpleKeys[key] ?? key, state);
}

export function mountTerminalKeys(bar, { translate, retainsFocus, onKey }) {
  let gesture;
  const clearGesture = () => {
    if (!gesture) return;
    clearTimeout(gesture.timer);
    gesture.focus.abort();
    delete gesture.button.dataset.gesture;
    gesture = undefined;
  };
  const trackMovement = (event, popup) => {
    const rise = gesture.y - event.clientY;
    const drift = Math.abs(event.clientX - gesture.x);
    if (gesture.mode === 'popup' || (Math.abs(rise) < swipeDistance && drift < swipeDistance)) return;
    if (gesture.mode === 'hold') {
      clearGesture();
      return;
    }
    clearTimeout(gesture.timer);
    // Keep tracking the original key if the pointer crosses a neighboring key before moving up.
    gesture.mode = popup && rise >= swipeDistance ? 'popup' : 'moved';
    if (gesture.mode === 'popup') gesture.button.dataset.gesture = 'popup';
  };
  const label = (key) => labels[key] ? translate(labels[key]) : key;
  const keys = [];
  const cells = layout.map((cell) => {
    const doc = bar.ownerDocument;
    if (!cell) {
      const gap = doc.createElement('span');
      gap.setAttribute('aria-hidden', 'true');
      return gap;
    }
    const [key, display, popup, hint] = cell;
    const modifier = modifiers.has(key);
    // Dispatch command submission once per press.
    const singlePress = key === 'Enter' || key === connectWorkbench;
    const button = doc.createElement('button');
    const primary = doc.createElement('span');
    button.type = 'button';
    button.disabled = true;
    button.dataset.key = key;
    button.dataset.tooltip = label(key);
    button.setAttribute('aria-label', label(key));
    if (popup) {
      const description = translate('terminalShortcutPopup', { action: label(popup) });
      const alternate = doc.createElement('span');
      button.dataset.tooltip += '\n' + description;
      button.setAttribute('aria-description', description);
      button.setAttribute('aria-keyshortcuts', 'ArrowUp');
      alternate.className = 'key-popup';
      alternate.setAttribute('aria-hidden', 'true');
      alternate.textContent = hint;
      button.append(alternate);
    }
    if (modifier) button.setAttribute('aria-pressed', 'false');
    primary.className = 'key-primary';
    primary.textContent = display;
    button.append(primary);
    button.addEventListener('pointerdown', (event) => {
      if (button.disabled || event.button !== 0) return;
      if (gesture || !event.isPrimary) {
        event.preventDefault();
        return;
      }
      if (retainsFocus()) event.preventDefault();
      button.setPointerCapture(event.pointerId);
      const press = { button, id: event.pointerId, x: event.clientX, y: event.clientY, focus: new AbortController() };
      gesture = press;
      const { ownerDocument } = bar;
      const { signal } = press.focus;
      ownerDocument.defaultView.addEventListener('blur', clearGesture, { signal });
      ownerDocument.addEventListener('visibilitychange', () => {
        if (ownerDocument.hidden) clearGesture();
      }, { signal });
      ownerDocument.addEventListener('focusin', (event) => {
        if (!button.contains(event.target)) clearGesture();
      }, { signal });
      if (singlePress) return;
      const hold = () => {
        press.mode = button.dataset.gesture = 'hold';
        if (!onKey(key, event, modifier)) clearGesture();
        else if (!modifier) press.timer = setTimeout(hold, repeatInterval);
      };
      press.timer = setTimeout(hold, repeatDelay);
    });
    button.addEventListener('pointermove', (event) => {
      if (gesture?.id === event.pointerId) trackMovement(event, popup);
    });
    button.addEventListener('pointerup', (event) => {
      if (gesture?.id !== event.pointerId) return;
      trackMovement(event, popup);
      if (!gesture) return;
      const { mode } = gesture;
      clearGesture();
      if (mode === 'popup') onKey(popup, event);
      else if (!mode) onKey(key, event);
    });
    for (const type of ['pointercancel', 'lostpointercapture']) button.addEventListener(type, (event) => {
      if (gesture?.id === event.pointerId) clearGesture();
    });
    button.addEventListener('contextmenu', (event) => event.preventDefault());
    button.addEventListener('click', (event) => {
      // Pointer activation is handled on release. Native button activation also supports keyboard and assistive technology.
      if (event.detail === 0 && !event.pointerType) onKey(key, event);
    });
    button.addEventListener('keydown', (event) => {
      if (event.repeat && (event.key === 'Enter' || event.key === ' ') && (modifier || singlePress)) {
        event.preventDefault();
      }
      if (!popup || event.key !== 'ArrowUp' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      if (!event.repeat) onKey(popup, event);
    });
    keys.push(button);
    return button;
  });
  bar.replaceChildren(...cells);
  return {
    update(writable, state = {}) {
      if (!writable) clearGesture();
      for (const button of keys) {
        button.disabled = !writable;
        const key = button.dataset.key;
        if (!modifiers.has(key)) continue;
        const status = writable && state[key.toLowerCase()];
        const locked = status === 'locked';
        button.setAttribute('aria-pressed', String(Boolean(status)));
        button.toggleAttribute('data-locked', locked);
        button.setAttribute('aria-label', locked ? translate('terminalModifierLocked', { key }) : key);
      }
    },
    isModifier: (key) => modifiers.has(key),
  };
}
