import { ProviderUsage } from './usage-providers.mjs';
import { DirectionMemberKind, LaunchRole, directionMemberKind, isDirectionOwner } from './public/agent-roles.js';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { mkdir, readFile, readlink, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sessionControl } from './local-agent-session.mjs';
import { readAntigravityTurn } from './antigravity-session.mjs';
import { archivedAcpSource } from './acp-workbench-session.mjs';
import { archiveOpenCodeBinding, archivedOpenCodeSource, openCodeSessionId } from './opencode-session.mjs';
import { readWorkspaceFile, validAbsolutePreviewPath, validRelativePreviewPath } from './file-preview.mjs';
import { completionSummary } from './completion-summary.mjs';
import { History, activeTraeRollouts, archivedTraeSource, hasThread, processEnvironment, sameProcess, sameProcessFingerprint } from './history.mjs';
import { readTraeCanonical } from './trae-history.mjs';
import { enqueueTraePrompt, readTraeQueue } from './trae-queue.mjs';
import { pendingTraeQuestion, readTraeQuestionScreen, submitTraeSelections, traeQuestionAnswers,
  traeQuestionFailure, traeQuestionFrame, traeQuestionPrompt, traeQuestionReceipt } from './trae-question.mjs';
import { loadLaunchCatalog, modelCatalogCache, modelLoadMaxAge, readAntigravityConversationModels,
  readClaudeConversationModels, readTraeConversationModels } from './launch-adapters.mjs';
import { legacyLaunchFallback, nativeLaunchProfile } from './launch-options.mjs';
import { CoreCapabilities, coreSnapshot, unknownCoreCommand, unsupportedNodeOperation } from './node-compat.mjs';
import { conversationAdapter, terminalCommandDraft, terminalSlash } from './conversation-adapters.mjs';
import { codexControlSocket, readCodexGoal, readCodexQueue } from './codex-control.mjs';
import { decodePromptImages, imageFingerprint, prunePromptImages, stagePromptImages } from './prompt-images.mjs';
import { Failure, nodeName, readJson, secret, workbenchState, writeJson } from './state.mjs';
import { tmuxPalette } from './theme.mjs';
import { codexCommands, codexComposer, codexInputBlock, codexInputScreen, codexLaunchPermission, codexOutput, codexSettings, modelChangeConfirmed, readModels,
  codexFullAccessConfirmation, readPermissionChoices, readPermissions, readSkills } from './codex.mjs';

// Quote a generated tmux command argument (this is tmux syntax, not shell syntax).
const tmuxArg = (value) => '"' + String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$') + '"';
// tmux 3.3 introduced per-window control-client sizes. Older servers keep
// their existing read-only viewport rather than resizing unrelated windows.
function tmuxVersionAtLeast(version, major, minor) {
  const match = /^(\d+)\.(\d+)/.exec(version);
  return Boolean(match && (Number(match[1]) > major || (Number(match[1]) === major && Number(match[2]) >= minor)));
}
export function supportsTerminalClientVersion(version) { return tmuxVersionAtLeast(version, 3, 3); }
const run = promisify(execFile);
const webSession = '__workbench_web';
const paneFormat = [
  'pane_id', 'session_id', 'window_id', 'pane_pid', 'pid', 'start_time',
  'pane_width', 'pane_height', 'cursor_x', 'cursor_y', 'pane_dead',
  '@workbench-web-pane', 'pane_in_mode', '@pane_role', 'window_index', 'pane_index',
  '@workbench_direction', '@workbench_direction_expert', '@workbench_direction_subdirection_owner',
  '@workbench_direction_subowner', '@workbench_direction_complete',
  '@workbench_direction_parent', '@agent_team_role', '@agent_team', 'window_linked', '@workbench_web_tool_for',
  '@workbench_direction_host_owner', 'pane_mode', '@workbench_direction_launch_state',
  '@workbench_sidebar_shell_for', '@workbench_direction_rename_revision', 'window_name',
].map((field) => '#{' + field + '}').join('|');
// Ordinary clients can determine the size of any window in their session.
// Workbench's control-mode observers opt out with ignore-size.
const sizeObserver = '#{&&:#{client_control_mode},#{m:*ignore-size*,#{client_flags}}}';
const panelClients = '#{L:#{?#{==:#{client_session},#{session_name}},#{?' + sizeObserver + ',o,c},}}';
// Require an observer so tmux builds without the client loop fail closed.
const panelResizeAllowed = '#{&&:#{&&:#{==:#{window_panes},1},#{==:#{window_linked},0}},#{m/r:^o$,' + panelClients + '}}';
const terminalFlags = ['alternate_on', 'cursor_flag', 'keypad_cursor_flag', 'bracket_paste_flag',
  'mouse_standard_flag', 'mouse_button_flag', 'mouse_all_flag', 'mouse_sgr_flag'];
const terminalFlagsFormat = terminalFlags.map((flag) => '#{' + flag + '}').join('|');
// Older tmux builds can replace tabs in format output.
const paletteFormat = ['@adaptive_appearance', '@adaptive_mode', '@adaptive_accent', 'status-style', '@adaptive_palette']
  .map((field) => '#{' + field + '}').join('|');
const usageDirectory = join(workbenchState, 'usage');
const limitsFile = join(usageDirectory, 'codex-limits.json');
const usageLock = join(usageDirectory, 'codex.refresh-lock');
const webLimitsFile = join(usageDirectory, 'codex-limits.web.json');
const webUsageLock = join(usageDirectory, 'codex-limits.web-lock');
const usageMaxAge = 600;
const usageRefreshInterval = 60_000;
const maxBytes = 384 * 1024;
const antigravityStopScrollback = 500;
const ttl = 20_000;
const sidebarStates = ['blocked', 'done', 'working', 'idle'];
const promptStates = ['idle', 'done', 'working'];
const closeStates = ['idle', 'done'];
const webCommands = ['model', 'permissions', 'skills'].map((name) => ({ name, label: '/' + name, description: '' }));
const terminalModes = new Set(['copy-mode', 'view-mode']);
const terminalNavigationKeys = new Map([
  ['\x1b[A', 'Up'], ['\x1bOA', 'Up'], ['\x1b[B', 'Down'], ['\x1bOB', 'Down'],
  ['\x1b[C', 'Right'], ['\x1bOC', 'Right'], ['\x1b[D', 'Left'], ['\x1bOD', 'Left'],
  ['\x1b', 'Escape'], ['\r', 'Enter'],
  ['\x7f', 'BSpace'], ['\b', 'BSpace'],
]);

function workflowThread(kind, id) {
  if (kind === 'codex') return hasThread(id) ? id.toLowerCase() : null;
  if (!/^(?:antigravity|claude|dsh|opencode|pi|trae)$/.test(kind)
      || !/^[A-Za-z0-9_-]{1,128}$/.test(id || '')) return null;
  const hash = createHash('sha256').update('workbench-session:' + kind + ':' + id).digest();
  // UUID version 8 with the RFC variant, matching Core's custom UUID.
  hash[6] = (hash[6] & 15) | 128;
  hash[8] = (hash[8] & 63) | 128;
  const hex = hash.subarray(0, 16).toString('hex');
  return hex.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}

function validTaskId(value) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

function promptImageKey(entry) { return entry.id + '/' + entry.pane.key; }

function validConfirmationAnswer(message) {
  return typeof message === 'string' && Boolean(message.trim())
    && Buffer.byteLength(message.trim()) <= 6000 && !message.includes('\0');
}

function confirmationAction({ message, retry, skip }) {
  if (retry === undefined && skip === undefined && validConfirmationAnswer(message)) return 'resolve';
  if (message !== undefined) return null;
  if (retry === true && skip === undefined) return 'retry';
  if (skip === true && retry === undefined) return 'skip';
  return null;
}

export function taskConfirmationAction(input) {
  const action = confirmationAction(input);
  if (!validTaskId(input.task) || !hasThread(input.id) || !action) {
    throw new Failure(400, 'Invalid confirmation request.');
  }
  return action;
}

function taskConfirmationFailure(reason) {
  if (reason === 'task not found') return new Failure(404, 'Task not found.');
  if (reason === 'confirmation was not found for this task') return new Failure(404, 'This confirmation is unavailable.');
  if (reason === 'this confirmation has already been answered') return new Failure(409, 'This confirmation has already been answered.');
  if (reason === 'this confirmation has already been skipped') return new Failure(409, 'This confirmation has already been skipped.');
  if (reason === 'this confirmation has no answer to send') return new Failure(409, 'This confirmation has no answer to send.');
  return new Failure(502, 'Could not read or update confirmations.');
}

function newSessionName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || [...name].length > 64 || /^-|[.:;\p{Cc}\p{Zl}\p{Zp}]|#[{\[]/u.test(name)
      || name === webSession || name.startsWith('__workbench_manager_')) {
    throw new Failure(400, 'Enter a tmux Session name of 1–64 characters, without dots, colons, semicolons, or tmux formats.');
  }
  return name;
}

function needsHookReview(agent) {
  return agent.display_state === 'blocked' && (agent.kind === 'codex' && agent.rule_id === 'codex-hook-review'
    || agent.kind === 'trae' && agent.rule_id === 'trae-hook-review');
}

function needsTraeSignIn(agent) {
  return agent.kind === 'trae' && agent.display_state === 'blocked' && agent.rule_id === 'trae-authentication';
}

function hasAgentCloseTarget(agent) {
  return !agent.exited && !agent.stale && Boolean(agent.process);
}

function canCloseAgentPane(agent) {
  return hasAgentCloseTarget(agent) && (needsHookReview(agent)
      || agent.base_state === 'blocked' && ['authentication', 'account_ineligible'].includes(agent.reason_category)
      || agent.base_state === 'idle' && closeStates.includes(agent.display_state));
}

function matchesThread(agent, thread) {
  return agent.thread === (thread ?? null) || Boolean(agent.threadAlias && agent.threadAlias === thread);
}

function requireIdleTraeTerminal(entry) {
  if (entry.kind === 'trae' && (entry.state === 'working' || entry.pane.inMode)) {
    throw new Failure(409, 'Wait for TraeX to be idle and leave terminal copy mode before changing settings.', 'agent_terminal_busy');
  }
}

function promptFingerprint(text, images, settings, queueTurnId) {
  // Labels belong to the browser's presentation. These are the settings the node can apply.
  const { model, effort, permission } = settings ?? {};
  return createHash('sha256').update(JSON.stringify([text, imageFingerprint(images), model, effort, permission, queueTurnId])).digest('hex');
}

const traeQueueVersions = new Set(['0.211.1', '0.221.0']);
const traeQueueUnavailable = () => new Failure(409, 'TraeX cannot queue this draft now. Wait for the turn to finish or check the terminal.', 'trae_queue_unavailable');
const traeComposerCanStop = (composer) => composer === 'empty' || composer === 'placeholder';

function paneFrom(line, includeDead = false) {
  const [pane, session, window, processId, serverId, startTime, cols, rows, x, y, dead, tag, mode, role,
    windowIndex, paneIndex, direction, expert, subdirectionOwner, subowner, complete, parent, teamRole, team, linked, toolFor,
    directionHostOwner, paneMode, launchState, sidebarShellFor, renameRevision, ...windowName] = line.split('|');
  if (!/^%\d+$/.test(pane) || !/^\$\d+$/.test(session) || !/^@\d+$/.test(window)
      || (!includeDead && dead === '1')) return null;
  const sidebar = role === 'sidebar';
  if (![processId, serverId, startTime].every((value) => /^\d+$/.test(value))) {
    // tmux may clear pane_pid on exit. Keep presence evidence without issuing a target key.
    return includeDead ? { session, dead: dead === '1', sidebar } : null;
  }
  return {
    pane, session, window, cols: Number(cols), rows: Number(rows), x: Number(x), y: Number(y),
    key: [serverId, startTime, pane.slice(1), processId].join('.'),
    owned: ['window', 'split'].includes(tag), resizable: tag === 'window', inMode: Number(mode) > 0,
    ...(terminalModes.has(paneMode) && { terminalMode: paneMode }),
    ...(launchState && launchState !== 'complete' && { launchPending: true }),
    sidebar,
    ...(role === 'tool' && /^\d+(?:\.\d+){3}$/.test(toolFor) && { toolFor }),
    ...(role === 'tool' && sidebarShellFor === toolFor && toolFor && { sidebarShellFor }),
    ...(dead === '1' && { dead: true }),
    ...((team || teamRole) && { teamPane: true }),
    ...(linked === '1' && { linked: true }),
    ...(hasThread(renameRevision) && { renameRevision }),
    ...(hasThread(direction) && {
      direction,
      directionExpert: expert === direction,
      ...((subdirectionOwner === direction || subowner === direction) && { directionSubowner: true }),
      ...(complete === direction && { directionComplete: true }),
      ...(parent !== pane && /^%\d+$/.test(parent) && { directionParent: parent }),
      ...(teamRole === 'worker' && { directionTeamWorker: true }),
      ...(directionHostOwner && { directionHostOwner }),
    }),
    windowIndex: Number(windowIndex), index: Number(paneIndex), windowName: windowName.join('|'),
  };
}

function prependFixedPins(fixed, pins, key) {
  const fixedKeys = new Set(fixed.map(key));
  return [...fixed, ...pins.filter((item) => !fixedKeys.has(key(item)))];
}

// tmux escapes control bytes and backslashes as octal inside %output notifications.
function terminalBytes(value) {
  const decoded = Buffer.allocUnsafe(value.length);
  let length = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === 92 && i + 3 < value.length && value[i + 1] >= 48 && value[i + 1] <= 51
        && value[i + 2] >= 48 && value[i + 2] <= 55 && value[i + 3] >= 48 && value[i + 3] <= 55) {
      decoded[length++] = (value[i + 1] - 48) * 64 + (value[i + 2] - 48) * 8 + value[i + 3] - 48;
      i += 3;
    } else {
      decoded[length++] = value[i];
    }
  }
  return decoded.subarray(0, length);
}

export const validDispatchScene = (scene) => typeof scene === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(scene);

function launchProfileArgs(profile) {
  if (profile === undefined) return [];
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Failure(400, 'Invalid launch options.');
  const json = JSON.stringify(profile);
  if (Buffer.byteLength(json) > 2048) throw new Failure(400, 'Invalid launch options.');
  return ['--profile=' + json];
}

function terminalModel(models, activeModel, controls) {
  if (!activeModel || !models) return undefined;
  const matches = (option) => controls.matchesModel
    ? controls.matchesModel(option, activeModel) : option.id.toLowerCase() === activeModel.toLowerCase();
  return models.find((option) => option.id !== 'default' && matches(option)) || models.find(matches);
}

function validUsage(snapshot) {
  const limits = snapshot?.payload?.rate_limits;
  return Number.isFinite(snapshot?.updated_at) && snapshot.updated_at > 0 && !snapshot.stale
    && [limits?.primary, limits?.secondary].some((window) =>
      Number.isFinite(window?.used_percent) && Number.isFinite(window.window_minutes) && window.window_minutes > 0);
}

function readUsage(path) {
  try {
    const snapshot = readJson(path);
    if (validUsage(snapshot)) return snapshot;
  } catch {}
}

function latestUsage(memory) {
  return [readUsage(limitsFile), readUsage(webLimitsFile)].reduce((latest, snapshot) =>
    snapshot && (!latest || snapshot.updated_at >= latest.updated_at) ? snapshot : latest, memory);
}

async function publishUsage(snapshot, path, lock, retries) {
  try {
    for (let attempt = 0; ; attempt++) {
      try { await mkdir(lock); break; } catch (error) {
        if (error.code !== 'EEXIST' || attempt === retries) return;
        await delay(100);
      }
    }
    try {
      const cached = latestUsage(snapshot);
      const previous = readUsage(path);
      if (!previous || cached.updated_at > previous.updated_at) writeJson(path, cached);
    } finally {
      await rmdir(lock);
    }
  } catch {
    // A failed disk write can still serve the fresh snapshot in this process.
  }
}

async function saveUsage(snapshot) {
  await mkdir(usageDirectory, { recursive: true }).catch(() => {});
  // The native cache may be locked while its separate token scan runs.
  await publishUsage(snapshot, webLimitsFile, webUsageLock, 10);
  await publishUsage(snapshot, limitsFile, usageLock, 0);
  return latestUsage(snapshot);
}

export class LocalNode {
  watches = new Map();
  recentSnapshot = null;
  recentThreads = new WeakMap();
  recentModels = null;
  agentProcesses = new WeakMap();
  terminalCatalog = modelCatalogCache();
  terminalControls = new Set();
  traeStopReceipts = new Map();
  antigravityStopReceipts = new Map();
  agentHistories = new WeakMap();
  agentTraeProfiles = new WeakMap();
  promptReceipts = new Map();
  queueReads = new Map();
  conversationGoals = new Map();
  commandLists = new Map();
  coreCapabilities = new CoreCapabilities((args, options) => this.coreCommand(args, options));
  confirmationRead = null;
  providerUsage = new ProviderUsage();
  refreshingUsage = null;
  refreshedUsage = null;
  usageRefreshFailed = false;
  usageFailureReason = null;
  nextUsageRefresh = 0;
  history = new History();

  constructor({ socket, core, usage, observeSnapshot = false, sharedTasks = false }) {
    this.socket = socket || process.env.TMUX_AGENT_WORKBENCH_TMUX_SOCKET || process.env.TMUX?.split(',')[0];
    this.core = core || 'tmux-agent-workbench';
    const socketId = createHash('sha256').update(this.socket || '').digest('hex').slice(0, 16);
    this.historySourcesPath = join(workbenchState, 'direction-history-' + socketId + '.json');
    this.traeQueueReceipts = join(workbenchState, 'trae-queue-receipts');
    this.usageCommand = usage;
    this.observeSnapshot = observeSnapshot;
    this.sharedTasks = sharedTasks;
    this.sidebarShellRequests = new Map();
    this.env = { ...process.env };
    this.launchCatalog = loadLaunchCatalog(this.env, () => this.models());
    delete this.env.TMUX;
    delete this.env.TMUX_PANE;
  }

  arguments(args) {
    return this.socket ? ['-u', '-S', this.socket, ...args] : ['-u', ...args];
  }

  async tmux(args, encoding = 'utf8') {
    const { stdout } = await run('tmux', this.arguments(args), {
      env: this.env, encoding, timeout: 4000, maxBuffer: 2 * 1024 * 1024,
    });
    return stdout;
  }

  async socketPath() {
    return this.socket || (await this.tmux(['display-message', '-p', '#{socket_path}'])).trim();
  }

  async coreCommand(args, { useTmux = true, optionalTmux = false, input, timeout = 8000 } = {}) {
    const socket = useTmux && await this.socketPath().catch((error) => {
      if (!optionalTmux) throw error;
    });
    const env = {
      ...this.env,
      ...(socket && { TMUX_AGENT_WORKBENCH_TMUX_SOCKET: socket }),
      TMUX_AGENT_WORKBENCH_WEB_DIR: fileURLToPath(new URL('.', import.meta.url)),
      TMUX_AGENT_WORKBENCH_NODE: process.execPath,
    };
    const command = run(this.core, args, {
      env, timeout, maxBuffer: 4 * 1024 * 1024,
    });
    const stdin = command.child.stdin;
    stdin.on('error', () => {});
    stdin.end(input);
    const { stdout } = await command;
    return stdout;
  }

  async kanbanBridgeInfo() {
    return JSON.parse(await this.coreCommand(['web-kanban-bridge-info'], { optionalTmux: true }));
  }

  async kanbanCall(input) {
    try {
      return JSON.parse(await this.coreCommand(['web-kanban-call'], {
        optionalTmux: true, input: JSON.stringify(input) + '\n',
      }));
    } catch (error) {
      const reason = error.stderr?.trim().replace(/^tmux-agent-workbench: /, '');
      if (input.mode === 'answer-confirmation') throw taskConfirmationFailure(reason);
      if (input.mode === 'set-relation') {
        if (/^(?:related )?task not found$/.test(reason || '')) throw new Failure(404, 'Task not found.');
        if (/unknown variant.*set-relation/i.test(reason || '')) {
          throw new Failure(409, 'Update Workbench on the task board host to edit relations.');
        }
      }
      if (input.mode === 'set-status' && reason?.includes('current revision')) {
        throw new Failure(409, 'The task changed. Refresh and try again.');
      }
      if (input.mode === 'transfer-executor' && reason === 'the task or Executor changed; refresh and try again') {
        throw new Failure(409, 'The task or Executor changed. Refresh the list and try again.');
      }
      throw new Failure(reason ? 400 : 502, reason || 'Could not complete the shared task operation.');
    } finally {
      if (input.mode === 'answer-confirmation') this.confirmationRead = null;
    }
  }

  snapshot(fresh = false, hidden = []) {
    const states = sidebarStates.filter((state) => hidden.includes(state));
    const key = states.join(',');
    if (!fresh && this.recentSnapshot?.key === key && this.recentSnapshot.expires > Date.now()) return this.recentSnapshot.task;
    const args = ['snapshot', '--json'];
    if (this.observeSnapshot) args.push('--observe');
    const task = this.coreCapabilities.snapshot(args, states);
    this.recentSnapshot = { key, expires: Date.now() + 850, task };
    return task;
  }

  async completionCandidates({ after }) {
    const args = ['snapshot', '--json', ...(this.observeSnapshot ? ['--observe'] : [])];
    const data = coreSnapshot(await this.coreCommand(args), false);
    return data.agents.flatMap((agent) => {
      const event = agent.attention;
      return agent.display_state === 'done' && !agent.exited && !agent.stale
        && event?.kind === 'done' && !event.seen && event.since_unix_ms > after ? [event.id] : [];
    });
  }

  async panes(includeDead = false) {
    const rows = await this.tmux(['list-panes', '-a', '-F', paneFormat]);
    return rows.split('\n').map((row) => paneFrom(row, includeDead)).filter((pane) => pane && !pane.sidebar);
  }

  supportsSubdirectionCreation() {
    return this.coreCapabilities.supports(['direction', 'add-subdirection']);
  }

  supportsAgentMove() {
    return this.coreCapabilities.supports(['web-move-agent']);
  }

  executorHandoffCapabilities() {
    if (!this.sharedTasks) return {};
    if (this.executorHandoffProbe?.until > Date.now()) return this.executorHandoffProbe.task;
    const task = this.kanbanCall({ mode: 'handoff-capabilities' }).catch(() => ({}));
    this.executorHandoffProbe = { task, until: Date.now() + 30_000 };
    return task;
  }

  async supportsExecutorHandoff() {
    return (await this.executorHandoffCapabilities()).version === 1;
  }

  confirmationCounts() {
    if (this.confirmationRead?.until > Date.now()) return this.confirmationRead.task;
    const receipt = { until: Date.now() + 850 };
    receipt.task = this.coreCommand(['web-confirmations', 'counts']).then(JSON.parse).catch((error) => {
      if (unknownCoreCommand(error)) receipt.until = Date.now() + 30_000;
      return null;
    });
    this.confirmationRead = receipt;
    return receipt.task;
  }

  supportsConfirmationSkip() {
    return this.coreCapabilities.supports(['web-confirmations', 'skip'], { useTmux: false });
  }

  supportsGroupClose() {
    return this.coreCapabilities.supports(['close-group'], { useTmux: false });
  }

