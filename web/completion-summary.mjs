import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt();
const maxSummaryLength = 160;
const finalReplyWindow = 60_000;
const completionRecordGrace = 30_000;

export function limitCompletionSummary(value) {
  if (typeof value !== 'string') return undefined;
  const characters = [...value.replace(/\p{Cc}/gu, ' ').replace(/\s+/gu, ' ').trim()];
  if (characters.length <= maxSummaryLength) return characters.join('') || undefined;
  return characters.slice(0, maxSummaryLength - 1).join('').trimEnd() + '…';
}

export function completionSummary({ turn, messages }, completedAt) {
  const answer = messages.at(-1);
  if (!turn?.completedReply || answer?.role !== 'assistant' || answer.phase !== 'final_answer'
      || answer.id >= turn.offset || turn.completedReply.text.trim() !== answer.text.trim()) return undefined;
  const answerAt = Date.parse(answer.time);
  const recordAt = Date.parse(turn.completedReply.time);
  if (!(answerAt <= completedAt && answerAt >= completedAt - finalReplyWindow
      && recordAt >= answerAt && recordAt <= completedAt + completionRecordGrace)) return undefined;

  const paragraphs = [];
  let quoted = 0;
  for (const token of markdown.parse(answer.text, {})) {
    if (token.type === 'blockquote_open') quoted++;
    if (token.type === 'blockquote_close') quoted--;
    if (token.type !== 'inline' || quoted) continue;
    paragraphs.push(token.children.map(({ type, content }) => {
      if (type === 'text' || type === 'code_inline') return content;
      return type === 'softbreak' || type === 'hardbreak' ? ' ' : '';
    }).join(''));
  }
  return limitCompletionSummary(paragraphs.join(' ').replace(/https?:\/\/\S+/gi, ''));
}
