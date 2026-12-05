export function bindComposerFocus(input, { canEdit, dialogs }) {
  let needsRefocus = false;

  function invalidate() { needsRefocus = true; }

  window.addEventListener('blur', () => { if (document.activeElement === input) invalidate(); });
  window.addEventListener('pageshow', (event) => { if (event.persisted) invalidate(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && document.activeElement === input) invalidate();
  });
  for (const dialog of dialogs) dialog.addEventListener('close', invalidate);
  const connected = (event) => {
    if (event.isTrusted && !document.hidden) needsRefocus = false;
  };
  input.addEventListener('input', connected);
  input.addEventListener('compositionstart', connected);

  input.addEventListener('click', (event) => {
    if (!event.isTrusted || !canEdit()) return;
    const focused = document.activeElement === input;
    if (focused && !needsRefocus) return;
    // Android can keep DOM focus after its keyboard connection has been lost.
    // Reconnect on the next deliberate tap, within the browser's user gesture.
    needsRefocus = false;
    const { selectionStart, selectionEnd, selectionDirection } = input;
    if (focused) input.blur();
    input.focus({ preventScroll: true });
    if (focused) input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
  });

  return invalidate;
}
