// A terminal composer is recognized by its cursor and surrounding controls, not by
// a prompt glyph alone. Unknown screens stay in the terminal control path.
export const stripStyle = (line) => line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
export const border = /^\s*─{8,}\s*$/u;
export const traeBorders = [/^\s*▄{8,}(?:\s+\S.*)?\s*$/u, /^\s*▀{8,}\s*$/u];
export const traeTop = /^\s*─{8,}(?:\s+\S.*\s+─+)?\s*$/u;

export function frame({ rows, cursor }, top = border, bottom = top) {
  const before = rows.findLastIndex((line, index) => index < cursor && top.test(line));
  const after = rows.findIndex((line, index) => index > cursor && bottom.test(line));
  if (before < 0 || after < 0 || cursor - before > 6 || after - cursor > 6) return null;
  return { before, after, lines: rows.slice(before + 1, after), footer: rows.slice(after + 1).join('\n') };
}

export function claude(screen) {
  const box = frame(screen);
  const prompt = box?.lines[0].match(/^❯(?:[ \u00a0](.*))?$/u);
  if (!prompt) return null;
  if (box.lines.length !== 1 || screen.x !== 2) return 'draft';
  const text = (prompt[1] || '').trim();
  if (!text) return 'empty';
  return /^Try ["“].+["”]$/u.test(text) ? 'placeholder' : 'draft';
}

// Some Trae builds render their built-in suggestions without dim styling.
const traePlaceholders = new Set([
  'Explain this codebase', 'Summarize recent commits', 'Implement {feature}', 'Find and fix a bug in @filename',
  'Write tests for @filename', 'Improve documentation in @filename', 'Run /review on my current changes',
  'Use /skills to list available skills', 'Check recently modified functions for compatibility',
  'How many files have been modified?', 'Will this algorithm scale well?',
]);

export function traeFooter(box) {
  if (!box || !/^❯(?:\s|$)/u.test(box.lines[0])) return;
  const [status, permissions] = box.footer.trimStart().split('\n');
  const current = /^(\S.*?) +· +(?:(Context \d+% (?:left|unused)\b)|(?=[/~]|[A-Za-z]:[\\/]))(.*)$/u.exec(status);
  const nativeMode = /^\s*(?:▧ (Workspace Edit)|⛉ (Auto) Mode|☢ (Full Access))(?:\s|$)/iu.exec(permissions || '');
  // With no context usage (e.g. before the first turn), the permission row
  // distinguishes Trae's workspace status from unrelated composer output.
  const nativeContext = / · Context (?:\d+% (?:left|unused)|pending|—|[\d%a-z ]*…)$/u.test(status);
  if (current && (nativeMode || current[2] || nativeContext)) return { current, nativeMode };
}

// TraeX sometimes parks the hidden hardware cursor at the end of the
// permission bar after repainting. Only a known, dim, single-line hint in
// the complete idle frame can stand in for the usual insertion point.
export function traeCursor(screen) {
  const { cursor, x, cols, text } = screen;
  if (screen.cursorVisible !== false || !screen.bracketed || !Number.isInteger(cols)
      || x !== cols - 2 || cursor < 4) return screen;
  const raw = text.split('\n');
  const rows = raw.map(stripStyle);
  if (rows.findLastIndex((line) => line.trim()) !== cursor) return screen;
  const view = { raw, rows, cursor: cursor - 3, x: 2 };
  const box = frame(view, ...traeBorders);
  if (!traeFooter(box)?.nativeMode || box.lines.length !== 1 || box.before !== cursor - 4
      || !traePlaceholders.has(box.lines[0].slice(1).trim()) || trae(view) !== 'placeholder') return screen;
  return { ...screen, cursor: view.cursor, x: view.x };
}

export function trae(screen) {
  const shaded = frame(screen, ...traeBorders);
  const box = shaded || frame(screen, traeTop, border);
  if (!traeFooter(box)) return null;
  if (screen.x !== 2 || box.lines.slice(1).some((line) => line.trim())) return 'draft';
  const text = box.lines[0].slice(1).trim();
  if (!text) return 'empty';
  if (!shaded && traePlaceholders.has(text)) return 'placeholder';
  const hint = /❯(?:\x1b\[[\d;:]*m)*[ \u00a0](?:\x1b\[[\d;:]*m)*\x1b\[(?:0;)?2(?:;\d+)*m/u;
  return hint.test(screen.raw[box.before + 1]) ? 'placeholder' : 'draft';
}

export function pi(screen) {
  const box = frame(screen);
  if (!box || !/\([a-z\d_.-]+\)\s+\S+\s*$/imu.test(box.footer.replace(/\s+•[^\n]*$/mu, ''))) return null;
  if (!screen.raw[screen.cursor]?.startsWith('\x1b[7m') && screen.x === 0 && !screen.rows[screen.cursor]?.trim()) return null;
  return screen.x === 0 && box.lines.length === 1 && !box.lines[0].trim() ? 'empty' : 'draft';
}

export function opencode({ raw, rows, cursor, x }) {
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
