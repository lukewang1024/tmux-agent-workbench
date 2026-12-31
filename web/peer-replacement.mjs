// Local CLI helper. The shell owns the grace period, this process owns
// the file locks, SQLite commit and recovery of detached successors.
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { hash, workbenchState } from './state.mjs';
import { boardCards, transferPeer } from './state-db.mjs';

const [cli, source, target, request, locked] = process.argv.slice(2);
const run = (file, ...args) => execFileSync(file, args, { encoding: 'utf8', timeout: 10000, maxBuffer: 16 << 20 }).trim();
const tmux = (...args) => run('tmux', ...args);
const field = (pane, format) => tmux('display-message', '-pt', pane, format);
function check(ok, message) { if (!ok) throw Error(message); }

function pair() {
  const snapshot = JSON.parse(run(cli, 'agent', 'list'));
  check(realpathSync(snapshot.server) === realpathSync(field(source, '#{socket_path}')), 'Wrong tmux server');
  const server = hash(realpathSync(snapshot.server)).slice(0, 16);
  function live(pane, marker) {
    const rows = snapshot.agents.filter((a) => a.target.pane_id === pane && !a.exited && !a.stale);
    const agent = rows[0];
    check(rows.length === 1 && agent.thread && agent.instance_id, 'Unverified Agent');
    const key = field(pane, '#{pid}.#{start_time}.#{s/%//:pane_id}.#{pane_pid}');
    check(field(pane, '#{' + marker + '}') === agent.instance_id + ':' + agent.thread, 'Conversation changed');
    check(field(pane, '#{pane_dead}:#{window_linked}:#{pane_in_mode}') === '0:0:0', 'Pane unavailable');
    return { ...agent, key, request, window: field(pane, '#{window_id}') };
  }
  const from = live(source, '@handoff_identity');
  const to = live(target, '@handoff_recipient');
  check(from.key === field(source, '#{@handoff_key}') && to.key === field(target, '#{@handoff_target_key}')
    && field(source, '#{@handoff_in_progress}:#{@handoff_target_pane}:#{@handoff_state}') === request + ':' + target + ':awaiting'
    && field(target, '#{@handoff_id}:#{@handoff_source_pane}') === request + ':' + source
    && field(source, '#{session_id}') === field(target, '#{session_id}'), 'Handoff cancelled or moved');
  check(from.base_state === 'idle' && ['idle', 'done'].includes(from.display_state), 'Original Agent is busy');
  if (from.window !== to.window) {
    for (const pane of [source, target]) {
      const members = tmux('list-panes', '-t', pane, '-F', '#{pane_id}:#{@pane_role}').split('\n');
      check(members.every((line) => line.startsWith(pane + ':') || line.endsWith(':sidebar')), 'Window is shared');
    }
    const original = field(source, '#{@handoff_source_window}');
    check(!original || original === from.window || original === to.window, 'Original window changed');
    if (original !== to.window) check(!field(target, '#{@agent_focus}'), 'Successor was pinned separately');
  }
  return { from, to, server };
}

function replace() {
  check(/^%\d+$/.test(source) && /^%\d+$/.test(target) && /^\d+-\d+$/.test(request), 'Invalid pane pair');
  const { from, to, server } = pair();
  const tasks = boardCards(join(workbenchState, 'kanban'))
    .filter((card) => card.assignee?.thread === from.thread && !card.assignee.node
      && !['done', 'archived', 'cancelled'].includes(card.state)).map((c) => c.id).sort((a,b) => a-b);
  const signature = JSON.stringify([server, from.key, to.key, tasks]);
  if (!locked) {
    const files = [...tasks.map((id) => 'kanban/task-' + id), 'kanban/tasks',
      'confirmations/' + server + '/board', 'sidebar-pin-orders/' + server];
    process.umask(0o077);
    for (const dir of ['kanban', 'confirmations/' + server, 'sidebar-pin-orders']) {
      mkdirSync(join(workbenchState, dir), { recursive: true });
    }
    const [command, ...args] = files.flatMap((file) => ['flock', '-w', '2', join(workbenchState, file + '.lock')]);
    execFileSync(command, [...args, process.execPath, ...process.argv.slice(1), signature], { stdio: 'inherit', timeout: 20000 });
    return;
  }
  check(signature === locked, 'Assignment changed');
  const verify = () => check(field(source, '#{@handoff_accepted}') === to.instance_id + ':' + to.thread
    && field(source, '#{@handoff_in_progress}') === request && field(target, '#{@handoff_id}') === request
    && field(source, '#{window_id}') === from.window && field(target, '#{window_id}') === to.window, 'Handoff changed');
  verify();
  transferPeer(workbenchState, server, from, to, tasks, verify);
  // Older daemons can already have broken the successor out of this
  // window. Preserve the source window ID, index, folder and pin marker.
  if (from.window !== to.window && field(source, '#{@handoff_source_window}') !== to.window) {
    verify();
    const viewed = field(target, '#{window_active}:#{pane_active}') === '1:1';
    tmux('swap-pane', '-d', '-s', target, '-t', source);
    if (viewed && field(source, '#{window_active}') === '1') {
      tmux('select-window', '-t', from.window);
      tmux('select-pane', '-t', target);
    }
    check(field(target, '#{window_id}') === from.window, 'Could not restore window');
  }
}
try { replace(); } catch (error) { console.error(error.message); process.exitCode = 1; }
