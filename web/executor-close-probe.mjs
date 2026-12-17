import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { codexComposer, codexInputBlock, codexInputScreen } from './codex.mjs';
import { codexDispatchRelease, readCodexGoal } from './codex-control.mjs';

const [, , socket, pane, control, thread] = process.argv;
const run = promisify(execFile);
try {
  const [queue, goal] = await Promise.all([
    codexDispatchRelease(control, thread), readCodexGoal(control, thread),
  ]);
  if (queue === 'queued') process.exitCode = 2;
  else if (queue !== 'idle' || (goal && goal.status !== 'complete')) process.exitCode = 3;
  else {
    const { stdout } = await run('tmux', ['-S', socket, 'display-message', '-p', '-t', pane,
      '#{cursor_y}|#{cursor_x}|#{pane_width}|#{cursor_flag}|#{pane_input_off}',
      ';', 'capture-pane', '-p', '-e', '-t', pane], { timeout: 2000, maxBuffer: 384 * 1024 });
    const newline = stdout.indexOf('\n');
    const [cursor, x, cols, visible, guarded] = stdout.slice(0, newline).split('|');
    const screen = codexInputScreen({ text: stdout.slice(newline + 1), cursor: Number(cursor),
      x: Number(x), cols: Number(cols), cursorVisible: visible === '1' });
    const empty = guarded === '1' && visible === '1'
      && !codexInputBlock(screen) && codexComposer(screen) === '';
    process.exitCode = empty ? 0 : 4;
  }
} catch {
  process.exitCode = 1;
}
