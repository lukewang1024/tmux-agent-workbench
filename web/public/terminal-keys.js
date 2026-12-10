const connectWorkbench = 'ssh-connect --workbench';

// The Termux extra-keys layout, with the device Keyboard/Drawer cell omitted.
const layout = [
  ['Esc', '⎋', 'Ctrl+C', '^c'],
  ['Tab', '↹', 'Ctrl+Y', '^Y'],
  ['`', '`', '~', '~'],
  ['$', '$', '%', '%'],
  ['\\', '＼', '|', '|'],
  ['[', '[', '{', '{'],
  ['↑', '↑', 'Ctrl+R', '^r'],
  [']', ']', '}', '}'],
  ['Backspace', '⌫', 'Delete', '⌦'],
  ['PageUp', '⇞', 'Ctrl+X Ctrl+E', 'Vim'],
  [connectWorkbench, '🖥', 'Ctrl+D', '^d'],
  ['Ctrl', '⌃', 'Ctrl+W', '^w'],
  ['Alt', '⌥', 'Ctrl+K', '^k'],
  ['Shift', '⇧', 'Ctrl+U', '^u'],
  ['-', '-', '_', '_'],
  ['/', '/', '?', '?'],
  ['←', '←', 'Home', '↤'],
  ['↓', '↓', 'Ctrl+L', '^l'],
  ['→', '→', 'End', '↦'],
  ['Enter', '⏎', 'Space', '␣'],
  ['PageDown', '⇟', 'Ctrl+Z', '^Z'],
];

const labels = {
  Esc: 'terminalEscape', Backspace: 'terminalBackspace', Delete: 'terminalDelete',
  Home: 'terminalHome', End: 'terminalEnd', Space: 'terminalSpace', Enter: 'enter',
  '↑': 'arrowUp', '↓': 'arrowDown', '←': 'arrowLeft', '→': 'arrowRight',
  PageUp: 'pageUp', PageDown: 'pageDown',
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
  if (key.startsWith('Ctrl+')) {
    return key.split(' ').map((chord) => terminalTextInput(chord.slice(5), { ctrl: true })).join('');
  }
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
  const trackMovement = (event) => {
    const rise = gesture.y - event.clientY;
    const drift = Math.abs(event.clientX - gesture.x);
    if (gesture.mode === 'popup' || (Math.abs(rise) < swipeDistance && drift < swipeDistance)) return;
    if (gesture.mode === 'hold') {
      clearGesture();
      return;
    }
    clearTimeout(gesture.timer);
    // Keep tracking the original key if the pointer crosses a neighboring key before moving up.
    gesture.mode = rise >= swipeDistance ? 'popup' : 'moved';
    if (gesture.mode === 'popup') gesture.button.dataset.gesture = 'popup';
  };
  const label = (key) => labels[key] ? translate(labels[key]) : key;
  const buttons = layout.map(([key, display, popup, hint]) => {
    const modifier = modifiers.has(key);
    // Dispatch command submission once per press.
    const singlePress = key === 'Enter' || key === connectWorkbench;
    const button = bar.ownerDocument.createElement('button');
    const alternate = bar.ownerDocument.createElement('span');
    const primary = bar.ownerDocument.createElement('span');
    const description = translate('terminalShortcutPopup', { action: label(popup) });
    button.type = 'button';
    button.disabled = true;
    button.dataset.key = key;
    button.dataset.tooltip = label(key) + '\n' + description;
    button.setAttribute('aria-label', label(key));
    button.setAttribute('aria-description', description);
    button.setAttribute('aria-keyshortcuts', 'ArrowUp');
    if (modifier) button.setAttribute('aria-pressed', 'false');
    alternate.className = 'key-popup';
    alternate.setAttribute('aria-hidden', 'true');
    alternate.textContent = hint;
    primary.textContent = display;
    button.append(alternate, primary);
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
      if (gesture?.id === event.pointerId) trackMovement(event);
    });
    button.addEventListener('pointerup', (event) => {
      if (gesture?.id !== event.pointerId) return;
      trackMovement(event);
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
      if (event.key !== 'ArrowUp' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      if (!event.repeat) onKey(popup, event);
    });
    return button;
  });
  bar.replaceChildren(...buttons);
  return {
    update(writable, state = {}) {
      if (!writable) clearGesture();
      for (const button of buttons) {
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
