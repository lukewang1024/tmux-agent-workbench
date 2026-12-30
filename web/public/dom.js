import { shortcuts } from './shortcuts.js?v=WORKBENCH_CACHE_VERSION';

export function make(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

// Animate only the changed control, including when a render replaces its DOM node.
export function animateChange(element, { opacity = 1, transform = 'none' }) {
  if (document.hidden || document.documentElement.dataset.motion !== 'full') return;
  element.animate([{ opacity, transform }, {}], { duration: 140, easing: 'ease-out' });
}

export function button(text, className, action) {
  const element = make('button', className, text);
  element.type = 'button';
  element.addEventListener('click', action);
  return element;
}

export function sheetActions(...buttons) {
  const actions = make('div', 'sheet-actions');
  actions.append(...buttons);
  return actions;
}

export function activityStatus(text, { loading = false, retry } = {}) {
  const status = make('p', 'sheet-note', text);
  status.setAttribute('role', 'status');
  if (!loading && !retry) return status;
  const row = make('div', loading ? 'chat-activity-loading' : 'chat-activity-error');
  row.append(status);
  if (retry) row.append(retry);
  return row;
}

export function glyph(name, { inline = false } = {}) {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('class', 'glyph');
  icon.setAttribute('aria-hidden', 'true');
  if (inline) {
    const symbol = document.getElementById('icon-' + name);
    icon.setAttribute('viewBox', symbol.getAttribute('viewBox'));
    icon.append(...Array.from(symbol.children, (child) => child.cloneNode(true)));
    return icon;
  }
  const use = document.createElementNS(icon.namespaceURI, 'use');
  use.setAttribute('href', '#icon-' + name);
  icon.append(use);
  return icon;
}

export function bindBackButton(element, onBack) {
  function setLabel(label) {
    element.setAttribute('aria-label', label);
    element.dataset.tooltip = label;
  }
  element.classList.add('back-button');
  element.replaceChildren(glyph('back'));
  element.addEventListener('click', onBack);
  setLabel(element.getAttribute('aria-label'));
  return setLabel;
}

export function bindTextareaEnter(input, submit) {
  let composing = false;
  let nativeLineBreak = false;
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; });
  input.addEventListener('blur', () => { composing = nativeLineBreak = false; });
  input.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.key !== shortcuts.submitText || event.isComposing || composing || event.keyCode === 229) return;
    if (event.ctrlKey || event.altKey || event.metaKey) {
      event.preventDefault();
      input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end');
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertLineBreak' }));
    } else if (event.shiftKey) {
      // Keep the native newline, including its caret scrolling and undo.
      nativeLineBreak = true;
      setTimeout(() => { nativeLineBreak = false; });
    } else {
      event.preventDefault();
      if (!event.repeat) submit();
    }
  });
  input.addEventListener('beforeinput', (event) => {
    // Some phone keyboards emit a line break with no keydown.
    if (event.inputType !== 'insertLineBreak' || event.defaultPrevented || !event.cancelable
        || event.isComposing || composing || nativeLineBreak) return;
    event.preventDefault();
    submit();
  });
  return () => nativeLineBreak;
}

// Decorative shell only. Keep each surface's semantic element, accessible
// name, focus order and action handlers, including reusable notification hosts.
export function systemMessageCard(element, variant) {
  element.classList.toggle('system-message-card', Boolean(variant));
  if (variant) element.dataset.cardVariant = variant;
  else delete element.dataset.cardVariant;
  return element;
}
