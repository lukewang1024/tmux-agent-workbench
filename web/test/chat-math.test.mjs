import test from 'node:test';
import assert from 'node:assert/strict';
import markdownit from 'markdown-it';
import katex from 'katex';
import { chatMath } from '../public/chat-math.js';

const md = markdownit({ html: false, breaks: true }).use(chatMath, katex);
const render = (text) => md.render(text);
test('renders inline and multiline display before markdown consumes delimiters', () => {
  const html = render('面积 \\(x^2\\) 和 $y_1$\n\n\\[\n\\frac{a}{b}\n- x\n\\]');
  assert.equal((html.match(/class="katex"/g) || []).length, 3);
  assert.match(html, /chat-math-display/);
  assert.doesNotMatch(html, /<ul>/);
  assert.match(render('$$\nx^2\n$$'), /katex-display/);
  assert.match(render('$5$ and $2x$'), /class="katex"/);
  assert.match(render('> \\[\n> \\frac{1}{2}\n> \\]'), /katex-display/);
});
test('preserves code, escaped markers, currency, markdown and incomplete input', () => {
  const html = render('`\\(x\\)` and \\$x$ costs $5 and $10\n\n```\n\\[x\\]\n```\n\n- item');
  assert.doesNotMatch(html, /class="katex"/);
  assert.match(html, /<code>/); assert.match(html, /<ul>/);
  assert.match(html, /\$5 and \$10/);
  assert.ok(render('stream \\(x').includes('\\(x'));
  const pending = render('\\[\nx\n- y');
  assert.doesNotMatch(pending, /<ul>/); assert.match(pending, /- y/);
});
test('untrusted TeX cannot inject HTML or external links', () => {
  const html = render('\\(\\htmlClass{evil}{x}\\) <img src=x onerror=alert(1)>');
  assert.doesNotMatch(html, /<img|class="evil"/);
});
