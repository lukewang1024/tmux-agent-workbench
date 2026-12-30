import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, open, readFile, readlink, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { antigravityIdleDraft, antigravitySession, antigravityUserReceipt, discoverAntigravitySession,
  managedAntigravityAgent } from './antigravity-session.mjs';
import { hasThread, sameProcess } from './history.mjs';
import { Failure } from './state.mjs';

const composerUnavailable = () => new Failure(409, 'Check the Antigravity terminal before trying again.', 'agent_composer_unavailable');
const draftUnavailable = () => new Failure(409, 'Finish the draft in the Antigravity terminal before sending this message.', 'agent_terminal_draft');
const tmuxLocation = '#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}';
const tmuxState = tmuxLocation + '|#{pane_dead}|#{pane_in_mode}|#{bracket_paste_flag}|#{cursor_flag}|#{cursor_y}|#{cursor_x}';

// A browser request and the local task dispatcher can target the same pane.
export async function withAntigravityInput(state, identity, action) {
  if (!isAbsolute(state) || !Number.isSafeInteger(identity?.pid) || !Number.isSafeInteger(identity.proc_start_ticks)) throw composerUnavailable();
  return withAntigravityLock(join(state, 'agy-live', `input-${identity.pid}-${identity.proc_start_ticks}.lock`), action);
}

export async function withAntigravityLock(lock, action) {
  await mkdir(dirname(lock), { recursive: true, mode: 0o700 });
  // flock applies to the shared open file description. Keep our descriptor
  // open so the kernel holds the lock for the operation after the helper exits.
  const descriptor = await open(lock, 'a', 0o600);
  try {
    const flock = spawn('flock', ['-x', '-w', '2', '3'], { stdio: ['ignore', 'ignore', 'ignore', descriptor.fd] });
    const [code] = await once(flock, 'close').catch(() => []);
    if (code !== 0) throw new Failure(409, 'Antigravity input is already in use.');
    return await action();
  } finally {
    await descriptor.close();
  }
}

async function target(request) {
  const { socket, state, pane, pid, thread, cwd } = request;
  if (typeof socket !== 'string' || !isAbsolute(socket) || !isAbsolute(cwd || '')
      || (thread != null && !hasThread(thread))) return null;
  const setup = await managedAntigravityAgent(state, pid, pane);
  if (!setup || setup.live.resumeMismatch) return null;
  // Workbench can retain a symlinked workspace path while procfs reports its target.
  const [workspace, processDirectory] = await Promise.all([
    realpath(cwd).catch(() => null),
    readlink(`/proc/${pid}/cwd`).catch(() => null),
  ]);
  if (!workspace || workspace !== processDirectory) return null;
  const identity = setup.agent.process;
  if (request.startedAt != null && identity.started_at_ticks !== request.startedAt) return null;
  if (request.procStart != null && identity.proc_start_ticks !== request.procStart) return null;
  return setup;
}

function operations(request) {
  const { socket, pane, pid } = request;
  const tmux = (args, input) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', input, timeout: 1700, stdio: ['pipe', 'pipe', 'ignore'] });
  const format = request.action === 'nativeAgyManual' ? tmuxState + '|#{window_active_clients}' : tmuxState;
  function observe() {
    const captured = tmux(['display-message', '-p', '-t', pane, format, ';', 'capture-pane', '-p', '-e', '-t', pane]);
    const newline = captured.indexOf('\n');
    const location = captured.slice(0, newline);
    const [session, window, observed, panePid, dead, inMode, bracketed, cursorVisible, y, x, clients] = location.split('|');
    if (!/^\$\d+$/.test(session) || !/^@\d+$/.test(window) || observed !== pane || Number(panePid) !== pid
        || (request.session && session !== request.session) || (request.window && window !== request.window)
        || dead !== '0' || inMode !== '0' || bracketed !== '1' || cursorVisible !== '1'
        || (clients !== undefined && clients !== '0')) throw composerUnavailable();
    const screen = { text: captured.slice(newline + 1), cursor: Number(y), x: Number(x), bracketed: true, cursorVisible: true };
    return { screen, location };
  }
  function read() {
    const { screen, location } = observe();
    const composer = antigravitySession.read(screen);
    if (composer === 'draft') throw draftUnavailable();
    if (!composer) throw composerUnavailable();
    return { screen, composer, location };
  }
  function send(condition, command) {
    const result = tmux(['if-shell', '-F', '-t', pane, '#{==:' + format + ',' + condition + '}', command, 'display-message -p unavailable']);
    if (result.trim()) throw composerUnavailable();
  }
  async function verifyEmpty() {
    const before = read();
    if (before.composer !== 'placeholder') return before;
    send(before.location, 'send-keys -t ' + pane + ' End');
    await delay(180);
    const after = read();
    if (after.location !== before.location) throw draftUnavailable();
    return after;
  }
  return { observe, read, send, tmux, verifyEmpty };
}

