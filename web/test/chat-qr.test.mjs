import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import zxing from '@zxing/library';
import MarkdownIt from 'markdown-it';
import { chatQR } from '../public/chat-qr.js';
import { intactQR } from '../public/qr-matrix.js';

const terminal = readFileSync(new URL('fixtures/chat-qr-utf8.txt', import.meta.url), 'utf8');
const markdown = new MarkdownIt({ breaks: true }).use(chatQR);
const fence = (text, language = 'text') => '```' + language + '\n' + text + '```';

function render(source) {
  const env = { source, qrCandidates: [] };
  const html = markdown.render(source, env);
  return { html, candidates: env.qrCandidates };
}

test('recognizes the same modules in compact glyphs, reversed polarity and full-width text', () => {
  const [{ matrix, raw }] = render(fence(terminal)).candidates;
  assert.equal(raw, terminal);
  assert.equal(matrix.length, 37);
  assert.equal(intactQR(matrix, zxing), true);

  const opposites = { '█': ' ', ' ': '█', '▀': '▄', '▄': '▀' };
  const inverted = terminal.replace(/[█ ▀▄]/g, (glyph) => opposites[glyph]);
  const ascii = matrix.map((row) => [...row].map((dark) => dark ? '##' : '  ').join('')).join('\n') + '\n';
  const fullBlocks = matrix.map((row) => [...row].map((dark) => dark ? '█' : ' ').join('')).join('\n');
  const oddMargin = terminal.trimEnd().split('\n').slice(1, -1).map((row) => row.slice(1, -1)).join('\n') + '\n';
  for (const source of [fence(inverted), fence(ascii), fence(oddMargin), fullBlocks, terminal]) {
    assert.deepEqual(render(source).candidates.map((qr) => qr.matrix), [matrix]);
  }

  const crlf = terminal.replaceAll('\n', '\r\n');
  assert.equal(render('~~~text\r\n' + crlf + '~~~').candidates[0].raw, crlf);
});

test('leaves incomplete, nested or language-tagged blocks in Markdown', () => {
  const lines = terminal.trimEnd().split('\n');
  const shortened = [...lines];
  shortened[10] = shortened[10].slice(1);
  const nonQR = '█'.repeat(41) + '\n';
  for (const source of ['```text\n' + terminal, fence(lines.slice(0, -1).join('\n') + '\n'),
    fence(shortened.join('\n') + '\n'), fence(terminal, 'javascript'),
    fence('const qr = `\n' + terminal + '`;\n'), fence(nonQR.repeat(21)),
    fence(terminal).split('\n').map((line) => '> ' + line).join('\n')]) {
    const { html, candidates } = render(source);
    assert.equal(candidates.length, 0);
    assert.equal(html, markdown.render(source));
  }
});

test('rejects a damaged data module or format copy even when the finders match', () => {
  const [{ matrix }] = render(fence(terminal)).candidates;
  for (const [x, y] of [[36, 36], [36, 8], [6, 11]]) {
    matrix[y][x] ^= 1;
    assert.equal(intactQR(matrix, zxing), false);
    matrix[y][x] ^= 1;
  }
});