  async catalog(fresh = false, hidden = []) {
    const [snapshot, panes, palette, subdirections, agentMove, confirmations, confirmationSkip, groupClose, executorHandoff, hostedSubdirections, renameAgent] = await Promise.allSettled([
      this.snapshot(fresh, hidden), this.panes(true),
      this.tmux(['display-message', '-p', paletteFormat]).then(tmuxPalette),
      this.supportsSubdirectionCreation(),
      this.supportsAgentMove(),
      this.confirmationCounts(),
      this.supportsConfirmationSkip(),
      this.supportsGroupClose(),
      this.supportsExecutorHandoff(),
      this.coreCapabilities.supports(['direction', 'add-hosted-subdirection']),
      this.coreCapabilities.supportStatus(['web-rename-agent'], { useTmux: false }),
    ]);
    const renameSupport = renameAgent.status === 'fulfilled' ? renameAgent.value : null;
    const confirmationCounts = confirmations.status === 'fulfilled' ? confirmations.value : null;
    const inventory = panes.status === 'fulfilled' ? panes.value : [];
    const live = inventory.filter((pane) => !pane.dead);
    const liveSessions = new Set(live.map((pane) => pane.session));
    const raw = live.filter((pane) => pane.key);
    const retained = new Map();
    for (const { session, dead, key } of inventory) {
      if (dead && (key || !retained.has(session))) retained.set(session, key);
    }
    const data = snapshot.status === 'fulfilled' ? snapshot.value : null;
    const sidebar = data?.sidebar;
    const byPane = new Map(raw.map((pane) => [pane.pane, pane]));
    const byLocation = new Map(raw.map((pane) => [pane.session + '/' + pane.pane, pane]));
    const protectedPanes = new Set((data?.agents || []).filter((agent) => !agent.exited && !canCloseAgentPane(agent))
      .map((agent) => agent.target.pane_id));
    const sessionWindows = new Map();
    for (const pane of raw) {
      pane.canClose = Boolean(data) && !protectedPanes.has(pane.pane);
      if (!sessionWindows.has(pane.session)) sessionWindows.set(pane.session, new Map());
      const windows = sessionWindows.get(pane.session);
      if (!windows.has(pane.window)) windows.set(pane.window, { id: pane.window, index: pane.windowIndex, title: pane.windowName, panes: [] });
      windows.get(pane.window).panes.push(pane);
    }
    const agents = [];
    const sidebarRows = sidebar?.agentRows || [];
    const experts = new Set(sidebarRows.filter((item) => item.expert).map((item) => item.id));
    const workers = new Map(sidebarRows.filter((item) => item.worker?.direction).map(({ id, worker }) => [id, worker]));
    const directionSessions = new Map(raw.filter((pane) => isDirectionOwner(null, pane)).map((pane) => [pane.session, pane.direction]));
    const movable = agentMove.status === 'fulfilled' && agentMove.value;
    const windowAgents = new Map();
    if (movable) {
      for (const agent of data?.agents || []) {
        if (agent.exited || agent.stale || !agent.process || agent.relay_focus) continue;
        const id = agent.target.window_id;
        windowAgents.set(id, (windowAgents.get(id) || 0) + 1);
      }
    }
    const threadCandidates = [];
    const recoveryCandidates = [];
    const traeCandidates = [];
    const claudeCandidates = [];
    const sessionCandidates = [];
    for (const agent of data?.agents || []) {
      if (!agent.target?.pane_id || (!sidebar && (agent.exited || agent.stale))) continue;
      const location = byLocation.get(agent.target.session_id + '/' + agent.target.pane_id);
      const target = location || byPane.get(agent.target.pane_id);
      if (!target) continue;
      const adapter = conversationAdapter(agent.kind);
      const hookThread = !agent.exited && !agent.stale && adapter?.hookThread;
      const observedProcess = Number.isInteger(agent.process?.pid) && agent.process.pid > 0
        && Number.isSafeInteger(agent.process.started_at_ticks) && agent.process.started_at_ticks > 0;
      const hooked = hookThread && hasThread(agent.hook_session_id) ? agent.hook_session_id : null;
      const recovered = hookThread && observedProcess && !hooked && hasThread(agent.verified_session_id)
        ? agent.verified_session_id : null;
      // A hookless recovery needs the history from its receiving profile.
      // Wait for that source instead of falling back to the gateway profile.
      const thread = hooked;
      if (recovered) recoveryCandidates.push(agent);
      else if (hookThread && observedProcess) threadCandidates.push(agent);
      const terminalChat = adapter?.mode === 'terminal' && observedProcess && !agent.exited && !agent.stale && !agent.relay_focus;
      if (terminalChat && adapter.history === 'trae') traeCandidates.push(agent);
      if (terminalChat && adapter.history === 'claude') claudeCandidates.push(agent);
      if (terminalChat && adapter.session?.discover) sessionCandidates.push([agent, adapter.session]);
      const direction = location?.direction;
      const expert = direction ? location.directionExpert : experts.has(agent.instance_id);
      const manualTitle = direction && agent.direction_manual_title;
      const title = manualTitle || (expert ? agent.target.session_name : agent.label || agent.target.window_name || agent.kind);
      const worker = direction && !expert && !agent.exited && !agent.stale
        && (workers.get(agent.instance_id) || (directionSessions.has(location.session)
          && { direction: true, title: agent.thread_name?.trim() || title }));
      const taskThread = !agent.exited && !agent.stale && observedProcess
        ? workflowThread(agent.kind, agent.verified_session_id) : null;
      const confirmationThread = taskThread || thread;
      const record = {
        id: agent.instance_id, title,
        ...(direction && observedProcess && !agent.exited && !agent.stale
          && { instanceStartedAt: agent.process.started_at_ticks * 1000 }),
        ...(taskThread && { taskThread }),
        ...(direction && { direction }),
        ...(expert && { expert: true }),
        ...(manualTitle && { manualTitle }),
        ...(worker && { worker: manualTitle ? { ...worker, title: manualTitle } : worker }),
        ...(direction && { canRename: renameSupport === true && observedProcess && !agent.exited && !agent.stale
          && !agent.relay_focus && !location.launchPending && location.window === agent.target.window_id }),
        kind: agent.kind, state: agent.display_state, session: agent.target.session_name, pane: target,
        ...(!agent.exited && !agent.stale && needsHookReview(agent) ? { blockedReason: 'hook_review' }
          : !agent.exited && !agent.stale && needsTraeSignIn(agent) ? { blockedReason: 'authentication' }
          : ['authentication', 'account_ineligible', 'acp_unavailable'].includes(agent.reason_category)
            && { blockedReason: agent.reason_category }),
        exited: agent.exited, stale: agent.stale, canClose: hasAgentCloseTarget(agent), thread,
        ...(agent.exited && {
          ...(hasThread(agent.hook_session_id) && { rosterThread: agent.hook_session_id }),
          terminatedAt: agent.exited_at_unix_ms,
        }),
        structured: Boolean(thread), chat: terminalChat || (hookThread && (Boolean(thread) || observedProcess)),
        ...(terminalChat && { conversation: 'terminal' }),
        ...(adapter && { chatFeatures: adapter.features }),
        ...(confirmationThread && confirmationCounts && {
          confirmationThread, confirmationCount: confirmationCounts[confirmationThread] || 0,
        }),
      };
      const memberKind = directionMemberKind(record);
      if (memberKind) record.directionMemberKind = memberKind;
      if (movable && location && observedProcess && !agent.exited && !agent.stale && !agent.relay_focus
          && windowAgents.get(location.window) === 1
          && sessionWindows.get(location.session)?.get(location.window)?.panes.every((pane) =>
            !([DirectionMemberKind.Owner, DirectionMemberKind.SubdirectionOwner].includes(directionMemberKind(null, pane))
              || pane.teamPane || pane.linked))) {
        record.canMove = true;
      }
      if (agent.display_state === 'done' && agent.attention?.kind === 'done' && !agent.attention.seen) {
        record.completion = agent.attention.id;
        record.completionAt = agent.attention.since_unix_ms;
      }
      if (observedProcess) this.agentProcesses.set(record, agent.process);
      agents.push(record);
    }
    if (threadCandidates.length || recoveryCandidates.length || traeCandidates.length || claudeCandidates.length || sessionCandidates.length) {
      let task = this.recentThreads.get(data);
      if (!task) {
        const profiles = this.readTraeProfiles(traeCandidates);
        task = Promise.all([
          this.history.activeThreads(threadCandidates).catch(() => new Map()),
          profiles.then((profiles) => activeTraeRollouts(traeCandidates, { profiles, env: this.env,
            writerLockHeld: (path, info) => this.traeWriterLockHeld(path, info) })).catch(() => new Map()),
          claudeCandidates.length ? this.history.activeClaudeTranscripts(claudeCandidates, this.env).catch(() => new Map()) : new Map(),
          Promise.all(sessionCandidates.map(async ([agent, session]) => {
            const source = await session.discover(agent, this.env, { socket: this.socket }).catch(() => null);
            return [agent.instance_id, source];
          })).then((sessions) => new Map(sessions)),
          profiles,
          Promise.all(recoveryCandidates.map(async (agent) => {
            const source = await this.history.recoveredCodexSource(agent.verified_session_id, agent.process, this.env)
              .catch(() => null);
            return [agent.instance_id, source];
          })).then((sources) => new Map(sources)),
        ]);
        this.recentThreads.set(data, task);
      }
      const [threads, rollouts, claude, sessions, profiles, recovered] = await task;
      for (const agent of agents) {
        const profile = agent.kind === 'trae' && profiles[this.agentProcesses.get(agent)?.pid];
        if (profile) this.agentTraeProfiles.set(agent, profile);
        const rollout = recovered.get(agent.id) || rollouts.get(agent.id) || claude.get(agent.id) || sessions.get(agent.id);
        const thread = threads.get(agent.id) || rollout?.id;
        if (!thread) continue;
        if (rollout) this.agentHistories.set(agent, rollout);
        if (agent.thread && agent.thread !== thread) agent.threadAlias = agent.thread;
        agent.thread = thread;
        agent.structured = true;
      }
    }
    for (const agent of agents) {
      const session = conversationAdapter(agent.kind)?.session;
      const source = this.agentHistories.get(agent);
      if (source?.socket && source.id === agent.thread) {
        const taskThread = workflowThread(agent.kind, source.id);
        if (taskThread) {
          agent.taskThread = taskThread;
          if (confirmationCounts) {
            agent.confirmationThread = taskThread;
            agent.confirmationCount = confirmationCounts[taskThread] || 0;
          }
        }
      }
      const features = session?.features?.(source);
      if (features) agent.chatFeatures = { ...agent.chatFeatures, ...features };
      if (this.traeQueueExecutable(agent)) agent.chatFeatures = { ...agent.chatFeatures, queue: true };
      if (session?.required && !source) agent.chat = false;
    }
    const sources = agents.flatMap((agent) => {
      const source = this.agentHistories.get(agent);
      if (!agent.direction || !source) return [];
      if (agent.kind === 'opencode') {
        const binding = archiveOpenCodeBinding(source);
        return binding ? [[agent.thread, { kind: agent.kind, source: binding }]] : [];
      }
      const archived = source.format === 'trae-canonical' ? source.binding.archive : source;
      return hasThread(agent.thread) && archived ? [[agent.thread, { kind: agent.kind, source: archived }]] : [];
    });
    if (sources.length) this.rememberHistorySources(sources);
    const sessions = (data?.sessions || []).map((session) => {
      const id = session.session_id;
      const pane = byLocation.get(id + '/' + session.last_active_pane_id) || raw.find((pane) => pane.session === id);
      const retainedOnly = !liveSessions.has(id) && retained.has(id);
      const closeKey = pane?.key || (retainedOnly ? retained.get(id) : undefined);
      const canCloseGroup = groupClose.status === 'fulfilled' && groupClose.value && !session.session_name.startsWith('__workbench_manager_');
      const windows = [...(sessionWindows.get(id)?.values() || [])].map((window) => canCloseGroup ? {
        ...window, canClose: window.panes[0].linked || window.panes.every((pane) => pane.canClose),
      } : window);
      return {
        id, title: session.session_name, state: session.rollup_state, agentCount: session.agent_count,
        ...(movable && directionSessions.has(id) && { moveDirection: directionSessions.get(id) }),
        attentionCount: session.attention_count, branch: sidebar?.branches?.[session.current_path],
        windows,
        ...(retainedOnly && { retainedOnly: true }),
        ...(canCloseGroup && closeKey && { closeKey, canClose: windows.every((window) => window.canClose) }),
        pane,
      };
    });
    const fixedExperts = agents.filter((agent) => agent.direction && isDirectionOwner(agent) && !agent.exited && !agent.stale
      && agent.session === 'Inbox');
    const fixedWindows = new Set(fixedExperts.map((agent) => agent.pane.window));
    for (const agent of agents) {
      if (fixedWindows.has(agent.pane.window)) agent.fixedPin = true;
    }
    const pinnedAgents = (await Promise.all((sidebar?.pinnedAgents || []).map(async (card) => {
      const agent = agents.find((entry) => entry.id === card.agent);
      const pane = agent?.pane || byLocation.get(card.session + '/' + card.pane)
        || raw.find((target) => target.session === card.session && target.window === card.window);
      const session = sessions.find(({ id }) => id === card.session)?.title;
      // Older cores include a synthetic Retrospective pin without an order key.
      if (session === 'Retrospective' && isDirectionOwner(agent) && !card.orderKey && !card.assistant
          && (await this.tmux(['show-option', '-wqv', '-t', pane.window, '@agent_focus']).catch(() => '')).trim() !== '1') return null;
      return {
        id: agent?.id || card.window, title: agent?.title || card.title, pane,
        ...(pane && card.orderKey && { pinOrderKey: card.orderKey }),
        ...(agent?.worker && { worker: agent.worker }),
        ...(agent?.fixedPin && { fixedPin: true }),
        ...(agent?.directionMemberKind && { directionMemberKind: agent.directionMemberKind }),
        state: (agent && (isDirectionOwner(agent) || agent.blockedReason || agent.conversation)) ? agent.state : card.state,
        ...(agent?.blockedReason && { blockedReason: agent.blockedReason }),
        kind: agent?.kind || 'shell', session,
        structured: agent?.structured, chat: agent?.chat, conversation: agent?.conversation, canClose: agent?.canClose, thread: agent?.thread,
        assistant: card.assistant, completion: agent?.completion,
        expert: agent?.expert, canMove: agent?.canMove,
        canRename: agent?.canRename, manualTitle: agent?.manualTitle,
        confirmationThread: agent?.confirmationThread, confirmationCount: agent?.confirmationCount,
        ...(agent?.taskThread && { taskThread: agent.taskThread }),
        direction: agent?.direction,
      };
    }))).filter(Boolean);
    const fixedPins = fixedExperts.map((agent) => pinnedAgents.find((item) => item.id === agent.id) || agent);
    const terminals = agents.filter(({ pane }) => !pane.owned)
      .map((agent) => ({ pane: agent.pane, title: agent.title, session: agent.session, kind: agent.kind }));
    terminals.push(...raw.filter(({ owned }) => owned).map((pane) => ({ pane, title: 'Shell ' + pane.pane, kind: 'shell' })));
    const catalog = {
      agents, sessions, terminals,
      pinnedAgents: prependFixedPins(fixedPins, pinnedAgents, (agent) => agent.pane?.window || agent.id),
      ...(typeof sidebar?.sharedPinOrder === 'boolean' && { sharedPinOrder: sidebar.sharedPinOrder }),
      snapshotAvailable: Boolean(data) && panes.status === 'fulfilled',
      agentRename: renameSupport,
      imagePrompts: true, agentSessionCreation: true, terminalSessionCreation: true, chatSpeed: true, chatQueue: true,
      chatInputReadiness: true,
      ...(executorHandoff.status === 'fulfilled' && executorHandoff.value && { executorHandoff: 1 }),
      directionSubdirectionCreation: subdirections.status === 'fulfilled' && subdirections.value,
      ...(hostedSubdirections.status === 'fulfilled' && hostedSubdirections.value && { hostedSubdirectionCreation: true }),
      ...(confirmationSkip.status === 'fulfilled' && confirmationSkip.value && { confirmationSkip: true }),
    };
    if (sidebar) {
      const { sort, colors, stats, agentRows, sessionRows, pinnedSessions, launchTool, directionLaunch, launchProfiles } = sidebar;
      catalog.sidebar = { sort, colors, stats, agentRows, sessionRows, launchTool, directionLaunch, launchProfiles,
        pinnedSessions: pinnedSessions || [] };
    }
    if (palette.status === 'fulfilled' && palette.value) catalog.palette = palette.value;
    return catalog;
  }

  async pane(key) {
    const pane = (await this.panes().catch(() => [])).find((item) => item.key === key);
    if (!pane) throw new Failure(404, 'Pane closed or no longer accessible.');
    return pane;
  }

  async verify(target, location = target.pane, sidePanel = false, restoreModes = false, viewer = undefined) {
    let current;
    try {
      const format = [sidePanel && (viewer?.exclusive ? this.exclusivePanelResizeAllowed(viewer) : panelResizeAllowed), restoreModes && terminalFlagsFormat, paneFormat].filter(Boolean).join('|');
      const fields = (await this.tmux(['display-message', '-p', '-t', location, format])).trimEnd().split('|');
      const panelResizable = sidePanel && fields.shift() === '1';
      const flags = restoreModes && fields.splice(0, terminalFlags.length);
      current = paneFrom(fields.join('|'));
      if (current && sidePanel) current.panelResizable = panelResizable;
      if (current && flags) current.terminalFlags = flags;
    } catch {
      throw new Failure(404, 'Pane closed or no longer accessible.');
    }
    if (current?.key !== target.key || current.sidebar) throw new Failure(409, 'Pane identity changed. Reopen it.');
    return current;
  }

  async closeTarget({ scope, pane, agent, session, window, linked }) {
    if (typeof pane !== 'string' || !/^\d+(?:\.\d+){3}$/.test(pane) || !['agent', 'pane', 'window', 'session'].includes(scope)
        || (scope === 'agent' && (typeof agent !== 'string' || !/^agent-[0-9a-f]{24}$/.test(agent)))
        || (['window', 'session'].includes(scope) && (typeof session !== 'string' || !/^\$\d+$/.test(session)))
        || (scope === 'window' && (typeof window !== 'string' || !/^@\d+$/.test(window) || typeof linked !== 'boolean'))) {
      throw new Failure(400, 'Invalid close request.');
    }
    let args;
    if (scope === 'window' || scope === 'session') {
      if (!await this.supportsGroupClose()) throw new Failure(503, 'Update Workbench on this machine to close Sessions or Windows.');
      args = ['close-group', '--session', session, '--key', pane];
      if (scope === 'window') args.push('--window', window, '--linked', String(linked));
    } else {
      const target = await this.pane(pane);
      args = ['close-target', '--pane', target.pane, '--key', target.key];
      if (scope === 'agent') args.push('--agent', agent);
    }
    if (this.observeSnapshot) args.push('--observe');
    try {
      await this.coreCommand(args);
    } catch (error) {
      const reason = (error.stderr || '').trim().replace(/^tmux-agent-workbench: /, '');
      if (reason === 'The Agent is still running after close. Wait and try again.'
          || reason === 'Only idle or done agents can be closed.'
          || reason === 'The close target changed. Refresh the list and try again.') {
        throw new Failure(409, reason);
      }
      throw new Failure(502, 'Could not close the target.');
    } finally {
      this.recentSnapshot = null;
    }
    return {};
  }

  async executorCloseCandidates(since) {
    return JSON.parse(await this.coreCommand(['web-executor-close-candidates', '--since', String(since)]));
  }

  async recoverExecutorClose() {
    await this.coreCommand(['web-executor-auto-close', '--recover']);
  }

  async autoCloseExecutor({ pane, ...request }) {
    if (this.terminalControls.has(request.key) || [...this.watches.values()].some((watch) => watch.pane.key === request.key)) {
      throw new Failure(409, 'The Executor terminal is being viewed or has input control.');
    }
    this.terminalControls.add(request.key);
    try {
      return JSON.parse(await this.coreCommand(['web-executor-auto-close'], {
        input: JSON.stringify({ ...request, pane }), timeout: 14_000,
      }));
    } catch (error) {
      const reason = error.stderr?.trim().replace(/^tmux-agent-workbench(?:-core)?: /, '');
      if (!error.killed && typeof error.code === 'number' && reason) {
        throw new Failure(409, reason.split('\n')[0].slice(0, 220));
      }
      throw new Failure(503, 'The close reply was lost. Workbench will verify the original pane before updating history.', 'executor_close_uncertain');
    } finally {
      this.terminalControls.delete(request.key);
      this.recentSnapshot = null;
    }
  }

  async renameAgent(input) {
    const { pane, key, agent, session, window, direction, windowName, revision, title } = input;
    if (!/^%\d+$/.test(pane) || typeof key !== 'string' || !/^\d+(?:\.\d+){3}$/.test(key)
        || !/^agent-[0-9a-f]{24}$/.test(agent) || !/^\$\d+$/.test(session) || !/^@\d+$/.test(window)
        || !hasThread(direction) || (revision != null && !hasThread(revision))
        || typeof windowName !== 'string' || windowName.length > 4096 || typeof title !== 'string' || title.length > 4096) {
      throw new Failure(400, 'Invalid Agent rename request.', 'rename_invalid');
    }
    const args = ['web-rename-agent'];
    const unsupported = () => new Failure(503, 'Update Workbench on this Agent’s node to rename it.', 'rename_unsupported');
    const support = await this.coreCapabilities.supportStatus(args, { useTmux: false });
    if (support === false) throw unsupported();
    if (support !== true) {
      throw new Failure(503, 'Workbench could not verify rename support on this node. Try again shortly.', 'rename_unavailable');
    }
    try {
      const request = { pane, key, agent, session, window, direction, windowName, revision, title };
      return JSON.parse(await this.coreCommand(args, { input: JSON.stringify(request) }));
    } catch (error) {
      if (unknownCoreCommand(error)) {
        this.coreCapabilities.invalidate(args);
        throw unsupported();
      }
      const reason = error.stderr?.trim().replace(/^tmux-agent-workbench: /, '');
      if (reason === 'The Agent or its name changed. Refresh and reopen Rename.'
          || reason === 'task title is being checked; retry shortly') throw new Failure(409, reason, 'rename_conflict');
      if (reason === 'Enter a name of 1–64 characters without controls or tmux formats.') {
        throw new Failure(400, reason, 'rename_invalid');
      }
      throw new Failure(502, 'Could not verify the rename. Check the current name before retrying.', 'rename_failed');
    } finally {
      this.recentSnapshot = null;
    }
  }

  async acknowledgeDone({ pane, agent, event }) {
    if (typeof pane !== 'string' || !/^\d+(?:\.\d+){3}$/.test(pane)
        || typeof agent !== 'string' || !/^agent-[0-9a-f]{24}$/.test(agent)
        || typeof event !== 'string' || !/^[0-9a-f-]{36}\.\d{1,20}$/.test(event)) {
      throw new Failure(400, 'Invalid Agent completion.');
    }
    const [target, data] = await Promise.all([this.pane(pane), this.snapshot(true)]);
    const entry = data.agents.find(({ instance_id, target: location }) => instance_id === agent && location.pane_id === target.pane);
    if (entry?.display_state !== 'done' || entry.exited || entry.stale
        || entry.attention?.kind !== 'done' || entry.attention.seen || entry.attention.id !== event) return {};
    try {
      await this.coreCommand(['attention', 'ack', event]);
    } catch {
      throw new Failure(502, 'Could not acknowledge the Agent completion.');
    } finally { this.recentSnapshot = null; }
    return {};
  }

