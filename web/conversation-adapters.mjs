// A terminal composer is recognized by its cursor and surrounding controls, not by
// a prompt glyph alone. Unknown screens stay in the terminal control path.
const stripStyle = (line) => line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
const border = /^\s*─{8,}\s*$/u;
const traeBorders = [/^\s*▄{8,}\s*$/u, /^\s*▀{8,}\s*$/u];
const imagePrefix = /^❯\s*/u;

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

// Some Trae builds render their built-in suggestions without dim styling.
const traePlaceholders = new Set([
  'Explain this codebase', 'Summarize recent commits', 'Implement {feature}', 'Find and fix a bug in @filename',
  'Write tests for @filename', 'Improve documentation in @filename', 'Run /review on my current changes',
  'Use /skills to list available skills', 'Check recently modified functions for compatibility',
  'How many files have been modified?', 'Will this algorithm scale well?',
]);

function trae(screen) {
  const shaded = frame(screen, ...traeBorders);
  const box = shaded || frame(screen);
  if (!box || !/^❯(?:\s|$)/u.test(box.lines[0])
      || !/^\s*[^\n]+ · Context \d+% left(?: ·|$)/m.test(box.footer)) return null;
  if (screen.x !== 2 || box.lines.slice(1).some((line) => line.trim())) return 'draft';
  const text = box.lines[0].slice(1).trim();
  if (!text) return 'empty';
  if (!shaded && traePlaceholders.has(text)) return 'placeholder';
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

function imageDraft(screen, prompt) {
  const raw = screen.text.split('\n');
  const view = { rows: raw.map(stripStyle), cursor: screen.cursor };
  const box = frame(view, ...prompt.borders) || frame(view);
  if (!box || !prompt.prefix.test(box.lines[0])) return null;
  const value = box.lines.join(' ').replace(prompt.prefix, '').trim();
  if (!/^(?:\[Image #\d+\] *)+$/u.test(value)) return null;
  return [...value.matchAll(/\[Image #(\d+)\]/gu)].length;
}

function terminal(read, { cursorProbe = 'End', history, imagePrompt, permissions, operations = {}, features = {} } = {}) {
  return Object.freeze({
    mode: 'terminal', history, cursorProbe, permissions,
    features: Object.freeze({ ...(imagePrompt && { images: true }), ...(permissions && { permission: true }), ...features }),
    operations: Object.freeze({ ...(permissions && { capabilities: 'terminalCapabilities', changePermission: 'changeTerminalPermission' }), ...operations }),
    read({ text, cursor, x }) {
      const raw = text.split('\n');
      if (!Number.isInteger(cursor) || !Number.isInteger(x) || raw[cursor] === undefined) return null;
      return read({ raw, rows: raw.map(stripStyle), cursor, x });
    },
    ...(imagePrompt && { imageCount: (screen) => imageDraft(screen, imagePrompt) }),
    send: (node, entry, prompt) => node.deliverTerminalPrompt(entry, prompt),
    settings: (node, entry, args) => node.readTerminalSettings(entry, args),
  });
}

const claudePermissionOptions = Object.freeze([
  { id: 'manual', mode: 'manual', labelKey: 'permission_manual', marker: 'manual mode on' },
  { id: 'acceptEdits', mode: 'acceptEdits', labelKey: 'permission_acceptEdits', marker: 'accept edits on' },
  { id: 'plan', mode: 'plan', labelKey: 'permission_plan', marker: 'plan mode on' },
  { id: 'auto', mode: 'auto', labelKey: 'permission_autoShort', marker: 'auto mode on' },
  { id: 'bypassPermissions', mode: 'bypassPermissions', labelKey: 'permission_yolo', marker: 'bypass permissions on' },
]);
const claudePermissions = Object.freeze({
  key: 'BTab',
  read(screen) {
    const view = { rows: screen.text.split('\n').map(stripStyle), cursor: screen.cursor };
    const footer = frame(view)?.footer;
    if (!footer) return null;
    return claudePermissionOptions.find(({ marker }) => footer.includes(marker)) || null;
  },
  options(current) {
    return claudePermissionOptions.filter(({ id }, index) => index < 3 || id === current?.id);
  },
});
const traeAdapter = terminal(trae, { history: 'trae', imagePrompt: { prefix: imagePrefix, borders: traeBorders } });
const codex = Object.freeze({
  mode: 'native', history: 'codex', hookThread: true,
  features: Object.freeze({ images: true, model: true, permission: true, speed: true,
    commands: true, skills: true, queue: true, goal: true, interrupt: true, sendWhileWorking: true }),
  operations: Object.freeze({
    changeSettings: 'changeCodexSettings', changePermission: 'changeCodexPermission', changeSpeed: 'changeCodexSpeed',
    capabilities: 'codexCapabilities', slashCommand: 'codexSlashCommand', chatQueue: 'readCodexChatQueue', goal: 'readCodexChatGoal',
    interrupt: 'interruptConversation', completionSummary: 'codexCompletionSummary', previewFile: 'readConversationFile',
  }),
  send: (node, entry, prompt) => node.deliverCodexPrompt(entry, prompt),
  settings: (node, entry, args) => node.readCodexSettings(entry, args),
});
const adapters = new Map([
  ['codex', codex],
  ['claude', terminal(claude, { history: 'claude', imagePrompt: { prefix: imagePrefix, borders: [] }, permissions: claudePermissions })],
  ['trae', traeAdapter], ['traex', traeAdapter],
  ['opencode', terminal(opencode, { cursorProbe: 'Right' })],
  ['pi', terminal(pi)], ['antigravity', terminal(antigravity)],
]);

export function conversationAdapter(kind) { return adapters.get(kind); }
