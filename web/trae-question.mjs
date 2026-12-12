import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Failure } from './state.mjs';

const maxTail = 2 * 1024 * 1024;
const ansi = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const boundary = new Set(['task_started', 'task_complete', 'turn_started', 'turn_completed', 'turn_aborted']);
const token = /^[a-z0-9_.:-]{1,160}$/i;
const heading = /^\s*Question (\d+)\/(\d+)(?: \((\d+) unanswered\))?$/;
const keySeparator = '(?: *\\| *| )';
const questionKeys = new RegExp('^(?:(space (?:to )?toggle)' + keySeparator + ')?'
  + '(?:type to answer' + keySeparator + ')?tab (?:to )?add notes' + keySeparator + 'enter (?:to )?submit (answer|all)'
  + '(?:' + keySeparator + '←/→ navigate questions)?' + keySeparator + 'esc (?:to )?interrupt$');
const normalize = (value) => value.trim().replace(/\s+/gu, ' ');
const safeText = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit
  && !/[\x00-\x08\x0b-\x1f\x7f]/u.test(value);

function questionInput(value) {
  let input;
  try { input = JSON.parse(value); } catch { return; }
  if (input?.isBlocking === false || !Array.isArray(input?.questions) || !input.questions.length || input.questions.length > 4) return;
  const result = [];
  for (const question of input.questions) {
    const { question: text, multiSelect = false, options } = question ?? {};
    if (question?.isSecret || !safeText(text, 1800) || typeof multiSelect !== 'boolean'
        || !Array.isArray(options) || !options.length || options.length > 6
        || options.some((option) => !safeText(option?.label, 180) || /[\r\n]/.test(option.label))
        || new Set(options.map(({ label }) => normalize(label))).size !== options.length) return;
    result.push({ text, multiSelect,
      options: options.map(({ label, description }) => ({ label, ...(safeText(description, 1500) && { description }) })) });
  }
  if (new Set(result.map(({ text }) => normalize(text))).size === result.length) return result;
}

function storedItems(row) {
  if (row?.type === 'response_item') return [row.payload];
  if (row?.type === 'history_mutation' && row.payload?.operation === 'append' && Array.isArray(row.payload.items)) return row.payload.items;
  return [];
}

function itemTurn(row, item) {
  const turn = row.payload?.turn_id;
  const itemTurn = item?.internal_chat_message_metadata_passthrough?.turn_id;
  return turn && itemTurn && turn !== itemTurn ? null : turn || itemTurn;
}

function parse(value) {
  try { return JSON.parse(value); } catch { return null; }
}

async function readRollout(source, read) {
  if (source?.format !== 'trae-canonical' || !source.binding) return;
  const file = await open(source.filename, 'r');
  try {
    if (!await source.binding.verify(file)) return;
    const { size, dev, ino } = await file.stat();
    const start = Math.max(0, size - maxTail);
    const bytes = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
    const buffer = bytes.subarray(0, bytesRead);
    const first = start ? buffer.indexOf(10) + 1 : 0;
    function* records() {
      for (let end = buffer.lastIndexOf(10); end >= first;) {
        const begin = buffer.lastIndexOf(10, end - 1) + 1;
        if (begin < first || end === 0) break;
        const line = buffer.subarray(begin, end);
        if (line.includes('"AskUserQuestion"') || line.includes('"function_call_output"')
            || line.includes('"event_msg"') || line.includes('"history_mutation"')) {
          yield { offset: start + begin, row: parse(line.toString('utf8')) };
        }
        end = begin - 1;
      }
    }
    const result = read(records(), [dev, ino]);
    if (await source.binding.verify(file)) return result;
  } finally { await file.close(); }
}

