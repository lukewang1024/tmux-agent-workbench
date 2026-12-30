import { Failure } from './state.mjs';

const changed = () => new Failure(409, 'The window order changed. Refresh and try again.', 'window_order_changed');
const layout = '#{session_id}/#{session_grouped}/#{W:#{window_id}/#{window_index}/#{window_linked}X}';

// Rotate only the selected window slots. Keep unrelated windows, gaps in
// numbering, active window, pane IDs and shell processes intact.
export async function orderWindows(tmux, ordered) {
  if (!ordered.length) return;
  const { session, pane } = ordered[0];
  if (!/^\$\d+$/.test(session) || !/^%\d+$/.test(pane) || ordered.some((p) =>
    p.session !== session || p.linked || !/^@\d+$/.test(p.window) || !Number.isSafeInteger(p.windowIndex))
    || new Set(ordered.map((p) => p.window)).size !== ordered.length) throw changed();
  const slots = ordered.slice().sort((a, b) => a.windowIndex - b.windowIndex);
  const swaps = [];
  for (const [i, wanted] of ordered.entries()) {
    if (slots[i] === wanted) continue;
    const j = slots.indexOf(wanted, i + 1);
    swaps.push('swap-window -d -s ' + wanted.window + ' -t ' + slots[i].window);
    [slots[i], slots[j]] = [slots[j], slots[i]];
  }
  if (!swaps.length) return;
  const snapshot = (await tmux(['display-message', '-p', '-t', pane, layout])).trim();
  if (!/^\$\d+\/0\/(?:@\d+\/\d+\/[01]X)+$/.test(snapshot) || !snapshot.startsWith(session + '/')
      || ordered.some((p) => !snapshot.includes(p.window + '/' + p.windowIndex + '/0X'))) throw changed();
  // Recheck the entire session in tmux immediately before the command list.
  const result = await tmux(['if-shell', '-F', '-t', pane, '#{==:' + layout + ',' + snapshot + '}',
    [...swaps, 'display-message -p ordered'].join(' ; '), 'display-message -p changed']);
  if (result.trim() !== 'ordered') throw changed();
}
