import { orderWindows } from './window-order.mjs';
import { placePin } from './public/pin-order.js';
import { AgentOperations } from './agent-operations.mjs';
import { readModelRoute } from './model-route.mjs';
import { folderForGoal } from './agent-topics.mjs';
import { CliLifecycle } from './cli-lifecycle.mjs';
import { pickerCard, readPicker } from './cli-actions.mjs';
import { PromptJournal, accepted, codexSteeringReady, queueReceipt, steer, steeringSocket } from './protocol/runtime.mjs';
import { Osc7501Parser } from './protocol/osc7501.mjs';
import { Queries } from './queries.mjs';
import { observeCatalogProcesses } from './process-identity.mjs';
import { ProviderUsage } from './usage-providers.mjs';
import { DirectionMemberKind, LaunchRole, directionMemberKind, isDirectionOwner } from './public/agent-roles.js';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { mkdir, open, readFile, readlink, rmdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sessionControl } from './local-agent-session.mjs';
import { antigravityImmediateKey, antigravityRunningComposer, antigravityIdleLines, antigravityManagedLaunch, antigravityQueueCheckpoint, antigravityReviewEnded, antigravitySelectionStyle,
  matchesAntigravityInvocation, observeQueuedAntigravityInput, readAntigravitySidecar, readAntigravityTurn,
  readAntigravityQuestionState } from './antigravity-session.mjs';
import { antigravityQuestionAnswer, antigravityQuestionGuard, antigravityQuestionReview, changedAntigravityQuestion,
  observedAntigravityQuestionAnswer, readAntigravityQuestionScreen, unconfirmedAntigravityQuestion } from './antigravity-question.mjs';
import { claimAntigravityQuestionAttempt, readAntigravityQuestionAttempt } from './antigravity-question-attempt.mjs';
import { withAntigravityInput } from './antigravity-native-terminal.mjs';
import { AntigravityQueue } from './antigravity-queue.mjs';
import { archivedPiSource } from './pi-session.mjs';
import { archivedAcpSource } from './acp-workbench-session.mjs';
import { archiveOpenCodeBinding, archivedOpenCodeSource, openCodeSessionId } from './opencode-session.mjs';
import { readWorkspaceFile, validAbsolutePreviewPath, validRelativePreviewPath } from './file-preview.mjs';
import { completionSummary } from './completion-summary.mjs';
import { History, activeTraeRollouts, archivedTraeSource, hasThread, processEnvironment, sameProcess, sameProcessFingerprint } from './history.mjs';
import { readTraeCanonical } from './trae-history.mjs';
import { enqueueTraePrompt, readCodexProcessQueue, readTraeQueue } from './trae-queue.mjs';
import { pendingTraeQuestion, readTraeQuestionScreen, submitTraeSelections, traeQuestionAnswers,
  traeQuestionFailure, traeQuestionFrame, traeQuestionPrompt, traeQuestionReceipt } from './trae-question.mjs';
import { loadLaunchCatalog, modelCatalogCache, modelLoadMaxAge, readAntigravityConversationModels,
  readClaudeConversationModels, readTraeConversationModels } from './launch-adapters.mjs';
import { legacyLaunchFallback, nativeLaunchProfile, validOwnerDefaultsRevision, validMachineDefaultsUpdate } from './launch-options.mjs';
import { CoreCapabilities, coreSnapshot, unknownCoreCommand, unsupportedNodeOperation } from './node-compat.mjs';
import { conversationAdapter, terminalCommandDraft, terminalSlash } from './conversation-adapters.mjs';
import { codexControlSocket, readCodexGoal, readCodexQueue } from './codex-control.mjs';
import { codexDialog, codexDialogMatchesCommand } from './codex-dialog.mjs';
import { CodexUpdates } from './codex-update.mjs';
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
  '@workbench_sidebar_shell_for', '@workbench_direction_rename_revision', '@workbench_agent_folder', '@workbench_initial_folder', '@handoff_web', 'window_name',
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
const sidebarStates = ['blocked', 'done', 'working', 'background', 'idle'];
const readyStates = ['idle', 'done', 'background'];
const promptStates = [...readyStates, 'working'];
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