  async pin({ scope, target, pane, pinned }) {
    if (!['agent', 'session'].includes(scope) || typeof pinned !== 'boolean') throw new Failure(400, 'Invalid pin request.');
    const catalog = await this.catalog(true);
    if (!catalog.sidebar) throw new Failure(503, 'Sidebar state is unavailable on this machine.');
    const session = scope === 'session';
    const entry = (session ? catalog.sessions : [...catalog.agents, ...catalog.pinnedAgents])
      .find((item) => item.pane?.key === pane && (session ? item.id : item.pane.window) === target);
    if (!entry) throw new Failure(409, 'The target changed. Refresh the list and try again.');
    if (!pinned && entry.fixedPin) throw new Failure(409, 'This Workbench direction stays pinned.');
    if (!session && !pinned && catalog.pinnedAgents.some((item) => item.pane?.window === target && item.assistant)) {
      throw new Failure(409, 'The personal assistant stays pinned.');
    }
    const live = await this.verify(entry.pane);
    if ((session ? live.session : live.window) !== target) throw new Failure(409, 'The target changed. Refresh the list and try again.');
    const marker = session ? '@workbench_session_focus' : '@agent_focus';
    await this.tmux(['set-option', ...(session ? [] : ['-w']), ...(pinned ? [] : ['-qu']),
      '-t', target, marker, ...(pinned ? ['1'] : [])]);
    this.recentSnapshot = null;
    return {};
  }

  async setSort(sort) {
    if (!['grouped', 'prioritized'].includes(sort)) throw new Failure(400, 'Invalid Sidebar sort.');
    await this.coreCommand(['sidebar-sort', '--sort', sort]);
    this.recentSnapshot = null;
    return {};
  }

  async seedPinnedAgentOrder(order) {
    const stored = await this.coreCommand(['sidebar-pin-order', 'seed', '--order', JSON.stringify(order)]);
    this.recentSnapshot = null;
    return JSON.parse(stored);
  }

  async movePinnedAgent({ active, source, target, before }) {
    await this.coreCommand(['sidebar-pin-order', 'move', '--active', JSON.stringify(active),
      '--source', source, '--target', target, '--before', String(before)]);
    this.recentSnapshot = null;
    return {};
  }

  async coreLaunchOptions() {
    return JSON.parse(await this.coreCommand(['web-launch-profiles'], { useTmux: false }));
  }

  async launchOptions({ target }) {
    const options = await this.coreLaunchOptions();
    if (target === 'executor-defaults') return { directionExecutorDefaults: options.directionExecutorDefaults,
      agentTeamDispatch: options.agentTeamDispatch };
    return this.launchCatalog(options, target);
  }

  async launchProfile(profile, target, legacyExecutor = false) {
    if (target === 'executor' && (await this.coreLaunchOptions()).executorLaunchProfile !== true) {
      throw new Failure(409, 'Update Workbench on this machine before creating an Executor.');
    }
    const native = nativeLaunchProfile(profile);
    if (target === 'executor' && native !== profile) {
      throw new Failure(400, 'The selected CLI is unavailable for new Executors. Choose an available CLI.');
    }
    profile = native;
    if (target !== 'executor' && (profile === undefined || legacyExecutor)) {
      const options = await this.coreLaunchOptions().catch((error) => {
        if (!unknownCoreCommand(error)) throw error;
      });
      const native = legacyLaunchFallback(options, target);
      if (native && legacyExecutor) {
        throw new Failure(409, 'Update Workbench on this machine before creating an Executor.');
      }
      if (profile === undefined) profile = native;
    }
    const args = launchProfileArgs(profile);
    if (profile?.effort != null) {
      const { providers } = await this.launchOptions({ target });
      const provider = providers.find(({ id, managed }) => id === profile.tool && (target === 'agent' || managed !== false));
      const model = provider?.models.find(({ id }) => id === profile.model);
      if (!model?.efforts.includes(profile.effort)) {
        throw new Failure(400, 'Choose a reasoning effort supported by the selected model.');
      }
    }
    return args;
  }

  async launch({ session, pane, newSession, role, profile, requestId, scene }) {
    const options = await this.launchProfile(profile, role === undefined ? 'agent' : role === LaunchRole.Executor ? 'executor' : 'managed',
      role === LaunchRole.Executor);
    if (scene !== undefined && (role !== LaunchRole.Executor || !validDispatchScene(scene))) {
      throw new Failure(400, 'Choose a valid Executor scene.');
    }
    if (role === LaunchRole.Direction) {
      if (session !== undefined || pane !== undefined) throw new Failure(400, 'Choose an existing tmux Session or create a new one.');
      return this.launchDirection(['create', '--name', newSessionName(newSession), ...options]);
    }
    if (role !== undefined && (role !== LaunchRole.Executor || newSession !== undefined)) throw new Failure(400, 'Invalid Agent role.');
    if (newSession !== undefined) {
      if (session !== undefined || pane !== undefined) throw new Failure(400, 'Choose an existing tmux Session or create a new one.');
      return this.launchInNewSession(newSessionName(newSession), options);
    }
    const catalog = await this.catalog(true);
    const canLaunch = role === LaunchRole.Executor ? catalog.sidebar?.directionLaunch
      : profile === undefined ? catalog.sidebar?.launchTool : catalog.sidebar?.launchProfiles;
    if (!canLaunch) {
      throw new Failure(503, 'No Agent launcher is available on this machine.');
    }
    const target = catalog.sessions.find((item) => item.id === session && item.pane?.key === pane);
    if (!target) throw new Failure(409, 'The target changed. Refresh the list and try again.');
    const live = await this.verify(target.pane);
    if (live.session !== session) throw new Failure(409, 'The target changed. Refresh the list and try again.');
    if (role === LaunchRole.Executor) {
      if (requestId !== undefined && !hasThread(requestId)) throw new Failure(400, 'Invalid Executor launch request.');
      if (!hasThread(live.direction)) throw new Failure(409, 'Choose a managed Workbench direction.');
      if (!await this.coreCapabilities.supports(['direction', 'add-executor'])) {
        throw new Failure(409, 'Update Workbench on this machine before creating an Executor with a launch profile.');
      }
      return this.launchDirection(['add-executor', '--session', session, '--direction', live.direction,
        '--name', 'Executor', ...(requestId ? ['--request-id', requestId] : []), ...(scene ? ['--scene', scene] : []), ...options], session);
    }
    return this.launchFrom(live, options);
  }

  async launchDirection(args, session) {
    let result;
    try {
      result = JSON.parse(await this.coreCommand(['direction', ...args], { timeout: 95_000 }));
    } catch (error) {
      if (/duplicate session:/m.test(error.stderr || '')) throw new Failure(409, 'A tmux Session with that name already exists.');
      const reason = error.stderr?.trim().replace(/^tmux-agent-workbench: /, '');
      throw new Failure(502, reason || 'Could not start the Agent. Check the machine before trying again.');
    } finally {
      this.recentSnapshot = null;
    }
    const pane = (await this.panes().catch(() => [])).find((item) => item.pane === result.pane && (!session || item.session === session));
    const receipt = result.launchReceipt == null ? {} : { launchReceipt: result.launchReceipt };
    return pane ? { pane, ...receipt } : { pane: null, paneId: result.pane, ...receipt };
  }

  async executorSelection({ direction, role, tier, scene, settings }) {
    if (!hasThread(direction) || !['executor', 'subdirection'].includes(role)
        || !['luna', 'terra', 'sol'].includes(tier) || (scene !== undefined && !validDispatchScene(scene))
        || !settings || Buffer.byteLength(JSON.stringify(settings)) > 25_000) {
      throw new Failure(400, 'Invalid Executor selection.');
    }
    try {
      return JSON.parse(await this.coreCommand(['direction', 'web-executor-selection',
        '--direction', direction, '--role', role, '--tier', tier, '--defaults=' + JSON.stringify(settings),
        ...(scene ? ['--scene', scene] : [])]));
    } catch (error) {
      throw new Failure(409, error.stderr?.trim().replace(/^tmux-agent-workbench: /, '')
        || 'Could not resolve the Executor settings on this node.');
    }
  }

  async directionExecutorDefaults({ direction, thread, update }) {
    if (!hasThread(direction) || !hasThread(thread)) throw new Failure(400, 'Choose a verified direction Owner.');
    const data = JSON.stringify(update);
    if (!data || Buffer.byteLength(data) > 25_000) throw new Failure(400, 'Invalid direction Executor defaults.');
    try {
      return JSON.parse(await this.coreCommand(['direction', 'web-executor-defaults',
        '--direction', direction, '--owner', thread, '--update=' + data]));
    } catch (error) {
      if (unknownCoreCommand(error)) throw new Failure(409, 'Update Workbench on the Owner’s machine.');
      throw new Failure(409, error.stderr?.trim().replace(/^tmux-agent-workbench: /, '')
        || 'Could not save the direction Executor defaults.');
    }
  }

  async addSubdirection({ session, direction, name, message, profile, hostOwner, requestId, dispatchTier, executorDefaults, scene }) {
    const hosted = hostOwner !== undefined;
    if (!hasThread(direction) || (hosted ? !hasThread(requestId) : !/^\$\d+$/.test(session || ''))
        || (requestId !== undefined && !hasThread(requestId))) {
      throw new Failure(400, 'Choose a Workbench direction.');
    }
    name = typeof name === 'string' ? name.trim() : '';
    if (!name || [...name].length > 64 || /^-|[;\p{Cc}]|#[{\[]/u.test(name)) {
      throw new Failure(400, 'Enter a subdirection name of up to 64 characters without controls or tmux formats.');
    }
    if (message !== undefined && (typeof message !== 'string' || Buffer.byteLength(message) > 16_384 || message.includes('\0'))) {
      throw new Failure(400, 'Enter a goal of up to 16 KB without null bytes.');
    }
    if (!(hosted ? await this.coreCapabilities.supports(['direction', 'add-hosted-subdirection'])
      : await this.supportsSubdirectionCreation())) {
      throw new Failure(503, 'This machine does not support adding subdirections yet.');
    }
    try {
      if (!hosted) {
        const latest = await this.tmux(['display-message', '-p', '-t', session, '#{session_id}|#{@workbench_direction}'])
          .then((value) => value.trim(), () => '');
        if (latest !== session + '|' + direction) throw new Failure(409, 'The direction changed. Reopen it and try again.');
      } else if (hostOwner !== 'local') {
        nodeName(hostOwner);
      }
      const options = await this.launchProfile(profile, 'executor');
      const destination = hosted ? ['add-hosted-subdirection', '--owner-node', hostOwner, '--request-id', requestId]
        : ['add-subdirection', '--session', session];
      const args = ['direction', ...destination, '--direction', direction, '--name', name, ...options];
      if (scene !== undefined) {
        if (!validDispatchScene(scene)) throw new Failure(400, 'Choose a valid Executor scene.');
        args.push('--scene', scene);
      }
      if (dispatchTier !== undefined) {
        if (!['luna', 'terra', 'sol'].includes(dispatchTier)) throw new Failure(400, 'Choose an Executor tier.');
        args.push('--dispatch-tier', dispatchTier);
      }
      if (hosted) {
        if (!executorDefaults || Buffer.byteLength(JSON.stringify(executorDefaults)) > 25_000) {
          throw new Failure(409, 'The Owner machine did not verify the direction Executor defaults.');
        }
        args.push('--executor-defaults=' + JSON.stringify(executorDefaults));
      }
      if (!hosted && requestId) args.push('--request-id', requestId);
      if (message?.trim()) args.push('--message=' + message.trim());
      let result;
      try {
        result = JSON.parse(await this.coreCommand(args, { timeout: 95_000 }));
      } catch (error) {
        if (/the selected Workbench direction changed|the direction no longer exists|the Executor host belongs|the launch request changed/.test(error.stderr || '')) {
          throw new Failure(409, 'The direction changed. Reopen it and try again.');
        }
        const reason = error.stderr?.trim().replace(/^tmux-agent-workbench: /, '');
        throw new Failure(502, reason || 'Could not add the subdirection. Check the machine before trying again.');
      }
      if (typeof result?.pane !== 'string' || !/^%\d+$/.test(result.pane)) {
        throw new Failure(502, 'Workbench did not return a subdirection pane.');
      }
      const panes = await this.panes().catch(() => []);
      const pane = panes.find((item) => item.pane === result.pane
        && (hosted ? item.directionHostOwner === hostOwner : item.session === session)
        && item.direction === direction && directionMemberKind(null, item) === DirectionMemberKind.SubdirectionOwner);
      return { pane: pane || null, paneId: result.pane,
        ...(result.launchReceipt == null ? {} : { launchReceipt: result.launchReceipt }) };
    } finally {
      this.recentSnapshot = null;
    }
  }

  async moveAgent({ agent, pane, source, destination, direction }, handoff = false) {
    const sessionId = (value) => typeof value === 'string' && /^\$\d+$/.test(value);
    if (typeof agent !== 'string' || !/^agent-[0-9a-f]{24}$/.test(agent)
        || typeof pane !== 'string' || !/^\d+(?:\.\d+){3}$/.test(pane)
        || !sessionId(source) || !sessionId(destination) || source === destination || !hasThread(direction)) {
      throw new Failure(400, 'Choose an Agent and a different Workbench direction.');
    }
    const target = await this.pane(pane);
    if (target.session !== source && target.session !== destination) throw new Failure(409, 'The Agent moved. Refresh the list and try again.');
    try {
      const result = JSON.parse(await this.coreCommand(['web-move-agent', '--pane', target.pane,
        '--key', pane, '--agent', agent, '--source', source, '--destination', destination, '--direction', direction,
        ...(handoff ? ['--handoff'] : [])]));
      if (result?.pane !== target.pane || result.session !== destination) throw new Error('Unexpected move receipt.');
      return result;
    } catch (error) {
      if (/the Agent (?:or direction )?changed|cannot be moved|direction owner|can.t find (?:pane|session)/i.test(error.stderr || '')) {
        throw new Failure(409, 'The Agent or direction changed. Refresh the list and try again.');
      }
      throw new Failure(502, 'Could not move the Agent. Refresh the list before trying again.');
    } finally {
      this.recentSnapshot = null;
    }
  }

  async executorHandoffTarget({ direction, session }) {
    if (!hasThread(direction) || typeof session !== 'string' || !/^\$\d+$/.test(session)) {
      throw new Failure(400, 'Choose an existing Workbench direction.');
    }
    const owner = await this.kanbanCall({ mode: 'handoff-owner', direction });
    if (owner.direction !== direction || owner.session !== session) throw new Failure(409, 'The destination direction changed.');
    return owner;
  }

  async executorHandoffSource({ agent, pane, session, thread, direction }) {
    if (!hasThread(thread) || !hasThread(direction)) throw new Failure(400, 'Choose an Executor with a verified thread.');
    const entry = (await this.catalog(true)).agents.find((item) =>
      item.id === agent && item.canMove && (item.taskThread || item.thread) === thread
      && item.direction === direction && item.pane?.key === pane && item.pane.session === session);
    if (!entry) throw new Failure(409, 'The source Executor changed. Refresh the list and try again.');
    const executor = await this.kanbanCall({ mode: 'handoff-executor', pane: entry.pane.pane, direction });
    if (executor.thread !== thread || executor.direction !== direction) throw new Failure(409, 'The source Executor changed.');
    return { pane: entry.pane.pane, thread, direction };
  }

  async launchInNewSession(name, options) {
    let id;
    try {
      id = (await this.tmux(['new-session', '-d', '-s', name, '-n', 'Launch',
        '-c', homedir(), '-P', '-F', '#{pane_id}', 'exec sleep 45'])).trim();
    } catch (error) {
      if (/^duplicate session:/m.test(error.stderr || '')) {
        throw new Failure(409, 'A tmux Session with that name already exists.');
      }
      throw new Failure(502, 'Could not create the tmux Session.');
    }
    if (!/^%\d+$/.test(id)) throw new Failure(502, 'tmux did not return a Pane ID.');
    const anchor = (await this.panes()).find(({ pane }) => pane === id);
    if (!anchor) throw new Failure(502, 'The new Pane exited before it could be opened.');
    try {
      const result = await this.launchFrom(await this.verify(anchor), options);
      if (!result.pane && !(await this.panes()).some(({ pane, session }) => pane !== id && session === anchor.session)) {
        throw new Failure(502, 'The new Agent exited before it could be opened.');
      }
      return result;
    } finally {
      // Removing only the launch pane preserves other windows created in the meantime.
      await this.verify(anchor).then(() => this.tmux(['kill-pane', '-t', id])).catch(() => {});
      this.recentSnapshot = null;
    }
  }

  async launchFrom(live, options) {
    let result;
    try {
      result = JSON.parse(await this.coreCommand(['web-launch-agent', '--pane', live.pane, '--session', live.session, ...options]));
    } catch (error) {
      const reason = (error.stderr || '').trim().replace(/^tmux-agent-workbench: /, '');
      if (reason === 'no available Agent launcher') throw new Failure(503, 'No Agent launcher is available on this machine.');
      if (reason === 'pane disappeared' || reason === 'target session changed') {
        throw new Failure(409, 'The target changed. Refresh the list and try again.');
      }
      throw new Failure(502, 'Could not start the Agent. Check the machine before trying again.');
    } finally {
      this.recentSnapshot = null;
    }
    if (!/^%\d+$/.test(result.pane || '')) return { pane: null };
    const created = (await this.panes().catch(() => [])).find((item) => item.pane === result.pane && item.session === live.session);
    if (!created) return { pane: null, paneId: result.pane };
    if (created.key.split('.').slice(0, 2).join('.') !== live.key.split('.').slice(0, 2).join('.')) {
      return { pane: null };
    }
    return { pane: created };
  }

  rememberHistorySources(sources) {
    const index = readJson(this.historySourcesPath, {});
    const updates = sources.filter(([id, entry]) => JSON.stringify(index[id]) !== JSON.stringify(entry));
    if (!updates.length) return;
    mkdirSync(dirname(this.historySourcesPath), { recursive: true, mode: 0o700 });
    writeJson(this.historySourcesPath, { ...index, ...Object.fromEntries(updates) });
  }

  async archivedSource(thread, kind) {
    if (kind === 'opencode' ? !openCodeSessionId(thread) : !hasThread(thread)) {
      throw new Failure(404, 'Archived history is unavailable.');
    }
    const indexed = readJson(this.historySourcesPath, {})[thread];
    if (kind === 'opencode') {
      const source = indexed?.kind === kind && archivedOpenCodeSource(indexed.source, thread);
      if (!source) throw new Failure(404, 'Archived history is unavailable.');
      return source;
    }
    if (indexed?.kind === kind) {
      if (conversationAdapter(kind)?.history !== 'trae') {
        return archivedAcpSource(indexed.source, thread, kind) || indexed.source;
      }
      const resolved = await archivedTraeSource(thread, indexed.source).catch(() => null);
      if (!resolved) throw new Failure(404, 'Archived history is unavailable.');
      if (indexed.source.format !== resolved.format) {
        const { binding, ...source } = resolved;
        this.rememberHistorySources([[thread, { kind, source }]]);
      }
      return resolved;
    }
    if (kind !== 'codex') throw new Failure(404, 'Archived history is unavailable.');
    return {};
  }

  async archivedTranscript(thread, before, kind, includeSkills) {
    const source = await this.archivedSource(thread, kind);
    const adapter = conversationAdapter(kind)?.session;
    if (adapter?.page) {
      const page = await adapter.page(source, before > 0 ? before : undefined);
      return { ...page, taskThread: workflowThread(kind, thread) };
    }
    const page = await this.history.page(thread, before, { ...source, includeSkills: includeSkills && kind === 'codex' });
    return { ...page, taskThread: workflowThread(kind, thread) };
  }

  async transcript(agentId, before, thread, includeSkills) {
    const entry = (await this.catalog(true)).agents.find((item) => item.id === agentId && item.chat);
    if (!entry) throw new Failure(404, 'No structured history for this running agent.');
    if (thread && !matchesThread(entry, thread)) throw new Failure(409, 'The active thread changed. Reopen the agent.');
    if (!entry.thread) return { messages: [], before: null };
    try {
      const source = this.agentHistories.get(entry);
      const history = conversationAdapter(entry.kind)?.session;
      if (source && history?.page) {
        const page = await history.page(source, before > 0 ? before : undefined);
        return entry.taskThread ? { ...page, taskThread: entry.taskThread } : page;
      }
      if (['trae', 'trae-canonical'].includes(source?.format)) {
        await this.history.bindFirstImagePrompt(promptImageKey(entry), entry.thread, source.filename, source.binding).catch(() => {});
      }
      const hideInboxBackground = entry.kind === 'codex' && entry.session === 'Inbox'
        && Boolean(entry.direction) && isDirectionOwner(entry);
      const page = await this.history.page(entry.thread, before, {
        ...source, hideInboxBackground, includeSkills: includeSkills && entry.kind === 'codex',
      });
      if (!before && source?.format === 'trae-canonical') {
        const question = traeQuestionPrompt(await this.observeTraeQuestion(entry).catch(() => null));
        if (question) page.question = question;
      }
      return entry.taskThread ? { ...page, taskThread: entry.taskThread } : page;
    } catch (error) {
      if (error instanceof Failure && error.status === 404 && !before) return { messages: [], before: null };
      throw error;
    }
  }

  async completionSummary(args) {
    const { agent, thread, pane, event, completedAt } = args;
    if (!hasThread(thread) || !Number.isSafeInteger(completedAt) || typeof event !== 'string') return;
    const entry = await this.chatAgent(agent, thread, pane);
    if (entry.thread !== thread || entry.completion !== event || entry.completionAt !== completedAt) return;
    const method = conversationAdapter(entry.kind)?.operations?.completionSummary;
    if (method) return this[method](entry, args);
  }

  async codexCompletionSummary({ thread }, { completedAt }) {
    return completionSummary(await this.history.page(thread, undefined, { withCompletedReply: true }), completedAt);
  }

  async chatAgent(agentId, thread, paneKey, fresh = true) {
    const entry = (await this.catalog(fresh)).agents.find((item) => item.id === agentId && item.chat);
    if (!entry || !matchesThread(entry, thread) || entry.pane.key !== paneKey) {
      throw new Failure(409, 'The active thread changed. Reopen the agent.');
    }
    const process = this.agentProcesses.get(entry);
    if (process && !await sameProcess(process)) throw new Failure(409, 'The Agent is no longer running.');
    return entry;
  }

