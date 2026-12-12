import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { claude, opencode, stripStyle } from './terminal-composer.mjs';

const [socket, session, window, pane, kind, input] = process.argv.slice(2);
const selectors = { claude: [claude, 'End'], opencode: [opencode, 'Right'] };
const [composer, probe] = selectors[kind] || [];
const location = [session, window, pane].join('|');
const locationFormat = '#{session_id}|#{window_id}|#{pane_id}';
const screenFormat = locationFormat + '|#{pane_dead}|#{pane_in_mode}|#{bracket_paste_flag}|#{cursor_y}|#{cursor_x}';
const tmux = (args, bytes) => execFileSync('tmux', ['-S', socket, ...args], {
  encoding: 'utf8', input: bytes, stdio: ['pipe', 'pipe', 'ignore'], timeout: 1700,
});
const text = typeof input === 'string' ? input.replaceAll('\r\n', '\n').replaceAll('\r', '\n') : '';
const invalid = () => { throw new Error('The Agent moved, is busy, or has an open terminal draft.'); };

function screen() {
  const result = tmux(['display-message', '-p', '-t', pane, screenFormat, ';', 'capture-pane', '-p', '-e', '-t', pane]);
  const start = result.indexOf('\n');
  const [s, w, p, dead, inMode, bracketed, y, x] = result.slice(0, start).split('|');
  const raw = result.slice(start + 1).split('\n');
  if ([s, w, p].join('|') !== location || dead !== '0' || inMode !== '0' || bracketed !== '1') invalid();
  const view = { cursor: Number(y), x: Number(x), raw, rows: raw.map(stripStyle) };
  const state = composer(view);
  if (state !== 'empty' && state !== 'placeholder') invalid();
  return { ...view, state };
}

async function submit() {
  if (!composer || !/^\$\d+$/.test(session) || !/^@\d+$/.test(window) || !/^%\d+$/.test(pane)
      || !text.startsWith('[Workbench ') || Buffer.byteLength(text) > 32768
      || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text)) invalid();
  const buffer = 'workbench-notice-' + randomUUID();
  tmux(['load-buffer', '-b', buffer, '-'], text);
  try {
    const before = screen();
    if (before.state === 'placeholder') {
      tmux(['send-keys', '-t', pane, probe]);
      await delay(450);
      const after = screen();
      if (after.x !== before.x || after.cursor !== before.cursor) invalid();
    }
    // Check the location and input mode again in the same tmux command as
    // the paste. The UUID buffer is private to this invocation.
    const condition = '#{==:' + screenFormat.split('|#{cursor_y}')[0] + ',' + location + '|0|0|1}';
    const result = tmux(['if-shell', '-F', '-t', pane, condition,
      'paste-buffer -p -r -d -b ' + buffer + ' -t ' + pane + ' ; send-keys -t ' + pane + ' Enter',
      'display-message -p unavailable',
    ]);
    if (result.trim() === 'unavailable') invalid();
  } finally {
    try { tmux(['delete-buffer', '-b', buffer]); } catch { /* paste-buffer already removed it */ }
  }
}

try { await submit(); } catch (error) {
  process.stderr.write(error.message.replace(/[\r\n]/g, ' ') + '\n');
  process.exitCode = 1;
}
