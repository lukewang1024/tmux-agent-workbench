const quoteRoles = new Set(['user', 'assistant', 'report', 'assignment', 'notice']);
const header = /^\[Workbench quote v1: (\w+) message (\d+)\]\n/;
const footer = '\n[/Workbench quote]';
const excerptLimit = 1000;
export const quotedImage = '[Image attachment]';

export function quoteRole(message) {
  const kind = message.workbench?.kind;
  const role = message.role === 'workbench'
    ? (kind === 'assignment' || kind === 'report' ? kind : 'notice') : message.role;
  return quoteRoles.has(role) ? role : undefined;
}

export function validQuote(quote) {
  return quoteRoles.has(quote?.role) && Number.isSafeInteger(quote.id) && quote.id >= 0
    && typeof quote.excerpt === 'string' && quote.excerpt.length <= 2 * excerptLimit && Boolean(quote.excerpt.trim());
}

export function historyQuote(message) {
  const text = message.text?.replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g, ' ').trim() || (message.images ? quotedImage : '');
  const characters = [...text];
  const excerpt = characters.length > excerptLimit
    ? characters.slice(0, excerptLimit - 1).join('').trimEnd() + '…' : text;
  const quote = { id: message.id, role: quoteRole(message), excerpt };
  return validQuote(quote) ? quote : null;
}

// Put the reference in the same prompt that Codex records in its rollout.
// Prefixing every source line prevents source content from closing the quote.
export function quotedPrompt(text, quote) {
  if (!quote) return text;
  const excerpt = quote.excerpt.split('\n').map((line) => '> ' + line).join('\n');
  return '[Workbench quote v1: ' + quote.role + ' message ' + quote.id + ']\n' + excerpt
    + footer + (text.trim() ? '\n\n' + text : '');
}

export function parseQuotedPrompt(text) {
  const match = text.match(header);
  if (!match) return null;
  const end = text.indexOf(footer, match[0].length);
  if (end < 0) return null;
  const lines = text.slice(match[0].length, end).split('\n');
  if (!lines.every((line) => line.startsWith('> '))) return null;
  const quote = { id: Number(match[2]), role: match[1], excerpt: lines.map((line) => line.slice(2)).join('\n') };
  const question = text.slice(end + footer.length);
  if (!validQuote(quote) || (question && !question.startsWith('\n\n'))) return null;
  return { text: question.slice(2), quote };
}