  async observeTraeQuestion(entry) {
    const source = this.agentHistories.get(entry);
    const identity = this.agentProcesses.get(entry);
    if (source?.format !== 'trae-canonical' || source.id !== entry.thread || !identity || process.platform !== 'linux') return;
    const stat = await readFile('/proc/' + identity.pid + '/stat', 'utf8').catch(() => '');
    const [, , group, , tty, foreground] = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    if (!tty || tty === '0' || group !== foreground) return;
    const pane = await this.verify(entry.pane);
    if (pane.inMode || pane.session !== entry.pane.session || pane.window !== entry.pane.window) return;
    if (!traeQuestionFrame(await this.agentScreen(pane))) return;
    const pending = await pendingTraeQuestion(source, identity, pane);
    if (!pending) return;
    const screen = await this.agentScreen(pane);
    const view = readTraeQuestionScreen(screen, pending.questions);
    if (view) return { pending, view: { ...view, cursor: [screen.x, screen.cursor, screen.cols] }, source };
  }

  async answerTraeQuestion({ agent, thread, pane: key, question, answers }) {
    if (!hasThread(thread) || typeof question !== 'string' || !/^[0-9a-f]{64}$/.test(question)) {
      throw new Failure(400, 'Invalid TraeX question.');
    }
    const entry = await this.chatAgent(agent, thread, key);
    const pane = entry.pane;
    if (entry.thread !== thread || pane.inMode || this.terminalControls.has(key)) throw traeQuestionFailure();
    this.terminalControls.add(key);
    try {
      const current = await this.observeTraeQuestion(entry).catch(() => null);
      if (traeQuestionPrompt(current)?.id !== question) throw traeQuestionFailure();
      const { pending, source, view } = current;
      const selected = traeQuestionAnswers(answers, pending.questions);
      const observe = async () => {
        const observed = await this.observeTraeQuestion(entry).catch(() => null);
        if (observed?.pending.id === pending.id) return observed.view;
      };
      const press = async (expected, keys) => {
        if (JSON.stringify(await observe()) !== JSON.stringify(expected)) throw traeQuestionFailure();
        const [server, started, , owner] = pane.key.split('.');
        const where = '#{session_id}.#{window_id}.#{pid}.#{start_time}.#{pane_id}.#{pane_pid}'
          + '.#{cursor_x}.#{cursor_y}.#{pane_width}.#{cursor_flag}.#{pane_in_mode}';
        const exact = [pane.session, pane.window, server, started, pane.pane, owner, ...expected.cursor, 0, 0].join('.');
        const guard = '#{==:' + where + ',' + exact + '}';
        await this.tmux(['if-shell', '-F', '-t', pane.pane, guard, ['send-keys', '-t', pane.pane, ...keys].join(' ')]);
      };
      return await submitTraeSelections(pending, selected, {
        observe, press, receipt: () => traeQuestionReceipt(source, pending, selected).catch(() => undefined),
      }, view);
    } finally {
      this.terminalControls.delete(key);
      this.recentSnapshot = null;
    }
  }

  async chatOperation(operation, args, fresh = true) {
    const entry = await this.chatAgent(args.agent, args.thread, args.pane, fresh);
    const adapter = conversationAdapter(entry.kind);
    const terminal = adapter?.terminalOperations && !this.agentHistories.get(entry)?.socket;
    const method = (terminal ? adapter.terminalOperations : adapter?.operations)?.[operation];
    if (!method) throw new Failure(409, 'This operation is unavailable for the active Agent.');
    return this[method](entry, args, adapter);
  }

  chatQueue(args) { return this.chatOperation('chatQueue', args, false); }
  interrupt(args) { return this.chatOperation('interrupt', args); }
  changeSettings(args) { return this.chatOperation('changeSettings', args); }
  changeSpeed(args) { return this.chatOperation('changeSpeed', args); }
  changePermission(args) { return this.chatOperation('changePermission', args); }
  capabilities(args) { return this.chatOperation('capabilities', args); }
  slashCommand(args) { return this.chatOperation('slashCommand', args); }
  previewFile(args) { return this.chatOperation('previewFile', args); }

  async readCodexChatQueue(entry, { thread }) {
    if (!hasThread(thread) || entry.thread !== thread) {
      throw new Failure(409, 'The active thread changed. Reopen the agent.');
    }
    let task = this.queueReads.get(thread);
    if (!task) {
      task = readCodexQueue(codexControlSocket(this.env), thread).finally(() => this.queueReads.delete(thread));
      this.queueReads.set(thread, task);
    }
    return { thread, items: await task };
  }

  async readTraeChatQueue(entry, { thread }) {
    if (!hasThread(thread) || entry.thread !== thread) {
      throw new Failure(409, 'The active thread changed. Reopen the agent.');
    }
    if (!this.traeQueueExecutable(entry)) throw new Failure(409, 'This operation is unavailable for the active Agent.');
    const items = await readTraeQueue(thread, this.agentHistories.get(entry).binding);
    await this.verify(entry.pane);
    return { thread, items };
  }

  async readCodexChatGoal({ thread }) {
    return readCodexGoal(codexControlSocket(this.env), thread);
  }

  async observeConversationGoal(entry, adapter) {
    const method = adapter.operations.goal;
    if (!method || !hasThread(entry.thread)) return undefined;
    const key = entry.kind + '/' + entry.thread;
    let observed = this.conversationGoals.get(key);
    if (!observed) {
      observed = {};
      if (this.conversationGoals.size >= 100) this.conversationGoals.delete(this.conversationGoals.keys().next().value);
      this.conversationGoals.set(key, observed);
    }
    if (!observed.request && !(observed.until > Date.now())) {
      observed.request = this[method](entry).then((goal) => { observed.goal = goal; }).catch(() => {}).finally(() => {
        observed.request = null;
        observed.until = Date.now() + 3000;
      });
    }
    // A slow or unavailable goal source must not delay input readiness.
    if (observed.goal === undefined && observed.request) await Promise.race([observed.request, delay(200)]);
    return observed.goal;
  }

  async tasks() {
    try {
      return JSON.parse(await this.coreCommand(['web-tasks'], { useTmux: false }));
    } catch {
      throw new Failure(502, 'Could not load tasks.');
    }
  }

  async createTask({ title, description, requestId }) {
    if (typeof title !== 'string' || !title.trim() || [...title.trim()].length > 240 || /\p{Cc}/u.test(title.trim())
        || typeof description !== 'string' || !description.trim() || [...description.trim()].length > 6000
        || description.includes('\0') || !hasThread(requestId)) {
      throw new Failure(400, 'Enter a title up to 240 characters and a description up to 6,000 characters.');
    }
    try {
      const args = ['web-task-create', '--title=' + title.trim(), '--description=' + description.trim(), '--request-id=' + requestId];
      return JSON.parse(await this.coreCommand(args, { useTmux: false }));
    } catch (error) {
      if (/source key already belongs to task/.test(error.stderr || '')) throw new Failure(409, 'This request already created a task.');
      throw new Failure(502, 'Could not create the task.');
    }
  }

  async setTaskSort({ sort }) {
    if (!['number-asc', 'number-desc', 'priority'].includes(sort)) throw new Failure(400, 'Invalid task sort.');
    try {
      return JSON.parse(await this.coreCommand(['web-task-sort', sort], { useTmux: false }));
    } catch {
      throw new Failure(502, 'Could not change task sort.');
    }
  }

  async setTaskPin({ id, pinned }) {
    if (!validTaskId(id) || typeof pinned !== 'boolean') throw new Failure(400, 'Invalid task pin.');
    try {
      return JSON.parse(await this.coreCommand(['web-task-pin', id, String(pinned)], { useTmux: false }));
    } catch (error) {
      if (/(?:^|: )task not found\s*$/.test(error.stderr || '')) throw new Failure(404, 'Task not found.');
      throw new Failure(502, 'Could not update the task pin.');
    }
  }

  async moveTaskPin({ source, target, before }) {
    if (typeof source !== 'string' || !validTaskId(source) || typeof target !== 'string' || !validTaskId(target)
        || source === target || typeof before !== 'boolean') throw new Failure(400, 'Invalid pinned task order.');
    try {
      return JSON.parse(await this.coreCommand(['web-task-pin-move', source, target, String(before)], { useTmux: false }));
    } catch (error) {
      if (/(?:^|: )pinned tasks changed\s*$/.test(error.stderr || '')) throw new Failure(409, 'Pinned tasks changed. Refresh and try again.');
      throw new Failure(502, 'Could not reorder pinned tasks.');
    }
  }

  async deleteTask({ id }) {
    if (!validTaskId(id)) throw new Failure(400, 'Invalid task.');
    try {
      return JSON.parse(await this.coreCommand(['web-task-delete', id], { useTmux: false }));
    } catch (error) {
      if (/(?:^|: )task not found\s*$/.test(error.stderr || '')) throw new Failure(404, 'Task not found.');
      throw new Failure(502, 'Could not delete the task.');
    }
  }

  async directionAssignments() {
    return JSON.parse(await this.coreCommand(['web-direction-assignments'], { useTmux: false }));
  }

  async kanban({ id, state, before, node }) {
    if ((id != null && !validTaskId(id)) || (before != null && !validTaskId(before))
        || (state != null && !['backlog', 'todo', 'in-progress', 'blocked', 'review', 'done'].includes(state))) {
      throw new Failure(400, 'Invalid task board request.');
    }
    const args = id ? ['web-kanban', '--id', id] : ['web-kanban'];
    if (state) args.push('--state', state);
    if (before) args.push('--before', before);
    if (node != null) args.push('--node=' + (node === 'local' ? node : nodeName(node)));
    try {
      const result = JSON.parse(await this.coreCommand(args, id ? { optionalTmux: true } : { useTmux: false }));
      if (id && result.confirmations?.length && await this.supportsConfirmationSkip()) result.confirmationSkip = true;
      return result;
    } catch (error) {
      if (id && /(?:^|: )task not found\s*$/.test(error.stderr || '')) throw new Failure(404, 'Task not found.');
      throw new Failure(502, 'Could not read the task board.');
    }
  }

  async updateTaskConfirmation(input) {
    const action = taskConfirmationAction(input);
    const { task, id, message } = input;
    const args = ['web-confirmations', 'task-' + action, '--task', task, '--id', id];
    if (action === 'resolve') args.push('--message=' + message.trim());
    try {
      return JSON.parse(await this.coreCommand(args));
    } catch (error) {
      throw taskConfirmationFailure(error.stderr?.trim().replace(/^tmux-agent-workbench: /, ''));
    } finally {
      this.confirmationRead = null;
    }
  }

  async confirmations({ agent, thread, pane, resolved = false, before, id, message, retry, skip }, update) {
    const action = update ? confirmationAction({ message, retry, skip }) : 'list';
    if (!(hasThread(thread) || openCodeSessionId(thread)) || !/^\d+(?:\.\d+){3}$/.test(pane || '') || (before && !hasThread(before))
        || (update && (!hasThread(id) || !action))) {
      throw new Failure(400, 'Invalid confirmation request.');
    }
    const entry = await this.chatAgent(agent, thread, pane);
    if (!hasThread(entry.confirmationThread)) throw new Failure(409, 'Confirmations are unavailable for this Agent.');
    const args = ['web-confirmations', action, '--thread', entry.confirmationThread];
    if (update) {
      args.push('--id', id);
      if (action === 'resolve') args.push('--message=' + message.trim());
    } else {
      if (resolved) args.push('--resolved');
      if (before) args.push('--before', before);
    }
    try {
      return JSON.parse(await this.coreCommand(args));
    } catch (error) {
      const reason = error.stderr?.trim().replace(/^tmux-agent-workbench: /, '');
      if (reason === 'this confirmation has already been answered') throw new Failure(409, 'This confirmation has already been answered.');
      if (reason === 'this confirmation has already been skipped') throw new Failure(409, 'This confirmation has already been skipped.');
      if (reason === 'confirmation was not found for this agent') throw new Failure(404, 'This confirmation is unavailable.');
      throw new Failure(502, 'Could not read or update confirmations.');
    } finally {
      if (update) this.confirmationRead = null;
    }
  }