function validatePromptText(text, images) {
  if (typeof text !== 'string' || (!text.trim() && !images.length) || Buffer.byteLength(text) > 16_384
      || /[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/.test(text)) {
    throw new Failure(400, 'Enter a text message under 16 KB.');
  }
}

function antigravityOwnsPane(pane, identity) {
  return Number(pane.key?.split('.').at(-1)) === identity?.pid;
}

// A restored AGY can be the foreground job of the original pane shell.
// Require the managed session, direct parent, controlling TTY and live
// foreground process group. Recheck the command at the tmux write as well.
async function ownsAntigravityInput(pane, identity, source) {
  if (antigravityOwnsPane(pane, identity)) return true;
  if (!source?.nativeManaged || !identity?.pid || process.platform !== 'linux') return false;
  const owner = Number(pane.key?.split('.').at(-1));
  if (!Number.isSafeInteger(owner) || owner < 1) return false;
  const fields = async (pid) => {
    const text = await readFile('/proc/' + pid + '/stat', 'utf8');
    return text.slice(text.lastIndexOf(')') + 1).trim().split(/\s+/);
  };
  try {
    const [child, parent] = await Promise.all([fields(identity.pid), fields(owner)]);
    return Number(child[1]) === owner && Number(child[2]) === identity.pid && child[2] === child[5]
      && child[4] !== '0' && child[4] === parent[4] && parent[5] === child[5] && await sameProcess(identity);
  } catch { return false; }
}

function unverifiedAntigravityQueueInput() {
  return new Failure(409, 'Workbench could not verify the Antigravity input state.', 'agy_queued_input_unverified');
}

function antigravityInputLocation(pane, screen, unattended, cursorVisible = 1, bracketed = 1) {
  const [server, started, , owner] = pane.key.split('.');
  const fields = '#{session_id}.#{window_id}.#{pid}.#{start_time}.#{pane_id}.#{pane_pid}'
    + '.#{cursor_x}.#{cursor_y}.#{pane_width}.#{bracket_paste_flag}.#{cursor_flag}.#{pane_in_mode}.#{pane_dead}'
    + (unattended ? '.#{window_active_clients}' : '');
  const expected = [pane.session, pane.window, server, started, pane.pane, owner, screen.x, screen.cursor,
    screen.cols, bracketed, cursorVisible, 0, 0, ...(unattended ? [0] : [])].join('.');
  const location = '#{==:' + fields + ',' + expected + '}';
  return unattended && pane.agyChild ? '#{&&:' + location + ',#{m/r:^agy([.]real)?$,#{pane_current_command}}}' : location;
}

function antigravityInputGuard(pane, screen, unattended, lines = unattended && antigravityIdleLines(screen)) {
  const location = antigravityInputLocation(pane, screen, unattended);
  if (!unattended) return location;
  if (!lines) return '0';
  const { input, footer, hint } = lines;
  // Only native placeholders or their known clipped forms reach this point.
  // The cursor probe separately verifies that the hint is absent from the editor buffer.
  const pattern = hint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const composer = `#{==:#{C/r:^>[[:space:]]*${pattern}[[:space:]]*$},${input}}`;
  const expectedFooter = lines.running ? '[Ee]sc to (cancel|interrupt)' : '[?] for shortcuts';
  const idle = `#{==:#{C/r:^${expectedFooter}([[:space:]]|$)},${footer}}`;
  const base = `#{&&:${location},#{&&:${composer},${idle}}}`;
  if (!lines.attached) return base;
  const receipt = `#{==:#{C/r:^[[:space:]]*▸ 📎 ${lines.attached} media attached},${input - 2}}`;
  return `#{&&:${base},${receipt}}`;
}

const traeQueueVersions = new Set(['0.211.1', '0.221.0']);
const traeQueueUnavailable = () => new Failure(409, 'TraeX cannot queue this draft now. Wait for the turn to finish or check the terminal.', 'trae_queue_unavailable');
const traeComposerCanStop = (composer) => composer === 'empty' || composer === 'placeholder';

function paneFrom(line, includeDead = false) {
  const [pane, session, window, processId, serverId, startTime, cols, rows, x, y, dead, tag, mode, role,
    windowIndex, paneIndex, direction, expert, subdirectionOwner, subowner, complete, parent, teamRole, team, linked, toolFor,
    directionHostOwner, paneMode, launchState, sidebarShellFor, renameRevision, folder, initialFolder, ...windowName] = line.split('|');
  if (!/^%\d+$/.test(pane) || !/^\$\d+$/.test(session) || !/^@\d+$/.test(window)
      || (!includeDead && dead === '1')) return null;
  const handoff = windowName[0]?.match(/^([a-f0-9-]{36}):(codex|traex|agy|claude)-machine:(requested|starting|awaiting|countdown|committing|blocked|failed):(\d+):(%\d+)?$/);
  if (handoff || windowName[0] === '') windowName.shift();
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
    ...(handoff && { handoff: { marker: handoff[0], profile: handoff[2] + '-machine',
      phase: handoff[3], time: Number(handoff[4]), target: handoff[5] } }),
    ...(folder && { folder }), ...(initialFolder && { initialFolder }),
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

function kanbanCompatibilityFailure(stderr = '') {
  if (stderr.includes('Update Workbench to read this task board with cancelled history.')) {
    return new Failure(409, 'Reload Workbench to read this task board with cancelled history.', 'kanban_cancelled_client');
  }
  if (/unknown variant `cancelled`|invalid value ['"]cancelled['"]/i.test(stderr)) {
    return new Failure(409, 'Update Workbench on the task board host to use Cancelled.', 'kanban_cancelled_unsupported');
  }
}

export class LocalNode {
  watches = new Map();
  queries = new Queries();
  operations = new AgentOperations();
  recentThreads = new WeakMap();
  agentProcesses = new WeakMap();
  terminalCatalog = modelCatalogCache();
  terminalControls = new Set();
  traeStopReceipts = new Map();
  antigravityStopReceipts = new Map();
  agentHistories = new WeakMap();
  agentTraeProfiles = new WeakMap();
  promptReceipts = new Map();
  journal = new PromptJournal(workbenchState);
  coreCapabilities = new CoreCapabilities((args, options) => this.coreCommand(args, options), this.queries);
  providerUsage = new ProviderUsage();
  refreshingUsage = null;
  refreshedUsage = null;
  usageRefreshFailed = false;
  usageFailureReason = null;
  nextUsageRefresh = 0;
  history = new History();
  codexUpdates = new CodexUpdates();
  cliLifecycle = new CliLifecycle(this);

  constructor({ socket, core, usage, observeSnapshot = false, sharedTasks = false }) {
    this.socket = socket || process.env.TMUX_AGENT_WORKBENCH_TMUX_SOCKET || process.env.TMUX?.split(',')[0];
    this.core = core || 'tmux-agent-workbench';
    const socketId = createHash('sha256').update(this.socket || '').digest('hex').slice(0, 16);
    this.stateKey = socketId;
    this.taskBoardDirectory = join(workbenchState, 'kanban');
    this.historySourcesPath = join(workbenchState, 'direction-history-' + socketId + '.json');
    this.traeQueueReceipts = join(workbenchState, 'trae-queue-receipts');
    if (process.platform === 'linux') this.antigravityQueue = new AntigravityQueue(
      join(workbenchState, 'agy-message-queue-' + socketId), (...args) =>
        this.operations.run('deliver-queued', args[0], () => this.advanceAntigravityQueue(...args)));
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

  async coreCommand(args, { useTmux = true, optionalTmux = false, input, timeout = 8000, cancelledAware = false } = {}) {
    const socket = useTmux && await this.socketPath().catch((error) => {
      if (!optionalTmux) throw error;
    });
    const env = {
      ...this.env,
      ...(socket && { TMUX_AGENT_WORKBENCH_TMUX_SOCKET: socket }),
      TMUX_AGENT_WORKBENCH_WEB_DIR: fileURLToPath(new URL('.', import.meta.url)),
      TMUX_AGENT_WORKBENCH_NODE: process.execPath,
    };
    if (cancelledAware) env.TMUX_AGENT_WORKBENCH_KANBAN_SCHEMA = '2';
    else delete env.TMUX_AGENT_WORKBENCH_KANBAN_SCHEMA;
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
      const compatibility = kanbanCompatibilityFailure(reason);
      if (compatibility) throw compatibility;
      if (input.mode === 'set-status' && reason?.includes('current revision')) {
        throw new Failure(409, 'The task changed. Refresh and try again.');
      }
      if (input.mode === 'transfer-executor' && reason === 'the task or Executor changed; refresh and try again') {
        throw new Failure(409, 'The task or Executor changed. Refresh the list and try again.');
      }
      throw new Failure(reason ? 400 : 502, reason || 'Could not complete the shared task operation.');
    } finally {
      if (input.mode === 'answer-confirmation') this.queries.invalidate('confirmations');
    }
  }

  snapshot(fresh = false, hidden = [], sidebar = true) {
    const args = ['snapshot', '--json'];
    if (this.observeSnapshot) args.push('--observe');
    if (!sidebar) return this.coreCommand(args).then((stdout) => coreSnapshot(stdout));
    const states = sidebarStates.filter((state) => hidden.includes(state));
    const key = states.join(',');
    if (fresh) this.queries.invalidate('sidebarSnapshot', key);
    return this.queries.read('sidebarSnapshot', key, () => this.coreCapabilities.snapshot(args, states));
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
    return this.queries.read('handoff', '', () => this.kanbanCall({ mode: 'handoff-capabilities' })).catch(() => ({}));
  }

  async supportsExecutorHandoff() {
    return (await this.executorHandoffCapabilities()).version === 1;
  }

  confirmationCounts() {
    return this.queries.read('confirmations', '', () =>
      this.coreCommand(['web-confirmations', 'counts']).then(JSON.parse)).catch(() => null);
  }

  supportsConfirmationSkip() {
    return this.coreCapabilities.supports(['web-confirmations', 'skip'], { useTmux: false });
  }

  supportsGroupClose() {
    return this.coreCapabilities.supports(['close-group'], { useTmux: false });
  }

  // History, queue and settings poll together. Share only the outstanding
  // inventory read, never a completed result or a write check. The ordinary
  // Core snapshot excludes the asynchronously built sidebar.
  async chatInventory(id) {
    const { snapshot, panes, projections } = await this.queries.read('inventory', '', () =>
      Promise.allSettled([this.snapshot(true, [], false), this.panes(true)])
        .then(([snapshot, panes]) => ({ snapshot: snapshot.value, panes: panes.value, projections: new Map() })));
    const agent = snapshot?.agents?.find((item) => item.instance_id === id);
    if (!agent?.target?.pane_id || agent.stale || agent.exited || !panes) return {};
    // Share discovery for this agent within the read. Each caller owns its
    // pane records, and another agent or the full catalog has a distinct key.
    if (!projections.has(id)) projections.set(id, { agents: [agent] });
    const inventory = panes.filter((pane) => pane.pane === agent.target.pane_id).map((pane) => ({ ...pane }));
    return { data: projections.get(id), inventory };
  }

  async workspaceInventory(fresh, hidden) {
    const [snapshot, panes, ...capabilities] = await Promise.allSettled([
      this.queries.measure('snapshotCore', () => this.snapshot(fresh, hidden)),
      this.queries.measure('snapshotPanes', () => this.panes(true)),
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
    return { data: snapshot.value, inventory: panes.value ?? [], panesAvailable: panes.status === 'fulfilled', capabilities };
  }

  async catalog(fresh = false, hidden = [], chatId, { layoutOnly = false, targetAgent } = {}) {
    const stage = layoutOnly ? 'layout' : targetAgent !== undefined ? 'chatCheck' : chatId !== undefined ? 'chatRead' : 'snapshotTotal';
    const load = () => this.projectCatalog(fresh, hidden, chatId, layoutOnly, targetAgent);
    // Only a workspace read shares the mapping between process clocks.
    // Writes and individual chat checks always start independently.
    return this.queries.measure(stage, () => stage === 'snapshotTotal' ? observeCatalogProcesses(load, this.queries) : load());
  }

  async projectCatalog(fresh, hidden, chatId, layoutOnly, targetAgent) {
    const chatOnly = chatId !== undefined;
    const { data: snapshot, inventory, panesAvailable, capabilities = [] } = chatOnly
      ? await this.chatInventory(chatId) : await this.queries.measure('snapshotInventory', () => this.workspaceInventory(fresh, hidden));
    // A write still gets a fresh full inventory for pane and window checks.
    // Its adapter projection must never populate the full snapshot's thread map.
    const data = targetAgent === undefined || !snapshot ? snapshot : { ...snapshot };
    if (chatOnly && !data) return { agents: [] };
    const [palette, subdirections, agentMove, confirmations, confirmationSkip, groupClose,
      executorHandoff, hostedSubdirections, renameAgent] = capabilities;
    const renameSupport = renameAgent?.value ?? null;
    const confirmationCounts = confirmations?.value ?? null;
    const live = inventory.filter((pane) => !pane.dead);
    const liveSessions = new Set(live.map((pane) => pane.session));
    const raw = live.filter((pane) => pane.key);
    const retained = new Map();
    for (const { session, dead, key } of inventory) {
      if (dead && (key || !retained.has(session))) retained.set(session, key);
    }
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
    const movable = agentMove?.value;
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
      if (targetAgent !== undefined && agent.instance_id !== targetAgent) continue;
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
      const title = manualTitle || (target.folder && target.windowName) || (expert ? agent.target.session_name : agent.label || agent.target.window_name || agent.kind);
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
        ...(agent.background_tasks > 0 && { backgroundTasks: agent.background_tasks }),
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
        ...(adapter && { chatFeatures: { ...adapter.features, ...(adapter.lifecycle && { cliLifecycle: true }) } }),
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
    if (!layoutOnly && (threadCandidates.length || recoveryCandidates.length || traeCandidates.length || claudeCandidates.length || sessionCandidates.length)) {
      let task = this.recentThreads.get(data);
      if (!task) {
        const profiles = this.readTraeProfiles(traeCandidates);
        task = this.queries.measure('adapterDiscovery', () => Promise.all([
          this.queries.measure('codexThreads', () => this.history.activeThreads(threadCandidates)).catch(() => new Map()),
          this.queries.measure('traeThreads', () => profiles.then((profiles) => activeTraeRollouts(traeCandidates, { profiles, env: this.env,
            writerLockHeld: (path, info) => this.traeWriterLockHeld(path, info) }))).catch(() => new Map()),
          claudeCandidates.length ? this.history.activeClaudeTranscripts(claudeCandidates, this.env).catch(() => new Map()) : new Map(),
          this.queries.measure('sessionDiscovery', () => Promise.all(sessionCandidates.map(async ([agent, session]) => {
            const source = await session.discover(agent, this.env, { socket: this.socket }).catch(() => null);
            return [agent.instance_id, source];
          }))).then((sessions) => new Map(sessions)),
          profiles,
          this.queries.measure('codexRecovery', () => Promise.all(recoveryCandidates.map(async (agent) => {
            const source = await this.history.recoveredCodexSource(agent.verified_session_id, agent.process, this.env)
              .catch(() => null);
            return [agent.instance_id, source];
          }))).then((sources) => new Map(sources)),
        ]));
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
    if (!layoutOnly) await this.queries.measure('adapterStatus', () => Promise.all(agents.map(async (agent) => {
      const session = conversationAdapter(agent.kind)?.session;
      const source = this.agentHistories.get(agent);
      if ((source?.socket || source?.nativeManaged) && source.id === agent.thread) {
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
      if (this.antigravityQueueSource(agent)) {
        agent.chatFeatures = { ...agent.chatFeatures, queue: true, queueWhenIdle: true, queueFenced: true, queueSteering: Boolean(source.nativeManaged),
          nativeSteering: Boolean(source.nativeManaged && this.journal.available()),
          queueImages: true, queueNeedsOwner: !await ownsAntigravityInput(agent.pane, this.agentProcesses.get(agent), source) };
      }
      if (source?.format === 'antigravity' && source.nativeManaged && !agent.blockedReason) {
        const live = await readAntigravitySidecar({ kind: agent.kind, process: this.agentProcesses.get(agent),
          target: { pane_id: agent.pane.pane } }, this.env);
        if (live?.managed && !live.resumeMismatch && !live.resumePermissionPending && live.status.approvalPending
            && (live.workbenchId ?? live.id) === agent.thread) {
          agent.state = 'blocked';
          agent.blockedReason = 'agy_terminal_approval';
        } else if (agent.state === 'working' && live?.managed && live.idle && live.status.inputReady !== false
            && !live.resumeMismatch && !live.resumePermissionPending && !agent.stale && !agent.exited
            && (live.workbenchId ?? live.id) === agent.thread && !agent.pane.inMode) {
          // A background pane's last screen sample can predate the end of
          // the turn. Resolve only conflicting observations, without polling.
          // Submission still revalidates the live process and editor.
          const screen = await this.agentScreen(agent.pane).catch(() => null);
          if (screen?.bracketed && screen.cursorVisible === true && antigravityIdleLines(screen)) agent.state = 'idle';
        }
      }
      if (session?.required && !source) agent.chat = false;
    })));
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
    if (chatOnly || targetAgent !== undefined) return { agents };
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
    const pinnedAgents = (await Promise.all((sidebar?.pinnedAgents || []).map(async (card) => {
      const agent = agents.find((entry) => entry.id === card.agent);
      const pane = agent?.pane || byLocation.get(card.session + '/' + card.pane)
        || raw.find((target) => target.session === card.session && target.window === card.window);
      const session = sessions.find(({ id }) => id === card.session)?.title;
      // Older cores include synthetic Inbox/Retrospective pins without an order key.
      if (['Inbox', 'Retrospective'].includes(session) && isDirectionOwner(agent) && !card.orderKey && !card.assistant
          && (await this.tmux(['show-option', '-wqv', '-t', pane.window, '@agent_focus']).catch(() => '')).trim() !== '1') return null;
      return {
        id: agent?.id || card.window, title: agent?.title || card.title, pane,
        ...(pane && card.orderKey && { pinOrderKey: card.orderKey }),
        ...(agent?.worker && { worker: agent.worker }),
        ...(agent?.directionMemberKind && { directionMemberKind: agent.directionMemberKind }),
        ...(agent?.backgroundTasks && { backgroundTasks: agent.backgroundTasks }),
        state: (agent && (agent.backgroundTasks || isDirectionOwner(agent) || agent.blockedReason || agent.conversation)) ? agent.state : card.state,
        ...(agent?.blockedReason && { blockedReason: agent.blockedReason }),
        kind: agent?.kind || 'shell', session,
        structured: agent?.structured, chat: agent?.chat, conversation: agent?.conversation, canClose: agent?.canClose, thread: agent?.thread,
        ...(agent?.chatFeatures && { chatFeatures: agent.chatFeatures }),
        assistant: card.assistant, completion: agent?.completion,
        expert: agent?.expert, canMove: agent?.canMove,
        canRename: agent?.canRename, manualTitle: agent?.manualTitle,
        confirmationThread: agent?.confirmationThread, confirmationCount: agent?.confirmationCount,
        ...(agent?.taskThread && { taskThread: agent.taskThread }),
        direction: agent?.direction,
      };
    }))).filter(Boolean);
    const terminals = agents.filter(({ pane }) => !pane.owned)
      .map((agent) => ({ pane: agent.pane, title: agent.title, session: agent.session, kind: agent.kind }));
    terminals.push(...raw.filter(({ owned }) => owned).map((pane) => ({ pane, title: 'Shell ' + pane.pane, kind: 'shell' })));
    const catalog = {
      agents, sessions, terminals,
      pinnedAgents,
      ...(typeof sidebar?.sharedPinOrder === 'boolean' && { sharedPinOrder: sidebar.sharedPinOrder }),
      snapshotAvailable: Boolean(data) && panesAvailable,
      agentRename: renameSupport,
      imagePrompts: true, agentSessionCreation: true, agentGoalCreation: true, terminalSessionCreation: true, chatSpeed: true, chatQueue: true,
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
    // A missing display response isn't proof of replacement. Re-read only
    // before input, and require the original server, pane, PID and location.
    if (!current && location === target.pane && !sidePanel && !restoreModes) {
      current = (await this.panes()).find((p) => p.key === target.key && p.pane === target.pane
        && p.session === target.session && p.window === target.window);
    }
    if (!current) throw new Failure(409, 'Could not verify the terminal. Check the conversation before retrying.', 'pane_unavailable');
    if (current.key !== target.key || current.sidebar) throw new Failure(409, 'Pane identity changed. Reopen it.', 'pane_changed');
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
      this.queries.invalidate('sidebarSnapshot');
    }
    return {};
  }

  async executorCloseCandidates(since, forceThread) {
    return JSON.parse(await this.coreCommand(['web-executor-close-candidates', '--since', String(since),
      ...(forceThread ? ['--force-thread', forceThread] : [])]));
  }

  async recoverExecutorClose() {
    await this.coreCommand(['web-executor-auto-close', '--recover']);
  }

  async #executorCloseCommand(request, inspect = false) {
    if (this.terminalControls.has(request.key) || [...this.watches.values()].some((watch) => watch.pane.key === request.key)) {
      throw new Failure(409, 'The Executor terminal is being viewed or has input control.');
    }
    if (!inspect) this.terminalControls.add(request.key);
    try {
      return JSON.parse(await this.coreCommand(['web-executor-auto-close'], {
        input: JSON.stringify(inspect ? { ...request, manual: true, inspectForce: true } : request), timeout: 14_000,
      }));
    } catch (error) {
      const reason = error.stderr?.trim().replace(/^tmux-agent-workbench(?:-core)?: /, '');
      if (!error.killed && typeof error.code === 'number' && reason) {
        if (inspect && reason.includes('unknown field `inspectForce`')) return {};
        const message = reason.split('\n')[0].slice(0, 220);
        const code = message.startsWith('Another process is outside the verified Executor') ? 'executor_force_other_processes'
          : message === 'Codex still has queued work.' ? 'executor_force_queued'
          : message.startsWith('The Executor still has a live sub-Agent.') ? 'executor_force_subagent' : undefined;
        throw new Failure(409, message, code);
      }
      if (inspect) throw new Failure(503, 'Workbench could not inspect the Executor processes.');
      throw new Failure(503, 'The close reply was lost. Workbench will verify the original pane before updating history.', 'executor_close_uncertain');
    } finally {
      if (!inspect) {
        this.terminalControls.delete(request.key);
        this.queries.invalidate('sidebarSnapshot');
      }
    }
  }

  reviewExecutorForce(request) {
    return this.#executorCloseCommand(request, true);
  }

  autoCloseExecutor(request) {
    return this.operations.run('auto-close', { pane: request.key }, () => this.#executorCloseCommand(request));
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
      this.queries.invalidate('sidebarSnapshot');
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
    } finally { this.queries.invalidate('sidebarSnapshot'); }
    return {};
  }

  async pin({ scope, target, pane, pinned }) {
    if (!['agent', 'session'].includes(scope) || typeof pinned !== 'boolean') throw new Failure(400, 'Invalid pin request.');
    const catalog = await this.catalog(true, [], undefined, { layoutOnly: true });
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
    this.queries.invalidate('sidebarSnapshot');
    return {};
  }

  async setSort(sort) {
    if (!['grouped', 'prioritized'].includes(sort)) throw new Failure(400, 'Invalid Sidebar sort.');
    await this.coreCommand(['sidebar-sort', '--sort', sort]);
    this.queries.invalidate('sidebarSnapshot');
    return {};
  }

  async seedPinnedAgentOrder(order) {
    const stored = await this.coreCommand(['sidebar-pin-order', 'seed', '--order', JSON.stringify(order)]);
    this.queries.invalidate('sidebarSnapshot');
    return JSON.parse(stored);
  }

  async orderAgentWindow({ agent, pane, relative, before }) {
    const catalog = await this.catalog(true, [], undefined, { layoutOnly: true });
    const pins = new Set(catalog.pinnedAgents.map((item) => item.pane?.window));
    const invalid = () => new Failure(409, 'The Agent windows changed. Refresh and try again.', 'window_order_changed');
    if (!catalog.snapshotAvailable || catalog.catalogStale || typeof before !== 'boolean') throw invalid();
    const live = catalog.agents.filter((item) => item.pane && !item.exited && !item.stale
      && !item.pane.linked && !item.pane.teamPane && !item.pane.launchPending && !pins.has(item.pane.window));
    const source = live.find((item) => item.id === agent && item.pane.key === pane)?.pane;
    const target = live.find((item) => item.id === relative?.agent && item.pane.key === relative.pane)?.pane;
    if (!source || !target || source.session !== target.session || source.window === target.window) throw invalid();
    const windows = new Map(live.filter((item) => item.pane.session === source.session)
      .map(({ pane }) => [pane.window, pane]));
    const slots = [...windows.values()].sort((a, b) => a.windowIndex - b.windowIndex);
    await orderWindows((args) => this.tmux(args), placePin(slots,
      { source: source.window, target: target.window, before }, (p) => p.window));
    this.queries.invalidate('sidebarSnapshot');
    return {};
  }

  async movePinnedAgent({ active, source, target, before }) {
    await this.coreCommand(['sidebar-pin-order', 'move', '--active', JSON.stringify(active),
      '--source', source, '--target', target, '--before', String(before)]);
    this.queries.invalidate('sidebarSnapshot');
    // Pins span sessions. Mirror their relative order within the moved
    // window's session without moving windows into a different session.
    const { pinnedAgents } = await this.catalog(true, [], undefined, { layoutOnly: true });
    const moved = pinnedAgents.find((pin) => pin.pinOrderKey === source)?.pane;
    if (moved && !moved.linked) {
      const peers = pinnedAgents.filter(({ pane }) => pane?.session === moved.session && !pane.linked);
      await orderWindows((args) => this.tmux(args), peers.map(({ pane }) => pane));
      this.queries.invalidate('sidebarSnapshot');
    }
    return {};
  }

  async peerHandoff({ agent, pane, thread, action, requestId, profile, expected }) {
    const entry = await this.chatAgent(agent, thread, pane);
    if (entry.exited || entry.stale || entry.direction || entry.pane.teamPane
        || (entry.pane.handoff?.marker || '') !== expected) throw new Failure(409, 'The handoff changed. Refresh and retry.');
    const socket = await this.socketPath();
    const cli = fileURLToPath(new URL('../bin/tmux-agent-workbench-cli', import.meta.url));
    try {
      await run(cli, ['agent', 'handoff', '_web', entry.pane.pane, pane, action, requestId, profile, expected],
        { env: { ...this.env, TMUX: socket + ',0,0', TMUX_AGENT_WORKBENCH_TMUX_SOCKET: socket }, timeout: 7000 });
    } catch (error) {
      throw new Failure(409, error.stderr?.trim() || 'Could not update the handoff. Refresh and retry.');
    } finally { this.queries.invalidate('sidebarSnapshot'); }
    return { updated: true };
  }

  async switchAgent(input, commit = false, handoff = false) {
    const { agent, pane: key, provider, requestId, review, profileReview, model } = input;
    const identity = await this.pane(key);
    const target = { agent, key, pane: identity.pane };
    const request = commit ? { action: 'switch', input: { target, provider, requestId, review, profileReview,
      ...(model && { model }),
      ...(handoff && { handoffProtocol: 1 }) } }
      : { action: 'options', target };
    try {
      const result = JSON.parse(await this.coreCommand(['web-switch-agent'], {
        input: JSON.stringify(request), timeout: commit ? 45_000 : 22_000,
      }));
      if (result.paneId || result.setupPaneId) {
        const panes = await this.panes();
        const replacement = panes.find(({ pane }) => pane === (result.paneId || result.setupPaneId));
        if (result.paneKey && replacement?.key !== result.paneKey) {
          throw new Failure(409, 'The new Agent is starting. Refresh the Agent list.');
        }
        return { ...result, pane: replacement };
      }
      return result;
    } catch (error) {
      if (error instanceof Failure) throw error;
      if (unknownCoreCommand(error) || handoff && error.stderr?.includes('unknown field `handoffProtocol`')) {
        throw unsupportedNodeOperation();
      }
      const message = error.stderr?.trim().replace(/^tmux-agent-workbench: /, '');
      throw new Failure(message ? 409 : 502, message || 'Could not verify the switch. Refresh the Agent list.', 'agent_switch_unverified');
    } finally {
      if (commit) this.queries.invalidate('sidebarSnapshot');
    }
  }

  async coreLaunchOptions() {
    return JSON.parse(await this.coreCommand(['web-launch-profiles'], { useTmux: false }));
  }

  async launchOptions({ target }) {
    const options = await this.coreLaunchOptions();
    if (target === 'dispatch-models') {
      const data = await this.dispatchModels();
      const { providers } = await this.launchCatalog(options, 'agent');
      const catalog = new Map(providers.map((p) => [p.id, p]));
      return { ...data, machineCliDefaults: options.machineCliDefaults,
        providers: options.providers.map((p) => catalog.get(p.id) || { ...p, models: [] }) };
    }
    if (target === 'executor-defaults') return { directionExecutorDefaults: options.directionExecutorDefaults,
      agentTeamDispatch: options.agentTeamDispatch, providers: options.providers };
    const { machineCliDefaults, ...catalog } = options;
    if (target === 'machine-defaults') return { machineCliDefaultsProtocol: 1, machineCliDefaults, providers: catalog.providers };
    const result = await this.launchCatalog(catalog, target);
    return target === 'direction' && machineCliDefaults ? { ...result, directionOwnerDefaults: true,
      ownerDefault: machineCliDefaults.owner || { error: machineCliDefaults.error } } : result;
  }

  async dispatchModels(update) {
    try {
      const args = update ? ['--update', JSON.stringify(update)] : [];
      return JSON.parse(await this.coreCommand(['dispatch-models', ...args], { useTmux: false, timeout: 15000 }));
    } catch (error) {
      if (unknownCoreCommand(error)) throw new Failure(409, 'Update Workbench Core on this machine.');
      throw new Failure(409, error.stderr?.trim() || 'Could not access dispatch models.');
    }
  }

  async setMachineCliDefault({ role, revision, cli, mode }) {
    if (!validMachineDefaultsUpdate({ role, revision, cli, mode })) throw new Failure(400, 'Invalid machine CLI default.');
    const args = role === 'permission' ? ['agent-permission', '--mode=' + mode]
      : role === 'cli-permission' ? ['agent-permission', '--cli=' + cli, mode === 'inherit' ? '--inherit' : '--mode=' + mode]
      : ['direction-cli-defaults', role, ...(cli === null ? ['clear'] : ['set', '--cli=' + cli])];
    try {
      return JSON.parse(await this.coreCommand([...args, '--revision=' + revision]));
    } catch (error) {
      if (unknownCoreCommand(error)) throw new Failure(409, 'Update the Workbench Connector and Core on this machine.');
      const reason = error.stderr?.trim().replace(/^tmux-agent-workbench: /, '');
      throw new Failure(409, reason || 'Could not save this machine’s CLI default.');
    }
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

  async launch({ session, pane, newSession, goal, role, profile, requestId, scene, ownerDefaultsRevision }) {
    if (goal !== undefined && (role !== LaunchRole.Direction || typeof goal !== 'string'
        || !goal.trim() || goal.length > 16_384 || goal.includes('\0'))) throw new Failure(400, 'Enter a valid Agent goal.');
    if (ownerDefaultsRevision !== undefined && (role !== LaunchRole.Direction || profile !== undefined
        || !validOwnerDefaultsRevision(ownerDefaultsRevision))) throw new Failure(400, 'Invalid Owner default revision.');
    const options = ownerDefaultsRevision !== undefined ? ['--owner-defaults-revision=' + ownerDefaultsRevision]
      : await this.launchProfile(profile, role === undefined ? 'agent' : role === LaunchRole.Executor ? 'executor' : 'managed',
        role === LaunchRole.Executor);
    if (scene !== undefined && (role !== LaunchRole.Executor || !validDispatchScene(scene))) {
      throw new Failure(400, 'Choose a valid Executor scene.');
    }
    if (role === LaunchRole.Direction) {
      if (session !== undefined || pane !== undefined) throw new Failure(400, 'Choose an existing tmux Session or create a new one.');
      return this.launchDirection(['create', '--name', newSessionName(newSession), ...options,
        ...(goal ? ['--goal-stdin', '--folder', folderForGoal(goal)] : [])], undefined, goal?.trim());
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

  async launchDirection(args, session, input) {
    let result;
    try {
      result = JSON.parse(await this.coreCommand(['direction', ...args], { timeout: 95_000, input }));
    } catch (error) {
      if (/duplicate session:/m.test(error.stderr || '')) throw new Failure(409, 'A tmux Session with that name already exists.');
      const reason = error.stderr?.trim().replace(/^tmux-agent-workbench: /, '');
      if (reason?.includes("machine's Owner default changed")) throw new Failure(409, reason);
      throw new Failure(502, reason || 'Could not start the Agent. Check the machine before trying again.');
    } finally {
      this.queries.invalidate('sidebarSnapshot');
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
      this.queries.invalidate('sidebarSnapshot');
    }
  }

  async moveAgentFolder({ agent, pane, source, folder }) {
    const target = await this.pane(pane);
    if (target.session !== source || target.linked || target.teamPane || target.launchPending) {
      throw new Failure(409, 'Refresh the list and choose an independent Agent window.');
    }
    try {
      return JSON.parse(await this.coreCommand(['direction', 'move-to-folder', '--pane', target.pane,
        '--key', pane, '--agent', agent, '--source', source, '--folder', folder]));
    } catch (error) {
      throw new Failure(409, error.stderr?.trim() || 'Could not move the Agent. Refresh and try again.');
    } finally {
      this.queries.invalidate('sidebarSnapshot');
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
      this.queries.invalidate('sidebarSnapshot');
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
      this.queries.invalidate('sidebarSnapshot');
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
      this.queries.invalidate('sidebarSnapshot');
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
        if (kind === 'pi') {
          const source = archivedPiSource(indexed.source, thread);
          if (!source) throw new Failure(404, 'Archived history is unavailable.');
          return source;
        }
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

  async transcript(agentId, before, thread, includeSkills, receiptId) {
    const entry = (await this.catalog(true, [], agentId)).agents.find((item) => item.id === agentId && item.chat);
    if (!entry) throw new Failure(404, 'No structured history for this running agent.');
    if (thread && !matchesThread(entry, thread)) throw new Failure(409, 'The active thread changed. Reopen the agent.');
    if (!entry.thread) return { messages: [], before: null };
    try {
      const source = this.agentHistories.get(entry);
      const history = conversationAdapter(entry.kind)?.session;
      if (source && history?.page) {
        const page = await history.page(source, before > 0 ? before : undefined);
        if (!before && source.format === 'antigravity') {
          const state = isAbsolute(this.env.XDG_STATE_HOME || '') ? join(this.env.XDG_STATE_HOME, 'tmux-agent-workbench') : workbenchState;
          const { latest, pending, receipt } = await readAntigravityQuestionState(source, receiptId).catch(() => ({}));
          const lookup = (id) => readAntigravityQuestionAttempt(state, source.id, id).catch(() => ({ id }));
          const attempt = (receiptId || latest) && await lookup(receiptId || latest);
          const pendingAttempt = pending && (pending.id === (receiptId || latest) ? attempt : await lookup(pending.id));
          if (receipt) page.questionReceipt = receipt;
          if (attempt) page.questionAttempt = { id: attempt.id, receipt: attempt.receipt };
          if (pending && !pendingAttempt) {
            const question = await this.observeAntigravityQuestion(entry, pending).catch(() => null);
            if (question) page.question = question.prompt;
          }
        }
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

  async chatAgent(agentId, thread, paneKey, fullCatalog = true) {
    const catalog = fullCatalog ? await this.catalog(true, [], undefined, { targetAgent: agentId }) : await this.catalog(true, [], agentId);
    const entry = catalog.agents.find((item) => item.id === agentId && item.chat);
    if (!entry || !matchesThread(entry, thread) || entry.pane.key !== paneKey) {
      throw new Failure(409, 'The active thread changed. Reopen the agent.');
    }
    const process = this.agentProcesses.get(entry);
    if (process && !await sameProcess(process)) throw new Failure(409, 'The Agent is no longer running.');
    return entry;
  }

  async runAntigravityQuestionCommand(pane, condition, written, skipped) {
    // A condition can contain the user’s displayed answers. Keep it out of
    // process arguments, errors and shell expansion.
    const command = ['if-shell', '-F', '-t', pane, condition, written, skipped]
      .map((part) => "'" + part.replaceAll("'", "'\\''") + "'").join(' ') + '\n';
    const child = spawn('tmux', this.arguments(['source-file', '-']), {
      env: this.env, stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stdin.on('error', () => {});
    const closed = once(child, 'close');
    child.stdin.end(command);
    const timeout = setTimeout(() => child.kill(), 4000);
    try {
      const [code] = await closed;
      if (code !== 0) throw changedAntigravityQuestion();
      return output.trim();
    } finally { clearTimeout(timeout); }
  }

  async antigravityQuestionProcess(entry) {
    const identity = this.agentProcesses.get(entry);
    if (process.platform !== 'linux' || identity?.pid !== Number(entry.pane.key.split('.')[3])
        || !await sameProcess(identity)) return null;
    const proc = '/proc/' + identity.pid;
    const [state, executable, argv, binary, input] = await Promise.all([
      readFile(proc + '/stat', 'utf8').catch(() => ''),
      readlink(proc + '/exe').catch(() => ''),
      readFile(proc + '/cmdline', 'utf8').catch(() => ''),
      stat(proc + '/exe').catch(() => null),
      readlink(proc + '/fd/0').catch(() => ''),
    ]);
    const fields = state.slice(state.lastIndexOf(')') + 1).trim().split(/\s+/);
    const [, , group, , tty, foreground] = fields;
    const ticks = Number(fields[19]);
    const invocation = argv.split('\0', 1)[0];
    if (Number(group) !== identity.pid || foreground !== group || !tty || tty === '0' || !Number.isSafeInteger(ticks)
        || identity.proc_start_ticks !== undefined && identity.proc_start_ticks !== ticks
        || !binary || !/^\/dev\/pts\/\d+$/u.test(input)
        || !matchesAntigravityInvocation(executable, invocation)) return null;
    return { ...identity, proc_start_ticks: ticks, command: basename(invocation), executable, tty: input,
      executableDevice: binary.dev, executableInode: binary.ino };
  }

  async observeAntigravityQuestion(entry, pending, identity) {
    if (!pending || entry.pane.inMode) return null;
    const screen = await this.agentScreen(entry.pane, undefined, 0, false, true);
    const current = await this.antigravityQuestionProcess(entry);
    if (!current || screen.foreground !== current.command || screen.synchronized !== '0' || screen.tty !== current.tty
        || (identity && (!sameProcessFingerprint(current, identity) || current.executable !== identity.executable
          || current.executableDevice !== identity.executableDevice || current.executableInode !== identity.executableInode))) return null;
    return readAntigravityQuestionScreen(screen, pending);
  }

  async answerAntigravityQuestion({ agent, thread, pane: key, question, revision, action }) {
    const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
    if (!hasThread(thread) || !digest(question) || !digest(revision) || typeof action?.kind !== 'string') {
      throw new Failure(400, 'Invalid Antigravity question action.');
    }
    const entry = await this.chatAgent(agent, thread, key);
    const source = this.agentHistories.get(entry);
    if (entry.kind !== 'antigravity' || entry.thread !== thread || source?.format !== 'antigravity'
        || this.terminalControls.has(key)) throw changedAntigravityQuestion();
    const identity = await this.antigravityQuestionProcess(entry);
    if (!identity || this.terminalControls.has(key)) throw changedAntigravityQuestion();
    this.terminalControls.add(key);
    try {
      const state = isAbsolute(this.env.XDG_STATE_HOME || '') ? join(this.env.XDG_STATE_HOME, 'tmux-agent-workbench') : workbenchState;
      return await withAntigravityInput(state, identity, async () => {
        const previous = await readAntigravityQuestionAttempt(state, source.id, question);
        if (previous) {
          const { receipt } = await readAntigravityQuestionState(source, question);
          if (action.kind === 'confirm' && action.token === previous.token && receipt?.digest
              && receipt.digest === previous.receipt) return { question: null, receipt };
          throw unconfirmedAntigravityQuestion();
        }
        let releaseAttempt;
        const observe = async () => {
          const current = await this.chatAgent(agent, thread, key);
          const verifiedSource = this.agentHistories.get(current);
          if (verifiedSource?.filename !== source.filename || current.pane.session !== entry.pane.session
              || current.pane.window !== entry.pane.window) throw changedAntigravityQuestion();
          const { pending } = await readAntigravityQuestionState(source);
          if (pending?.id !== question) throw changedAntigravityQuestion();
          const frame = await this.observeAntigravityQuestion(current, pending, identity);
          if (!frame?.prompt.writable) throw changedAntigravityQuestion();
          return frame;
        };
        let view = await observe();
        if (view.prompt.revision !== revision) throw changedAntigravityQuestion();
        const guard = (seen) => {
          const location = antigravityInputLocation(entry.pane, seen.screen, true, seen.typing ? 1 : 0);
          return antigravityQuestionGuard(seen, location, identity.command);
        };
        const unchanged = async () => {
          const current = await observe();
          if (current.prompt.revision !== view.prompt.revision) throw changedAntigravityQuestion();
          return current;
        };
        const press = async (keyName, reviewed) => {
          let current = await unchanged();
          if (reviewed) {
            releaseAttempt = await claimAntigravityQuestionAttempt(state, source.id, question, reviewed);
            if (!releaseAttempt) throw unconfirmedAntigravityQuestion();
            try { current = await unchanged(); }
            catch (error) {
              await releaseAttempt();
              releaseAttempt = null;
              throw error;
            }
          }
          const sent = await this.runAntigravityQuestionCommand(entry.pane.pane, guard(current),
            'send-keys -t ' + entry.pane.pane + ' ' + keyName + ' ; display-message -p question-action-sent',
            'display-message -p question-action-skipped');
          if (sent === 'question-action-sent') return;
          if (reviewed && sent === 'question-action-skipped') {
            await releaseAttempt();
            releaseAttempt = null;
          }
          throw releaseAttempt ? unconfirmedAntigravityQuestion() : changedAntigravityQuestion();
        };
        const waitFor = async (accept) => {
          const until = Date.now() + 2100;
          do {
            const current = await observe().catch((error) => {
              if (error.code !== 'agy_question_changed') throw error;
              return null;
            });
            if (current && accept(current)) return current;
            await delay(35);
          } while (Date.now() < until);
          throw changedAntigravityQuestion();
        };
        const move = async (keyName, index) => {
          await press(keyName);
          view = await waitFor((current) => !current.typing && current.prompt.index === index);
        };
        const focus = async (index) => {
          while (view.focus !== index) {
            const delta = view.focus < index ? 1 : -1;
            const expected = view.focus + delta;
            const step = view.prompt.index;
            const prior = JSON.stringify(observedAntigravityQuestionAnswer(view));
            await press(delta > 0 ? 'Down' : 'Up');
            view = await waitFor((current) => !current.typing && current.prompt.index === step && current.focus === expected);
            if (JSON.stringify(observedAntigravityQuestionAnswer(view)) !== prior) throw changedAntigravityQuestion();
          }
        };
        const review = async (answer) => {
          const { index, total } = view.prompt;
          const intended = antigravityQuestionAnswer(view, answer);
          if (index + 1 !== total || view.typing && total > 1) throw changedAntigravityQuestion();
          const frame = observedAntigravityQuestionAnswer(view);
          const items = new Array(total);
          while (view.prompt.index > 0) {
            await move('Left', view.prompt.index - 1);
            items[view.prompt.index] = observedAntigravityQuestionAnswer(view);
          }
          while (view.prompt.index < index) {
            await move('Right', view.prompt.index + 1);
            const old = items[view.prompt.index] ?? frame;
            if (JSON.stringify(observedAntigravityQuestionAnswer(view)) !== JSON.stringify(old)) throw changedAntigravityQuestion();
          }
          items[index] = intended;
          return antigravityQuestionReview(question, items, answer, identity);
        };
        const submitKey = async (answer) => {
          const { index, options, multiSelect } = view.prompt;
          // Validate again after the review has returned to the final step.
          antigravityQuestionAnswer(view, answer);
          if (answer.kind === 'skip') return 'Escape';
          if (typeof answer.text === 'string') {
            if (!view.typing) {
              await focus(options.length);
              if (view.enter !== 'Write-in') throw changedAntigravityQuestion();
              await press('Enter');
              view = await waitFor((current) => current.typing && current.prompt.index === index);
            }
            if (view.prompt.draft && view.prompt.draft !== answer.text) throw changedAntigravityQuestion();
            if (!view.prompt.draft) {
              await this.paste(entry.pane, Buffer.from(answer.text), { bracketed: true, check: unchanged, guardInput: guard });
              const rendered = (text) => text.replace(/\s+/gu, ' ').trim();
              view = await waitFor((current) => current.typing && current.prompt.index === index
                && rendered(current.prompt.draft) === rendered(answer.text));
            }
          } else if (multiSelect) {
            if (view.focus >= options.length) await focus(0);
          } else await focus(answer.option);
          if (!['Select', 'Submit', 'Submit All'].includes(view.enter)) throw changedAntigravityQuestion();
          return 'Enter';
        };
        const { index, total, controls, options } = view.prompt;
        const final = index + 1 === total;
        switch (action.kind) {
          case 'review': {
            const reviewed = await review(action.answer);
            return { question: view.prompt, review: reviewed };
          }
          case 'confirm': {
            if (!digest(action.token)) throw changedAntigravityQuestion();
            const reviewed = await review(action.answer);
            if (reviewed.token !== action.token) throw changedAntigravityQuestion();
            const keyName = await submitKey(action.answer);
            try {
              const current = antigravityQuestionAnswer(view, action.answer, true);
              if (JSON.stringify(current) !== JSON.stringify(reviewed.items.at(-1))) throw changedAntigravityQuestion();
              await press(keyName, reviewed);
              const until = Date.now() + 7000;
              do {
                const { receipt } = await readAntigravityQuestionState(source, question);
                if (receipt?.id === question) {
                  if (receipt.digest === reviewed.receipt) return { question: null, receipt };
                  throw unconfirmedAntigravityQuestion();
                }
                await delay(100);
              } while (Date.now() < until);
            } catch (error) {
              if (!releaseAttempt) throw error;
              throw unconfirmedAntigravityQuestion();
            }
            throw unconfirmedAntigravityQuestion();
          }
          case 'back':
            if (!controls.back) throw changedAntigravityQuestion();
            await move(view.typing ? 'Escape' : 'Left', index - (view.typing ? 0 : 1));
            break;
          case 'next':
            if (!controls.next) throw changedAntigravityQuestion();
            await move('Right', index + 1);
            break;
          case 'toggle': {
            const option = action.option;
            if (!controls.toggle || !Number.isSafeInteger(option) || option < 0 || option >= options.length) throw changedAntigravityQuestion();
            await focus(option);
            const before = view.prompt.selected.includes(option);
            await press('Space');
            view = await waitFor((current) => !current.typing && current.prompt.index === index &&
              current.prompt.selected.includes(option) !== before);
            break;
          }
          case 'skip':
          case 'submit':
            if (final) throw changedAntigravityQuestion();
            await move(await submitKey(action), index + 1);
            break;
          default:
            throw new Failure(400, 'Invalid Antigravity question action.');
        }
        return { question: view.prompt };
      });
    } finally {
      this.terminalControls.delete(key);
      this.queries.invalidate('sidebarSnapshot');
    }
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
      this.queries.invalidate('sidebarSnapshot');
    }
  }

  async chatOperation(operation, args, fullCatalog = true, inputLocked = false, queued) {
    const entry = await this.chatAgent(args.agent, args.thread, args.pane, fullCatalog);
    const adapter = conversationAdapter(entry.kind);
    const terminal = adapter?.terminalOperations && !this.agentHistories.get(entry)?.socket;
    const method = (terminal ? adapter.terminalOperations : adapter?.operations)?.[operation];
    if (!method) throw new Failure(409, 'This operation is unavailable for the active Agent.');
    if (terminal && !inputLocked && ['interrupt', 'changeSettings', 'changePermission'].includes(operation)) {
      return this.withNativeAntigravityInput(entry, (status) => {
        if (operation === 'changePermission' && status?.permission?.id === 'yolo') {
          throw new Failure(409, 'Start a new Antigravity terminal to change YOLO mode.');
        }
        return this[method](entry, args, adapter);
      }, { allowWorking: operation === 'interrupt' });
    }
    return this[method](entry, args, adapter, queued);
  }

  chatQueue(args) { return this.chatOperation('chatQueue', args, false); }
  interrupt(args) { return this.chatOperation('interrupt', args); }
  changeSettings(args, inputLocked = false, queued) { return this.chatOperation('changeSettings', args, true, inputLocked, queued); }
  changeSpeed(args) { return this.chatOperation('changeSpeed', args); }
  changePermission(args, inputLocked = false, queued) { return this.chatOperation('changePermission', args, true, inputLocked, queued); }
  capabilities(args) { return this.chatOperation('capabilities', args); }
  slashCommand(args) { return this.chatOperation('slashCommand', args); }
  previewFile(args) { return this.chatOperation('previewFile', args); }

  async liveCodexQueue(entry) {
    try {
      return await readCodexQueue(codexControlSocket(this.env), entry.thread);
    } catch (error) {
      if (!(error instanceof Failure) || error.status !== 503) throw error;
      if (process.platform === 'android' && !this.env.WORKBENCH_WEB_CODEX_SOCKET) {
        return readCodexProcessQueue(entry.thread, this.agentProcesses.get(entry));
      }
      throw new Failure(503, error.message, 'message_queue_unavailable');
    }
  }

  async readCodexChatQueue(entry, { thread, closeReview }) {
    if (!hasThread(thread) || entry.thread !== thread) {
      throw new Failure(409, 'The active thread changed. Reopen the agent.');
    }
    const read = () => this.liveCodexQueue(entry);
    const items = closeReview ? await read() : await this.queries.read('queue', entry.id + '/' + thread, read);
    return { thread, items };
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

  antigravityQueueSource(entry) {
    const source = this.agentHistories.get(entry);
    if (this.antigravityQueue && entry.kind === 'antigravity' && this.agentProcesses.get(entry)
        && hasThread(entry.thread) && source?.format === 'antigravity' && source.id === entry.thread) return source;
  }

  readAntigravityChatQueue(entry, { thread, closeReview }) {
    if (!this.antigravityQueueSource(entry) || entry.thread !== thread) {
      throw new Failure(409, 'The Antigravity message queue is unavailable for this conversation.');
    }
    if (closeReview) return this.antigravityQueue.reviewClose(thread);
    return { thread, items: this.antigravityQueue.items(thread) };
  }

  async steerNativeAntigravity({ agent, pane, thread, text, requestId, settings, images, turnId, followUp }) {
    validatePromptText(text, []);
    if (!hasThread(thread) || !hasThread(requestId) || settings || images || turnId || followUp || text.trimStart().startsWith('/')) {
      throw new Failure(400, 'Antigravity steering requires plain text and an active conversation.');
    }
    const id = requestId.toLowerCase();
    const fingerprint = createHash('sha256').update(JSON.stringify(['native-steer', this.stateKey, agent, pane, thread, text])).digest('hex');
    const replay = this.journal.replay(id, fingerprint);
    if (replay) return replay;
    const unavailable = () => new Failure(409, 'The active Antigravity turn cannot accept input.', 'steer_unavailable');
    if (!this.antigravityQueue || !this.journal.available()) throw unavailable();
    // Serialize with legacy and attachment sends without admitting a FIFO item.
    return this.antigravityQueue.whenEmpty(thread, async () => {
      const entry = await this.chatAgent(agent, thread, pane);
      const source = this.antigravityQueueSource(entry);
      const identity = this.agentProcesses.get(entry);
      if (!source?.nativeManaged || source.socket || entry.thread !== thread || !promptStates.includes(entry.state)
          || entry.pane.launchPending || !await ownsAntigravityInput(entry.pane, identity, source)) throw unavailable();
      // The last step may have finished while the Web client still showed
      // Working. Choose the key from the live state under the input lock.
      const running = entry.state === 'working';
      if (!antigravityOwnsPane(entry.pane, identity)) entry.pane = { ...entry.pane, agyChild: true };
      const claim = this.journal.begin(id, fingerprint);
      if (claim.replay) return claim.replay;
      if (!claim.finish) throw unavailable();
      let attempted = false;
      try {
        const result = await this.deliverLocalSessionPrompt(entry, {
          text, images: [], target: { agent, thread, pane },
          queued: { identity, source, running, direct: true, beginProbe() {}, mark() { attempted = true; } },
        });
        // The terminal acknowledged the guarded submission. The transcript
        // reconciles it separately, after the CLI finishes its current step.
        const receipt = accepted(id, entry, identity, { steered: running, localAdmission: true, submittedAt: result.submittedAt });
        claim.finish(receipt);
        return receipt;
      } catch (error) {
        if (!attempted || error.queuedInputNotWritten || error.code === 'agy_queued_input_not_written') {
          claim.finish();
          throw error;
        }
        throw new Failure(503, 'The steering request is unconfirmed.', 'steer_unconfirmed');
      }
    });
  }

  async queueAntigravityPrompt({ agent, pane, thread, text, images: encodedImages, requestId, settings, defer, steerIfBusy }) {
    const images = decodePromptImages(encodedImages);
    validatePromptText(text, images);
    if (!hasThread(thread) || !hasThread(requestId) || text.trimStart().startsWith('/')) {
      throw new Failure(400, 'Choose the active Antigravity conversation and send a regular prompt.');
    }
    const entry = await this.chatAgent(agent, thread, pane);
    const source = this.antigravityQueueSource(entry);
    if (!source || entry.thread !== thread || entry.pane.launchPending) {
      throw new Failure(409, 'The Antigravity message queue is unavailable for this conversation.');
    }
    const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
    const { model, effort, permission } = settings ?? {};
    const preferences = model || permission ? { model, effort, permission } : undefined;
    const steer = steerIfBusy === true && defer === 'antigravity-fenced' && entry.state === 'working'
      && source.nativeManaged && !images.length && !preferences;
    const identity = this.agentProcesses.get(entry);
    const fingerprint = JSON.stringify([agent, pane, thread, identity.pid, identity.proc_start_ticks ?? identity.started_at_ticks,
      promptFingerprint(normalized, images, preferences, 'antigravity')]);
    // Reject known non-deliverable requests before committing a new queue row.
    // The worker independently checks ownership again at the terminal write.
    const refusal = !await ownsAntigravityInput(entry.pane, identity, source) ? 'terminal_process'
      : defer === 'antigravity-held' || !promptStates.includes(entry.state) || entry.blockedReason === 'agy_terminal_approval'
        ? 'input_unverified' : undefined;
    return this.antigravityQueue.enqueue({ id: requestId.toLowerCase(), agent, pane, thread, text: normalized,
      ...(images.length && { images: encodedImages.map(({ mime, content }) => ({ mime, content })) }),
      settings: preferences, identity, source, fingerprint, ...(steer && { steer: true }) }, refusal);
  }

  async manageAntigravityPrompt({ agent, pane, thread, requestId, unconfirmed }, action) {
    const entry = await this.chatAgent(agent, thread, pane);
    if (!this.antigravityQueueSource(entry) || entry.thread !== thread) {
      throw new Failure(409, 'The Antigravity message queue is unavailable for this conversation.');
    }
    if (action === 'hold') return this.antigravityQueue.hold(thread, requestId);
    if (action === 'resume') {
      if (entry.state === 'unknown') {
        await this.antigravityQueue.hold(thread, requestId, 'input_unverified');
        throw unverifiedAntigravityQueueInput();
      }
      return this.antigravityQueue.resume(thread, requestId);
    }
    return this.antigravityQueue.remove(thread, requestId, unconfirmed === true);
  }

  async advanceAntigravityQueue(prompt, mark, beginProbe, holdManually) {
    const { agent, thread, pane, text, identity, settings } = prompt;
    const entry = await this.chatAgent(agent, thread, pane).catch(() => null);
    const source = entry && this.antigravityQueueSource(entry);
    if (!source || entry.thread !== thread || !sameProcessFingerprint(this.agentProcesses.get(entry), identity)
        || source.filename !== prompt.source.filename || entry.pane.launchPending) return { issue: 'target' };
    if (!await ownsAntigravityInput(entry.pane, identity, source)) return { manual: 'terminal_process' };
    // Only new Web user text opts into mid-turn delivery. Legacy queue rows,
    // attachments and settings changes keep their original idle-only contract.
    const running = entry.state === 'working';
    if (running && (!prompt.steer || !source.nativeManaged || prompt.images?.length || settings)) return { issue: 'waiting' };
    if (entry.state === 'unknown') return { manual: 'input_unverified' };
    if (entry.state === 'blocked' && entry.blockedReason === 'agy_terminal_approval') return { issue: 'approval' };
    if (entry.pane.inMode || (!running && !readyStates.includes(entry.state))) return { issue: 'terminal' };
    try {
      const images = decodePromptImages(prompt.images);
      if (!antigravityOwnsPane(entry.pane, identity)) entry.pane = { ...entry.pane, agyChild: true };
      const result = await this.deliverLocalSessionPrompt(entry, { text, images, settings, target: { agent, thread, pane },
        queued: { identity, source, mark, beginProbe, holdManually, running } });
      return result.queueObservation;
    } catch (error) {
      if (error.code === 'agy_queued_terminal_process') return { manual: 'terminal_process' };
      if (error.code === 'agy_queued_input_unverified') return { manual: 'input_unverified' };
      const issue = error.code === 'agy_terminal_approval' ? 'approval'
        : error.code === 'agent_terminal_draft' ? 'draft' : error.code === 'agy_queued_viewer' ? 'viewer'
        : error.code === 'agy_queued_placeholder' ? 'placeholder' : error.code === 'agy_queued_cursor_unverified' ? 'cursor' : 'terminal';
      if (error.code === 'agy_queued_input_not_written' || error.queuedInputNotWritten) return { notWritten: true, issue };
      if (prompt.state !== 'attempted') return { issue };
    }
  }

  async readCodexChatGoal({ thread }) {
    return readCodexGoal(codexControlSocket(this.env), thread);
  }

  async observeConversationGoal(entry, adapter) {
    const method = adapter.operations.goal;
    if (!method || !hasThread(entry.thread)) return undefined;
    const key = entry.kind + '/' + entry.thread;
    return this.queries.observe('goal', key, () => this[method](entry));
  }

  #boardRead(args, options) {
    const board = this.env.XDG_STATE_HOME ? join(this.env.XDG_STATE_HOME, 'tmux-agent-workbench', 'kanban') : this.taskBoardDirectory;
    return this.queries.projection(board, [args, options], () => this.coreCommand(args, options));
  }

  async tasks({ legacyTaskClient = false } = {}) {
    try {
      return JSON.parse(await this.#boardRead(['web-tasks'], { useTmux: false, cancelledAware: !legacyTaskClient }));
    } catch (error) {
      throw kanbanCompatibilityFailure(error.stderr) || new Failure(502, 'Could not load tasks.');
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
    return JSON.parse(await this.#boardRead(['web-direction-assignments'], { useTmux: false }));
  }

  async kanban({ id, state, before, node, legacyTaskClient = false }) {
    if ((id != null && !validTaskId(id)) || (before != null && !validTaskId(before))
        || (state != null && !['backlog', 'todo', 'in-progress', 'blocked', 'review', 'done', 'cancelled', 'archived'].includes(state))) {
      throw new Failure(400, 'Invalid task board request.');
    }
    const args = id ? ['web-kanban', '--id', id] : ['web-kanban'];
    if (state) args.push('--state', state);
    if (before) args.push('--before', before);
    if (node != null) args.push('--node=' + (node === 'local' ? node : nodeName(node)));
    try {
      const load = id ? this.coreCommand : this.#boardRead;
      const result = JSON.parse(await load.call(this, args, {
        ...(id ? { optionalTmux: true } : { useTmux: false }),
        cancelledAware: !legacyTaskClient,
      }));
      if (id && result.confirmations?.length && await this.supportsConfirmationSkip()) result.confirmationSkip = true;
      return result;
    } catch (error) {
      if (id && /(?:^|: )task not found\s*$/.test(error.stderr || '')) throw new Failure(404, 'Task not found.');
      throw kanbanCompatibilityFailure(error.stderr) || new Failure(502, 'Could not read the task board.');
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
      this.queries.invalidate('confirmations');
    }
  }

  async confirmations({ agent, thread, pane, resolved = false, before, id, message, retry, skip }, update) {
    if (!update && !agent && !thread && !pane) {
      if (before && !hasThread(before)) throw new Failure(400, 'Invalid confirmation cursor.');
      const args = ['web-confirmations', 'list'];
      if (resolved) args.push('--resolved');
      if (before) args.push('--before', before);
      return JSON.parse(await this.coreCommand(args));
    }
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
      if (update) this.queries.invalidate('confirmations');
    }
  }

  async sendPrompt(agentId, thread, text, paneKey, requestId, settings, encodedImages, queueTurnId, protocolVersion) {
    const images = decodePromptImages(encodedImages);
    validatePromptText(text, images);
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
    const deliver = async () => {
      const protocol = protocolVersion === 1 && !queueTurnId;
      const journal = protocol && this.journal.begin(receiptKey, createHash('sha256')
        .update(JSON.stringify([this.stateKey, target, fingerprint])).digest('hex'));
      if (journal?.replay) return journal.replay;
      let bound;
      try {
        const result = await this.deliverPrompt(agentId, thread, text, paneKey, settings, images, (entry) => {
          bound = entry;
          if (!target.thread && !entry.thread) receipt.unboundProcess = this.agentProcesses.get(entry);
        }, queueTurnId && { turnId: queueTurnId, requestId, fingerprint });
        const response = protocol && bound ? accepted(receiptKey, bound, this.agentProcesses.get(bound), result) : result;
        journal?.finish?.(response);
        return response;
      } catch (error) {
        // Only explicit pre-admission rejections release the durable claim.
        if (!bound || (error.status >= 400 && error.status < 500)) journal?.finish?.();
        throw error;
      }
    };
    const delivery = deliver();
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
    const send = () => adapter.send(this, entry, { text, settings, images, target: { agent: agentId, pane: paneKey, thread } });
    return this.antigravityQueueSource(entry) ? this.antigravityQueue.whenEmpty(entry.thread, send) : send();
  }

  async applyPromptSettings(entry, { settings, target, queued }, check) {
    if (!(settings?.model || settings?.permission) || !readyStates.includes(entry.state)) return false;
    await check();
    // A setting change can leave the terminal in its menu or with a partial
    // command after a crash. Persist the pause through all setting keystrokes.
    const finishProbe = queued?.beginProbe();
    if (settings.model) await this.changeSettings({ ...target, model: settings.model, effort: settings.effort }, true, queued);
    if (settings.permission) await this.changePermission({ ...target, permission: settings.permission }, true, queued);
    finishProbe?.();
    return true;
  }

  async deliverCodexPrompt(entry, { text, settings, images, target }) {
    const { agent, pane, thread } = target;
    const canSend = async (agent) => {
      if (agent.pane.inMode) return false;
      if (!agent.thread) return agent.state === 'idle';
      if (agent.state !== 'blocked') return promptStates.includes(agent.state);
      if (settings?.model || settings?.permission) return false;
      const screen = await this.codexScreen(agent.pane, true);
      const picker = await this.picker(agent, screen);
      return picker?.card.kind === 'queued-question' && picker.view;
    };
    if (!await canSend(entry)) throw new Failure(409, 'The Agent cannot accept input right now.');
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
        if (latest.thread) after = await this.history.endOffset(latest.thread).catch(() => undefined);
        else submittedAt = Date.now();
        const ready = await canSend(latest);
        if (!ready) throw new Failure(409, 'The agent can no longer accept this message.');
        if (ready === true) return this.requireEmptyCodexComposer(latest.pane);
        // A question may pop back up in the gap between capture and paste.
        // Guard the empty main composer and foreground process in tmux itself.
        const location = antigravityInputLocation(latest.pane, ready.screen, false);
        return { codexGuard: antigravityQuestionGuard(ready, location, ready.screen.foreground) };
      },
    });
    const response = submittedAt === undefined ? { after } : { submittedAt };
    if (settingsApplied) response.settingsApplied = true;
    return response;
  }

  async verifyQueuedAntigravityProcess(pane, identity, source) {
    if (!await ownsAntigravityInput(pane, identity, source)) {
      throw new Failure(409, 'Use the Antigravity terminal to send this queued message.', 'agy_queued_terminal_process');
    }
    const stat = await readFile(`/proc/${identity.pid}/stat`, 'utf8').catch(() => '');
    const [, , group, , tty, foreground] = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    if (!tty || tty === '0' || Number(group) !== identity.pid || group !== foreground || !await sameProcess(identity)) {
      throw new Failure(409, 'Check which process owns input in the Antigravity terminal.', 'agent_composer_unavailable');
    }
  }

  async verifyQueuedAntigravityEditor(entry, queued, current) {
    const target = current ?? await this.chatAgent(entry.id, entry.thread, entry.pane.key);
    if (target.state === 'unknown') {
      // This can happen after a cursor probe or while a settings menu is
      // open. Persist the hold before any cleanup awaits or worker restart.
      queued.holdManually?.('input_unverified');
      throw unverifiedAntigravityQueueInput();
    }
    if (target.blockedReason === 'agy_terminal_approval') {
      throw new Failure(409, 'Approve or deny the request in the Antigravity terminal.', 'agy_terminal_approval');
    }
    if (target.kind !== entry.kind || target.pane.inMode || (queued.running ? target.state !== 'working' : !readyStates.includes(target.state))) {
      throw new Failure(409, 'Check the Antigravity terminal before trying again.', 'agent_composer_unavailable');
    }
    await this.verifyQueuedAntigravityProcess(target.pane, queued.identity, queued.source);
  }

  async probeQueuedAntigravityHint(entry, first, readScreen, queued) {
    const { pane } = entry;
    const { identity, beginProbe } = queued;
    const lines = antigravityIdleLines(first, 0, queued.running);
    const unavailable = () => new Failure(409, 'Workbench cannot verify the Antigravity terminal placeholder.', 'agy_queued_placeholder');
    if (!lines || !first.bracketed || first.cursorVisible !== true || antigravitySelectionStyle(first)) throw unavailable();
    const move = async (key, screen) => {
      await this.verifyQueuedAntigravityEditor(entry, queued);
      const output = await this.tmux(['if-shell', '-F', '-t', pane.pane, antigravityInputGuard(pane, screen, true, lines),
        `send-keys -t ${pane.pane} ${key} ; display-message -p workbench-cursor-probed`, 'display-message -p workbench-cursor-probe-skipped']);
      if (output.trim() === 'workbench-cursor-probed') return true;
      if (output.trim() === 'workbench-cursor-probe-skipped') return false;
      throw new Failure(409, 'The terminal cursor probe had an unknown result.');
    };
    const freshScreen = async () => {
      try { return await readScreen(); }
      catch (error) {
        // Retry a failed read, not a changed pane, selection or terminal owner.
        if (error instanceof Failure && error.status < 500) throw error;
        return readScreen();
      }
    };
    const sameEditor = (screen) => {
      const frame = antigravityIdleLines({ ...screen, x: first.x }, 0, queued.running);
      return frame?.input === lines.input && frame.footer === lines.footer && frame.hint === lines.hint
        && screen.text.split('\n')[screen.cursor] === first.text.split('\n')[first.cursor] && !antigravitySelectionStyle(screen);
    };
    const paused = () => new Failure(409, 'Check the Antigravity terminal cursor before resuming the queue.', 'agy_queued_cursor_unverified');
    const tolerateProbeError = (error) => {
      if (error?.code === 'agy_queued_input_unverified') throw error;
    };
    const finishProbe = beginProbe();
    const moved = await move('Right', first).catch(tolerateProbeError);
    if (moved === false) {
      finishProbe?.();
      throw unavailable();
    }
    await delay(450);
    const next = await freshScreen().catch(tolerateProbeError);
    if (!next || !sameEditor(next) || !await sameProcess(identity)) throw paused();
    if (next.x === first.x && moved === true) {
      finishProbe?.();
      return next;
    }
    if (next.x !== first.x + 1) throw paused();
    // Only undo the one-cell movement on the same editor. Even if the Left
    // reply is lost, the cursor readback can show that restoration succeeded.
    await move('Left', next).catch(tolerateProbeError);
    await delay(180);
    const restored = await freshScreen().catch(tolerateProbeError);
    if (!restored || restored.x !== first.x || !sameEditor(restored) || !await sameProcess(identity)) throw paused();
    finishProbe?.();
    throw new Failure(409, 'Finish the draft in the Agent terminal before sending this message.', 'agent_terminal_draft');
  }

  async deliverTerminalPrompt(entry, { text, images, settings, target, queued, verifyNative, reviewEnded }) {
    const canSend = (candidate) => candidate.conversation === 'terminal' && !candidate.pane.inMode
      && (queued?.running ? candidate.state === 'working' : (readyStates.includes(candidate.state) || candidate.state === 'unknown'));
    const unavailable = () => new Failure(409, 'Check the Agent terminal before trying again.', 'agent_composer_unavailable');
    const draft = () => new Failure(409, 'Finish the draft in the Agent terminal before sending this message.', 'agent_terminal_draft');
    const viewer = () => new Failure(409, queued?.direct
      ? 'Switch away from the Antigravity terminal before sending this message.'
      : 'Close or switch away from the Antigravity terminal to resume the queue.', 'agy_queued_viewer');
    const signIn = () => new Failure(409, 'Sign in to TraeX in the terminal before sending this message.', 'trae_sign_in_required');
    const adapter = conversationAdapter(entry.kind);
    if (entry.kind === 'trae' && entry.state === 'blocked' && entry.blockedReason === 'authentication') throw signIn();
    if (!adapter || !canSend(entry) || this.terminalControls.has(entry.pane.key)) throw unavailable();
    const readScreen = async (current) => {
      if (queued) await this.verifyQueuedAntigravityEditor(entry, queued, current);
      const screen = await this.agentScreen(entry.pane, undefined, 0, entry.kind === 'trae');
      if (queued && screen.windowViewers !== 0) throw viewer();
      const block = adapter.inputBlock?.(screen);
      if (block === 'trae_sign_in') throw signIn();
      if (block === 'agy_terminal_approval') throw new Failure(409, 'Approve or deny the request in the Antigravity terminal.', block);
      return screen;
    };
    const read = async (current) => {
      const screen = await readScreen(current);
      const composer = queued?.running ? antigravityRunningComposer(screen) : adapter.read(screen);
      if (composer === 'draft') throw draft();
      if (queued && composer === 'placeholder' && antigravitySelectionStyle(screen)) {
        throw new Failure(409, 'Workbench cannot verify the Antigravity terminal placeholder.', 'agy_queued_placeholder');
      }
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
    let holdsControl = false;
    let checkpoint;
    let queueObservation;
    let mediaStarted = false;
    const sameImagePrefix = (labels) => ownedImages.every((label, index) => label === labels[index]);
    const check = async (attached = 0, probeHint = true) => {
      const current = await this.chatAgent(entry.id, entry.thread, entry.pane.key);
      if (!canSend(current) || current.kind !== entry.kind || (!holdsControl && this.terminalControls.has(entry.pane.key))) throw unavailable();
      if (attached) {
        const screen = queued ? await readScreen(current) : await this.agentScreen(current.pane);
        if (!screen.bracketed || adapter.imageCount(screen) !== attached) throw draft();
        if (adapter.ownedImageDraft && !sameImagePrefix(adapter.ownedImageDraft(screen).labels)) throw draft();
        return { current, screen };
      } else {
        const before = await read(current);
        if (needsBracketedPaste && !before.screen.bracketed) throw unavailable();
        if (probeHint && before.composer === 'placeholder') {
          // A native cursor movement distinguishes the software placeholder
          // from text typed into the editor, even if they render identically.
          if (queued) {
            return { current, screen: await this.probeQueuedAntigravityHint(entry, before.screen, readScreen, queued) };
          }
          await this.tmux(['send-keys', '-t', entry.pane.pane, adapter.cursorProbe]);
          await delay(450);
          const probe = await read();
          const start = adapter.composerCursor?.(before.screen) ?? before.screen;
          const end = adapter.composerCursor?.(probe.screen) ?? probe.screen;
          if (end.x !== start.x || end.cursor !== start.cursor
              || (start !== before.screen && (probe.composer !== 'placeholder' || start.cols !== end.cols))) throw draft();
          return { current, screen: probe.screen };
        }
        return { current, screen: before.screen };
      }
    };
    const settingsApplied = await this.applyPromptSettings(entry, { settings, target, queued }, () => check());
    const paths = await stagePromptImages(images);
    let forgetImages;
    try {
      if (queued) {
        if (this.terminalControls.has(entry.pane.key)) throw unavailable();
        this.terminalControls.add(entry.pane.key);
        holdsControl = true;
      }
      for (const [index, path] of paths.entries()) {
        await this.paste(entry.pane, Buffer.from(path), {
          bracketed: true, guardComposer: queued ? 'unattended' : null, attached: index,
          check: async () => {
            await verifyNative?.();
            const { screen } = await check(index);
            if (queued) {
              if (!screen.cursorVisible || !screen.bracketed) throw unavailable();
              if (!index) queued.mark();
              await this.verifyQueuedAntigravityEditor(entry, queued);
            }
            attemptedPath = path;
            return screen;
          },
        });
        if (queued) mediaStarted = true;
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
      const terminalWrite = await this.paste(entry.pane, input, {
        submitKey: queued?.running ? await antigravityImmediateKey(queued.source) : 'Enter',
        bracketed: true, submit: true, attached: images.length, guardComposer: queued?.running ? 'running' : queued ? 'unattended' : reviewEnded ? 'ready' : null,
        check: async () => {
          await verifyNative?.();
          const { current, screen } = await check(images.length, !queued);
          const source = this.agentHistories.get(current);
          if (queued) {
            const checkedScreen = (latest, capture) => capture?.bracketed && capture.cursorVisible === true
              && this.antigravityQueueSource(latest)?.filename === queued.source.filename
              && sameProcessFingerprint(this.agentProcesses.get(latest), queued.identity);
            if (!checkedScreen(current, screen)) throw unavailable();
            if (!queued.direct) checkpoint = await antigravityQueueCheckpoint(source);
            if (!mediaStarted) queued.mark();
            // Waiting for the history and syncing the attempt can outlast the
            // earlier screen. Revalidate input and re-read the visible editor.
            try {
              await verifyNative?.();
              const latest = await check(images.length);
              if (!checkedScreen(latest.current, latest.screen) || (!queued.running && latest.screen.text !== screen.text)
                  || (queued.running && (latest.screen.text.split('\n')[screen.cursor] !== screen.text.split('\n')[screen.cursor]
                    || antigravitySelectionStyle(latest.screen)))
                  || latest.screen.x !== screen.x || latest.screen.cursor !== screen.cursor) throw unavailable();
              await this.verifyQueuedAntigravityEditor(entry, queued);
              return latest.screen;
            } catch (error) {
              error.queuedInputNotWritten = true;
              throw error;
            }
          }
          if (source && adapter.session) after = await adapter.session.endOffset?.(source).catch(() => undefined);
          else if (source?.filename) after = await this.history.endOffset(current.thread, source.filename, source.binding).catch(() => undefined);
          submittedAt = Date.now();
          if (retainImages && ['trae', 'trae-canonical'].includes(source?.format)) {
            forgetImages = await this.history.rememberImagePrompt(current.thread, source.filename, after, normalized, images, submittedAt,
              source.format === 'trae-canonical' ? paths : undefined);
          } else if (retainImages && !source) {
            forgetImages = await this.history.rememberFirstImagePrompt(promptImageKey(current), normalized, images, submittedAt, paths);
          }
          if (!reviewEnded) return screen;
          await verifyNative?.();
          const latest = await check(images.length);
          if (!latest.screen.bracketed || latest.screen.cursorVisible !== true) throw unavailable();
          return latest.screen;
        },
      });
      if (queued?.direct) submittedAt = terminalWrite.writtenAfter;
      else if (queued) {
        // A successful guarded write is required. Keep the input lock and
        // accept only the first native input observed during this attempt.
        const deadline = Date.now() + 2_400;
        do {
          const result = await observeQueuedAntigravityInput(queued.source, normalized, checkpoint, terminalWrite.writtenAfter, images.length);
          const ownership = await this.tmux(['display-message', '-pt', entry.pane.pane, '#{pane_pid}|#{window_active_clients}']);
          if (ownership.trim() !== `${entry.pane.key.split('.').at(-1)}|0` || !await sameProcess(queued.identity)) break;
          if (result?.observed) {
            if (result.ordinal) queueObservation = { ordinal: result.ordinal };
            break;
          }
          await delay(90);
        } while (Date.now() < deadline);
      }
    } catch (error) {
      // Never retry a partial image batch as if nothing reached the TUI.
      if (mediaStarted) queued.holdManually('partial_media');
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
    } finally { if (holdsControl) this.terminalControls.delete(entry.pane.key); }
    this.queries.invalidate('sidebarSnapshot');
    return { submittedAt, ...(after !== undefined && { after }), ...(settingsApplied && { settingsApplied }), ...(queueObservation && { queueObservation }) };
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
    this.queries.invalidate('sidebarSnapshot');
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
      this.queries.invalidate('sidebarSnapshot');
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
      this.queries.invalidate('sidebarSnapshot');
    }
  }

  async steerPrompt({ agent, thread, pane, requestId, turnId, text, settings, images, followUp = false }) {
    validatePromptText(text, []);
    if (!hasThread(requestId) || !hasThread(turnId) || !hasThread(thread) || settings || images) {
      throw new Failure(400, 'Steering requires a text message and the current turn.');
    }
    const unavailable = () => new Failure(409, 'The active turn changed or cannot accept input.', 'steer_unavailable');
    if (this.terminalControls.has(pane)) throw unavailable();
    this.terminalControls.add(pane);
    try {
      const entry = await this.chatAgent(agent, thread, pane);
      const identity = this.agentProcesses.get(entry);
      const source = this.agentHistories.get(entry);
      const provider = conversationAdapter(entry.kind)?.steering;
      if (!provider || !identity || thread !== entry.thread || entry.pane.launchPending
          || typeof followUp !== 'boolean' || (followUp && provider !== 'pi-session')) throw unavailable();
      const id = requestId.toLowerCase();
      const fingerprint = createHash('sha256').update(JSON.stringify([this.stateKey, agent, thread, pane, turnId, text, ...(followUp ? ['followUp'] : [])])).digest('hex');
      const replay = this.journal.replay(id, fingerprint);
      if (replay) return replay;
      if (provider === 'agy-acp' || provider === 'pi-session') {
        if (!source?.socket || source.id !== thread || entry.state !== 'working' || entry.pane.inMode) throw unavailable();
        const status = await sessionControl(source, 'status');
        if ((followUp && !status.followUpReady) || !status.steerReady || status.steerTurnId !== turnId || status.decision || (await this.verify(entry.pane)).inMode) throw unavailable();
        const claim = this.journal.begin(id, fingerprint, [this.stateKey, thread, turnId]);
        if (claim.replay) return claim.replay;
        try {
          const reply = await sessionControl(source, 'steer', { deliveryId: id, turnId, text, followUp });
          if (reply?.accepted !== true || reply.turnId !== turnId) throw unavailable();
          const response = accepted(id, entry, identity, { steered: true, submittedAt: Date.now(), turnId, ...(followUp && { followUp }), localAdmission: true });
          claim.finish(response);
          return response;
        } catch (error) {
          if (error.code === 'acp_turn_changed') { claim.finish(); throw unavailable(); }
          throw new Failure(503, 'The steering request is unconfirmed.', 'steer_unconfirmed');
        }
      }
      const codex = provider === 'codex';
      const path = codex ? codexControlSocket(this.env) : await steeringSocket(source, thread);
      if (codex && !await codexSteeringReady(path, thread)) throw unavailable();
      if (!path) throw unavailable();
      return await steer({ provider, path, id, identity, thread, turn: turnId, text,
        reserve: () => this.journal.begin(id, fingerprint, [this.stateKey, thread, turnId]),
        verify: async () => {
          const current = await this.chatAgent(agent, thread, pane);
          const live = this.agentHistories.get(current);
          if (current.kind !== entry.kind || current.thread !== thread || current.state !== 'working'
              || current.pane.inMode || current.pane.launchPending
              || !sameProcessFingerprint(identity, this.agentProcesses.get(current))
              || (!codex && await steeringSocket(live, thread) !== path)) throw unavailable();
          if (codex) {
            const after = await this.history.endOffset(thread, live?.filename);
            const { turn } = await this.history.page(thread, undefined, live);
            if (turn?.id !== turnId || turn.state !== 'running') throw unavailable();
            await this.requireEmptyCodexComposer(current.pane);
            if (!await sameProcess(identity)) throw unavailable();
            return after;
          }
          const adapter = conversationAdapter(current.kind);
          const screen = await this.agentScreen(current.pane, undefined, 0, true);
          if (!screen || adapter.inputBlock?.(screen) || !traeComposerCanStop(adapter.runningComposer(screen))) throw unavailable();
          const after = await this.history.endOffset(thread, live.filename, live.binding);
          const turn = await readTraeCanonical(thread, live.binding, { turn: true });
          if (turn?.state !== 'running' || turn.id !== turnId || !await sameProcess(identity)) throw unavailable();
          return after;
        },
      });
    } finally {
      this.terminalControls.delete(pane);
      this.queries.invalidate('sidebarSnapshot');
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
      this.queries.invalidate('sidebarSnapshot');
    }
  }

  models() {
    return this.queries.read('models', '', () => readModels(this.env));
  }

  async codexScreen(pane, picker = false) {
    return codexInputScreen(await this.agentScreen(pane, 'Leave tmux copy mode before changing the model.', 0, false, picker));
  }

  async agentScreen(pane, copyModeError = 'Leave tmux copy mode before sending this message.', scrollback = 0,
    joinWrapped = false, questionTarget = false) {
    const target = await this.verify(pane);
    if (target.inMode) throw new Failure(409, copyModeError);
    const header = '#{cursor_y}|#{cursor_x}|#{pane_width}|#{bracket_paste_flag}|#{cursor_flag}|#{pane_tty}|#{window_active_clients}'
      + (scrollback ? '|#{history_size}' : '')
      + (questionTarget ? '|#{pane_current_command}|#{synchronize-panes}|#{pane_height}' : '');
    const boundary = joinWrapped && 'workbench-' + secret();
    // Keep physical rows for cursor-based detection and join soft wraps for
    // text such as the Trae sign-in chooser on a narrow terminal.
    const output = await this.tmux(['display-message', '-p', '-t', target.pane, header,
      ';', 'capture-pane', '-p', '-e', ...(scrollback ? ['-S', '-' + scrollback] : []), '-t', target.pane,
      ...(boundary ? [';', 'display-message', '-p', boundary, ';', 'capture-pane', '-p', '-e', '-J', '-t', target.pane] : [])]);
    const headerEnd = output.indexOf('\n');
    const [cursor, x, cols, bracketed, cursorFlag, tty, viewers, ...extra] = output.slice(0, headerEnd).split('|');
    const history = scrollback ? extra.shift() : undefined;
    const [foreground, synchronized, height] = extra;
    const [physical, joinedText] = boundary ? output.slice(headerEnd + 1).split('\n' + boundary + '\n')
      : [output.slice(headerEnd + 1)];
    const rows = physical.split('\n');
    const prior = scrollback ? rows.splice(0, Math.min(scrollback, Number(history))) : undefined;
    return { text: rows.join('\n'), ...(joinedText !== undefined && { joinedText }),
      ...(prior && { scrollback: prior }), ...(questionTarget && { foreground, synchronized, height: Number(height) }),
      cursor: Number(cursor), x: Number(x), cols: Number(cols), tty,
      windowViewers: viewers === undefined || viewers === '' ? null : Number(viewers),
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
    if (block === 'codex_interaction') {
      throw new Failure(409, 'Finish the current interaction in the Codex terminal before sending.', 'codex_interaction_required');
    }
    if (block === 'codex_update') {
      throw new Failure(409, 'The Codex startup update is waiting for a decision.', 'codex_update_required');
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

  async picker(entry, screen) {
    const view = readPicker(entry.kind, screen);
    const identity = this.agentProcesses.get(entry);
    if (!view || !identity || process.platform !== 'linux' || !await sameProcess(identity)) return;
    const proc = '/proc/' + identity.pid;
    const [cwd, input, state] = await Promise.all([readlink(proc + '/cwd'), readlink(proc + '/fd/0'),
      readFile(proc + '/stat', 'utf8')]).catch(() => []);
    if (!state || input !== screen.tty || !cwd || cwd.endsWith(' (deleted)')) return;
    const fields = state.slice(state.lastIndexOf(')') + 1).trim().split(/\s+/);
    if (fields[2] !== fields[5] || fields[4] === '0') return;
    const card = pickerCard(view, entry, identity, cwd);
    if (card) return { card, view };
  }

  async decideAcp({ agent, thread, pane, key, turn, action, answers, index }) {
    const changed = () => new Failure(409, 'The pending interaction changed.', 'picker_changed');
    if (!hasThread(key) || !hasThread(turn) || !['cancel', 'answer'].includes(action) || this.terminalControls.has(pane)) throw changed();
    this.terminalControls.add(pane);
    try {
      const entry = await this.chatAgent(agent, thread, pane);
      const source = this.agentHistories.get(entry);
      if (!['antigravity', 'dsh'].includes(entry.kind) || !source?.socket || source.id !== thread
          || entry.thread !== thread || entry.pane.inMode || (await this.verify(entry.pane)).inMode) throw changed();
      const { decision } = await sessionControl(source, 'status');
      if (decision?.key !== key || decision.turn !== turn) throw changed();
      return await sessionControl(source, 'decide', { key, turn, action, answers, index });
    } finally {
      this.terminalControls.delete(pane);
      this.queries.invalidate('sidebarSnapshot');
    }
  }

  async choosePicker({ agent, pane, thread, key, issued, action, index }) {
    const stale = () => new Failure(409, 'The active choice changed. Review the latest options.', 'picker_changed');
    const keys = new Map([['confirm', 'Enter'], ['toggle', 'Space'], ['cancel', 'Escape']]);
    if ((!keys.has(action) && action !== 'select' && action !== 'open-question' && action !== 'main-prompt') || !Number.isSafeInteger(issued) || this.terminalControls.has(pane)) throw stale();
    this.terminalControls.add(pane);
    try {
      const entry = await this.chatAgent(agent, thread, pane);
      const observe = async () => this.picker(entry, await this.agentScreen(entry.pane, undefined, 0, false, true));
      const result = await observe();
      if (!result || result.card.key !== key || issued > result.card.issued || result.card.issued - issued > 1) throw stale();
      const { card, view } = result;
      const press = async (frame, name) => {
        const { screen } = frame;
        const location = antigravityInputLocation(entry.pane, screen, false, Number(screen.cursorVisible), Number(screen.bracketed));
        const guard = antigravityQuestionGuard(frame, location, screen.foreground);
        return this.runAntigravityQuestionCommand(entry.pane.pane, guard,
          'send-keys -t ' + entry.pane.pane + ' ' + name + ' ; display-message -p picker-sent',
          'display-message -p picker-skipped');
      };
      if (action === 'main-prompt') {
        if (!card.canCompose || !view.mainKey || await press(view, view.mainKey) !== 'picker-sent') throw stale();
        for (let n = 0; n < 20; n++) {
          await delay(65);
          if ((await observe())?.card.kind === 'queued-question') return { changed: true };
        }
        return { changed: false };
      }
      if (card.kind === 'queued-question' || action === 'open-question') {
        if (card.kind !== 'queued-question' || action !== 'open-question') throw stale();
        if (await press(view, 'S-Left') !== 'picker-sent') throw stale();
        for (let n = 0; n < 20; n++) {
          await delay(65);
          if ((await observe())?.card.kind === 'choice') return { changed: true };
        }
        return { changed: false };
      }
      if (action === 'select') {
        if (!Number.isInteger(index) || index < 0 || index >= card.options.length) throw stale();
        let seen = result;
        const step = Math.sign(index - card.selected);
        while (seen.card.selected !== index) {
          const next = seen.card.selected + step;
          if (await press(seen.view, step > 0 ? 'Down' : 'Up') !== 'picker-sent') throw stale();
          for (let n = 0; n < 10; ++n) {
            await delay(55);
            const observed = await observe();
            if (!observed || observed.card.group !== card.group) throw stale();
            if (observed.card.selected === next) { seen = observed; break; }
            if (observed.card.selected !== seen.card.selected) throw stale();
          }
          if (seen.card.selected !== next) throw stale();
        }
        return { changed: true };
      }
      if ((action === 'cancel' && !card.cancel) || (action === 'toggle' && (!card.toggle || card.kind !== 'choice'))
          || (action === 'confirm' && card.kind === 'update'
            && !/^Skip(?: until next version)?$/i.test(card.options[card.selected]))) throw stale();
      const claim = action === 'confirm' ? this.journal.begin('picker-' + key, key, ['picker', card.group]) : null;
      if (claim?.replay) throw stale();
      const sent = await press(view, keys.get(action));
      if (sent === 'picker-skipped') claim?.finish();
      if (sent !== 'picker-sent') throw stale();
      claim?.finish({ submitted: true });
      for (let n = 0; n < 10; ++n) {
        await delay(65);
        const latest = await this.agentScreen(entry.pane, undefined, 0, false, true).catch(() => null);
        if (latest && latest.text !== view.screen.text) {
          const current = await this.picker(entry, latest);
          if (!current || current.card.key !== key) return { changed: true };
        }
      }
      return { changed: false };
    } finally {
      this.terminalControls.delete(pane);
      this.queries.invalidate('sidebarSnapshot');
    }
  }

  async settings(args) {
    const entry = await this.chatAgent(args.agent, args.thread, args.pane, false);
    const adapter = conversationAdapter(entry.kind);
    if (!adapter) throw new Failure(409, 'This Agent does not provide chat settings.');
    const [settings, goal, route] = await Promise.all([adapter.settings(this, entry, args),
      args.summary ? this.observeConversationGoal(entry, adapter) : undefined,
      !args.summary && entry.kind === 'codex' && entry.thread && entry.thread === args.thread
        ? this.queries.read('modelRoute', entry.thread, () => readModelRoute(entry.thread)) : undefined]);
    return { ...settings, ...(goal !== undefined && { goal }), ...(route !== undefined && { lastRoute: route }) };
  }

  async readTerminalSettings(entry, { summary }) {
    const adapter = conversationAdapter(entry.kind);
    const bound = (adapter.terminalOperations || entry.kind === 'pi') && this.agentHistories.get(entry)?.socket;
    const agy = entry.kind === 'antigravity';
    const nativeAgy = agy && !bound && Boolean(entry.thread);
    const operations = bound ? adapter.operations : adapter.terminalOperations || adapter.operations;
    const [screen, profile] = await Promise.all([
      this.agentScreen(entry.pane, undefined, nativeAgy ? antigravityStopScrollback : 0, entry.kind === 'trae', true).catch(() => null),
      adapter.controls?.profile?.(this, entry),
    ]);
    const picker = !bound && (await this.picker(entry, screen))?.card;
    if (picker) return { picker, inputBlock: 'picker', inputReady: false, modelWritable: false, permissionWritable: false };
    const inputBlock = screen && !bound ? adapter.inputBlock?.(screen) : undefined;
    if (inputBlock) return { inputBlock, inputReady: false, modelWritable: false, permissionWritable: false };
    const observation = await adapter.controls?.observe?.(this, entry, summary, screen);
    if (observation?.decision) return { inputReady: false, inputBlock: 'picker', decision: observation.decision,
      interruptTurnId: observation.interruptTurnId, modelWritable: false, permissionWritable: false };
    if (observation?.inputBlock) return { inputBlock: observation.inputBlock, inputReady: false, modelWritable: false, permissionWritable: false };
    const status = observation || (screen && adapter.controls?.read(screen));
    const permission = status?.permission?.id === 'yolo' ? status.permission
      : (!bound && screen && adapter.permissions?.read(screen)) || status?.permission;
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
      ...((agy || bound) && agyInterrupt),
      ...(bound && observation?.steerReady && this.journal.available() && {
        steerReady: true, steerTurnId: observation.steerTurnId, ...(observation.followUpReady && { followUpReady: true }),
      }),
      ...(adapter.runningComposer && { interruptReady: traeComposerCanStop(running),
        steerReady: Boolean(workingScreen && !inputBlock && traeComposerCanStop(running)
          && this.journal.available() && await steeringSocket(this.agentHistories.get(entry), entry.thread)),
        queueReady: Boolean(workingScreen && this.traeQueueExecutable(entry)),
        terminalDraft: composer === 'draft' }),
      ...(agy && !bound && { terminalDraft: composer === 'draft' }),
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
    if (agy || entry.kind === 'pi') {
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
    return { model: status.model, effort: status.effort ?? null, ...(status.label && { label: status.label }) };
  }

  async withNativeAntigravityInput(entry, action, { allowWorking = false, allowFinishedReview = false, steering = false } = {}) {
    if (entry.kind !== 'antigravity') return action();
    const identity = this.agentProcesses.get(entry);
    const current = () => readAntigravitySidecar({ kind: entry.kind, process: identity,
      target: { pane_id: entry.pane.pane } }, this.env);
    const initial = await current();
    const unavailable = () => new Failure(409, 'Check the Antigravity terminal before trying again.', 'agent_composer_unavailable');
    if (steering && !initial?.managed) throw unavailable();
    if (!initial?.managed) {
      // The native CLI's presence lock can identify history even when the
      // Workbench status recorder is temporarily unavailable.
      if (!this.agentHistories.get(entry)?.nativeManaged && await antigravityManagedLaunch(identity) === false) return action();
      throw unavailable();
    }
    const state = isAbsolute(this.env.XDG_STATE_HOME || '') ? join(this.env.XDG_STATE_HOME, 'tmux-agent-workbench') : workbenchState;
    const verify = async () => {
      const sidecar = await current();
      if (sidecar?.status.approvalPending) throw new Failure(409, 'Approve or deny the request in the Antigravity terminal.', 'agy_terminal_approval');
      if (sidecar?.resumeMismatch) throw new Failure(409, 'The Antigravity terminal has not opened the requested conversation.', 'agy_resume_mismatch');
      if (sidecar?.resumePermissionPending) throw new Failure(409, 'Check the restored Antigravity permission in its terminal.', 'agy_resume_permission');
      if (!sidecar?.managed || sidecar.procStart !== initial.procStart) throw unavailable();
      const reviewEnded = Boolean(allowFinishedReview && closeStates.includes(entry.state) && hasThread(entry.thread)
        && (sidecar.workbenchId ?? sidecar.id) === entry.thread && sidecar.reviewObservedAt !== undefined
        && antigravityReviewEnded(sidecar, await this.agentScreen(entry.pane)));
      if (steering && (!sidecar.working || (sidecar.workbenchId ?? sidecar.id) !== entry.thread)) throw unavailable();
      if (!allowWorking && sidecar.status.inputReady === false && !reviewEnded) throw unavailable();
      return { status: sidecar.status, reviewEnded };
    };
    return withAntigravityInput(state, { ...identity, proc_start_ticks: initial.procStart }, async () => {
      const { status, reviewEnded } = await verify();
      return action(status, verify, reviewEnded);
    });
  }

  async deliverLocalSessionPrompt(entry, prompt) {
    const source = this.agentHistories.get(entry);
    if (!source?.socket) return this.withNativeAntigravityInput(entry, (status, verify, reviewEnded) => {
      if (prompt.settings?.permission && status?.permission?.id === 'yolo') {
        throw new Failure(409, 'Start a new Antigravity terminal to change YOLO mode.');
      }
      return this.deliverTerminalPrompt(entry, { ...prompt, ...(prompt.queued || reviewEnded || prompt.images?.length ? { verifyNative: verify } : {}), reviewEnded });
    }, { allowFinishedReview: true, allowWorking: prompt.queued?.running, steering: prompt.queued?.running });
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
    this.queries.invalidate('sidebarSnapshot');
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

  async antigravityConversationModels(entry, platform = process.platform) {
    const identity = this.agentProcesses.get(entry);
    if (!Number.isSafeInteger(identity?.pid) || !await sameProcess(identity)) return [];
    if (platform !== 'linux') {
      // Preserve existing native discovery on platforms without procfs.
      const get = await processEnvironment(identity.pid, this.env);
      const env = { ...this.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
      const home = get('HOME');
      if (home && isAbsolute(home)) env.HOME = home;
      const key = JSON.stringify(['agy-native', identity.pid, identity.started_at_ticks, env.HOME]);
      const models = await this.terminalCatalog(key, () => readAntigravityConversationModels(env));
      return await sameProcess(identity) ? models : [];
    }
    if (!isAbsolute(identity.executable || '')) return [];
    const proc = '/proc/' + identity.pid;
    let executableFile;
    try {
      const [executable, argv, environment] = await Promise.all([
        readlink(proc + '/exe'), readFile(proc + '/cmdline', 'utf8'), readFile(proc + '/environ', 'utf8'),
      ]);
      const clean = (path) => path.replace(/ \(deleted\)$/, '');
      const home = environment.split('\0').find((item) => item.startsWith('HOME='))?.slice(5);
      if (!isAbsolute(home || '') || clean(executable) !== clean(identity.executable)
          || !matchesAntigravityInvocation(executable, argv.split('\0')[0])) return [];
      executableFile = await open(proc + '/exe', 'r');
      const bound = await executableFile.stat();
      const sameExecutable = async () => {
        const [current, currentArgv] = await Promise.all([
          stat(proc + '/exe').catch(() => null), readFile(proc + '/cmdline', 'utf8').catch(() => null),
        ]);
        return current && current.dev === bound.dev && current.ino === bound.ino && currentArgv === argv
          && await sameProcess(identity);
      };
      if (!bound.isFile() || bound.mode & 0o022
          || (bound.uid !== process.getuid?.() && bound.uid !== 0) || !await sameExecutable()) return [];
      const env = { ...this.env, HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
      const key = JSON.stringify(['agy', identity.pid, identity.started_at_ticks, identity.proc_start_ticks, bound.dev, bound.ino, home]);
      const models = await this.terminalCatalog(key, () => readAntigravityConversationModels(env, undefined, executableFile.fd));
      return await sameExecutable() ? models : [];
    } catch {
      return [];
    } finally {
      await executableFile?.close().catch(() => {});
    }
  }

  async operateTerminalMenu(entry, adapter, action, queued) {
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
    const screen = async () => {
      if (queued) await this.verifyQueuedAntigravityEditor(entry, queued);
      const view = await this.agentScreen(pane, undefined, 0, trae);
      if (queued && (view.windowViewers !== 0 || adapter.inputBlock?.(view))) throw unavailable();
      return view;
    };
    const verify = async () => {
      const current = await this.chatAgent(entry.id, entry.thread, pane.key);
      if (queued) await this.verifyQueuedAntigravityEditor(entry, queued, current);
      requireIdleTraeTerminal(current);
      if (current.kind !== entry.kind || !(readyStates.includes(current.state) || current.state === 'unknown') || current.pane.inMode) throw unavailable();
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
    const sendKeys = async (input, composer) => {
      const command = ['send-keys', '-t', pane.pane, ...input];
      if (!queued) return this.tmux(command);
      const guard = composer ? antigravityInputGuard(pane, composer, true) : antigravityInputLocation(pane, await screen(), true);
      await this.verifyQueuedAntigravityEditor(entry, queued);
      const output = await this.tmux(['if-shell', '-F', '-t', pane.pane, guard,
        command.map(tmuxArg).join(' ') + ' ; display-message -p workbench-setting-key', 'display-message -p workbench-setting-skipped']);
      if (output.trim() !== 'workbench-setting-key') throw unavailable();
    };
    const keys = (...keys) => sendKeys(keys);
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
        if (queued) {
          const probe = await this.probeQueuedAntigravityHint(entry, before, screen, queued);
          if (!expected(probe)) throw unavailable();
          return probe;
        }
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
      await sendKeys(['-l', command], before);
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
        const before = await requireEmpty(expected);
        await sendKeys([key], before);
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
      this.queries.invalidate('sidebarSnapshot');
      return result;
    } finally {
      try {
        await verify();
        const current = await screen();
        if (readMenu?.(current)) await keys('Escape');
        else if (commandDraft && ownsDraft(current, commandDraft)) {
          await keys(...Array(commandDraft.length).fill('BSpace'));
        }
      } catch (error) {
        if (error?.code === 'agy_queued_input_unverified') throw error;
      } finally { this.terminalControls.delete(pane.key); }
    }
  }

  async changeTerminalSettings(entry, { model, effort }, adapter, queued) {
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
    await this.operateTerminalMenu(entry, adapter, (menu) => adapter.controls.changeModel(menu, option, effort), queued);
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

  async changeTerminalPermission(entry, { permission }, adapter, queued) {
    const unavailable = () => new Failure(409, 'Could not confirm the permission mode in the Agent terminal.');
    if (adapter.permissions.change) {
      const option = adapter.permissions.options().find(({ id }) => id === permission);
      if (!option) throw new Failure(400, 'Select a permission mode supported by the Agent.');
      await this.operateTerminalMenu(entry, adapter, (menu) => adapter.permissions.change(menu, option), queued);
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
    if (!readyStates.includes(entry.state) || entry.pane.inMode) throw unavailable();
    let current = await read();
    if (!adapter.permissions.options(current).some(({ id }) => id === permission)) {
      throw new Failure(400, 'Select a permission mode supported by the Agent.');
    }
    const seen = new Set();
    while (current.id !== permission && !seen.has(current.id)) {
      const latest = await this.chatAgent(entry.id, entry.thread, entry.pane.key);
      if (latest.kind !== entry.kind || !readyStates.includes(latest.state) || (await read()).id !== current.id) throw unavailable();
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
    this.queries.invalidate('sidebarSnapshot');
    return { permission };
  }

  codexUpdateKey(entry) {
    const { key, session, window } = entry.pane;
    return JSON.stringify([entry.id, entry.thread, key, session, window]);
  }

  async changeCodexUpdate({ agent, thread, pane, ticket, action }) {
    const initial = await this.chatAgent(agent, thread, pane);
    if (initial.kind !== 'codex') throw new Failure(409, 'This Agent is not Codex.');
    const key = this.codexUpdateKey(initial);
    return this.codexUpdates.change(key, ticket, action, async () => {
      const entry = await this.chatAgent(agent, thread, pane);
      if (entry.kind !== 'codex' || this.codexUpdateKey(entry) !== key) {
        throw new Failure(409, 'The Codex update prompt or installation changed.', 'codex_update_changed');
      }
      const screen = await this.codexScreen(entry.pane);
      return { entry, screen, identity: this.agentProcesses.get(entry) };
    });
  }

  async readCodexSettings(entry, { summary }) {
    const screen = await this.codexScreen(entry.pane, true).catch(() => null);
    const picker = (await this.picker(entry, screen))?.card;
    const queued = picker?.kind === 'queued-question';
    if (picker && !queued && picker.kind !== 'update') return { picker, inputBlock: 'picker', inputReady: false, modelWritable: false, permissionWritable: false };
    const terminalDialog = screen ? codexDialog(screen) : null;
    const update = await this.codexUpdates.observe(this.codexUpdateKey(entry), {
      entry, screen, identity: this.agentProcesses.get(entry),
    });
    const block = screen ? codexInputBlock(screen) : undefined;
    const inputBlock = block === 'codex_update' && entry.thread ? null : block;
    if (inputBlock === 'codex_update') {
      return { inputBlock, ...(picker && { picker }), codexUpdate: update, terminalDialog, inputReady: false, modelWritable: false, permissionWritable: false };
    }
    const [models, recorded] = await Promise.all([
      summary ? this.models().catch(() => []) : this.models(),
      entry.thread && this.history.latestSettings(entry.thread).catch(() => null),
    ]);
    const footer = screen && codexSettings(screen.text, screen.cursor, models);
    const model = footer?.model || recorded?.model || null;
    const effort = footer?.effort ?? (model === recorded?.model ? recorded.effort : null);
    const speed = footer?.speed ?? (model === recorded?.model ? recorded?.speed : null);
    const label = models.find((candidate) => candidate.id === model)?.label || model;
    const permission = recorded?.permission || await codexLaunchPermission(this.agentProcesses.get(entry)?.pid);
    const working = summary && entry.state === 'working' && entry.thread && screen && !inputBlock && !terminalDialog;
    const steerReady = Boolean(working && codexComposer(screen) === '' && this.agentProcesses.get(entry)
      && this.journal.available() && await this.queries.read('queue', 'steer/' + entry.thread,
        () => codexSteeringReady(codexControlSocket(this.env), entry.thread)));
    return { model, effort, label, speed, permission, inputBlock, codexUpdate: update, terminalDialog,
      ...(queued && !inputBlock && !terminalDialog && { picker }),
      ...(working && { steerReady, terminalDraft: Boolean(codexComposer(screen)) }),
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
    this.queries.invalidate('sidebarSnapshot');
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
        if (!(allowWorking ? promptStates : readyStates).includes(latest.state) || latest.pane.inMode) {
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

  async conversationDirectory(entry) {
    const target = await this.verify(entry.pane);
    const cwd = (await this.tmux(['display-message', '-p', '-t', target.pane, '#{pane_current_path}'])).trimEnd();
    if (!isAbsolute(cwd)) throw new Failure(409, 'Could not identify the Agent workspace.');
    return cwd;
  }

  async conversationLinkPath(entry, path, message) {
    if (entry.kind !== 'codex' || message === undefined || !validRelativePreviewPath(path)) return path;
    const directory = await this.history.previewDirectory(entry.thread, message, this.agentHistories.get(entry)?.filename);
    return resolve(directory, path);
  }

  async readConversationFile(entry, { path, message, allowOutsideWorkspace, htmlImage, archiveEntry, archiveVersion, download }) {
    const cwd = await this.conversationDirectory(entry);
    const requested = await this.conversationLinkPath(entry, path, message);
    const options = { htmlImage, archiveEntry, archiveVersion, download };
    if (allowOutsideWorkspace === true) return readWorkspaceFile(requested, cwd, { ...options, allowOutsideWorkspace });
    const [repository, roots] = await Promise.all([
      run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
        env: this.env, timeout: 2000, maxBuffer: 16 * 1024,
      }).then(({ stdout }) => stdout.trimEnd()).catch(() => cwd),
      entry.kind === 'codex' && entry.thread ? this.history.previewRoots(entry.thread).catch(() => []) : [],
    ]);
    return readWorkspaceFile(requested, cwd, { ...options, repository: isAbsolute(repository) ? repository : cwd, additionalRoots: roots });
  }

  async resolveFavoriteFile({ agent, thread, pane, path, message }) {
    if (!hasThread(thread) || !validRelativePreviewPath(path)) throw new Failure(400, 'Invalid file path.');
    const entry = await this.chatAgent(agent, thread, pane);
    const cwd = await this.conversationDirectory(entry);
    const absolute = resolve(cwd, await this.conversationLinkPath(entry, path, message));
    await this.chatAgent(agent, thread, pane);
    if (!validAbsolutePreviewPath(absolute)) throw new Failure(400, 'Invalid file path.');
    return { path: absolute };
  }

  async codexCapabilities(entry, { kind }) {
    if (kind === 'commands') return { suggestions: await this.commands(entry) };
    const cwd = await this.conversationDirectory(entry);
    if (kind === 'permissions') {
      const profiles = await readPermissionChoices(this.env, cwd);
      return { profiles: profiles.map(({ id, mode, description }) => ({ id, mode, description })) };
    }
    return { suggestions: await readSkills(this.env, cwd) };
  }

  async commands(entry) {
    const key = entry.pane.key;
    return this.queries.read('commands', key, (previous) => this.discoverCommands(entry, previous || webCommands));
  }

  async discoverCommands(entry, fallback) {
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
    return [...items.values()];
  }

  async changeCodexPermission(entry, { agent, thread, pane, permission }) {
    if (permission === 'mode:yolo' && entry.thread) {
      // A queued selection can outlive a change made in the terminal or at launch.
      const current = await this.history.latestSettings(entry.thread).catch(() => null);
      if (current?.permission?.mode === 'yolo') return { permission };
    }
    const cwd = await this.conversationDirectory(entry);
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
    this.queries.invalidate('sidebarSnapshot');
    let terminalDialog = after ? codexDialog(after) : null;
    // A masked or unfamiliar picker may leave no recognizable text at all.
    // A line diff is safe only if a visible cursor still has a known composer.
    if (!terminalDialog && after && (after.cursorVisible === false
        || (after.cursorVisible === true && !['', text.trim()].includes(codexComposer(after))))) {
      terminalDialog = { kind: 'unknown' };
    }
    if (terminalDialog?.kind === 'replace_goal' && !codexDialogMatchesCommand(terminalDialog, text)) {
      terminalDialog = { kind: 'unknown' };
    }
    const output = after && !terminalDialog ? codexOutput(before.text, after.text) : '';
    const command = text.split(' ', 1)[0].toLowerCase();
    if (after && output.includes("'" + command + "' is disabled while a task is in progress")
        && codexComposer(after) === text.trim()) {
      const target = await this.verify(entry.pane);
      const latest = await this.codexScreen(target);
      if (codexComposer(latest) !== text.trim()) return { output, terminalDialogVersion: 1 };
      // Keep the cursor past the command name so Tab queues the draft in
      // Codex instead of completing the slash menu.
      await this.tmux(['send-keys', '-t', target.pane, '-l', ' ', ';', 'send-keys', '-t', target.pane, 'Tab']);
      const accepted = await this.waitCodexScreen(target, (screen) => codexComposer(screen) === '', 1400);
      if (!accepted) throw new Failure(409, 'Codex did not accept the command.');
      return { queued: true, terminalDialogVersion: 1 };
    }
    return terminalDialog ? { terminalDialog, terminalDialogVersion: 1 } : { output, terminalDialogVersion: 1 };
  }

  async paste(pane, bytes, options = {}) {
    return this.pasteParts(pane, bytes.length ? [bytes] : [], options);
  }

  async pasteParts(pane, parts, { attached = 0, bracketed = false, submit = false, submitKey = 'Enter', check, terminalWatch, guardComposer, guardInput }) {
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
      const screen = await check?.();
      if (screen?.codexGuard) guardInput = () => screen.codexGuard;
      if (!guardComposer && !guardInput) await this.verify(pane);
      // Individual bracketed path pastes let Codex attach each image to the same turn.
      const commands = names.map((name) => ['paste-buffer', '-r', '-d', '-b', name, '-t', pane.pane, ...(bracketed ? ['-p'] : [])]);
      if (submit) commands.push(['send-keys', '-t', pane.pane, submitKey === 'M-m' ? 'M-m' : 'Enter']);
      if (commands.length) {
        if (guardComposer || guardInput) {
          const unattended = guardComposer === 'unattended' || guardComposer === 'running';
          const writtenAfter = Date.now();
          const written = commands.map((command) => command.join(' ')).join(' ; ') + ' ; display-message -p workbench-queued-input';
          const skipped = 'display-message -p workbench-queued-input-skipped';
          const sent = guardInput ? await this.runAntigravityQuestionCommand(pane.pane, guardInput(screen), written, skipped)
            : await this.tmux(['if-shell', '-F', '-t', pane.pane, antigravityInputGuard(pane, screen, unattended, unattended && antigravityIdleLines(screen, attached, guardComposer === 'running')), written, skipped]);
          if (screen?.codexGuard && sent.trim() !== 'workbench-queued-input') {
            if (sent.trim() === 'workbench-queued-input-skipped') {
              throw new Failure(409, 'The Codex question changed before sending.', 'picker_changed');
            }
            throw new Failure(502, 'Check the conversation before retrying.', 'codex_send_unconfirmed');
          }
          if (sent.trim() === 'workbench-queued-input-skipped') {
            if (guardInput) throw changedAntigravityQuestion();
            throw new Failure(409, 'The Antigravity composer changed before input.', unattended
              ? 'agy_queued_input_not_written' : 'agent_composer_unavailable');
          }
          if (sent.trim() !== 'workbench-queued-input') throw new Failure(409, 'The Antigravity composer changed.', 'agent_composer_unavailable');
          return { writtenAfter };
        } else if (terminalWatch?.exclusive) await this.guardedTerminalCommand(terminalWatch, pane, commands.map((command) => command.join(' ')).join(' ; '));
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
    } finally { this.queries.invalidate('sidebarSnapshot'); }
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
    } finally { this.queries.invalidate('sidebarSnapshot'); }
  }

  append(watch, chunk) {
    if (!chunk.length) return;
    // Parse a shadow copy only. Never reply to probes or use terminal output to grant input.
    watch.osc ??= new Osc7501Parser();
    for (const event of watch.osc.push(chunk.toString('latin1')).events) {
      if (event.kind === 'status') watch.programState = event.state === 'clear' ? null : event.state;
    }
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
    const [server, start, , process] = watch.pane.key.split('.');
    const ownClient = `#{&&:#{==:#{session_attached},1},#{==:#{session_attached_list},${watch.clientName}}}`;
    // Callers target the verified pane ID. Check its server and process without
    // a literal '%' that display-message can interpret as a time format.
    const identity = `#{==:#{pid}/#{start_time}/#{pane_pid},${server}/${start}/${process}}`;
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
    // Other ignore-size observers do not control tmux geometry. Restore the
    // original size when they are the only clients left, too; never resize a
    // window controlled by a regular attached client.
    const noSizingClients = `#{||:#{==:#{session_attached},0},#{m/r:^o+$,${panelClients}}}`;
    const originalWindow = `#{&&:#{==:#{session_id},${pane.session}},#{&&:#{==:#{window_id},${pane.window}},#{==:#{window_linked},0}}}`;
    const unchanged = `#{&&:${originalWindow},#{&&:#{==:#{${ownerOption}},${token}},#{&&:#{==:#{window_width}x#{window_height},#{${sizeOption}}},#{&&:${noSizingClients},#{==:#{window-size},${effective}}}}}}`;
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
    const guard = `#{&&:${this.exclusivePanelResizeAllowed(watch)},#{&&:#{==:#{${watch.restoreHook.ownerOption}},${watch.restoreHook.token}},#{&&:#{==:#{pane_width}x#{pane_height},${pane.cols}x${pane.rows}},#{&&:#{==:${windowFormat},${snapshot}},#{==:#{default-size},${defaultSize}}}}}}`;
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
      const modes = `#{==:#{alternate_on}/#{mouse_standard_flag}/#{mouse_button_flag}/#{mouse_all_flag}/#{mouse_sgr_flag}/${target.terminalMode || ''},${alternate}/${standard}/${drag}/${move}/${sgr}/#{pane_mode}}`;
      const guard = `#{&&:${this.terminalClientGuard(watch)},${modes}}`;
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
    this.codexUpdates.cleanup();
    for (const [id, watch] of this.watches) if (watch.closed || Date.now() - watch.seen > ttl) this.watchClose(id);
  }

  close() {
    this.codexUpdates.close();
    this.cliLifecycle.close();
    this.antigravityQueue?.close();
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
    const target = method === 'input' ? { pane: this.watches.get(args.watch)?.pane?.key } : args;
    return this.operations.run(method, target, (keys) => {
      if (method === 'close-target' || method === 'switch-agent' || method === 'switch-agent-handoff') {
        const held = method === 'close-target' && args.scope === 'agent' && args.heldClose;
        const unknown = method === 'close-target' && args.scope === 'agent' && args.unknownQueueClose;
        return this.checkTransition(keys, held && args, unknown && args).then(() => held
          ? this.antigravityQueue.withHeldMessages(held.thread, held.revision, () => this.dispatchRequest(method, args))
          : this.dispatchRequest(method, args));
      }
      return this.dispatchRequest(method, args);
    }, () => this.panes());
  }

  async checkTransition(keys, confirmed, unknown) {
    const catalog = await this.catalog(true);
    if (catalog.snapshotAvailable === false || catalog.catalogStale) {
      throw new Failure(409, 'Refresh the Agent list before closing or switching.');
    }
    const entries = catalog.agents.filter((entry) => keys.has(entry.pane?.key) && !entry.exited);
    if (unknown) {
      const [agent] = entries;
      if (confirmed || entries.length !== 1 || agent.id !== unknown.agent || agent.pane.key !== unknown.pane
          || !['codex', 'traex'].includes(agent.kind) || agent.kind !== unknown.unknownQueueClose.kind
          || !agent.thread || agent.thread !== unknown.unknownQueueClose.thread || !agent.chatFeatures?.queue
          || !closeStates.includes(agent.state) || agent.canClose === false) {
        throw new Failure(409, 'The Agent changed. Review Close Agent again.', 'close_queue_changed');
      }
    }
    if (confirmed) {
      const [agent] = entries;
      if (entries.length !== 1 || agent.id !== confirmed.agent || agent.kind !== 'antigravity'
          || !closeStates.includes(agent.state) || !this.antigravityQueueSource(agent)
          || agent.thread !== confirmed.heldClose.thread) {
        throw new Failure(409, 'The Agent changed. Review Close Agent again.', 'close_queue_changed');
      }
    }
    for (const entry of entries) {
      if (entry.stale || entry.backgroundTasks > 0 || ['working', 'background'].includes(entry.state)) {
        throw new Failure(409, 'Wait for active work and background checks to finish.');
      }
      if (entry.kind === 'codex') {
        const screen = await this.codexScreen(entry.pane, true);
        if (codexComposer(screen)) throw new Failure(409, 'Keep the terminal open until its draft is saved.', 'codex_terminal_draft');
      }
      if (!entry.thread) continue;
      let pending;
      try {
        if (entry.kind === 'antigravity') pending = this.antigravityQueue?.items(entry.thread);
        else if (entry.kind === 'codex' && entry.chatFeatures?.queue) {
          // Never reuse a UI poll here. A queued input can arrive between polls.
          pending = await this.liveCodexQueue(entry);
        } else if (entry.kind === 'traex' && entry.chatFeatures?.queue) {
          pending = (await this.readTraeChatQueue(entry, entry)).items;
        }
      } catch (error) {
        if (unknown && error.code === 'message_queue_unavailable' && error.status === 503) continue;
        throw error;
      }
      if (pending?.length && !confirmed) {
        throw new Failure(409, 'Resolve queued messages before closing or switching the Agent.', 'close_queue_pending');
      }
    }
  }

  dispatchRequest(method, args) {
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
      case 'set-dispatch-model': return this.dispatchModels(args);
      case 'set-machine-cli-default': return this.setMachineCliDefault(args);
      case 'direction-executor-defaults': return this.directionExecutorDefaults(args);
      case 'executor-selection': return this.executorSelection(args);
      case 'kanban-call': return this.kanbanCall(args);
      case 'launch': return this.launch(args);
      case 'add-subdirection': return this.addSubdirection(args);
      case 'move-agent': return this.moveAgent(args);
      case 'peer-handoff': return this.peerHandoff(args);
      case 'agent-switch-options': return this.switchAgent(args);
      case 'switch-agent-handoff': return this.switchAgent(args, true, true);
      case 'switch-agent': return this.switchAgent(args, true);
      case 'order-agent-window': return this.orderAgentWindow(args);
      case 'move-agent-folder': return this.moveAgentFolder(args);
      case 'move-agent-with-handoff': return this.moveAgent(args, true);
      case 'executor-handoff-source': return this.executorHandoffSource(args);
      case 'executor-handoff-target': return this.executorHandoffTarget(args);
      case 'history': return args.archivedKind
        ? this.archivedTranscript(args.thread, args.before, args.archivedKind, args.includeSkills === true)
        : this.transcript(args.agent, args.before, args.thread, args.includeSkills === true, args.questionReceipt);
      case 'chat-queue': return this.chatQueue(args);
      case 'answer-chat-question': return args.action === undefined ? this.answerTraeQuestion(args) : this.answerAntigravityQuestion(args);
      case 'kanban': return this.kanban(args);
      case 'tasks': return this.tasks(args);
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
      case 'cli-lifecycle': return this.cliLifecycle.handle(args);
      case 'acp-decision': return this.decideAcp(args);
      case 'choose-picker': return this.choosePicker(args);
      case 'steer-prompt': return args.nativeAgy === true ? this.steerNativeAntigravity(args) : this.steerPrompt(args);
      case 'prompt': return this.sendPrompt(args.agent, args.thread, args.text, args.pane, args.requestId, args.settings, undefined, undefined, args.protocolVersion);
      case 'prompt-with-images': return this.sendPrompt(args.agent, args.thread, args.text, args.pane, args.requestId, args.settings, args.images, undefined, args.protocolVersion);
      case 'queue-prompt': {
        const agy = ['antigravity', 'antigravity-fenced', 'antigravity-held'].includes(args.defer);
        if (agy) {
          const result = this.queueAntigravityPrompt(args);
          return args.protocolVersion === 1 ? result.then((value) => queueReceipt(args.requestId, 'antigravity', value)) : result;
        }
        if (!hasThread(args.queueTurnId)) throw new Failure(400, 'Invalid TraeX queue request.');
        const result = this.sendPrompt(args.agent, args.thread, args.text, args.pane, args.requestId, args.settings, args.images, args.queueTurnId);
        return args.protocolVersion === 1 ? result.then((value) => queueReceipt(args.requestId, 'traex', value)) : result;
      }
      case 'remove-queued-prompt': return this.manageAntigravityPrompt(args);
      case 'hold-queued-prompt': return this.manageAntigravityPrompt(args, 'hold');
      case 'resume-queued-prompt': return this.manageAntigravityPrompt(args, 'resume');
      case 'interrupt': return this.interrupt(args);
      case 'chat-settings': return this.settings(args);
      case 'codex-update': return this.changeCodexUpdate(args);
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
      case 'read': return this.watchRead(args.watch, args.after).then((frame) => {
        const state = this.watches.get(args.watch)?.programState;
        return state === undefined ? frame : { ...frame, programState: state };
      });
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
    const entry = (await this.catalog(true, [], agent)).agents.find((item) => item.id === agent && item.chat && matchesThread(item, thread));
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
    const entry = (await this.catalog(true, [], agent)).agents.find((item) => item.id === agent && item.chat && matchesThread(item, thread));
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
    const entry = (await this.catalog(true, [], agent)).agents.find((item) =>
      item.id === agent && item.chat && item.kind === 'codex' && matchesThread(item, thread));
    if (!entry?.thread) throw new Failure(404, 'Recorded skill is unavailable.');
    return this.history.skill(entry.thread, Number(message), Number(index), this.agentHistories.get(entry)?.filename);
  }
}
