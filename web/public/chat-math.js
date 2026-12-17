// Parse math before Markdown consumes backslashes. Code spans and fenced blocks
// retain their normal Markdown precedence.
export function chatMath(md, katex) {
  const escape = md.utils.escapeHtml;
  function render(tex, display, raw) {
    if (!katex) return escape(raw);
    try {
      return katex.renderToString(tex, { displayMode: display, throwOnError: true,
        trust: false, maxExpand: 500, maxSize: 20, output: 'htmlAndMathml' });
    } catch {
      return escape(raw);
    }
  }
  function findEnd(source, start, end) {
    for (let i = start; i <= source.length - end.length; i++) {
      if (!source.startsWith(end, i)) continue;
      let slashes = 0;
      for (let j = i - 1; j >= 0 && source[j] === '\\'; j--) slashes++;
      if (slashes % 2 === 0) return i;
    }
    return -1;
  }
  md.inline.ruler.before('escape', 'chat_math', (state, silent) => {
    const pos = state.pos, src = state.src;
    let open, close;
    if (src.startsWith('\\(', pos)) { open = '\\('; close = '\\)'; }
    else if (src[pos] === '$' && src[pos + 1] !== '$' && !/\s/.test(src[pos + 1] || ' ')) { open = close = '$'; }
    else return false;
    let end = findEnd(src, pos + open.length, close);
    if (end < 0 || src.slice(pos + open.length, end).includes('\n')) {
      if (open !== '\\(') return false;
      const newline = src.indexOf('\n', pos);
      const stop = newline < 0 ? state.posMax : Math.min(newline, state.posMax);
      if (!silent) state.pending += src.slice(pos, stop);
      state.pos = stop;
      return true;
    }
    if (close === '$' && (end === pos + 1 || /\s/.test(src[end - 1]) || /\d/.test(src[end + 1] || '')
      || (/\d/.test(src[pos + 1]) && !/[\da-zA-Z})\]]/.test(src[end - 1])))) return false;
    if (!silent) {
      const token = state.push('chat_math_inline', '', 0);
      token.content = src.slice(pos + open.length, end);
      token.meta = src.slice(pos, end + close.length);
    }
    state.pos = end + close.length;
    return true;
  });
  md.block.ruler.before('fence', 'chat_math_block', (state, start, end, silent) => {
    const from = state.bMarks[start] + state.tShift[start];
    const first = state.src.slice(from, state.eMarks[start]);
    const open = first.startsWith('\\[') ? '\\[' : first.startsWith('$$') ? '$$' : '';
    if (!open || state.sCount[start] - state.blkIndent >= 4) return false;
    const close = open === '$$' ? '$$' : '\\]';
    let line = start, endPos = findEnd(first, open.length, close);
    while (endPos < 0 && ++line < end) {
      endPos = findEnd(state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]), 0, close);
    }
    // An unfinished streamed display remains literal until the closing marker arrives.
    if (line >= end) line = end - 1;
    else {
      const tail = state.src.slice(state.bMarks[line] + state.tShift[line] + endPos + close.length, state.eMarks[line]);
      if (tail.trim()) return false;
    }
    if (silent) return true;
    const raw = state.getLines(start, line + 1, state.blkIndent, false);
    const token = state.push('chat_math_block', '', 0);
    token.block = true;
    token.content = endPos < 0 ? null : raw.slice(open.length, raw.lastIndexOf(close));
    token.meta = raw;
    state.line = line + 1;
    return true;
  }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
  md.renderer.rules.chat_math_inline = (tokens, idx) => render(tokens[idx].content, false, tokens[idx].meta);
  md.renderer.rules.chat_math_block = (tokens, idx) => {
    const token = tokens[idx];
    return '<div class="chat-math-display" tabindex="0">' + (token.content === null
      ? escape(token.meta).replace(/\n/g, '<br>') : render(token.content, true, token.meta)) + '</div>\n';
  };
}