  async sendPrompt(agentId, thread, text, paneKey, requestId, settings, encodedImages, queueTurnId) {
    const images = decodePromptImages(encodedImages);
    if (typeof text !== 'string' || (!text.trim() && !images.length) || Buffer.byteLength(text) > 16_384
        || /[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/.test(text)) {
      throw new Failure(400, 'Enter a text message under 16 KB.');
    }
    if (requestId != null && !hasThread(requestId)) throw new Failure(400, 'Invalid message request ID.');
    if (queueTurnId !== undefined && (!hasThread(queueTurnId) || !hasThread(requestId))) {
      throw new Failure(400, 'Invalid TraeX queue request.');
    }
    if (!requestId) return this.deliverPrompt(agentId, thread, text, paneKey, settings, images);
    const receiptKey = requestId.toLowerCase();
    const target = { agentId, paneKey, thread: thread ?? null };
    const fingerprint = promptFingerprint(text, images, settings, queueTurnId);
    const previous = this.promptReceipts.get(receiptKey);
    if (previous) {
      if (previous.target.agentId !== agentId || previous.target.paneKey !== paneKey || previous.fingerprint !== fingerprint
          || !await this.matchesPromptReceipt(previous, target.thread)) {
        throw new Failure(409, 'A message request ID was reused with different content.');
      }
      return previous.delivery;
    }
    const receipt = { target, fingerprint, complete: false };
    const delivery = this.deliverPrompt(agentId, thread, text, paneKey, settings, images, (entry) => {
      if (!target.thread && !entry.thread) receipt.unboundProcess = this.agentProcesses.get(entry);
    }, queueTurnId && { turnId: queueTurnId, requestId, fingerprint });
    receipt.delivery = delivery;
    this.promptReceipts.set(receiptKey, receipt);
    try {
      const response = await delivery;
      receipt.complete = true;
      if (this.promptReceipts.size > 256) {
        for (const [key, candidate] of this.promptReceipts) {
          if (candidate.complete) { this.promptReceipts.delete(key); break; }
        }
      }
      return response;
    } catch (error) {
      this.promptReceipts.delete(receiptKey);
      throw error;
    }
  }

  async matchesPromptReceipt(receipt, thread) {
    if (thread === receipt.target.thread || thread === receipt.boundThread) return true;
    if (!thread || receipt.target.thread || receipt.boundThread) return false;
    // A first delivery can start without a thread. The browser then promotes
    // the retry to the thread reported for this same live Agent.
    await receipt.delivery;
    if (!receipt.unboundProcess) return false;
    const { agentId, paneKey } = receipt.target;
    const entry = await this.chatAgent(agentId, thread, paneKey);
    const process = this.agentProcesses.get(entry);
    if (entry.thread !== thread || !sameProcessFingerprint(process, receipt.unboundProcess)) return false;
    receipt.boundThread ??= thread;
    return receipt.boundThread === thread;
  }

  async deliverPrompt(agentId, thread, text, paneKey, settings, images, bind, queue) {
    const entry = await this.chatAgent(agentId, thread, paneKey);
    if (entry.pane.launchPending) throw new Failure(409, 'Finish the Executor launch before sending a task.');
    bind?.(entry);
    const adapter = conversationAdapter(entry.kind);
    if (!adapter) throw new Failure(409, 'This Agent cannot receive chat messages.');
    if (queue) {
      if (adapter.history !== 'trae' || images.length || settings?.model || settings?.permission) throw traeQueueUnavailable();
      return this.queueTraeTurn(entry, text, queue, adapter);
    }
    const features = entry.chatFeatures || adapter.features;
    if (images.length && !features.images || settings?.model && !features.model || settings?.permission && !features.permission) {
      throw new Failure(400, 'Use the Agent terminal for this attachment or setting.');
    }
    return adapter.send(this, entry, { text, settings, images, target: { agent: agentId, pane: paneKey, thread } });
  }

  async applyPromptSettings(entry, { settings, target }, check) {
    if (!(settings?.model || settings?.permission) || !closeStates.includes(entry.state)) return false;
    await check();
    if (settings.model) await this.changeSettings({ ...target, model: settings.model, effort: settings.effort });
    if (settings.permission) await this.changePermission({ ...target, permission: settings.permission });
    return true;
  }

  async deliverCodexPrompt(entry, { text, settings, images, target }) {
    const { agent, pane, thread } = target;
    const canSend = (entry) => !entry.pane.inMode && (entry.thread ? promptStates.includes(entry.state) : entry.state === 'idle');
    if (!canSend(entry)) throw new Failure(409, 'The Agent cannot accept input right now.');
    const settingsApplied = await this.applyPromptSettings(entry, { settings, target }, () => this.requireEmptyCodexComposer(entry.pane));
    let after;
    let submittedAt;
    const paths = await stagePromptImages(images);
    const parts = [...paths, text.replaceAll('\r\n', '\n').replaceAll('\r', '\n')].filter(Boolean).map((part) => Buffer.from(part));
    await this.pasteParts(entry.pane, parts, {
      bracketed: true,
      submit: true,
      check: async () => {
        const latest = await this.chatAgent(agent, thread, pane);
        if (!canSend(latest)) throw new Failure(409, 'The agent can no longer accept this message.');
        if (latest.thread) after = await this.history.endOffset(latest.thread).catch(() => undefined);
        else submittedAt = Date.now();
        await this.requireEmptyCodexComposer(latest.pane);
      },
    });
    const response = submittedAt === undefined ? { after } : { submittedAt };
    if (settingsApplied) response.settingsApplied = true;
    return response;
  }

  async deliverTerminalPrompt(entry, { text, images, settings, target }) {
    const canSend = (candidate) => candidate.conversation === 'terminal' && !candidate.pane.inMode
      && ['idle', 'done', 'unknown'].includes(candidate.state);
    const unavailable = () => new Failure(409, 'Check the Agent terminal before trying again.', 'agent_composer_unavailable');
    const draft = () => new Failure(409, 'Finish the draft in the Agent terminal before sending this message.', 'agent_terminal_draft');
    const signIn = () => new Failure(409, 'Sign in to TraeX in the terminal before sending this message.', 'trae_sign_in_required');
    const adapter = conversationAdapter(entry.kind);
    if (entry.kind === 'trae' && entry.state === 'blocked' && entry.blockedReason === 'authentication') throw signIn();
    if (!adapter || !canSend(entry) || this.terminalControls.has(entry.pane.key)) throw unavailable();
    const read = async () => {
      const screen = await this.agentScreen(entry.pane, undefined, 0, entry.kind === 'trae');
      if (adapter.inputBlock?.(screen) === 'trae_sign_in') throw signIn();
      const composer = adapter.read(screen);
      if (composer === 'draft') throw draft();
      if (!composer) throw unavailable();
      return { screen, composer };
    };
    const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
    const needsBracketedPaste = images.length || /[\t\n]/.test(normalized);
    const retainImages = images.length > 0 && adapter.history === 'trae';
    const input = Buffer.from(normalized);
    let after;
    let submittedAt;
    const ownedImages = [];
    let attemptedPath;
    const sameImagePrefix = (labels) => ownedImages.every((label, index) => label === labels[index]);
    const check = async (attached = 0) => {
      const current = await this.chatAgent(entry.id, entry.thread, entry.pane.key);
      if (!canSend(current) || current.kind !== entry.kind || this.terminalControls.has(entry.pane.key)) throw unavailable();
      if (attached) {
        const screen = await this.agentScreen(current.pane);
        if (!screen.bracketed || adapter.imageCount(screen) !== attached) throw draft();
        if (adapter.ownedImageDraft && !sameImagePrefix(adapter.ownedImageDraft(screen).labels)) throw draft();
      } else {
        const before = await read();
        if (needsBracketedPaste && !before.screen.bracketed) throw unavailable();
        if (before.composer === 'placeholder') {
          // A native cursor movement distinguishes the software placeholder
          // from text typed into the editor, even if they render identically.
          await this.tmux(['send-keys', '-t', entry.pane.pane, adapter.cursorProbe]);
          await delay(450);
          const probe = await read();
          if (probe.screen.x !== before.screen.x || probe.screen.cursor !== before.screen.cursor) throw draft();
        }
      }
      return current;
    };
    const settingsApplied = await this.applyPromptSettings(entry, { settings, target }, () => check());
    const paths = await stagePromptImages(images);
    let forgetImages;
    try {
      for (const [index, path] of paths.entries()) {
        await this.paste(entry.pane, Buffer.from(path), {
          bracketed: true,
          check: async () => {
            await check(index);
            attemptedPath = path;
          },
        });
        const until = Date.now() + 1_800;
        let attached = false;
        do {
          const screen = await this.agentScreen(entry.pane);
          const state = adapter.ownedImageDraft?.(screen);
          attached = screen.bracketed && adapter.imageCount(screen) === index + 1 && (!state || sameImagePrefix(state.labels));
          if (attached && state) ownedImages.push(state.labels.at(-1));
          if (!attached) await delay(80);
        } while (!attached && Date.now() < until);
        if (!attached) throw new Failure(409, 'The Agent did not attach the image. Check its terminal before trying again.',
          'agent_composer_unavailable');
        attemptedPath = undefined;
      }
      await this.paste(entry.pane, input, {
        bracketed: true, submit: true,
        check: async () => {
          const current = await check(images.length);
          const source = this.agentHistories.get(current);
          if (source && adapter.session) after = await adapter.session.endOffset?.(source).catch(() => undefined);
          else if (source?.filename) after = await this.history.endOffset(current.thread, source.filename, source.binding).catch(() => undefined);
          submittedAt = Date.now();
          if (retainImages && ['trae', 'trae-canonical'].includes(source?.format)) {
            forgetImages = await this.history.rememberImagePrompt(current.thread, source.filename, after, normalized, images, submittedAt,
              source.format === 'trae-canonical' ? paths : undefined);
          } else if (retainImages && !source) {
            forgetImages = await this.history.rememberFirstImagePrompt(promptImageKey(current), normalized, images, submittedAt, paths);
          }
        },
      });
    } catch (error) {
      await forgetImages?.();
      if (adapter.ownedImageDraft && (ownedImages.length || attemptedPath)) {
        await this.clearOwnedTraeImages(entry, (screen) => {
          const state = adapter.ownedImageDraft(screen);
          if (!state || !sameImagePrefix(state.labels) || (!state.labels.length && !state.literal)) return false;
          if (state.labels.length === ownedImages.length) return !state.literal || state.literal === attemptedPath;
          return Boolean(attemptedPath && !state.literal && state.labels.length === ownedImages.length + 1);
        }, canSend).catch(() => {});
      }
      throw error;
    }
    this.recentSnapshot = null;
    return { submittedAt, ...(after !== undefined && { after }), ...(settingsApplied && { settingsApplied }) };
  }

  async clearOwnedTraeImages(entry, ownsDraft, canSend) {
    const current = await this.chatAgent(entry.id, entry.thread, entry.pane.key);
    if (current.kind !== entry.kind || !canSend(current) || this.terminalControls.has(entry.pane.key)) return;
    const { pane } = current;
    const screen = await this.agentScreen(pane);
    if (!screen.bracketed || screen.cursorVisible === false || !ownsDraft(screen)) return;
    const [server, started, , owner] = pane.key.split('.');
    const where = '#{session_id}.#{window_id}.#{pid}.#{start_time}.#{pane_id}.#{pane_pid}'
      + '.#{cursor_x}.#{cursor_y}.#{pane_width}.#{bracket_paste_flag}.#{pane_in_mode}';
    const exact = [pane.session, pane.window, server, started, pane.pane, owner, screen.x, screen.cursor, screen.cols, 1, 0].join('.');
    await this.tmux(['if-shell', '-F', '-t', pane.pane, '#{==:' + where + ',' + exact + '}', 'send-keys -t ' + pane.pane + ' C-u']);
    const until = Date.now() + 400;
    while (Date.now() < until && ownsDraft(await this.agentScreen(pane))) await delay(35);
  }

  async interruptConversation(entry, { turnId }) {
    if (entry.state !== 'working' || entry.pane.inMode) throw new Failure(409, 'The Agent is not running a turn.');
    // The last recorded turn guards a delayed request and identifies the input it targeted.
    // The rollout's actual end event arrives separately.
    const turn = entry.thread && (await this.history.page(entry.thread, undefined, this.agentHistories.get(entry)).catch(() => null))?.turn;
    if (hasThread(turnId) && turn?.id && (turn.id !== turnId || turn.state !== 'running')) {
      throw new Failure(409, 'The active turn changed. Try again if it is still running.');
    }
    const target = await this.verify(entry.pane);
    if (target.inMode) throw new Failure(409, 'The Agent is not running a turn.');
    await this.tmux(['send-keys', '-t', target.pane, 'Escape']);
    this.recentSnapshot = null;
    return turn?.state === 'running' ? { turn } : {};
  }

  async pressTerminalStop(target, screen) {
    const [server, started, , owner] = target.key.split('.');
    const where = '#{session_id}.#{window_id}.#{pid}.#{start_time}.#{pane_id}.#{pane_pid}'
      + '.#{cursor_x}.#{cursor_y}.#{pane_width}.#{bracket_paste_flag}.#{pane_in_mode}';
    const exact = [target.session, target.window, server, started, target.pane, owner, screen.x, screen.cursor, screen.cols, 1, 0].join('.');
    return (await this.tmux(['if-shell', '-F', '-t', target.pane, '#{==:' + where + ',' + exact + '}',
      'send-keys -t ' + target.pane + ' Escape ; display-message -p workbench-stop-sent',
      'display-message -p workbench-stop-skipped']).catch(() => '')).trim();
  }

  async interruptAntigravityTurn(entry, { thread, turnId }) {
    const changed = () => new Failure(409, 'The active Antigravity turn changed or cannot be stopped from chat.');
    const { pane } = entry;
    if (!hasThread(thread) || entry.thread !== thread || typeof turnId !== 'string' || !/^[0-9a-f]{64}$/.test(turnId)
        || pane.inMode || this.terminalControls.has(pane.key)) throw changed();
    const key = [entry.id, pane.key, thread, turnId].join('/');
    const previous = this.antigravityStopReceipts.get(key);
    if (previous) return { interruptResult: previous };
    const identity = this.agentProcesses.get(entry);
    this.terminalControls.add(pane.key);
    try {
      const current = await this.chatAgent(entry.id, thread, pane.key);
      const source = this.agentHistories.get(current);
      if (current.kind !== entry.kind || current.thread !== thread || source?.id !== thread
          || !sameProcessFingerprint(this.agentProcesses.get(current), identity)) throw changed();
      const screen = await this.agentScreen(current.pane, undefined, antigravityStopScrollback);
      const turn = await readAntigravityTurn(source, screen).catch(() => null);
      if (turn?.id !== turnId || turn.state !== 'running' || !await sameProcess(identity)) throw changed();
      const interruptResult = { id: turnId, state: 'unconfirmed' };
      this.antigravityStopReceipts.set(key, interruptResult);
      if (this.antigravityStopReceipts.size > 256) {
        this.antigravityStopReceipts.delete(this.antigravityStopReceipts.keys().next().value);
      }
      const delivery = await this.pressTerminalStop(current.pane, screen);
      if (delivery === 'workbench-stop-skipped') {
        this.antigravityStopReceipts.delete(key);
        throw changed();
      }
      if (delivery === 'workbench-stop-sent') {
        const deadline = Date.now() + 1800;
        do {
          const observed = await this.agentScreen(current.pane, undefined, antigravityStopScrollback)
            .then((view) => readAntigravityTurn(source, view)).catch(() => null);
          if (observed && observed.id !== turnId) break;
          if (observed?.state === 'cancelled' && await sameProcess(identity)) {
            interruptResult.state = 'cancelled';
            break;
          }
          await delay(45);
        } while (Date.now() < deadline);
      }
      return { interruptResult };
    } finally {
      this.terminalControls.delete(pane.key);
      this.recentSnapshot = null;
    }
  }

  async interruptTraeTurn(entry, { turnId }, adapter) {
    const unavailable = () => new Failure(409, 'This TraeX turn can no longer be stopped from chat. Check the Agent terminal.', 'trae_stop_unavailable');
    const unconfirmed = () => new Failure(503, 'Could not confirm the TraeX stop request. Check the Agent terminal before trying again.', 'trae_stop_unconfirmed');
    const { pane, thread } = entry;
    if (!hasThread(turnId) || !hasThread(thread) || pane.inMode || this.terminalControls.has(pane.key)) throw unavailable();
    const key = [entry.id, pane.key, thread, turnId].join('/');
    const previous = this.traeStopReceipts.get(key);
    if (previous) {
      if (!previous.delivered) throw unconfirmed();
      return { turn: previous.turn };
    }
    if (entry.state !== 'working') throw unavailable();
    const process = this.agentProcesses.get(entry);
    this.terminalControls.add(pane.key);
    try {
      const current = await this.chatAgent(entry.id, thread, pane.key);
      if (current.state !== 'working' || current.kind !== entry.kind || current.pane.inMode
          || !sameProcessFingerprint(this.agentProcesses.get(current), process)) throw unavailable();
      const source = this.agentHistories.get(current);
      if (source?.format !== 'trae-canonical') throw unavailable();
      const turn = await readTraeCanonical(thread, source.binding, { turn: true }).catch(() => null);
      if (turn?.id !== turnId || turn.state !== 'running') throw unavailable();
      const screen = await this.agentScreen(current.pane).catch(() => null);
      if (!screen || !screen.bracketed || !traeComposerCanStop(adapter.runningComposer(screen))) throw unavailable();
      // Recheck the active turn after reading the screen. The tmux format
      // guards the pane, terminal mode and editor position at delivery time.
      const latest = await readTraeCanonical(thread, source.binding, { turn: true }).catch(() => null);
      if (latest?.id !== turn.id || latest.state !== 'running') throw unavailable();
      const receipt = { turn, delivered: false };
      this.traeStopReceipts.set(key, receipt);
      if (this.traeStopReceipts.size > 256) this.traeStopReceipts.delete(this.traeStopReceipts.keys().next().value);
      const result = await this.pressTerminalStop(current.pane, screen);
      if (result === 'workbench-stop-skipped') {
        this.traeStopReceipts.delete(key);
        throw unavailable();
      }
      if (result !== 'workbench-stop-sent') throw unconfirmed();
      receipt.delivered = true;
      return { turn };
    } finally {
      this.terminalControls.delete(pane.key);
      this.recentSnapshot = null;
    }
  }

  traeQueueExecutable(entry) {
    const process = this.agentProcesses.get(entry);
    const source = this.agentHistories.get(entry);
    const executable = process?.executable;
    if (source?.format === 'trae-canonical' && traeQueueVersions.has(source.cliVersion) && executable
        && isAbsolute(executable) && /^trae(?:x|cli)?(?:-[a-z0-9._-]+)?$/i.test(basename(executable))) return executable;
  }

  async queueTraeTurn(entry, text, { turnId, requestId, fingerprint }, adapter) {
    const { pane, thread } = entry;
    if (!hasThread(thread) || this.terminalControls.has(pane.key)) {
      throw new Failure(409, 'The TraeX target is unavailable or already has an input operation.');
    }
    this.terminalControls.add(pane.key);
    try {
      return await enqueueTraePrompt({
        directory: this.traeQueueReceipts, requestId, thread, text,
        fingerprint: [entry.id, pane.key, thread, fingerprint].join('/'),
        prepare: async () => {
          const process = this.agentProcesses.get(entry);
          const source = this.agentHistories.get(entry);
          const executable = this.traeQueueExecutable(entry);
          if (!executable) throw traeQueueUnavailable();
          const current = await this.chatAgent(entry.id, thread, pane.key);
          const live = this.agentHistories.get(current);
          if (current.thread !== thread || current.state !== 'working' || current.pane.inMode
              || !sameProcessFingerprint(this.agentProcesses.get(current), process)
              || this.traeQueueExecutable(current) !== executable || live.binding.database !== source.binding.database) throw traeQueueUnavailable();
          const cwd = dirname(live.binding.database);
          const profile = this.agentTraeProfiles.get(current);
          const env = { ...this.env, TRAECLI_HOME: cwd };
          const get = profile ? (key) => profile[key] : await processEnvironment(process.pid, this.env);
          const home = get('TRAE_HOME');
          if (home && isAbsolute(home)) env.TRAE_HOME = home;
          else delete env.TRAE_HOME;
          const after = await this.history.endOffset(thread, live.filename, live.binding).catch(() => undefined);
          const screen = await this.agentScreen(current.pane, undefined, 0, true).catch(() => null);
          if (!screen || adapter.inputBlock?.(screen)) throw traeQueueUnavailable();
          const turn = await readTraeCanonical(thread, live.binding, { turn: true }).catch(() => null);
          if (turn?.id !== turnId || turn.state !== 'running') throw traeQueueUnavailable();
          return { executable, cwd, env, after };
        },
      });
    } finally {
      this.terminalControls.delete(pane.key);
      this.recentSnapshot = null;
    }
  }

  models() {
    if (this.recentModels?.until > Date.now()) return this.recentModels.task;
    const task = readModels(this.env).catch((error) => {
      if (this.recentModels?.task === task) this.recentModels = null;
      throw error;
    });
    this.recentModels = { task, until: Date.now() + 60_000 };
    return task;
  }

  async codexScreen(pane) {
    return codexInputScreen(await this.agentScreen(pane, 'Leave tmux copy mode before changing the model.'));
  }

  async agentScreen(pane, copyModeError = 'Leave tmux copy mode before sending this message.', scrollback = 0,
    joinWrapped = false) {
    const target = await this.verify(pane);
    if (target.inMode) throw new Failure(409, copyModeError);
    const header = '#{cursor_y}|#{cursor_x}|#{pane_width}|#{bracket_paste_flag}|#{cursor_flag}'
      + (scrollback ? '|#{history_size}' : '');
    const boundary = joinWrapped && 'workbench-' + secret();
    // Keep physical rows for cursor-based detection and join soft wraps for
    // text such as the Trae sign-in chooser on a narrow terminal.
    const output = await this.tmux(['display-message', '-p', '-t', target.pane, header,
      ';', 'capture-pane', '-p', '-e', ...(scrollback ? ['-S', '-' + scrollback] : []), '-t', target.pane,
      ...(boundary ? [';', 'display-message', '-p', boundary, ';', 'capture-pane', '-p', '-e', '-J', '-t', target.pane] : [])]);
    const headerEnd = output.indexOf('\n');
    const [cursor, x, cols, bracketed, cursorFlag, history] = output.slice(0, headerEnd).split('|');
    const [physical, joinedText] = boundary ? output.slice(headerEnd + 1).split('\n' + boundary + '\n')
      : [output.slice(headerEnd + 1)];
    const rows = physical.split('\n');
    const prior = scrollback ? rows.splice(0, Math.min(scrollback, Number(history))) : undefined;
    return { text: rows.join('\n'), ...(joinedText !== undefined && { joinedText }),
      ...(prior && { scrollback: prior }), cursor: Number(cursor), x: Number(x), cols: Number(cols),
      bracketed: bracketed === '1', cursorVisible: cursorFlag === '1' ? true : cursorFlag === '0' ? false : undefined };
  }

  async requireEmptyCodexComposer(pane, command = false) {
    const screen = await this.codexScreen(pane);
    const block = codexInputBlock(screen);
    if (block === 'preview_focus') {
      throw new Failure(409, 'The Codex file preview had focus. In the terminal, press Ctrl+X, then Left Arrow to return to the message input.', 'codex_preview_focused');
    }
    if (block === 'goal_resume') {
      throw new Failure(409, 'Choose whether to resume the paused goal in the Codex terminal before sending.', 'codex_goal_resume_required');
    }
    const draft = codexComposer(screen);
    if (draft === '') return screen;
    if (draft === null) {
      throw new Failure(409, 'Check the Codex terminal before trying again.', 'codex_composer_unavailable');
    }
    const message = command ? 'Finish the draft in the Codex terminal before running this command.'
      : 'Finish the draft in the Codex terminal before sending this message.';
    throw new Failure(409, message, 'codex_terminal_draft');
  }

  async waitCodexScreen(pane, check, timeout) {
    const until = Date.now() + timeout;
    do {
      const screen = await this.codexScreen(pane);
      if (check(screen)) return true;
      await delay(100);
    } while (Date.now() < until);
    return false;
  }

  async settings(args) {
    const entry = await this.chatAgent(args.agent, args.thread, args.pane);
    const adapter = conversationAdapter(entry.kind);
    if (!adapter) throw new Failure(409, 'This Agent does not provide chat settings.');
    const [settings, goal] = await Promise.all([adapter.settings(this, entry, args),
      args.summary ? this.observeConversationGoal(entry, adapter) : undefined]);
    return goal === undefined ? settings : { ...settings, goal };
  }

  async readTerminalSettings(entry, { summary }) {
    const adapter = conversationAdapter(entry.kind);
    const bound = adapter.terminalOperations && this.agentHistories.get(entry)?.socket;
    const agy = entry.kind === 'antigravity';
    const nativeAgy = agy && !bound && Boolean(entry.thread);
    const operations = bound ? adapter.operations : adapter.terminalOperations || adapter.operations;
    const [screen, profile] = await Promise.all([
      this.agentScreen(entry.pane, undefined, nativeAgy ? antigravityStopScrollback : 0, entry.kind === 'trae').catch(() => null),
      adapter.controls?.profile?.(this, entry),
    ]);
    const inputBlock = screen ? adapter.inputBlock?.(screen) : undefined;
    if (inputBlock) return { inputBlock, inputReady: false, modelWritable: false, permissionWritable: false };
    const observation = await adapter.controls?.observe?.(this, entry, summary, screen);
    const status = observation || (screen && adapter.controls?.read(screen));
    const permission = (!bound && screen && adapter.permissions?.read(screen)) || status?.permission;
    const catalog = observation?.models || (!bound && adapter.controls?.models && !profile?.fixedModel && (!summary || status?.model)
      ? adapter.controls.models(this, entry, { refreshLoad: !summary }) : null);
    const models = catalog && (summary ? await Promise.race([catalog, delay(125)]) : await catalog);
    const current = terminalModel(models, status?.model, adapter.controls);
    const effort = current?.effortLabelKey === 'modelMode' ? status?.variant : status?.effort ?? status?.variant;
    const model = profile?.fixedModel || current?.id || status?.model;
    const speedModes = observation?.speedModes ?? adapter.controls?.speeds?.(status, current, profile);
    const composer = screen && adapter.read(screen);
    const workingScreen = entry.state === 'working' && screen;
    const running = workingScreen && adapter.runningComposer?.(workingScreen);
    const nativeTurn = nativeAgy
      ? await readAntigravityTurn(this.agentHistories.get(entry), screen).catch(() => null) : null;
    // Missing is the legacy ACP status contract. Null explicitly means there
    // is no turn that a client can currently stop by ID.
    const agyInterrupt = bound
      ? observation?.interruptTurnId !== undefined && {
        interruptTurnId: observation.interruptTurnId, interruptResult: observation.interruptResult,
      }
      : { interruptTurnId: nativeTurn?.state === 'running' ? nativeTurn.id : null };
    // Native queueing targets the verified thread and never edits the terminal.
    return { inputReady: observation?.inputReady ?? Boolean(composer != null && (!adapter.runningComposer || composer !== 'draft')),
      ...(agy && agyInterrupt),
      ...(adapter.runningComposer && { interruptReady: traeComposerCanStop(running),
        queueReady: Boolean(workingScreen && this.traeQueueExecutable(entry)),
        terminalDraft: composer === 'draft' }),
      ...(inputBlock !== undefined && { inputBlock }),
      ...(model && { model, label: profile?.fixedModel || current?.label || status?.label || status?.model,
        effort: profile?.fixedModel ? null : effort, ...(speedModes?.length && { speed: status.speed }) }),
      ...((observation?.modelWritable === false || profile?.fixedModel || !operations.changeSettings
        || (adapter.controls?.observe && !observation)) && { modelWritable: false }),
      ...((observation?.permissionWritable === false || !operations.changePermission) && { permissionWritable: false }),
      ...(typeof observation?.settingsReady === 'boolean' && { settingsReady: observation.settingsReady }),
      ...(observation?.modelScope && { modelScope: observation.modelScope }),
      ...(speedModes && { speedModes }),
      ...(!summary && models && { models }),
      ...(permission && { permission: { id: permission.id, mode: permission.mode, label: permission.label, labelKey: permission.labelKey } }) };
  }

  async localConversationSettings(entry, summary, permission) {
    const source = this.agentHistories.get(entry);
    const observed = await sessionControl(source, 'status').catch(() => null);
    if (!observed) return null;
    const models = summary ? undefined : (await sessionControl(source, 'models').catch(() => null))?.models;
    return { ...observed, ...(models && { models }), ...(permission && { permission }) };
  }

  async localSessionCapabilities(entry, { kind }) {
    if (kind !== 'permissions') return { suggestions: [] };
    const source = this.agentHistories.get(entry);
    if (!source?.features?.permission) return { profiles: [] };
    return sessionControl(source, 'permissions');
  }

  async changeLocalSessionPermission(entry, { permission }) {
    const source = this.agentHistories.get(entry);
    if (!source?.features?.permission || (await this.verify(entry.pane)).inMode) {
      throw new Failure(409, 'This Agent cannot change its permission mode now.');
    }
    const status = await sessionControl(source, 'permission', { permission });
    if (status.permission?.id !== permission) throw new Failure(409, 'The Agent did not apply the selected permission mode.');
    return { permission };
  }

  async interruptLocalSession(entry, { thread, turnId }) {
    const source = this.agentHistories.get(entry);
    const agy = entry.kind === 'antigravity';
    const unavailable = () => new Failure(409, 'The Agent is not running a turn that can be stopped.');
    if (!source?.features?.interrupt || (await this.verify(entry.pane)).inMode) throw unavailable();
    if (agy) {
      if (!hasThread(thread) || entry.thread !== thread || source.id !== thread) throw unavailable();
      const requiresTurn = source.features.interruptRequiresTurn === true
        || Object.hasOwn(await sessionControl(source, 'status'), 'interruptTurnId');
      if (requiresTurn) {
        if (!hasThread(turnId)) throw unavailable();
        return sessionControl(source, 'interrupt', { turnId });
      }
      // A legacy helper ignores turnId. Only allow its original operation
      // for a running session when the caller explicitly uses the old API.
      if (turnId !== undefined) throw unavailable();
    }
    if (entry.state !== 'working') throw unavailable();
    await sessionControl(source, 'interrupt');
    return {};
  }

  async changeLocalSessionSettings(entry, { model, effort }) {
    const source = this.agentHistories.get(entry);
    const profiles = await sessionControl(source, 'models');
    const option = profiles.models.find(({ id }) => id === model);
    if (!option || (option.efforts.length ? !option.efforts.includes(effort) : effort != null)) {
      throw new Failure(400, 'Select a model and thinking level supported by this Agent.');
    }
    const status = await sessionControl(source, 'settings', { model, effort });
    if (status.model !== model || (effort && status.effort !== effort)) throw new Failure(409, 'The Agent did not apply the selected model.');
    return { model, effort: effort ?? null };
  }

  async deliverLocalSessionPrompt(entry, prompt) {
    const source = this.agentHistories.get(entry);
    if (!source?.socket) return this.deliverTerminalPrompt(entry, prompt);
    const check = async () => {
      if (entry.blockedReason === 'acp_unavailable') {
        throw new Failure(409, 'This ACP session is read-only. Open a new Agent to continue.', 'agent_acp_unavailable');
      }
      if ((await this.verify(entry.pane)).inMode || !(await sessionControl(source, 'status')).inputReady) {
        throw new Failure(409, 'Finish the draft in the Agent terminal or wait for the active turn.', 'agent_terminal_draft');
      }
    };
    const { text, images } = prompt;
    const settingsApplied = await this.applyPromptSettings(entry, prompt, check);
    await check();
    const after = await conversationAdapter(entry.kind).session.endOffset?.(source);
    const submittedAt = Date.now();
    await sessionControl(source, 'send', { text, images: images.map(({ bytes, mime }) => ({ mime, content: bytes.toString('base64') })) });
    this.recentSnapshot = null;
    return { submittedAt, ...(after !== undefined && { after }), ...(settingsApplied && { settingsApplied }) };
  }

  async traeConversationModels(entry, { refreshLoad = false } = {}) {
    const pid = this.agentProcesses.get(entry)?.pid;
    const profile = this.agentTraeProfiles.get(entry);
    const get = profile ? (key) => profile[key] : await processEnvironment(pid, this.env);
    const executable = process.platform === 'linux' && pid
      ? await readlink('/proc/' + pid + '/exe').catch(() => null) : null;
    if (executable && (!isAbsolute(executable) || !/^trae(?:x|cli)?(?:-[a-z0-9._-]+)?$/i.test(basename(executable)))) return [];
    const env = { ...this.env };
    for (const key of ['HOME', 'TRAE_HOME', 'TRAECLI_HOME']) {
      const value = get(key);
      if (value && isAbsolute(value)) env[key] = value;
      else if (key !== 'HOME') delete env[key];
    }
    return this.terminalCatalog(JSON.stringify(['trae', executable, env.HOME, env.TRAE_HOME, env.TRAECLI_HOME]),
      () => readTraeConversationModels(env, executable || undefined), refreshLoad ? modelLoadMaxAge : undefined);
  }

  async readTraeProfiles(agents) {
    if (process.platform !== 'darwin' || !agents.length) return {};
    // Older native cores lack this local-only command. Keep their existing
    // profile fallback while a connector and core are upgraded independently.
    return this.coreCommand(['web-trae-profiles'], {
      useTmux: false, input: JSON.stringify(agents.map(({ process }) => process)),
    }).then(JSON.parse).catch(() => ({}));
  }

  async traeWriterLockHeld(path, { dev, ino }) {
    return this.coreCommand(['web-trae-writer-lock', '--path', path, '--device', String(dev), '--inode', String(ino)],
      { useTmux: false }).then((result) => result.trim() === 'true').catch(() => false);
  }

  async claudeConversationProfile(entry) {
    const get = await processEnvironment(this.agentProcesses.get(entry)?.pid, this.env);
    const baseURL = get('ANTHROPIC_BASE_URL');
    const configuredModel = get('ANTHROPIC_MODEL');
    let gateway;
    if (baseURL) {
      try { gateway = new URL(baseURL).origin !== 'https://api.anthropic.com'; }
      catch { gateway = true; }
    }
    return {
      directory: get('CLAUDE_CONFIG_DIR'),
      home: get('HOME'),
      gateway: Boolean(gateway) || get('CLAUDE_CODE_DISABLE_FAST_MODE') === '1',
      fixedModel: gateway && /^[a-z0-9._-]{1,128}$/i.test(configuredModel || '') ? configuredModel : null,
    };
  }

  async claudeConversationModels(entry) {
    const profile = await this.claudeConversationProfile(entry);
    if (profile.fixedModel) return [];
    const env = { ...this.env };
    if (profile.home && isAbsolute(profile.home)) env.HOME = profile.home;
    if (profile.directory && isAbsolute(profile.directory)) env.CLAUDE_CONFIG_DIR = profile.directory;
    else delete env.CLAUDE_CONFIG_DIR;
    return this.terminalCatalog(JSON.stringify(['claude', env.HOME, env.CLAUDE_CONFIG_DIR]), () => readClaudeConversationModels(env));
  }

  async antigravityConversationModels(entry) {
    const pid = this.agentProcesses.get(entry)?.pid;
    const get = await processEnvironment(pid, this.env);
    const executable = process.platform === 'linux' && pid
      ? await readlink('/proc/' + pid + '/exe').catch(() => null) : null;
    if (executable && (!isAbsolute(executable) || !/^agy(?:-[a-z0-9._-]+)?$/i.test(basename(executable)))) return [];
    const env = { ...this.env };
    const home = get('HOME');
    if (home && isAbsolute(home)) env.HOME = home;
    return this.terminalCatalog(JSON.stringify(['agy', executable, env.HOME]),
      () => readAntigravityConversationModels(env, executable || undefined));
  }

  async operateTerminalMenu(entry, adapter, action) {
    const unavailable = () => new Failure(409, 'The Agent terminal did not confirm the requested setting.');
    const draft = () => new Failure(409, 'Finish the draft in the Agent terminal before changing settings.', 'agent_terminal_draft');
    const { pane } = entry;
    const trae = entry.kind === 'trae';
    if (this.terminalControls.has(pane.key)) {
      if (trae) throw new Failure(409, 'Another operation is using this TraeX terminal.', 'agent_terminal_busy');
      throw unavailable();
    }
    this.terminalControls.add(pane.key);
    let readMenu;
    let commandDraft;
    let ownsDraft = adapter.commandDraft || terminalCommandDraft;
    const registeredSlash = adapter.slash || terminalSlash;
    const screen = () => this.agentScreen(pane, undefined, 0, trae);
    const verify = async () => {
      const current = await this.chatAgent(entry.id, entry.thread, pane.key);
      requireIdleTraeTerminal(current);
      if (current.kind !== entry.kind || !(closeStates.includes(current.state) || current.state === 'unknown') || current.pane.inMode) throw unavailable();
    };
    const wait = async (read, failure) => {
      const until = Date.now() + 2100;
      do {
        const value = read(await screen());
        if (value) return value;
        await delay(65);
      } while (Date.now() < until);
      throw failure || unavailable();
    };
    const keys = (...keys) => this.tmux(['send-keys', '-t', pane.pane, ...keys]);
    const requireEmpty = async (expected) => {
      if (trae && adapter.inputBlock?.(await screen()) === 'trae_sign_in') {
        throw new Failure(409, 'Sign in to TraeX in the terminal before changing settings.', 'trae_sign_in');
      }
      await verify();
      const before = await screen();
      if (!expected(before)) throw unavailable();
      const input = adapter.read(before);
      if (input === 'draft' || (trae && registeredSlash(before, '/model'))) throw draft();
      if (!input) throw unavailable();
      if (input === 'placeholder') {
        await keys(adapter.cursorProbe);
        await delay(120);
        const probe = await screen();
        if (probe.x !== before.x || probe.cursor !== before.cursor
          || !['empty', 'placeholder'].includes(adapter.read(probe))) throw draft();
        if (!expected(probe)) throw unavailable();
      }
      return before;
    };
    const prepare = async (command, expected = () => true) => {
      const before = await requireEmpty(expected);
      commandDraft = command;
      ownsDraft = adapter.commandDraft || terminalCommandDraft;
      await keys('-l', command);
      await wait((view) => registeredSlash(view, command));
      await verify();
      const staged = await screen();
      if (!registeredSlash(staged, command)) throw unavailable();
      return { before, staged };
    };
    const submitArgument = async (command, argument, expected, matchDraft = ownsDraft) => {
      await keys('-l', ' ' + argument);
      commandDraft = command + ' ' + argument;
      ownsDraft = matchDraft;
      await wait((view) => ownsDraft(view, commandDraft));
      await verify();
      const view = await screen();
      if (!ownsDraft(view, commandDraft) || !expected(view)) throw unavailable();
      await keys('Enter');
      commandDraft = null;
    };
    const menu = {
      open: async (command, read, direct) => {
        const { before, staged } = await prepare(command);
        if (direct?.supported(staged)) {
          await submitArgument(command, direct.argument, () => true, direct.matchDraft);
          return { direct: true, before };
        }
        readMenu = read;
        await keys('Enter');
        commandDraft = null;
        return wait(read);
      },
      command: async (command, argument, expected = () => true) => {
        await prepare(command, expected);
        await submitArgument(command, argument, expected);
      },
      type: async (text) => {
        await verify();
        if (!readMenu?.(await screen())) throw unavailable();
        await keys('-l', text);
      },
      follow: async (read, failure) => {
        const value = await wait(read, failure);
        readMenu = read;
        return value;
      },
      back: async (read) => {
        await verify();
        if (!readMenu?.(await screen())) throw unavailable();
        await keys('Escape');
        await wait(read);
        readMenu = read;
      },
      press: async (key, expected) => {
        await verify();
        if (!expected(await screen())) throw unavailable();
        await keys(key);
      },
      pressInComposer: async (key, expected) => {
        await requireEmpty(expected);
        await keys(key);
      },
      choose: async (read, match, commit = 'Enter') => {
        const visible = (view) => {
          if (!readMenu?.(view)) return;
          const options = read(view);
          const current = options?.findIndex(({ selected }) => selected);
          const wanted = options?.findIndex(match);
          if (current >= 0 && wanted >= 0) return { current, wanted };
        };
        const { current, wanted } = await wait(visible);
        await verify();
        const latest = visible(await screen());
        if (latest?.current !== current || latest.wanted !== wanted) throw unavailable();
        if (current !== wanted) await keys(...Array(Math.abs(wanted - current)).fill(wanted > current ? 'Down' : 'Up'));
        await wait((view) => {
          const selection = visible(view);
          return selection && selection.current === selection.wanted;
        });
        await verify();
        const confirmed = visible(await screen());
        if (!confirmed || confirmed.current !== confirmed.wanted) throw unavailable();
        if (commit) await keys(commit);
      },
      wait,
    };
    try {
      const result = await action(menu);
      if (trae) await verify();
      this.recentSnapshot = null;
      return result;
    } finally {
      try {
        await verify();
        const current = await screen();
        if (readMenu?.(current)) await keys('Escape');
        else if (commandDraft && ownsDraft(current, commandDraft)) {
          await keys(...Array(commandDraft.length).fill('BSpace'));
        }
      } catch {} finally { this.terminalControls.delete(pane.key); }
    }
  }

  async changeTerminalSettings(entry, { model, effort }, adapter) {
    requireIdleTraeTerminal(entry);
    const options = await adapter.controls.models(this, entry);
    const option = options.find(({ id }) => id === model);
    if (entry.kind === 'trae' && !option) {
      if (!options.length) {
        const screen = await this.agentScreen(entry.pane, undefined, 0, true);
        if (adapter.inputBlock?.(screen) === 'trae_sign_in') {
          throw new Failure(409, 'Sign in to TraeX in the terminal before changing settings.', 'trae_sign_in');
        }
        throw new Failure(409, 'TraeX model options are unavailable. Check the terminal or reload the model list.', 'trae_model_catalog_unavailable');
      }
      throw new Failure(400, 'This model is unavailable in the running TraeX session.', 'trae_model_unavailable');
    }
    if (entry.kind === 'trae' && !option.efforts.includes(effort)) {
      throw new Failure(400, 'This setting is unavailable for the selected model in TraeX.', 'trae_model_effort_unavailable');
    }
    if (!option || (option.efforts.length ? !option.efforts.includes(effort) : effort != null)) {
      throw new Failure(400, 'Select a model and mode supported by the Agent.');
    }
    await this.operateTerminalMenu(entry, adapter, (menu) => adapter.controls.changeModel(menu, option, effort));
    return { model, effort };
  }

  async changeTerminalSpeed(entry, { action }, adapter) {
    if (action !== 'toggle') throw new Failure(400, 'Select a speed supported by the Agent.');
    const profile = await adapter.controls.profile(this, entry);
    const status = adapter.controls.read(await this.agentScreen(entry.pane));
    const options = await adapter.controls.models(this, entry);
    const option = terminalModel(options, status?.model, adapter.controls);
    if (!adapter.controls.speeds(status, option, profile).includes('fast')) {
      throw new Failure(409, 'Fast mode is unavailable for this Agent or model.');
    }
    return this.operateTerminalMenu(entry, adapter, (menu) => adapter.controls.changeSpeed(menu, option, status));
  }

  async terminalCapabilities(entry, { kind }, adapter) {
    if (kind !== 'permissions') return { suggestions: [] };
    const screen = await this.agentScreen(entry.pane).catch(() => null);
    const current = screen && adapter.permissions.read(screen);
    return { profiles: adapter.permissions.options(current, screen).map(({ id, mode, labelKey, descriptionKey }) => ({ id, mode, labelKey, descriptionKey })) };
  }

  async changeTerminalPermission(entry, { permission }, adapter) {
    const unavailable = () => new Failure(409, 'Could not confirm the permission mode in the Agent terminal.');
    if (adapter.permissions.change) {
      const option = adapter.permissions.options().find(({ id }) => id === permission);
      if (!option) throw new Failure(400, 'Select a permission mode supported by the Agent.');
      await this.operateTerminalMenu(entry, adapter, (menu) => adapter.permissions.change(menu, option));
      return { permission };
    }
    const read = async () => {
      const screen = await this.agentScreen(entry.pane);
      const composer = adapter.read(screen);
      if (composer === 'draft') throw new Failure(409, 'Finish the draft in the Agent terminal before changing permissions.',
        'agent_terminal_draft');
      if (composer !== 'empty') throw unavailable();
      const mode = adapter.permissions.read(screen);
      if (!mode) throw unavailable();
      return mode;
    };
    if (!closeStates.includes(entry.state) || entry.pane.inMode) throw unavailable();
    let current = await read();
    if (!adapter.permissions.options(current).some(({ id }) => id === permission)) {
      throw new Failure(400, 'Select a permission mode supported by the Agent.');
    }
    const seen = new Set();
    while (current.id !== permission && !seen.has(current.id)) {
      const latest = await this.chatAgent(entry.id, entry.thread, entry.pane.key);
      if (latest.kind !== entry.kind || !closeStates.includes(latest.state) || (await read()).id !== current.id) throw unavailable();
      seen.add(current.id);
      await this.tmux(['send-keys', '-t', entry.pane.pane, adapter.permissions.key]);
      const until = Date.now() + 850;
      let next;
      do {
        await delay(70);
        next = await read();
      } while (next.id === current.id && Date.now() < until);
      current = next;
    }
    if (current.id !== permission) throw unavailable();
    this.recentSnapshot = null;
    return { permission };
  }

  async readCodexSettings(entry, { summary }) {
    const [models, screen, recorded] = await Promise.all([
      summary ? this.models().catch(() => []) : this.models(),
      this.codexScreen(entry.pane).catch(() => null),
      entry.thread && this.history.latestSettings(entry.thread).catch(() => null),
    ]);
    const footer = screen && codexSettings(screen.text, screen.cursor, models);
    const model = footer?.model || recorded?.model || null;
    const effort = footer?.effort ?? (model === recorded?.model ? recorded.effort : null);
    const speed = footer?.speed ?? (model === recorded?.model ? recorded?.speed : null);
    const label = models.find((candidate) => candidate.id === model)?.label || model;
    const permission = recorded?.permission || await codexLaunchPermission(this.agentProcesses.get(entry)?.pid);
    const inputBlock = screen ? codexInputBlock(screen) : undefined;
    return { model, effort, label, speed, permission, inputBlock,
      ...(summary ? { inputReady: Boolean(screen && !inputBlock && codexComposer(screen) !== null) } : { models }) };
  }

  async changeCodexSettings(entry, { model, effort }) {
    const models = await this.models();
    const option = models.find((item) => item.id === model);
    if (!option || (option.efforts.length ? !option.efforts.includes(effort) : effort != null)) {
      throw new Failure(400, 'Select a model and thinking level supported by Codex.');
    }
    const before = await this.codexScreen(entry.pane);
    const current = codexSettings(before.text, before.cursor, models);
    const wanted = { model, effort: effort ?? null };
    if (current.model === wanted.model && current.effort === wanted.effort) return wanted;
    const command = '/model ' + model + (effort ? ' --reasoning=' + effort : '');
    await this.submitCodexCommand(entry, command);
    const initial = modelChangeConfirmed(before.text, model, effort);
    const confirmed = await this.waitCodexScreen(entry.pane, (screen) => {
      const updated = codexSettings(screen.text, screen.cursor, models);
      return updated.model === wanted.model && updated.effort === wanted.effort
        || modelChangeConfirmed(screen.text, model, effort) > initial;
    }, 2800);
    if (!confirmed) throw new Failure(409, 'Codex did not confirm the model change.');
    return wanted;
  }

  async changeCodexSpeed(entry, { action }) {
    if (!['toggle', 'ultrafast'].includes(action)) throw new Failure(400, 'Invalid Codex speed action.');
    const [models, before] = await Promise.all([this.models(), this.codexScreen(entry.pane)]);
    const current = codexSettings(before.text, before.cursor, models);
    if (!current.model || !current.speed) throw new Failure(409, 'Could not read the current Codex speed.');
    const wanted = action === 'ultrafast' ? 'ultrafast' : current.speed === 'fast' ? 'standard' : 'fast';
    if (current.speed === wanted) return { model: current.model, speed: current.speed };

    // These native commands toggle only their own tier. A switch from
    // Ultrafast to Fast uses /fast, and returning from Fast uses it again.
    const command = wanted === 'ultrafast' ? '/ultrafast' : '/fast';
    await this.submitCodexCommand(entry, command, { allowWorking: true, speed: current });
    const confirmed = await this.waitCodexScreen(entry.pane, ({ text, cursor }) => {
      const next = codexSettings(text, cursor, models);
      return next.model === current.model && next.speed === wanted;
    }, 3200);
    this.recentSnapshot = null;
    return confirmed ? { model: current.model, speed: wanted } : { unconfirmed: true };
  }

  async clearCodexCommand(pane, command) {
    const screen = await this.codexScreen(pane);
    if (codexComposer(screen) === command) {
      await this.tmux(['send-keys', '-t', pane.pane, ...Array(command.length).fill('BSpace')]);
    }
  }

  async submitCodexCommand(entry, command, { allowWorking = false, speed } = {}) {
    await this.paste(entry.pane, Buffer.from(command), {
      bracketed: true,
      check: async () => {
        const latest = await this.chatAgent(entry.id, entry.thread, entry.pane.key);
        if (!(allowWorking ? promptStates : closeStates).includes(latest.state) || latest.pane.inMode) {
          throw new Failure(409, 'Wait for the current turn to finish before running this command.');
        }
        const screen = await this.requireEmptyCodexComposer(entry.pane, true);
        if (speed) {
          const current = codexSettings(screen.text, screen.cursor, await this.models());
          if (current.model !== speed.model || current.speed !== speed.speed) {
            throw new Failure(409, 'The active Codex speed changed. Try again.');
          }
        }
      },
    });
    const selected = ({ text, cursor }) => codexCommands(text, cursor).some(({ name, selected }) => '/' + name === command && selected);
    const entered = (screen) => codexComposer(screen)?.replaceAll(/\s+/g, '') === command.replaceAll(/\s+/g, '');
    const ready = (screen) => entered(screen) && (!speed || selected(screen));
    if (await this.waitCodexScreen(entry.pane, ready, 1400) && ready(await this.codexScreen(entry.pane))) {
      await this.tmux(['send-keys', '-t', entry.pane.pane, 'Enter']);
      return;
    }
    if (speed) {
      await this.clearCodexCommand(entry.pane, command);
      throw new Failure(409, 'This speed is unavailable in the active Codex model or conversation.');
    }
    throw new Failure(409, 'Codex did not accept the command.');
  }

  async codexDirectory(entry) {
    const target = await this.verify(entry.pane);
    const cwd = (await this.tmux(['display-message', '-p', '-t', target.pane, '#{pane_current_path}'])).trimEnd();
    if (!isAbsolute(cwd)) throw new Failure(409, 'Could not identify the Codex workspace.');
    return cwd;
  }

  async readConversationFile(entry, { path, allowOutsideWorkspace, htmlImage, archiveEntry, archiveVersion, download }) {
    const cwd = await this.codexDirectory(entry);
    const options = { htmlImage, archiveEntry, archiveVersion, download };
    if (allowOutsideWorkspace === true) return readWorkspaceFile(path, cwd, { ...options, allowOutsideWorkspace });
    const [repository, roots] = await Promise.all([
      run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
        env: this.env, timeout: 2000, maxBuffer: 16 * 1024,
      }).then(({ stdout }) => stdout.trimEnd()).catch(() => cwd),
      entry.thread ? this.history.previewRoots(entry.thread).catch(() => []) : [],
    ]);
    return readWorkspaceFile(path, cwd, { ...options, repository: isAbsolute(repository) ? repository : cwd, additionalRoots: roots });
  }

  async resolveFavoriteFile({ agent, thread, pane, path }) {
    if (!hasThread(thread) || !validRelativePreviewPath(path)) throw new Failure(400, 'Invalid file path.');
    const entry = await this.chatAgent(agent, thread, pane);
    const cwd = await this.codexDirectory(entry);
    await this.chatAgent(agent, thread, pane);
    const absolute = resolve(cwd, path);
    if (!validAbsolutePreviewPath(absolute)) throw new Failure(400, 'Invalid file path.');
    return { path: absolute };
  }

  async codexCapabilities(entry, { kind }) {
    if (kind === 'commands') return { suggestions: await this.commands(entry) };
    const cwd = await this.codexDirectory(entry);
    if (kind === 'permissions') {
      const profiles = await readPermissionChoices(this.env, cwd);
      return { profiles: profiles.map(({ id, mode, description }) => ({ id, mode, description })) };
    }
    return { suggestions: await readSkills(this.env, cwd) };
  }

  async commands(entry) {
    const key = entry.pane.key;
    const cached = this.commandLists.get(key);
    if (cached?.until > Date.now()) return cached.items;
    const fallback = cached?.items || webCommands;
    if (!promptStates.includes(entry.state) || entry.pane.inMode) return fallback;
    const before = await this.codexScreen(entry.pane).catch(() => null);
    if (!before || codexComposer(before) !== '') return fallback;
    const target = entry.pane.pane;
    const items = new Map();
    await this.tmux(['send-keys', '-t', target, '-l', '/']);
    try {
      let previous = '';
      for (let page = 0; page < 12; page++) {
        let visible;
        const updated = await this.waitCodexScreen(entry.pane, (screen) => {
          if (codexComposer(screen) !== '/') return false;
          visible = codexCommands(screen.text, screen.cursor);
          return visible.length && visible.find((item) => item.selected)?.name !== previous;
        }, 360);
        if (!updated) break;
        const size = items.size;
        for (const { selected, ...item } of visible) items.set(item.name, item);
        if (items.size === size) break;
        previous = visible.find((item) => item.selected)?.name || '';
        if (!previous) break;
        await this.tmux(['send-keys', '-t', target, ...visible.map(() => 'Down')]);
      }
    } finally {
      const screen = await this.codexScreen(entry.pane).catch(() => null);
      if (screen && codexComposer(screen) === '/') {
        // Escape can interrupt a running turn if the native menu closed.
        await this.tmux(['send-keys', '-t', target, 'BSpace']);
      }
    }
    if (!items.size) return fallback;
    const list = [...items.values()];
    this.commandLists.set(key, { items: list, until: Date.now() + 30_000 });
    if (this.commandLists.size > 64) this.commandLists.delete(this.commandLists.keys().next().value);
    return list;
  }

  async changeCodexPermission(entry, { agent, thread, pane, permission }) {
    if (permission === 'mode:yolo' && entry.thread) {
      // A queued selection can outlive a change made in the terminal or at launch.
      const current = await this.history.latestSettings(entry.thread).catch(() => null);
      if (current?.permission?.mode === 'yolo') return { permission };
    }
    const cwd = await this.codexDirectory(entry);
    const option = typeof permission === 'string' && permission.startsWith('mode:')
      ? (await readPermissionChoices(this.env, cwd)).find(({ id }) => id === permission)?.arguments
      : (await readPermissions(this.env, cwd)).find(({ id }) => id === permission)?.id;
    if (!option) {
      throw new Failure(400, 'Select a permission profile allowed by Codex.');
    }
    const before = await this.codexScreen(entry.pane);
    const count = (screen) => (screen.match(/Permission selection requested:/g) || []).length;
    await this.submitCodexCommand(entry, '/permissions ' + option);
    const confirmedChange = ({ text }) =>
      count(text) > count(before.text) || codexOutput(before.text, text).includes('Permission selection requested:');
    if (permission === 'mode:yolo') {
      const hasConfirmation = ({ text }) => codexFullAccessConfirmation(text);
      await this.waitCodexScreen(entry.pane, (screen) => confirmedChange(screen) || hasConfirmation(screen), 2800);
      const latest = await this.chatAgent(agent, thread, pane);
      if (hasConfirmation(await this.codexScreen(latest.pane))) {
        await this.tmux(['send-keys', '-t', latest.pane.pane, 'Enter']);
      }
    }
    const confirmed = await this.waitCodexScreen(entry.pane, confirmedChange, 2800);
    if (!confirmed) throw new Failure(409, 'Codex did not confirm the permission change.');
    return { permission };
  }

  async codexSlashCommand(entry, { text }) {
    if (typeof text !== 'string' || !/^\/[a-z][a-z0-9-]*(?: +[^\x00-\x1f\x7f]*)?$/i.test(text) || text.length > 2048) {
      throw new Failure(400, 'Enter a single Codex slash command.');
    }
    const before = await this.codexScreen(entry.pane);
    await this.submitCodexCommand(entry, text, { allowWorking: true });
    await delay(450);
    const after = await this.codexScreen(entry.pane).catch(() => null);
    this.recentSnapshot = null;
    const output = after ? codexOutput(before.text, after.text) : '';
    const command = text.split(' ', 1)[0].toLowerCase();
    if (after && output.includes("'" + command + "' is disabled while a task is in progress")
        && codexComposer(after) === text.trim()) {
      const target = await this.verify(entry.pane);
      const latest = await this.codexScreen(target);
      if (codexComposer(latest) !== text.trim()) return { output };
      // Keep the cursor past the command name so Tab queues the draft in
      // Codex instead of completing the slash menu.
      await this.tmux(['send-keys', '-t', target.pane, '-l', ' ', ';', 'send-keys', '-t', target.pane, 'Tab']);
      const accepted = await this.waitCodexScreen(target, (screen) => codexComposer(screen) === '', 1400);
      if (!accepted) throw new Failure(409, 'Codex did not accept the command.');
      return { queued: true };
    }
    return { output };
  }

  async paste(pane, bytes, { bracketed = false, submit = false, check, terminalWatch } = {}) {
    return this.pasteParts(pane, bytes.length ? [bytes] : [], { bracketed, submit, check, terminalWatch });
  }

  async pasteParts(pane, parts, { bracketed, submit, check, terminalWatch }) {
    await this.verify(pane);
    const names = [];
    try {
      for (const bytes of parts) {
        const name = 'workbench-web-' + secret();
        names.push(name);
        const args = this.arguments(['load-buffer', '-b', name, '-']);
        const load = spawn('tmux', args, { env: this.env, stdio: ['pipe', 'ignore', 'ignore'] });
        load.stdin.on('error', () => {});
        load.stdin.end(bytes);
        const timer = setTimeout(() => load.kill(), 4000);
        try {
          const [code] = await once(load, 'close');
          if (code !== 0) throw new Failure(502, 'Unable to deliver terminal input.');
        } finally { clearTimeout(timer); }
      }
      if (check) await check();
      await this.verify(pane);
      // Individual bracketed path pastes let Codex attach each image to the same turn.
      const commands = names.map((name) => ['paste-buffer', '-r', '-d', '-b', name, '-t', pane.pane, ...(bracketed ? ['-p'] : [])]);
      if (submit) commands.push(['send-keys', '-t', pane.pane, 'Enter']);
      if (commands.length) {
        if (terminalWatch?.exclusive) await this.guardedTerminalCommand(terminalWatch, pane, commands.map((command) => command.join(' ')).join(' ; '));
        else await this.tmux(commands.flatMap((command, index) => index ? [';', ...command] : command));
      }
    } finally {
      for (const name of names) await this.tmux(['delete-buffer', '-b', name]).catch(() => {});
    }
  }

  async createSession(name) {
    return this.create(false, undefined, undefined, newSessionName(name));
  }

  async sidebarShell({ agent, pane, session }) {
    const key = String(pane || '');
    if (!/^\d+(?:\.\d+){3}$/.test(key)) throw new Failure(400, 'Invalid Agent pane.');
    const entry = (await this.catalog(true)).agents.find((item) => item.id === agent && !item.exited && !item.stale
      && item.pane?.key === key && item.pane.session === session);
    if (!entry) throw new Failure(409, 'The Agent changed or is unavailable. Refresh and try again.');
    if (this.sidebarShellRequests.has(key)) return this.sidebarShellRequests.get(key);
    const operation = this.openSidebarShell(entry);
    this.sidebarShellRequests.set(key, operation);
    try { return await operation; } finally { this.sidebarShellRequests.delete(key); }
  }

  async openSidebarShell(entry) {
    const serverSocket = (await this.tmux(['display-message', '-p', '#{socket_path}'])).trim();
    const socketId = createHash('sha256').update(serverSocket).digest('hex').slice(0, 16);
    const lock = join(workbenchState, 'sidebar-shell-' + socketId + '-' + entry.pane.key);
    mkdirSync(workbenchState, { recursive: true, mode: 0o700 });
    return this.openLockedSidebarShell(entry, serverSocket, lock);
  }

  async openLockedSidebarShell(entry, serverSocket, lock) {
    const location = (pane) => pane.session + ':' + pane.window + '.' + pane.pane;
    const owner = await this.verify(entry.pane, location(entry.pane));
    if (owner.session !== entry.pane.session || owner.window !== entry.pane.window) {
      throw new Failure(409, 'The Agent changed sessions. Refresh and try again.');
    }
    let result;
    try {
      const helper = fileURLToPath(new URL('./sidebar-shell-create.py', import.meta.url));
      const { stdout } = await run('python3', [helper, serverSocket, lock, owner.key, owner.session, owner.window, owner.pane],
        { env: this.env, timeout: 30000, maxBuffer: 65536 });
      result = JSON.parse(stdout);
    } catch {
      throw new Failure(503, 'The side terminal is unavailable. Check this machine and try again.');
    } finally { this.recentSnapshot = null; }
    if (result.error === 'busy') throw new Failure(409, 'Another side terminal request is in progress. Try again.');
    if (result.error === 'legacy_lock') throw new Failure(409, 'A previous side terminal request may still be active. Ask an administrator to check its lock.');
    if (result.error === 'duplicates') throw new Failure(409, 'More than one side terminal exists. Close the extra terminal and retry.');
    if (result.error === 'changed') throw new Failure(409, 'The Agent changed. Refresh and try again.');
    if (!/^%\d+$/.test(result.pane || '')) throw new Failure(503, 'The side terminal is unavailable. Check this machine and try again.');
    const created = (await this.panes()).find((pane) => pane.pane === result.pane && pane.session === owner.session
      && pane.window === owner.window && pane.sidebarShellFor === owner.key && pane.owned);
    if (!created) throw new Failure(409, 'The side terminal changed. Reopen it.');
    const verified = await this.verify(created, location(created));
    return { ...verified, cwd: (await this.tmux(['display-message', '-p', '-t', verified.pane, '#{pane_current_path}'])).trimEnd() };
  }

  async create(split, session, anchor, name) {
    let output;
    let splitWindow;
    if (name !== undefined) {
      try {
        output = await this.tmux(['new-session', '-d', '-s', name, '-n', 'Shell',
          '-c', homedir(), '-P', '-F', '#{pane_id}']);
      } catch (error) {
        if (/^duplicate session:/m.test(error.stderr || '')) throw new Failure(409, 'A tmux Session with that name already exists.');
        throw new Failure(502, 'Could not create the tmux Session.');
      }
    } else if (session) {
      const pane = (await this.panes()).find((item) => item.session === session && item.key === anchor);
      if (!pane || typeof split !== 'boolean') throw new Failure(409, 'The target changed. Refresh the list and try again.');
      const location = session + ':' + pane.window + '.' + pane.pane;
      const live = await this.verify(pane, location);
      if (live.session !== session) throw new Failure(409, 'The target changed. Refresh the list and try again.');
      const placement = split ? ['split-window', '-t', location] : ['new-window', '-t', session + ':', '-n', 'Shell'];
      if (split) splitWindow = pane.window;
      output = await this.tmux([...placement, '-d', '-P', '-F', '#{pane_id}', '-c', '#{pane_current_path}']);
    } else if (split) {
      const target = await this.pane(split);
      await this.verify(target);
      output = await this.tmux(['split-window', '-d', '-P', '-F', '#{pane_id}', '-t', target.pane, '-c', '#{pane_current_path}']);
    } else {
      const sessionArgs = ['new-session', '-d', '-s', webSession, '-n', 'Shell', '-P', '-F', '#{pane_id}'];
      try {
        output = await this.tmux(sessionArgs);
      } catch (error) {
        try { await this.tmux(['has-session', '-t', '=' + webSession]); } catch { throw error; }
        output = await this.tmux(['new-window', '-d', '-t', webSession + ':', '-n', 'Shell', '-P', '-F', '#{pane_id}']);
      }
    }
    const id = output.trim();
    if (!/^%\d+$/.test(id)) throw new Failure(502, 'tmux did not return a Pane ID.');
    try {
      await this.tmux(['set-option', '-p', '-t', id, '@workbench-web-pane', split ? 'split' : 'window']);
      const location = splitWindow ? session + ':' + splitWindow + '.' + id : id;
      const pane = paneFrom((await this.tmux(['display-message', '-p', '-t', location, paneFormat])).trimEnd());
      if (!pane) throw new Failure(502, 'The new Pane exited before it could be opened.');
      return pane;
    } catch (error) {
      // This ID was returned by the just-completed create operation.
      await this.tmux(['kill-pane', '-t', id]).catch(() => {});
      throw error;
    } finally { this.recentSnapshot = null; }
  }

  append(watch, chunk) {
    if (!chunk.length) return;
    watch.frames.push({ seq: ++watch.seq, chunk });
    watch.bytes += chunk.length;
    while (watch.bytes > maxBytes && watch.frames.length) watch.bytes -= watch.frames.shift().chunk.length;
  }

  async controlCapture(watch, args) {
    if (watch.capture || watch.closed) throw new Error('Terminal capture is unavailable.');
    return new Promise((resolve, reject) => {
      const capture = { resolve, reject, started: false, chunks: [], size: 0 };
      capture.timer = setTimeout(() => {
        if (watch.capture !== capture) return;
        watch.capture = null;
        watch.stream.kill();
        reject(new Error('Terminal capture timed out.'));
      }, 4000);
      watch.capture = capture;
      watch.stream.stdin.write(args.map(tmuxArg).join(' ') + '\n', (error) => {
        if (!error || watch.capture !== capture) return;
        clearTimeout(capture.timer);
        watch.capture = null;
        reject(error);
      });
    });
  }

  async screen(watch, current, includeHistory = false) {
    current ??= await this.verify(watch.pane, undefined, true, true, watch);
    const capture = ['capture-pane', '-p', '-e', '-t', current.pane];
    let text;
    let captureSeq;
    const readCapture = async (args) => {
      if (!watch.exclusive) return this.tmux(args, 'buffer');
      const result = await this.controlCapture(watch, args);
      captureSeq = result.seq;
      return result.text;
    };
    if (current.terminalMode && this.modeCapture !== false) {
      try {
        text = await readCapture([...capture, '-M']);
      } catch (error) {
        if (/(?:unknown|invalid) (?:flag|option).*M/.test(error.stderr || '')) this.modeCapture = false;
      }
    }
    // Let xterm re-create soft wraps in the preview's initial and resize snapshots.
    // Hard line breaks still arrive as CRLF and cannot join two URL fragments.
    const history = includeHistory && !current.terminalMode && current.terminalFlags[0] !== '1';
    if (history && !text) {
      // A paired node has a bounded reply size. Keep the newest history that
      // fits, and fall back to the visible screen if tmux or the pipe is full.
      for (const lines of [2000, 500, 100]) {
        try {
          const candidate = await readCapture([...capture, '-J', '-S', '-' + lines]);
          if (candidate.length <= 1024 * 1024) { text = candidate; break; }
        } catch { /* Retry a smaller history on older or unusually colorful terminals. */ }
      }
    }
    text ??= await readCapture(watch.sidePanel ? [...capture, '-J'] : capture);
    const lines = text.toString('utf8').trimEnd().replaceAll('\n', '\r\n');
    const [alternate, visible, cursorKeys, bracketed, standard, drag, move, sgr] = current.terminalFlags;
    const mode = (number, enabled) => enabled === '' ? '' : '\x1b[?' + number + (enabled === '1' ? 'h' : 'l');
    // capture-pane emits cell text and styles. Applications may already have
    // enabled mouse tracking or alternate screen before an observer opens.
    const mouse = current.terminalMode ? '' : [[1000, standard], [1002, drag], [1003, move]]
      .findLast(([, active]) => active === '1');
    const modes = mode(1049, alternate) + mode(1, cursorKeys) + mode(2004, bracketed)
      + '\x1b[?1000;1002;1003;1006l' + (mouse ? mode(mouse[0], '1') + mode(1006, sgr) : '');
    const cursor = mode(25, current.terminalMode ? '0' : visible)
      + '\x1b[' + (current.y + 1) + ';' + (current.x + 1) + 'H';
    const initial = Buffer.from(modes + '\x1b[2J\x1b[H' + lines + '\x1b[0m' + cursor).toString('base64');
    watch.pane = current;
    watch.modeFrame = current.terminalMode ? initial : undefined;
    return { initial, seq: captureSeq ?? watch.seq, rows: current.rows, cols: current.cols, resizable: current.resizable,
      panelResizable: current.panelResizable, terminalMode: current.terminalMode || null };
  }

  async watchOpen(key, sidePanel, exclusive = false) {
    if (this.watches.size >= 20) throw new Failure(429, 'Too many open terminals.');
    const pane = await this.pane(key);
    let requiresActiveSize = false;
    if (exclusive) {
      const version = (await this.tmux(['display-message', '-p', '#{version}'])).trim();
      if (!tmuxVersionAtLeast(version, 3, 2)) {
        throw new Failure(409, 'This tmux version cannot attach a safe observer. Update tmux to 3.2 or newer.', 'terminal_version_unsupported');
      }
      exclusive = supportsTerminalClientVersion(version);
      requiresActiveSize = exclusive && !tmuxVersionAtLeast(version, 3, 8);
    }
    if (exclusive) {
      let attached;
      for (let attempt = 0; attempt < 25; attempt++) {
        attached = (await this.tmux(['display-message', '-p', '-t', pane.session, '#{session_attached}'])).trim();
        if (attached === '0') break;
        await delay(50);
      }
      if (attached !== '0') {
        throw new Failure(409, 'This tmux Session is already being viewed. Close the other terminal view and try again.', 'terminal_view_busy');
      }
    }
    const id = secret();
    const stream = spawn('tmux', this.arguments(['-C', 'attach-session', '-f', 'ignore-size', '-t', pane.session]), {
      env: this.env, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const watch = { pane, stream, sidePanel, frames: [], seq: 0, bytes: 0, seen: Date.now(), checked: Date.now(),
      closed: false, ready: false };
    this.watches.set(id, watch);
    let remaining = Buffer.alloc(0);
    const prefix = Buffer.from('%output ' + pane.pane + ' ');
    const streamClosed = () => {
      watch.closed = true;
      if (watch.capture) {
        const capture = watch.capture;
        watch.capture = null;
        clearTimeout(capture.timer);
        capture.reject(new Error('Terminal disconnected during capture.'));
      }
    };
    stream.on('error', streamClosed);
    stream.on('close', streamClosed);
    stream.stdin.on('error', () => {});
    stream.stdout.on('data', (chunk) => {
      remaining = Buffer.concat([remaining, chunk]);
      let next;
      while ((next = remaining.indexOf(10)) !== -1) {
        const line = remaining.subarray(0, next);
        remaining = remaining.subarray(next + 1);
        const capture = watch.capture;
        if (capture) {
          const value = line.toString();
          if (!capture.started && /^%begin \d+ \d+ \d+$/.test(value)) {
            capture.started = true;
            capture.end = value.slice(7);
            capture.seq = watch.seq;
            continue;
          }
          if (capture.started) {
            if (value === '%end ' + capture.end || value === '%error ' + capture.end) {
              watch.capture = null;
              clearTimeout(capture.timer);
              const text = Buffer.concat(capture.chunks);
              if (capture.overflow || value.startsWith('%error ')) {
                const error = new Error(capture.overflow ? 'Terminal capture is too large.' : text.toString());
                error.stderr = text.toString();
                capture.reject(error);
              } else capture.resolve({ text, seq: capture.seq });
            } else {
              capture.size += line.length + 1;
              if (capture.size <= 1024 * 1024) capture.chunks.push(line, Buffer.from('\n'));
              else capture.overflow = true;
            }
            continue;
          }
        }
        if (line.subarray(0, prefix.length).equals(prefix)) this.append(watch, terminalBytes(line.subarray(prefix.length)));
        if (line.subarray(0, 17).toString() === '%session-changed ') watch.ready = true;
      }
      if (remaining.length > (watch.capture ? 1024 * 1024 : maxBytes)) this.watchClose(id);
    });
    try {
      for (let attempt = 0; attempt < 80 && !watch.ready && !watch.closed; attempt++) await delay(25);
      if (!watch.ready || watch.closed) throw new Failure(502, 'Unable to attach to the tmux session.');
      if (exclusive) {
        const clients = (await this.tmux(['list-clients', '-F', '#{client_pid}|#{client_name}'])).trim().split('\n');
        const client = clients.map((line) => line.split('|')).find(([pid]) => pid === String(stream.pid));
        const count = (await this.tmux(['display-message', '-p', '-t', pane.session, '#{session_attached}'])).trim();
        if (!client || !/^client-\d+$/.test(client[1]) || count !== '1') {
          throw new Failure(409, 'This tmux Session is already being viewed. Close the other terminal view and try again.', 'terminal_view_busy');
        }
        watch.exclusive = true;
        watch.requiresActiveSize = requiresActiveSize;
        watch.clientName = client[1];
      }
      return { watch: id, ...await this.screen(watch, undefined, true), ...(watch.exclusive && { exclusiveView: true }) };
    } catch (error) {
      this.watchClose(id);
      throw error;
    }
  }

  watchFor(id) {
    const watch = this.watches.get(id);
    if (!watch || watch.closed) throw new Failure(410, 'Terminal disconnected. Reopen it.');
    watch.seen = Date.now();
    return watch;
  }

  async watchRead(id, after) {
    const watch = this.watchFor(id);
    if (watch.exclusive && Date.now() - (watch.exclusiveChecked || 0) >= 1200) {
      watch.exclusiveChecked = Date.now();
      const owner = (await this.tmux(['display-message', '-p', '-t', watch.pane.pane, this.terminalClientGuard(watch)])).trim();
      if (owner !== '1') throw new Failure(409, 'Another client attached to this tmux Session. Close it and retry.', 'terminal_view_busy');
    }
    if (watch.pendingScreen) {
      const pending = watch.frames.filter((frame) => frame.seq > after);
      if (pending.length && after >= (watch.frames[0]?.seq || 0) - 1) {
        return { seq: pending.at(-1).seq, data: Buffer.concat(pending.map((frame) => frame.chunk)).toString('base64') };
      }
      watch.pendingScreen = false;
      return this.screen(watch);
    }
    if (watch.queuedScreen) {
      const frame = watch.queuedScreen;
      watch.queuedScreen = null;
      watch.checked = 0;
      return frame;
    }
    let panelResizable;
    if (Date.now() - watch.checked >= 1200) {
      watch.checked = Date.now();
      const current = await this.verify(watch.pane, undefined, true, true, watch);
      const changed = current.rows !== watch.pane.rows || current.cols !== watch.pane.cols
        || current.terminalMode !== watch.pane.terminalMode;
      if (current.panelResizable !== watch.pane.panelResizable) panelResizable = current.panelResizable;
      watch.pane = current;
      if (changed || current.terminalMode) {
        if (!watch.exclusive && changed && !current.terminalMode) {
          const pending = watch.frames.filter((frame) => frame.seq > after);
          if (pending.length && after >= (watch.frames[0]?.seq || 0) - 1) {
            watch.pendingScreen = true;
            return { seq: pending.at(-1).seq, data: Buffer.concat(pending.map((frame) => frame.chunk)).toString('base64'),
              panelResizable, geometry: { cols: current.cols, rows: current.rows } };
          }
        }
        const previous = watch.modeFrame;
        const frame = await this.screen(watch, current);
        if (changed || frame.initial !== previous) {
          const pending = watch.frames.filter((item) => item.seq > after && item.seq <= frame.seq);
          if (watch.exclusive && pending.length && after >= (watch.frames[0]?.seq || 0) - 1) {
            watch.queuedScreen = frame;
            return { seq: pending.at(-1).seq, data: Buffer.concat(pending.map((item) => item.chunk)).toString('base64'),
              panelResizable, ...(changed && { geometry: { cols: current.cols, rows: current.rows } }) };
          }
          return frame;
        }
      }
    }
    if (watch.pane.terminalMode) return { seq: watch.seq, data: '', panelResizable };
    if (after < (watch.frames[0]?.seq || watch.seq + 1) - 1) return this.screen(watch);
    const frames = watch.frames.filter((frame) => frame.seq > after);
    if (!frames.length) return { seq: watch.seq, data: '', panelResizable };
    return { seq: frames.at(-1).seq, data: Buffer.concat(frames.map((frame) => frame.chunk)).toString('base64'),
      panelResizable };
  }

  cancelPaneMode(target, mode) {
    if (!terminalModes.has(mode) || target.terminalMode !== mode) return;
    // Guard the command in tmux as well. The mode may have closed since verification.
    return this.tmux(['if-shell', '-F', '-t', target.pane, '#{==:#{pane_mode},' + mode + '}',
      'send-keys -t ' + target.pane + ' -X cancel']);
  }

  async exitTerminalMode({ pane, mode }) {
    if (!terminalModes.has(mode)) throw new Failure(400, 'Unknown tmux terminal mode.');
    const target = await this.verify(await this.pane(pane));
    await this.cancelPaneMode(target, mode);
    return {};
  }

  terminalClientGuard(watch) {
    const [server, start, pane, process] = watch.pane.key.split('.');
    const ownClient = `#{m/r:^o$,#{L:#{?#{==:#{client_session},#{session_name}},#{?#{==:#{client_pid},${watch.stream.pid}},o,c},}}}`;
    const identity = `#{==:#{pid}/#{start_time}/#{s/^%//:pane_id}/#{pane_pid},${server}/${start}/${pane}/${process}}`;
    return `#{&&:${ownClient},${identity}}`;
  }

  exclusivePanelResizeAllowed(watch) {
    return `#{&&:#{&&:#{&&:#{==:#{window_panes},1},#{==:#{window_linked},0}},#{!=:#{window-size},manual}},${this.terminalClientGuard(watch)}}`;
  }

  async guardedTerminalCommand(watch, pane, command) {
    const result = await this.tmux(['if-shell', '-F', '-t', pane.pane, this.terminalClientGuard(watch),
      `${command} ; display-message -p WORKBENCH_INPUT_OK`, 'display-message -p WORKBENCH_INPUT_BUSY']);
    if (!result.includes('WORKBENCH_INPUT_OK')) throw new Failure(409, 'Another client attached or this terminal changed. Reopen it.', 'terminal_view_busy');
  }

  async watchInput(id, data, { bracketed = false, submit = false, literal = false, binary = false } = {}) {
    if (typeof data !== 'string' || (!data.length && !submit) || Buffer.byteLength(data) > 12_288) {
      throw new Failure(400, 'Terminal input exceeds the supported size.');
    }
    const watch = this.watchFor(id);
    if (binary && (bracketed || submit || literal || data.length !== 6 || !/^\x1b\[M[\x20-\xff]{3}$/.test(data))) {
      throw new Failure(400, 'Invalid terminal mouse report.');
    }
    const paneKey = watch.pane.key;
    if (this.terminalControls.has(paneKey)) throw new Failure(409, 'The Agent terminal is already in use.');
    this.terminalControls.add(paneKey);
    try {
      const keypress = !bracketed && !submit && !literal;
      const key = keypress && terminalNavigationKeys.get(data);
      const control = keypress && /[\x00-\x1f\x7f]/.test(data);
      if (key || control) {
        const target = await this.verify(watch.pane);
        if (key === 'Escape' && target.terminalMode) {
          if (watch.exclusive) {
            const mode = `#{==:#{pane_mode},${target.terminalMode}}`;
            await this.guardedTerminalCommand(watch, target, `if-shell -F -t ${target.pane} ${mode} ${tmuxArg('send-keys -t ' + target.pane + ' -X cancel')}`);
          } else await this.cancelPaneMode(target, target.terminalMode);
        } else {
          // Native input preserves every byte of a sequence. Paste quotes control characters.
          const args = key ? [key] : ['-H', ...Array.from(Buffer.from(data, binary ? 'latin1' : 'utf8'), (byte) => byte.toString(16).padStart(2, '0'))];
          if (watch.exclusive) await this.guardedTerminalCommand(watch, target, ['send-keys', '-t', target.pane, ...args].join(' '));
          else await this.tmux(['send-keys', '-t', target.pane, ...args]);
        }
        if (target.terminalMode) watch.checked = 0;
      } else await this.paste(watch.pane, Buffer.from(data), { bracketed: bracketed || submit, submit, terminalWatch: watch });
      return {};
    } finally { this.terminalControls.delete(paneKey); }
  }

  async prepareTerminalClient(watch, pane) {
    if (watch.restoreHook) return true;
    const pid = watch.stream.pid;
    if (!Number.isSafeInteger(pid) || pid < 1 || !/^client-\d+$/.test(watch.clientName || '')) {
      throw new Failure(409, 'The terminal client identity could not be verified. Reopen it.');
    }
    const index = 1_000_000_000 + pid % 1_000_000_000;
    const hookName = `client-detached[${index}]`;
    const ownerOption = '@workbench_web_view_owner';
    const sizeOption = '@workbench_web_view_size';
    const token = secret();
    const policy = (await this.tmux(['show-options', '-wqv', '-t', pane.window, 'window-size'])).trim();
    const effective = policy || (await this.tmux(['show-options', '-gv', 'window-size'])).trim();
    const originalSize = (await this.tmux(['display-message', '-p', '-t', pane.pane, '#{window_width}x#{window_height}'])).trim();
    if (!/^\d+x\d+$/.test(originalSize)) throw new Failure(409, 'The original tmux window size could not be verified.');
    const [originalWidth, originalHeight] = originalSize.split('x').map(Number);
    if (!['largest', 'smallest', 'manual', 'latest'].includes(effective)) throw new Failure(409, 'The tmux window size policy is unavailable.');
    if (effective === 'manual') { watch.checked = 0; return false; }
    const restorePolicy = policy ? `set-option -w -t ${pane.window} window-size ${policy}` : `set-option -wu -t ${pane.window} window-size`;
    const unchanged = `#{&&:#{==:#{${ownerOption}},${token}},#{&&:#{==:#{window_width}x#{window_height},#{${sizeOption}}},#{&&:#{==:#{session_attached},0},#{==:#{window-size},${effective}}}}}`;
    const restore = `resize-window -t ${pane.window} -x ${originalWidth} -y ${originalHeight} ; ${restorePolicy}`;
    const cleanup = `set-hook -u -t ${tmuxArg(pane.session)} ${hookName} ; if-shell -F -t ${pane.pane} ${tmuxArg(unchanged)} ${tmuxArg(restore)} ; set-option -pqu -t ${pane.pane} ${ownerOption} ; set-option -pqu -t ${pane.pane} ${sizeOption}`;
    const hook = `if-shell -F ${tmuxArg(`#{==:#{hook_client},${watch.clientName}}}`)} ${tmuxArg(cleanup)}`;
    const guard = `#{&&:${panelResizeAllowed},#{&&:${this.terminalClientGuard(watch)},#{&&:#{==:#{${ownerOption}},},#{&&:#{==:#{${hookName}},},#{&&:#{==:#{window_width}x#{window_height},${originalSize}},#{==:#{window-size},${effective}}}}}}}`;
    const install = `set-hook -t ${tmuxArg(pane.session)} ${hookName} ${tmuxArg(hook)} ; set-option -p -t ${pane.pane} ${ownerOption} ${token} ; set-option -p -t ${pane.pane} ${sizeOption} ${originalSize}`;
    await this.tmux(['if-shell', '-F', '-t', pane.pane, guard, install]);
    const owner = (await this.tmux(['show-options', '-pqv', '-t', pane.pane, ownerOption])).trim();
    if (owner !== token) {
      const own = (await this.tmux(['display-message', '-p', '-t', pane.pane, this.terminalClientGuard(watch)])).trim();
      const current = await this.verify(watch.pane, undefined, true, true, watch);
      if (own === '1' && !current.panelResizable) { watch.checked = 0; return false; }
      throw new Failure(409, 'The tmux Session is in use or its size cannot be safely restored.', 'terminal_view_busy');
    }
    watch.restoreHook = { token, ownerOption, sizeOption, hookName };
    return true;
  }

  async resizeTerminalClient(watch, pane, cols, rows) {
    if (!await this.prepareTerminalClient(watch, pane) || watch.closed) return;
    const windowFormat = '#{W:#{window_id}/#{window_width}/#{window_height}/#{window_active};}';
    const snapshot = (await this.tmux(['display-message', '-p', '-t', pane.session, windowFormat])).trim();
    // The session may inherit its default from the global option. The tmux
    // format resolves both local and inherited values, just like the guard below.
    const defaultSize = (await this.tmux(['display-message', '-p', '-t', pane.session, '#{default-size}'])).trim();
    if (!/^\d+x\d+$/.test(defaultSize)) throw new Failure(409, 'The tmux default size could not be verified.');
    const windows = snapshot.split(';').filter(Boolean).map((entry) => {
      const [window, width, height, active] = entry.split('/');
      if (!/^@\d+$/.test(window) || !/^\d+$/.test(width) || !/^\d+$/.test(height) || !/^[01]$/.test(active)) {
        throw new Failure(409, 'The tmux window sizes could not be verified.');
      }
      return { window, width, height, active: active === '1' };
    });
    if (!windows.length || !windows.some((window) => window.active) || !windows.some((window) => window.window === pane.window)) {
      throw new Failure(409, 'The tmux Session changed. Reopen the terminal.');
    }
    const target = windows.find((window) => window.window === pane.window);
    const extraWidth = Number(target.width) - pane.cols;
    const extraHeight = Number(target.height) - pane.rows;
    if (extraWidth < 0 || extraWidth > 10 || extraHeight < 0 || extraHeight > 10) {
      throw new Failure(409, 'The tmux window layout changed. Reopen the terminal.');
    }
    const windowCols = cols + extraWidth;
    const windowRows = rows + extraHeight;
    windows.sort((a, b) => Number(b.active) - Number(a.active));
    const ownClient = `#{m/r:^o$,#{L:#{?#{==:#{client_session},#{session_name}},#{?#{==:#{client_pid},${watch.stream.pid}},o,c},}}}`;
    const guard = `#{&&:${this.exclusivePanelResizeAllowed(watch)},#{&&:${ownClient},#{&&:#{==:#{${watch.restoreHook.ownerOption}},${watch.restoreHook.token}},#{&&:#{==:#{pane_width}x#{pane_height},${pane.cols}x${pane.rows}},#{&&:#{==:${windowFormat},${snapshot}},#{==:#{default-size},${defaultSize}}}}}}}`;
    const preserve = windows.map(({ window, width, height }) => `refresh-client -t ${watch.clientName} -C ${window}:${width}x${height}`);
    const resize = `set-option -p -t ${pane.pane} ${watch.restoreHook.sizeOption} ${windowCols}x${windowRows} ; refresh-client -t ${watch.clientName} -C ${pane.window}:${windowCols}x${windowRows}`;
    const ok = 'WORKBENCH_VIEW_RESIZED';
    const commands = [...preserve, `refresh-client -t ${watch.clientName} -C ${defaultSize}`,
      ...(watch.requiresActiveSize ? [`refresh-client -t ${watch.clientName} -f !ignore-size`] : []), resize, `display-message -p ${ok}`].join(' ; ');
    const result = await this.tmux(['if-shell', '-F', '-t', pane.pane, guard, commands, 'display-message -p WORKBENCH_VIEW_BUSY']);
    if (!result.includes(ok)) {
      // A split or linked window can appear after the initial check. Keep the
      // view open if this client still owns the session; the next read will
      // report that fitting is unavailable. Other clients remain a conflict.
      const own = (await this.tmux(['display-message', '-p', '-t', pane.pane, this.terminalClientGuard(watch)])).trim();
      const current = await this.verify(watch.pane, undefined, true, true, watch);
      if (own === '1' && !current.panelResizable) { watch.checked = 0; return; }
      throw new Failure(409, 'The tmux Session changed or another client attached. Reopen the terminal.', 'terminal_view_busy');
    }
    watch.checked = 0;
  }

  async watchScroll(id, direction, steps, x, y) {
    const watch = this.watchFor(id);
    if (!watch.exclusive || !['up', 'down'].includes(direction) || !Number.isInteger(steps) || steps < 1 || steps > 4
        || !Number.isInteger(x) || !Number.isInteger(y)) throw new Failure(400, 'Invalid terminal scroll.');
    if (this.terminalControls.has(watch.pane.key)) throw new Failure(409, 'The Agent terminal is already in use.');
    this.terminalControls.add(watch.pane.key);
    try {
      const target = await this.verify(watch.pane, undefined, true, true);
      if (x < 0 || y < 0 || x >= target.cols || y >= target.rows) throw new Failure(400, 'Invalid terminal scroll position.');
      const [alternate, , , , standard, drag, move, sgr] = target.terminalFlags;
      let command;
      if (target.terminalMode) {
        command = `send-keys -t ${target.pane} -X ${direction === 'up' ? 'scroll-up' : 'scroll-down'}`;
      } else if ([standard, drag, move].includes('1')) {
        const code = direction === 'up' ? 64 : 65;
        const bytes = sgr === '1' ? Buffer.from(`\x1b[<${code};${x + 1};${y + 1}M`)
          : (x < 223 && y < 223 ? Buffer.from([27, 91, 77, code + 32, x + 33, y + 33]) : null);
        if (!bytes) throw new Failure(409, 'This terminal mouse mode cannot scroll at this position.');
        command = `send-keys -t ${target.pane} -H ${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join(' ')}`;
      } else if (alternate === '1') {
        command = `send-keys -t ${target.pane} ${direction === 'up' ? 'Up' : 'Down'}`;
      } else throw new Failure(409, 'This screen does not support interactive scrolling.');
      const [server, start, pane, process] = watch.pane.key.split('.');
      const ownClient = `#{m/r:^o$,#{L:#{?#{==:#{client_session},#{session_name}},#{?#{==:#{client_pid},${watch.stream.pid}},o,c},}}}`;
      const identity = `#{==:#{pid}/#{start_time}/#{s/^%//:pane_id}/#{pane_pid},${server}/${start}/${pane}/${process}}`;
      const modes = `#{==:#{alternate_on}/#{mouse_standard_flag}/#{mouse_button_flag}/#{mouse_all_flag}/#{mouse_sgr_flag}/${target.terminalMode || ''},${alternate}/${standard}/${drag}/${move}/${sgr}/#{pane_mode}}`;
      const guard = `#{&&:${ownClient},#{&&:${identity},${modes}}}`;
      const result = await this.tmux(['if-shell', '-F', '-t', target.pane, guard,
        [...Array(steps).fill(command), 'display-message -p WORKBENCH_SCROLL_OK'].join(' ; '), 'display-message -p WORKBENCH_SCROLL_BUSY']);
      if (!result.includes('WORKBENCH_SCROLL_OK')) {
        // The user or application may leave copy/mouse mode while a touch
        // packet is queued. Drop that stale scroll without disconnecting the
        // sole viewer; an actual client or identity change remains a conflict.
        const own = (await this.tmux(['display-message', '-p', '-t', target.pane, this.terminalClientGuard(watch)])).trim();
        if (own !== '1') throw new Failure(409, 'The terminal changed or another client attached. Reopen it.', 'terminal_view_busy');
        watch.checked = 0;
        return {};
      }
      if (target.terminalMode) watch.checked = 0;
      return {};
    } finally { this.terminalControls.delete(watch.pane.key); }
  }

  async watchResize(id, cols, rows) {
    const watch = this.watchFor(id);
    const pane = await this.verify(watch.pane, undefined, true, false, watch);
    if (!Number.isInteger(cols) || !Number.isInteger(rows)
         || cols < 24 || cols > 360 || rows < 6 || rows > 160) return {};
    if (watch.exclusive) {
      if (!pane.panelResizable) {
        const own = (await this.tmux(['display-message', '-p', '-t', pane.pane, this.terminalClientGuard(watch)])).trim();
        if (own !== '1') throw new Failure(409, 'Another client attached or this terminal changed. Reopen it.', 'terminal_view_busy');
        watch.checked = 0;
        return {};
      }
      if (pane.cols !== cols || pane.rows !== rows) await this.resizeTerminalClient(watch, pane, cols, rows);
      return {};
    }
    const resize = ['resize-window', '-t', pane.window, '-x', String(cols), '-y', String(rows)];
    {
      if (!pane.panelResizable || (pane.cols === cols && pane.rows === rows)) return {};
      // resize-window switches tmux to manual sizing. Reapply the prior policy
      // so a client that later attaches can size the window normally.
      const policy = (await this.tmux(['show-options', '-wqv', '-t', pane.window, 'window-size'])).trim();
      if (policy && !['largest', 'smallest', 'manual', 'latest'].includes(policy)) return {};
      const restore = policy ? ['set-option', '-w', '-t', pane.window, 'window-size', policy]
        : ['set-option', '-wu', '-t', pane.window, 'window-size'];
      if (watch.closed) return {};
      // Recheck in tmux's command queue in case a client attached or the
      // window was split while the browser's resize was in flight.
      await this.tmux(['if-shell', '-F', '-t', pane.pane, panelResizeAllowed, [...resize, ';', ...restore].join(' ')]);
      watch.checked = 0;
    }
    return {};
  }

  watchClose(id) {
    const watch = this.watches.get(id);
    this.watches.delete(id);
    if (watch) {
      watch.closed = true;
      watch.stream.kill();
    }
    return {};
  }

  cleanup() {
    prunePromptImages();
    for (const [id, watch] of this.watches) if (watch.closed || Date.now() - watch.seen > ttl) this.watchClose(id);
  }

  close() {
    for (const id of this.watches.keys()) this.watchClose(id);
  }

  async usage(refresh, automatic) {
    const cached = this.refreshedUsage = latestUsage(this.refreshedUsage);
    const now = Date.now();
    if (refresh && this.usageCommand) {
      const due = now >= this.nextUsageRefresh
        && (!cached || now - cached.updated_at * 1_000 >= usageRefreshInterval);
      if (!this.refreshingUsage && (!automatic || due)) {
        this.refreshingUsage = run('python3', [this.usageCommand], { env: this.env, timeout: 23_000, maxBuffer: 200_000 })
          .then(async ({ stdout }) => {
            const snapshot = JSON.parse(stdout);
            if (!validUsage(snapshot)) throw new Error('Codex returned no quota snapshot.');
            const previous = this.refreshedUsage;
            this.refreshedUsage = await saveUsage(previous?.updated_at >= snapshot.updated_at ? previous : snapshot);
          }).then(
            () => { this.usageRefreshFailed = false; this.usageFailureReason = null; },
            (error) => {
              this.usageRefreshFailed = true;
              const detail = String(error?.stderr || '');
              this.usageFailureReason = error?.killed ? 'timeout'
                : error?.code === 'ENOENT' || /can't open file|No such file or directory/i.test(detail) ? 'sampler_unavailable'
                : /No Codex account quota|No valid quota windows/i.test(detail) ? 'no_quota'
                : /timed out/i.test(detail) ? 'timeout'
                : error?.message === 'Codex returned no quota snapshot.' || error instanceof SyntaxError ? 'invalid_response'
                : 'authentication_or_upstream';
            },
          ).finally(() => {
            this.nextUsageRefresh = Date.now() + usageRefreshInterval;
            this.refreshingUsage = null;
          });
      }
      if (this.refreshingUsage) {
        await this.refreshingUsage;
      }
    }
    const latest = this.refreshedUsage = latestUsage(this.refreshedUsage);
    if (!latest) return (this.usageRefreshFailed || !this.usageCommand) ? { refresh_failed: true, failure_reason: this.usageFailureReason || 'sampler_unavailable' } : null;
    const age = Date.now() - latest.updated_at * 1_000;
    const refreshFailed = !this.usageCommand || this.usageRefreshFailed;
    const limits = latest.payload.rate_limits;
    const resetExpired = [limits.primary, limits.secondary, limits.individual_limit].some((window) =>
      Number.isFinite(window?.resets_at) && window.resets_at > 0 && Date.now() > (window.resets_at + 60) * 1_000);
    const stale = refreshFailed || resetExpired || age > usageMaxAge * 1_000;
    return { ...latest, stale, ...(resetExpired ? { reset_expired: true } : {}), ...(refreshFailed ? { refresh_failed: true, failure_reason: this.usageFailureReason || 'sampler_unavailable' } : {}) };
  }

  request(method, args) {
    switch (method) {
      case 'completion-candidates': return this.completionCandidates(args);
      case 'completion-summary': return this.completionSummary(args);
      case 'catalog': return this.catalog(args.fresh === true, Array.isArray(args.hidden) ? args.hidden : []);
      case 'seed-pinned-agent-order': return this.seedPinnedAgentOrder(args.order);
      case 'move-pinned-agent': return this.movePinnedAgent(args);
      case 'pin': return this.pin(args);
      case 'acknowledge-done': return this.acknowledgeDone(args);
      case 'close-target': return this.closeTarget(args);
      case 'rename-agent': return this.renameAgent(args);
      case 'sidebar-sort': return this.setSort(args.sort);
      case 'launch-options': return this.launchOptions(args);
      case 'direction-executor-defaults': return this.directionExecutorDefaults(args);
      case 'executor-selection': return this.executorSelection(args);
      case 'kanban-call': return this.kanbanCall(args);
      case 'launch': return this.launch(args);
      case 'add-subdirection': return this.addSubdirection(args);
      case 'move-agent': return this.moveAgent(args);
      case 'move-agent-with-handoff': return this.moveAgent(args, true);
      case 'executor-handoff-source': return this.executorHandoffSource(args);
      case 'executor-handoff-target': return this.executorHandoffTarget(args);
      case 'history': return args.archivedKind
        ? this.archivedTranscript(args.thread, args.before, args.archivedKind, args.includeSkills === true)
        : this.transcript(args.agent, args.before, args.thread, args.includeSkills === true);
      case 'chat-queue': return this.chatQueue(args);
      case 'answer-chat-question': return this.answerTraeQuestion(args);
      case 'kanban': return this.kanban(args);
      case 'tasks': return this.tasks();
      case 'task-create': return this.createTask(args);
      case 'task-sort': return this.setTaskSort(args);
      case 'task-pin': return this.setTaskPin(args);
      case 'task-pin-move': return this.moveTaskPin(args);
      case 'task-delete': return this.deleteTask(args);
      case 'update-task-confirmation': return this.updateTaskConfirmation(args);
      case 'confirmations': return this.confirmations(args, false);
      case 'resolve-confirmation': return this.confirmations(args, true);
      case 'history-image': return this.transcriptImage(args);
      case 'history-tool-result': return this.transcriptToolResult(args);
      case 'history-skill': return this.transcriptSkill(args);
      case 'file-preview': return this.previewFile(args);
      case 'file-download': return this.previewFile({ ...args, download: { offset: args.offset, version: args.version } });
      case 'favorite-file-resolve': return this.resolveFavoriteFile(args);
      case 'favorite-file-preview':
      case 'favorite-file-download': {
        const { path, htmlImage, archiveEntry, archiveVersion, offset, version } = args;
        if (!validAbsolutePreviewPath(path)) throw new Failure(400, 'Invalid file path.');
        const options = method === 'favorite-file-download'
          ? { download: { offset, version } } : { htmlImage, archiveEntry, archiveVersion };
        return readWorkspaceFile(path, '/', { ...options, allowOutsideWorkspace: true });
      }
      case 'prompt': return this.sendPrompt(args.agent, args.thread, args.text, args.pane, args.requestId, args.settings);
      case 'prompt-with-images': return this.sendPrompt(args.agent, args.thread, args.text, args.pane, args.requestId, args.settings, args.images);
      case 'queue-prompt': {
        if (!hasThread(args.queueTurnId)) throw new Failure(400, 'Invalid TraeX queue request.');
        return this.sendPrompt(args.agent, args.thread, args.text, args.pane, args.requestId, args.settings, args.images, args.queueTurnId);
      }
      case 'interrupt': return this.interrupt(args);
      case 'chat-settings': return this.settings(args);
      case 'change-chat-settings': return this.changeSettings(args);
      case 'change-chat-speed': return this.changeSpeed(args);
      case 'chat-capabilities': return this.capabilities(args);
      case 'change-chat-permission': return this.changePermission(args);
      case 'slash-command': return this.slashCommand(args);
      case 'exit-terminal-mode': return this.exitTerminalMode(args);
      case 'create': return this.create(args.split, args.session, args.anchor);
      case 'sidebar-shell': return this.sidebarShell(args);
      case 'create-session': return this.createSession(args.name);
      case 'open': return this.watchOpen(args.pane, args.sidePanel === true, args.exclusive === true);
      case 'read': return this.watchRead(args.watch, args.after);
      case 'input': {
        const submit = args.submit === true && typeof args.data === 'string' && args.data.endsWith('\r');
        const data = submit ? args.data.slice(0, -1) : args.data;
        return this.watchInput(args.watch, data, { bracketed: args.bracketed === true, submit,
          literal: args.literal === true, binary: args.binary === true });
      }
      case 'resize': return this.watchResize(args.watch, args.cols, args.rows);
      case 'scroll': return this.watchScroll(args.watch, args.direction, args.steps, args.x, args.y);
      case 'close': return this.watchClose(args.watch);
      case 'usage': return args.provider ? this.providerUsage.read(args.provider, args.refresh, this.env) : this.usage(args.refresh, args.automatic);
      default: throw unsupportedNodeOperation();
    }
  }

  async transcriptImage({ agent, thread, message, index, archivedKind }) {
    if (archivedKind) {
      const source = await this.archivedSource(thread, archivedKind);
      const adapter = conversationAdapter(archivedKind)?.session;
      if (adapter?.image) return adapter.image(source, Number(message), Number(index));
      return this.history.image(thread, Number(message), Number(index), source.filename, source.format, source.binding);
    }
    const entry = (await this.catalog(true)).agents.find((item) => item.id === agent && item.chat && matchesThread(item, thread));
    if (!thread || !entry?.thread) throw new Failure(404, 'Image is unavailable.');
    const source = this.agentHistories.get(entry);
    const history = conversationAdapter(entry.kind)?.session;
    if (source && history?.image) return history.image(source, Number(message), Number(index));
    if (['trae', 'trae-canonical'].includes(source?.format)) {
      await this.history.bindFirstImagePrompt(promptImageKey(entry), entry.thread, source.filename, source.binding).catch(() => {});
    }
    return this.history.image(entry.thread, Number(message), Number(index), source?.filename, source?.format, source?.binding);
  }

  async transcriptToolResult({ agent, thread, call, result, archivedKind }) {
    if (archivedKind) {
      const source = await this.archivedSource(thread, archivedKind);
      return this.history.toolResult(thread, Number(call), Number(result), source.filename, source.format, source.binding);
    }
    const entry = (await this.catalog(true)).agents.find((item) => item.id === agent && item.chat && matchesThread(item, thread));
    const source = this.agentHistories.get(entry);
    if (!thread || !entry?.thread) throw new Failure(404, 'Tool result is unavailable.');
    return this.history.toolResult(entry.thread, Number(call), Number(result), source?.filename, source?.format, source?.binding);
  }

  async transcriptSkill({ agent, thread, message, index, archivedKind }) {
    if (!hasThread(thread)) throw new Failure(404, 'Recorded skill is unavailable.');
    if (archivedKind === 'codex') {
      const source = await this.archivedSource(thread, archivedKind);
      return this.history.skill(thread, Number(message), Number(index), source.filename);
    }
    if (archivedKind) throw new Failure(404, 'Recorded skill is unavailable.');
    const entry = (await this.catalog(true)).agents.find((item) =>
      item.id === agent && item.chat && item.kind === 'codex' && matchesThread(item, thread));
    if (!entry?.thread) throw new Failure(404, 'Recorded skill is unavailable.');
    return this.history.skill(entry.thread, Number(message), Number(index), this.agentHistories.get(entry)?.filename);
  }
}