export async function readNativeAntigravity(request) {
  const setup = await target(request);
  if (!setup) return null;
  let screen;
  try { screen = operations(request).observe().screen; } catch {}
  const args = await readFile(`/proc/${request.pid}/cmdline`, 'utf8').catch(() => null);
  if (!args || !await sameProcess(setup.agent.process)) return null;
  const yolo = args.split('\0').includes('--dangerously-skip-permissions');
  const fallback = screen ? antigravitySession.controls.read(screen) : {};
  const { status, id, workbenchId } = setup.live;
  const composer = screen && antigravitySession.read(screen);
  const inputReady = status.inputReady !== false && (composer === 'empty' || composer === 'placeholder');
  const idleDraft = Boolean(screen && setup.live.idle && status.inputReady !== false && antigravityIdleDraft(screen, status));
  return { transport: 'native', procStart: setup.agent.process.proc_start_ticks, inputReady, idleDraft,
    thread: workbenchId ?? id ?? null, providerId: id ?? null, model: status.model || fallback.model || null,
    label: status.label || fallback.model || null, effort: status.effort || fallback.effort || null,
    permission: yolo ? 'yolo' : status.permission?.id ?? null,
    switchYolo: yolo, approvalPending: status.approvalPending === true, authenticated: null };
}

export async function selectNativeAntigravityManual(request) {
  const startup = request.startup;
  if (startup?.providerId !== null) return null;
  const setup = await target(request);
  if (!setup) return null;
  return withAntigravityInput(request.state, setup.agent.process, async () => {
    const { read, send, verifyEmpty } = operations(request);
    const observe = async () => {
      const latest = await target(request);
      if (!latest || latest.live.id || latest.live.status.inputReady === false
          || latest.live.status.permission?.id === 'yolo'
          || latest.agent.process.proc_start_ticks !== setup.agent.process.proc_start_ticks) throw composerUnavailable();
      const { status } = latest.live;
      if ((status.label || status.model || null) !== startup.label
          || (status.effort ?? null) !== startup.effort) throw composerUnavailable();
      return { ...read(), status };
    };
    const deadline = Date.now() + 2900;
    const wait = async (check) => {
      do {
        const { screen, status } = await observe();
        const result = check(screen, status);
        if (result) return result;
        await delay(110);
      } while (Date.now() < deadline);
      throw composerUnavailable();
    };
    await antigravitySession.permissions.change({ wait, async pressInComposer(key, check) {
      const current = await observe();
      const verified = await verifyEmpty();
      if (verified.location !== current.location || !check(verified.screen)) throw composerUnavailable();
      send(current.location, 'send-keys -t ' + request.pane + ' ' + key);
    } }, { id: 'default' });
    await wait((screen, status) => status.permission?.id === 'default'
      && antigravitySession.permissions.read(screen)?.id === 'default');
    return { permission: 'default' };
  });
}

export async function deliverNativeAntigravity(request) {
  let attempted = false;
  try {
    return await sendNativeAntigravity(request, () => { attempted = true; });
  } catch (error) {
    if (request.startup && !attempted) return { accepted: false, notWritten: true };
    throw error;
  }
}

async function sendNativeAntigravity(request, beforeSend) {
  const text = typeof request.text === 'string' ? request.text.replaceAll('\r\n', '\n') : '';
  if (!text.trim() || text.trimStart().startsWith('/') || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text)
      || Buffer.byteLength(text) > 96 * 1024) throw composerUnavailable();
  const setup = await target(request);
  if (!setup) throw composerUnavailable();
  return withAntigravityInput(request.state, setup.agent.process, async () => {
    const latest = await target(request);
    if (!latest || setup.agent.process.proc_start_ticks !== latest.agent.process.proc_start_ticks) throw composerUnavailable();
    const source = await discoverAntigravitySession(latest.agent, process.env, request.state);
    if (request.thread && source?.id !== request.thread) throw composerUnavailable();
    if (request.deduplicate && source) {
      const receipt = await antigravityUserReceipt(source, text);
      if (receipt) return { accepted: true, ...receipt };
    }
    if (latest.live.status.inputReady === false) throw composerUnavailable();
    if (request.startup && (latest.live.id ?? null) !== request.startup.providerId) throw composerUnavailable();
    const { read, send, tmux, verifyEmpty } = operations(request);
    const buffer = 'workbench-native-agy-' + randomUUID();
    tmux(['load-buffer', '-b', buffer, '-'], text);
    try {
      const before = await verifyEmpty();
      if (!await sameProcess(latest.agent.process)) throw composerUnavailable();
      const current = read();
      if (current.location !== before.location) throw draftUnavailable();
      if (request.startup) {
        const verified = await target(request);
        const visible = antigravitySession.controls.read(current.screen);
        const status = verified?.live.status;
        if (!status || status.inputReady === false || (verified.live.id ?? null) !== request.startup.providerId
            || (status.label || status.model || null) !== request.startup.label
            || (status.effort ?? null) !== request.startup.effort
            || (status.permission?.id !== 'yolo' && visible.permission?.id && visible.permission.id !== request.startup.permission)
            || status.permission?.id !== request.startup.permission) throw composerUnavailable();
      }
      beforeSend();
      send(current.location, 'paste-buffer -p -r -d -b ' + buffer + ' -t ' + request.pane + ' ; send-keys -t ' + request.pane + ' Enter');
      if (!request.confirm) return { accepted: true };
      const until = Date.now() + 2400;
      do {
        const receipt = await nativeAntigravityReceipt(request).catch(() => null);
        if (receipt) return { accepted: true, ...receipt };
        await delay(100);
      } while (Date.now() < until);
      return { accepted: false, unconfirmed: true };
    } finally { try { tmux(['delete-buffer', '-b', buffer]); } catch {} }
  });
}

export async function nativeAntigravityReceipt(request) {
  const setup = await target(request);
  if (!setup) return null;
  const source = await discoverAntigravitySession(setup.agent, process.env, request.state);
  if (!source || (request.thread && request.thread !== source.id)) return null;
  return antigravityUserReceipt(source, request.text);
}
