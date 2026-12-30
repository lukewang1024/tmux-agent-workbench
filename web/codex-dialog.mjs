import { codexGoalMatches } from './public/codex-dialog-match.js';

// A Codex picker is drawn over the transcript, so a line-based diff cannot
// distinguish its contents from the text on either side of the picker.
const sgr = /^\x1b\[([0-9;]*)m/u;
const hyperlink = /^\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/u;
const strip = (text) => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '')
  .replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');

function cellWidth(character) {
  const code = character.codePointAt(0);
  // A combining sequence, emoji, or an unrecognized terminal width cannot be
  // cropped reliably. In that case the caller asks the user to open the terminal.
  if (code < 32 || code === 127 || code > 0xffff || /[\p{Mark}\p{Cf}]/u.test(character)) return null;
  if (code >= 0x1100 && (code <= 0x115f || code === 0x2329 || code === 0x232a
      || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
      || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xfe10 && code <= 0xfe19) || (code >= 0xfe30 && code <= 0xfe6f)
      || (code >= 0xff01 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6))) return 2;
  if (code < 0x7f || code === 0x00b7 || code === 0x2022 || code === 0x203a
      || (code >= 0x2500 && code <= 0x257f)) return 1;
  return null;
}

function cells(row, limit) {
  const result = [];
  let reverse = false;
  let bold = false;
  let dim = false;
  for (let offset = 0; offset < row.length && result.length < limit;) {
    if (row[offset] === '\x1b') {
      const rest = row.slice(offset);
      const link = hyperlink.exec(rest);
      if (link) { offset += link[0].length; continue; }
      const match = sgr.exec(rest);
      if (!match) return null;
      const params = match[1] ? match[1].split(';').map(Number) : [0];
      for (let i = 0; i < params.length; i += 1) {
        const value = params[i];
        if (value === 0) { reverse = false; bold = false; dim = false; }
        else if (value === 27) reverse = false;
        else if (value === 7) reverse = true;
        else if (value === 1) bold = true;
        else if (value === 2) dim = true;
        else if (value === 22) { bold = false; dim = false; }
        else if (value === 38 || value === 48 || value === 58) {
          if (params[i + 1] === 5 && i + 2 < params.length) i += 2;
          else if (params[i + 1] === 2 && i + 4 < params.length) i += 4;
          else return null;
        }
      }
      offset += match[0].length;
      continue;
    }
    const character = String.fromCodePoint(row.codePointAt(offset));
    const width = cellWidth(character);
    if (width === null || result.length + width > limit) return null;
    result.push({ character, reverse, bold, dim, continuation: false });
    if (width === 2) result.push({ character: '', reverse, bold, dim, continuation: true });
    offset += character.length;
  }
  return result;
}

function cropped(row, left, right) {
  const parsed = cells(row, right);
  if (!parsed || parsed[left]?.continuation) return null;
  return parsed.slice(left, right).map(({ character }) => character).join('').trimEnd();
}

function replaceGoal(screen, rows) {
  const { cursor, x: right, cols } = screen;
  if (screen.cursorVisible !== false || !Number.isInteger(cursor) || !Number.isInteger(right)
      || !Number.isInteger(cols) || right > cols || right < 12 || cursor < 0 || cursor >= rows.length) return null;
  const heading = 'Replace goal?';
  const candidates = [];
  for (let y = Math.max(0, cursor - 30); y < cursor; y += 1) {
    const parsed = cells(rows[y], right);
    if (!parsed) continue;
    for (let x = 2; x + heading.length <= right; x += 1) {
      if (parsed.slice(x, x + heading.length).map(({ character }) => character).join('') === heading) {
        candidates.push({ y, left: x - 2 });
      }
    }
  }
  if (candidates.length !== 1) return null;
  const { y, left } = candidates[0];
  const body = rows.slice(y, cursor + 1).map((row) => cropped(row, left, right));
  if (body.some((row) => row === null) || body[0].trim() !== heading
      || !/^New objective:(?:\s|$)/u.test(body[1]?.trim() || '')
      || body.at(-1).trim() !== 'enter select · esc back') return null;
  const option1 = body.findIndex((row) => /^(?:›\s*)?1\. Replace current goal(?:\s{2,}|$)/u.test(row.trim()));
  const option2 = body.findIndex((row) => /^(?:›\s*)?2\. Cancel(?:\s{2,}|$)/u.test(row.trim()));
  if (option1 < 2 || option2 <= option1 || option2 >= body.length - 1) return null;
  const description = (start, end, label) => [body[start].trim().replace(/^›\s*/u, '').slice(label.length),
    ...body.slice(start + 1, end)].join('').replace(/\s+/gu, '');
  const firstDescription = description(option1, option2, '1. Replace current goal');
  const secondDescription = description(option2, body.length - 1, '2. Cancel');
  if ((firstDescription && firstDescription !== 'Setthenewobjectiveandstartitnow')
      || (secondDescription && secondDescription !== 'Keepthecurrentgoal')) return null;
  const objective = [body[1].trim().slice('New objective:'.length), ...body.slice(2, option1)]
    .map((line) => line.trim()).filter(Boolean).join('\n');
  if (!objective) return null;
  const headingCells = cells(rows[y], right)?.slice(left + 2, left + 2 + heading.length);
  if (!headingCells || headingCells.some((cell) => !cell.bold)) return null;
  for (let index = 1; index < option1; index += 1) {
    const objective = cells(rows[y + index], right);
    if (!objective || objective.slice(left, right).some((cell) => cell.character.trim() && !cell.dim)) return null;
  }
  // An ellipsis in the objective may indicate that Codex clipped it.
  if (body.slice(1, option1).some((row) => /(?:…|\.\.\.)\s*$/u.test(row))) return null;
  const choices = [option1, option2];
  const selected = choices.filter((index) => /^›\s/u.test(body[index].trim()));
  if (selected.length !== 1) return null;
  const selectedRow = cells(rows[y + selected[0]], right);
  if (!selectedRow || selectedRow.length < right || selectedRow[left]?.character !== '›'
      || selectedRow.slice(left, right).some((cell) => !cell.reverse)
      || selectedRow[left - 1]?.reverse) return null;
  return { kind: 'replace_goal', text: body.join('\n').trim(), objective };
}

export function codexDialogMatchesCommand(dialog, command) {
  if (dialog?.kind !== 'replace_goal' || typeof dialog.objective !== 'string' || typeof command !== 'string') return false;
  const expected = /^\/goal\s+(.+)$/iu.exec(command)?.[1];
  return Boolean(expected && codexGoalMatches(dialog.objective, expected));
}

export function codexDialog(screen) {
  if (!screen || typeof screen.text !== 'string') return null;
  const rows = screen.text.split('\n');
  const result = replaceGoal(screen, rows);
  if (result) return result;
  const cursor = Number.isInteger(screen.cursor) ? screen.cursor : rows.length - 1;
  const near = rows.slice(Math.max(0, cursor - 30), Math.min(rows.length, cursor + 4)).map(strip).join('\n');
  const footer = /enter\s+(?:select|submit|continue)\s*·\s*esc\s+(?:back|skip|cancel)/u;
  // A partial, unfamiliar or unstyled picker must not be displayed as a
  // transcript diff: its background can contain unrelated commands or output.
  if ((screen.cursorVisible === false && (/Replace goal\?|New objective:/u.test(near)
      || footer.test(near) || /›\s*[12]\.\s*(?:Replace|Cancel)/u.test(near)))
      || (/Replace goal\?/u.test(near) && footer.test(strip(rows[cursor] || '')))) {
    return { kind: 'unknown' };
  }
  return null;
}
