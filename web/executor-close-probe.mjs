import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { codexComposer, codexInputBlock, codexInputScreen } from './codex.mjs';
import { codexDispatchRelease, readCodexGoal } from './codex-control.mjs';

const [, , socket, pane, control, thread, mode] = process.argv;
const run = promisify(execFile);
const force = mode === 'inspect' || mode === 'force';
try {
  const [queue, goal] = await Promise.all([
    codexDispatchRelease(control, thread, { allowUnloaded: force, allowActive: force }), readCodexGoal(control, thread),
  ]);
  const goalPending = Boolean(goal && goal.status !== 'complete');
  if (queue === 'queued') process.exitCode = 2;
  else if (queue === 'not-idle' || (!force && (queue !== 'idle' || goalPending))) process.exitCode = 3;
  else {
    const { stdout } = await run('tmux', ['-S', socket, 'display-message', '-p', '-t', pane,
      '#{cursor_y}|#{cursor_x}|#{pane_width}|#{cursor_flag}|#{pane_input_off}',
      ';', 'capture-pane', '-p', '-e', '-t', pane], { timeout: 2000, maxBuffer: 384 * 1024 });
    const newline = stdout.indexOf('\n');
    const [cursor, x, cols, visible, guarded] = stdout.slice(0, newline).split('|');
    if (newline < 0 || guarded !== (mode === 'inspect' ? '0' : '1')) throw new Error('Unexpected input guard state.');
    const screen = codexInputScreen({ text: stdout.slice(newline + 1), cursor: Number(cursor),
      x: Number(x), cols: Number(cols), cursorVisible: visible === '1' });
    const composer = visible === '1' && !codexInputBlock(screen) ? codexComposer(screen) : null;
    if (!force) process.exitCode = composer === '' ? 0 : 4;
    else console.log(JSON.stringify({
      thread: queue, goalPending,
      terminal: composer === '' ? 'empty' : composer === null ? 'obscured' : 'draft',
      ...(composer && { draftFingerprint: createHash('sha256').update(composer).digest('hex') }),
    }));
  }
} catch {
  process.exitCode = 1;
}
