import { createHash } from 'node:crypto';
import { Failure } from './state.mjs';

const plain = (row) => row.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '').trimEnd();
const normalized = (text) => text.trim().replace(/\s+/gu, ' ');
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stepHeading = /^Question (\d+)\/(\d+): (.*)$/u;
const choiceRow = /^\s*(>?)[ \t]*(\d+)\. (.*)$/u;
const rule = /^─{8,}$/u;
const safeText = (value) => typeof value === 'string' && value.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value);

export function antigravityQuestionCall(record, thread) {
  if (record?.source !== 'MODEL' || record.type !== 'PLANNER_RESPONSE' || record.status !== 'DONE') return null;
  const calls = record.tool_calls;
  if (!Array.isArray(calls) || calls.length !== 1 || calls[0]?.name !== 'ask_question') return null;
  let inputs = calls[0].args?.questions;
  if (typeof inputs === 'string') {
    try { inputs = JSON.parse(inputs); } catch { return null; }
  }
  if (!Array.isArray(inputs) || !inputs.length) return null;
  const questions = [];
  for (const item of inputs) {
    if (!safeText(item?.question) || !Array.isArray(item.options) || !item.options.length || !item.options.every(safeText)
        || item.is_multi_select !== undefined && typeof item.is_multi_select !== 'boolean') return null;
    questions.push({ text: item.question, options: item.options, multiSelect: item.is_multi_select === true });
  }
  return { id: digest([thread, record.step_index, record.created_at, questions]), step: record.step_index, questions };
}

export function readAntigravityQuestionScreen(screen, pending) {
  if (!pending || screen.bracketed !== true || !Number.isInteger(screen.cursor)
      || !Number.isInteger(screen.x) || !Number.isInteger(screen.cols)) return null;
  const rows = screen.text.split('\n').map(plain);
  const last = rows.findLastIndex((line) => line.trim());
  if (!/^esc to cancel(?:[ \t]|$)/u.test(rows[last] || '')) return null;
  const helpRow = rows.findLastIndex((line, index) => index < last && line.trim());
  const help = rows[helpRow]?.trim().split(' · ') || [];
  const header = rows.findLastIndex((line, index) => index < helpRow && stepHeading.test(line));
  if (header < 0) return null;
  const divider = rows.findLastIndex((line, index) => index < header && line.trim());
  if (!rule.test(rows[divider] || '') || rows[divider - 1] !== 'Question') return null;
  const [, number, count, text] = stepHeading.exec(rows[header]);
  const index = Number(number) - 1;
  const spec = pending.questions[index];
  if (!spec || Number(count) !== pending.questions.length) return null;
  const inputLabel = rows.findIndex((line, i) => i > header && i < helpRow && line.trim() === 'Your answer:');
  const typing = inputLabel >= 0;
  if (screen.cursorVisible !== typing) return null;
  const end = typing ? inputLabel : helpRow;
  const positions = [];
  for (let i = header + 1; i < end; i++) {
    const match = choiceRow.exec(rows[i]);
    if (match) positions.push({ row: i, focused: match[1] === '>', number: Number(match[2]), first: match[3] });
  }
  const question = normalized([text, ...rows.slice(header + 1, positions[0]?.row ?? end)].join(' '));
  if (question !== normalized(spec.text) || positions.length !== spec.options.length + 1
      || positions.filter((option) => option.focused).length !== 1) return null;
  const focus = positions.findIndex((option) => option.focused);
  const selected = [];
  let custom;
  for (const [offset, position] of positions.entries()) {
    const continuation = rows.slice(position.row + 1, positions[offset + 1]?.row ?? end).filter((line) => line.trim());
    const visible = [position.first, ...continuation.map((line) => line.trimStart())].join(' ');
    const label = normalized(visible);
    if (position.number !== offset + 1) return null;
    if (offset === spec.options.length) {
      // AGY keeps the previous Write-in label even after a different
      // single-choice answer is selected. Only the check mark selects it.
      if (!label) return null;
      if (label.startsWith('✓ ') && label.length > 2) custom = visible.slice(2);
    } else if (spec.multiSelect) {
      const checkbox = /^\[([ x])\] (.+)$/u.exec(label);
      if (!checkbox || checkbox[2] !== normalized(spec.options[offset])) return null;
      if (checkbox[1] === 'x') selected.push(offset);
    } else {
      const expected = normalized(spec.options[offset]);
      if (label === '✓ ' + expected) selected.push(offset);
      else if (label !== expected) return null;
    }
  }
  let draft;
  if (typing) {
    if (focus !== spec.options.length || !help.includes('esc Back')
        || screen.cursor <= inputLabel || screen.cursor >= helpRow) return null;
    // Native write-ins wrap across physical rows. Keep any visible native draft
    // read-only in Chat, including a blank draft that already has input.
    const lines = rows.slice(inputLabel + 1, helpRow);
    if (lines.some((line) => line && !line.startsWith('  '))) return null;
    draft = lines.map((line) => line.slice(2)).join(' ').trimEnd();
    if (!draft && (screen.cursor !== inputLabel + 1 || screen.x !== 2)) return null;
  } else if (!help.includes('↑/↓ Navigate') || !help.includes('esc Skip')) return null;
  const enter = help.find((hint) => /^enter (?:Select|Submit(?: All)?|Write-in)$/u.test(hint))?.slice(6);
  if (!enter) return null;
  const controls = {
    back: typing ? !draft && help.includes('esc Back') : help.includes('← Back'),
    next: help.includes('→ Next'),
    skip: !typing && help.includes('esc Skip'),
    toggle: !typing && help.includes('space Toggle'),
  };
  const writable = screen.windowViewers === 0;
  const prompt = {
    kind: 'antigravity', id: pending.id, revision: digest([pending.id, index, focus, selected, custom, draft, help, writable]),
    index, total: pending.questions.length, text: spec.text, options: spec.options, multiSelect: spec.multiSelect,
    selected, ...(custom && { custom }), controls, ...(typing && { draft }), writable,
  };
  const guards = rows.slice(header, helpRow + 1).flatMap((line, offset) =>
    line ? [{ row: header + offset, text: line }] : []);
  guards.push({ row: last, prefix: 'esc to cancel' });
  return { prompt, focus, enter, typing, screen, guards };
}