export async function pendingTraeQuestion(source, process, pane) {
  return readRollout(source, (records, file) => {
    const answered = new Set();
    let pending;
    for (const { row, offset } of records) {
      if (row?.type === 'event_msg' && boundary.has(row.payload?.type)) break;
      if (row?.type === 'history_mutation' && row.payload?.operation !== 'append') break;
      for (const item of storedItems(row).toReversed()) {
        if (item?.type === 'function_call_output') answered.add(item.call_id);
        if (item?.type !== 'function_call' || item.name !== 'AskUserQuestion' || answered.has(item.call_id)) continue;
        const turn = itemTurn(row, item);
        const questions = questionInput(item.arguments);
        if (!token.test(turn || '') || !token.test(item.call_id || '') || !questions) return;
        if (pending) {
          if (pending.call === item.call_id && pending.turn === turn
              && JSON.stringify(pending.questions) === JSON.stringify(questions)) continue;
          return;
        }
        const id = createHash('sha256').update(JSON.stringify([
          file, offset, source.id, process.pid, process.proc_start_ticks ?? process.started_at_ticks,
          pane.key, pane.session, pane.window, turn, item.call_id, questions,
        ])).digest('hex');
        pending = { id, call: item.call_id, turn, offset, questions };
      }
    }
    return pending;
  });
}

export function traeQuestionFrame(screen) {
  if (screen.cursorVisible !== false) return;
  const rows = screen.text.split('\n').map((line) => line.replace(ansi, '').trimEnd());
  const head = rows.findLastIndex((line) => heading.test(line));
  const match = head >= 0 && heading.exec(rows[head]);
  if (!match) return;
  const index = Number(match[1]) - 1;
  const total = Number(match[2]);
  // TraeX omits the unanswered counter after the last question has a selection.
  const remaining = Number(match[3] ?? 0);
  if (index < 0 || index >= total || total > 4 || remaining > total) return;
  const divider = rows.slice(0, head).findLast((line) => line.trim());
  if (!/^\s*─{8,}$/.test(divider || '')) return;
  const end = rows.findLastIndex((line) => line.trim());
  // The footer can wrap, with separators omitted at the start of a new row.
  for (let footerStart = Math.max(head + 1, end - 5); footerStart <= end; footerStart++) {
    const controls = questionKeys.exec(normalize(rows.slice(footerStart, end + 1).join(' ')));
    if (controls) return { rows, head, index, total, remaining, footerStart,
      multiSelect: Boolean(controls[1]), submitAll: controls[2] === 'all' };
  }
}

export function readTraeQuestionScreen(screen, questions) {
  const frame = traeQuestionFrame(screen);
  if (!frame || frame.total !== questions.length) return;
  const { rows, head, index, remaining, footerStart, multiSelect, submitAll } = frame;
  const question = questions[index];
  if (multiSelect !== question.multiSelect) return;
  const numbered = /^\s*(❯\s*)?(?:\[([ ✓])\]\s*)?(\d+)\.\s+(.+)$/u;
  const start = rows.findIndex((line, at) => at > head && numbered.test(line));
  if (start < 0 || normalize(rows.slice(head + 1, start).join(' ')) !== normalize(question.text)) return;
  const choices = [];
  for (let at = start; at < footerStart; at++) {
    const option = numbered.exec(rows[at]);
    if (!option) {
      if (rows[at].trim() && !/^ {6,}\S/.test(rows[at])) return;
      continue;
    }
    const choice = choices.length;
    const label = question.options[choice]?.label?.trim();
    if (Number(option[3]) !== choice + 1 || Boolean(option[2]) !== question.multiSelect) return;
    const body = option[4];
    if (label ? body !== label && !body.startsWith(label + '  ')
      : choice !== question.options.length || !/^(?:Other|None of the above)(?: {2,}|$)/.test(body)) return;
    // Some TraeX redraws preserve the focus arrow but lose the reverse-video
    // escape sequence in tmux's capture. The arrow identifies the active row.
    choices.push({ focused: Boolean(option[1]), checked: option[2] === '✓' });
  }
  if (choices.length < question.options.length || choices.filter(({ focused }) => focused).length !== 1) return;
  return { index, remaining, focus: choices.findIndex(({ focused }) => focused),
    checked: choices.flatMap(({ checked }, choice) => checked ? [choice] : []), submitAll };
}

