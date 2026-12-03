// A terminal composer is recognized by its cursor and surrounding controls, not by
// a prompt glyph alone. Unknown screens stay in the terminal control path.
const stripStyle = (line) => line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
const border = /^\s*─{8,}\s*$/u;

function frame({ rows, cursor }, top = border, bottom = top) {
  const before = rows.findLastIndex((line, index) => index < cursor && top.test(line));
  const after = rows.findIndex((line, index) => index > cursor && bottom.test(line));
  if (before < 0 || after < 0 || cursor - before > 6 || after - cursor > 6) return null;
  return { before, after, lines: rows.slice(before + 1, after), footer: rows.slice(after + 1).join('\n') };
}

function claude(screen) {
  const box = frame(screen);
  const prompt = box?.lines[0].match(/^❯(?:[ \u00a0](.*))?$/u);
  if (!prompt) return null;
  if (box.lines.length !== 1 || screen.x !== 2) return 'draft';
  const text = (prompt[1] || '').trim();
  if (!text) return 'empty';
  return /^Try ["“].+["”]$/u.test(text) ? 'placeholder' : 'draft';
}

function trae(screen) {
  const box = frame(screen, /^\s*▄{8,}\s*$/u, /^\s*▀{8,}\s*$/u) || frame(screen);
  if (!box || !/^❯(?:\s|$)/u.test(box.lines[0])
      || !/^\s*[^\n]+ · Context \d+% left(?: ·|$)/m.test(box.footer)) return null;
  if (screen.x !== 2 || box.lines.slice(1).some((line) => line.trim())) return 'draft';
  if (!box.lines[0].slice(1).trim()) return 'empty';
  const hint = /❯(?:\x1b\[[\d;:]*m)*[ \u00a0](?:\x1b\[[\d;:]*m)*\x1b\[2m/u;
  return hint.test(screen.raw[box.before + 1]) ? 'placeholder' : 'draft';
}

function antigravity(screen) {
  const box = frame(screen);
  if (!box || !/^>(?:\s|$)/.test(box.lines[0]) || !/^\? for shortcuts\b/m.test(box.footer)
      || screen.rows.some((line) => /^(?:\s*⎿\s*)?Eligibility check failed:/.test(line))) return null;
  return screen.x === 2 && box.lines.length === 1 && !box.lines[0].slice(1).trim() ? 'empty' : 'draft';
}

function pi(screen) {
  const box = frame(screen);
  if (!box || !/\([a-z\d_.-]+\)\s+\S+\s*$/imu.test(box.footer.replace(/\s+•[^\n]*$/mu, ''))) return null;
  if (!screen.raw[screen.cursor]?.startsWith('\x1b[7m') && screen.x === 0 && !screen.rows[screen.cursor]?.trim()) return null;
  return screen.x === 0 && box.lines.length === 1 && !box.lines[0].trim() ? 'empty' : 'draft';
}

function opencode({ raw, rows, cursor, x }) {
  const row = rows[cursor] || '';
  const prompt = /^( *)┃ {0,2}(.*)$/u.exec(row);
  if (!prompt) return null;
  const rail = prompt[1] + '┃';
  const begin = rows.findLastIndex((line, index) => index < cursor && !line.startsWith(rail)) + 1;
  const end = rows.findIndex((line, index) => index > cursor && !line.startsWith(rail));
  if (end < 0 || end - begin > 8 || !rows[end].trimStart().startsWith('╹')
      || !rows.slice(cursor + 1, end).some((line) => / · /u.test(line))) return null;
  if (x !== prompt[1].length + 3 || rows.slice(begin, cursor).some((line) => line.slice(rail.length).trim())) return 'draft';
  const text = prompt[2].trim();
  if (!text) return 'empty';
  if (!/^Ask anything(?:…|\.\.\.)(?: ["“].*["”])?$/u.test(text)) return 'draft';
  // The modern TUI changes foreground color after the gutter spaces when
  // drawing a hint. User-entered text inherits the editor foreground.
  if (/┃(?:\x1b\[[0-9;]*m)*  \x1b\[38;(?:2|5);[0-9;]+mAsk anything/u.test(raw[cursor])) return 'empty';
  return 'placeholder';
}

const composers = { claude, trae, opencode, pi, antigravity };
const terminal = (read, cursorProbe) => Object.freeze({
  mode: 'terminal', cursorProbe,
  read({ text, cursor, x }) {
    const raw = text.split('\n');
    if (!Number.isInteger(cursor) || !Number.isInteger(x) || raw[cursor] === undefined) return null;
    return read({ raw, rows: raw.map(stripStyle), cursor, x });
  },
});
const adapters = new Map(Object.entries(composers).map(([id, read]) => [id, terminal(read, id === 'opencode' ? 'Right' : 'End')]));
adapters.set('traex', adapters.get('trae'));
adapters.set('codex', Object.freeze({ mode: 'codex' }));

export function conversationAdapter(kind) { return adapters.get(kind); }
