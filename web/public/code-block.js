import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function addCodeToolbars(container, t) {
  for (const code of container.querySelectorAll('pre > code:only-child')) {
    const pre = code.parentElement;
    if (pre.closest('.code-block')) continue;
    const block = make('div', 'code-block');
    const tools = make('div', 'code-tools');
    let reset;
    const copy = button('', 'plain code-copy', async (event) => {
      event.stopPropagation();
      try {
        await navigator.clipboard.writeText(code.textContent);
        show('codeCopied', 'check');
      } catch {
        const range = document.createRange();
        range.selectNodeContents(code);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        show('copyFailed', 'copy');
      }
      clearTimeout(reset);
      reset = setTimeout(() => show('copyCode', 'copy'), 2200);
    });
    function show(label, icon) {
      copy.setAttribute('aria-label', t(label));
      copy.replaceChildren(glyph(icon));
    }
    copy.setAttribute('aria-live', 'polite');
    show('copyCode', 'copy');
    tools.append(copy);
    pre.replaceWith(block);
    block.append(tools, pre);
  }
}