export function freshTraeQuestion(view, questions) {
  return view?.index === 0 && view.remaining === questions.length && !view.checked.length;
}

export function traeQuestionPrompt(observed) {
  if (!observed || !freshTraeQuestion(observed.view, observed.pending.questions)) return;
  const { pending, view } = observed;
  // The pending call identifies the question throughout submission. The
  // browser's action additionally belongs to the focus visible at discovery.
  const id = createHash('sha256').update(JSON.stringify([pending.id, view.focus, view.submitAll])).digest('hex');
  return { id, questions: pending.questions };
}

export function traeQuestionFailure() {
  return new Failure(409, 'The TraeX question changed or could not be verified. Check the terminal.', 'trae_question_changed');
}

export function traeQuestionAnswers(answers, questions) {
  if (!Array.isArray(answers) || answers.length !== questions.length) throw new Failure(400, 'Answer each question.');
  return answers.map((answer, index) => {
    const { multiSelect, options } = questions[index];
    if (!Array.isArray(answer) || !answer.length || (!multiSelect && answer.length !== 1)
        || new Set(answer).size !== answer.length || answer.some((value) => !Number.isInteger(value) || value < 0 || value >= options.length)) {
      throw new Failure(400, 'Choose valid options for each question.');
    }
    return answer.toSorted((first, second) => first - second);
  });
}

export async function traeQuestionReceipt(source, pending, answers) {
  return readRollout(source, (records) => {
    for (const { row, offset } of records) {
      if (offset <= pending.offset) break;
      for (const item of storedItems(row)) {
        if (item?.type !== 'function_call_output' || item.call_id !== pending.call || itemTurn(row, item) !== pending.turn) continue;
        const received = parse(item.output)?.answers;
        return pending.questions.every(({ text, options }, index) => {
          const labels = received?.[text]?.answers;
          return Array.isArray(labels) && labels.length === answers[index].length
            && answers[index].every((choice) => labels.includes(options[choice].label));
        });
      }
    }
  });
}

export async function submitTraeSelections(pending, answers, { observe, press, receipt }, initial) {
  let view = initial;
  async function wait(check) {
    const until = Date.now() + 1100;
    do {
      const next = await observe();
      if (next && check(next)) return next;
      await delay(45);
    } while (Date.now() < until);
    throw traeQuestionFailure();
  }
  async function move(focus) {
    const distance = focus - view.focus;
    if (!distance) return;
    await press(view, Array(Math.abs(distance)).fill(distance > 0 ? 'Down' : 'Up'));
    const before = view;
    view = await wait((next) => next.index === before.index && next.focus === focus && next.remaining === before.remaining
      && next.checked.join(',') === before.checked.join(','));
  }
  for (const [index, question] of pending.questions.entries()) {
    if (view.index !== index || view.remaining !== pending.questions.length - index || view.checked.length) throw traeQuestionFailure();
    for (const [position, choice] of answers[index].entries()) {
      await move(choice);
      if (question.multiSelect) {
        await press(view, ['Space']);
        const selected = answers[index].slice(0, position + 1).join(',');
        view = await wait((next) => next.index === index && next.focus === choice
          && next.remaining === pending.questions.length - index - 1 && next.checked.join(',') === selected);
      }
    }
    if (view.submitAll && index !== pending.questions.length - 1) throw traeQuestionFailure();
    await press(view, ['Enter']);
    if (index < pending.questions.length - 1) view = await wait((next) => next.index === index + 1);
  }
  const until = Date.now() + 3200;
  do {
    const result = await receipt();
    if (result === true) return { answered: true };
    if (result === false) break;
    await delay(80);
  } while (Date.now() < until);
  throw traeQuestionFailure();
}