export const changedAntigravityQuestion = () =>
  new Failure(409, 'The Antigravity question changed or is being edited in the terminal. Review it and try again.', 'agy_question_changed');

export const unconfirmedAntigravityQuestion = () =>
  new Failure(409, 'Antigravity has not confirmed the reviewed answers. Check the terminal before taking another action.',
    'agy_question_unconfirmed');

// Quote both POSIX regular expression syntax and tmux format syntax. Matching
// the physical row number also fences changes to focus, selections and text.
export function antigravityQuestionRows(view) {
  const terms = view.guards.map(({ row, text, prefix }) => {
    const exact = text?.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&').replace(/[#},]/gu, '#$&');
    const pattern = prefix ? prefix + '([[:space:]]|$)' : exact + '[[:space:]]*$';
    return `#{==:#{C/r:^${pattern}},${row + 1}}`;
  });
  while (terms.length > 1) {
    const pairs = [];
    for (let i = 0; i < terms.length; i += 2) {
      pairs.push(i + 1 < terms.length ? `#{&&:${terms[i]},${terms[i + 1]}}` : terms[i]);
    }
    terms.splice(0, terms.length, ...pairs);
  }
  return terms[0] ?? '0';
}

export function antigravityQuestionGuard(view, location, command) {
  const foreground = `#{==:#{pane_current_command}.#{synchronize-panes}.#{pane_tty}.#{pane_height},${command}.0.${view.screen.tty}.${view.screen.height}}`;
  return `#{&&:#{&&:${location},${foreground}},${antigravityQuestionRows(view)}}`;
}

export function antigravityQuestionAnswer({ prompt }, action, readback = false) {
  const { text, options, selected, multiSelect, custom, draft, controls } = prompt;
  let answers;
  if (action?.kind === 'skip' && controls.skip) answers = [];
  else if (action?.kind === 'submit') {
    if (typeof action.text === 'string' && action.text.trim() && action.text.length <= 512 && !/\p{Cc}/u.test(action.text)
        && (!draft || draft === action.text || readback && normalized(draft) === normalized(action.text))) {
      answers = multiSelect ? [...selected.map((index) => options[index]), action.text] : [action.text];
    } else if (draft === undefined && action.text === undefined) {
      if (multiSelect && action.option === undefined) answers = [...selected.map((index) => options[index]), ...(custom ? [custom] : [])];
      else if (!multiSelect && Number.isSafeInteger(action.option) && options[action.option] !== undefined) answers = [options[action.option]];
    }
  }
  if (!answers) throw changedAntigravityQuestion();
  return { text, answers };
}

export function observedAntigravityQuestionAnswer({ prompt }) {
  return { text: prompt.text, answers: [...prompt.selected.map((index) => prompt.options[index]),
    ...(prompt.custom ? [prompt.custom] : [])] };
}

export function antigravityQuestionReview(id, items, action, identity) {
  const payload = items.map(({ answers }, index) => `A${index + 1}: ${answers.length ? answers.join(', ') : 'User Skipped'}`).join('\n');
  return { items, action, token: digest([id, items, action, identity.pid, identity.proc_start_ticks]),
    receipt: digest(payload) };
}

export function antigravityQuestionReceipt(pending, record) {
  if (record?.source !== 'MODEL' || record.type !== 'GENERIC' || record.step_index !== pending.step + 1
      || typeof record.content !== 'string') return null;
  const text = record.content.replaceAll('\r\n', '\n').trimEnd();
  if (record.status === 'CANCELED' && /\nStep was canceled$/u.test(text)) return { id: pending.id, status: 'cancelled' };
  if (record.status !== 'DONE') return null;
  const payload = /^Created At: [^\n]+\nCompleted At: [^\n]+\n(?:Duration: [^\n]+\n)?(A1: [\s\S]*)$/u.exec(text)?.[1];
  if (!payload) return null;
  return { id: pending.id, status: 'recorded', digest: digest(payload) };
}
