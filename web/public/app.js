import { decisionForm } from './cli-interactions.js?v=WORKBENCH_CACHE_VERSION';
import { HistoryReplay } from './history-replay.js?v=WORKBENCH_CACHE_VERSION';
import { refreshScheduler, ViewCache, deadline } from './refresh.js?v=WORKBENCH_CACHE_VERSION';
import { agentSections, editAgentSection } from './agent-sections.js?v=WORKBENCH_CACHE_VERSION';
import { mountChangelog } from './changelog.js?v=WORKBENCH_CACHE_VERSION';
import { menuAction, orderMenuActions, peerProfiles, peerHandoffText, canSwitchPeer, hasCliControls } from './menu-order.js?v=WORKBENCH_CACHE_VERSION';
import { chatMath } from './chat-math.js?v=WORKBENCH_CACHE_VERSION';
import { codexGoalMatches } from './codex-dialog-match.js?v=WORKBENCH_CACHE_VERSION';
import { chatQR, renderChatMarkdown } from './chat-qr.js?v=WORKBENCH_CACHE_VERSION';
import { messageFilterLabels, messageFilterType, readMessageFilter, saveMessageFilter } from './message-filter.js?v=WORKBENCH_CACHE_VERSION';
import { directionDescendants, directionForest, hasTransferredExecutor } from './direction-forest.js?v=WORKBENCH_CACHE_VERSION';
import { accessForm, accessLabel } from './access-settings.js?v=WORKBENCH_CACHE_VERSION';
import { AgentRole, DirectionMemberKind, LaunchRole, agentRole, agentRoleLabel, agentRoleTitle, directionWindowTitle, isDirectionOwner } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';
import { actionMenuAnchor, mountSheet, openContextMenu } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { agentListItem } from './agent-list-item.js?v=WORKBENCH_CACHE_VERSION';
import { preserveRecordListFocus, recordListItem, recordStateCounts } from './record-list-item.js?v=WORKBENCH_CACHE_VERSION';
import { mountChatQuestion } from './chat-question.js?v=WORKBENCH_CACHE_VERSION';
import { mountChatQueue } from './chat-queue.js?v=WORKBENCH_CACHE_VERSION';
import { confirmationBoard } from './confirmation-board.js?v=WORKBENCH_CACHE_VERSION';
import { historyQuote, parseQuotedPrompt, quotedImage, quotedPrompt, quoteRole } from './chat-quote.js?v=WORKBENCH_CACHE_VERSION';
import { bindChatSpeed } from './chat-speed.js?v=WORKBENCH_CACHE_VERSION';
import { ChatSession, sameChatTarget } from './chat-session.js?v=WORKBENCH_CACHE_VERSION';
import { ChatState, chatFeatures, deliveryUncertain, isWorkbenchInbox, normalizeHistoryMessage, storedExecutorDraft, workbenchMessage, workbenchMessageSender } from './chat-state.js?v=WORKBENCH_CACHE_VERSION';
import { forgetExecutorView, protectExecutorView, recoverExecutorViews } from './executor-views.js?v=WORKBENCH_CACHE_VERSION';
import { bindComposerFocus } from './composer-focus.js?v=WORKBENCH_CACHE_VERSION';
import { mountFavorites } from './favorites.js?v=WORKBENCH_CACHE_VERSION';
import { imagePreview, mountComposerImages } from './composer-images.js?v=WORKBENCH_CACHE_VERSION';
import { mountCreationProgress } from './creation-progress.js?v=WORKBENCH_CACHE_VERSION';
import { monitorGateway } from './connection.js?v=WORKBENCH_CACHE_VERSION';
import { blockedDirectionExecutors, directionConversations } from './direction-chats.js?v=WORKBENCH_CACHE_VERSION';
import { directionDefaultsForm } from './direction-defaults.js?v=WORKBENCH_CACHE_VERSION';
import { dispatchForm } from './dispatch-form.js?v=WORKBENCH_CACHE_VERSION';
import { activityStatus, animateChange, bindTextareaEnter, button, glyph, make, systemMessageCard, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { mountWorkspaceDetail } from './workspace-detail.js?v=WORKBENCH_CACHE_VERSION';
import { bindMarkdownImage, closeImageViewers, renderMarkdownContent } from './image-viewer.js?v=WORKBENCH_CACHE_VERSION';
import { launchFields } from './launch-fields.js?v=WORKBENCH_CACHE_VERSION';
import { createLinkActions } from './link-actions.js?v=WORKBENCH_CACHE_VERSION';
import { mountRightPanel } from './link-panel.js?v=WORKBENCH_CACHE_VERSION';
import { linkModes, linkPreference, saveLinkPreference, workspaceLink } from './link-policy.js?v=WORKBENCH_CACHE_VERSION';
import { addDiagramButtons } from './mermaid-preview.js?v=WORKBENCH_CACHE_VERSION';
import { defaultUnfoldedTurns, historicalMessageLimits, prepareMessageFold, refreshMessageFolds } from './message-fold.js?v=WORKBENCH_CACHE_VERSION';
import { mountToolDetails, paintMessageThought, paintMessageTools } from './message-tools.js?v=WORKBENCH_CACHE_VERSION';
import { canCreateDirection, newAgentForm } from './new-agent-form.js?v=WORKBENCH_CACHE_VERSION';
import { kanbanAssignee, kanbanBoard, kanbanCard, kanbanTaskDetails, kanbanTaskHref,
  taskAssigneeNode, taskHref, taskStateLabel, taskStates } from './kanban-board.js?v=WORKBENCH_CACHE_VERSION';
import { modelPickerOption, mountPicker } from './picker.js?v=WORKBENCH_CACHE_VERSION';
import { mountPinOrder, sessionPinKey } from './pin-order.js?v=WORKBENCH_CACHE_VERSION';
import { mountPinnedLists } from './pinned-list.js?v=WORKBENCH_CACHE_VERSION';
import { mountNotifications } from './notifications.js?v=WORKBENCH_CACHE_VERSION';
import { authenticatePasskey, browserSignInLauncher } from './passkey-auth.js?v=WORKBENCH_CACHE_VERSION';
import { completionFromHash, findCompletionAgent } from './push-route.js?v=WORKBENCH_CACHE_VERSION';
import { mountPushSettings } from './push-settings.js?v=WORKBENCH_CACHE_VERSION';
import { mountBrandingSettings } from './branding-settings.js?v=WORKBENCH_CACHE_VERSION';
import { mountSettings } from './settings-dialog.js?v=WORKBENCH_CACHE_VERSION';
import { mountDispatchModels } from './dispatch-models.js?v=WORKBENCH_CACHE_VERSION';
import { mountUsageSettings } from './usage-settings.js?v=WORKBENCH_CACHE_VERSION';
import { mountScrollableContainer, observeManualScroll } from './scrollable.js?v=WORKBENCH_CACHE_VERSION';
import { shortcuts } from './shortcuts.js?v=WORKBENCH_CACHE_VERSION';
import { changeSelection, filterSection, matchesSelection, mountStateFilters } from './state-filters.js?v=WORKBENCH_CACHE_VERSION';
import { subdirectionForm } from './subdirection-form.js?v=WORKBENCH_CACHE_VERSION';
import { mountTaskList, taskSortOptions } from './task-list.js?v=WORKBENCH_CACHE_VERSION';
import { mountSideTerminal, TerminalView } from './terminal.js?v=WORKBENCH_CACHE_VERSION';
import { mountTooltips } from './tooltips.js?v=WORKBENCH_CACHE_VERSION';
import { WorkspaceChanges } from './workspace-changes.js?v=WORKBENCH_CACHE_VERSION';
import { fitVisualViewport, mountWorkspaceLayout, singleColumnQuery } from './workspace-layout.js?v=WORKBENCH_CACHE_VERSION';
import { clearSidebarExpansion, clearWorkspaceViews, parseWorkspacePath, readSidebarExpansion,
  readWorkspaceOptions, readWorkspaceView, writeSidebarExpansion, writeWorkspaceOptions,
  writeWorkspaceView } from './workspace-route.js?v=WORKBENCH_CACHE_VERSION';
import { mountWorkspaceSearch } from './workspace-search.js?v=WORKBENCH_CACHE_VERSION';

const { language, messages } = WORKBENCH_LOCALE;
const autoSizeComposer = CSS.supports('field-sizing', 'content');
const appVersion = 'WORKBENCH_CACHE_VERSION';
const sourceRevision = WORKBENCH_SOURCE_REVISION;
const plurals = new Intl.PluralRules(language);
const kanbanTime = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' });
const messageTime = new Intl.DateTimeFormat(language, { timeStyle: 'short' });
const messageTimeExact = new Intl.DateTimeFormat(language, { year: 'numeric', month: 'short', day: 'numeric',
  hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
const durationUnits = [['hour', 3600], ['minute', 60], ['second', 1]].map(([unit, size]) =>
  [size, new Intl.NumberFormat(language, { style: 'unit', unit, unitDisplay: 'narrow' })]);
const byId = (id) => document.getElementById(id);
const app = byId('app');
const hideTooltip = mountTooltips();
const overlay = byId('overlay');
const pickerDialog = byId('picker-dialog');
const kanbanBoardDialog = byId('kanban-board-dialog');
const kanbanBoardSheet = mountSheet(kanbanBoardDialog);
const kanbanTaskDialog = byId('kanban-task-dialog');
const settingsDialog = byId('settings-dialog');
const settingsTrigger = byId('settings-trigger');
settingsTrigger.dataset.tooltip = t('settings') + ' · ' + shortcuts.settings.label;
settingsTrigger.setAttribute('aria-keyshortcuts', shortcuts.settings.aria);
byId('send').setAttribute('aria-keyshortcuts', shortcuts.submitText);
const searchDialog = byId('workspace-search');
const mainSheet = mountSheet(overlay);
const messageFilterSheet = mountSheet(byId('message-filter-dialog'), { root: app });
const createWithProgress = mountCreationProgress({
  t, refresh, isOpen: (form) => mainSheet.isOpen && form.isConnected, close: closeSheet,
});
const pickerSheet = mountPicker(pickerDialog, { root: app, choice });
const setPicker = pickerSheet.set;
const kanbanTaskSheet = mountSheet(kanbanTaskDialog);
const connectionOverlay = byId('connection-overlay');
const disconnectedSignOut = byId('disconnected-signout');
const logoutKey = 'workbench.logout-pending';
const sessionEndedKey = 'workbench.session-ended';
const sessionViewKey = 'workbench.session-view';
const mobile = window.matchMedia(singleColumnQuery);
const appWindowMode = window.matchMedia('(display-mode: standalone), (display-mode: window-controls-overlay)');
const isAppWindow = () => appWindowMode.matches || navigator.standalone === true;
const chatInput = byId('chat-input');
const chatForm = byId('chat-form');
const paintChatQuestion = mountChatQuestion(byId('chat-question'), { t, openTerminal: openActiveTerminal, answer: answerChatQuestion,
  discardReview(id) {
    const question = chatSession.view?.transcript.question;
    if (question?.id === id) delete question.review;
  } });
const chatScroll = mountScrollableContainer(byId('history'), { fadeBelow: true, followBottom: true });
const scrollComposer = document.querySelector('.composer-wrap');
new ResizeObserver(() => {
  byId('history').style.setProperty('--composer-height', `${scrollComposer.offsetHeight}px`);
}).observe(scrollComposer);
const workspace = byId('workspace');
const agentGroups = byId('groups');
let closedAgentCount = 0;
let revealKey = '';
let filterException = '';
function clearAgentReveal() { revealKey = filterException = ''; }
const sidebarSections = agentSections({
  t, root: agentGroups, onFilter: clearAgentReveal, paint: paintCollection, canWrite: () => canWrite(), mountSectionMenu, sectionStates,
});
function sectionStates(items) {
  const counts = new Map();
  for (const { agent, machine } of items) {
    if (agent.terminatedAt || agent.stale || machineStatus(machine)) continue;
    counts.set(agent.state, (counts.get(agent.state) || 0) + 1);
  }
  const machine = items.every((item) => item.machine === items[0].machine) ? items[0]?.machine : null;
  return states.filter((state) => state !== 'idle' && counts.has(state)).map((state) => ({
    state, count: counts.get(state), name: stateNames[state], color: stateToken(state, machine),
  }));
}
function mountSectionMenu(row, controls, header, name, isolate, ended, summary) {
  const menu = itemMenu(row, (anchor, trigger) => {
    const actions = [];
    const run = (action) => { mainSheet.close(); action(); };
    if (summary.length) actions.push(recordStateCounts(summary, true));
    if (!header.disabled) {
      const expanded = header.getAttribute('aria-expanded') === 'true';
      actions.push(menuChoice('organize', expanded ? 'collapse-diagram' : 'expand-diagram',
        t(expanded ? 'collapseSession' : 'expandSession', { session: name }), '', () => run(() => header.click())));
    }
    if (isolate) actions.push(menuChoice('organize', 'grouped-sort', t('expandOnlyGroup'), '', () => run(isolate)));
    if (ended.length) actions.push(menuChoice('close', 'dismiss-records', t('dismissClosedAgents'),
      t('endedRecordCount', { count: ended.length }), () => confirmDismissClosed(ended, trigger)));
    actionSheet(name, actions, anchor, trigger);
  }, controls);
  menu.setAttribute('aria-label', name + ' · ' + t('moreActions'));
}
const agentPins = byId('agent-pins');
const agentRows = byId('agent-rows');
const moveSources = new WeakMap();
const pendingAgentMoves = new Set();
let agentDrag;
let highlightedDirection;
const listScroll = new Map();
const agentScrollAreas = [agentGroups, agentPins];
const taskPins = byId('task-pins');
const listAreas = {
  agents: agentScrollAreas, sessions: agentScrollAreas,
  kanban: [byId('task-rows'), taskPins], favorites: [byId('favorite-rows')],
};
for (const [list, pins] of new Set(Object.values(listAreas))) {
  mountScrollableContainer(list, {
    balanceInline: true,
    gutterSource: () => pins && list.hasAttribute('data-pin-scroll') ? pins : list,
  });
}
mountPinnedLists(byId('pinned-visible-rows'), [agentPins, taskPins], revealAgentRow);

// Wait for sticky heights and route scroll restoration. Never move DOM focus
// or scroll the surrounding workspace, and consume each navigation only once.
function revealAgentRow(pins) {
  if (pins !== agentPins || !revealKey || route !== 'agents' || activeKey !== revealKey
      || !agentGroups.clientHeight) return;
  const row = agentGroups.querySelector('.record-open[aria-current="true"]')?.closest('.record-row');
  if (!row) return;
  const pinned = pins.contains(row);
  const list = pinned ? pins : agentGroups;
  const header = pinned ? row.closest('.pinned-records')?.querySelector('.subheading')
    : row.closest('.group')?.querySelector('.group-header');
  const area = list.getBoundingClientRect();
  const top = area.top + (pinned ? 0 : pins.offsetHeight + pins.nextElementSibling.offsetHeight) + (header?.offsetHeight || 0);
  const bounds = row.getBoundingClientRect();
  if (bounds.top < top) list.scrollTop += bounds.top - top;
  else if (bounds.bottom > area.bottom) list.scrollTop += bounds.bottom - area.bottom;
  revealKey = '';
}
const workspaceLayout = mountWorkspaceLayout(workspace);
const markdownOptions = { html: false, breaks: true, linkify: true };
const markdown = window.markdownit(markdownOptions);
const fileMarkdown = window.markdownit(markdownOptions);
const chatMarkdown = window.markdownit(markdownOptions).use(chatMath, window.katex).use(chatQR);
const selectionMarkdown = window.markdownit(markdownOptions).use(chatMath, null);
fileMarkdown.validateLink = (href) => markdown.validateLink(href) || (/^file:/i.test(href) && Boolean(workspaceLink(href)));
chatMarkdown.validateLink = fileMarkdown.validateLink;
let linkMode = linkPreference();
const kanbanEmptyLanesKey = 'workbench.kanban.show-empty-lanes';
const unfoldedTurnsKey = 'workbench.chat.unfolded-turns';
const largeTouchButtonsKey = 'workbench.appearance.large-touch-buttons';
let showEmptyKanbanLanes = false;
let unfoldedTurns = defaultUnfoldedTurns;
try { showEmptyKanbanLanes = localStorage.getItem(kanbanEmptyLanesKey) === 'true'; } catch {}
try {
  document.documentElement.toggleAttribute('data-large-touch-buttons', localStorage.getItem(largeTouchButtonsKey) === 'true');
} catch {}
try {
  const saved = localStorage.getItem(unfoldedTurnsKey);
  if (saved !== null && /^\d+$/.test(saved) && Number.isSafeInteger(Number(saved))) unfoldedTurns = Math.max(1, Number(saved));
} catch {}
const macChromiumApp = window.matchMedia('(display-mode: standalone)').matches
  && /^mac/i.test(navigator.userAgentData?.platform || navigator.platform)
  && /\b(?:Chrome|Edg)\//.test(navigator.userAgent);
const postAuth = (path, payload) => api(path, 'POST', payload);
const openBrowserSignIn = macChromiumApp
  ? browserSignInLauncher(postAuth, () => checkConnection(), t('browserTabBlocked')) : null;
const loopback = location.protocol === 'http:' && location.hostname === 'localhost';
const connectionError = t(loopback ? 'sshTunnelUnavailable' : 'gatewayUnavailable');
const stateNames = { background: t('background'), idle: t('idle'), blocked: t('blocked'), working: t('working'), done: t('done'), unknown: t('unknownStatus') };
const nodeStates = { pending: t('pending'), offline: t('offline'), online: t('online') };
const agentProviders = {
  codex: { name: 'Codex', mark: 'chatgpt.svg' },
  claude: { name: 'Claude Code', mark: 'claude.svg' },
  opencode: { name: 'OpenCode', mark: 'opencode.svg' },
  trae: { name: 'Trae', mark: 'trae.png' },
  pi: { name: 'Pi', mark: 'pi.svg', observationOnly: true },
  antigravity: { name: 'Antigravity', mark: 'antigravity.svg', observationOnly: true },
  dsh: { name: 'DeepSeek Harness', mark: 'dsh.svg', observationOnly: true },
};

function agentProvider(kind) {
  const key = kind === 'traex' ? 'trae' : kind;
  return Object.hasOwn(agentProviders, key) ? agentProviders[key] : null;
}

function agentKindName(kind) {
  return kind === 'shell' ? t('terminal') : agentProvider(kind)?.name;
}
const labels = { agents: t('agents'), kanban: t('tasks'), sessions: t('sessions'), favorites: t('favorites') };
const navigationIcon = (name) => name === 'favorites' ? 'priority-sort' : name;
const agentSortOptions = {
  grouped: { label: 'groupByTag', icon: 'grouped-sort' },
  prioritized: { label: 'prioritized', icon: 'priority-sort' },
};

const states = ['blocked', 'done', 'working', 'background', 'idle'];
const agentStates = [...states, 'closed'];
const sessionStates = [...states, 'unknown'];
const stateRoles = { blocked: 'alert', done: 'info', working: 'warning', background: 'backgroundTask', idle: 'accent', unknown: 'muted' };
const stateAnsi = { blocked: 1, done: 4, working: 3, background: 5, idle: 2 };

let signedIn = false;
let accessRole = 'owner';
let accessView = null;
let accessNodes = null;
let activityGrant;
let localAccess = true;
const canWrite = () => accessRole !== 'viewer';
const canNavigate = (name) => Object.hasOwn(labels, name)
  && (name !== 'kanban' || localAccess) && (name !== 'favorites' || signedIn && accessRole === 'owner');

function viewFor(session) {
  return session.viewId || (session.loopback ? 'loopback' : 'signed-in');
}

function applyAccess(session) {
  if (session?.authenticated !== true) return;
  accessView = viewFor(session);
  accessRole = session.role || 'owner';
  const nodes = session.nodes?.slice().sort();
  const grant = JSON.stringify([accessView, accessRole, nodes]);
  const grantChanged = grant !== activityGrant;
  if (grantChanged) {
    activityGrant = grant;
    accessNodes = nodes ? new Set(nodes) : null;
    clearActivityAccess();
  }
  localAccess = !accessNodes || accessNodes.has('local');
  document.documentElement.dataset.workbenchAccess = accessRole;
  byId('settings-account').hidden = session.loopback === true;
  byId('settings-passkey-management').hidden = accessRole !== 'owner';
  byId('kanban-empty-lanes-row').hidden = !localAccess;
  document.querySelector('.settings-section.usage').hidden = !localAccess;
  if (grantChanged && signedIn) {
    rightPanel.resetFavorites();
    usageSettings.update();
    favorites.reset();
    if (!canNavigate(route)) selectWorkspaceLocation(new URL(location.href));
    else favorites.availabilityChanged();
    const activity = chatActivityContext();
    chatQueue.setTarget(activity.queue ? activity.target : null, activity.queue);
    paintChatActivity(activity);
    paintChatIssues();
  }
}

let directSession = false;
let logoutPending = Boolean(sessionMarker(logoutKey));
let logoutRequest = false;
let browserSignInRequested = false;
let disconnected = false;
let reconnectWorkspace = false;
let checkedSession = false;
let authGeneration = 0;
let sessionRequests = new AbortController();
let route = 'startup';
let scope = 'all';
let sharedDirections = false;
let executorPlacements = false;
let directionAssignments = [];
let opened = false;
let viewRevision = 0;
let machines = [];
let machinePaletteIndexes = new Map();
let overview = '';
let active = null;
let activeKey = '';
let refreshing = 0;
let syncing = false;
const scheduler = refreshScheduler({
  workspace: () => { pollCliOperation?.(); return refresh(); }, board: refreshBoard, activity: refreshActivity,
  enabled: () => signedIn && !disconnected && accessRole === 'owner',
});
let installPrompt;
let enrollment = readEnrollment();
const historyViews = new Map();
let pendingWorkspaceView;
const selection = new Map();
const selectedPane = new Map();
const workspaceChanges = new WorkspaceChanges();
const selectedAgentStates = new Set();
const selectedMachines = new Set();
const selectedSessionStates = new Set();
const selectedTaskStates = new Set();
const legacyHiddenMachines = new Set();
let onlyUnsent = false;
let unsentPaintScheduled = false;
const unsentBadgeKeys = new Set();
const unsentBadgePrefix = 'workbench-chat-v1/unsent-badge/';
let agentTreeMode;
const expandedTeams = new Set();
const expandedSessions = new Set();
const expandedPinnedSessions = new Set();
const expandedSessionWindows = new Map();
const chatState = new ChatState(() => localStorage, refreshUnsentAgents);
const chatSession = new ChatSession();
let archivedExecutorDraft;
const executorViews = new Map();
let executorRecovery;
let executorRecoveryAt = 0;
const chatActivityTrigger = byId('chat-activity');
const chatTasksTrigger = byId('chat-tasks');
const chatHeaderTerminal = byId('chat-header-terminal');
const chatMenu = byId('chat-menu');
const hiddenMessageTypes = readMessageFilter(() => sessionStorage);
const detailBar = chatHeaderTerminal.parentElement;
const confirmationBoards = new Map();
const chatReadIssues = new Map();
const activityTaskReads = new Map();
let openChatActivity;
let updateConversationSwitcher;
let openKanbanBoard;
let taskSelection;
let taskDetails;
let kanbanTaskView;
let kanbanConfirmationReturn;
let visibleConfirmationContext;
const chatQueue = mountChatQueue({
  t,
  read: (target, signal) => api(pathWith('/api/chat-queue', target), 'GET', null, signal),
  changed: paintChatActivity,
  renderItem: renderQueuedMessage,
});
const speedRequests = new Set();
const chatSpeed = byId('chat-speed');
const syncSpeedControl = bindChatSpeed(chatSpeed, changeChatSpeed);
let displayedDraftQuote;
const suggestionCache = new ViewCache();
let suggestionIndex = 0;
let suggestionItems = [];
let suggestionPreview;
let composingPrompt = false;
const stopRequests = new Map();
const pendingCompletionReads = new Set();
const terminalModeRequests = new Map();
let settingsEditor = null;
const terminalPanel = byId('term');
const detailTerminalActions = byId('detail-terminal-actions');
const sideTerminalTemplate = terminalPanel.cloneNode(true);
const terminalView = new TerminalView(terminalPanel, {
  translate: t, mobile, available: () => !disconnected, requirePasskey, agentColor: terminalAgentColor,
  reportError: toast, onActivity: acknowledgeTerminalActivity,
});
detailTerminalActions.append(terminalPanel.querySelector('.terminal-actions'));
let suppressHoldClick = false;
let rightPanel;
const createButton = byId('new-agent');
const previewToggle = byId('toggle-link-panel');
const favorites = mountFavorites(byId('favorite-rows'), {
  createButton, previewToggle, api, t, notify: toast,
  canAccess: () => signedIn && accessRole === 'owner', available: () => !disconnected,
  isActive: () => route === 'favorites',
  openEditor: (form) => showSheet(t('favoriteAddLink'), [form], {
    anchor: createButton, trigger: createButton, adaptive: true,
  }),
  isEditorOpen: (form) => mainSheet.isOpen && mainSheet.invoker === createButton && overlay.contains(form),
  closeEditor: mainSheet.close,
  mountMenu: itemMenu, showMenu: actionSheet, closeMenu: mainSheet.close, dismissMenu: dismissRecordMenu, choice,
  openFavorite: (item, trigger) => rightPanel.openFavorite(item, trigger),
  activeFavorite: () => route === 'favorites' ? rightPanel?.activeFavorite() : undefined,
});
const chatLinkTargets = new WeakMap();
const linkActions = createLinkActions({ t, showMenu: actionSheet, closeMenu: closeSheet, notify: toast, favorites,
  target: chatLinkTarget,
  async resolveFile(target, path) {
    try {
      return await api('/api/file-preview', 'POST', { ...target, path, resolveFavorite: true });
    } catch (error) {
      if (error.code !== 'unsupported_node_operation') throw error;
      return api('/api/file-preview', 'POST', { ...target, path });
    }
  } });
const rightPanelElement = byId('link-panel');
const detailElement = byId('detail');
const previewOptions = {
  t, markdown, fileMarkdown, getMode: () => linkMode, onUnauthorized: requirePasskey, fullScreen: mobile, onHold,
  onTabMenu: linkActions.openTab,
  readFile: (target, path, options, signal) => api('/api/file-preview', 'POST', { ...target, path, ...options }, signal),
  downloadFile: (target, path, offset, version) => api('/api/file-download', 'POST', { ...target, path, offset, version }),
};
rightPanel = mountRightPanel(rightPanelElement, previewToggle, {
  ...previewOptions, onVisibilityChange: updateRightPanelHistory, onLayoutChange: workspaceLayout.refresh,
  workspaceWelcome: byId('workspace-welcome'),
  onKeydown(event) {
    if (handleCloseView(event)) {
      if (isAppWindow()) event.stopPropagation();
    } else if (event.key === 'Escape') handlePreviewEscape(event);
  },
  mountTerminal: mountChatTerminal,
  onTerminalChange: rememberPanelTerminal,
  onTabsChange: favorites.previewChanged,
  canToggleAgent: () => route === 'agents' && Boolean(active),
  agentFocus: () => byId(active && (opened || !mobile.matches) ? 'detail-name' : 'list-heading'),
  favoriteFocus: favorites.focusTarget,
});
const workspaceDetail = mountWorkspaceDetail(detailElement, { back, close: closeWorkspaceDetail });
const notifications = mountNotifications(app, { t, openAgent: openCompletedAgent, reloadApp: () => location.reload() });
const pushSettings = mountPushSettings(settingsDialog, { api, t, worker: () => appWorker });
const brandingSettings = mountBrandingSettings(settingsDialog, { api, t, canEdit: () => accessRole === 'owner' });
const dispatchModels = mountDispatchModels(byId('dispatch-models-section'), {
  api, t, setPicker, showSheet, closeSheet, toast, machines: () => machines, canEdit: () => accessRole === 'owner',
});
const usageSettings = mountUsageSettings(settingsDialog, {
  api, t, language, canRead: () => signedIn && localAccess, canWrite: () => localAccess && canWrite(),
});
const stateFilters = mountStateFilters(byId('state-filter-slot'), {
  showAll: t('showAll'),
  onChange(group, state) {
    if (group === 'tags') return sidebarSections.change(state);
    clearAgentReveal();
    if (group === 'machine') {
      // Translate old exclusions only when the user edits the machine filter.
      // Until then, newly discovered machines still follow the old preference.
      if (legacyHiddenMachines.size) {
        for (const { id } of scopedMachines()) selectedMachines.add(id);
        legacyHiddenMachines.clear();
      }
      changeSelection(selectedMachines, state);
      saveWorkspaceOptions();
      if (route === 'kanban') {
        taskList.render();
        openKanbanBoard?.reset();
        openKanbanBoard?.updateScopeName();
      } else paintWorkspace();
      return;
    }
    if (group === 'message') {
      onlyUnsent = state !== undefined && !onlyUnsent;
      saveWorkspaceOptions();
      paintStateFilters();
      paintCollection();
      return;
    }
    const selected = route === 'kanban' ? selectedTaskStates : route === 'sessions' ? selectedSessionStates : selectedAgentStates;
    changeSelection(selected, state);
    saveWorkspaceOptions();
    if (route === 'kanban') taskList.render();
    else paintWorkspace();
    if (route === 'agents') refresh(true);
  },
});
const toolDetails = mountToolDetails(byId('tool-detail'), {
  t, readResult: (context, tool) => api(pathWith('/api/history-tool-result', {
    ...context, call: tool.id, result: tool.resultOffset,
  })),
});
const workspaceSearch = mountWorkspaceSearch(searchDialog, byId('search-trigger'), {
  t, language,
  canOpen: () => signedIn && !disconnected,
  beforeOpen() {
    closeTransientPanels();
    appSettings.close();
  },
  commands: [
    ...Object.keys(labels).map((name) => ({
      key: 'go-to-' + name, label: () => t('goToView', { view: labels[name] }), icon: navigationIcon(name),
      available: () => canNavigate(name),
      run: () => navigate(name),
    })),
    {
      key: 'focus-composer', label: 'commandFocusComposer', icon: 'reply',
      available: () => route === 'agents' && canWrite() && !(mobile.matches && rightPanel.isOpen)
        && !chatInput.disabled && chatInput.getClientRects().length > 0,
      run: () => focus('chat-input'),
    },
    {
      key: 'close-terminal', label: 'commandCloseTerminal', icon: 'terminal',
      available: () => rightPanel.hasActiveTerminal,
      run: rightPanel.closeCurrentTab,
    },
  ],
  openRecord: openSearchResult,
  machines: scopedMachines,
  canSearchTasks: () => localAccess,
  taskScope: () => JSON.stringify([taskMachineScope(), [...selectedMachines].sort(), [...legacyHiddenMachines].sort()]),
  readTasks(scopeKey) {
    const [node, selected, hidden] = JSON.parse(scopeKey);
    const query = new URLSearchParams(node === 'all' ? {} : { node });
    for (const id of selected) query.append('showMachine', id);
    for (const id of hidden) query.append('hideMachine', id);
    return api('/api/kanban/index' + (query.size ? '?' + query : ''));
  },
  mark: ({ kind, route }) => agentTag(kind, route),
});
const changelog = mountChangelog(byId('changelog-dialog'), { api, t, revision: sourceRevision, canOpen: () => signedIn });
byId('changelog-open').addEventListener('click', (event) => { appSettings.close(); changelog.open(event.currentTarget); });
const appSettings = mountSettings(settingsDialog, {
  canOpen: () => signedIn && !disconnected,
  beforeOpen() {
    closeTransientPanels();
    workspaceSearch.close();
  },
  onOpen() {
    configureSettings();
    dispatchModels.refresh();
    brandingSettings.refresh();
    usageSettings.open();
    if (!byId('settings-account').hidden && accessRole === 'owner') loadKeys();
    pushSettings.refresh();
  },
});
const composerImages = mountComposerImages(byId('attach-image'), byId('image-picker'), chatInput, byId('draft-images'), {
  t, context: imageContext, getImages: (key) => chatState.draftImages(key),
  canAttach: () => Boolean(chatSession.view) && !disconnected && !chatSession.busy,
  setImages(key, images) {
    if (!signedIn) return;
    chatState.saveDraft(key, chatState.draft(key), undefined, images);
    if (imageContext() === key) paintComposer();
  },
  onUpdate() { if (imageContext()) paintComposer(); },
  onError: toast,
});
const taskList = mountTaskList(byId('task-rows'), {
  t, selectedStates: selectedTaskStates,
  read: () => api('/api/tasks'),
  includesTask,
  writePin: (id, pinned) => api('/api/tasks/' + id + '/pin', 'POST', { pinned }),
  movePin: (edit) => api('/api/tasks/pin-order', 'POST', edit),
  openPinMenu: showPinMoveMenu,
  openTask: (task) => selectTask(String(task.id), task.title),
  mountMenu: (row, actions, task, togglePin) =>
    itemMenu(row, (anchor, trigger) => showTaskMenu(task, togglePin, anchor, trigger), actions),
  dismissMenu: dismissRecordMenu,
  focusFallback: byId('list-heading'),
  onTasks: refreshTaskSummaries,
  onError: toast,
  onFilterChange: paintStateFilters,
  onSortChange: paintSidebarSort,
});
const invalidateComposerFocus = bindComposerFocus(chatInput, {
  canEdit: () => route === 'agents' && canWrite() && supportsChat() && !disconnected
    && !(mobile.matches && rightPanel.isOpen)
    && !mainSheet.isOpen && !pickerSheet.isOpen && !kanbanBoardSheet.isOpen && !kanbanTaskSheet.isOpen
    && !workspaceSearch.isOpen && !appSettings.isOpen,
  dialogs: [overlay, pickerDialog, kanbanBoardDialog, kanbanTaskDialog, settingsDialog, searchDialog],
});

function t(key, values = {}) {
  const message = messages[key];
  const template = typeof message === 'string' ? message : message[plurals.select(values.count)] || message.other;
  return template.replace(/\{(\w+)\}/g, (_match, name) => values[name]);
}

function status(id, message = '') {
  const element = byId(id);
  element.textContent = message;
  element.hidden = !message;
}

function toast(message, urgent = false) { if (signedIn) notifications.feedback(message, urgent === true); }

function closeError(error) {
  const reason = ['close_queue_changed', 'close_queue_pending'].includes(error.code)
    ? t('closeQueueChanged') : error.message;
  return t('closeFailedReason', { reason });
}

function sessionMarker(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
}

function nextAuthGeneration() {
  authGeneration++;
  clearActivityAccess();
  reconnectWorkspace = false;
  sessionRequests.abort();
  sessionRequests = new AbortController();
}

function readEnrollment() {
  const invite = new URLSearchParams(location.hash.slice(1)).get('invite');
  if (invite) history.replaceState(history.state, '', location.pathname + location.search);
  return invite;
}

async function api(path, method = 'GET', payload = null, signal, workspaceTag) {
  const logout = path === '/api/logout';
  const authenticating = path === '/api/session' || path.startsWith('/api/auth/');
  if (disconnected) throw new Error(connectionError);
  if (!logout && (logoutPending || (!signedIn && !authenticating))) {
    throw new DOMException('', 'AbortError');
  }
  const generation = authGeneration;
  const timeout = AbortSignal.timeout(path.startsWith('/api/agent-switch') ? (method === 'POST' ? 55_000 : 27_000)
    : path.startsWith('/api/usage') ? 27_000 : path === '/api/chat-question' ? 50_000 : 13_000);
  const ensureCurrent = () => {
    signal?.throwIfAborted();
    if (!logout && generation !== authGeneration) throw new DOMException('', 'AbortError');
  };
  const failed = (error) => {
    ensureCurrent();
    if (!logout) checkConnection();
    throw new Error(error.name === 'TimeoutError' ? t('requestFailed') : connectionError, { cause: error });
  };
  const signals = logout ? [timeout] : [sessionRequests.signal, timeout];
  if (signal) signals.push(signal);
  const response = await fetch(path, {
    method,
    headers: {
      ...(method !== 'GET' && { 'content-type': 'application/json' }),
      ...(workspaceTag !== undefined && { 'x-workbench-executor-views': '2', 'x-workbench-catalog': '1',
        ...(/^"[a-f0-9]{64}"$/.test(workspaceTag) && { 'if-none-match': workspaceTag }) }),
      ...(/^\/api\/(?:kanban|tasks)(?:[/?]|$)/.test(path) && { 'x-workbench-task-states': '2' }),
    },
    body: method === 'GET' ? undefined : JSON.stringify(payload || {}),
    cache: 'no-store',
    redirect: path === '/api/session' ? 'error' : 'follow',
    signal: AbortSignal.any(signals),
  }).catch(failed);
  ensureCurrent();
  if (response.status === 401) {
    if (signedIn && !logout) requirePasskey();
    throw Object.assign(new Error(t('passkeyRequired')), { status: 401 });
  }
  const workspace = workspaceTag !== undefined && {
    changes: response.headers.get('x-workbench-changes') === '1',
    tag: response.headers.get('etag'), pending: response.headers.get('x-workbench-catalog-pending') === '1',
  };
  if (response.status === 304 && workspaceTag && workspace.tag === workspaceTag) return workspace;
  const data = await response.json().catch(() => {
    ensureCurrent();
    throw Object.assign(new Error(t('requestFailed')), { status: response.status });
  });
  ensureCurrent();
  if (!response.ok) {
    const error = new Error(data?.code === 'kanban_cancelled_unsupported'
      ? t('kanbanUpgradeForCancelled') : data?.error || t('requestFailed'));
    error.status = response.status;
    error.code = data?.code;
    throw error;
  }
  return workspace ? { ...workspace, result: data } : data;
}

function placeConnectionOverlay() {
  const layer = kanbanTaskDialog.open ? kanbanTaskDialog : kanbanBoardDialog.open ? kanbanBoardDialog : pickerDialog.open ? pickerDialog
    : overlay.open ? overlay : settingsDialog.open ? settingsDialog
    : document.body;
  if (connectionOverlay.parentElement !== layer) layer.append(connectionOverlay);
}

function setDisconnected(value) {
  if (disconnected === value) return;
  disconnected = value;
  favorites.availabilityChanged();
  if (value) {
    hideTooltip();
    notifications.hide();
    workspaceSearch.close();
    stateFilters.close();
    messageFilterSheet.close();
    rightPanel.closeTabPicker();
    toolDetails.close();
    if (pickerSheet.isOpen && !pickerDialog.open) pickerSheet.close();
    if (mainSheet.isOpen && (!overlay.open || updateConversationSwitcher)) mainSheet.close();
    placeConnectionOverlay();
    hideSuggestions();
  }
  connectionOverlay.hidden = !value;
  notifications.pause(value);
  disconnectedSignOut.hidden = !signedIn || directSession;
  paintChatActivity();
  if (route === 'agents' && supportsChat()) paintComposer();
}

function showStartupStatus(key) {
  const element = byId('session-startup-status');
  const message = t(key);
  if (element.textContent !== message) element.textContent = message;
}

function connectionChanged({ reachable, session }) {
  if (!session && route === 'startup') {
    showStartupStatus(logoutPending ? 'signOutPending' : 'sessionCheckFailed');
    byId('session-startup-retry').hidden = false;
    return;
  }
  if (disconnected && reachable && signedIn) reconnectWorkspace = true;
  setDisconnected(!reachable);
  if (!session) return;
  const restored = reconnectWorkspace;
  reconnectWorkspace = false;
  const direct = session.loopback === true;
  if (logoutPending) {
    if (session.authenticated && !direct) {
      void finishLogout();
      return;
    }
    completeLogout();
  }
  const firstCheck = !checkedSession;
  checkedSession = true;
  if (signedIn && session.authenticated && accessView !== viewFor(session)) {
    signedOut();
    status('login-error', t('passkeyRequired'));
    return;
  }
  if (signedIn && (!session.authenticated || direct !== directSession)) requirePasskey();
  if (signedIn) applyAccess(session);
  if (!session.authenticated) {
    if (firstCheck) {
      chatState.forget();
      clearWorkspaceViews();
      clearSidebarExpansion();
      chatInput.value = '';
      if (history.state?.workbench || parseWorkspacePath(location.pathname)?.reference) {
        stripHistoryReferences();
        void pushSettings.clearBrowser();
      }
    }
    if (route === 'startup') {
      route = 'login';
      paint();
    }
  } else if (!signedIn && (firstCheck || direct || browserSignInRequested)) {
    signedOn(session, firstCheck);
  } else if (restored && signedIn) {
    invalidateComposerFocus();
    refresh(true).then(() => {
      terminalView.resume();
      rightPanel.resumeTerminals();
      if (route === 'agents' && supportsChat() && (opened || !mobile.matches)) loadHistory();
    });
  }
  if (firstCheck && enrollment) registerSheet();
}

function pathWith(path, query) {
  return path + '?' + new URLSearchParams(query);
}

function showSheet(title, contents, { navigation = false, wide = false, ...options } = {}) {
  closeChatActivity();
  updateConversationSwitcher = undefined;
  workspaceSearch.close();
  pickerSheet.close();
  messageFilterSheet.close();
  toolDetails.close();
  byId('sheet-title').textContent = title;
  byId('close').hidden = navigation;
  byId('navigation-actions').hidden = !navigation;
  byId('overlay').toggleAttribute('data-wide', wide);
  byId('sheet-body').replaceChildren(...contents);
  mainSheet.open(options);
}

function sheet(title, ...contents) {
  showSheet(title, contents);
}

function anchoredSheet(trigger, title, ...contents) {
  showSheet(title, contents, { anchor: trigger, trigger, adaptive: true });
}

function actionSheet(title, actions, anchor, trigger, { position } = {}) {
  showSheet(title, orderMenuActions(actions), { anchor, trigger, position, menu: true, adaptive: !position });
}

function closeSheet({ preserveLocation = false } = {}) {
  closeChatActivity();
  messageFilterSheet.close();
  if (kanbanTaskSheet.isOpen) {
    kanbanTaskSheet.close();
    if (!preserveLocation) setKanbanTaskLocation(null);
  }
  if (kanbanBoardSheet.isOpen) {
    kanbanBoardSheet.close();
    if (!preserveLocation) setBoardLocation(false);
  }
  pickerSheet.close();
  mainSheet.close();
}

function closeTransientPanels() {
  hideTooltip();
  closeSheet();
  notifications.hide();
  stateFilters.close();
  rightPanel.closeTabPicker();
  toolDetails.close();
}

function isAgentWorkspace() { return route === 'agents' || route === 'sessions'; }
function recordKey(item) {
  if (!item) return '';
  const identity = item.sessionRecord ? item.pane?.key.split('.').slice(0, 2).join('.') : item.pane?.key;
  return [item.node, item.id, identity || ''].join('/');
}
function supportsChat(item = active) { return Boolean(item?.chat ?? item?.structured); }
const terminalConversation = (item = active) => item?.conversation === 'terminal';
const activeFeatures = (item = active) => chatFeatures(item, machines.find(({ id }) => id === item?.node));

function conversationKey(item = active) {
  return item?.thread ? item.node + '/thread/' + item.thread : recordKey(item);
}

function unsentKey(item) {
  return item.sessionRecord || item.terminatedAt || item.exited ? '' : conversationKey(item);
}

function clearUnsentBadge(key) {
  unsentBadgeKeys.delete(key);
  try { localStorage.removeItem(unsentBadgePrefix + key); } catch {}
}

function rememberedUnsentBadge(key) {
  try { return unsentBadgeKeys.has(key) || localStorage.getItem(unsentBadgePrefix + key) === '1'; }
  catch { return unsentBadgeKeys.has(key); }
}

function rememberUnsentBadge(key) {
  if (unsentBadgeKeys.has(key)) return;
  unsentBadgeKeys.add(key);
  try { localStorage.setItem(unsentBadgePrefix + key, '1'); } catch {}
}

function showUnsentBadge(key) {
  if (!key) return false;
  if (!chatState.hasUnsent(key)) { clearUnsentBadge(key); return false; }
  const foreground = route === 'agents' && active && (opened || !mobile.matches) ? unsentKey(active) : '';
  if (key !== foreground) {
    rememberUnsentBadge(key);
    return true;
  }
  return rememberedUnsentBadge(key);
}

function matchesUnsent(item) {
  return matchesSelection(selectedAgentStates, item.state) && chatState.hasUnsent(unsentKey(item));
}

function refreshUnsentAgents(key) {
  if (key && !chatState.hasUnsent(key)) clearUnsentBadge(key);
  if (!key) unsentBadgeKeys.clear();
  if (!signedIn || unsentPaintScheduled) return;
  unsentPaintScheduled = true;
  queueMicrotask(() => {
    unsentPaintScheduled = false;
    if (!signedIn) return;
    if (route === 'agents') {
      paintStateFilters();
      if (onlyUnsent) paintCollection();
    }
    for (const badge of document.querySelectorAll('[data-unsent-conversation]')) {
      badge.hidden = !showUnsentBadge(badge.dataset.unsentConversation);
    }
  });
}

function promoteChats(nodes) {
  for (const machine of nodes) {
    for (const agent of machine.agents || []) {
      if (!agent.thread || !agent.pane?.key) continue;
      const item = withMachine(agent, machine);
      const key = conversationKey(item);
      const target = chatTarget(item);
      const promote = (previous, thread) => {
        const remembered = previous !== key && chatState.hasUnsent(previous) && rememberedUnsentBadge(previous);
        chatState.promote(previous, key, target, { ...target, thread });
        if (remembered && chatState.hasUnsent(key)) rememberUnsentBadge(key);
        chatSession.promote(previous, key, target, thread);
      };
      promote(recordKey(item), null);
      if (item.threadAlias) promote(conversationKey({ ...item, thread: item.threadAlias }), item.threadAlias);
    }
  }
}

function focus(id) {
  if (id === 'chat-input' && mobile.matches) invalidateComposerFocus();
  byId(id).focus({ preventScroll: true });
}

function currentHistoryView() {
  return historyViews.get(history.state?.workbench);
}

function writeHistoryView(method, view) {
  clearConfirmationContext(view.confirmationContext);
  const url = new URL(location.href);
  const previousPath = parseWorkspacePath(url.pathname);
  const current = history.state?.workbench;
  const previous = historyViews.has(current) ? current : previousPath?.reference;
  const reference = method === 'replaceState' && previous ? previous : crypto.randomUUID();
  historyViews.set(reference, view);
  if (view.route === 'kanban') {
    url.pathname = previousPath?.task && !view.taskSelection && method === 'replaceState'
      ? kanbanTaskHref(previousPath.task) : taskHref(view.taskSelection);
  } else if (view.route === 'favorites') url.pathname = '/favorites';
  else if (view.route === 'agents' || view.route === 'sessions') {
    const details = view.selected || view.scope !== 'all' || view.agentTerminal;
    url.pathname = '/' + view.route + (details ? '/' + reference : '');
    if (details) writeWorkspaceView(reference, accessView, view);
  }
  if (url.searchParams.get('view') === 'kanban') url.searchParams.delete('view');
  history[method]({ workbench: reference }, '', url);
}

function stripHistoryReferences() {
  const url = new URL(location.href);
  if (parseWorkspacePath(url.pathname)) url.pathname = '/';
  for (const key of ['task', 'board', 'direction', 'executor']) url.searchParams.delete(key);
  if (completionFromHash(url.hash)) url.hash = '';
  history.replaceState(null, '', url);
}

function historyView(up, backAgent = currentHistoryView()?.backAgent, detailBack = currentHistoryView()?.detailBack) {
  return { route, scope, opened, taskSelection, selected: activeKey || null, up, backAgent, detailBack,
    conversation: active && { node: active.node, thread: active.thread },
    ...(route === 'sessions' && { pane: selectedPane.get(activeKey) }),
  };
}

function rememberWorkspaceView() {
  pendingWorkspaceView = null;
  const current = currentHistoryView();
  writeHistoryView('replaceState', { ...current, ...historyView(Boolean(current?.up)) });
}

function restoreSidebarExpansion(saved = {}) {
  for (const [target, entries] of [
    [expandedTeams, saved.teams], [expandedSessions, saved.sessions], [expandedPinnedSessions, saved.pinnedSessions],
  ]) {
    target.clear();
    for (const key of entries || []) target.add(key);
  }
  expandedSessionWindows.clear();
  for (const [key, open] of saved.sessionWindows || []) expandedSessionWindows.set(key, open);
}

function restoreWorkspaceView() {
  const saved = pendingWorkspaceView;
  if (!saved) return false;
  const node = saved.conversation?.node || saved.agentTerminal?.node || saved.scope;
  const machine = machines.find(({ id }) => id === node);
  if (machine && (machine.state !== 'online' || machine.snapshotAvailable === false)) return false;

  scope = machines.some(({ id }) => id === saved.scope) ? saved.scope : 'all';
  const records = machines.flatMap((item) =>
    workspaceRecords(item, route).map((record) => withMachine(record, item)));
  const thread = route === 'agents' ? saved.conversation?.thread : null;
  const sameThread = (item) => !thread || item.thread === thread || item.threadAlias === thread;
  let record = saved.selected && records.find((item) => recordKey(item) === saved.selected && sameThread(item));
  const archive = !record && saved.opened && route === 'agents' && executorExitHistory(machine, saved.selected);
  if (!record && !archive && thread) {
    const matches = records.filter((item) => item.node === node && !item.stale && !item.exited && sameThread(item));
    if (matches.length && matches.every((item) => recordKey(item) === recordKey(matches[0]))) record = matches[0];
  }
  const key = recordKey(record);
  selection.set(route, key || null);
  opened = Boolean(key && saved.opened);
  if (route === 'sessions' && key && saved.pane) selectedPane.set(key, saved.pane);
  pendingWorkspaceView = null;
  paintWorkspace({ revealDirection: Boolean(key && (opened || !readSidebarExpansion(accessView))) });
  const terminal = route === 'agents' && restoreAgentTerminal(saved.agentTerminal);
  writeHistoryView('replaceState', { ...historyView(Boolean(saved.up)),
    ...(terminal && { agentTerminal: terminal, panelOpen: true }),
    ...(archive && { selected: saved.selected, conversation: saved.conversation, opened: true }) });
  paintDetailBack();
  if (archive) openTerminatedHistory(archive, undefined, {
    draftKey: node + '/thread/' + (thread || archive.thread), liveSelection: saved.selected,
  });
  return true;
}

function selectWorkspaceLocation(url) {
  const parsed = parseWorkspacePath(url.pathname);
  const requested = parsed?.route || (url.searchParams.get('view') === 'kanban' || kanbanTaskId(url) ? 'kanban' : 'agents');
  route = canNavigate(requested) ? requested : 'agents';
  taskSelection = route === 'kanban' ? parsed?.selectedTask : undefined;
  const cached = readWorkspaceView(parsed?.reference, accessView);
  pendingWorkspaceView = cached?.route === route ? cached : null;
  scope = pendingWorkspaceView?.scope || 'all';
  const options = readWorkspaceOptions(accessView);
  const savedExpansion = readSidebarExpansion(accessView);
  // Migrate the per-tab state left by older versions.
  const previousExpansion = options.sidebarExpansion ?? (pendingWorkspaceView?.sessions && pendingWorkspaceView);
  restoreSidebarExpansion(savedExpansion ?? previousExpansion ?? undefined);
  if (!savedExpansion && previousExpansion) saveSidebarExpansion();
  const explicitMachines = Array.isArray(options.selectedMachines);
  for (const [target, saved, valid] of [
    [selectedMachines, options.selectedMachines],
    [legacyHiddenMachines, explicitMachines ? undefined : options.hiddenMachines],
    [selectedAgentStates, options.selectedAgentStates, agentStates],
    [selectedSessionStates, options.selectedSessionStates, sessionStates],
    [selectedTaskStates, options.selectedTaskStates, taskStates],
  ]) {
    target.clear();
    if (!Array.isArray(saved)) continue;
    for (const value of saved) if (typeof value === 'string' && value && (!valid || valid.includes(value))) target.add(value);
  }
  agentTreeMode = ['unified', 'machines'].includes(options.agentTreeMode) ? options.agentTreeMode : undefined;
  onlyUnsent = options.onlyUnsent === true;
  opened = false;
  if (pendingWorkspaceView || parsed?.reference || completionFromHash(url.hash)) selection.set(route, null);
  else selection.delete(route);
  paint();
  if (!pendingWorkspaceView) save('replaceState');
  else if (machines.length) restoreWorkspaceView();
}

function save(method, up = false, backAgent = null, detailBack = false) {
  const current = currentHistoryView();
  if (current?.route === 'agents' && (current.messageSelection || current.panelOpen)) {
    clearMessageSelection();
    rightPanel.restore(false);
    method = 'replaceState';
  }
  writeHistoryView(method, historyView(up, backAgent, detailBack));
  paintDetailBack();
  viewRevision++;
}

function pushWorkspaceLayer(layer) {
  const view = { ...currentHistoryView(), ...historyView(Boolean(currentHistoryView()?.up)) };
  writeHistoryView('replaceState', view);
  writeHistoryView('pushState', { ...view, ...layer });
  viewRevision++;
}

function navigate(target, node = scope) {
  if (!canNavigate(target)) return;
  if (target === 'favorites') node = 'all';
  if (target === route && node === scope) {
    if (isAgentWorkspace() && opened) back();
    if (route === 'kanban' && taskSelection) selectTask();
    return;
  }
  closeSheet();
  pinOrder.cancel();
  taskList.cancelPinOrder();
  toolDetails.close();
  pendingWorkspaceView = null;
  route = target;
  taskSelection = undefined;
  scope = node;
  opened = false;
  paint();
  save('pushState');
  focus('list-heading');
}

function back() {
  if (exitMessageSelection()) return;
  if ((route === 'agents' || route === 'favorites') && rightPanel.isOpen) { rightPanel.close(); return; }
  if (currentHistoryView()?.panelOpen) { history.back(); return; }
  if (currentHistoryView()?.up) { history.back(); return; }
  closeWorkspaceDetail();
}

function closeWorkspaceDetail() {
  pendingWorkspaceView = null;
  opened = false;
  if (route === 'kanban') taskSelection = null;
  else selection.set(route, null);
  paint();
  save('replaceState');
  focus('list-heading');
}

function paint(workspaceOptions) {
  const previous = workspace.dataset.module;
  const taskView = route === 'kanban';
  const favoritesView = route === 'favorites';
  if (signedIn && listAreas[previous] && route !== previous && !workspace.hidden) {
    listScroll.set(previous, listAreas[previous].map((area) => area.scrollTop));
  }
  app.dataset.route = route;
  workspace.dataset.module = route;
  workspace.hidden = !isAgentWorkspace() && !taskView && !favoritesView;
  byId('session-startup').hidden = route !== 'startup';
  byId('login').hidden = route !== 'login';
  agentGroups.hidden = taskView || favoritesView;
  if (route !== 'agents') sidebarSections.hide();
  byId('task-rows').hidden = !taskView;
  byId('favorite-rows').hidden = !favoritesView;
  if (favoritesView && previous === 'agents') rightPanel.syncTerminals('', null, []);
  rightPanel.setFavoritesView(favoritesView);
  if (!taskView && taskDetails) {
    taskDetails = null;
    byId('task-view-body').replaceChildren();
  }
  if (isAgentWorkspace()) paintWorkspace(workspaceOptions);
  else {
    paintPalette();
    terminalView.close();
    if (!favoritesView) rightPanel.syncTerminals('', null, []);
    paintHeader();
    if (taskView || favoritesView) {
      active = null;
      activeKey = '';
      syncChatView();
      byId('chat').hidden = true;
      byId('detail-empty').hidden = true;
      byId('list-heading').textContent = labels[route];
      paintMessageSelection();
      if (taskView) paintTasks();
      else {
        workspace.dataset.mobileView = 'list';
        workspaceLayout.refresh();
      }
    }
  }
  if (route !== previous && listAreas[route]) {
    const positions = listScroll.get(route) || [];
    listAreas[route].forEach((area, index) => { area.scrollTop = positions[index] || 0; });
  }
  if (route !== previous) favorites.availabilityChanged();
}

function paintHeader() {
  const toolbar = byId('home-bar');
  const parent = workspace.hidden ? app : byId('list');
  if (toolbar.parentElement !== parent) parent.insertBefore(toolbar, parent === app ? byId('app-body') : parent.firstChild);
  const hidden = !signedIn || (opened && mobile.matches);
  toolbar.hidden = hidden;
  const detailNotifications = signedIn && hidden && route === 'agents';
  const notificationTrigger = byId('notification-trigger');
  const notificationAnchor = detailNotifications ? chatMenu : byId('kanban-trigger');
  if (notificationTrigger.parentElement !== notificationAnchor.parentElement) {
    notifications.hide();
    notificationAnchor.before(notificationTrigger);
  } else if (hidden && !detailNotifications) notifications.hide();
  byId('module-label').textContent = labels[route] || '';
  byId('workspace-actions').hidden = !signedIn;
  const favoritesView = route === 'favorites';
  const previewAnchor = favoritesView ? createButton : detailTerminalActions;
  if (previewToggle.parentElement !== previewAnchor.parentElement) {
    previewAnchor.before(previewToggle);
    previewToggle.disabled = createButton.disabled = false;
    const label = t(favoritesView ? 'favoriteAddLink' : 'createItem');
    createButton.dataset.tooltip = label;
    createButton.setAttribute('aria-label', label);
  }
  createButton.hidden = favoritesView ? accessRole !== 'owner' : !creationOptions().length;
  byId('kanban-trigger').hidden = !localAccess || workspace.hidden;
  paintSidebarSort();
  paintStateFilters();
  stateFilters.setVisible(!hidden && route !== 'favorites');
}

function saveWorkspaceOptions() {
  writeWorkspaceOptions(accessView, {
    ...(legacyHiddenMachines.size ? { hiddenMachines: [...legacyHiddenMachines] } : { selectedMachines: [...selectedMachines] }),
    selectedAgentStates: [...selectedAgentStates], selectedSessionStates: [...selectedSessionStates],
    selectedTaskStates: [...selectedTaskStates], agentTreeMode, onlyUnsent,
  });
}

function saveSidebarExpansion() {
  writeSidebarExpansion(accessView, {
    teams: [...expandedTeams], sessions: [...expandedSessions], pinnedSessions: [...expandedPinnedSessions],
    sessionWindows: [...expandedSessionWindows],
  });
}

const machineFilterActive = () => Boolean(selectedMachines.size || legacyHiddenMachines.size);
const matchesMachine = (id) => matchesSelection(selectedMachines, id) && !legacyHiddenMachines.has(id);

function scopedMachines() { return machines.filter(({ id }) => matchesMachine(id)); }

function includesTask(task) {
  return task.node === null || matchesMachine(task.node || 'local');
}

function taskMachineScope() {
  const visible = scopedMachines();
  return machineFilterActive() && visible.length === 1 && visible[0].state !== 'pending' ? visible[0].id : 'all';
}

function agentTreeLayout() {
  return agentTreeMode || (sharedDirections ? 'unified' : 'machines');
}

function machineName(node) { return machines.find(({ id }) => id === node)?.name || node; }

function appearance() { return document.documentElement.dataset.theme; }

function syncInstallTheme() {
  byId('app-manifest').href = '/manifest-' + appearance() + '.webmanifest';
}

function themeColor(value) {
  if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)) return value;
  if (!Number.isInteger(value) || value < 0 || value > 255) return '';
  if (value < 16) return 'var(--terminal-ansi-' + value + ')';
  const cube = [0, 95, 135, 175, 215, 255];
  const index = value - 16;
  const gray = 8 + (value - 232) * 10;
  const channels = value < 232 ? [cube[Math.floor(index / 36)], cube[Math.floor(index / 6) % 6], cube[index % 6]]
    : [gray, gray, gray];
  return '#' + channels.map((channel) => channel.toString(16).padStart(2, '0')).join('');
}

function stateColor(state, machine) {
  const palette = machine?.palette;
  if (!palette || palette.appearance !== appearance()) return themeColor(stateAnsi[state]);
  const color = themeColor(palette.roles?.[stateRoles[state]]);
  return color || (palette.full ? themeColor(stateAnsi[state]) : '');
}

function paintPalette() {
  const mode = appearance();
  const machine = machines.find(({ id }) => id === (scope === 'all' ? 'local' : scope)) || machines[0];
  const palette = machine?.palette;
  const roles = (palette?.appearance === mode && palette.roles) || {};
  const colors = {
    paper: themeColor(roles.background),
    ink: themeColor(roles.foreground),
    active: themeColor(roles.selection),
    muted: themeColor(roles.muted),
    raised: themeColor(roles.raised),
  };
  for (const state of states) colors['state-' + state] = stateColor(state, palette ? machine : null);
  colors['assignment-line'] = colors['state-idle'];
  colors['report-line'] = colors['state-done'];
  machinePaletteIndexes = new Map(machines.map(({ id }, index) => [id, index]));
  for (const node of machines) {
    const prefix = 'machine-' + machinePaletteIndexes.get(node.id) + '-';
    for (const state of Object.keys(stateRoles)) colors[prefix + state] = stateColor(state, node);
  }
  const css = ':root { ' + Object.entries(colors).filter(([, color]) => color)
    .map(([role, color]) => '--' + role + ': ' + color + ';').join(' ') + ' }';
  const overrides = byId('palette-overrides');
  if (overrides.textContent !== css) overrides.textContent = css;
  const theme = byId('page-theme-color');
  const background = getComputedStyle(document.documentElement).backgroundColor;
  if (theme.content !== background) theme.content = background;
}

function stateToken(state, machine) {
  const fallback = states.includes(state) ? 'var(--state-' + state + ')' : 'var(--muted)';
  const index = machinePaletteIndexes.get(machine?.id);
  if (index === undefined || !Object.hasOwn(stateRoles, state)) return fallback;
  return 'var(--machine-' + index + '-' + state + ', ' + fallback + ')';
}

function machineStatus(machine) {
  if (machine.state !== 'online') return nodeStates[machine.state] || t('unknownStatus');
  if (machine.snapshotAvailable === false) return t('snapshotUnavailableLabel');
  if (machine.catalogStale) return t('snapshotDelayed');
  return '';
}

function recordState(item, machine) {
  if (item.terminatedAt) return { label: t('agentTerminated'), color: 'var(--muted)' };
  if (machine.state !== 'online' || machine.snapshotAvailable === false) {
    return { label: machineStatus(machine), color: 'var(--muted)' };
  }
  const label = item.state === 'unknown' && agentProvider(item.kind)?.observationOnly
    ? t('providerStatusUnavailable') : directionStateName(item.state, item.blockedReason, item.backgroundTasks);
  if (item.stale) return { label: t('unknownStatus'), color: 'var(--muted)' };
  if (machine.catalogStale && states.includes(item.state)) {
    return { label: t('lastKnownAgentStatus', { status: label }), color: stateToken(item.state, machine), stale: true };
  }
  return { label, color: stateToken(item.state, machine) };
}

function terminalAgentColor(node, pane) {
  const machine = machines.find(({ id }) => id === node);
  const key = pane.toolFor || pane.key;
  const agent = machine?.agents?.find((item) => item.pane?.key === key);
  return agent ? recordState(agent, machine).color : '';
}

function withMachine(item, machine) {
  const title = item.organization?.title || item.manualTitle || (item.sessionRecord ? item.title : agentRoleTitle(t, item.title, agentRole(item)));
  return { ...item, title, node: machine.id, host: machine.name };
}

function workspaceRecords(machine, targetRoute) {
  if (targetRoute === 'sessions') return (machine.sessions || []).map((item) => ({ ...item, sessionRecord: true }));
  return [...(machine.agents || []), ...(machine.pinnedAgents || [])];
}

function records(machine) {
  if (route === 'sessions') {
    const sessions = new Map((machine.sessions || []).map((item) => [item.id, withMachine({ ...item, sessionRecord: true }, machine)]));
    const ids = machine.sidebar?.sessionRows || [...sessions.keys()];
    const pinned = (machine.sidebar?.pinnedSessions || []).map((id) => sessions.get(id)).filter(Boolean)
      .map((item) => ({ ...item, pinOrderKey: sessionPinKey(item) }));
    return {
      rows: ids.map((id) => sessions.get(id)).filter((session) => session && matchesSelection(selectedSessionStates, session.state || 'unknown')),
      pinned: pinned.filter((session) => matchesSelection(selectedSessionStates, session.state || 'unknown')),
    };
  }
  const agents = new Map((machine.agents || []).map((item) => [item.id, withMachine(item, machine)]));
  const ordered = machine.pinnedAgents || [];
  const pinned = ordered
    .filter((item) => isRevealedAgent({ agent: item, machine }) || matchesSelection(selectedAgentStates, item.state)).map((item) => withMachine(item, machine));
  const pinsById = new Map(pinned.map((item) => [item.id, item]));
  const pinnedMembers = new Map();
  const rows = [];
  let team;
  let heading;
  for (const item of machine.sidebar?.agentRows || agents.values()) {
    if (item.group !== undefined) {
      heading = item;
      team = undefined;
      continue;
    }
    const agent = agents.get(item.id);
    const matching = agent && (isRevealedAgent({ agent, machine }) || matchesSelection(selectedAgentStates, agent.state));
    if (!item.worker) {
      const pin = pinsById.get(item.id);
      if (pin && item.team) pin.team = item.team;
      team = matching && item.team && { id: item.id, pinned: Boolean(pin), open: expandedTeams.has(machine.id + '/' + item.id) };
    }
    if (!matching || pinsById.has(item.id)) continue;
    const row = { ...agent, ...item, ...(selectedAgentStates.size && !team && { worker: undefined }) };
    if (item.worker && team) {
      if (!team.open) continue;
      if (team.pinned) {
        if (!pinnedMembers.has(team.id)) pinnedMembers.set(team.id, []);
        pinnedMembers.get(team.id).push(row);
        continue;
      }
    }
    if (heading) { rows.push(heading); heading = undefined; }
    rows.push(row);
  }
  return { rows, pinned, pinnedMembers };
}

function revealTeam(key) {
  if (expandedTeams.has(key)) return;
  expandedTeams.add(key);
  saveSidebarExpansion();
}

function executorOwner(node, agent, pane = agent?.pane) {
  const assignment = agent?.thread && agent.direction && !isDirectionOwner(agent)
    && directionAssignments.find((entry) => entry.executorNode === node
      && entry.executorThread === (agent.taskThread || agent.thread) && entry.executorDirection === agent.direction);
  if (assignment) return { node: assignment.ownerNode, direction: assignment.ownerDirection };
  if (pane?.directionHostOwner) return { node: pane.directionHostOwner, direction: agent?.direction || pane.direction };
}

function revealSelectedTeam(machine, selected) {
  if (!selected.startsWith(machine.id + '/')) return;
  const member = machine.agents?.find((item) => recordKey(withMachine(item, machine)) === selected);
  if (!member || machine.pinnedAgents?.some((pin) => pin.id === member.id)) return;
  const parent = executorOwner(machine.id, member);
  if (parent) {
    const owner = liveDirectionOwner(machines.find(({ id }) => id === parent.node), parent);
    if (owner) revealTeam(parent.node + '/' + owner.id);
  }
  let owner;
  for (const { id, group, team, worker } of machine.sidebar?.agentRows || []) {
    if (!worker) owner = group === undefined && team ? id : undefined;
    else if (id === member.id && owner) {
      revealTeam(machine.id + '/' + owner);
      return;
    }
  }
}

function defaultInbox(visibleMachines) {
  const candidates = visibleMachines.flatMap((machine) => (machine.pinnedAgents || [])
    .filter((agent) => isWorkbenchInbox(agent) && supportsChat(agent) && agent.pane?.key && !agent.exited && !agent.stale)
    .map((agent) => withMachine(agent, machine)));
  const local = candidates.filter((agent) => agent.node === 'local');
  const available = local.length ? local : candidates;
  return available.length === 1 ? available[0] : null;
}

function paintWorkspace({ revealDirection = false } = {}) {
  paintPalette();
  const visibleMachines = scopedMachines();
  const selected = selection.get(route);
  const rows = visibleMachines.flatMap((machine) => {
    if (revealDirection && route === 'agents' && selected) revealSelectedTeam(machine, selected);
    const { rows, pinned, pinnedMembers } = records(machine);
    return [...rows.filter((item) => item.id), ...pinned, ...(pinnedMembers ? [...pinnedMembers.values()].flat() : [])];
  });
  const previous = conversationKey();
  let current = rows.find((item) => recordKey(item) === selected);
  if (!current && opened) {
    // Search can open records outside the sidebar filters or inside a collapsed team.
    current = machines.flatMap((machine) => workspaceRecords(machine, route).map((item) => withMachine(item, machine)))
      .find((item) => recordKey(item) === selected);
  }
  // Follow only an acknowledged replacement of this exact Agent and pane.
  // Never carry a composer draft or terminal input lease into another CLI.
  let replaced = false;
  if (route === 'agents' && selected && (!current || current.exited || current.terminatedAt)) {
    const successor = machines.flatMap((machine) => (machine.agents || []).filter((agent) =>
      !agent.exited && !agent.stale && agent.pane && agent.organization?.replaces
      && machine.id + '/' + agent.organization.replaces === selected).map((agent) => withMachine(agent, machine)));
    if (successor.length === 1) {
      if (active?.pane?.handoff && recordKey(active) === selected) {
        chatState.saveDraft(codingAgentHandoffKey(chatTarget(active)) + '/peer', '');
      }
      current = successor[0];
      selection.set(route, recordKey(current));
      replaced = true;
      revealDirection = true;
    }
  }
  const inbox = route === 'agents' && selected === undefined ? defaultInbox(visibleMachines) : null;
  active = selected === null || (route === 'sessions' && !opened) ? null : current || inbox;
  activeKey = recordKey(active);
  if (inbox) selection.set('agents', activeKey);
  if (route !== 'agents' || (revealKey || filterException) !== activeKey) clearAgentReveal();
  if (route === 'agents' && activeKey && (revealDirection || inbox)) {
    revealKey = activeKey;
    // Only bypass a filter that was already hiding this destination on open.
    // An ordinary row must still disappear when its last draft is cleared.
    filterException = matchesMachine(active.node) && matchesSelection(selectedAgentStates, active.state)
      && (!onlyUnsent || matchesUnsent(active)) && sidebarSections.matches(active) ? '' : activeKey;
  }
  if (previous !== conversationKey()) terminalView.close();
  if (!active || (opened && selection.has(route) && selection.get(route) !== activeKey)) opened = false;
  workspace.dataset.mobileView = opened ? 'detail' : 'list';
  paintHeader();
  workspaceLayout.refresh();
  paintCollection();
  paintDetail();
  if (replaced) toast(t('peerDone'));
  if (inbox || replaced) writeHistoryView('replaceState', { ...currentHistoryView(), ...historyView(Boolean(currentHistoryView()?.up)) });
}

function paintStateFilters() {
  if (route === 'favorites') return;
  const active = machineFilterActive();
  const group = { key: 'machine', label: t('machines'), active, entries: machines.map((machine) => ({
    state: machine.id, name: machine.name, selected: active && matchesMachine(machine.id),
    color: machine.state === 'online' ? 'var(--state-idle)' : 'var(--muted)',
  })) };
  if (route === 'kanban') {
    stateFilters.render([group, { key: 'state', label: t('taskStatus'), entries: taskList.filterEntries() }]);
    return;
  }
  const sessionView = route === 'sessions';
  const nodes = scopedMachines().filter((machine) => machine.snapshotAvailable);
  const selected = sessionView ? selectedSessionStates : selectedAgentStates;
  const entries = (sessionView ? sessionStates : agentStates).map((state) => {
    if (state === 'closed') return { state, name: t('agentTerminated'), count: closedAgentCount, color: 'var(--muted)', selected: selected.has(state) };
    const count = nodes.reduce((sum, machine) => sum + (sessionView
      ? (machine.sessions?.filter((item) => (item.state || 'unknown') === state).length ?? 0)
      : (machine.sidebar?.stats?.find((item) => item.state === state)?.count
        ?? machine.agents?.filter((item) => item.state === state).length ?? 0)), 0);
    return { state, name: stateNames[state] || stateNames.unknown, count, color: stateToken(state, nodes[0]), selected: selected.has(state) };
  });
  const filters = [group, { key: 'state', label: t(sessionView ? 'sessionStates' : 'agentStates'), entries }];
  if (route === 'agents') {
    const pending = new Set();
    for (const machine of scopedMachines()) {
      const agents = new Map();
      for (const agent of [...(machine.pinnedAgents || []), ...(machine.agents || [])]) {
        if (!agent.exited) agents.set(agent.id, agent);
      }
      for (const agent of agents.values()) {
        const item = { ...agent, node: machine.id };
        if (matchesUnsent(item)) pending.add(unsentKey(item));
      }
    }
    filters.push({ key: 'message', label: t('agentMessageFilters'), entries: [{
      state: 'unsent', name: t('onlyUnsentAgents'), count: pending.size, color: 'var(--warn)',
      selected: onlyUnsent,
    }] });
  }
  if (route === 'agents' && sidebarSections.group) filters.push(sidebarSections.group);
  stateFilters.render(filters);
}

function onHold(row, activate, mouseMenu, setPressed) {
  let timer;
  let start;
  let held = false;
  const stop = () => {
    clearTimeout(timer);
    if (start) setPressed?.(false);
    start = null;
  };
  const run = (event) => {
    if (held || !row.isConnected || mainSheet.isOpen || activate(event) === false) return;
    held = true;
    suppressHoldClick = true;
  };
  row.addEventListener('pointerdown', (event) => {
    stop();
    held = false;
    if (row.hasAttribute('data-row-drag') || event.pointerType === 'mouse' || !event.isPrimary || event.target.closest('input, .row-action')) return;
    start = event;
    setPressed?.(true);
    timer = setTimeout(() => run(event), 480);
  });
  row.addEventListener('pointermove', (event) => {
    if (start && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 9) stop();
  });
  for (const event of ['pointerup', 'pointercancel', 'pointerleave']) row.addEventListener(event, stop);
  row.addEventListener('contextmenu', (event) => {
    if (!start && !held) {
      if (event.pointerType !== 'touch' && !mainSheet.isOpen) mouseMenu?.(event);
      return;
    }
    event.preventDefault();
    const show = start;
    stop();
    if (show) run(show);
  });
}

function itemMenu(container, open, actions = container) {
  const show = (event) => open(actionMenuAnchor(event, trigger), trigger);
  container.classList.add('has-item-menu');
  onHold(container, show, (event) => {
    event.preventDefault();
    openContextMenu(event, trigger, (anchor) => open(anchor, trigger));
  }, (pressed) => container.classList.toggle('is-pressed', pressed));
  const trigger = button('', 'row-action item-menu', show);
  trigger.dataset.tooltip = t('moreActions');
  trigger.setAttribute('aria-label', trigger.dataset.tooltip);
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');
  const rowFocus = container.querySelector('.record-open')?.dataset.listItemFocus;
  if (rowFocus) trigger.dataset.listItemFocus = rowFocus + '/menu';
  trigger.append(glyph('more'));
  actions.append(trigger);
  return trigger;
}

function dismissRecordMenu(root) {
  const trigger = mainSheet.invoker;
  if (!mainSheet.isMenu || !trigger?.matches('.item-menu, .pin-grip') || !root.contains(trigger)) return;
  pickerSheet.close();
  mainSheet.close();
  return trigger;
}

function showPinMoveMenu(trigger, moves) {
  if (!moves.length) return;
  const actions = moves.map(({ before, move }) => choice(t(before ? 'movePinUp' : 'movePinDown'), '', () => {
    mainSheet.close();
    move();
  }));
  actionSheet(trigger.getAttribute('aria-label'), actions, trigger, trigger);
}

function showTaskMenu(task, togglePin, anchor, trigger) {
  const pin = choice(t(task.pinned ? 'unpin' : 'pin'), '', () => {
    closeSheet();
    return togglePin();
  });
  menuAction(pin, 'pin');
  pin.prepend(glyph('pin'));
  const remove = choice(t('deleteTask'), '', () => confirmDeleteTask(task, trigger));
  menuAction(remove, 'close');
  remove.classList.add('danger');
  remove.prepend(glyph('close'));
  actionSheet(task.title, [pin, remove], anchor, trigger);
}

function confirmDeleteTask(task, trigger) {
  const heading = t('deleteTask');
  const submit = button(heading, 'secondary danger', async () => {
    submit.disabled = true;
    try {
      await api('/api/tasks/' + task.id, 'DELETE');
      if (actions.isConnected) closeSheet();
      if (route === 'kanban' && taskSelection === String(task.id)) closeWorkspaceDetail();
      await taskList.refresh(true);
      if (route === 'kanban' && !taskSelection && document.activeElement === document.body) focus('list-heading');
    } catch (error) {
      submit.disabled = false;
      toast(error.message);
    }
  });
  const actions = sheetActions(button(t('cancel'), 'secondary', closeSheet), submit);
  showSheet(heading, [make('p', 'sheet-copy', t('deleteTaskConfirmation', { task: task.title })), actions], { trigger });
}

const closeLabels = {
  agent: ['closeAgent', 'confirmAgentClose'],
  pane: ['closePane', 'confirmPaneClose'],
  window: ['closeWindow', 'confirmWindowClose'],
  session: ['closeSession', 'confirmSessionClose'],
};
async function closeWorkspaceRecord(payload) {
  const agent = payload.scope === 'agent';
  const currentAgent = agent && route === 'agents' && active?.node === payload.node
    && active.id === payload.agent && active.pane?.key === payload.pane;
  const currentSession = !agent && route === 'sessions' && active?.node === payload.node
    && (active.pane?.key === payload.pane || active.windows?.some((window) => window.panes.some((pane) => pane.key === payload.pane)));
  const previous = currentAgent || currentSession ? { record: activeKey, opened, up: Boolean(currentHistoryView()?.up) } : null;
  closeSheet();
  if (currentAgent) {
    toolDetails.close();
    opened = false;
    selection.set('agents', null);
    save('replaceState');
  }
  const revision = viewRevision;
  const change = changeWorkspace('close', payload, { confirmed() {
    if (!agent) {
      for (const [record, pane] of selectedPane) {
        if (record.startsWith(payload.node + '/') && pane === payload.pane) selectedPane.delete(record);
      }
    }
  } });
  if (currentAgent) focus('list-heading');
  const closed = await change;
  if (!closed && previous && revision === viewRevision) {
    selection.set(route, previous.record);
    opened = previous.opened;
    paintWorkspace();
    save('replaceState', previous.up);
  }
}

function chooseExecutorDisposition(target, label, review, payload, options) {
  let disposition = 'keep-all';
  const choices = [
    ['keep-all', 'keepCloseExecutors', 'keepCloseExecutorsDetail', review.executorCount],
    ['close-done', 'closeCompletedExecutors', 'closeCompletedExecutorsDetail', review.completedCount],
    ['close-all', 'closeAllExecutors', 'closeAllExecutorsDetail', review.executorCount],
  ].map(([value, title, detail, count]) => {
    const row = choice(t(title), t(detail, { count }), () => {
      disposition = value;
      for (const [key, option] of choices) option.setAttribute('aria-current', String(key === disposition));
    });
    row.setAttribute('aria-current', String(value === disposition));
    row.disabled = value === 'close-done' && count === 0;
    if (value === 'close-all') row.classList.add('danger');
    return [value, row];
  });
  const cancel = button(t('cancel'), 'secondary', closeSheet);
  const submit = button(label, 'secondary danger', () => {
    submit.disabled = true;
    return closeWorkspaceRecord({ ...payload, agentConfirmation: review.token, executorDisposition: disposition });
  });
  showSheet(t('chooseCloseExecutors'), [
    target, make('p', 'sheet-copy', t('closeExecutorsChoicesHint')),
    ...choices.map(([, row]) => row), sheetActions(cancel, submit),
  ], options);
  cancel.focus();
}

async function showAgentClose(title, machine, payload, action, question) {
  const options = { anchor: mainSheet.anchor, trigger: mainSheet.invoker };
  const label = t(action);
  const heading = t(question);
  const target = make('p', 'sheet-target', title + ' · ' + machine);
  const details = make('div', 'close-agent-review');
  const pending = activityStatus(t('checkingAgentClose'));
  pending.classList.add('close-agent-loading');
  details.append(pending);
  details.tabIndex = 0;
  const cancel = button(t('cancel'), 'secondary', closeSheet);
  let review;
  const submit = button(label, 'secondary danger', () => {
    if (review.executorCount) return chooseExecutorDisposition(target, label, review, payload, options);
    submit.disabled = true;
    return closeWorkspaceRecord({ ...payload, agentConfirmation: review.token,
      ...(review.canForce && (review.queueUnknown ? { forceCloseUnknown: true } : { forceCloseHeld: true })) });
  });
  submit.disabled = true;
  showSheet(heading, [target, details, sheetActions(cancel, submit)], options);
  cancel.focus();
  try { review = await api('/api/close', 'POST', { ...payload, previewAgent: true }); }
  catch (error) {
    if (pending.isConnected && mainSheet.isOpen) {
      pending.classList.remove('close-agent-loading');
      pending.textContent = closeError(error);
      toast(pending.textContent, true);
    }
    return;
  }
  if (!pending.isConnected || !mainSheet.isOpen) return;
  const warnings = { background: 'closeAgentWorking', working: 'closeAgentWorking', blocked: 'closeAgentBlocked', idle: null, done: null };
  const risk = Object.hasOwn(warnings, review.state) ? warnings[review.state] : 'closeAgentChecking';
  const copy = [make('p', 'sheet-copy', t(risk || 'confirmAgentClose'))];
  if (review.queueUnknown) {
    copy.unshift(make('p', 'sheet-copy', t('closeQueueUnknown')));
    if (review.canForce) submit.textContent = t('forceCloseHeld');
    else submit.remove();
  }
  if (review.queueCount) {
    const heading = make('p', 'sheet-copy', t(review.held ? 'closeHeldCount' : 'closePendingCount', { count: review.queueCount }));
    const list = make('ul', 'sheet-copy close-agent-tasks');
    for (const item of review.previews) {
      list.append(make('li', '', item.text || t('chatIssueAttachment')));
    }
    copy.unshift(heading, list, make('p', 'sheet-copy', t(review.canForce ? 'closeKeepHeld' : 'closeResolveQueue')));
    if (!review.canForce) {
      details.replaceChildren(...copy);
      submit.remove();
      return;
    }
    submit.textContent = t('forceCloseHeld');
  }
  if (review.taskCount === undefined) copy.push(make('p', 'sheet-copy', t('closeAgentTasksUnavailable')));
  if (review.taskCount > 0) {
    const heading = make('p', 'sheet-copy', t('closeAgentUnfinishedTasks', { count: review.taskCount }));
    heading.id = 'close-agent-tasks-heading';
    const cards = review.tasks || [];
    const totals = new Map();
    for (const task of cards) totals.set(task.state, (totals.get(task.state) || 0) + 1);
    if (totals.size > 1) {
      heading.append(make('small', 'close-agent-state-summary', [...totals].map(([state, count]) =>
        taskStateLabel(t, state) + ' ' + count).join(' · ')));
    }
    const tasks = make('ul', 'sheet-copy close-agent-tasks');
    tasks.setAttribute('aria-labelledby', heading.id);
    for (const task of cards) {
      const item = make('li');
      const state = make('span', 'kanban-task-state', taskStateLabel(t, task.state));
      state.dataset.state = task.state;
      item.append(make('span', '', '#' + task.id + ' ' + task.title), state);
      tasks.append(item);
    }
    copy.push(heading, tasks);
  }
  details.replaceChildren(...copy);
  if (review.executorCount) submit.textContent = t('continueAgentClose');
  submit.disabled = false;
}

function confirmClose(title, machine, payload, { direction = false, plan = null } = {}) {
  const group = payload.scope === 'window' || payload.scope === 'session';
  const [action, warning] = closeLabels[payload.scope];
  const label = t(action);
  const executorCount = plan?.executorCount || 0;
  const cancel = button(t('cancel'), 'secondary', closeSheet);
  const submit = button(label, 'secondary danger', async () => {
    submit.disabled = true;
    let confirmed = plan;
    if (direction && !confirmed) {
      try { confirmed = await api('/api/close', 'POST', { ...payload, previewDirection: true }); }
      catch (error) { submit.disabled = false; toast(error.message); return; }
      if (!mainSheet.isOpen || !form.isConnected) return;
      if (confirmed.executorCount) {
        confirmClose(title, machine, payload, { direction, plan: confirmed });
        return;
      }
    }
    const request = confirmed ? { ...payload, directionConfirmation: confirmed.token } : payload;
    if (group) {
      try {
        await api('/api/close', 'POST', request);
        if (form.isConnected) closeSheet();
        await refresh(true);
        if (route === 'sessions' && document.activeElement === document.body) focus('list-heading');
      } catch (error) {
        submit.disabled = false;
        toast(error.message);
        refresh();
      }
      return;
    }
    await closeWorkspaceRecord(request);
  });
  const form = sheetActions(cancel, submit);
  const target = make('p', 'sheet-target', title + ' · ' + machine);
  const copy = executorCount ? t('confirmCloseExecutors', { count: executorCount })
    : t(payload.linked ? 'confirmLinkedWindowClose' : warning);
  showSheet(executorCount ? t('confirmDirectionCloseAgain') : label,
    [target, make('p', 'sheet-copy', copy), form], { anchor: mainSheet.anchor, trigger: mainSheet.invoker });
  cancel.focus();
}

const browserDraftReasons = {
  draft: 'executorCloseBrowserDraft',
  unsaved: 'executorForceUnsavedBrowserDraft',
  viewing: 'executorCloseBrowserViewing',
  busy: 'executorCloseBrowserBusy',
  unverified: 'executorCloseBrowserUnverified',
  terminal: 'executorCloseTerminalViewing',
};

const executorCompanionLabels = {
  'botmux-mcp': 'BotMux MCP',
  'playwright-mcp': 'Playwright MCP',
  'codex-code-mode': 'Codex Code Mode',
};

const executorForceReasons = {
  executor_force_other_processes: 'executorForceOtherProcesses',
  executor_force_queued: 'executorForceQueued',
  executor_force_subagent: 'executorForceSubagent',
};

async function showProtectedExecutorClose(title, machine, payload, item) {
  const options = { anchor: mainSheet.anchor, trigger: mainSheet.invoker };
  const target = make('p', 'sheet-target', title + ' · ' + machine);
  const details = make('div', 'close-agent-review');
  const status = make('p', 'sheet-copy', t('checkingAgentClose'));
  status.setAttribute('role', 'status');
  details.append(status);
  const cancel = button(t('cancel'), 'secondary', closeSheet);
  showSheet(t('askCloseAgent'), [target, details, sheetActions(cancel)], options);
  cancel.focus();
  const keys = executorDraftKeys({ ...item, node: payload.node });
  const currentView = () => {
    const view = chatSession.view;
    return view?.executorView && view.target.agent === item.id && view.target.pane === item.pane.key ? view : null;
  };
  const localBlocker = () => {
    const view = currentView();
    const evidence = view ? executorDraftEvidence(view) : localExecutorDraft(keys);
    if (evidence === 'busy' || (view && (chatSession.busyFor(view) || composerImages.pending(view.key)))
        || keys.some((key) => chatState.deliveries(key).some(({ state }) => state !== 'failed'))) return 'busy';
    if (evidence === 'draft' || evidence === 'unsaved') return evidence;
    if (keys.some((key) => chatState.draftVersion(key) || chatState.settings(key).pending)) return 'unsaved';
  };
  const retry = () => button(t('executorCloseReviewAgain'), 'secondary',
    () => showProtectedExecutorClose(title, machine, payload, item));
  let preview;
  let localReason;
  try {
    const registration = currentView()?.executorView;
    if (registration) await Promise.all([registration.job, registration.reporting]);
    localReason = localBlocker();
    if (localReason === 'draft' && registration?.ready && !registration.closed) {
      await sendExecutorView({ ...registration.input, hold: true, report: true, evidence: 'draft' });
    }
    preview = await api('/api/executor-close-review', 'POST', {
      ...payload, view: registration?.input.view, forceReview: true, ...(localReason === 'draft' && { savedBrowserDraft: true }),
    });
  } catch (error) {
    if (status.isConnected) {
      status.textContent = error.message;
      cancel.parentElement.append(retry());
    }
    return;
  }
  if (!status.isConnected || !mainSheet.isOpen) return;
  const reasons = preview.blockers.filter((reason) => !(preview.force && reason === 'draft'));
  if (localReason && !(preview.force && localReason === 'draft')) reasons.push(localReason);
  status.textContent = reasons.length ? '' : t('executorCloseReviewClear');
  if (reasons.length) {
    const list = make('ul', 'sheet-copy close-agent-tasks');
    for (const reason of new Set(reasons)) list.append(make('li', '', t(browserDraftReasons[reason])));
    details.append(list);
    cancel.parentElement.append(retry());
    return;
  }
  const close = async (submit, forceConfirmation) => {
    submit.disabled = true;
    const view = currentView();
    const registration = view?.executorView;
    if (registration) {
      registration.paused = true;
      paintComposer();
    }
    let requested = false;
    try {
      if (registration) await Promise.all([registration.job, registration.reporting]);
      const reason = localBlocker();
      if (reason && !(forceConfirmation && reason === 'draft' && localReason === 'draft')) {
        throw new Error(t(browserDraftReasons[reason]));
      }
      if (registration && !registration.closed) {
        await sendExecutorView({ ...registration.input, hold: true, report: true, evidence: reason === 'draft' ? 'draft' : 'paused' });
      }
      const result = await api('/api/close', 'POST', { ...payload, inactiveOnly: true, forceConfirmation });
      requested = true;
      if (details.isConnected && mainSheet.isOpen) closeSheet();
      if (result.status === 'waiting-exit') toast(t('executorCloseWaitingExit'));
      await refresh(true);
    } catch (error) {
      status.textContent = error.message;
      submit.replaceWith(retry());
    } finally {
      if (!requested && registration && !registration.closed && chatSession.view === view) {
        registration.paused = false;
        registration.reportAt = 0;
        guardExecutorView(view);
        paintComposer();
      }
    }
  };
  if (preview.forceIssue) {
    const label = executorForceReasons[preview.forceIssueCode];
    status.textContent = label ? t(label) : preview.forceIssue;
    cancel.parentElement.append(retry());
    return;
  }
  if (preview.force) {
    const { confirmation, processes, otherPaneCount, thread, terminal, goalPending, tasks, browserDrafts } = preview.force;
    status.textContent = t(thread === 'unloaded' ? 'executorCloseUnverified' : 'executorForceAvailable');
    cancel.parentElement.append(button(t('forceQuitExecutor'), 'secondary danger', () => {
      const keep = button(t('cancel'), 'secondary', closeSheet);
      const submit = button(t('forceQuitExecutor'), 'secondary danger', () => close(submit, confirmation));
      const names = make('ul', 'sheet-copy close-agent-tasks');
      for (const { kind, name } of processes) {
        names.append(make('li', '', kind === 'work'
          ? t('executorForceChildProcess', { name }) : executorCompanionLabels[kind] || kind));
      }
      status.textContent = '';
      const impact = [make('p', 'sheet-copy', t('executorForceConsequences'))];
      impact.push(make('p', 'sheet-copy', t('executorForceLocalQueue')));
      if (processes.length) impact.push(names);
      if (thread === 'unloaded') impact.push(make('p', 'sheet-copy', t('executorForceThreadUnloaded')));
      if (thread === 'active') impact.push(make('p', 'sheet-copy', t('executorForceRunningTurn')));
      if (goalPending) impact.push(make('p', 'sheet-copy', t('executorForceGoal')));
      if (tasks.length) {
        impact.push(make('p', 'sheet-copy', t('executorForceTasks')));
        const cards = make('ul', 'sheet-copy close-agent-tasks');
        for (const task of tasks) {
          cards.append(make('li', '', '#' + task.task + ' ' + task.title + ' · ' + taskStateLabel(t, task.state)));
        }
        impact.push(cards);
      }
      if (terminal === 'draft') impact.push(make('p', 'sheet-copy', t('executorForceTerminalDraft')));
      else if (terminal === 'obscured') impact.push(make('p', 'sheet-copy', t('executorForceUnverifiedTerminalDraft')));
      if (browserDrafts || localReason === 'draft') impact.push(make('p', 'sheet-copy', t('executorForceSavedBrowserDraft')));
      if (otherPaneCount) impact.push(make('p', 'sheet-copy', t('executorForceOtherPanes', { count: otherPaneCount })));
      details.replaceChildren(...impact, status);
      showSheet(t('askForceQuitExecutor'), [target, details, sheetActions(keep, submit)], options);
      keep.focus();
    }));
    return;
  }
  if (!preview.review) {
    status.textContent = t('executorForceUnavailable');
    cancel.parentElement.append(retry());
    return;
  }
  const submit = button(t('closeAgent'), 'secondary danger', () => close(submit));
  cancel.parentElement.append(submit);
}

function closeChoice(title, machine, payload, allowed, { exited = false, direction = false, protectedExecutor } = {}) {
  const [action, question] = payload.scope === 'agent' ? ['closeAgent', 'askCloseAgent'] : closeLabels[payload.scope];
  const row = menuChoice('close', 'close', t(action),
    allowed ? '' : t(exited ? 'agentExited' : 'closeIdleOnly'),
    () => protectedExecutor ? showProtectedExecutorClose(title, machine, payload, protectedExecutor)
      : payload.scope === 'agent' ? showAgentClose(title, machine, payload, action, question)
      : confirmClose(title, machine, payload, { direction }));
  row.classList.add('danger');
  row.disabled = !allowed;
  return row;
}

function moveDestinations(item, machine) {
  if (!canWrite() || item.sessionRecord || !item.canMove || machine.state !== 'online') return [];
  const assignment = directionAssignments.find((entry) =>
    entry.executorNode === machine.id && entry.executorThread === (item.taskThread || item.thread)
    && entry.executorDirection === item.direction && (entry.active || executorPlacements)
    && Number.isSafeInteger(entry.revision));
  const ownerNode = assignment?.ownerNode ?? machine.id;
  const ownerDirection = assignment?.ownerDirection ?? item.direction;
  const transfer = {
    task: assignment?.active ? assignment.task : null,
    revision: assignment?.active || assignment?.task === null ? assignment.revision : 0,
    ownerNode, ownerDirection, executorDirection: item.direction,
  };
  return machines.flatMap((target) => {
    if (target.state !== 'online') return [];
    return (target.sessions || []).flatMap((session) => {
      if (!session.moveDirection || (ownerNode === target.id && ownerDirection === session.moveDirection)) return [];
      const physical = target.id === machine.id && session.id !== item.pane.session
        && ownerNode === machine.id && ownerDirection === item.direction;
      if (physical) return [{ ...session, node: target.id }];
      if ((!assignment?.active && !executorPlacements) || !item.thread || !item.direction
          || machine.executorHandoff !== 1 || target.executorHandoff !== 1) return [];
      return [{ ...session, node: target.id, machineName: target.name || target.id, assignment: transfer }];
    });
  });
}

async function moveAgent(item, machine, destination) {
  const key = recordKey(item);
  if (pendingAgentMoves.has(key)) return;
  pendingAgentMoves.add(key);
  const target = machines.find(({ id }) => id === destination.node);
  const owner = target?.agents?.find((agent) => isDirectionOwner(agent) && agent.pane?.session === destination.id);
  if (owner) revealTeam(destination.node + '/' + owner.id);
  try {
    const request = {
      node: machine.id, agent: item.id, pane: item.pane.key, source: item.pane.session,
      destination: destination.id, direction: destination.moveDirection,
    };
    if (destination.assignment) {
      const { task, revision, ownerNode, ownerDirection, executorDirection } = destination.assignment;
      request.destinationNode = destination.node;
      request.transfer = { task, revision, ownerNode, ownerDirection, executorDirection,
        thread: item.taskThread || item.thread, requestId: crypto.randomUUID() };
    }
    await api('/api/move-agent', 'POST', request).catch((error) => {
      if (error.code !== 'agent-handoff-pending' && ![502, 504].includes(error.status)) throw error;
      return api('/api/move-agent', 'POST', request);
    });
    toast(destination.assignment
      ? t(destination.assignment.task === null ? 'executorReassigned' : 'executorTransferred', {
        direction: destination.title, machine: machine.name || machine.id,
      })
      : t('agentMoved', { direction: destination.title }));
  } catch (error) {
    toast(error.message);
  } finally {
    pendingAgentMoves.delete(key);
    await refresh(true);
  }
}

function showMoveDestinations(item, machine, title, anchor, trigger) {
  const actions = moveDestinations(item, machine).map((destination) =>
    choice(destination.title, destination.machineName || '', () => {
      closeSheet();
      return moveAgent(item, machine, destination);
    }));
  if (actions.length) actionSheet(t('moveAgentTo', { agent: title }), actions, anchor, trigger);
}

function stoppedDescendantCount(item, machine) {
  const descendants = directionDescendants(machines, directionAssignments, machine.id, item.id);
  if (descendants.some(({ agent }) => !agent.terminatedAt)) return 0;
  return descendants.filter(({ dismissed }) => !dismissed).length;
}

async function dismissTerminated(item, machine, cascade) {
  closeSheet();
  try {
    await api('/api/direction-roster/dismiss', 'POST', {
      node: machine.id, agent: item.thread || item.id, terminatedAt: item.terminatedAt,
      ...(cascade && { cascade }),
    });
    await refresh(true);
  } catch (error) {
    toast(error.message);
  }
}

function confirmDismissClosed(entries, trigger) {
  const byNode = new Map();
  for (const { agent, machine } of entries) {
    if (!byNode.has(machine.id)) byNode.set(machine.id, []);
    byNode.get(machine.id).push({ id: agent.thread || agent.rosterThread || agent.id, at: agent.terminatedAt });
  }
  const heading = t('dismissClosedAgents');
  const submit = button(heading, 'primary', async () => {
    submit.disabled = true;
    let dismissed = 0, skipped = 0;
    try {
      for (const [node, list] of byNode) {
        for (let start = 0; start < list.length; start += 200) {
          const records = list.slice(start, start + 200);
          const result = await api('/api/direction-roster/dismiss-ended', 'POST', { node, records });
          dismissed += result.dismissed;
          skipped += result.skipped;
        }
      }
      if (submit.isConnected) closeSheet();
      toast(skipped ? t('dismissEndedRecordsPartial', { dismissed, skipped })
        : dismissed ? t('dismissEndedRecordsDone', { count: dismissed }) : t('dismissEndedRecordsEmpty'));
    } catch (error) {
      submit.disabled = false;
      toast(error.message);
    } finally {
      await refresh(true);
    }
  });
  showSheet(heading, [make('p', 'sheet-copy', t('dismissClosedConfirm', { count: entries.length })),
    sheetActions(button(t('cancel'), 'secondary', closeSheet), submit)], { trigger, adaptive: true });
}

async function dismissEndedRecords(item, machine) {
  closeSheet();
  try {
    const { dismissed, skipped } = await api('/api/direction-roster/dismiss-ended', 'POST', {
      node: machine.id, agent: item.id,
    });
    toast(skipped ? t('dismissEndedRecordsPartial', { dismissed, skipped })
      : dismissed ? t('dismissEndedRecordsDone', { count: dismissed }) : t('dismissEndedRecordsEmpty'));
  } catch (error) {
    toast(error.message);
  } finally {
    await refresh(true);
  }
}

function applyMessageFilter(element, row) {
  element.dataset.messageFilterType = messageFilterType(row);
  const wasHidden = element.hidden;
  element.hidden = hiddenMessageTypes.has(element.dataset.messageFilterType);
  return wasHidden !== element.hidden;
}

function refreshMessageFilter() {
  for (const element of document.querySelectorAll('[data-message-filter-type]')) {
    element.hidden = hiddenMessageTypes.has(element.dataset.messageFilterType);
  }
  const target = chatSession.transcript;
  if (target) {
    syncTurnTimings(target);
    syncMessageFolds(target);
  }
  for (const input of document.querySelectorAll('[data-message-filter-option]')) {
    input.setAttribute('aria-checked', String(!hiddenMessageTypes.has(input.dataset.messageFilterOption)));
  }
  for (const control of document.querySelectorAll('[data-message-filter-show-all]')) {
    control.hidden = hiddenMessageTypes.size === 0;
  }
  updateMessageFilterButton();
  paintMessageNavigation();
  requestAnimationFrame(loadEarlierAtTop);
}

function paintMessageFilterTrigger(control) {
  control.classList.toggle('active', hiddenMessageTypes.size > 0);
  control.toggleAttribute('data-filtered', hiddenMessageTypes.size > 0);
  control.setAttribute('aria-label', hiddenMessageTypes.size
    ? `${t('messageFilterButton')} (${hiddenMessageTypes.size})` : t('messageFilterButton'));
}

function updateMessageFilterButton() {
  document.querySelectorAll('.message-filter-trigger').forEach(paintMessageFilterTrigger);
  chatMenu.setAttribute('aria-label', hiddenMessageTypes.size
    ? `${t('moreActions')} · ${t('messageFilterButton')} (${hiddenMessageTypes.size})` : t('moreActions'));
}

function bindMessageFilter(trigger) {
  messageFilterSheet.bind(trigger, () => {
    byId('message-filter-options').replaceChildren(messageFilterOptions());
    messageFilterSheet.open({ anchor: trigger, menu: true, adaptive: true });
  });
}

function messageFilterOptions() {
  const showAll = button(t('showAll'), 'filter-reset', () => {
    hiddenMessageTypes.clear();
    saveMessageFilter(() => sessionStorage, hiddenMessageTypes);
    refreshMessageFilter();
  });
  showAll.dataset.messageFilterShowAll = '';
  showAll.hidden = hiddenMessageTypes.size === 0;
  const resetSlot = make('span', 'message-filter-reset-slot');
  resetSlot.append(showAll);
  const options = filterSection(t('messageFilterShow'), resetSlot);
  options.classList.add('message-filter-options');
  for (const [type, label] of Object.entries(messageFilterLabels)) {
    const input = button('', 'sheet-row filter-option message-filter-option', () => {
      if (hiddenMessageTypes.has(type)) hiddenMessageTypes.delete(type);
      else hiddenMessageTypes.add(type);
      saveMessageFilter(() => sessionStorage, hiddenMessageTypes);
      refreshMessageFilter();
    });
    input.setAttribute('role', 'checkbox');
    input.setAttribute('aria-checked', String(!hiddenMessageTypes.has(type)));
    input.dataset.messageFilterOption = type;
    input.append(make('span', 'filter-name', t(label)), glyph('check'));
    options.append(input);
  }
  return options;
}

function executorExitHistory(machine, selected, title) {
  if (!selected || machine?.state !== 'online' || !machine.snapshotAvailable || machine.catalogStale) return null;
  const exit = machine.executorExits?.find(({ agent, pane }) => [machine.id, agent, pane].join('/') === selected);
  if (!exit) return null;
  const ended = machine.terminatedAgents?.find(({ id }) => id === exit.agent);
  return ended ? withMachine(ended, machine) : { node: machine.id, thread: exit.thread, task: exit.task,
    title: title || t('archivedAgent') };
}

function paintArchivedExecutorDraft() {
  const recovery = archivedExecutorDraft;
  if (!recovery?.region.isConnected) return;
  const draft = chatState.draftVersion(recovery.key);
  recovery.region.hidden = !draft;
  if (recovery.draft === draft) return;
  recovery.draft = draft;
  const text = draft ? quotedPrompt(draft.text, draft.quote) : '';
  recovery.text.value = text;
  recovery.text.hidden = !text;
  recovery.images.replaceChildren(...(draft?.images || []).map(({ mime, content }) => {
    const image = make('img', 'chat-image');
    image.alt = t('attachImages');
    image.src = 'data:' + mime + ';base64,' + content;
    return bindMarkdownImage(image, t);
  }));
}

function openTerminatedHistory(item, trigger, { draftKey = conversationKey(item), liveSelection } = {}) {
  const transcript = make('div', 'archived-transcript');
  const status = make('p', 'sheet-copy');
  status.setAttribute('role', 'status');
  const context = { node: item.node, agent: item.thread, thread: item.thread,
    ...(item.task ? { task: item.task } : { terminatedAt: item.terminatedAt }) };
  let before;
  const older = button(t('olderArchivedMessages'), 'secondary', load);
  older.hidden = true;
  const filter = make('button', 'row-action message-filter-trigger archived-message-filter');
  filter.type = 'button';
  filter.setAttribute('aria-haspopup', 'dialog');
  filter.setAttribute('aria-controls', 'message-filter-dialog');
  filter.setAttribute('aria-expanded', 'false');
  filter.append(glyph('filter'));
  paintMessageFilterTrigger(filter);
  bindMessageFilter(filter);
  const draft = canWrite() && item.thread && draftKey && make('section', 'archived-executor-draft');
  if (draft) {
    draft.setAttribute('aria-label', t('executorClosedDraft'));
    const text = make('textarea');
    text.readOnly = true;
    text.setAttribute('aria-label', t('executorClosedDraft'));
    const images = make('div');
    draft.append(make('p', 'sheet-copy', t('executorClosedDraft')), text, images);
    archivedExecutorDraft = { region: draft, key: draftKey, text, images, liveSelection };
  }
  showSheet(item.title, [make('p', 'sheet-copy', t('terminatedHistory')), ...(draft ? [draft] : []),
    filter, status, older, transcript], { trigger, wide: true });
  paintArchivedExecutorDraft();
  void load();

  async function load() {
    if (!item.thread) {
      status.textContent = t('noReadableHistory');
      return;
    }
    status.textContent = t('readingHistory');
    older.disabled = true;
    try {
      const page = await api(pathWith('/api/history', {
        ...context, includeSkills: '1', ...(before && { before }),
      }));
      if (!transcript.isConnected) return;
      const rows = page.messages.map((message) => {
        const record = normalizeHistoryMessage(message);
        const { role, text, time, images, id, thought, tools, skills } = record;
        const skillLinks = skills && historySkillLinks(skills, id, context, trigger);
        if (role === 'skill') return skillLinks;
        const notice = workbenchMessage(record, null, [], t);
        if (notice) {
          const card = make('article', 'message archived-message');
          paintWorkbenchHistoryCard(card, notice, record, { linkSender: false });
          if (skillLinks) card.append(skillLinks);
          return card;
        }
        const row = make('article', 'archived-message');
        const heading = make('div', 'subheading', role === 'user' ? t('archivedUser') : t('archivedAgent'));
        const clock = messageClock(time);
        if (clock) heading.append(' · ', clock);
        const content = make('div', 'markdown');
        renderChatMarkdown(content, chatMarkdown, text || '', t);
        row.append(heading, content);
        if (thought) paintMessageThought(row, record, content, t);
        for (let index = 0; Number.isSafeInteger(images) && index < Math.min(images, 32); index++) {
          const image = make('img', 'chat-image');
          image.alt = t('attachImages');
          image.src = pathWith('/api/history-image', { ...context, message: id, index });
          row.append(bindMarkdownImage(image, t));
        }
        paintMessageTools(row, tools, t, language, toolDetails, context);
        if (skillLinks) row.append(skillLinks);
        return row;
      });
      for (const [index, row] of rows.entries()) if (row) applyMessageFilter(row, page.messages[index]);
      transcript.prepend(...rows.filter(Boolean));
      before = Number.isSafeInteger(page.before) && page.before > 0 && (!before || page.before < before) ? page.before : null;
      older.hidden = !before;
      status.textContent = transcript.childElementCount ? '' : t('noMessages');
    } catch (error) {
      status.textContent = error.message;
    } finally {
      older.disabled = false;
    }
  }
}

function showAgentRename(item, machine, title, trigger) {
  const { pane, key, session, window, windowName, renameRevision: revision } = item.pane;
  const target = { node: machine.id, agent: item.id, direction: item.direction, pane, key, session, window, windowName, revision };
  const form = make('form', 'workspace-form');
  const name = make('input');
  name.type = 'text';
  name.value = title;
  name.autocomplete = 'off';
  name.autofocus = true;
  name.setAttribute('aria-describedby', 'agent-rename-status');
  const label = make('label', '', t('agentRenameName'));
  label.append(name);
  const notice = make('p', 'sheet-note');
  notice.id = 'agent-rename-status';
  notice.setAttribute('role', 'status');
  const save = make('button', 'primary', t('agentRenameSave'));
  save.type = 'submit';
  form.append(label, notice, sheetActions(button(t('cancel'), 'secondary', mainSheet.close), save));
  name.addEventListener('input', () => {
    name.removeAttribute('aria-invalid');
    notice.textContent = '';
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    const value = name.value.trim();
    if (!value || [...value].length > 64 || value.startsWith('-') || /[\u0000-\u001f\u007f-\u009f;]|#(?:\{|\[|\()/.test(name.value)) {
      name.setAttribute('aria-invalid', 'true');
      notice.textContent = t('agentRenameInvalid');
      return name.focus();
    }
    if (value === title) return mainSheet.close();
    save.disabled = name.readOnly = true;
    notice.textContent = '';
    try {
      await api('/api/agents/rename', 'POST', { ...target, title: value });
      if (form.isConnected && mainSheet.isOpen) mainSheet.close();
      toast(t('agentRenamed'));
      await refresh(true);
    } catch (error) {
      const labels = {
        rename_invalid: 'agentRenameInvalid', rename_conflict: 'agentRenameConflict',
        rename_unsupported: 'agentRenameUnsupported', rename_unavailable: 'agentRenameUnavailable',
        rename_failed: 'agentRenameFailed',
      };
      const label = error.status === 403 ? 'agentRenamePermission' : labels[error.code];
      notice.textContent = label ? t(label) : error.message;
    } finally {
      save.disabled = name.readOnly = false;
    }
  });
  showSheet(t('renameAgent'), [form], { trigger, adaptive: true });
  name.select();
}

function agentRenameReason(item, machine) {
  if (!canWrite()) return 'agentRenamePermission';
  if (item.exited || item.terminatedAt) return 'agentRenameEnded';
  if (disconnected || machine.state !== 'online') return 'agentRenameOffline';
  if (machine.catalogStale || machine.snapshotAvailable === false || item.stale) return 'agentRenameChecking';
  if (machine.agentRename === null) return 'agentRenameUnavailable';
  if (machine.agentRename !== true) return 'agentRenameUnsupported';
  if (item.pane?.launchPending) return 'agentRenameStarting';
  if (item.canRename !== true || !item.pane?.key) return 'agentRenameChecking';
  return '';
}

let pollCliOperation;
function showCliPanel(item, trigger) {
  const target = chatTarget(item);
  const title = agentKindName(item.kind) + ' · ' + t('cliControls');
  const panel = make('div', 'cli-fields');
  const status = make('p', 'sheet-note', t('cliChecking'));
  panel.append(status);
  showSheet(title, [panel], { trigger, adaptive: true });
  const current = () => panel.isConnected && byId('overlay').open && accessRole === 'owner' && !disconnected;
  const call = (operation, fields = {}) => api('/api/cli-lifecycle', 'POST', { ...target, operation, ...fields });
  const failed = () => { if (current()) panel.replaceChildren(make('p', 'sheet-note', t('cliUnavailable'))); };
  const render = (info) => {
    if (!current()) return;
    const capabilities = info.capabilities;
    const badges = make('div', 'cli-badges');
    for (const key of ['images', 'queue', 'stop', 'steering', 'questions', 'model', 'permission', 'speed', 'commands', 'resume']) {
      if (capabilities[key]) badges.append(make('span', '', t('cliFeature_' + key)));
    }
    const version = make('strong', '', info.command + ' ' + (info.version || t('cliUnknown')));
    const detail = make('p', 'sheet-note', t('cliScope', { host: item.host || item.node, transport: capabilities.transport }));
    const parts = [version, detail, badges, make('small', 'sheet-note', t('cliScopeNote'))];
    if (info.auth) parts.push(make('p', '', t('cliAccount_' + info.auth)));
    if (info.startupUpdate) parts.push(make('p', 'sheet-note', t('cliStartupUpdate')));
    if (info.updateOnIdle) parts.push(make('p', 'sheet-note', t('cliIdleUpdate')));
    if (info.busy) parts.push(make('p', 'sheet-note', t('cliRunning')));
    const run = async (operation) => {
      if (!current()) return;
      const message = make('p', 'sheet-note', t('cliRunning'));
      panel.replaceChildren(version, detail, message);
      try {
        const { job } = await call(operation, { ticket: info.ticket });
        let loading = false;
        const poll = async () => {
          if (!current()) { if (pollCliOperation === poll) pollCliOperation = undefined; return; }
          if (loading) return;
          loading = true;
          try {
            const result = await call('poll', { job });
            if (!current() || pollCliOperation !== poll) return;
            if (['authorization', 'device'].includes(result.phase) && !panel.querySelector('a')) {
              const device = result.phase === 'device';
              const link = make('a', 'primary', t(info.command === 'codex' ? 'cliOpenLogin' : 'cliBrowserLogin'));
              const url = new URL(info.command === 'codex' ? 'https://auth.openai.com/codex/device' : result.link);
              const trusted = { traex: info.traexLoginHosts || [], codex: ['auth.openai.com'], agy: ['accounts.google.com'],
                claude: ['claude.ai', 'platform.claude.com', 'console.anthropic.com'] };
              if (url.protocol !== 'https:' || url.username || url.password || url.port
                  || !trusted[info.command]?.includes(url.hostname)) throw new Error();
              link.href = url.href;
              link.target = '_blank';
              link.rel = 'noopener noreferrer';
              const cancel = button(t('cancel'), 'secondary', () => {
                pollCliOperation = undefined;
                panel.replaceChildren(message);
                call('cancel', { job }).then(() => { if (current()) closeSheet(); }, failed);
              });
              if (device) {
                panel.replaceChildren(version, detail, ...(result.code ? [make('p', '', t('cliDeviceNotice')), make('code', '', result.code)] : []), link, cancel);
              } else {
                const field = make('input', 'text-field');
                field.type = 'password';
                field.autocomplete = 'off';
                field.maxLength = 2048;
                field.placeholder = t('cliAuthorization');
                field.setAttribute('aria-label', field.placeholder);
                const submit = button(t('cliSubmitCode'), 'primary', async () => {
                  if (!current() || submit.disabled || pollCliOperation !== poll) return;
                  const answer = field.value.trim();
                  if (!/^[A-Za-z0-9._~+#/=:-]{4,2048}$/.test(answer)) return field.focus();
                  field.value = '';
                  submit.disabled = true;
                  panel.replaceChildren(version, detail, message, cancel);
                  try { await call('authorize', { job, answer }); } catch { failed(); }
                });
                panel.replaceChildren(version, detail, link, make('p', '', t('cliCodeHelp')), field, sheetActions(cancel, submit));
              }
            }
            if (['finished', 'failed'].includes(result.phase)) {
              pollCliOperation = undefined;
              panel.replaceChildren(make('p', '', t(result.phase === 'finished' ? 'cliFinished' : 'cliUnavailable')),
                button(t('cliRecheck'), 'secondary', () => call('inspect').then(render, failed)));
            }
          } catch { if (pollCliOperation === poll) { pollCliOperation = undefined; failed(); } }
          finally { loading = false; }
        };
        if (current()) { pollCliOperation = poll; void poll(); }
      } catch { failed(); }
    };
    for (const operation of ['login', 'update']) {
      if (!info[operation]) continue;
      const codex = info.command === 'codex';
      const sso = info.command === 'traex';
      parts.push(button(t(operation === 'login' ? (codex ? 'cliLogin' : sso ? 'cliSso' : 'cliSignIn') : 'cliUpdate'), 'secondary', () => {
        panel.replaceChildren(version, detail, make('p', '', t(operation === 'login' ? (codex ? 'cliLoginConfirm' : sso ? 'cliSsoConfirm' : 'cliSignInConfirm') : 'cliUpdateConfirm')),
          sheetActions(button(t('cancel'), 'secondary', () => render(info)),
            button(t('pickerConfirm'), 'primary', () => run(operation))));
      }));
    }
    panel.replaceChildren(...parts);
  };
  call('inspect').then(render, failed);
}

function showRecordMenu(item, machine, pinned, anchor, trigger,
  { includeTerminal = true, includeSideTerminal = false, includeFilter = false, listMenu = false } = {}) {
  const session = item.sessionRecord;
  const title = item.organization?.title || item.manualTitle || (item.worker?.direction ? item.worker.title : item.worker?.name || item.title);
  const actions = [];
  if (!session && machine.state === 'online' && accessRole === 'owner' && hasCliControls(item)) {
    actions.push(menuChoice('access', 'settings', t('cliControls'), agentKindName(item.kind), () => showCliPanel(item, trigger)));
  }
  if (!session && !item.terminatedAt && !item.exited && item.direction && agentRole(item)) {
    const reason = agentRenameReason(item, machine);
    const label = t('renameAgent');
    const rename = menuChoice('rename', 'edit', label, reason && t(reason), () => {
      if (!reason) showAgentRename(item, machine, title, trigger);
    });
    if (reason) {
      const detail = rename.querySelector('small');
      detail.id = 'agent-rename-reason';
      rename.classList.add('rename-unavailable');
      rename.setAttribute('aria-disabled', 'true');
      rename.setAttribute('aria-label', label);
      rename.setAttribute('aria-describedby', detail.id);
      delete rename.dataset.tooltipOverflow;
    }
    actions.push(rename);
  }
  if (!session && item.organization?.key && accessRole === 'owner') {
    const suggested = item.organization.automaticGroup;
    const hint = suggested && suggested !== item.organization.group ? t('suggestedFolder', { folder: suggested }) : '';
    actions.push(menuChoice('organize', 'grouped-sort', t('organizeAgent'), hint, () => editAgentSection({
      info: item.organization, t, showSheet, trigger, close: mainSheet.close,
      async save(value) {
        await api('/api/agents/organization', 'POST', value);
        await refresh(true);
      },
    })));
  }
  let dismissRecords;
  if (canWrite() && sharedDirections && !session && item.direction && isDirectionOwner(item)) {
    const ended = machine.endedDirectionCounts?.[item.id];
    if (Number.isSafeInteger(ended) && ended > 0) {
      dismissRecords = menuChoice('close', 'dismiss-records', t('dismissEndedRecords'), t('endedRecordCount', { count: ended }),
        () => dismissEndedRecords(item, machine));
    }
  }
  if (item.terminatedAt) {
    if (canWrite()) {
      const count = item.expert ? stoppedDescendantCount(item, machine) : 0;
      actions.push(menuChoice('close', 'dismiss-records', t('dismissTerminatedAgent'), '',
        () => dismissTerminated(item, machine, count)));
      if (dismissRecords) actions.push(dismissRecords);
    }
    if (actions.length) actionSheet(title, actions, anchor, trigger);
    return;
  }
  if (canWrite() && session && item.pane && machine.state === 'online') {
    actions.push(menuChoice('add', 'plus', t('newTerminal'), '', () => shellSheet(item, trigger)));
  }
  const closeKey = item.closeKey || item.pane?.key;
  if (canWrite() && session && closeKey && machine.state === 'online' && typeof item.canClose === 'boolean') {
    const agents = (machine.agents || []).filter((agent) => !agent.exited && !agent.stale
      && agent.pane?.session === item.id && !agent.pane.linked);
    const owner = agents.find((agent) => agent.direction && isDirectionOwner(agent));
    // A managed Session may still carry Executors now owned by another direction.
    const directionOnly = owner && hasTransferredExecutor(agents, directionAssignments, machine.id);
    const payload = directionOnly
      ? { node: machine.id, scope: 'agent', agent: owner.id, pane: owner.pane.key }
      : { node: machine.id, scope: 'session', session: item.id, pane: closeKey };
    actions.push(closeChoice(title, machine.name, payload, directionOnly ? owner.canClose : item.canClose,
      { direction: Boolean(owner) }));
  }
  if (!session && item.pane && !item.exited) {
    const direction = canWrite() && !item.stale && item.direction && isDirectionOwner(item)
      && subdirectionLocation({ node: machine.id, session: item.pane.session, direction: item.direction },
        { agent: item.id, pane: item.pane.key });
    if (direction) {
      actions.push(menuChoice('add', 'plus', t('addSubdirection'), '', () => showSubdirectionForm(direction, trigger)));
      if (accessRole === 'owner') {
        actions.push(menuChoice('organize', 'settings', t('executorDefaults'), '',
          () => showDirectionExecutorDefaults(direction, trigger)));
      }
    }
    if (includeTerminal) {
      const agentTerminal = item.kind !== 'shell';
      const terminal = menuChoice(agentTerminal ? 'agentTerminal' : 'access', 'terminal',
        t(agentTerminal ? 'agentTerminal' : 'openTerminal'), '', () =>
        openPaneTerminal(machine.id, item.pane, { takeInput: agentTerminal || item.state === 'blocked', title, trigger, agentTerminal }));
      terminal.disabled = disconnected || machine.state !== 'online';
      actions.push(terminal);
    }
  }
  if (includeSideTerminal && item.chat && item.pane && !item.exited) {
    const sideTerminal = menuChoice('access', 'terminal', t('sideShellOpen'), '', () => openSideTerminal(item, trigger));
    const pending = sideTerminalPending.get(activeKey);
    if (pending) {
      sideTerminal.disabled = true;
      pending.button = sideTerminal;
    }
    actions.push(sideTerminal);
  }
  if (canWrite() && machine.sidebar && item.pane && !item.fixedPin && (!item.worker || item.worker.direction)) {
    const target = session ? item.id : item.pane.window;
    const assistant = !session && machine.pinnedAgents?.some((card) => card.pane?.window === target && card.assistant);
    const payload = { node: machine.id, scope: session ? 'session' : 'agent', target, pane: item.pane.key, pinned: !pinned };
    const pin = menuChoice('pin', 'pin', t(pinned ? 'unpin' : 'pin'), assistant ? t('assistantPinned') : '', async () => {
      if (workspaceChanges.pinPending(payload)) return;
      closeSheet();
      await changeWorkspace('pin', payload);
    });
    pin.disabled = Boolean(assistant) || workspaceChanges.pinPending(payload);
    actions.push(pin);
  }
  let closeAgent;
  if (canWrite() && !session && item.pane && item.kind !== 'shell') {
    const peer = canSwitchPeer(item);
    if ((peer || (listMenu && item.direction)) && accessRole === 'owner' && !item.exited && !item.stale && !item.pane.teamPane
        && !item.pane.directionSubowner && agentProvider(item.kind)) {
      const switchAgent = menuChoice('organize', 'sessions', t(peer && item.pane.handoff ? 'peerProgress' : 'codingAgentSwitch'), '',
        () => (peer ? showPeerHandoff : showCodingAgentSwitch)(item, machine, trigger));
      switchAgent.disabled = disconnected || machine.state !== 'online';
      actions.push(switchAgent);
    }
    if (moveDestinations(item, machine).length) {
      const move = menuChoice('organize', 'sessions', t('moveAgent'), '',
        () => showMoveDestinations(item, machine, title, anchor, trigger));
      move.disabled = pendingAgentMoves.has(recordKey(item));
      actions.push(move);
    }
    const payload = { node: machine.id, scope: 'agent', agent: item.id, pane: item.pane.key, window: item.pane.window };
    const protectedExecutor = item.executorDraftReview && accessRole === 'owner'
      && directionAssignments.some((entry) => entry.executorNode === machine.id && entry.task
        && entry.executorThread === (item.taskThread || item.thread));
    closeAgent = closeChoice(title, machine.name, payload, item.canClose, { exited: item.exited,
      ...(protectedExecutor && { protectedExecutor: item }) });
  }
  if (includeFilter) {
    const label = hiddenMessageTypes.size ? `${t('messageFilterButton')} (${hiddenMessageTypes.size})` : t('messageFilterButton');
    const filter = menuChoice('filter', 'filter', label, '', () => {
      closeSheet();
      byId('message-filter-options').replaceChildren(messageFilterOptions());
      messageFilterSheet.open({ anchor: trigger, trigger, menu: true, adaptive: true });
    });
    actions.push(filter);
  }
  if (dismissRecords) actions.push(dismissRecords);
  if (closeAgent) actions.push(closeAgent);
  if (actions.length) actionSheet(title, actions, anchor, trigger);
}

function controlPeer(item, action, profile, requestId = crypto.randomUUID()) {
  return api('/api/peer-handoff', 'POST', { ...chatTarget(item), action, profile, requestId,
    expected: item.pane.handoff?.marker || '' });
}

function paintPeerProgress() {
  const panel = byId('peer-progress');
  const item = active;
  const state = route === 'agents' && item?.pane?.handoff;
  panel.hidden = !state || accessRole !== 'owner' || item.exited;
  if (panel.hidden) {
    if (!panel.firstChild) return;
    panel.replaceChildren();
    delete panel.dataset.signature;
    return;
  }
  const machine = machines.find((m) => m.id === item.node);
  const other = state.target && machine?.agents?.find((a) => !a.exited && a.pane?.pane === state.target);
  const disabled = !canWrite() || item.stale || machine?.state !== 'online';
  const signature = [item.node, item.pane.key, state.marker, other?.id, disabled].join('/');
  if (panel.dataset.signature === signature) return;
  panel.dataset.signature = signature;
  const { phase, profile } = state;
  const cli = peerProfiles.find((option) => option.value === profile)?.label || profile;
  const step = { requested: 1, starting: 2, awaiting: 3, countdown: 4, committing: 4, blocked: 4, failed: 2 }[phase];
  const info = make('div');
  info.append(make('strong', '', t('peerStep', { cli, step })),
    make('div', '', t('peerPhase_' + phase, { pane: state.target,
      time: new Date(state.time * 1000).toLocaleTimeString() })));
  info.setAttribute('role', 'status');
  panel.replaceChildren(info);
  if (phase === 'countdown') {
    const timer = make('span');
    timer.setAttribute('role', 'timer');
    panel.append(timer);
    const tick = () => {
      if (!timer.isConnected || panel.hidden) return;
      const seconds = Math.ceil((state.time * 1000 - Date.now()) / 1000);
      timer.textContent = seconds > 0 ? t('peerSeconds', { seconds }) : '';
      if (seconds > 0) setTimeout(tick, 1000);
    };
    tick();
  }
  const add = (label, onClick) => {
    const button = make('button', 'secondary', t(label));
    button.type = 'button';
    button.disabled = disabled;
    button.addEventListener('click', onClick);
    panel.append(button);
    return button;
  };
  async function update(action) {
    const controls = panel.querySelectorAll('button');
    controls.forEach((button) => { button.disabled = true; });
    try {
      await controlPeer(item, action, profile);
      if (action === 'cancel') toast(t('peerCancelled'));
    } catch (error) { toast(error.message); }
    finally {
      await refresh(true);
      controls.forEach((button) => { button.disabled = disabled; });
    }
  }
  if (other) add('peerView', () => openRecord(withMachine(other, machine), { focusComposer: false }));
  if (phase === 'blocked') add('peerRetry', () => update('retry'));
  if (phase === 'failed' || phase === 'requested') {
    add('peerRetry', (event) => showPeerHandoff(item, machine, event.currentTarget, true));
  }
  if (!['starting', 'committing'].includes(phase)) add('peerCancel', () => update('cancel'));
}

function showPeerHandoff(item, machine, trigger, retry = false) {
  if (!retry && item.pane.handoff) {
    closeSheet();
    openRecord(item, { focusComposer: false });
    return;
  }
  const target = chatTarget(item);
  const key = codingAgentHandoffKey(target) + '/peer';
  const form = make('form', 'workspace-form');
  const picker = make('button', 'picker-button');
  const label = make('label', '', t('codingAgentSwitchSummary'));
  const note = make('textarea', 'scrollable');
  note.rows = 4;
  note.maxLength = 2000;
  note.value = chatState.draft(key);
  note.addEventListener('input', () => chatState.saveDraft(key, note.value));
  label.append(note);
  const feedback = make('p', 'sheet-note');
  feedback.setAttribute('role', 'status');
  const apply = make('button', 'primary', t('peerHandoffSubmit'));
  apply.type = 'submit';
  let profile = item.pane.handoff?.profile || '';
  apply.disabled = !profile;
  setPicker(picker, t('codingAgentSwitchTarget'), peerProfiles, profile, (value) => {
    profile = value;
    apply.disabled = !value;
  }, { selectFirst: false, wrap: true, placeholder: t('codingAgentSwitchTarget') });
  form.append(make('p', 'sheet-copy', t('peerHandoffHint', { node: machine.name })),
    picker, label, feedback, sheetActions(apply));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (apply.disabled || !profile) return;
    apply.disabled = picker.disabled = note.disabled = true;
    try {
      const release = rightPanel.releaseInput(target);
      if (release && !await release) throw new Error(t('chatTerminalReleaseUnconfirmed'));
      if (chatState.hasUnsent(unsentKey(item))) throw new Error(t('peerHandoffDraft'));
      const requestId = crypto.randomUUID();
      await controlPeer(item, 'prepare', profile, requestId);
      const text = peerHandoffText(profile, requestId, note.value);
      await api('/api/prompt', 'POST', { ...target, text, requestId, protocolVersion: 1 });
      if (form.isConnected) {
        closeSheet();
        if (recordKey(item) !== activeKey) openRecord(item, { focusComposer: false });
      }
      toast(t('peerHandoffRequested'));
      await refresh(true);
    } catch (error) {
      apply.disabled = picker.disabled = note.disabled = false;
      feedback.textContent = error.message;
      if (!form.isConnected) toast(error.message);
      await refresh(true);
      const current = machines.find((m) => m.id === item.node)?.agents?.find((a) => a.id === item.id && a.pane?.key === target.pane);
      if (current?.pane.handoff && form.isConnected) {
        closeSheet();
        openRecord(withMachine(current, machine), { focusComposer: false });
        toast(error.message);
      }
    }
  });
  showSheet(t('codingAgentSwitch'), [form], { trigger });
}

async function showCodingAgentSwitch(item, machine, trigger) {
  const identity = { node: machine.id, agent: item.id, pane: item.pane.key };
  const summaryKey = codingAgentHandoffKey(identity) + '/before-switch';
  const form = make('form', 'workspace-form');
  const context = make('p', 'sheet-copy', t('codingAgentSwitchContext', { node: machine.name }));
  const picker = make('button', 'picker-button');
  const modelInput = make('input');
  modelInput.type = 'text';
  modelInput.maxLength = 128;
  modelInput.placeholder = t('codingAgentSwitchModelPlaceholder');
  const modelLabel = make('label', '', t('codingAgentSwitchModel'));
  modelLabel.append(modelInput);
  modelLabel.hidden = true;
  const currentLabel = agentKindName(item.kind) || t('codingAgentSwitchTarget');
  const pickerSettings = { selectFirst: false, wrap: true };
  setPicker(picker, t('codingAgentSwitchTarget'), [], '', null, { ...pickerSettings, placeholder: currentLabel });
  const summary = make('textarea', 'scrollable');
  summary.rows = 4;
  summary.value = chatState.draft(summaryKey);
  summary.setAttribute('aria-describedby', 'agent-switch-summary-hint');
  const label = make('label', '', t('codingAgentSwitchSummary'));
  label.append(summary);
  const hint = make('p', 'sheet-note', t('codingAgentSwitchSummaryHint'));
  hint.id = 'agent-switch-summary-hint';
  const writeSummary = () => {
    chatState.saveDraft(summaryKey, summary.value);
    template.disabled = Boolean(summary.value.trim());
  };
  const template = button(t('codingAgentSwitchTemplate'), 'plain', () => {
    summary.value = t('codingAgentSwitchTemplateText');
    writeSummary();
    summary.focus();
    summary.setSelectionRange(0, 0);
  });
  template.disabled = Boolean(summary.value.trim());
  summary.addEventListener('input', writeSummary);
  const handoff = make('div', 'coding-agent-handoff');
  handoff.hidden = true;
  handoff.append(label, hint, template);
  const reviewDetails = make('div', 'sheet-copy');
  reviewDetails.hidden = true;
  const feedback = make('p', 'sheet-note', t('codingAgentSwitchLoading'));
  feedback.setAttribute('role', 'status');
  const unavailable = make('details', 'sheet-note');
  const reasons = make('ul');
  unavailable.hidden = true;
  unavailable.append(make('summary', '', t('codingAgentSwitchUnavailable')), reasons);
  const setup = button(t('codingAgentSwitchSetup'), 'secondary', () => {
    if (setupPane) openPaneTerminal(machine.id, setupPane, { takeInput: true, title: t('codingAgentSwitchSetup'), trigger });
  });
  setup.hidden = true;
  const apply = make('button', 'primary', t('codingAgentSwitchConfirm'));
  apply.type = 'submit';
  apply.disabled = true;
  form.append(context, picker, modelLabel, unavailable, reviewDetails, handoff, feedback, setup, sheetActions(apply));
  let review;
  let provider;
  let requestId;
  let profileReview;
  let setupPane;
  let blocked = true;
  let recovering = false;
  modelInput.addEventListener('input', () => {
    requestId = undefined;
    profileReview = undefined;
  });
  const visible = () => mainSheet.isOpen && form.isConnected;
  showSheet(t('codingAgentSwitch'), [form], { trigger });
  try {
    const options = await api(pathWith('/api/agent-switch', identity));
    if (!visible()) return;
    if (options.handoffProtocol !== 1) {
      feedback.textContent = t('codingAgentSwitchLegacy');
      return;
    }
    review = options.review;
    blocked = Boolean(options.reason);
    const tasks = options.tasks;
    if (!blocked && (tasks?.tasks?.length || options.sourceWorking || options.sourcePermission || options.permissionCheckOnConfirm)) {
      if (options.sourcePermission) {
        const labels = { manual: 'permission_manual', yolo: 'permission_yolo', automatic: 'permission_autoShort',
          'read-only': 'readOnlyPermission', plan: 'permission_plan' };
        const permission = t(labels[options.sourcePermission] || 'permissionStatusUnavailable');
        reviewDetails.append(make('p', '', t('codingAgentSwitchPermission', { permission })));
      } else if (options.permissionCheckOnConfirm) {
        reviewDetails.append(make('p', '', t('codingAgentSwitchPermissionCheck')));
      }
      if (tasks?.tasks?.length) reviewDetails.append(make('p', '', t('codingAgentSwitchTasks',
        { tasks: tasks.tasks.map((id) => '#' + id).join(', ') })));
      if (tasks?.pending) reviewDetails.append(make('p', '', t('codingAgentSwitchQueued', { count: tasks.pending })));
      if (tasks?.uncertain) reviewDetails.append(make('p', '', t('codingAgentSwitchHeld', { count: tasks.uncertain })));
      if (options.sourceWorking) reviewDetails.append(make('p', '', t('codingAgentSwitchDrain')));
      reviewDetails.hidden = false;
    }
    const targets = (options.targets || []).filter(({ id }) => id !== options.current || id === 'codex');
    const available = targets.filter(({ available }) => available === true);
    const excluded = targets.filter(({ available, reason }) => available !== true && reason);
    unavailable.hidden = excluded.length === 0;
    unavailable.open = available.length === 0;
    reasons.replaceChildren(...excluded.map(({ label, reason }) => make('li', '', label + ' · ' + reason)));
    setPicker(picker, t('codingAgentSwitchTarget'), available.map((target) => ({
      value: target.id, label: target.id === 'codex' && options.current === 'codex'
        ? t('codingAgentSwitchNewCodex') : target.label,
      info: target.loginOnFirstSend ? t('codingAgentSwitchCheckOnSend') : '',
    })), '', (value) => {
      if (provider !== value) {
        requestId = undefined;
        profileReview = undefined;
        setupPane = undefined;
        setup.hidden = true;
      }
      provider = value;
      modelLabel.hidden = value !== 'codex';
      handoff.hidden = blocked || !provider;
      apply.disabled = blocked || !provider;
    }, { ...pickerSettings, placeholder: options.currentLabel
      || options.targets?.find(({ id }) => id === options.current)?.label || currentLabel });
    picker.disabled = blocked || available.length === 0;
    feedback.textContent = options.reason || (options.tasks
      ? (available.length ? '' : t('codingAgentSwitchNoTarget')) : t('codingAgentSwitchLegacy'));
  } catch (error) {
    if (visible()) feedback.textContent = error.code === 'agent_switch_unsupported'
      ? t('codingAgentSwitchUnsupported') : error.message;
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!visible() || apply.disabled || !provider || !review) return;
    const generation = authGeneration;
    const written = summary.value;
    const note = written.trim();
    const model = provider === 'codex' ? modelInput.value.trim() : '';
    const attempt = 'workbench.agent-switch/' + [identity.node, identity.pane, provider, model, review].join('/');
    if (!requestId) {
      try { requestId = sessionStorage.getItem(attempt); } catch {}
      if (!requestId) requestId = crypto.randomUUID();
      try { sessionStorage.setItem(attempt, requestId); } catch {}
    }
    apply.disabled = picker.disabled = template.disabled = summary.readOnly = modelInput.disabled = true;
    feedback.textContent = t('codingAgentSwitchStarting');
    try {
      const request = { ...identity, provider, review, requestId, ...(profileReview && { profileReview }),
        ...(model && { model }) };
      let result = await api('/api/agent-switch', 'POST', request);
      while (result.waitingForSource && visible() && generation === authGeneration) {
        feedback.textContent = t('codingAgentSwitchWaiting');
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (!visible() || generation !== authGeneration) return;
        result = await api('/api/agent-switch', 'POST', request);
      }
      if (result.profileReview) {
        profileReview = result.profileReview;
        if (visible()) {
          const { cli, model, effort, speed } = result.profile;
          feedback.textContent = t('codingAgentSwitchProfile', {
            profile: [agentKindName(cli) || cli, model, effort, speed].filter(Boolean).join(' · '),
          });
        }
        return;
      }
      if (result.transferPending) {
        recovering = true;
        apply.textContent = t('codingAgentSwitchRetry');
      }
      if (!result.paneId) {
        if (visible()) {
          feedback.textContent = result.reason || t('requestFailed');
          setupPane = result.pane;
          setup.hidden = !setupPane;
        }
        return;
      }
      try { sessionStorage.removeItem(attempt); } catch {}
      if (generation !== authGeneration) return;
      if (note && result.paneKey) {
        const handoffKey = codingAgentHandoffKey({ node: machine.id, pane: result.paneKey });
        if (!chatState.draftVersion(handoffKey)) {
          chatState.saveDraft(handoffKey, note);
          if (written === chatState.draft(summaryKey)) chatState.clearDraft(summaryKey);
        }
      }
      await refresh(true);
      if (generation !== authGeneration) return;
      const latest = machines.find(({ id }) => id === machine.id);
      const agent = latest?.agents?.find(({ pane, stale, exited }) => result.paneKey
        && pane?.key === result.paneKey && pane.pane === result.paneId && !stale && !exited);
      const replacement = agent && withMachine(agent, latest);
      if (replacement && supportsChat(replacement)) useCodingAgentHandoff(replacement);
      if (!visible()) return;
      if (result.previousSession || result.handoff) {
        const messages = result.previousSession ? [t('codingAgentSwitchPrevious', { session: result.previousSession })] : [];
        if (result.transfer?.tasks?.length) messages.push(t('codingAgentSwitchMoved', {
          tasks: result.transfer.tasks.map((id) => '#' + id).join(', '),
        }));
        if (result.transfer?.heldNotices) messages.push(t('codingAgentSwitchHeld', { count: result.transfer.heldNotices }));
        if (result.handoff?.state === 'unconfirmed') messages.push(t('codingAgentSwitchHandoffUnconfirmed', { id: result.handoff.messageId }));
        if (messages.length) toast(messages.join(' '));
      }
      if (replacement && supportsChat(replacement)) {
        closeSheet();
        if (!disconnected) openRecord(replacement, { target: 'agents', focusComposer: false });
      } else if (note) {
        showCodingAgentHandoff(note, { trigger, open: result.pane && (() => {
          closeSheet();
          openPaneTerminal(machine.id, result.pane, { title: t('codingAgentSwitch'), trigger });
        }) });
      } else {
        closeSheet();
        if (result.pane && !disconnected) openPaneTerminal(machine.id, result.pane, { title: t('codingAgentSwitch'), trigger });
      }
    } catch (error) {
      if (visible()) feedback.textContent = error.message;
    } finally {
      picker.disabled = recovering;
      apply.disabled = blocked || !provider;
      summary.readOnly = false;
      modelInput.disabled = recovering;
      template.disabled = Boolean(summary.value.trim());
    }
  });
}

function codingAgentHandoffKey({ node, pane }) { return `${node}/agent-handoff/${pane}`; }

function emptyHandoffDestination(key) {
  if (chatState.draftVersion(key) || chatState.deliveries(key).length || chatState.settings(key).pending
      || (chatInput.dataset.thread === key && chatInput.value)) return false;
  try { return storedExecutorDraft(localStorage, [key]) === 'clear'; }
  catch { return false; }
}

function useCodingAgentHandoff(item) {
  const key = conversationKey(item);
  const handoffKey = codingAgentHandoffKey(chatTarget(item));
  const note = chatState.draft(handoffKey);
  if (!note || !emptyHandoffDestination(key)) return false;
  chatState.saveDraft(key, note);
  chatState.clearDraft(handoffKey);
  if (chatInput.dataset.thread === key) chatInput.value = note;
  if (chatSession.view?.key === key) paintComposer();
  return true;
}

function showCodingAgentHandoff(note, { trigger, open, use } = {}) {
  const summary = make('textarea', 'scrollable');
  summary.rows = 6;
  summary.readOnly = true;
  summary.value = note;
  summary.setAttribute('aria-label', t('codingAgentSwitchReviewSummary'));
  const hint = make('p', 'sheet-note', t('codingAgentSwitchSummaryReady'));
  hint.setAttribute('role', 'status');
  const copy = button(t('codingAgentSwitchCopySummary'), 'secondary', async () => {
    try {
      await navigator.clipboard.writeText(note);
      hint.textContent = t('codingAgentSwitchSummaryCopied');
    } catch {
      summary.focus();
      summary.select();
    }
  });
  const actions = sheetActions(copy);
  if (open) actions.append(button(t('agentTerminal'), 'primary', open));
  if (use) actions.append(button(t('codingAgentSwitchUseSummary'), 'primary', () => {
    if (use()) closeSheet();
    else hint.textContent = t('codingAgentSwitchKeepDraft');
  }));
  const body = make('div', 'workspace-form');
  body.append(hint, summary, actions);
  showSheet(t('codingAgentSwitchReviewSummary'), [body], { trigger });
}

function agentTag(kind, fallback = 'terminal') {
  const icon = make('span', 'agent-tag');
  const provider = agentProvider(kind);
  if (provider?.mark) {
    const mark = make('img', 'provider-mark');
    mark.alt = '';
    mark.draggable = false;
    mark.src = '/providers/' + provider.mark + '?v=' + appVersion;
    icon.classList.add('brand');
    icon.append(mark);
  } else icon.append(glyph(fallback));
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

function highlightMoveDestination(element) {
  if (element === highlightedDirection) return;
  highlightedDirection?.classList.remove('agent-drop-active');
  highlightedDirection = element;
  highlightedDirection?.classList.add('agent-drop-active');
}

function paintAgentDropTargets() {
  const { item, machine } = agentDrag;
  const current = machines.find(({ id }) => id === machine.id);
  const executor = current?.agents?.find(({ id, pane, thread }) =>
    id === item.id && pane?.key === item.pane.key && thread === item.thread);
  const destinations = executor ? moveDestinations(executor, current) : [];
  const targets = new Map();
  for (const row of agentGroups.querySelectorAll('[data-move-session]')) {
    const destination = destinations.find(({ node, id }) => node === row.dataset.moveNode && id === row.dataset.moveSession);
    row.classList.toggle('agent-drop-eligible', Boolean(destination));
    if (destination) targets.set(row, destination);
  }
  agentDrag.targets = targets;
  if (!targets.has(highlightedDirection)) highlightMoveDestination(null);
}

function dragDestination(event) {
  const element = event.target.closest('[data-move-session]');
  const destination = agentDrag.targets.get(element);
  return destination && { element, destination };
}

function finishAgentDrag() {
  if (!agentDrag) return;
  agentDrag = null;
  agentGroups.classList.remove('moving-agent');
  highlightMoveDestination(null);
  paintCollection();
}

agentGroups.addEventListener('dragstart', (event) => {
  const source = moveSources.get(event.target);
  if (!source || pendingAgentMoves.has(recordKey(source.item))) return event.preventDefault();
  hideTooltip();
  agentDrag = { ...source };
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('application/x-workbench-agent', source.item.id);
  agentGroups.classList.add('moving-agent');
  paintAgentDropTargets();
});

agentGroups.addEventListener('dragover', (event) => {
  if (!agentDrag) return;
  const target = dragDestination(event);
  highlightMoveDestination(target?.element || null);
  if (!target) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
});

agentGroups.addEventListener('dragleave', (event) => {
  if (!highlightedDirection?.contains(event.relatedTarget)) highlightMoveDestination(null);
});
agentGroups.addEventListener('dragend', finishAgentDrag);
agentGroups.addEventListener('drop', (event) => {
  if (!agentDrag) return;
  const target = dragDestination(event);
  if (!target) return;
  event.preventDefault();
  const { item, machine } = agentDrag;
  finishAgentDrag();
  moveAgent(item, machine, target.destination);
});

const pinFolders = new WeakMap();
function canDropPin(item, machine) {
  return route === 'agents' && accessRole === 'owner' && machine.sidebar && item.organization?.key
    && !item.organization.history && !item.fixedPin && !item.assistant && !item.stale && !item.exited
    && item.pane?.window && !item.pane.linked && !item.pane.teamPane && !item.pane.launchPending;
}

const pinOrder = mountPinOrder(agentGroups, {
  onPin(row, neighbor, before) {
    const source = pinFolders.get(row);
    if (!source || !canDropPin(source.item, source.machine)) return paintCollection();
    const { item, machine } = source;
    changeWorkspace('pin', { node: machine.id, scope: 'agent', target: item.pane.window,
      pane: item.pane.key, pinned: true, ...(neighbor && { relative: neighbor.dataset.pinKey, before }) });
  },
  onFolder(row, group, neighbor, before) {
    const source = pinFolders.get(row);
    const peer = neighbor && pinFolders.get(neighbor)?.item;
    if (!source || !canDropPin(source.item, source.machine) || (neighbor && !peer)) return paintCollection();
    const { item, machine } = source;
    const pinned = Boolean(row.dataset.pinKey);
    const placement = { node: machine.id, agent: item.id, pane: item.pane.key, window: item.pane.window };
    changeWorkspace('folder', { node: machine.id, key: item.organization.key, group,
      [pinned ? 'unpin' : 'arrange']: placement,
      ...(peer && { relative: { key: peer.organization.key, agent: peer.id, pane: peer.pane.key }, before }) },
    { confirmed() { if (pinned) toast(t('unpinnedToFolder', { folder: group })); } });
  },
  onMenu: showPinMoveMenu,
  onCancel() { if (isAgentWorkspace()) paintCollection(); },
  async onMove(row, neighbor, before) {
    const node = row.dataset.pinNode;
    const rack = row.closest('.pinned-records').dataset.pinnedFor;
    const key = route + '/' + node;
    if (!isAgentWorkspace() || !canWrite() || (rack !== key && (route !== 'agents' || rack !== 'agents/all'))) {
      if (isAgentWorkspace()) paintCollection();
      return;
    }
    changeWorkspace('order', { node, scope: route === 'sessions' ? 'session' : 'agent',
      source: row.dataset.pinKey, target: neighbor.dataset.pinKey, before });
  },
});

function recordRow(item, machine, pinned, { pinnedSection = false, pinnedMember = false, reorderable = false, showHost = false } = {}) {
  const key = recordKey(item);
  const teamKey = machine.id + '/' + item.id;
  const sessions = pinnedSection ? expandedPinnedSessions : expandedSessions;
  const toggleSession = () => {
    if (!item.windows?.length) return;
    if (sessions.has(key)) sessions.delete(key);
    else sessions.add(key);
    saveSidebarExpansion();
    paintCollection();
  };
  function toggleTeam() {
    if (expandedTeams.has(teamKey)) expandedTeams.delete(teamKey);
    else expandedTeams.add(teamKey);
    saveSidebarExpansion();
    paintWorkspace();
  }
  const draftKey = unsentKey(item);
  const row = agentListItem(item, {
    t, key, pinnedSection, pinnedMember, reorderable, showHost,
    unsentKey: draftKey, unsent: showUnsentBadge(draftKey),
    current: key === activeKey && (opened || !mobile.matches || isWorkbenchInbox(item)),
    sidebar: machine.sidebar,
    icon: agentTag(item.kind, item.sessionRecord ? 'sessions' : 'terminal'),
    kindName: agentKindName(item.kind),
    dismissable: canWrite() && Boolean(item.terminatedAt),
    state: recordState(item, machine),
    sessionExpanded: sessions.has(key),
    teamExpanded: expandedTeams.has(teamKey),
    open: item.terminatedAt ? () => openTerminatedHistory(item, row.querySelector('.record-open'))
      : item.sessionRecord ? toggleSession : () => openRecord(item),
    toggleSession,
    toggleTeam,
    mountMenu: (container, actions) =>
      itemMenu(container, (anchor, trigger) => showRecordMenu(item, machine, pinned, anchor, trigger, { listMenu: true }), actions),
  });
  const folderSource = !item.sessionRecord && machine.state === 'online' && canDropPin(item, machine);
  if (reorderable || (!pinnedSection && !pinnedMember && folderSource)) {
    if (reorderable) row.dataset.pinKey = item.pinOrderKey;
    row.dataset.rowDrag = '';
    row.querySelector('.record-open').setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');
    row.dataset.pinNode = machine.id;
    if (folderSource) {
      pinFolders.set(row, { item, machine });
      row.dataset.folderSource = machine.id;
    }
    pinOrder.bindGrip(row);
  }
  if (!item.sessionRecord && !item.terminatedAt) {
    if (isDirectionOwner(item, item.pane)) {
      const session = machine.sessions?.find(({ id }) => id === item.pane?.session);
      if (session?.moveDirection) {
        row.dataset.moveNode = machine.id;
        row.dataset.moveSession = session.id;
      }
    }
    if (!folderSource && moveDestinations(item, machine).length) {
      const source = row.querySelector('.agent-row');
      source.draggable = true;
      moveSources.set(source, { item, machine });
    }
  }
  return row;
}

function appendDirectionRows(container) {
  const rows = make('div', 'direction-rows');
  container.append(rows);
  return rows;
}

function isRevealedAgent({ agent, machine }) {
  return Boolean((revealKey || filterException) && machine.id === active?.node
    && agent.id === active.id && agent.pane?.key === active.pane?.key);
}

function buildDirectionForest(machinesToPaint) {
  const sort = commonSidebarSort(machinesToPaint.filter(({ sidebar }) => sidebar));
  const forest = directionForest(machinesToPaint, directionAssignments, () => false, sort);
  // Session membership does not make one Agent the parent of another.

  // List matching Agents directly so a draft is visible even under a collapsed Owner.
  const matches = [];
  function collect(entries) {
    for (const entry of entries) {
      if (!entry.dismissed && entry.agent.terminatedAt) closedAgentCount++;
      const matchesFilters = matchesSelection(selectedAgentStates, entry.agent.terminatedAt ? 'closed' : entry.agent.state)
        && (!onlyUnsent || matchesUnsent({ ...entry.agent, node: entry.machine.id }));
      if (!entry.dismissed && (matchesFilters || isRevealedAgent(entry))) {
        matches.push({ ...entry, children: [], ownedChildren: [] });
      }
      collect(entry.children);
    }
  }
  collect(forest);
  return matches;
}

function pinnedRack(id, machineName) {
  const rack = make('div', 'pinned-records');
  rack.dataset.pinnedFor = id;
  rack.append(make('h3', 'subheading', [t('pinned'), machineName].filter(Boolean).join(' · ')));
  return rack;
}

function paintDirectionForest(groups, pins, forest, rackId = 'agents/all', machineName) {
  const tree = make('div', 'direction-forest');
  const pinnedRoots = forest.filter(({ pin }) => pin !== undefined);
  const pinCounts = new Map();
  for (const { machine, agent } of pinnedRoots) {
    if (agent.pinOrderKey) pinCounts.set(machine.id, (pinCounts.get(machine.id) || 0) + 1);
  }
  function append(container, entry, depth, pinnedSection = false) {
    const { machine, agent, pin, children, ownedChildren = children } = entry;
    const key = machine.id + '/' + agent.id;
    const reorderable = !entry.dismissed && !agent.terminatedAt && pinnedSection && canWrite() && machine.state === 'online'
      && Boolean(agent.pinOrderKey) && (pinCounts.get(machine.id) > 1 || canDropPin(agent, machine));
    if (!entry.dismissed) {
      const item = withMachine({
        ...agent,
        ...(depth > 0 && !agent.expert && { worker: { direction: true, title: agent.title } }),
        team: ownedChildren.length ? {
          direction: true, workers: ownedChildren.length, visibleWorkers: children.length,
          blocked: ownedChildren.filter(({ agent }) => agent.state === 'blocked').length,
          done: ownedChildren.filter(({ agent }) => !agent.terminatedAt && agent.state === 'done').length,
        } : undefined,
      }, machine);
      container.append(recordRow(item, machine, pin !== undefined, { showHost: true, pinnedSection, reorderable }));
    }
    if (children.length && (entry.dismissed || expandedTeams.has(key))) {
      const branch = make('div', 'direction-branch');
      if (reorderable) branch.dataset.pinMember = agent.pinOrderKey;
      for (const child of children) append(branch, child, depth + 1);
      container.append(branch);
    }
  }
  const rack = pinnedRoots.length ? pinnedRack(rackId, machineName) : null;
  if (rack) {
    if (!sidebarSections.group || sidebarSections.pinHeader(rack, pinnedRoots, onlyUnsent)) {
      for (const entry of pinnedRoots) append(rack, entry, 0, true);
    }
    pins.append(rack);
  }
  if (sidebarSections.group) sidebarSections.render(tree, forest, append, onlyUnsent);
  else for (const entry of forest) if (entry.pin === undefined) append(tree, entry, 0);
  if (!forest.length) {
    const message = !machines.length ? 'loadingWorkspace' : onlyUnsent ? 'noMatchingUnsentAgents' : 'noMatchingAgents';
    tree.append(make('div', 'empty', t(message)));
  }
  groups.append(tree);
  return rack;
}

function paintCollection() {
  byId('list-heading').textContent = labels[route];
  // Preserve the source element during a drag, even when the catalog refreshes.
  if (agentDrag && route === 'agents') {
    paintAgentDropTargets();
    return;
  }
  if (pinOrder.active) return;
  pinOrder.cancel();
  const restoreFocus = preserveRecordListFocus(agentGroups, dismissRecordMenu, byId('list-heading'));
  const pinnedScroll = agentPins.scrollTop;
  const pins = document.createDocumentFragment();
  const groups = document.createDocumentFragment();
  function render() {
    agentPins.hidden = !pins.childElementCount;
    agentPins.replaceChildren(pins);
    agentRows.replaceChildren(groups);
    agentPins.scrollTop = pinnedScroll;
    restoreFocus();
  }
  closedAgentCount = 0;
  const scoped = scopedMachines();
  // A direct link can target a filtered machine. Include only that record.
  if (route === 'agents' && filterException && active && !matchesMachine(active.node)) {
    const machine = machines.find(({ id }) => id === active.node);
    if (machine) {
      const target = (agent) => isRevealedAgent({ machine, agent });
      scoped.push({ ...machine, agents: machine.agents?.filter(target), pinnedAgents: machine.pinnedAgents?.filter(target),
        terminatedAgents: machine.terminatedAgents?.filter(target) });
    }
  }
  if (!scoped.length) {
    sidebarSections.hide();
    paintStateFilters();
    groups.append(make('div', 'empty', t(machines.length ? 'noMatchingMachines' : 'loadingWorkspace')));
    render();
    return;
  }
  const useForest = route === 'agents' && (sharedDirections || agentTreeLayout() === 'unified' || onlyUnsent
    || scoped.some((machine) => machine.terminatedAgents?.length || machine.agents?.some((agent) => agent.organization)));
  const entries = useForest ? buildDirectionForest(scoped) : [];
  const forest = sidebarSections.prepare(entries, accessView, useForest && scoped.some((machine) =>
    [...machine.agents || [], ...machine.pinnedAgents || [], ...machine.terminatedAgents || []].some((agent) => agent.organization)),
    onlyUnsent, selectedAgentStates.has('closed'), (revealKey || filterException) && entries.find(isRevealedAgent), Boolean(revealKey));
  if (route === 'agents') paintStateFilters();
  if (route === 'agents' && agentTreeLayout() === 'unified') {
    if (forest.length || scoped.some(({ state, snapshotAvailable }) => state === 'online' && snapshotAvailable !== false)) {
      paintDirectionForest(groups, pins, forest);
    }
    render();
    return;
  }

  let teamCountWidth = 2;
  for (const machine of scoped) {
    const group = make('section', 'group');
    const hasSnapshot = machine.state === 'online' && machine.snapshotAvailable !== false;
    group.toggleAttribute('data-snapshot-unavailable', !hasSnapshot);
    const header = make('div', 'group-header');
    const { rows, pinned, pinnedMembers } = records(machine);
    for (const { team } of [...rows, ...pinned]) {
      if (team && !team.direction) teamCountWidth = Math.max(teamCountWidth, String(team.workers).length);
    }
    const heading = make('h3');
    const name = make('span', 'group-name', machine.name);
    name.dataset.tooltipOverflow = '';
    const count = make('span', 'group-count');
    const pinTitle = scoped.length > 1 ? machine.name : undefined;
    let rack;
    heading.append(make('span', machine.state === 'online' ? 'dot' : 'dot off'), name, count);
    function appendGroup() {
      if (hasSnapshot) {
        count.textContent = route === 'agents'
          ? t('agentCount', { count: !sidebarSections.group ? group.querySelectorAll('.record-row').length + (rack?.querySelectorAll('.record-row').length || 0) : forest.filter((entry) => entry.machine.id === machine.id).length })
          : t('sessionCount', { count: machine.sessions?.length || 0 });
      }
      groups.append(group);
    }
    header.append(heading);
    if (useForest) {
      group.dataset.folderNode = machine.id;
      group.append(header);
      rack = paintDirectionForest(group, pins, forest.filter((root) => root.machine.id === machine.id), route + '/' + machine.id, pinTitle);
      appendGroup();
      continue;
    }
    const pinnedSessions = new Set(route === 'sessions' ? pinned.map((item) => item.id) : []);
    if (pinned.length) {
      rack = pinnedRack(route + '/' + machine.id, pinTitle);
      const canReorder = canWrite() && machine.state === 'online'
        && pinned.filter((item) => item.pinOrderKey).length > 1;
      for (const item of pinned) {
        const reorderable = canReorder && Boolean(item.pinOrderKey);
        const entries = item.team?.direction ? appendDirectionRows(rack) : rack;
        entries.append(recordRow(item, machine, true, { pinnedSection: true, reorderable }));
        if (item.sessionRecord && expandedPinnedSessions.has(recordKey(item))) {
          const tree = renderSessionTree(item);
          if (reorderable) tree.dataset.pinMember = item.pinOrderKey;
          entries.append(tree);
        }
        for (const member of pinnedMembers?.get(item.id) || []) {
          const memberRow = recordRow(member, machine, false, { pinnedMember: true });
          if (reorderable) memberRow.dataset.pinMember = item.pinOrderKey;
          entries.append(memberRow);
        }
      }
      pins.append(rack);
    }
    group.append(header);
    if (!rows.length && !pinned.length) {
      const message = route === 'sessions' ? (machine.sessions?.length ? 'noMatchingSessions' : 'noSessions')
        : machine.agents?.length ? 'noMatchingAgents' : 'noAgents';
      group.append(make('div', 'empty', t(message)));
    }
    let directionRows;
    for (const item of rows) {
      if (item.group !== undefined) {
        directionRows = undefined;
        group.append(make('h4', 'subheading', item.group));
        continue;
      }
      if (!item.worker) directionRows = item.team?.direction ? appendDirectionRows(group) : undefined;
      (directionRows || group).append(recordRow(item, machine, pinnedSessions.has(item.id)));
      if (route === 'sessions' && expandedSessions.has(recordKey(item))) group.append(renderSessionTree(item));
    }
    appendGroup();
  }
  agentGroups.style.setProperty('--team-count-width', teamCountWidth + 'ch');
  render();
}

function openRecord(item, { target = route, node = scope, confirmationContext, focusComposer = true } = {}) {
  pendingWorkspaceView = null;
  toolDetails.close();
  const changesWorkspace = route !== target || scope !== node;
  const key = recordKey(item);
  const focusDetail = () => {
    if (route === 'agents' && focusComposer && !confirmationContext) {
      focus(supportsChat() && canWrite() && !disconnected ? 'chat-input' : 'detail-name');
    } else if (mobile.matches) focus('detail-name');
  };
  if (!changesWorkspace && opened && key === activeKey && !confirmationContext) {
    if (route === 'agents') paintWorkspace({ revealDirection: true });
    focusDetail();
    acknowledgeOpened(item, selectedPane.get(key) || item.pane?.key);
    return;
  }
  const backAgent = route === 'agents' && target === 'agents' && key !== activeKey
    && active && (opened || !mobile.matches) ? active.title : null;
  const detailBack = (route === 'kanban' ? Boolean(taskSelection) : opened)
    && (changesWorkspace || key !== activeKey);
  const goesBack = !opened || changesWorkspace || Boolean(backAgent) || detailBack;
  if (changesWorkspace) {
    closeSheet();
    pinOrder.cancel();
    taskList.cancelPinOrder();
    writeHistoryView('replaceState', { ...currentHistoryView(), ...historyView(Boolean(currentHistoryView()?.up)) });
    route = target;
    scope = node;
  }
  opened = true;
  selection.set(route, key);
  if (changesWorkspace) paint({ revealDirection: true });
  else paintWorkspace({ revealDirection: true });
  if (confirmationContext) {
    clearMessageSelection();
    rightPanel.restore(false);
    writeHistoryView('pushState', { ...historyView(true, t('confirmations')), confirmationContext });
    paintDetailBack();
    viewRevision++;
    void jumpToConfirmationRequest(confirmationContext);
  } else save('pushState', goesBack, backAgent, detailBack);
  focusDetail();
  acknowledgeOpened(item, selectedPane.get(recordKey(item)) || item.pane?.key);
}

function openCompletedAgent({ node, id, pane }) {
  const machine = machines.find((item) => item.id === node);
  const agent = machine?.agents?.find((item) => item.id === id && item.pane.key === pane);
  if (!agent) return;
  const targetScope = scope === 'all' || scope === node ? scope : node;
  if (route !== 'agents' || scope !== targetScope) navigate('agents', targetScope);
  openRecord(withMachine(agent, machine));
}

function openCompletionLink() {
  const url = new URL(location.href);
  const target = completionFromHash(url.hash);
  if (!target) return;
  url.hash = '';
  history.replaceState(history.state, '', url);
  const machine = machines.find(({ id }) => id === target.node);
  const agent = findCompletionAgent(machine, target);
  if (!agent) return toast(t('pushConversationUnavailable'));
  appSettings.close();
  openRecord(withMachine(agent, machine), { target: 'agents', node: scope === 'all' ? scope : machine.id, focusComposer: false });
}

function openSearchResult({ node, id, pane, route: target, name }) {
  if (target === 'kanban') {
    if (route !== 'kanban') navigate('kanban');
    selectTask(String(id), name);
    return;
  }
  const machine = machines.find((item) => item.id === node);
  const record = machine && workspaceRecords(machine, target).find((item) => item.id === id && item.pane?.key === pane);
  if (!record) return;
  const targetScope = scope === 'all' || scope === node ? scope : node;
  if (route !== target || scope !== targetScope) navigate(target, targetScope);
  const item = withMachine(record, machine);
  if (target === 'sessions') {
    const key = recordKey(item);
    expandedSessions.add(key);
    saveSidebarExpansion();
    paintCollection();
    agentGroups.querySelector(`.group > .session-record > .record-title-group [data-record="${CSS.escape(key)}"]`)
      ?.focus();
    return;
  }
  openRecord(item);
}

function acknowledgeOpened(item, pane) {
  acknowledgeCompletion(item.node, pane, item.sessionRecord ? undefined : item.id, true);
}

function acknowledgeChatActivity(view = chatSession.view) {
  if (!view || view !== chatSession.view || route !== 'agents' || (mobile.matches && (!opened || rightPanel.isOpen))) return;
  const { node, pane, agent } = view.target;
  acknowledgeCompletion(node, pane, agent);
}

function acknowledgeTerminalActivity(node, pane) {
  acknowledgeCompletion(node, pane.key);
}

async function acknowledgeCompletion(node, pane, id, explicit = false) {
  if (!signedIn || disconnected || document.hidden) return;
  const machine = onlineMachine(node);
  if (!machine?.snapshotAvailable || machine.catalogStale) return;
  const agent = machine.agents?.find((record) => (!id || record.id === id) && record.pane?.key === pane
    && !record.exited && !record.stale && record.state === 'done' && record.completion);
  if (!agent) return;
  if (!canWrite()) {
    // Viewing with a read-only passkey can clear this browser's notice.
    notifications.readAgent(node, agent.id, pane);
    return;
  }
  const event = agent.completion;
  const key = JSON.stringify([node, agent.id, pane, event]);
  if (pendingCompletionReads.has(key)) return;
  pendingCompletionReads.add(key);
  try {
    // Take the event from this view before sending. A late request may only
    // retire this completion, even if another turn has already started.
    await api('/api/attention', 'POST', { node, pane, agent: agent.id, event });
    await refresh(true);
  } catch (error) {
    if (explicit && signedIn && !disconnected && error.name !== 'AbortError') toast(error.message);
  } finally {
    pendingCompletionReads.delete(key);
  }
}

function conversationSwitcher() {
  if (route !== 'agents' || !active) return null;
  const machine = machines.find(({ id }) => id === active.node);
  const pane = active.pane;
  if (!machine || !pane) return null;
  const direction = active.direction || pane.direction;
  const chats = directionConversations(machine, pane.session, direction);
  // Terminal-only panes remain accessible through Sessions. The shared
  // direction inventory also powers terminal operations, so filter here.
  const conversations = chats?.members.filter((item) => item.chat && !item.agent?.terminatedAt);
  const member = conversations?.find((item) => item.pane.key === pane.key);
  if (member) {
    const parent = executorOwner(machine.id, member.agent, pane);
    const ownerTitle = parent && liveDirectionOwner(machines.find(({ id }) => id === parent.node), parent)?.title;
    return { ...chats, members: conversations, name: member.agent?.organization?.group || ownerTitle || chats.name || active.session, pane: pane.key, machine, session: pane.session, direction,
      parent };
  }
  if (direction) return null;
  const session = machine.sessions?.find(({ id }) => id === pane.session);
  if (!sessionPane(session, pane.key)) return null;
  const agents = new Map((machine.agents || [])
    .filter((agent) => agent.pane?.session === session.id && !agent.stale && !agent.exited
      && !agent.terminatedAt && (agent.chat ?? agent.structured))
    .map((agent) => [agent.pane.key, agent]));
  if (!agents.has(pane.key)) return null;
  const members = session.windows.flatMap((window) => {
    const target = window.panes.find((item) => item.key === pane.key)
      || window.panes.find((item) => agents.has(item.key));
    if (!target) return [];
    const agent = agents.get(target.key);
    return [{ pane: target, agent, title: agent.organization?.title || sessionWindowTitle(window), chat: true }];
  });
  const name = agents.get(pane.key)?.organization?.group || session.title;
  const titles = members.map((item) => item.title);
  for (const item of members) item.repeatedTitle = titles.indexOf(item.title) !== titles.lastIndexOf(item.title);
  return { members, name, pane: pane.key, machine, session: session.id };
}

function liveDirectionOwner(machine, { session, direction } = {}) {
  return machine?.agents?.find((agent) => !agent.exited && !agent.stale && agent.direction && agent.pane?.key
    && !agent.pane.directionHostOwner && isDirectionOwner(agent)
    && (!session || session === agent.pane.session) && (!direction || direction === agent.direction));
}

function subdirectionLocation(target, expectedOwner) {
  const machine = onlineMachine(target.node);
  const session = machine?.sessions?.find(({ id }) => id === target.session);
  if (!session || machine.catalogStale || !target.direction) return;
  const agent = machine.snapshotAvailable && liveDirectionOwner(machine, target);
  if (expectedOwner && (agent?.id !== expectedOwner.agent || agent?.pane?.key !== expectedOwner.pane)) return;
  const owner = agent ? { ...target, agent: agent.id, pane: agent.pane.key } : undefined;
  const managed = session.pane?.direction === target.direction && !session.pane.directionHostOwner;
  const direct = machine.directionSubdirectionCreation && (managed || owner);
  const legacy = !machine.directionSubdirectionCreation && managed && machine.sidebar?.directionLaunch;
  const hosts = machines.filter((host) => host.state === 'online' && !host.catalogStale
    && (host.id === target.node ? direct || legacy
      : owner && sharedDirections && host.snapshotAvailable && host.hostedSubdirectionCreation));
  if (hosts.length) return { target, machine, session, owner, hosts, legacy };
}

function switcherDirection(chats) {
  if (!canWrite() || !chats?.direction || chats.machine.state !== 'online' || chats.machine.catalogStale) return;
  if (chats.parent) {
    const agent = liveDirectionOwner(onlineMachine(chats.parent.node), chats.parent);
    if (agent) return subdirectionLocation({ ...chats.parent, session: agent.pane.session }, { agent: agent.id, pane: agent.pane.key });
    return;
  }
  return subdirectionLocation({ node: chats.machine.id, session: chats.session, direction: chats.direction });
}

function switcherLabel(chats) {
  return chats.direction ? t('switchDirectionChat', { direction: chats.name }) : t('switchSessionWindow', { session: chats.name });
}

function paintConversationContext() {
  const chats = conversationSwitcher();
  const trigger = byId('detail-direction');
  const show = (chats?.members.length || 0) > 1 || Boolean(switcherDirection(chats));
  trigger.hidden = !show;
  trigger.disabled = disconnected;
  byId('detail-context').textContent = [active.host, show ? '/' : active.organization?.group || active.session || active.branch]
    .filter(Boolean).join(show ? ' ' : ' / ');
  if (show) {
    trigger.querySelector('span').textContent = chats.name;
    trigger.setAttribute('aria-label', switcherLabel(chats));
  }
  if (updateConversationSwitcher && mainSheet.isMenu && mainSheet.invoker === trigger) {
    if (show && !trigger.disabled) updateConversationSwitcher(chats);
    else mainSheet.close();
  }
}

function showConversationSwitcher() {
  const trigger = byId('detail-direction');
  const chats = conversationSwitcher();
  const direction = switcherDirection(chats);
  if (trigger.disabled || (!direction && (chats?.members.length || 0) < 2)) return;
  const from = activeKey;
  const originRoute = route;
  const rows = new Map();
  const sheetBody = byId('sheet-body');
  const sheetTitle = byId('sheet-title');
  const add = choice(t('addSubdirection'), '', () => {
    const latest = conversationSwitcher();
    const target = switcherDirection(latest);
    if (target) showSubdirectionForm(target, trigger, latest.machine.id);
  });
  menuAction(add, 'add');
  add.prepend(glyph('plus'));
  add.dataset.listItemFocus = 'add-executor';

  function render(currentChats) {
    const { machine, members, pane, direction } = currentChats;
    const nextRows = members.map((item) => {
      const key = item.pane.key;
      const current = key === pane;
      const agent = item.agent;
      const state = recordState(agent, machine);
      const record = { ...agent, pane: item.pane, node: machine.id, host: machine.name };
      const draftKey = unsentKey(record);
      const metadata = item.repeatedTitle ? item.pane.pane : '';
      const fingerprint = JSON.stringify([item.title, record.organization, record.kind, record.host, record.confirmationCount,
        metadata, state, draftKey]);
      const entry = rows.get(key);
      if (entry?.fingerprint === fingerprint) return entry.row;
      const row = agentListItem(record, {
        t, key, current, state, metadata, title: item.title, nested: false, menuChoice: true,
        showHost: true, kindName: agentKindName(record.kind), icon: agentTag(record.kind),
        unsentKey: draftKey, unsent: showUnsentBadge(draftKey),
        open() {
          closeSheet();
          const latest = conversationSwitcher();
          if (current || route !== originRoute || activeKey !== from || latest?.pane !== chats.pane) return;
          const target = latest.members.find((member) => member.pane.key === key);
          if (!target) { toast(t(direction ? 'directionChatUnavailable' : 'noSessionPane')); return; }
          openDirectionMember(latest.machine, target);
        },
      });
      menuAction(row, 'access');
      rows.set(key, { row, fingerprint });
      return row;
    });
    if (switcherDirection(currentChats)) nextRows.push(add);
    return orderMenuActions(nextRows);
  }
  actionSheet(switcherLabel(chats), render(chats), trigger, trigger);
  updateConversationSwitcher = (latest) => {
    if (route !== originRoute || activeKey !== from || latest.pane !== chats.pane) { mainSheet.close(); return; }
    const title = switcherLabel(latest);
    if (sheetTitle.textContent !== title) sheetTitle.textContent = title;
    const next = render(latest);
    const current = rows.get(latest.pane)?.row.querySelector('.record-open');
    const restoreFocus = preserveRecordListFocus(sheetBody, undefined, current);
    const keep = new Set(next);
    for (const row of [...sheetBody.children]) if (!keep.has(row)) row.remove();
    next.forEach((row, index) => {
      if (sheetBody.children[index] !== row) sheetBody.insertBefore(row, sheetBody.children[index] || null);
    });
    restoreFocus();
  };
}

function openDirectionMember(machine, member, ownerNode = machine.id) {
  if (!member.chat || member.agent?.blockedReason === 'hook_review') {
    openPaneTerminal(machine.id, member.pane, {
      takeInput: member.agent?.state === 'blocked', title: member.title, agentTerminal: Boolean(member.agent), trigger: byId('detail-direction'),
    });
    return;
  }
  const targetScope = scope === 'all' ? scope : ownerNode;
  if (route !== 'agents' || scope !== targetScope) navigate('agents', targetScope);
  openRecord(withMachine(member.agent, machine));
}

function showDirectionExecutorDefaults(selection, trigger) {
  const { node, direction } = selection.target;
  const endpoint = '/api/direction-executor-defaults';
  const content = directionDefaultsForm({
    t, setPicker, nodeName: selection.machine.name || node,
    read: (preview, signal) => api(pathWith(endpoint, { node, direction, ...preview }), 'GET', null, signal),
    save: (update) => api(endpoint, 'POST', { node, direction, ...update }),
    close: closeSheet,
  });
  showSheet(t('executorDefaults'), [content], { trigger, adaptive: true, wide: true });
}

function showSubdirectionForm(selection, trigger, preferred = selection.target.node, direction = selection.session.title) {
  const { target } = selection;
  const initial = subdirectionLocation(target, selection.owner);
  if (!initial) { closeSheet(); toast(t('directionChatUnavailable')); return; }
  let previousLaunch;
  const form = subdirectionForm({
    t, direction, hosts: initial.hosts, preferred, legacyHost: initial.legacy ? target.node : undefined,
    loadOptions: (node, role, scene) => loadLaunchOptions(node, role, target, scene), setPicker,
    create(fields, node) {
      const current = subdirectionLocation(target, initial.owner);
      if (!canWrite() || !current?.hosts.some(({ id }) => id === node.id)) {
        throw new Error(t('directionChatUnavailable'));
      }
      const hosted = node.id !== target.node;
      if (!hosted && current.legacy) return launchLegacySubdirection(form, current);
      if (!fields) throw new Error(t('directionChatUnavailable'));
      return createWithProgress(form, {
        label: t('subdirectionStarting', { name: fields.name }),
        create() {
          const fingerprint = JSON.stringify([node.id, fields]);
          if (fingerprint !== previousLaunch?.fingerprint) previousLaunch = { fingerprint, requestId: crypto.randomUUID() };
          if (!hosted) return api('/api/subdirections', 'POST', current.owner
            ? { node: node.id, owner: current.owner, requestId: previousLaunch.requestId, ...fields }
            : { ...target, requestId: previousLaunch.requestId, ...fields });
          return api('/api/subdirections', 'POST', {
            node: node.id, owner: current.owner, requestId: previousLaunch.requestId, ...fields,
          });
        },
        locate: (receipt) => resolve(receipt, node.id),
        open: ({ machine, member }) => member ? openDirectionMember(machine, member, target.node) : toast(t('subdirectionReceiptMissing')),
      });
    },
  });
  function resolve({ pane, paneId }, node) {
    if (!pane?.key && !paneId) return {};
    const machine = onlineMachine(node);
    const hosted = node !== target.node;
    const session = hosted ? machine?.sessions?.find((item) => item.pane?.direction === target.direction
      && item.pane.directionHostOwner === target.node && (!pane?.session || pane.session === item.id))?.id : target.session;
    const member = directionConversations(machine, session, target.direction)?.members.find((item) =>
      item.kind === DirectionMemberKind.SubdirectionOwner
      && (pane?.key ? item.pane.key === pane.key : item.pane.pane === paneId));
    if (member?.agent && (member.chat || member.agent.state === 'blocked' || member.agent.kind !== 'codex')) {
      return { machine, member };
    }
  }
  anchoredSheet(trigger, t('addSubdirection'), form);
}

// The server treats a view as active for 45 seconds, including across a
// restart. Stop editing before the persisted server heartbeat can lapse.
const executorEditingLease = 30_000;
function executorViewReady(view = chatSession.view) {
  const registration = view?.executorView;
  return !registration || (registration.ready && !registration.paused
    && registration.leaseUntil > Date.now() && registration.monotonicUntil > performance.now());
}

function executorDraftKeys(agent) {
  return [...new Set([recordKey(agent), ...[agent.thread, agent.threadAlias, agent.taskThread]
    .filter(Boolean).map((thread) => agent.node + '/thread/' + thread)])];
}

function localExecutorDraft(keys) {
  try { return storedExecutorDraft(localStorage, keys); } catch { return 'unknown'; }
}

function executorDraftEvidence(view) {
  if (chatInput.dataset.thread === view.key && composingPrompt) return 'unsaved';
  if (chatState.deliveries(view.key).some(({ state }) => state === 'sending')
      || chatSession.busyFor(view) || composerImages.pending(view.key)) return 'busy';
  const editing = chatInput.dataset.thread === view.key && chatInput.value !== chatState.draft(view.key);
  if (editing || chatState.hasUnpersistedInput(view.key)) return 'unsaved';
  const saved = localExecutorDraft(view.executorView.keys);
  if (saved === 'draft') return saved;
  if (chatState.draftVersion(view.key) || chatState.settings(view.key).pending) return 'unsaved';
  return saved;
}

function sendExecutorView(input) {
  return api('/api/executor-view', 'POST', input);
}

function recoverBrowserExecutorViews(force = false) {
  if (executorRecovery || (!force && Date.now() < executorRecoveryAt)) return executorRecovery;
  executorRecoveryAt = Date.now() + 10_000;
  const agents = machines.find(({ id }) => id === 'local')?.agents || [];
  const targets = new Map(agents.filter((agent) => agent.executorDraftReview && !agent.stale && !agent.exited)
    .map((agent) => [agent.id + '/' + agent.pane.key, executorDraftKeys({ ...agent, node: 'local' })]));
  if (!targets.size) return;
  executorRecovery = recoverExecutorViews(localExecutorDraft, sendExecutorView, targets)
    .finally(() => { executorRecovery = null; });
  return executorRecovery;
}

function releaseExecutorView(view, leavingPage = false) {
  const registration = view?.executorView;
  if (!registration) return;
  if (leavingPage && !registration.ready) return;
  executorViews.delete(registration.key);
  const evidence = executorDraftEvidence(view);
  registration.witness.blockRecovery(['unsaved', 'unknown', 'busy'].includes(evidence));
  const clear = evidence === 'clear';
  const input = { ...registration.input, hold: !clear, evidence, ...(clear ? {} : { report: true }) };
  registration.ready = false;
  registration.closed = true;
  if (leavingPage) {
    chatInput.readOnly = true;
    void fetch('/api/executor-view', { method: 'POST', keepalive: true,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
      .then((response) => { if (response.ok && clear) forgetExecutorView(input); }).catch(() => {})
      .finally(() => registration.witness.release());
    return;
  }
  void Promise.resolve(registration.job).then(() => sendExecutorView(input))
    .then(() => {
      if (clear) {
        forgetExecutorView(input);
        void recoverBrowserExecutorViews(true);
      }
    }).catch(() => {})
    .finally(() => registration.witness.release());
}

function guardExecutorView(view) {
  if (!view || !canWrite() || !active?.executorViewGuard || active.node !== 'local') return;
  const key = JSON.stringify([view.target.agent, view.target.pane]);
  const keys = executorDraftKeys(active);
  let registration = executorViews.get(key);
  if (!registration) {
    const input = { ...view.target, view: crypto.randomUUID(), protocol: 2 };
    registration = { input, key, keys, witness: protectExecutorView(input, keys), ready: false, retryAt: 0 };
    executorViews.set(key, registration);
  } else {
    registration.input.thread ||= active.thread;
    if (keys.some((entry) => !registration.keys.includes(entry))) {
      registration.keys = [...new Set([...registration.keys, ...keys])];
      registration.witness.addKeys(keys);
    }
  }
  view.executorView = registration;
  if (!registration.ready && !registration.paused && !registration.job && Date.now() >= registration.retryAt) {
    let requestedAt;
    let started;
    registration.job = registration.witness.ready.then(() => {
      if (registration.closed || registration.paused) return;
      requestedAt = Date.now();
      started = performance.now();
      const raw = executorDraftEvidence(view);
      return sendExecutorView({ ...registration.input, hold: true, evidence: raw === 'clear' ? 'open' : raw });
    }).then(() => {
      if (!registration.closed && requestedAt !== undefined) {
        registration.ready = true;
        registration.leaseUntil = requestedAt + executorEditingLease;
        registration.monotonicUntil = started + executorEditingLease;
        if (chatSession.view?.executorView === registration) paintComposer();
      }
    }).catch((error) => {
      registration.retryAt = Date.now() + 3000;
      if (chatSession.view?.executorView === registration) {
        if (registration.error !== error.message) toast(error.message);
        registration.error = error.message;
        paintComposer();
      }
    }).finally(() => { registration.job = null; });
  }
}

function reportExecutorView(view) {
  const registration = view?.executorView;
  if (!registration?.ready || registration.paused) return;
  const raw = executorDraftEvidence(view);
  registration.witness.blockRecovery(['unsaved', 'unknown', 'busy'].includes(raw));
  if (registration.reporting || disconnected || (document.hidden && raw === 'clear')) return;
  const evidence = raw === 'clear' ? 'open' : raw;
  const requestedAt = Date.now();
  const wasReady = executorViewReady(view);
  if (wasReady && registration.evidence === evidence && registration.reportAt > requestedAt) return;
  const started = performance.now();
  registration.reporting = sendExecutorView({ ...registration.input, hold: true, report: true, evidence })
    .then(({ missing }) => {
      if (registration.closed || registration.paused) return;
      if (missing) {
        registration.ready = false;
        if (chatSession.view === view) { guardExecutorView(view); paintComposer(); }
      } else {
        registration.leaseUntil = requestedAt + executorEditingLease;
        registration.monotonicUntil = started + executorEditingLease;
        const cleared = evidence === 'open' && registration.evidence !== 'open';
        registration.evidence = evidence;
        registration.reportAt = requestedAt + 15_000;
        if (cleared) void recoverBrowserExecutorViews(true);
        if (!wasReady && chatSession.view === view) paintComposer();
      }
    }).catch((error) => {
      registration.reportAt = Date.now() + 5_000;
      if (error.code !== 'executor_closing' && error.code !== 'executor_exited') return;
      registration.ready = false;
      registration.retryAt = Date.now() + 2000;
      if (chatSession.view === view) paintComposer();
      void refresh(true);
    })
    .finally(() => { registration.reporting = null; });
}

function syncChatView() {
  const previous = chatSession.view;
  const visible = route === 'agents' && supportsChat() && active?.pane?.key && (opened || !mobile.matches);
  const view = chatSession.select(conversationKey(), visible ? chatTarget() : null);
  if (previous === view) {
    guardExecutorView(view);
    return false;
  }
  if (previous?.target.pane !== view?.target.pane || previous?.target.agent !== view?.target.agent) {
    releaseExecutorView(previous);
  }
  guardExecutorView(view);
  composingPrompt = false;
  if (!view) paintChatIssues();
  if (previous) delete previous.commandResult;
  byId('command-result').hidden = true;
  hideSuggestions();
  paintChatGoal();
  if (settingsEditor) {
    if (mainSheet.isOpen && settingsEditor.form.isConnected) {
      pickerSheet.close();
      mainSheet.close();
    }
    settingsEditor = null;
  }
  return Boolean(view);
}

window.addEventListener('pagehide', () => releaseExecutorView(chatSession.view, true));
window.addEventListener('pageshow', (event) => {
  if (event.persisted && chatSession.view) {
    guardExecutorView(chatSession.view);
    paintComposer();
  }
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && chatSession.view?.executorView) paintComposer();
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted && chatSession.view) {
    guardExecutorView(chatSession.view);
    paintComposer();
  }
});

function paintInteractiveTerminals() {
  const owner = route === 'agents' && (opened || !mobile.matches) && !active?.stale && !active?.exited ? active?.pane : null;
  const machine = owner && machines.find(({ id }) => id === active.node);
  const agentWindow = machine?.sessions?.find(({ id }) => id === owner.session)?.windows?.find(({ id }) => id === owner.window);
  const panes = (agentWindow?.panes || []).filter((pane) => pane.toolFor === owner.key && !pane.sidebarShellFor && !pane.dead);
  // Commit the conversation's navigation first so this panel belongs to it.
  const record = active;
  const context = route === 'agents' ? activeKey : '';
  const autoOpen = !mobile.matches && machine?.state === 'online' && !machine.catalogStale;
  queueMicrotask(() => {
    if (active === record && context === (route === 'agents' ? activeKey : '')) {
      rightPanel.syncTerminals(context, machine?.id, panes, { autoOpen });
    }
  });
}

function paintDetail() {
  paintPeerProgress();
  const newChat = syncChatView();
  paintInteractiveTerminals();
  workspaceDetail.show(Boolean(active));
  const empty = byId('detail-empty');
  byId('chat').hidden = !(route === 'agents' && supportsChat());
  paintMessageSelection();
  if (route !== 'sessions' || !active) terminalPanel.hidden = detailTerminalActions.hidden = true;
  if (route !== 'agents' || !active) {
    const switcher = byId('detail-direction');
    switcher.hidden = true;
    if (mainSheet.isMenu && mainSheet.invoker === switcher) mainSheet.close();
  }
  if (route !== 'sessions' || !active) {
    const picker = byId('detail-session-pane');
    picker.hidden = true;
    if (picker.getAttribute('aria-expanded') === 'true') pickerSheet.close();
  }
  if (!active) {
    empty.hidden = true;
    return;
  }
  byId('detail-name').textContent = active.title;
  const provider = byId('detail-provider');
  const kind = route === 'agents' && agentProvider(active.kind) ? active.kind : '';
  provider.hidden = !kind;
  if (kind && provider.dataset.kind !== kind) {
    provider.dataset.kind = kind;
    provider.dataset.tooltip = agentKindName(kind);
    provider.setAttribute('aria-label', provider.dataset.tooltip);
    provider.replaceChildren(agentTag(kind));
  }
  if (route === 'sessions') { paintSessionPanes(empty); return; }
  paintConversationContext();
  terminalView.close();
  empty.hidden = supportsChat();
  if (!supportsChat()) { empty.textContent = t('noReadableHistory'); return; }
  if (!chatSession.view) return;
  paintComposer();
  refreshChatStatus();
  if (newChat) {
    animateChange(byId('detail-name'), { opacity: .55, transform: 'translateY(3px)' });
    const history = active.thread ? 'readingHistory' : terminalConversation() ? 'terminalConversationHistory' : 'noMessages';
    byId('messages').replaceChildren(make('p', active.thread ? 'day' : 'empty', t(history)));
    byId('history-progress').hidden = true;
    paintMessageNavigation();
    paintOutgoing();
    chatScroll.follow();
    loadHistory();
  }
}

function renderSessionTree(session) {
  const tree = make('div', 'pane-tree');
  const windows = session.windows || [];
  const key = recordKey(session);
  for (const window of windows) {
    const focusId = key + '/window/' + window.id;
    const selected = window.panes.some((pane) => selectedPane.get(key) === pane.key);
    const expanded = expandedSessionWindows.get(focusId) ?? (selected || windows.length === 1);
    const group = make('section', 'window-group');
    const title = sessionWindowTitle(window);
    group.append(recordListItem({
      className: 'session-window',
      title,
      icon: agentTag(null, 'next'),
      focusId, expanded,
      open() {
        expandedSessionWindows.set(focusId, !expanded);
        saveSidebarExpansion();
        paintCollection();
      },
      menu: canWrite() && typeof window.canClose === 'boolean' ? (row, actions) => itemMenu(row, (anchor, trigger) => {
        const pane = window.panes[0];
        const payload = { node: session.node, scope: 'window', session: session.id, window: window.id,
          pane: pane.key, linked: Boolean(pane.linked) };
        actionSheet(title, [closeChoice(title, session.host, payload, window.canClose)], anchor, trigger);
      }, actions) : null,
    }));
    if (!expanded) {
      tree.append(group);
      continue;
    }
    for (const pane of window.panes) {
      const title = t('sessionPane', { index: pane.index, pane: pane.pane });
      const open = () => {
        closeSheet();
        const previous = selectedPane.get(key);
        if (opened && activeKey === key && previous === pane.key) return;
        if (opened && currentHistoryView()) rememberWorkspaceView();
        selectedPane.set(key, pane.key);
        if (opened && activeKey === key) {
          paintWorkspace();
          save('pushState', true, null, true);
          acknowledgeOpened(session, pane.key);
        } else openRecord(session);
      };
      group.append(recordListItem({
        className: 'session-pane',
        openClass: 'pane-row',
        title,
        icon: agentTag(null, 'terminal'),
        current: opened && activeKey === key && selectedPane.get(key) === pane.key,
        focusId: key + '/pane/' + pane.key,
        open,
        menu: (row, actions) => itemMenu(row, (anchor, trigger) => {
          const terminal = choice(t('openTerminal'), '', open);
          menuAction(terminal, 'access');
          terminal.prepend(glyph('terminal'));
          const payload = { node: session.node, scope: 'pane', pane: pane.key };
          actionSheet(title, [terminal, closeChoice(title, session.host, payload, pane.canClose)], anchor, trigger);
        }, actions),
      }));
    }
    tree.append(group);
  }
  return tree;
}

function sessionPane(session, key) {
  for (const window of session?.windows || []) {
    const pane = window.panes.find((item) => item.key === key);
    if (pane) return pane;
  }
}

function sessionWindowTitle(window) {
  const title = window.title || window.panes[0]?.windowName || window.panes[0]?.pane;
  return Number.isInteger(window.index) ? window.index + ': ' + directionWindowTitle(t, title, window.panes) : title;
}

function paintSessionPanes(empty) {
  const picker = byId('detail-session-pane');
  const session = activeKey;
  const pane = opened ? sessionPane(active, selectedPane.get(session)) : null;
  const options = (active.windows || []).flatMap((window) => {
    const title = sessionWindowTitle(window);
    return window.panes.map((item) => ({ value: item.key, label: window.panes.length > 1
      ? title + ' · ' + t('sessionPane', { index: item.index, pane: item.pane }) : title }));
  });
  const current = options.find(({ value }) => value === pane?.key);
  const show = opened && (options.length > 1 || options.length === 1 && !current);
  setPicker(picker, t('sessionPanes'), options, current?.value, (key) => {
    if (route !== 'sessions' || activeKey !== session || !opened) return;
    if (disconnected || !sessionPane(active, key)) { paintSessionPanes(empty); return; }
    if (selectedPane.get(session) === key) return;
    rememberWorkspaceView();
    selectedPane.set(session, key);
    paintWorkspace();
    save('pushState', true, null, true);
    acknowledgeOpened(active, key);
  }, { selectFirst: false });
  picker.hidden = !show;
  picker.disabled ||= disconnected;
  if (!show && picker.getAttribute('aria-expanded') === 'true') pickerSheet.close();
  byId('detail-context').textContent = show ? [active.host, '/'].filter(Boolean).join(' ')
    : [active.host, current?.label || active.session || active.branch].filter(Boolean).join(' / ');
  empty.hidden = Boolean(pane);
  terminalPanel.hidden = detailTerminalActions.hidden = !pane;
  if (!pane) {
    terminalView.close();
    empty.textContent = t('selectSession');
    return;
  }
  terminalView.open(active.node, pane);
}

function imageContext() {
  return route === 'agents' && executorViewReady() && activeFeatures().images ? conversationKey() : '';
}

function activeChatStatus() {
  return chatSession.view?.status;
}

function checksComposerReadiness() {
  return machines.some((node) => node.id === active?.node && node.chatInputReadiness);
}

function antigravityQueueMode(features) {
  const inputBlock = activeChatStatus()?.inputBlock;
  if (features.queueWhenIdle !== true || !active.thread || (inputBlock && inputBlock !== 'agy_terminal_approval')) return;
  const approval = inputBlock === 'agy_terminal_approval' || active.blockedReason === 'agy_terminal_approval';
  if (approval || active.state === 'unknown') return 'unavailable';
  if (active.state === 'blocked') return;
  if (active.state === 'working' || chatQueue.count > 0) {
    if (features.queueNeedsOwner) return 'unavailable';
    return features.queueFenced || features.queueWithManualHold ? 'antigravity-fenced' : 'antigravity';
  }
}

const chatInputBlocks = {
  codex_update: { label: 'codexUpdateManual', error: 'codex_update_required' },
  goal_resume: { label: 'agentGoalResume', error: 'codex_goal_resume_required' },
  codex_interaction: { label: 'agentCodexInteraction', error: 'codex_interaction_required' },
  preview_focus: { label: 'agentCodexPreviewFocus', error: 'codex_preview_focused' },
  trae_sign_in: { label: 'agentTraeSignIn', error: 'trae_sign_in_required' },
  agy_terminal_approval: { label: 'agyTerminalApproval', error: 'agy_terminal_approval' },
  agy_resume_permission: { label: 'agyResumePermission', error: 'agy_resume_permission' },
  agy_resume_mismatch: { label: 'agyResumeMismatch', error: 'agy_resume_mismatch' },
};
const chatInputBlockErrors = Object.values(chatInputBlocks).map(({ error }) => error);
const terminalModeLabels = new Map([
  ['copy-mode', 'agentTerminalScrollback'],
  ['view-mode', 'agentTerminalOutput'],
]);

function antigravityStopRequiresTurn(features, status) {
  return ['antigravity', 'pi'].includes(active.kind)
    && (features.interruptRequiresTurn === true || status?.interruptTurnId !== undefined);
}

const codexUpdatePhases = {
  available: 'codexUpdateAvailable', manual: 'codexUpdateManual', checking: 'codexUpdateChecking',
  installing: 'codexUpdateInstalling', installed: 'codexUpdateInstalled', failed: 'codexUpdateFailed',
  unconfirmed: 'codexUpdateUnconfirmed', stale: 'codexUpdateStale', busy: 'codexUpdateBusy', cancelled: 'codexUpdateCancelled',
};
const codexUpdateStartPhases = ['available', 'failed', 'cancelled', 'busy'];

function paintCodexUpdate(view) {
  const update = active?.kind === 'codex' && view?.status?.codexUpdate;
  const phase = update && Object.hasOwn(codexUpdatePhases, update.phase) && update.phase;
  const card = byId('codex-update');
  card.hidden = !phase;
  const host = active?.host || active?.node;
  for (const [id, value] of [
    ['codex-update-target', phase ? t('codexUpdateTarget', { ...update, host }) : ''],
    ['codex-update-status', phase ? view.codexUpdateError || t(codexUpdatePhases[phase], { ...update, host }) : ''],
  ]) {
    const element = byId(id);
    if (element.textContent !== value) element.textContent = value;
  }
  if (!phase) return false;
  const terminal = byId('codex-update-terminal');
  terminal.disabled = disconnected;
  terminal.textContent = t(['available', 'manual', 'cancelled'].includes(phase) && canWrite()
    ? 'codexUpdateSkipInTerminal' : 'agentTerminal');
  const start = byId('codex-update-start');
  const cancel = byId('codex-update-cancel');
  start.hidden = accessRole !== 'owner' || !update.ticket || !codexUpdateStartPhases.includes(phase);
  cancel.hidden = accessRole !== 'owner' || !update.ticket || phase !== 'checking';
  start.textContent = t(['failed', 'busy'].includes(phase) ? 'codexUpdateRetry' : 'codexUpdateStart');
  start.disabled = cancel.disabled = disconnected || Boolean(view.codexUpdateRequest || view.status.error);
  return true;
}

async function changeCodexUpdate(action) {
  const view = chatSession.view;
  const update = view?.status?.codexUpdate;
  if (accessRole !== 'owner' || disconnected || !update?.ticket || view.codexUpdateRequest || view.status.error
      || !(action === 'cancel' ? update.phase === 'checking' : codexUpdateStartPhases.includes(update.phase))) return;
  const { node, pane, agent } = view.target;
  view.codexUpdateRequest = true;
  delete view.codexUpdateError;
  paintCodexUpdate(view);
  try {
    const result = await api('/api/codex-update', 'POST', { node, pane, agent, ticket: update.ticket, action });
    if (chatSession.view === view) view.status.codexUpdate = result;
  } catch (error) {
    if (chatSession.view === view && error.name !== 'AbortError') {
      view.codexUpdateError = t(error.code === 'codex_update_changed' ? 'codexUpdateStale'
        : error.code === 'codex_update_unsupported' ? 'codexUpdateManual' : 'codexUpdateOutcomeUnknown');
    }
  } finally {
    view.codexUpdateRequest = false;
    if (chatSession.view === view) {
      paintCodexUpdate(view);
      refreshChatStatus(true);
    }
  }
}

// The preview and Chat share a pane lease. Only release this page's matching
// terminal and re-check the live card after the server acknowledges release.
async function submitChatChoice(view, current, send) {
  const release = rightPanel.releaseInput(view.target);
  if (release && !await release) {
    if (view === chatSession.view) toast(t('chatTerminalReleaseUnconfirmed'));
    return;
  }
  if (!current()) {
    if (view === chatSession.view) toast(t('pickerChanged'));
    return;
  }
  return send();
}

function chatChoiceError(error) {
  if (error.code === 'picker_changed') return t('pickerChanged');
  if (['terminal_input_busy', 'terminal_input_finishing', 'chat_operation_busy'].includes(error.code)) return error.message;
  return t('pickerUnknown');
}

function paintDecision(host, view, card) {
  if (host.dataset.version === card.key && !host.hidden) return true;
  const current = () => view === chatSession.view && view.status?.decision?.key === card.key
    && !view.status.error && !disconnected && accessRole === 'owner' && !active.pane.inMode;
  async function submit(payload) {
    if (!current() || view.decisionBusy) return toast(t('pickerChanged'));
    view.decisionBusy = true;
    host.inert = true;
    try {
      const result = await submitChatChoice(view, current, () =>
        api('/api/acp-decision', 'POST', { ...view.target, key: card.key, turn: card.turn, ...payload }));
      if (result === undefined) return;
      if (!result?.answered) throw new Error();
      if (current()) delete view.status.decision;
    } catch (error) {
      if (view === chatSession.view) toast(chatChoiceError(error));
    } finally {
      view.decisionBusy = false;
      host.inert = false;
      if (view === chatSession.view) refreshChatStatus(true);
    }
  }
  const title = t(card.kind === 'permission' ? 'cliPermission' : 'pickerChoice');
  const heading = make('h2', '', title);
  heading.id = 'chat-picker-heading';
  const form = decisionForm(card, t, (payload, trigger) => {
    if (payload.action === 'answer' && card.kind === 'permission') {
      showSheet(title, [make('p', '', card.title), make('pre', 'cli-detail', card.detail),
        make('strong', '', card.options[payload.index]),
        sheetActions(button(t('cancel'), 'secondary', () => closeSheet()), button(t('pickerConfirm'), 'primary', () => {
          closeSheet();
          void submit(payload);
        }))], { trigger, adaptive: true });
    } else void submit(payload);
  });
  host.replaceChildren(heading, form);
  host.dataset.version = card.key;
  host.hidden = false;
  return true;
}

// A picker can stay open across many turns of status polling. Refresh an
// expired ticket before submitting, never replay a write after an error.
async function postPicker(view, card, action, index) {
  let live = view.status?.picker;
  if (live && Math.floor(Date.now() / 15000) !== live.issued) {
    const settings = await api(pathWith('/api/chat-settings', { ...chatQuery(view.target), summary: '1' }));
    live = settings.picker;
  }
  if (chatSession.view !== view || disconnected || active?.pane.inMode || view.status?.error
      || view.status?.picker?.key !== card.key || live?.key !== card.key) {
    throw Object.assign(new Error(t('pickerChanged')), { code: 'picker_changed' });
  }
  return api('/api/choose-picker', 'POST', {
    ...view.target, action, index, key: live.key, issued: live.issued,
  });
}

function canComposeDuringQuestion(view) {
  const card = view.status?.picker;
  return card && active?.kind === 'codex' && active.thread && accessRole === 'owner'
    && !view.status.error && !view.pickerBusy && !view.status.decision
    && (card?.kind === 'choice' && card.canCompose || card?.kind === 'queued-question' && view.status.inputReady);
}

function pickerBlocksInput(view) {
  return view.pickerBusy || (view.status?.picker && view.status.picker.kind !== 'queued-question' && !canComposeDuringQuestion(view));
}

function paintPicker(view) {
  const host = systemMessageCard(byId('chat-picker'), 'attention');
  if (view?.status?.decision && !view.status.error && !disconnected && accessRole === 'owner' && !active.pane.inMode) {
    return paintDecision(host, view, view.status.decision);
  }
  const card = view?.status?.picker;
  if (!card || view.transcript.question || disconnected || view.status.error || active?.pane.inMode) {
    host.hidden = true;
    host.replaceChildren();
    delete host.dataset.version;
    return false;
  }
  const writable = accessRole === 'owner' && !view.pickerBusy && !chatSession.busy;
  const version = JSON.stringify([view.key, card.key, writable, language]);
  if (!host.hidden && host.dataset.version === version) return true;
  host.dataset.version = version;
  host.hidden = false;
  const queued = card.kind === 'queued-question';
  const title = queued ? t('codexQueuedQuestions', { count: card.count }) : t(card.kind === 'permission' ? 'cliPermission' : card.kind === 'trust' ? 'pickerTrust' : card.kind === 'update' ? 'pickerUpdate' : 'pickerChoice');
  const heading = make('h2', '', title);
  heading.id = 'chat-picker-heading';
  const label = card.options[card.selected];
  const actions = make('div', 'codex-update-actions');
  const current = () => view === chatSession.view && accessRole === 'owner' && !disconnected
    && !active?.pane.inMode && !view.status?.error && view.status?.picker?.key === card.key;
  const act = async (action, index) => {
    if (!current() || view.pickerBusy) return toast(t('pickerChanged'));
    view.pickerBusy = true;
    paintComposer();
    try {
      const result = await submitChatChoice(view, current, () => postPicker(view, card, action, index));
      if (result === undefined) return;
      if (view === chatSession.view) {
        if (!result.changed) toast(t('pickerUnknown'));
        else if (action === 'confirm') {
          toast(t('pickerSubmitted'));
          void refresh(true);
        }
      }
    } catch (error) {
      if (view === chatSession.view) toast(chatChoiceError(error));
    } finally {
      view.pickerBusy = false;
      if (view === chatSession.view) {
        // Invalidate a pending status read before it can restore a consumed card.
        if (view.status?.picker?.key === card.key) view.status = { ...view.status, picker: null };
        paintComposer();
        refreshChatStatus(true);
      }
    }
  };
  if (queued) {
    const open = button(t('openCodexQuestion'), 'primary', () => act('open-question'));
    open.disabled = !writable;
    actions.append(open);
    host.replaceChildren(heading, actions);
    return true;
  }
  const confirm = (event) => {
    if (!['trust', 'permission'].includes(card.kind)) return act('confirm');
    showSheet(title, [make('p', 'sheet-note', card.cwd),
      ...(card.kind === 'permission' ? [make('pre', 'cli-detail', card.context)] : []), make('strong', '', label),
      sheetActions(button(t('cancel'), 'secondary', () => closeSheet()), button(t('pickerConfirm'), 'primary', () => {
        closeSheet();
        void act('confirm');
      }))], { trigger: event.currentTarget, adaptive: true });
  };
  const choices = card.options.map((option, index) => {
    const item = button(option, 'picker-button', () => act('select', index));
    item.setAttribute('aria-pressed', String(index === card.selected));
    if (card.descriptions?.[index] && card.kind !== 'update') item.append(make('small', '', card.descriptions[index]));
    item.disabled = !writable || index === card.selected;
    return item;
  });
  if (view.pickerBusy) {
    actions.append(make('span', 'sheet-note', t('pickerSubmitting')));
  } else if (writable) {
    if (card.cancel) actions.append(button(t('cancel'), 'secondary', () => act('cancel')));
    if (card.toggle && card.kind === 'choice') actions.append(button(t('pickerToggle'), 'secondary', () => act('toggle')));
    if (card.kind !== 'update' || /^Skip(?: until next version)?$/i.test(label)) {
      actions.append(button(t('pickerUse', { label }), 'primary', confirm));
    }
  }
  host.replaceChildren(heading, make('p', '', card.prompt ?? card.context), ...choices, actions);
  return true;
}

// Use the same live capabilities for the visible action and the POST target.
function deliveryRoute(view, features, images, pending) {
  const status = view.status || {};
  const turn = status.steerReady && status.steerTurnId
    ? { state: 'running', id: status.steerTurnId } : view.transcript.turn;
  const deferAgy = antigravityQueueMode(features);
  if (deferAgy === 'antigravity-fenced' && features.nativeSteering && active.state === 'working'
      && !images.length && !pending) return { nativeAgy: true };
  if (deferAgy) return { deferAgy, steerIfBusy: deferAgy === 'antigravity-fenced' && features.queueSteering
    && active.state === 'working' && !images.length && !pending };
  if (active.state !== 'working' || !active.thread || status.error || status.inputBlock
      || turn?.state !== 'running' || !turn.id || images.length || pending) return {};
  if (status.steerReady === true && !status.terminalDraft) return { steerTurnId: turn.id };
  if (status.queueReady === true) return { queueTurnId: turn.id };
  return {};
}

function paintComposer() {
  const view = chatSession.view;
  byId('chat-agent-handoff').hidden = !view || !chatState.draft(codingAgentHandoffKey(view.target));
  if (!view) { paintCodexUpdate(); paintPicker(); return; }
  if (disconnected && view.commandResult?.interactive) paintCommandDialog(view, null);
  const { key } = view;
  chatInput.readOnly = !executorViewReady(view);
  const submitting = chatSession.busy;
  if (chatInput.dataset.thread !== key) {
    if (document.activeElement === chatInput) invalidateComposerFocus();
    chatInput.dataset.thread = key;
    chatInput.value = chatState.draft(key);
  }
  paintDraftQuote(key);
  const features = activeFeatures();
  const question = view.transcript.question;
  paintChatQuestion(question, { enabled: canWrite() && !disconnected && !submitting && !active.pane.inMode, connected: !disconnected },
    view.transcript.questionNotice);
  const hasCodexUpdate = paintCodexUpdate(view);
  const hasPicker = paintPicker(view);
  const { inputBlock, inputReady, interruptReady, interruptTurnId, queueReady, terminalDraft,
    error: statusError } = view.status || {};
  const trae = active.kind === 'trae';
  const agy = antigravityStopRequiresTurn(features, view.status);
  const terminalInMode = active.pane.inMode;
  const terminalModeLabel = terminalInMode && terminalModeLabels.get(active.pane.terminalMode);
  const checksReadiness = checksComposerReadiness();
  const draftImages = chatState.draftImages(key);
  const hasDraft = Boolean(chatInput.value.trim() || draftImages.length);
  const traeTurn = view.transcript.turn;
  const pending = chatState.settings(key).pending;
  const { steerTurnId, queueTurnId, deferAgy: agyQueue, steerIfBusy, nativeAgy } = deliveryRoute(view, features, draftImages, pending);
  const steering = Boolean(steerTurnId || nativeAgy);
  const runningAction = steering || Boolean(queueTurnId);
  const queueableAgy = agyQueue && (!draftImages.length || features.queueImages);
  const writableStates = features.sendWhileWorking ? active.thread ? ['idle', 'done', 'background', 'working'] : ['idle', 'background'] : ['idle', 'done', 'background', 'unknown'];
  const blocksComposer = hasPicker && (view.status.decision || pickerBlocksInput(view));
  const ready = !blocksComposer && !question && !view.transcript.questionMayStillBeActive && !terminalInMode
    && (canComposeDuringQuestion(view) && !pending || queueableAgy || !inputBlock && (runningAction && !statusError || !agyQueue && writableStates.includes(active.state)
      && (!checksReadiness || (inputReady === true && !statusError))));
  if (stopRequests.get(key)?.delivered && (!(trae || agy) || stopRequests.get(key).finished)
      && ['idle', 'done', 'background'].includes(active.state)) stopRequests.delete(key);
  const request = stopRequests.get(key);
  const pendingStop = request && !request.finished;
  const state = question || inputBlock ? 'blocked' : request?.finished && active.state === 'working' ? 'idle' : active.state;
  const working = state === 'working';
  const sendButton = byId('send');
  const changingSpeed = speedRequests.has(key);
  const sendLabel = t(agyQueue === 'unavailable' ? 'send'
    : steerIfBusy || runningAction && steering ? 'steerTurn'
    : queueableAgy || runningAction ? 'traeQueueNext' : 'send');
  sendButton.classList.toggle('steer-turn', Boolean(steerIfBusy || runningAction && steering));
  sendButton.setAttribute('aria-label', sendLabel);
  sendButton.dataset.tooltip = sendLabel;
  sendButton.disabled = !ready || pendingStop || (request && !request.delivered)
    || submitting || changingSpeed || disconnected || chatInput.readOnly || composerImages.pending(key);
  const followUp = byId('send-follow-up');
  followUp.hidden = !(steering && view.status?.followUpReady && hasDraft);
  followUp.disabled = sendButton.disabled;
  followUp.onclick = () => { if (chatSession.view === view) void send(chatInput.value, null, steerTurnId); };
  composerImages.paint(imageContext());
  paintChatIssues();
  const label = pendingStop ? t('stoppingTurn') : directionStateName(state, inputBlock || active.blockedReason, active.backgroundTasks);
  const display = byId('chat-status');
  if (display.textContent !== label) display.textContent = label;
  const blocked = state === 'blocked';
  const failed = chatState.deliveries(key).findLast((entry) => entry.state === 'failed');
  const traeSignIn = trae
    && (inputBlock === 'trae_sign_in' || (blocked && active.blockedReason === 'authentication'));
  const blockReason = inputBlock || active.blockedReason;
  const explanation = traeSignIn ? chatInputBlocks.trae_sign_in
    : Object.hasOwn(chatInputBlocks, blockReason) ? chatInputBlocks[blockReason] : null;
  const alreadyExplained = explanation && failed?.errorCode === explanation.error;
  const unreadableCodexInput = active.kind === 'codex' && checksReadiness && inputReady === false
    && !blocked && !statusError && !failed && writableStates.includes(active.state) && hasDraft;
  const canStopTrae = !statusError && interruptReady === true && traeTurn?.state === 'running' && Boolean(traeTurn.id);
  const waitingForTrae = working && hasDraft && !runningAction && !agyQueue && !features.sendWhileWorking && !pendingStop && !statusError && !disconnected;
  const traeDraftInTerminal = trae && terminalDraft && hasDraft && !working && !blocked && !statusError;
  const agyAttachmentWaiting = agyQueue && !features.queueImages && draftImages.length > 0;
  byId('chat-blocked').hidden = hasPicker || Boolean(question) || (hasCodexUpdate && inputBlock === 'codex_update' && !terminalInMode)
    || !(terminalInMode || (blocked && !alreadyExplained) || unreadableCodexInput || waitingForTrae || traeDraftInTerminal || agyAttachmentWaiting);
  if (terminalInMode || blocked || unreadableCodexInput || waitingForTrae || traeDraftInTerminal || agyAttachmentWaiting) {
    const message = byId('chat-blocked-message');
    const text = t(terminalInMode ? terminalModeLabel || 'agentTerminalMode'
      : unreadableCodexInput ? 'agentCodexInputUnavailable'
      : waitingForTrae && !trae ? 'pickerWait'
      : waitingForTrae ? canStopTrae ? 'traeWaitOrStop' : 'traeWaitOrTerminal'
      : traeDraftInTerminal ? 'traeDraftInTerminal'
      : agyAttachmentWaiting ? 'agyQueueTextOnly'
      : explanation?.label || ({ hook_review: 'agentHookReview', authentication: 'agentAuthentication',
        account_ineligible: 'agentAccountIneligible', acp_unavailable: 'agentAcpUnavailable' })[active.blockedReason] || 'agentBlocked');
    if (message.textContent !== text) message.textContent = text;
  }
  byId('chat-open-terminal').disabled = disconnected;
  byId('chat-open-terminal').textContent = t('agentTerminal');
  const exitMode = byId('chat-exit-mode');
  exitMode.hidden = !canWrite() || !terminalModeLabel;
  exitMode.disabled = disconnected || terminalModeRequests.has(active.node + '/' + active.pane.key);
  if (ready || terminalInMode || blocked) delete display.dataset.tooltip;
  else display.dataset.tooltip = t('agentInputUnavailable');
  const stop = byId('stop-agent');
  const canStopAgy = Boolean(interruptTurnId) && !statusError;
  stop.hidden = !features.interrupt || (!(agy ? canStopAgy : working) && !pendingStop) || terminalInMode;
  stop.disabled = pendingStop || submitting || disconnected || (trae && !canStopTrae);
  const stopLabel = t(pendingStop ? 'stoppingTurn' : 'stopCurrentTurn');
  stop.setAttribute('aria-label', stopLabel);
  stop.dataset.tooltip = stopLabel;
  sendButton.hidden = !stop.hidden && !hasDraft;
  stop.classList.toggle('secondary-stop', !sendButton.hidden);
  const settings = byId('chat-settings');
  settings.hidden = !features.model;
  settings.disabled = Boolean(inputBlock) || activeChatStatus()?.modelWritable === false || disconnected;
  const { pending: queued, model, permission } = chatState.settings(key);
  const supportedSpeeds = activeChatStatus()?.speedModes;
  const hasUltrafast = !supportedSpeeds || supportedSpeeds.includes('ultrafast');
  chatSpeed.hidden = !features.speed || supportedSpeeds?.length === 0;
  chatSpeed.disabled = !ready || submitting || changingSpeed || disconnected;
  chatSpeed.toggleAttribute('data-ultrafast', hasUltrafast);
  if (hasUltrafast) chatSpeed.setAttribute('aria-keyshortcuts', shortcuts.ultrafast.label);
  else chatSpeed.removeAttribute('aria-keyshortcuts');
  chatSpeed.dataset.speed = model?.speed || '';
  chatSpeed.toggleAttribute('data-accelerated', ['fast', 'ultrafast'].includes(model?.speed));
  const speedLabel = [t('chatSpeed'), model?.speed && t('speed_' + model.speed)].filter(Boolean).join(' · ');
  chatSpeed.setAttribute('aria-label', speedLabel);
  chatSpeed.dataset.tooltip = speedLabel + '\n' + t(hasUltrafast ? 'chatSpeedHint' : 'chatSpeedBasicHint', { shortcut: shortcuts.ultrafast.label });
  syncSpeedControl(key);
  const reading = !view.status || view.status.loading;
  const modelText = model ? modelStatusLabel(model) : t(reading ? 'loadingModelStatus' : 'modelStatusUnavailable');
  byId('chat-settings-label').textContent = modelText;
  settings.classList.toggle('next-setting', Boolean(queued?.model));
  settings.dataset.tooltip = [modelText, queued?.model && t('queuedSetting', { value: modelStatusLabel(queued) })].filter(Boolean).join('\n');
  settings.setAttribute('aria-label', t('modelAndThinking') + ' · ' + settings.dataset.tooltip.replace('\n', ' · '));
  const permissions = byId('chat-permission');
  permissions.hidden = !features.permission;
  permissions.disabled = Boolean(inputBlock) || activeChatStatus()?.permissionWritable === false || disconnected;
  permissions.classList.toggle('next-setting', Boolean(queued?.permission));
  const permissionText = permission ? activePermissionLabel(permission) : t(reading ? 'permission' : 'permissionStatusUnavailable');
  const shortPermission = permissionShortLabels[permission?.mode];
  byId('chat-permission-label').textContent = shortPermission ? t(shortPermission) : permissionText;
  permissions.dataset.tooltip = [
    permissionText,
    queued?.permission && t('queuedSetting', { value: permissionProfileLabel(queued.permission, queued.permissionLabelKey) }),
  ].filter(Boolean).join('\n');
  permissions.setAttribute('aria-label', t('permission') + ' · ' + permissions.dataset.tooltip.replace('\n', ' · '));
  byId('chat-next-turn').hidden = state === 'done'
    || !(features.model && queued?.model || features.permission && queued?.permission);
  const composerLabel = byId('composer-label');
  composerLabel.style.setProperty('--state-color', stateToken(pendingStop ? 'working' : state, { id: active.node }));
  composerLabel.toggleAttribute('data-working', working && !pendingStop);
  paintChatGoal(activeChatStatus()?.goal);
  if (mainSheet.isOpen && settingsEditor?.form.isConnected) settingsEditor.update?.();
  resizeComposer();
  reportExecutorView(view);
}

function modelStatusLabel({ model, label, effort, speed }) {
  const speedLabel = speed === 'fast' || speed === 'ultrafast' ? t('speed_' + speed) : '';
  const modelName = (label || model || '').toLowerCase();
  return [modelName, effort && t('effort_' + effort), speedLabel].filter(Boolean).join(' · ');
}

async function changeChatSpeed(action) {
  if (chatSpeed.disabled || chatSpeed.hidden || !active?.chat) return;
  const key = conversationKey();
  if (speedRequests.has(key)) return;
  const target = chatTarget();
  const current = () => route === 'agents' && conversationKey() === key && active?.chat;
  speedRequests.add(key);
  paintComposer();
  try {
    const result = await api('/api/chat-speed', 'POST', { ...target, action });
    const model = chatState.settings(key).model;
    if (result.speed && model?.model === result.model) chatState.observeModel(key, { ...model, speed: result.speed });
    if (current() && result.unconfirmed) toast(t('speedUnconfirmed'));
  } catch (error) {
    if (current()) toast(error.message);
  } finally {
    speedRequests.delete(key);
    if (current()) {
      paintComposer();
      refreshChatStatus(true);
    }
  }
}

const goalLabels = {
  active: 'goalActive', paused: 'goalPaused', blocked: 'goalBlocked', usageLimited: 'goalUsageLimited',
  budgetLimited: 'goalBudgetLimited', complete: 'goalComplete',
};

function paintChatGoal(goal) {
  const row = byId('chat-goal');
  const detailsOpen = mainSheet.isOpen && mainSheet.invoker === row;
  row.hidden = !goal || !activeFeatures().goal || !Object.hasOwn(goalLabels, goal.status);
  if (row.hidden) {
    if (detailsOpen) mainSheet.close();
    return;
  }
  row.dataset.status = goal.status;
  const status = byId('chat-goal-status');
  const label = t('goal') + ' · ' + t(goalLabels[goal.status]);
  if (status.textContent !== label) status.textContent = label;
  const objective = byId('chat-goal-objective');
  if (objective.textContent !== goal.objective) objective.textContent = goal.objective;
  if (detailsOpen) {
    const title = byId('sheet-title');
    const detail = byId('chat-goal-detail');
    if (title.textContent !== label) title.textContent = label;
    if (detail.textContent !== goal.objective) detail.textContent = goal.objective;
  }
}

function showChatGoal({ currentTarget }) {
  if (currentTarget.hidden || disconnected) return;
  const detail = make('p', 'goal-detail scrollable', byId('chat-goal-objective').textContent);
  detail.id = 'chat-goal-detail';
  detail.tabIndex = 0;
  currentTarget.focus({ preventScroll: true });
  showSheet(byId('chat-goal-status').textContent, [detail], { trigger: currentTarget, adaptive: true });
}

function paintCommandDialog(view, dialog) {
  if (!view?.commandResult || byId('command-result').hidden) return;
  if (dialog) view.commandResult.interactive = true;
  if (!view.commandResult.interactive) return;
  const matches = dialog?.kind === 'replace_goal' && typeof dialog.text === 'string'
    && typeof dialog.objective === 'string' && view.commandResult.expectedGoal
    && codexGoalMatches(dialog.objective, view.commandResult.expectedGoal);
  byId('command-result-text').textContent = matches
    ? dialog.text : t('agentCodexDialogUnavailable');
}

function refreshChatStatus(force = false) {
  const checkReadiness = checksComposerReadiness();
  const view = chatSession.view;
  if (!view || disconnected || document.hidden || !active?.chat) return;
  const features = activeFeatures();
  if (!checkReadiness && !features.model && !features.permission && !features.speed && !features.goal) return;
  const { key, target, status: previous } = view;
  if (!force && previous && (previous.loading || previous.until > Date.now())) return;
  const observed = { ...previous, loading: true };
  view.status = observed;
  if (observed.error) paintComposer();
  const current = () => chatSession.view === view && view.status === observed;
  api(pathWith('/api/chat-settings', { ...chatQuery(target), summary: '1' }))
    .then((settings) => {
      if (!current()) return;
      delete observed.error;
      if (settings.codexUpdate?.phase !== observed.codexUpdate?.phase || settings.codexUpdate?.ticket !== observed.codexUpdate?.ticket) {
        delete view.codexUpdateError;
      }
      observed.codexUpdate = settings.codexUpdate ?? null;
      observed.picker = settings.picker ?? null;
      observed.decision = settings.decision ?? null;
      observed.steerTurnId = settings.steerTurnId;
      observed.followUpReady = settings.followUpReady;
      if (typeof settings.inputReady === 'boolean') {
        observed.inputReady = settings.inputReady;
        observed.inputBlock = settings.inputBlock ?? null;
      } else if (Object.hasOwn(settings, 'inputBlock')) observed.inputBlock = settings.inputBlock;
      if (view.commandResult) paintCommandDialog(view, settings.terminalDialog ?? null);
      if (Object.hasOwn(settings, 'goal')) observed.goal = settings.goal;
      observed.modelWritable = settings.modelWritable;
      observed.permissionWritable = settings.permissionWritable;
      observed.settingsReady = settings.settingsReady;
      if (Array.isArray(settings.speedModes)) observed.speedModes = settings.speedModes;
      observed.interruptReady = settings.interruptReady;
      observed.interruptTurnId = settings.interruptTurnId;
      observed.queueReady = settings.queueReady;
      observed.steerReady = settings.steerReady;
      observed.terminalDraft = settings.terminalDraft;
      const request = stopRequests.get(key);
      if (request?.agy) observeAntigravityStop(key, request, settings.interruptResult, observed);
      if (features.model || features.permission || features.speed) {
        observed.profileChange = chatState.restoredProfile(key, target, settings);
        chatState.observeSettings(key, settings);
      }
    })
    .catch((error) => {
      if (current() && error.name !== 'AbortError') {
        observed.error = error.message || t('requestFailed');
        paintCommandDialog(view, null);
      }
    })
    .finally(() => {
      observed.loading = false;
      observed.until = deadline(checkReadiness && observed.inputReady !== true ? 'readiness' : 'status');
      if (current()) {
        if (observed.error) chatReadIssues.set(key, { target, error: observed.error });
        else chatReadIssues.delete(key);
        paintComposer();
      }
    });
}

function resizeComposer() {
  if (autoSizeComposer || !chatInput.clientWidth) return;
  chatInput.style.height = 'auto';
  chatInput.style.height = chatInput.scrollHeight + 'px';
}

function stopAgent() {
  const stop = byId('stop-agent');
  if (stop.hidden || stop.disabled || !active) return;
  const target = chatTarget();
  const view = chatSession.view;
  const key = conversationKey();
  const trae = active.kind === 'trae';
  const agy = antigravityStopRequiresTurn(activeFeatures(), view?.status);
  const turn = agy ? { id: view?.status?.interruptTurnId, state: 'running' }
    : chatSession.transcript?.key === key ? chatSession.transcript.turn : null;
  const guarded = trae || agy;
  const current = () => signedIn && route === 'agents' && supportsChat() && conversationKey() === key
    && (!guarded || chatSession.view === view && active.id === target.agent && active.pane.key === target.pane);
  const sameTurn = () => current() && !disconnected && canWrite() && (agy ? view.status?.interruptTurnId === turn.id
    : view.transcript.turn?.id === turn.id && view.transcript.turn?.state === 'running');
  if (guarded && (!turn?.id || !sameTurn())) return;
  return submitStop({ key, target, turn, current, sameTurn, guarded, agy });
}

function observeAntigravityStop(key, request, receipt, status) {
  if (request.finished || receipt?.id !== request.turn.id
      || !['cancelled', 'unconfirmed'].includes(receipt.state)) return;
  request.finished = true;
  if (status?.interruptTurnId === receipt.id) status.interruptTurnId = null;
  if (request.delivered) stopRequests.delete(key);
  if (receipt.state === 'cancelled') toast(t('turnStopped'));
  else toast(t('stopUnconfirmed'));
}

async function submitStop({ key, target, turn, current, sameTurn, guarded, agy }) {
  if (stopRequests.has(key)) return;
  const request = { turn, delivered: false, finished: false, agy };
  stopRequests.set(key, request);
  paintComposer();
  let receipt;
  try {
    if (guarded) {
      const release = rightPanel.releaseInput(target);
      if (release && !await release) throw new Error(t('chatTerminalReleaseUnconfirmed'));
      if (!sameTurn()) throw new Error(t('chatSendTargetChanged'));
    }
    receipt = await api('/api/interrupt', 'POST', { ...target, turnId: turn?.state === 'running' ? turn.id : undefined });
  } catch (error) {
    if (stopRequests.get(key) !== request) return;
    stopRequests.delete(key);
    if (current()) {
      paintComposer();
      if (!request.finished) toast(error.message);
      loadHistory();
      if (guarded) refreshChatStatus(true);
    }
    return;
  }
  if (stopRequests.get(key) !== request) return;
  request.delivered = true;
  if (receipt.turn) request.turn = receipt.turn;
  if (current()) {
    if (agy) observeAntigravityStop(key, request, receipt.interruptResult, chatSession.view?.status);
    if (chatSession.transcript?.key === key) observeChatTurn(chatSession.transcript, chatSession.transcript.turn);
    paintComposer();
    refresh();
    loadHistory();
    if (guarded) refreshChatStatus(true);
  }
  if (agy && request.finished) stopRequests.delete(key);
  setTimeout(() => {
    if (stopRequests.get(key) !== request) return;
    stopRequests.delete(key);
    if (current()) {
      paintComposer();
      if (!request.finished) toast(t('stopUnconfirmed'));
    }
  }, agy ? 18_000 : 12_000);
}

function observeChatTurn(target, turn) {
  if (!turn || (target.turn && turn.offset < target.turn.offset)) return false;
  target.turn = turn;
  const request = stopRequests.get(target.key);
  if (!request || request.agy) return false;
  const start = request.turn;
  if (!start) {
    request.turn = turn;
    return false;
  }
  if (turn.offset <= start.offset) return false;
  if (turn.state === 'running') {
    if (!request.finished && (start.state !== 'running' || (turn.id && turn.id === start.id))) {
      request.turn = turn;
      return false;
    }
    stopRequests.delete(target.key);
  } else if (request.finished) return false;
  else request.finished = true;
  return true;
}

async function showChatSettings() {
  const control = byId('chat-settings');
  const view = chatSession.view;
  if (control.hidden || control.disabled || !view) return;
  const { key, target } = view;
  const wait = make('p', 'sheet-note', t('loadingModelOptions'));
  wait.setAttribute('role', 'status');
  const retry = button(t('retryModelOptions'), 'secondary', load);
  retry.hidden = true;
  const loading = make('div');
  loading.append(wait, retry);
  anchoredSheet(control, t('modelAndThinking'), loading);
  settingsEditor = { form: loading };
  await load();

  async function load() {
    retry.hidden = true;
    wait.textContent = t('loadingModelOptions');
    const isCurrent = () => currentSettingsForm(view, loading);
    let status;
    try {
      status = await api(pathWith('/api/chat-settings', chatQuery(target)));
    } catch (error) {
      if (isCurrent()) {
        wait.textContent = error.message;
        retry.hidden = false;
      }
      return;
    }
    if (!isCurrent()) return;
    const route = status.lastRoute;
    const evidence = Object.hasOwn(status, 'lastRoute') && make('p', 'sheet-note model-route',
      route ? t('lastModelRoute', { provider: route.provider, served: route.served,
        time: new Date(route.time).toLocaleString() }) + (route.requested !== route.served
        ? ' · ' + t('requestedModelRoute', { requested: route.requested }) : '') : t('unknownModelRoute'));
    loading.querySelector('.model-route')?.remove();
    if (evidence) loading.prepend(evidence);
    const { models, model, effort } = status;
    chatState.observeSettings(key, status);
    paintComposer();
    if (!Array.isArray(models) || !models.length) {
      wait.textContent = t('modelOptionsUnavailable');
      retry.hidden = false;
      return;
    }
    const form = make('form', 'workspace-form');
    const modelPicker = make('button', 'picker-button');
    const effortPicker = make('button', 'picker-button');
    const modelLabel = make('label', '', t('model'));
    const effortLabel = make('label', '', t('thinkingLevel'));
    modelLabel.append(modelPicker);
    effortLabel.append(effortPicker);
    const submit = make('button', 'primary', t('applyChatSettings'));
    submit.type = 'submit';
    const availability = make('p', 'sheet-note', t('settingsNextTurn'));
    let applying = false;
    const update = () => {
      availability.hidden = settingsReady();
      submit.disabled = applying || disconnected || !currentSettingsForm(view, form);
    };
    const error = make('p', 'message-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;

    const updateEfforts = (value, preferred) => {
      const selected = models.find(({ id }) => id === value);
      if (!selected) return;
      const options = selected.efforts.map((level) => ({ value: level, label: t('effort_' + level) }));
      const effortValue = selected.efforts.includes(preferred) ? preferred : selected.defaultEffort;
      const label = t(selected.effortLabelKey || 'thinkingLevel');
      effortLabel.firstChild.textContent = label;
      setPicker(effortPicker, label, options, effortValue);
      effortLabel.hidden = !options.length;
    };
    const modelOptions = models.map((model) => modelPickerOption(model, t, { lowercase: true }));
    const { pending: queued, model: observed } = chatState.settings(key);
    setPicker(modelPicker, t('model'), modelOptions, queued?.model || model || observed?.model, updateEfforts);
    updateEfforts(modelPicker.value, queued?.effort ?? effort ?? observed?.effort);
    form.append(modelLabel, effortLabel);
    if (evidence) form.append(evidence);
    if (status.modelScope === 'native-default') form.append(make('p', 'sheet-note', t('agyModelDefault')));
    form.append(availability, error, sheetActions(submit));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (submit.disabled || !currentSettingsForm(view, form) || !executorViewReady(view)) return;
      const selected = models.find(({ id }) => id === modelPicker.value);
      const thinking = effortPicker.value || null;
      if (!settingsReady()) {
        chatState.queueSettings(key, { model: selected.id, effort: thinking, label: selected.label });
        closeSheet();
        paintComposer();
        return;
      }
      const operation = chatSession.begin(view);
      if (!operation) return;
      const { pendingVersion } = chatState.settings(key);
      applying = true;
      submit.disabled = modelPicker.disabled = effortPicker.disabled = true;
      error.hidden = true;
      paintComposer();
      try {
        const saved = await api('/api/chat-settings', 'POST', { ...operation.target, model: selected.id, effort: thinking });
        acceptChatSettings(operation, { ...saved, label: selected.label }, pendingVersion);
        if (currentSettingsForm(view, form)) closeSheet();
      } catch (failure) {
        if (currentSettingsForm(view, form)) {
          error.textContent = failure.message;
          error.hidden = false;
        }
        if (chatSession.isCurrent(operation)) refreshChatStatus(true);
      } finally {
        applying = false;
        modelPicker.disabled = false;
        effortPicker.disabled = !selected.efforts.length;
        update();
        finishChatOperation(operation);
      }
    });
    byId('sheet-body').replaceChildren(form);
    settingsEditor = { form, update };
    update();
    modelPicker.focus();
  }
}

function currentSettingsForm(view, form) {
  return chatSession.view === view && mainSheet.isOpen && form.isConnected;
}

function settingsReady() {
  const status = activeChatStatus();
  return Boolean(chatSession.view) && !status?.inputBlock && status?.settingsReady !== false
    && ['idle', 'done', 'background'].includes(active.state) && !active.pane.inMode && !chatSession.busy;
}

function hasChatTarget(operation) {
  const { target } = operation;
  const node = machines.find(({ id }) => id === target.node);
  if (!node) return false;
  const agents = node.agents?.filter(({ id }) => id === target.agent);
  const records = agents?.length ? agents : node.pinnedAgents || [];
  return records.some((agent) => agent.pane?.key && !agent.exited && !agent.stale
    && sameChatTarget(chatTarget({ ...agent, node: node.id }), target));
}

function acceptChatSettings(operation, values, pendingVersion) {
  if (!chatSession.owns(operation) || !hasChatTarget(operation)) return;
  chatState.applySettings(operation.key, values, pendingVersion);
  if (chatSession.isCurrent(operation)) refreshChatStatus(true);
}

function finishChatOperation(operation) {
  if (!chatSession.finish(operation)) return;
  paintComposer();
  paintOutgoing();
  reportExecutorView(chatSession.view);
}

function chatTarget(item = active) {
  return { node: item.node, agent: item.id, pane: item.pane.key, thread: item.thread || null };
}

function chatQuery(target, kind) {
  const { thread, ...query } = target;
  return { ...query, ...(thread ? { thread } : {}), ...(kind ? { kind } : {}) };
}

function questionAttemptKey(target) {
  return 'workbench-agy-question:' + JSON.stringify([target.node, target.agent, target.thread, target.pane]);
}

function saveQuestionAttempt(target, attempt) {
  try {
    const key = questionAttemptKey(target);
    if (attempt) sessionStorage.setItem(key, JSON.stringify(attempt));
    else sessionStorage.removeItem(key);
  } catch {}
}

function recordedQuestionAttempt(query) {
  try {
    const value = JSON.parse(sessionStorage.getItem(questionAttemptKey(query)));
    if (/^[0-9a-f]{64}$/u.test(value?.id || '') && /^[0-9a-f]{64}$/u.test(value?.receipt || '')) return value;
  } catch {}
}

function reconcileQuestionResult(target, query, page) {
  const attempt = page.questionAttempt || target.questionLocalAttempt || recordedQuestionAttempt(query);
  if (!attempt) return;
  if (attempt.receipt && page.questionReceipt?.id === attempt.id && page.questionReceipt.digest === attempt.receipt) {
    target.questionNotice = 'agyQuestionConfirmed';
    target.questionMayStillBeActive = false;
    target.answeredQuestion = attempt.id;
    target.questionLocalAttempt = null;
    saveQuestionAttempt(query, null);
    return;
  }
  if (page.question && page.question.id !== attempt.id) {
    target.questionNotice = null;
    target.questionMayStillBeActive = false;
    target.questionLocalAttempt = null;
    saveQuestionAttempt(query, null);
    return;
  }
  target.questionNotice = 'agyQuestionUnconfirmed';
  target.questionMayStillBeActive = !page.questionReceipt && Boolean(page.questionAttempt || page.question?.id === attempt.id);
  return attempt.id;
}

async function answerChatQuestion(question, answer, revision, receipt) {
  const view = chatSession.view;
  const matches = () => view?.transcript.question?.id === question && view.transcript.question.revision === revision;
  if (!canWrite() || disconnected || !matches()) throw new Error(t('chatSendTargetChanged'));
  const operation = chatSession.begin(view);
  if (!operation) throw new Error(t('chatSendTargetChanged'));
  const { transcript } = view;
  transcript.questionReadVersion = (transcript.questionReadVersion || 0) + 1;
  transcript.questionAnswering = true;
  let refresh = false;
  let attempted = false;
  try {
    paintComposer();
    const release = rightPanel.releaseInput(operation.target);
    if (release && !await release) throw new Error(t('chatTerminalReleaseUnconfirmed'));
    if (!chatSession.isCurrent(operation) || !matches()) throw new Error(t('chatSendTargetChanged'));
    if (receipt) {
      transcript.questionLocalAttempt = { id: question, receipt };
      saveQuestionAttempt(operation.target, transcript.questionLocalAttempt);
      attempted = true;
    }
    const reply = await api('/api/chat-question', 'POST', { ...operation.target, question,
      ...(revision ? { revision, action: answer } : { answers: answer }) });
    if (chatSession.isCurrent(operation)) {
      transcript.question = revision ? reply.question : null;
      if (reply.review && transcript.question) transcript.question.review = reply.review;
      if (attempted) reconcileQuestionResult(transcript, operation.target, { questionReceipt: reply.receipt });
      if (!revision && !transcript.question) transcript.answeredQuestion = question;
      refresh = true;
    }
  } catch (error) {
    const unconfirmed = attempted && (error.code === 'agy_question_unconfirmed' || !error.status || error.status >= 500);
    if (attempted && !unconfirmed) {
      transcript.questionLocalAttempt = null;
      saveQuestionAttempt(operation.target, null);
    }
    if (unconfirmed && chatSession.isCurrent(operation)) {
      transcript.question = null;
      transcript.questionNotice = 'agyQuestionUnconfirmed';
      transcript.questionMayStillBeActive = true;
    }
    refresh = unconfirmed || ['trae_question_changed', 'agy_question_changed'].includes(error.code);
    throw error;
  } finally {
    transcript.questionAnswering = false;
    transcript.questionReadVersion++;
    finishChatOperation(operation);
    if (refresh && transcript === chatSession.transcript) {
      void Promise.resolve(transcript.loading).then(() => {
        if (transcript === chatSession.transcript) loadHistory();
      });
    }
  }
}

function suggestionToken() {
  if (composingPrompt || disconnected || !chatSession.view || !active?.chat || !executorViewReady()
      || chatState.draftQuote(chatSession.view.key)
      || chatInput.selectionStart !== chatInput.selectionEnd) return null;
  const end = chatInput.selectionStart;
  if (suggestionPreview?.value === chatInput.value && suggestionPreview.end === end) {
    return { ...suggestionPreview.token, end };
  }
  const before = chatInput.value.slice(0, end);
  const command = /^\/([a-z0-9-]*)$/i.exec(before);
  const skill = /(?:^|\s)\$([a-z][a-z0-9._:/-]*)?$/i.exec(before);
  const features = activeFeatures();
  if (!(command && features.commands || skill && features.skills)) return null;
  const prefix = (command || skill)[1] || '';
  return { kind: command ? 'commands' : 'skills', prefix, start: end - prefix.length - 1, end };
}

function hideSuggestions() {
  byId('chat-suggestions').hidden = true;
  chatInput.removeAttribute('aria-activedescendant');
  suggestionItems = [];
  suggestionIndex = 0;
  suggestionPreview = undefined;
}

function chooseSuggestion(item, preview = false) {
  const token = suggestionToken();
  if (!token) return;
  const prefix = token.kind === 'commands' ? '/' : '$';
  const previous = suggestionPreview?.value === chatInput.value && suggestionPreview.end === token.end
    ? suggestionPreview : { token, original: chatInput.value.slice(token.start, token.end) };
  chatInput.setRangeText(prefix + item.name + ' ', token.start, token.end, 'end');
  chatState.saveDraft(conversationKey(), chatInput.value);
  if (preview) {
    suggestionPreview = { ...previous, value: chatInput.value, end: chatInput.selectionStart };
  } else hideSuggestions();
  paintComposer();
  if (!preview) chatInput.focus({ preventScroll: true });
}

function suggestionCacheKey(view, kind) {
  return JSON.stringify([view.target, kind]);
}

function updateSuggestions() {
  const token = suggestionToken();
  if (!token) { hideSuggestions(); return; }
  const list = byId('chat-suggestions');
  const view = chatSession.view;
  const key = suggestionCacheKey(view, token.kind);
  const data = suggestionCache.request(key, async () => {
    const { target } = view;
    const result = await (token.kind === 'commands' ? api('/api/chat-commands', 'POST', target)
      : api(pathWith('/api/chat-capabilities', chatQuery(target, token.kind))));
    return result.suggestions;
  }, () => {
    const current = chatSession.view;
    if (current && document.activeElement === chatInput && suggestionCacheKey(current, token.kind) === key
        && suggestionToken()?.kind === token.kind) updateSuggestions();
  });
  const query = token.prefix.toLowerCase();
  suggestionItems = (data.options || []).filter(({ name, label }) =>
    !query || name.toLowerCase().includes(query) || label.toLowerCase().includes(query));
  suggestionIndex = Math.min(suggestionIndex, Math.max(0, suggestionItems.length - 1));
  list.hidden = false;
  if (!suggestionItems.length) {
    chatInput.removeAttribute('aria-activedescendant');
    list.replaceChildren(make('p', 'sheet-note', data.error || t(data.job ? 'loadingSuggestions' : 'noSuggestions')));
    return;
  }
  list.replaceChildren(...suggestionItems.map((item, index) => {
    const row = choice(token.kind === 'skills' ? '$' + item.name : item.label, item.description, () => chooseSuggestion(item));
    row.id = 'suggestion-' + index;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(index === suggestionIndex));
    row.tabIndex = -1;
    row.addEventListener('pointerdown', (event) => event.preventDefault());
    return row;
  }));
  chatInput.setAttribute('aria-activedescendant', 'suggestion-' + suggestionIndex);
}

async function runSlash(text, view) {
  const { key } = view;
  const draftVersion = chatState.draftVersion(key);
  const command = text.trim();
  const editDraft = (value = '') => {
    if (chatInput.value !== text) return;
    chatInput.value = value;
    chatState.saveDraft(key, value);
    paintComposer();
  };
  hideSuggestions();
  if (command === '/skills') {
    editDraft('$');
    chatInput.focus({ preventScroll: true });
    updateSuggestions();
    return;
  }
  if (command === '/model' || command === '/permissions') {
    editDraft();
    if (command === '/model') showChatSettings();
    else showPermissionSettings();
    return;
  }

  const operation = chatSession.begin(view);
  if (!operation) return;
  paintComposer();
  try {
    await suggestionCache.get(suggestionCacheKey(view, 'commands'))?.job;
    if (!chatSession.isCurrent(operation)) return;
    const { output, queued, terminalDialog, terminalDialogVersion } = await api('/api/chat-command', 'POST', { ...operation.target, text: command });
    if (!chatSession.owns(operation)) return;
    const current = chatSession.isCurrent(operation);
    if ((current || hasChatTarget(operation)) && chatState.draftVersion(operation.key) === draftVersion
        && chatState.draft(operation.key) === text) {
      chatState.saveDraft(operation.key, '');
      if (current && chatInput.value === text) chatInput.value = '';
    }
    if (!current) return;
    view.commandResult = { interactive: false, expectedGoal: /^\/goal\s+(.+)$/iu.exec(command)?.[1] };
    // Older paired nodes can return a foreground picker mixed with transcript.
    const unreadableLegacyGoal = !terminalDialog && terminalDialogVersion !== 1 && !queued && /^\/goal\s+\S/iu.test(command);
    byId('command-result-text').textContent = unreadableLegacyGoal
      ? t('agentCodexDialogUnavailable') : output || t(queued ? 'commandQueued' : 'commandSent');
    byId('command-result').hidden = false;
    if (terminalDialog) paintCommandDialog(view, terminalDialog);
    else if (unreadableLegacyGoal) view.commandResult.interactive = true;
    refresh(true);
    if (/^\/(?:model|reasoning|permissions|fast|ultrafast|goal)\b/i.test(command)) refreshChatStatus(true);
  } catch (error) {
    if (chatSession.isCurrent(operation)) toast(error.message);
  } finally {
    finishChatOperation(operation);
  }
}

const permissionLabels = {
  ':workspace': 'workspacePermission', ':read-only': 'readOnlyPermission', ':danger-full-access': 'fullAccessPermission',
  ':approve-for-me': 'permission_approveForMe',
  'mode:ask': 'workspacePermission', 'mode:approve': 'permission_approveForMe', 'mode:yolo': 'permission_yolo',
};
const permissionModeLabels = {
  yolo: 'permission_yolo', fullAccess: 'fullAccessPermission', approveForMe: 'permission_approveForMe',
  askForApproval: 'workspacePermission', readOnly: 'readOnlyPermission', noApprovals: 'permission_noApprovals',
};
const permissionShortLabels = { approveForMe: 'permission_autoShort', askForApproval: 'permission_askShort' };

function permissionProfileLabel(id, labelKey) {
  if (labelKey) return t(labelKey);
  return Object.hasOwn(permissionLabels, id) ? t(permissionLabels[id]) : id;
}

function activePermissionLabel({ id, mode, label, labelKey }) {
  if (labelKey) return t(labelKey);
  if (Object.hasOwn(permissionModeLabels, mode)) return t(permissionModeLabels[mode]);
  return label || (id ? permissionProfileLabel(id) : t('permissionStatusUnavailable'));
}

async function showPermissionSettings() {
  const control = byId('chat-permission');
  const view = chatSession.view;
  if (control.hidden || control.disabled || !view) return;
  const { key, target } = view;
  const loading = make('p', 'sheet-note', t('loadingPermissions'));
  anchoredSheet(control, t('permission'), loading);
  settingsEditor = { form: loading };
  try {
    const { profiles } = await api(pathWith('/api/chat-capabilities', chatQuery(target, 'permissions')));
    if (!currentSettingsForm(view, loading)) return;
    const options = profiles.map(({ id, label, labelKey }) => ({ value: id, label: label || permissionProfileLabel(id, labelKey) }));
    if (!options.length) { loading.textContent = t('noPermissions'); return; }
    const form = make('form', 'workspace-form');
    const picker = make('button', 'picker-button');
    const description = make('p', 'sheet-note');
    const submit = make('button', 'primary', t('applyChatSettings'));
    const terminal = button(t('respondInTerminal'), 'secondary', openActiveTerminal);
    const error = make('p', 'message-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    submit.type = 'submit';
    let applying = false;
    const update = () => {
      const yolo = picker.value === 'mode:yolo';
      const profile = profiles.find(({ id }) => id === picker.value);
      const blocked = active?.state === 'blocked';
      const queued = !settingsReady();
      description.textContent = [
        yolo ? t('yoloScope') : profile?.descriptionKey ? t(profile.descriptionKey) : profile?.description,
        queued && t(blocked ? 'permissionAfterBlock' : 'settingsNextTurn'),
      ].filter(Boolean).join(' ');
      description.hidden = !description.textContent;
      terminal.hidden = !blocked;
      terminal.disabled = disconnected;
      submit.textContent = t(queued ? 'queuePermissionChange' : yolo ? 'applyYolo' : 'applyChatSettings');
      submit.disabled = applying || !picker.value || disconnected || !currentSettingsForm(view, form);
    };
    const knownSettings = chatState.settings(key);
    const currentChoice = profiles.find(({ mode }) => mode && mode === knownSettings.permission?.mode)?.id;
    setPicker(picker, t('permission'), options,
      knownSettings.pending?.permission || currentChoice || knownSettings.permission?.id, update, { selectFirst: false });
    form.append(picker, description, error, sheetActions(terminal, submit));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (submit.disabled || !currentSettingsForm(view, form) || !executorViewReady(view)) return;
      const permission = picker.value;
      if (!settingsReady()) {
        chatState.queueSettings(key, { permission, permissionLabelKey: profiles.find(({ id }) => id === permission)?.labelKey });
        closeSheet();
        paintComposer();
        return;
      }
      const operation = chatSession.begin(view);
      if (!operation) return;
      const { pendingVersion } = chatState.settings(key);
      applying = true;
      picker.disabled = submit.disabled = true;
      error.hidden = true;
      paintComposer();
      try {
        await api('/api/chat-permission', 'POST', { ...operation.target, permission });
        acceptChatSettings(operation, { permission }, pendingVersion);
        if (currentSettingsForm(view, form)) closeSheet();
      } catch (failure) {
        if (currentSettingsForm(view, form)) {
          error.textContent = failure.message;
          error.hidden = false;
        }
      } finally {
        applying = false;
        picker.disabled = false;
        update();
        finishChatOperation(operation);
      }
    });
    byId('sheet-body').replaceChildren(form);
    settingsEditor = { form, update };
    update();
    picker.focus();
  } catch (error) { if (currentSettingsForm(view, loading)) loading.textContent = error.message; }
}

function loadHistory(older = false) {
  const view = chatSession.view;
  if (disconnected || !view?.target.thread) return;
  const { transcript: target } = view;
  if (older && !target.before) return;
  if (target.loading) return target.loading;
  const { node, agent, thread } = view.target;
  const query = { node, agent, thread, includeSkills: '1' };
  if (older) query.before = target.before;
  else {
    const attempt = target.questionLocalAttempt || recordedQuestionAttempt(view.target);
    if (attempt) query.questionReceipt = attempt.id;
  }
  target.loading = readHistory(target, query, older);
  return target.loading;
}

async function readHistory(target, query, older) {
  if (older) byId('history-progress').hidden = false;
  const questionReadVersion = target.questionReadVersion;
  let pageLoaded = false;
  try {
    const current = () => target === chatSession.transcript;
    const snapshot = await api(pathWith('/api/history', query));
    if (!current()) return;
    target.replay ??= new HistoryReplay();
    const page = older ? snapshot : await target.replay.recover(snapshot,
      (before) => api(pathWith('/api/history', { ...query, before })), current);
    if (!page || !current()) return;
    const { before } = page;
    if (page.gapBefore) target.before = page.gapBefore;
    const recentBefore = Number.isSafeInteger(before) && before > 0 ? before : null;
    const firstMessageTime = page.messages[0]?.time;
    const recentChanged = !older && (!target.loaded || recentBefore !== target.recentBefore
      || firstMessageTime !== target.firstMessageTime);
    const messages = page.messages.map(normalizeHistoryMessage);
    const stopped = new Set(page.stopped);
    const timings = new Map((page.turnTimings || []).map((timing) => [timing.id, timing]));
    for (const id of stopped) if (!timings.has(id)) timings.set(id, { id });
    for (const timing of timings.values()) messages.push({ ...timing, role: stopped.has(timing.id) ? 'stopped' : 'completed' });
    if (!older) {
      target.recentBefore = recentBefore;
      target.firstMessageTime = firstMessageTime;
      let changed = false;
      if (!target.questionAnswering && target.questionReadVersion === questionReadVersion) {
        const previousNotice = target.questionNotice;
        const previousActive = target.questionMayStillBeActive;
        const watching = reconcileQuestionResult(target, chatSession.view.target, page);
        const question = page.question && page.question.id !== target.answeredQuestion && page.question.id !== watching ? page.question : null;
        changed = target.question?.id !== question?.id || target.question?.revision !== question?.revision
          || previousNotice !== target.questionNotice || previousActive !== target.questionMayStillBeActive;
        if (!changed && question && target.question?.review) question.review = target.question.review;
        if (question) target.questionNotice = null;
        target.question = question;
      }
      if (observeChatTurn(target, page.turn) || changed) paintComposer();
    }
    const previous = target.loaded;
    if (!previous) target.before = before;
    if (older) target.before = Number.isSafeInteger(before) && before > 0 && before < target.before ? before : null;
    target.loaded = true;
    const added = messages.filter(({ id }) => !target.rows.has(id)).sort((left, right) => left.id - right.id);
    let foldVisibilityChanged = false;
    for (const message of messages) {
      const { id, role, thought, thoughtText, tools } = message;
      const element = target.elements.get(id);
      const previousRow = target.rows.get(id);
      if (element && role === 'assistant' && previousRow && previousRow.text !== message.text && !target.workbench.has(id)) {
        const body = element.querySelector(':scope > .message-content');
        if (body) {
          body.replaceWith(messageContent(message.text, false));
          target.folds.delete(id);
          previousRow.text = message.text;
          foldVisibilityChanged = true;
        }
      }
      if (element && role === 'assistant' && previousRow && (previousRow.thought !== thought || previousRow.thoughtText !== thoughtText)) {
        paintMessageThought(element, message, element.querySelector(':scope > .message-content'), t);
        previousRow.thought = thought;
        previousRow.thoughtText = thoughtText;
      }
      if (element && applyMessageFilter(element, message) && element.matches('article.message')) foldVisibilityChanged = true;
      if (element && previousRow && (tools?.length || previousRow.tools?.length)
          && !target.workbench.has(id) && (role === 'assistant' || role === 'user')) {
        previousRow.tools = tools;
        paintMessageTools(element, tools, t, language, toolDetails, query);
      }
    }
    for (const message of added) {
      target.rows.set(message.id, message);
      if (Number.isSafeInteger(message.id)) target.latest = Math.max(target.latest, message.id);
      if (message.role === 'user' && (!target.lastUser || message.id > target.lastUser.id)) target.lastUser = message;
    }
    const deliveriesChanged = (added.length || !previous) && renderHistory(target, added, older);
    if (!added.length && previous) {
      syncTurnTimings(target);
      if (foldVisibilityChanged) syncMessageFolds(target);
    }
    if (recentChanged || deliveriesChanged || added.some(({ role }) => role === 'user')) paintOutgoing();
    if (!older) target.replay.commit(query.thread, page);
    pageLoaded = true;
  } catch (error) {
    if (target !== chatSession.transcript || !signedIn) return;
    if (!target.loaded) byId('messages').replaceChildren(make('div', 'empty', error.status === 404 ? t('noReadableHistory') : error.message));
  } finally {
    target.loading = null;
    if (target === chatSession.transcript) {
      byId('history-progress').hidden = true;
      paintMessageNavigation();
      if (pageLoaded) requestAnimationFrame(() => {
        if (target === chatSession.transcript) loadEarlierAtTop();
      });
    }
  }
  return pageLoaded;
}

function loadEarlierAtTop() {
  const scroller = byId('history');
  if (route === 'agents' && scroller.clientHeight && scroller.scrollTop < 60) loadHistory(true);
}

function previousUserMessage(scroller) {
  const top = scroller.getBoundingClientRect().top + scroller.clientTop;
  const rows = [...byId('messages').querySelectorAll('.message.human:not([hidden])')];
  return rows.findLast((row) => row.getBoundingClientRect().bottom <= top);
}

function paintMessageNavigation() {
  const target = chatSession.transcript;
  const scroller = byId('history');
  const previous = byId('previous-message');
  const available = route === 'agents' && supportsChat() && target?.loaded
    && target.key === conversationKey() && !target.selected && scroller.clientHeight;
  byId('chat-to-bottom').hidden = !available;
  previous.hidden = !available || hiddenMessageTypes.has('user') || (!target.before && (scroller.scrollHeight <= scroller.clientHeight
    || (!target.jumping && !previousUserMessage(scroller))));
  previous.disabled = Boolean(target?.jumping);
}

async function jumpToPreviousMessage() {
  const previous = byId('previous-message');
  if (previous.disabled || previous.hidden) return;
  const target = chatSession.transcript;
  const scroller = byId('history');
  target.jumping = true;
  paintMessageNavigation();
  try {
    let row = previousUserMessage(scroller);
    while (!row && target.before) {
      if (!await loadHistory(true) || target !== chatSession.transcript || target.selected
          || route !== 'agents' || !scroller.clientHeight) return;
      row = previousUserMessage(scroller);
    }
    if (row) {
      scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop - 8;
      chatScroll.positionChanged();
      if (document.documentElement.dataset.motion !== 'reduce') {
        row.animate([{ backgroundColor: 'var(--active)' }, { backgroundColor: 'transparent' }], 700);
      }
    }
  } finally {
    target.jumping = false;
    if (target === chatSession.transcript) {
      paintMessageNavigation();
      if (previous.hidden && document.activeElement === previous) scroller.focus({ preventScroll: true });
    }
  }
}

function directionStateName(state, blockedReason, count) {
  if (state === 'background' && count > 0) return t(count === 1 ? 'backgroundTask' : 'backgroundTasks', { count });
  if (state === 'blocked' && blockedReason === 'hook_review') return t('blockedHookReview');
  if (state === 'blocked' && blockedReason === 'agy_terminal_approval') return t('agyApprovalWaiting');
  return Object.hasOwn(stateNames, state) ? stateNames[state] : stateNames.unknown;
}

function readableMessages(rows) {
  return rows.map((row) => {
    const workbench = chatSession.transcript?.workbench.get(row.id);
    if (workbench) {
      const { label, fromLabel } = workbenchNoticeStyle(workbench);
      const heading = workbench.author ? [fromLabel || label, workbench.author].join(' ') : label;
      return [heading, !workbench.headerLength && workbench.title, workbench.runId,
        workbenchNoticeText(workbench, row.text)].filter(Boolean).join('\n');
    }
    return row.quote
      ? [quoteLabel(row.quote), row.quote.excerpt.split('\n').map((line) => '> ' + line).join('\n'), row.text]
        .filter(Boolean).join('\n\n')
      : row.text;
  }).join('\n\n');
}

async function copyMessages(rows) {
  if (!rows.length) return;
  const selected = chatSession.transcript?.selected;
  try {
    await navigator.clipboard.writeText(readableMessages(rows));
  } catch {
    toast(t('copyFailed'));
    return;
  }
  if (selected && chatSession.transcript?.selected === selected && selected.size === rows.length
      && rows.every(({ id }) => selected.has(id))) exitMessageSelection();
  toast(t('messagesCopied', { count: rows.length }));
}

function selectedMessages() {
  if (!chatSession.transcript?.selected) return [];
  return [...chatSession.transcript.selected].sort((a, b) => a - b).map((id) => chatSession.transcript.rows.get(id));
}

async function shareMessages() {
  const rows = selectedMessages();
  if (!rows.length || typeof navigator.share !== 'function') return;
  try {
    await navigator.share({ text: readableMessages(rows) });
  } catch (error) {
    if (error.name !== 'AbortError') toast(t('shareFailed'));
  }
}

function clearMessageSelection() {
  if (!chatSession.transcript?.selected) return false;
  chatSession.transcript.selected = null;
  for (const pick of byId('messages').querySelectorAll('.message-pick:checked')) {
    pick.checked = false;
    pick.closest('.message').classList.remove('picked');
  }
  paintMessageSelection();
  return true;
}

function exitMessageSelection() {
  if (route !== 'agents' || !chatSession.transcript) return false;
  const state = currentHistoryView();
  const selectionEntry = state?.messageSelection === chatSession.transcript.key;
  const cleared = clearMessageSelection();
  if (cleared && selectionEntry) history.go(state.panelDismissed ? -2 : -1);
  return cleared || selectionEntry;
}

function messageClock(time, exact = false) {
  if (typeof time !== 'string' && !Number.isFinite(time)) return null;
  const date = new Date(time);
  if (!Number.isFinite(date.getTime())) return null;
  const detailed = messageTimeExact.format(date);
  const formatter = date.toDateString() === new Date().toDateString() ? messageTime : kanbanTime;
  const clock = make('time', exact ? 'sheet-note message-menu-time' : 'message-time', exact ? detailed : formatter.format(date));
  clock.dateTime = date.toISOString();
  if (!exact) clock.dataset.tooltip = detailed;
  return clock;
}

function elapsedLabel(durationMs) {
  if (!Number.isSafeInteger(durationMs) || durationMs < 0) return '';
  if (durationMs < 1000) return t('turnUnderSecond');
  let seconds = Math.floor(durationMs / 1000);
  const units = [];
  for (const [size, formatter] of durationUnits) {
    const amount = Math.floor(seconds / size);
    if (amount) units.push(formatter.format(amount));
    seconds %= size;
  }
  return units.join(' ');
}

function showMessageText(text) {
  const content = make('article', 'message-content message-text-selection');
  const template = make('template');
  template.innerHTML = selectionMarkdown.render(text);
  // Keep the rendered text, including link labels, without loading attachments.
  for (const image of template.content.querySelectorAll('img')) image.replaceWith(image.alt);
  for (const link of template.content.querySelectorAll('a')) link.removeAttribute('href');
  content.append(template.content);
  showSheet(t('selectMessageText'), [make('p', 'sheet-note', t('selectMessageTextHint')), content], { adaptive: true });
}

function messageMenu(event, region, { select, reply, copy, selectText, time }) {
  if (chatSession.transcript?.selected || window.getSelection()?.toString()) return false;
  event.preventDefault();
  const actions = [];
  const clock = messageClock(time, true);
  if (clock) actions.push(clock);
  if (reply && canWrite()) {
    const quote = choice(t('replyWithQuote'), '', () => {
      closeSheet();
      reply();
    });
    quote.prepend(glyph('reply'));
    actions.push(quote);
  }
  if (copy) {
    const copyAction = choice(t('copyMessage'), '', () => {
      closeSheet();
      copy();
    });
    copyAction.prepend(glyph('copy'));
    actions.push(copyAction);
  }
  if (selectText && (event.pointerType === 'touch' || event.pointerType === 'pen')) {
    const textSelection = choice(t('selectMessageText'), '', () => {
      closeSheet();
      selectText();
    });
    textSelection.prepend(glyph('select-text'));
    actions.push(textSelection);
  }
  const selection = choice(t('selectMessages'), '', () => {
    closeSheet();
    select();
  });
  selection.prepend(glyph('select'));
  actions.push(selection);
  openContextMenu(event, region, (anchor) => {
    actionSheet(t('messageActions'), actions, anchor);
  });
  return true;
}

function bindChatPress(region, actions = {}) {
  const openMenu = (event) => {
    if (event.target.closest('.message-fold-toggle, .message-thought > summary, .chat-client-link')) return false;
    if (!chatSession.transcript?.selected && linkActions.open(event)) return true;
    return Boolean(actions.select && messageMenu(event, region, actions));
  };
  onHold(region, openMenu, openMenu);
}

function updateRightPanelHistory(visible) {
  const { panelOpen, messageSelection } = currentHistoryView() || {};
  if (visible) {
    if (!panelOpen) pushWorkspaceLayer({ panelOpen: true });
  } else if (panelOpen && messageSelection) {
    writeHistoryView('replaceState', { ...currentHistoryView(), panelOpen: false, panelDismissed: true });
  } else if (panelOpen) history.back();
}

function paintDetailBack() {
  const saved = currentHistoryView();
  const label = chatSession.transcript?.selected ? t('cancelMessageSelection')
    : saved?.backAgent ? t('backToAgent', { agent: saved.backAgent })
      : saved?.detailBack ? t('backToPreviousDetail') : '';
  workspaceDetail.navigation(label || t('closeDetails'), label ? 'back' : 'close');
}

function paintMessageSelection() {
  const count = chatSession.transcript?.selected?.size || 0;
  const selecting = Boolean(chatSession.transcript?.selected);
  const activity = chatActivityContext();
  chatQueue.setTarget(activity.queue ? activity.target : null, activity.queue);
  paintChatActivity(activity);
  paintChatHeaderActions();
  byId('chat-actions').hidden = !selecting || route !== 'agents' || !supportsChat()
    || chatSession.transcript?.key !== conversationKey() || !chatSession.transcript.rows.size;
  paintDetailBack();
  byId('messages').classList.toggle('selecting', selecting);
  byId('copy-selection').hidden = !selecting;
  byId('copy-selection').disabled = !count;
  byId('share-selection').hidden = !selecting || typeof navigator.share !== 'function';
  byId('share-selection').disabled = !count;
  const copyLabel = t('copySelectedMessages', { count });
  byId('copy-selection').setAttribute('aria-label', copyLabel);
  byId('copy-selection').dataset.tooltip = copyLabel;
  byId('selection-count').textContent = String(count);
  paintMessageNavigation();
}

function paintChatHeaderActions() {
  const showActions = !chatSession.transcript?.selected && route === 'agents' && Boolean(active?.pane);
  const terminal = !chatSession.transcript?.selected && route === 'agents' && active?.chat && !active.exited;
  const focused = document.activeElement;
  if (chatHeaderTerminal.hidden === Boolean(terminal) && mainSheet.isMenu && mainSheet.invoker === chatMenu) closeSheet();
  chatHeaderTerminal.hidden = !terminal;
  chatHeaderTerminal.disabled = disconnected || !active?.pane?.key
    || machines.find(({ id }) => id === active?.node)?.state !== 'online';
  const filterAvailable = Boolean(active?.thread && supportsChat());
  chatMenu.hidden = !showActions;
  if ((!showActions || !filterAvailable) && messageFilterSheet.invoker === chatMenu) messageFilterSheet.close();
  updateMessageFilterButton();
  if (focused === chatHeaderTerminal && !chatMenu.hidden && !terminal) chatMenu.focus({ preventScroll: true });
  if (focused === chatMenu && terminal && chatMenu.hidden) chatHeaderTerminal.focus({ preventScroll: true });
}

function chatActivityContext() {
  const available = signedIn && route === 'agents' && active?.pane?.key && (opened || !mobile.matches)
    && !chatSession.transcript?.selected && (!accessNodes || accessNodes.has(active.node));
  const confirmations = Boolean(available && active.confirmationThread);
  const machine = available && machines.find(({ id }) => id === active.node);
  const queue = available && activeFeatures().queue && active.thread ? (active.kind || 'codex') : null;
  const tasks = Boolean(available && supportsChat() && (localAccess || sharedDirections));
  const owner = Boolean(available && agentRole(active) === AgentRole.Owner);
  const blocked = machine?.state === 'online' && machine.snapshotAvailable !== false
    ? blockedDirectionExecutors(machine, active) : [];
  const target = confirmations || queue || tasks || blocked.length ? chatTarget() : null;
  return { confirmations, queue, tasks, owner, blocked, target,
    key: target && JSON.stringify([target, active.confirmationThread, queue, tasks, owner]) };
}

function paintChatActivity({ confirmations, queue, tasks, owner, blocked, target, key } = chatActivityContext()) {
  chatTasksTrigger.hidden = !(target && tasks);
  chatTasksTrigger.disabled = disconnected;
  const board = confirmations && confirmationBoards.get(JSON.stringify([target, active.confirmationThread]));
  const pending = confirmations ? active.confirmationCount || 0 : 0;
  const queued = queue ? chatQueue.count || 0 : 0;
  const unsent = queue ? chatQueue.unsentCount : 0;
  const count = pending + queued + blocked.length + unsent;
  const label = count ? t('chatActivityCount', { count }) : t('chatActivity');
  chatActivityTrigger.hidden = !target;
  chatActivityTrigger.disabled = disconnected;
  chatActivityTrigger.setAttribute('aria-label', label);
  chatActivityTrigger.dataset.tooltip = label;
  chatActivityTrigger.querySelector('span').textContent = count || '';
  chatActivityTrigger.toggleAttribute('data-pending', pending > 0 || blocked.length > 0);
  chatActivityTrigger.toggleAttribute('data-queued', queued > 0);

  if (!openChatActivity) return;
  if (openChatActivity.key !== key || !openChatActivity.panel.isConnected) {
    if (mainSheet.isOpen && [chatActivityTrigger, chatTasksTrigger].includes(mainSheet.invoker)) mainSheet.close();
    closeChatActivity();
    return;
  }
  if (openChatActivity.unsentBadge) chatQueue.unsent.parentElement.hidden = !unsent;
  for (const [badge, total] of [[openChatActivity.unsentBadge, unsent], [openChatActivity.confirmationBadge, board?.pendingCount ?? pending],
    [openChatActivity.queueBadge, queued]]) {
    if (!badge) continue;
    badge.textContent = total || '';
    badge.hidden = !total;
  }
  if (openChatActivity.blockedList) paintBlockedExecutors(openChatActivity, blocked, target);
}

function paintBlockedExecutors(activity, members, target) {
  const { blockedList, blockedBadge } = activity;
  blockedList.parentElement.hidden = !members.length;
  blockedBadge.textContent = members.length || '';
  const fingerprint = JSON.stringify(members.map(({ pane, title, repeatedTitle, agent }) =>
    [pane.key, title, repeatedTitle, agent.blockedReason]));
  if (activity.blockedFingerprint === fingerprint) return;
  activity.blockedFingerprint = fingerprint;
  blockedList.replaceChildren(...members.map(({ title, pane, role, agent, repeatedTitle }) => {
    const label = [agent?.manualTitle || agentRoleTitle(t, title, role), repeatedTitle && pane.pane].filter(Boolean).join(' · ');
    const row = choice(label, directionStateName(agent.state, agent.blockedReason, agent.backgroundTasks), () => {
      const { blocked } = chatActivityContext();
      const latest = blocked.find((member) => member.pane.key === pane.key);
      if (!latest) return;
      closeSheet();
      openPaneTerminal(target.node, latest.pane, { takeInput: true, title: latest.title, trigger: chatActivityTrigger });
    });
    row.append(glyph('terminal'));
    return row;
  }));
}

function confirmationRequester(machine, thread) {
  return machine?.agents?.find((item) => item.confirmationThread === thread && !item.exited && !item.stale);
}

function clearConfirmationContext(keep) {
  if (visibleConfirmationContext && visibleConfirmationContext.context !== keep) {
    visibleConfirmationContext.card.remove();
    visibleConfirmationContext = undefined;
  }
}

function confirmationTask(machine, requester, item) {
  if (!localAccess || !machine) return null;
  if (Number.isSafeInteger(item.taskId) && item.taskId > 0) {
    return machine.id === 'local' || item.sharedTask === true ? { id: item.taskId } : null;
  }
  if (machine.id !== 'local') return null;
  // Older requests named their task in the title. Verify the assignment before opening it.
  const id = Number(/^(?:Task\s+)?#([1-9]\d{0,15})(?:\s|$)/i.exec(item.title)?.[1]);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const direction = confirmationRequester(machine, requester.thread)?.direction;
  return { id, legacyRequester: { node: machine.id, thread: requester.thread, direction } };
}

function confirmationTaskButton(task, returnConfirmationId) {
  if (!task) return null;
  const control = button(t('kanbanOpenTask', { id: task.id }), 'plain confirmation-task-link', async () => {
    const revision = viewRevision;
    let initialTask;
    if (task.legacyRequester) {
      const { node, thread, direction } = task.legacyRequester;
      control.disabled = true;
      try {
        initialTask = await api('/api/kanban/' + task.id);
        const { assignee } = initialTask;
        if (assignee?.thread !== thread || (assignee.node ?? 'local') !== node) initialTask = null;
      } catch (error) {
        if (revision === viewRevision && control.isConnected) toast(error.status === 404 ? t('confirmationTaskUnavailable') : error.message);
        return;
      } finally { control.disabled = false; }
      if (revision !== viewRevision || !control.getClientRects().length) return;
      if (!initialTask) { toast(t('confirmationTaskUnavailable')); return; }
    }
    if (returnConfirmationId) mainSheet.close();
    showKanbanTask({ id: task.id, title: initialTask?.title || t('kanbanNotice', { id: task.id }) },
      returnConfirmationId ? null : control, { initialTask, returnConfirmationId, reuse: !returnConfirmationId });
  });
  control.prepend(glyph('kanban'));
  control.setAttribute('aria-haspopup', 'dialog');
  return control;
}

function showConfirmationRequest(context, message) {
  clearConfirmationContext();
  const card = systemMessageCard(make('aside', 'confirmation-context-card workbench-message'), 'attention');
  card.tabIndex = -1;
  const title = make('h3', 'confirmation-context-title', context.title);
  title.id = 'confirmation-context-title';
  card.setAttribute('aria-labelledby', title.id);
  const label = make('div', 'message-meta');
  label.append(glyph('select'), make('span', '', t('confirmationOriginalRequest')));
  card.append(label, title);
  if (Number.isSafeInteger(context.createdAt) && context.createdAt > 0) {
    const date = new Date(context.createdAt);
    if (Number.isFinite(date.valueOf())) {
      const time = make('time', 'confirmation-created', t('confirmationRequestedAt', { time: kanbanTime.format(date) }));
      time.dateTime = date.toISOString();
      card.append(time);
    }
  }
  card.append(make('p', 'confirmation-message', context.message));
  const task = confirmationTaskButton(context.task);
  if (task) card.append(task);
  if (message) message.prepend(card);
  else byId('history').insertBefore(card, byId('messages'));
  visibleConfirmationContext = { context, card };
  return card;
}

function openConfirmationContext(machine, requester, item, origin) {
  const agent = confirmationRequester(machine, requester.thread);
  if (!agent?.thread || !supportsChat(agent)) { toast(t('confirmationAgentUnavailable')); return; }
  const returnUrl = route === 'kanban' ? location.href : null;
  closeSheet();
  if (returnUrl) history.replaceState(history.state, '', returnUrl);
  const current = currentHistoryView();
  writeHistoryView('replaceState', { ...current, ...historyView(Boolean(current?.up)),
    confirmationReturn: { ...origin, id: item.id } });
  openRecord(withMachine(agent, machine), {
    target: 'agents', node: scope === 'all' ? scope : machine.id,
    confirmationContext: { id: item.id, title: item.title, message: item.message, createdAt: item.createdAt,
      task: origin.task ? { id: origin.task.id } : confirmationTask(machine, requester, item) },
  });
}

async function jumpToConfirmationRequest(context) {
  const target = chatSession.transcript;
  const scroller = byId('history');
  if (!target) return;
  const current = () => target === chatSession.transcript && currentHistoryView()?.confirmationContext === context;
  const created = Number.isSafeInteger(context.createdAt) ? context.createdAt : null;
  target.jumping = true;
  paintMessageNavigation();
  try {
    if (!target.loaded) await loadHistory();
    while (current()) {
      const rows = [...target.rows.values()];
      let announcement;
      let announcementDelay = Infinity;
      let receiptAnchor;
      let receiptDistance = Infinity;
      let commandAnchor;
      let commandDistance = Infinity;
      for (const row of rows) {
        const delay = created === null ? Infinity : Date.parse(row.time) - created;
        if (row.role === 'assistant' && delay >= 0 && delay <= 120_000 && delay < announcementDelay
            && row.text.includes(context.id)) {
          announcement = row;
          announcementDelay = delay;
        }
        for (const tool of row.tools || []) {
          const distance = created === null ? 0 : Math.abs(tool.confirmationRequestAt - created);
          if (tool.confirmationRequests?.includes(context.id) && distance <= 120_000 && distance < receiptDistance) {
            receiptAnchor = row;
            receiptDistance = distance;
          } else if (created !== null && distance <= 15_000 && distance < commandDistance && !tool.confirmationRequests?.length
              && context.title && context.message && tool.invocation?.includes(context.title) && tool.invocation.includes(context.message)) {
            commandAnchor = row;
            commandDistance = distance;
          }
        }
      }
      const near = rows.filter(({ role, time }) => (role === 'user' || role === 'assistant') && Number.isFinite(Date.parse(time)));
      const crossed = created !== null && near.some(({ time }) => Date.parse(time) <= created - 120_000);
      if (announcement || receiptDistance <= 15_000 || !target.before || crossed || created === null) {
        let anchor = announcement || receiptAnchor || commandAnchor;
        const exact = Boolean(anchor);
        if (!anchor && created !== null) {
          const distance = (row) => Math.abs(Date.parse(row.time) - created);
          anchor = near.reduce((best, row) => !best || distance(row) < distance(best) ? row : best, undefined);
          if (anchor && distance(anchor) > 300_000) anchor = undefined;
        }
        const element = anchor && target.elements.get(anchor.id);
        const tools = exact && !announcement && element?.querySelector('.message-tools');
        if (tools) tools.open = true;
        const card = showConfirmationRequest(context, element);
        scroller.scrollTop += card.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop - 8;
        chatScroll.positionChanged();
        card.focus({ preventScroll: true });
        if (!element) toast(t('confirmationContextUnavailable'));
        else if (!exact) toast(t('confirmationContextApproximate'));
        return;
      }
      if (!await loadHistory(true)) break;
    }
    if (current()) {
      showConfirmationRequest(context).focus();
      toast(t('confirmationContextUnavailable'));
    }
  } finally {
    target.jumping = false;
    if (target === chatSession.transcript) paintMessageNavigation();
  }
}

function createConfirmationBoard(target) {
  const board = confirmationBoard({
    t, isCurrent: () => openChatActivity?.board === board && openChatActivity.current(), changed: paintChatActivity,
    formatTime: kanbanTime.format,
    canSkip: () => machines.some(({ id, confirmationSkip }) => id === target.node && confirmationSkip),
    taskAction(requester, item) {
      const machine = machines.find(({ id }) => id === target.node);
      return confirmationTaskButton(confirmationTask(machine, requester, item), item.id);
    },
    read(before, signal) {
      return api(pathWith('/api/confirmations', { ...target, ...(before && { before }) }), 'GET', null, signal);
    },
    update: canWrite() ? async (id, fields) => {
      const item = await api('/api/confirmations', 'POST', { ...target, id, ...fields });
      refresh(true);
      return item;
    } : null,
    openAgent(requester, item) {
      const machine = machines.find(({ id }) => id === target.node);
      openConfirmationContext(machine, requester, item, { activity: true });
    },
  });
  return board;
}

function chatActivitySection(panel, label, icon, content) {
  const section = make('section', 'chat-activity-section');
  const heading = make('h3', 'chat-activity-heading');
  const badge = make('span', 'chat-activity-count');
  heading.append(glyph(icon), make('span', '', t(label)), badge);
  section.append(heading, content);
  panel.append(section);
  return badge;
}

function taskPreviewText(text) {
  const content = document.createElement('template');
  content.innerHTML = markdown.render(text);
  return content.content.textContent.replace(/\s+/g, ' ').trim();
}

function closeChatActivity() {
  const activity = openChatActivity;
  if (!activity) return;
  openChatActivity = null;
  activity.board?.pause();
  activity.tasks?.pause();
  if (activity.queue) chatQueue.pause();
  activity.panel.remove();
}

function clearActivityAccess() {
  if (openChatActivity) {
    mainSheet.close();
    closeChatActivity();
  }
  activityTaskReads.clear();
  confirmationBoards.clear();
  chatQueue.reset();
}

function mountActivityTasks(activity, target, current, trigger = chatActivityTrigger, standalone = false) {
  const key = JSON.stringify(target);
  const panel = make('div', 'chat-activity-tasks');
  const badge = standalone ? make('span') : chatActivitySection(activity, 'agentTasks', 'kanban', panel);
  if (standalone) activity.append(panel);
  badge.hidden = true;
  const loading = () => panel.replaceChildren(activityStatus(t('kanbanLoading'), { loading: true }));
  loading();
  let fingerprint;
  let lastRead;
  let request;
  let failed = false;
  const options = {
    t, machineName, openAssignee: openKanbanAssignee, previewText: taskPreviewText, showState: true,
    openTask(task) {
      if (!current()) return;
      closeSheet();
      showKanbanTask(task, trigger, { scoped: true });
    },
  };
  function render(tasks) {
    const next = JSON.stringify(tasks);
    if (fingerprint === next) return;
    fingerprint = next;
    badge.textContent = tasks.length || '';
    badge.hidden = !tasks.length;
    const focusHref = panel.contains(document.activeElement)
      ? document.activeElement.closest('a')?.getAttribute('href') : null;
    panel.replaceChildren(...(tasks.length ? tasks.map((task) => kanbanCard(task, options))
      : [activityStatus(t('agentTasksEmpty'))]));
    if (focusHref) panel.querySelector('a[href="' + CSS.escape(focusHref) + '"]')?.focus({ preventScroll: true });
  }
  function showError() {
    failed = true;
    panel.replaceChildren(activityStatus(t('kanbanError'), { retry: button(t('refresh'), 'secondary', () => load(true)) }));
  }
  async function load(force = false) {
    if (!current() || request || (!force && Date.now() - lastRead < 15000)) return;
    if (force && failed) {
      failed = false;
      loading();
    }
    const read = request = new AbortController();
    lastRead = Date.now();
    try {
      const { tasks } = await api(pathWith('/api/agent-tasks', chatQuery(target)), 'GET', null, read.signal);
      if (read.signal.aborted || !current()) return;
      if (!Array.isArray(tasks)) throw new Error(t('kanbanError'));
      failed = false;
      activityTaskReads.set(key, { node: target.node, tasks });
      render(tasks);
    } catch (error) {
      if (read.signal.aborted || !current()) return;
      if (error.status === 403) {
        for (const [id, saved] of activityTaskReads) if (saved.node === target.node) activityTaskReads.delete(id);
        fingerprint = undefined;
        badge.hidden = true;
        badge.textContent = '';
      }
      if (!activityTaskReads.has(key) && !failed) showError();
    } finally {
      if (request === read) request = undefined;
    }
  }
  const cached = activityTaskReads.get(key)?.tasks;
  if (cached) render(cached);
  return {
    load,
    pause() { request?.abort(); },
  };
}

function showChatActivity(confirmationId) {
  const { confirmations, queue, tasks, owner, target, key } = chatActivityContext();
  if (!target || disconnected) return;
  closeChatActivity();
  let board;
  if (confirmations) {
    const confirmationKey = JSON.stringify([target, active.confirmationThread]);
    board = confirmationBoards.get(confirmationKey);
    if (!board) {
      board = createConfirmationBoard(target);
      confirmationBoards.set(confirmationKey, board);
    }
  }
  const panel = make('div', 'chat-activity-panel');
  const current = () => openChatActivity?.panel === panel && panel.isConnected && !disconnected
    && mainSheet.isOpen && mainSheet.invoker === chatActivityTrigger && chatActivityContext().key === key;
  const activityTasks = null;
  const blockedList = owner ? make('div', 'chat-activity-blocked') : null;
  const blockedBadge = blockedList && chatActivitySection(panel, 'workbenchAttention', 'bell', blockedList);
  const confirmationBadge = board && chatActivitySection(panel, 'confirmations', 'select', board.panel);
  const unsentBadge = queue === 'antigravity' && chatActivitySection(panel, 'agyUnsent', 'bell', chatQueue.unsent);
  if (unsentBadge) chatQueue.unsent.parentElement.hidden = !chatQueue.unsentCount;
  const queueBadge = queue && chatActivitySection(panel, 'chatQueue', 'queue', chatQueue.panel);
  showSheet(t('chatActivity'), [panel], {
    anchor: chatActivityTrigger, trigger: chatActivityTrigger, adaptive: true,
  });
  openChatActivity = {
    key, panel, blockedList, blockedBadge, confirmationBadge, queueBadge, unsentBadge, board, queue, tasks: activityTasks, current,
    refresh(reopen = false) {
      if (!current()) return;
      board?.refresh(reopen);
      activityTasks?.load();
    },
  };
  paintChatActivity();
  if (confirmationId) board?.focus(confirmationId);
  openChatActivity?.refresh(true);
  if (queue) {
    chatQueue.paint();
    chatQueue.refresh(true);
  }
}

function showChatTasks() {
  const { tasks, owner, target, key } = chatActivityContext();
  if (!tasks || !target || disconnected) return;
  closeChatActivity();
  const panel = make('div', 'chat-activity-panel');
  const current = () => openChatActivity?.panel === panel && panel.isConnected && !disconnected
    && mainSheet.isOpen && mainSheet.invoker === chatTasksTrigger && chatActivityContext().key === key;
  const activityTasks = mountActivityTasks(panel, target, current, chatTasksTrigger, true);
  showSheet(t('agentTasks'), [panel], { anchor: chatTasksTrigger, trigger: chatTasksTrigger, adaptive: true });
  openChatActivity = { key, panel, tasks: activityTasks, current, refresh() { if (current()) activityTasks.load(); } };
  openChatActivity.refresh();
}

const quoteLabels = { assistant: 'quotedAgent', user: 'quotedUser', report: 'quotedReport', assignment: 'quotedAssignment',
  notice: 'quotedWorkbenchNotice' };

function quoteLabel(quote) { return t(quoteLabels[quote.role]); }

function quoteBlock(quote) {
  const block = make('blockquote', 'chat-quote');
  const excerpt = quote.excerpt === quotedImage ? t('quotedImage') : quote.excerpt;
  block.append(make('span', 'chat-quote-label', quoteLabel(quote)), make('span', 'chat-quote-excerpt', excerpt));
  return block;
}

function workbenchMessageHeading(notice, row, pick, linkSender) {
  const { author, title, headerLength } = notice;
  const { label, icon, fromLabel } = workbenchNoticeStyle(notice);
  const meta = make('div', 'message-meta');
  const source = make('span', 'report-source');
  const from = activeKey;
  const sender = () => {
    if (activeKey !== from) return null;
    const machine = machines.find(({ id }) => id === active?.node);
    const agent = machine && workbenchMessageSender(row, active, machine.agents || []);
    return agent ? { machine, agent } : null;
  };
  let name = author && make('strong', 'report-author', author);
  if (author && linkSender && sender()) {
    name = button(author, 'report-author report-author-link', (event) => {
      if (chatSession.transcript?.selected) return;
      event.stopPropagation();
      const latest = sender();
      if (!latest) { toast(t('directionChatUnavailable')); return; }
      const { machine, agent } = latest;
      closeSheet();
      openDirectionMember(machine, { agent, pane: agent.pane, chat: supportsChat(agent) });
    });
    name.dataset.tooltip = t('openMessageSender', { name: author });
  }
  source.append(headerLength ? make('strong', 'report-author', label) : fromLabel || label);
  if (author) source.append(' ', name);
  if (title && !headerLength) source.append(make('strong', 'task-notice-title', title));
  if (pick) meta.append(pick);
  meta.append(glyph(icon), source);
  return meta;
}

function workbenchNoticeStyle({ kind, source, id, title, labelKey, fromLabelKey }) {
  if (kind === 'assignment') return {
    label: t(source === 'user' ? 'workbenchUserAssignment' : 'directionAssignment'), icon: 'select',
    ...(source !== 'user' && { fromLabel: t('directionAssignmentFrom') }),
  };
  if (kind === 'report') return {
    label: t('directionReport'), icon: 'megaphone', fromLabel: t('directionReportFrom'),
  };
  if (kind === 'task') return { label: t('kanbanNotice', { id }), icon: 'kanban' };
  if (kind === 'confirmation') return { label: t('workbenchConfirmationResolved'), icon: 'check' };
  return {
    label: labelKey ? t(labelKey) : title,
    icon: 'bell',
    ...(fromLabelKey && { fromLabel: t(fromLabelKey) }),
  };
}

function workbenchNoticeText({ kind, question, headerLength }, text) {
  if (question) return t('workbenchQuestion') + '\n' + question + '\n\n' + t('workbenchAnswer') + '\n' + text;
  if (headerLength) return text.slice(headerLength).trimEnd();
  if (kind === 'turnInterrupted') return t('workbenchTurnInterruptedDetail');
  return text;
}

const cardVariants = new Map([
  ['task', 'standard'], ['assignment', 'standard'], ['report', 'standard'],
  ['inbox', 'standard'], ['handoff', 'standard'], ['managerTicket', 'standard'],
  ['confirmation', 'standard'], ['turnInterrupted', 'warning'],
]);

function paintWorkbenchMessage(element, notice, row, pick, linkSender = true) {
  systemMessageCard(element, cardVariants.get(row.workbench?.kind || notice.kind) || 'compact');
  element.classList.add('workbench-message', 'workbench-' + notice.kind);
  element.setAttribute('aria-label', workbenchNoticeStyle(notice).label);
  element.append(notice.kind === 'task' ? kanbanNoticeHeading(notice, pick)
    : workbenchMessageHeading(notice, row, pick, linkSender));
}

function paintWorkbenchHistoryCard(element, notice, row, { pick, linkSender } = {}) {
  paintWorkbenchMessage(element, notice, row, pick, linkSender);
  const clock = messageClock(row.time);
  if (clock) element.querySelector('.message-meta').append(clock);
  if (notice.question) {
    const question = messageContent(notice.question, false);
    question.classList.add('workbench-confirmation-question');
    question.prepend(make('small', 'workbench-field-label', t('workbenchQuestion')));
    const answer = messageContent(row.text, false);
    answer.prepend(make('small', 'workbench-field-label', t('workbenchAnswer')));
    const body = make('div', 'message-content');
    body.append(question, answer);
    element.append(body);
  } else if (notice.runId) {
    const run = make('details', 'hook-prompt-run');
    run.append(make('summary', '', t('expandMessage')),
      make('div', 'message-content hook-prompt-body', row.text),
      make('small', 'workbench-field-label', t('workbenchCodexHookRun')), make('code', '', notice.runId));
    run.addEventListener('toggle', () => {
      run.firstElementChild.textContent = t(run.open ? 'collapseMessage' : 'expandMessage');
    });
    element.append(run);
  } else {
    element.append(messageContent(workbenchNoticeText(notice, row.text), false));
  }
}

function setBoardLocation(open) {
  const url = new URL(location.href);
  if (open) url.searchParams.set('board', '1');
  else url.searchParams.delete('board');
  if (url.href !== location.href) history.replaceState(history.state, '', url);
}

function setKanbanTaskLocation(id, method = 'replaceState') {
  const url = new URL(location.href);
  if (route === 'kanban' && parseWorkspacePath(url.pathname)?.task) {
    if (id) url.pathname = kanbanTaskHref(id);
    else url.pathname = taskHref(taskSelection);
  } else if (id != null) url.searchParams.set('task', id);
  else url.searchParams.delete('task');
  if (url.href !== location.href) history[method](history.state, '', url);
}

function taskDetail(task, heading, split = false) {
  return kanbanTaskDetails(task.id, {
    t,
    href: split ? taskHref : kanbanTaskHref,
    readTask: (id) => api('/api/kanban/' + id),
    adjustStatus: accessRole === 'owner' ? showTaskStatusEditor : null,
    routeTask: accessRole === 'owner' ? showTaskDispatch : null,
    researchHelp: canWrite(),
    listRelationCandidates: accessRole === 'owner' ? async () => (await api('/api/kanban/index')).tasks : null,
    writeRelation: accessRole === 'owner' ? (target, linked) =>
      api('/api/kanban/' + task.id + '/relations/' + target, linked ? 'POST' : 'DELETE') : null,
    openRelatedTask(related) {
      if (split) selectTask(String(related.id), related.title);
      else showKanbanTask(related, kanbanTaskSheet.invoker, { scoped: true, linked: true });
    },
    isCurrent: () => signedIn && !disconnected && (split
      ? route === 'kanban' && taskSelection === String(task.id)
      : kanbanTaskSheet.isOpen),
    updateConfirmation: canWrite() ? async (id, fields) => {
      const item = await api('/api/kanban/' + task.id + '/confirmations', 'POST', { id, ...fields });
      refresh(true);
      return item;
    } : null,
    openRequester(requester, item) {
      const machine = onlineMachine(item.node ?? 'local');
      openConfirmationContext(machine, requester, item, { task: { id: task.id, title: heading.textContent, split } });
    },
    openAssignee: openKanbanAssignee,
    machineName,
    setTitle: (title) => { heading.textContent = title; },
    formatTime: kanbanTime.format,
    renderText(text) {
      const body = make('div', 'message-content');
      renderMarkdownContent(body, markdown.render(text), t);
      for (const link of body.querySelectorAll('a')) {
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
      }
      return body;
    },
  });
}

function showTaskDispatch(task, trigger, reload) {
  const ownerNode = task.assignee?.node ?? 'local';
  const executorNode = task.assignee?.node ?? ownerNode;
  const hosts = machines.filter(({ id, state }) => state === 'online'
    && (sharedDirections || id === ownerNode));
  if (!hosts.some(({ id }) => id === executorNode)) {
    hosts.unshift({ id: executorNode, name: machineName(executorNode) });
  }
  const path = '/api/kanban/' + task.id + '/dispatch';
  const form = dispatchForm({ task, hosts, t, setPicker,
    request: (method, input) => method === 'GET' ? api(pathWith(path, input)) : api(path, method, input),
    cancel: () => mainSheet.close(),
    saved(updated) {
      if (form.isConnected) mainSheet.close();
      void reload(updated);
      void refresh(true);
    },
  });
  showSheet(t('dispatchTask'), [form], { trigger });
}

function showTaskStatusEditor(task, trigger, reload) {
  const form = make('form', 'workspace-form');
  const picker = make('button', 'picker-button');
  const note = make('textarea');
  note.rows = 3;
  note.maxLength = 6000;
  const reason = make('label', '', t('kanbanStatusReason'));
  reason.append(note);
  const status = make('p', 'sheet-note');
  status.setAttribute('role', 'status');
  const submit = make('button', 'primary', t('kanbanSaveStatus'));
  submit.type = 'submit';
  submit.disabled = true;
  let selected = task.state;
  const valid = task.state === 'archived' ? ['archived', 'blocked', 'review', 'todo']
    : task.state === 'cancelled' ? ['cancelled', task.assignee ? 'todo' : 'backlog']
    : taskStates.filter((state) => state === 'archived' ? ['blocked', 'review', 'todo'].includes(task.state)
      : !task.assignee || state !== 'backlog');
  function sync() {
    submit.disabled = selected === task.state;
    note.placeholder = submit.disabled ? t('kanbanOptionalReason') : t('kanbanDefaultReason', {
      from: taskStateLabel(t, task.state), to: taskStateLabel(t, selected),
    });
  }
  setPicker(picker, t('kanbanTaskStatus'), valid.map((value) => ({ value, label: taskStateLabel(t, value) })),
    selected, (value) => { selected = value; sync(); });
  sync();
  form.append(picker, reason, status, sheetActions(button(t('cancel'), 'secondary', () => mainSheet.close()), submit));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    picker.disabled = note.disabled = submit.disabled = true;
    status.textContent = '';
    try {
      const updated = await api('/api/kanban/' + task.id + '/status', 'POST', {
        revision: task.revision, state: selected, note: note.value.trim() || note.placeholder,
      });
      if (form.isConnected) mainSheet.close();
      void reload(updated);
      void refresh(true);
    } catch (error) {
      if (form.isConnected) status.textContent = error.message;
    } finally {
      picker.disabled = note.disabled = false;
      sync();
    }
  });
  showSheet(t(['cancelled', 'archived'].includes(task.state) ? 'kanbanReopenTask' : 'kanbanAdjustStatus'), [form], { trigger });
}

function refreshTaskSummaries(tasks) {
  const modal = kanbanTaskSheet.isOpen ? kanbanTaskView : null;
  for (const details of [taskDetails, modal]) {
    if (details) details.refresh(tasks.find((task) => String(task.id) === details.id));
  }
}

function selectTask(id, title) {
  if (route !== 'kanban' || id === taskSelection) return;
  if (!id) { closeWorkspaceDetail(); return; }
  const detailBack = Boolean(taskSelection);
  taskSelection = id;
  paintTasks(title);
  save('pushState', true, null, detailBack);
  if (mobile.matches) focus('task-view-title');
}

function paintTasks(title) {
  const heading = byId('task-view-title');
  const body = byId('task-view-body');
  workspace.dataset.mobileView = taskSelection ? 'detail' : 'list';
  workspaceLayout.refresh();
  workspaceDetail.show(Boolean(taskSelection), true);
  taskList.show(taskSelection, canWrite());
  taskList.refresh();
  if (!taskSelection) {
    taskDetails = null;
    heading.textContent = '';
    body.replaceChildren();
  } else if (taskDetails?.id !== taskSelection) {
    const id = taskSelection;
    heading.textContent = title || t('kanbanNotice', { id });
    const details = taskDetail({ id }, heading, true);
    taskDetails = { id, ...details };
    body.replaceChildren(details.panel);
    body.scrollTop = 0;
    details.open();
  }
}

function showKanbanTask(task, trigger, { confirmationId, initialTask, returnConfirmationId, reuse, scoped = false, linked = false } = {}) {
  if (!localAccess && !(scoped && signedIn)) { toast(t('kanbanTaskError')); return; }
  if (!linked) kanbanConfirmationReturn = returnConfirmationId ? { id: returnConfirmationId, revision: viewRevision } : null;
  const taskBody = byId('kanban-task-body');
  if ((confirmationId || reuse) && kanbanTaskView?.id === String(task.id) && taskBody.contains(kanbanTaskView.panel)) {
    kanbanTaskSheet.open({ trigger, drawer: 'single' });
    setKanbanTaskLocation(task.id);
    if (confirmationId) kanbanTaskView.focusConfirmation(confirmationId);
    kanbanTaskView.open();
    return;
  }
  const heading = byId('kanban-task-heading');
  heading.textContent = task.title;
  const details = taskDetail(task, heading);
  kanbanTaskView = { id: String(task.id), ...details };
  taskBody.replaceChildren(details.panel);
  taskBody.scrollTop = 0;
  trigger?.focus({ preventScroll: true });
  kanbanTaskSheet.open({ trigger, drawer: 'single' });
  setKanbanTaskLocation(task.id, linked ? 'pushState' : 'replaceState');
  if (confirmationId) details.focusConfirmation(confirmationId);
  details.open(initialTask);
}

function onlineMachine(node) {
  return machines.find(({ id, state }) => id === node && state === 'online');
}

function archivedKanbanExecutor(machine, executor) {
  if (!executor) return null;
  const matches = (machine?.terminatedAgents || []).filter((agent) =>
    agent.thread && agent.terminatedAt && (agent.taskThread || agent.thread) === executor.thread
    && (!executor.direction || executor.direction === agent.direction)
    && !machine.manuallyClosedThreads?.includes(agent.thread));
  return matches.length === 1 ? matches[0] : null;
}

async function openKanbanAssignee(owner, executor, trigger, task) {
  const node = taskAssigneeNode(owner, executor);
  let machine = onlineMachine(node);
  let agent = kanbanAssignee(machine?.agents || [], owner, executor);
  if (!agent) {
    await refresh(true);
    if (trigger && (!trigger.isConnected || (trigger.closest('dialog') && !trigger.closest('dialog[open]')))) return true;
    machine = onlineMachine(node);
    agent = kanbanAssignee(machine?.agents || [], owner, executor);
  }
  if (agent) {
    openKanbanAgent(machine, agent);
    return true;
  }
  const archived = archivedKanbanExecutor(machine, executor);
  if (archived) {
    openTerminatedHistory(withMachine(archived, machine), trigger);
    return true;
  }
  if (!executor?.thread || !task || !machines.some((entry) => entry.id === node)) return false;
  openTerminatedHistory({ node, thread: executor.thread, title: executor.title || t('archivedAgent'), task }, trigger);
  return true;
}
function openKanbanAgent(machine, agent) {
  closeSheet();
  const node = scope === 'all' ? scope : machine.id;
  if (supportsChat(agent) && agent.blockedReason !== 'hook_review') {
    openRecord(withMachine(agent, machine), { target: 'agents', node });
  } else {
    if (route !== 'agents' || scope !== node) navigate('agents', node);
    openDirectionMember(machine, { agent, pane: agent.pane, title: agent.title, chat: false });
  }
}

function kanbanTaskId(url) {
  const task = parseWorkspacePath(url.pathname)?.task || url.searchParams.get('task');
  return /^[1-9]\d*$/.test(task || '') && Number.isSafeInteger(Number(task)) ? task : null;
}

function openWorkbenchLink(url, trigger) {
  if (url.origin !== location.origin || (url.pathname !== '/' && !parseWorkspacePath(url.pathname))) return false;
  const selected = parseWorkspacePath(url.pathname)?.selectedTask;
  const task = kanbanTaskId(url);
  if (selected && !task && trigger && localAccess) {
    if (route !== 'kanban') navigate('kanban');
    selectTask(selected);
    return true;
  }
  if (task) {
    showKanbanTask({ id: task, title: t('kanbanNotice', { id: task }) }, trigger, { scoped: true });
    return true;
  }
  const direction = url.searchParams.get('direction');
  const thread = url.searchParams.get('executor');
  const node = url.searchParams.get('node');
  const taskSource = url.searchParams.get('fromTask');
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  if (thread ? !uuid.test(thread) : !uuid.test(direction || '')) return false;
  const owner = { direction };
  const executor = thread ? { thread } : null;
  if (node) (executor || owner).node = node;
  openKanbanAssignee(owner, executor, trigger, /^[1-9]\d*$/.test(taskSource || '') ? taskSource : null)
    .then((opened) => { if (!opened) toast(t('kanbanAssigneeUnavailable')); });
  return true;
}

function kanbanNoticeHeading(task, pick) {
  const meta = make('div', 'message-meta');
  const label = make('div', 'report-source');
  const summary = make('div', 'task-notice-summary');
  const event = { 'task.assigned': 'kanbanNoticeAssigned', 'task.updated': 'kanbanNoticeUpdated',
    'task.retirement-requested': 'kanbanNoticeClosing' }[task.type];
  if (event) summary.append(make('span', 'task-notice-event', t(event)));
  summary.append(make('span', '', t('kanbanNotice', { id: task.id })));
  if (task.senderTitle) summary.append(make('span', 'task-notice-sender', task.senderTitle));
  if (Number.isSafeInteger(task.revision)) {
    summary.append(make('span', '', t('kanbanNoticeRevision', { revision: task.revision })));
  }
  label.append(summary);
  if (localAccess) {
    const open = make('a', 'task-notice-title report-author-link', task.title);
    open.href = kanbanTaskHref(task.id);
    open.addEventListener('click', (event) => {
      if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (chatSession.transcript?.selected) return;
      event.stopPropagation();
      showKanbanTask(task, open);
    });
    open.setAttribute('aria-haspopup', 'dialog');
    open.dataset.noTooltip = '';
    label.append(open);
  } else label.append(make('strong', 'task-notice-title', task.title));
  if (pick) meta.append(pick);
  meta.append(glyph('kanban'), label);
  return meta;
}

function renderQueuedMessage(row, index) {
  const item = make('div', 'chat-queue-item');
  const machine = machines.find(({ id }) => id === active?.node);
  const metadata = workbenchMessage(row, active?.direction, machine?.agents || [], t);
  let text = row.text;
  const reply = metadata ? null : parseQuotedPrompt(text);
  if (metadata) {
    paintWorkbenchMessage(item, metadata, row);
    text = workbenchNoticeText(metadata, text);
  } else if (reply) {
    item.append(quoteBlock(reply.quote));
    text = reply.text;
  }
  if (text && metadata && !metadata.runId) item.append(messageContent(text, false));
  else if (text) item.append(make('p', 'chat-queue-text', text));
  if (row.attachments > 0) item.append(make('p', 'sheet-note', t('chatQueueAttachments', { count: row.attachments })));
  const agyStates = { steering: 'agyQueueSteering', waiting: 'agyQueueWaiting', approval: 'agyTerminalApproval', draft: 'agyQueueTerminalDraft', viewer: 'agyQueueTerminalInUse',
    placeholder: 'agyQueueUnverifiedDraft', terminal: 'agyQueueCheckTerminal',
    target: 'agyQueueTargetChanged', terminal_process: 'agyQueueTerminalProcess', input_unverified: 'agyUnverifiedFailure', probing: 'agyQueueProbing',
    cursor: 'agyQueueCursorPaused', confirming: 'agyQueueConfirming',
    unconfirmed: 'sendUnconfirmed', manual: 'agyQueueManual' };
  if (Object.hasOwn(agyStates, row.agyQueue)) {
    item.append(make('p', 'sheet-note', t(agyStates[row.agyQueue])));
    const manual = ['manual', 'terminal_process', 'input_unverified'].includes(row.agyQueue);
    if (manual || row.agyQueue === 'unconfirmed') {
      item.append(button(t('copyMessage'), 'plain', () => copyMessages([{ text: row.text }])));
    }
    const updateQueue = (label, path, data = {}) => {
      const action = button(t(label), 'plain', async () => {
        const target = chatSession.view?.target;
        if (!target || disconnected || !canWrite()) return;
        action.disabled = true;
        try { await api(path, 'POST', { ...target, requestId: row.id, ...data }); }
        catch (error) { toast(error.message); }
        finally { action.disabled = false; chatQueue.refresh(true); }
      });
      action.disabled = disconnected;
      return action;
    };
    if (!['probing', 'confirming'].includes(row.agyQueue) && canWrite()) {
      if (index === 0) {
        if (row.agyQueue === 'cursor') item.append(updateQueue('agyQueueResume', '/api/resume-queued-prompt'));
        if (['placeholder', 'terminal', 'target', 'cursor'].includes(row.agyQueue)) {
          item.append(updateQueue('agyQueueHold', '/api/hold-queued-prompt'));
        }
      }
      const unconfirmed = row.agyQueue === 'unconfirmed';
      const label = unconfirmed ? 'agyQueueDismissUnconfirmed' : manual ? 'agyQueueRemoveManual' : 'agyQueueRemove';
      item.append(updateQueue(label, '/api/remove-queued-prompt', { unconfirmed }));
    }
  }
  return item;
}

function paintDraftQuote(key) {
  const quote = chatState.draftQuote(key);
  if (quote === displayedDraftQuote) return;
  displayedDraftQuote = quote;
  const bar = byId('draft-quote');
  bar.hidden = !quote;
  byId('draft-quote-preview').replaceChildren(...(quote ? [quoteBlock(quote)] : []));
}

function setDraftQuote(quote) {
  if (route !== 'agents' || !active?.thread || !supportsChat() || !executorViewReady()) return;
  chatState.saveDraft(conversationKey(), chatInput.value, undefined, undefined, quote);
  hideSuggestions();
  paintComposer();
  chatInput.focus({ preventScroll: true });
}

function messageImages(images) {
  const gallery = make('div', 'message-images');
  gallery.append(...images.map((image) => imagePreview(image, t, () => !chatSession.transcript?.selected)));
  return gallery;
}

function messageContent(text, human, images = [], preview, quote) {
  const body = make('div', human ? 'message-content bubble' : 'message-content');
  renderChatMarkdown(body, chatMarkdown, text, t, () => !chatSession.transcript?.selected);
  for (const block of body.querySelectorAll('pre, table')) block.classList.add('scrollable');
  if (preview) body.prepend(preview);
  else if (images.length) body.prepend(messageImages(images));
  if (quote) body.prepend(quoteBlock(quote));
  for (const link of body.querySelectorAll('a')) linkActions.prepare(link);
  addDiagramButtons(body, t, (source, trigger) => {
    if (!chatSession.transcript?.selected) rightPanel.openDiagram(source, trigger);
  });
  return body;
}

function historySkillLinks(skills, message, context, archiveTrigger) {
  const links = make('div', 'history-skill-links');
  for (const { name, index } of skills) {
    const label = '$' + name;
    const control = button(label, 'history-skill-link', (event) => {
      event.stopPropagation();
      if (chatSession.transcript?.selected && !context.terminatedAt) return;
      if (context.terminatedAt) closeSheet();
      const endpoint = pathWith('/api/history-skill', { ...context, message, index });
      rightPanel.openSkill(name, endpoint, archiveTrigger || control);
    });
    control.setAttribute('aria-label', t('openRecordedSkill', { name: label }));
    control.append(glyph('next'));
    links.append(control);
  }
  return links;
}

function chatLinkTarget(link) {
  const target = chatLinkTargets.get(link.closest('article[data-history-id]')) ?? (active?.pane && chatTarget());
  if (!target?.message || workspaceLink(link.getAttribute('href'))?.path.startsWith('/') === false) return target;
  const { message, ...chat } = target;
  return chat;
}

function followChatLink(event) {
  if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const link = event.target.closest('a[href]');
  if (!link || link.classList.contains('chat-client-link')) return;
  if (openWorkbenchLink(new URL(link.href), link) || rightPanel.openLink(link, chatLinkTarget(link))) event.preventDefault();
}

function reconcileDeliveries(key, messages) {
  const previews = new Map();
  const { changed, draftCleared } = chatState.reconcile(key, messages, (message, entry) => {
    if (!entry.images?.length) return;
    const outgoing = byId('outgoing-messages');
    const preview = outgoing.querySelector('[data-delivery="' + CSS.escape(entry.id) + '"] .message-images')
      || (message.imageFallback && messageImages(entry.images));
    if (!preview) return;
    const durable = chatSession.transcript?.key === key && chatSession.transcript.elements.get(message.id);
    if (durable) durable.querySelector('.message-images')?.replaceWith(preview);
    else previews.set(message.id, preview);
  });
  if (draftCleared && chatInput.dataset.thread === key) {
    chatInput.value = '';
    paintDraftQuote(key);
    resizeComposer();
    composerImages.paint(imageContext());
  }
  return { changed, previews };
}

function outgoingMessage(entry) {
  const article = make('article', 'message human');
  article.setAttribute('aria-label', t('you'));
  article.dataset.delivery = entry.id;
  const row = make('div', 'outgoing-row');
  row.append(messageContent(entry.text, true, entry.images, undefined, entry.quote), make('div', 'delivery-slot'));
  bindChatPress(row);
  row.addEventListener('click', followChatLink);
  article.append(row);
  return article;
}

function discardFailedDelivery(entry, event) {
  const key = conversationKey();
  if (entry.key !== key || route !== 'agents') return;
  const result = chatState.discardFailed(entry);
  if (!result) return;
  if (result.draftCleared && chatInput.dataset.thread === key) chatInput.value = '';
  paintComposer();
  paintOutgoing();
  if (event?.detail === 0) focus('chat-input');
}

function findIssueAgent(key, expected) {
  const node = key.split('/')[0];
  const machine = machines.find(({ id }) => id === node);
  if (!machine || (accessNodes && !accessNodes.has(node))) return {};
  const matches = new Map();
  for (const agent of [...(machine.agents || []), ...(machine.pinnedAgents || [])]) {
    if (!agent.pane?.key || agent.stale || agent.exited || !supportsChat(agent)) continue;
    const item = withMachine(agent, machine);
    if (conversationKey(item) === key && (!expected || sameChatTarget(chatTarget(item), expected))) {
      matches.set(recordKey(item), item);
    }
  }
  return { machine, item: matches.size === 1 ? matches.values().next().value : undefined };
}

function openIssueConversation(key, expected) {
  const { machine, item } = findIssueAgent(key, expected);
  if (!item || disconnected) return;
  openRecord(item, { target: 'agents', node: scope === 'all' ? scope : machine.id, focusComposer: false });
}

function paintChatIssues() {
  if (!signedIn) return;
  const view = chatSession.view;
  const notices = [];
  function add(key, expected, notice, currentActions, { machine, item } = findIssueAgent(key, expected)) {
    if (!machine) return;
    const target = item && chatTarget(item);
    const selected = Boolean(target && view?.key === key && sameChatTarget(view.target, target));
    const actions = selected ? currentActions(target) : target
      ? [{ label: t('openAgentNotice'), disabled: disconnected, run: () => openIssueConversation(key, target) }] : [];
    const source = [item?.title || t('chatIssueConversation', { ref: key.split('/').at(-1).slice(0, 8) }),
      machine.name].filter(Boolean).join(' · ');
    notices.push({ ...notice, source, target: target || expected, actions, selected });
  }
  function terminalAction(key, target, takeInput) {
    return { label: t('agentTerminal'), disabled: disconnected, run(trigger) {
      if (disconnected || chatSession.view?.key !== key || !sameChatTarget(chatSession.view.target, target)) return;
      openPaneTerminal(target.node, active.pane, { trigger: trigger.getClientRects().length ? trigger : chatHeaderTerminal, takeInput });
    } };
  }
  const failed = Array.from(chatState.failedDeliveries()).sort((a, b) => b.startedAt - a.startedAt);
  for (const entry of failed) {
    const uncertain = deliveryUncertain(entry);
    const queued = entry.errorCode === 'trae_queue_unconfirmed';
    const message = entry.text.trim() ? entry.text : t('chatIssueAttachment');
    const title = t(queued ? 'chatQueueUnconfirmed' : uncertain ? 'chatDeliveryUnconfirmed' : 'messageSendFailed');
    const reason = [entry.error !== t('sendUnconfirmed') && entry.error,
      uncertain && t('chatCheckBeforeResending')].filter(Boolean).join('\n') || t('requestFailed');
    add(entry.key, entry.target, { key: 'delivery/' + entry.id, title, message, reason }, (target) => {
      const actions = uncertain ? [{ label: t('chatCheckHistory'), disabled: disconnected, run() {
        if (chatSession.view?.key === entry.key && sameChatTarget(chatSession.view.target, target)) void loadHistory();
      } }] : [{ label: t('retrySend'), disabled: byId('send').disabled || !canWrite(), run() {
        if (chatSession.view?.key === entry.key && sameChatTarget(chatSession.view.target, target)) void send(entry.text, entry);
      } }];
      if (uncertain || ['codex_terminal_draft', 'codex_composer_unavailable', 'agent_terminal_draft',
        'agent_composer_unavailable', 'trae_queue_unavailable', ...chatInputBlockErrors].includes(entry.errorCode)) {
        actions.push(terminalAction(entry.key, target, !uncertain));
      }
      return actions;
    });
  }
  for (const [key, { target, error }] of chatReadIssues) {
    // Read failures belong to one exact live target. A pane can acquire a
    // thread after startup. Delivery failures keep their own retry identity.
    const match = findIssueAgent(key, target);
    if (!match.item) {
      if (match.machine?.state === 'online' && match.machine.snapshotAvailable) chatReadIssues.delete(key);
      continue;
    }
    add(key, target, { key: 'chat-status/' + key, title: t('chatStatusLoadFailed'), reason: error }, () => [
      { label: t('retrySend'), disabled: disconnected || Boolean(view.status?.loading), run() {
        if (chatSession.view?.key === key && sameChatTarget(chatSession.view.target, target)) refreshChatStatus(true);
      } }, terminalAction(key, target, false),
    ], match);
  }
  notifications.setIssues(notices.sort((left, right) => Number(right.selected) - Number(left.selected)));
}

function paintDelivery(article, entry) {
  const slot = article.querySelector('.delivery-slot');
  const state = entry.state === 'sent' && entry.queued ? 'queued' : entry.state;
  if (article.dataset.deliveryState !== state) {
    article.dataset.deliveryState = state;
    slot.replaceChildren();
    if (entry.state === 'failed') {
      const discard = button(t('deleteFailedMessage'), 'plain delivery-delete', (event) => discardFailedDelivery(entry, event));
      const uncertain = deliveryUncertain(entry);
      const reason = make('span', 'delivery-error', uncertain ? t('chatDeliveryUnconfirmed')
        : entry.error || t('messageSendFailed'));
      reason.setAttribute('role', 'status');
      slot.append(reason, discard);
    } else if (entry.state === 'sending') {
      const indicator = make('span', 'delivery-pending');
      indicator.setAttribute('role', 'img');
      indicator.setAttribute('aria-label', t('messageSending'));
      indicator.dataset.tooltip = t('messageSending');
      slot.append(indicator);
    } else if (state === 'queued') {
      slot.append(make('span', 'delivery-queued', t('traeMessageQueued')));
    }
  }
}

function paintOutgoing() {
  const container = byId('outgoing-messages');
  const key = conversationKey();
  const target = chatSession.transcript?.key === key ? chatSession.transcript : null;
  const entries = chatState.visibleDeliveries(key, target?.lastUser, {
    before: target?.recentBefore, firstMessageTime: Date.parse(target?.firstMessageTime),
    loading: Boolean(target && !target.loaded),
  });
  container.hidden = !entries.length;
  byId('messages').toggleAttribute('data-outgoing', Boolean(entries.length));
  paintChatIssues();
  const previous = new Map([...container.children].map((article) => [article.dataset.delivery, article]));
  let cursor = container.firstElementChild;
  for (const entry of entries) {
    const article = previous.get(entry.id) || outgoingMessage(entry);
    previous.delete(entry.id);
    paintDelivery(article, entry);
    if (article !== cursor) container.insertBefore(article, cursor);
    cursor = article.nextElementSibling;
  }
  for (const article of previous.values()) article.remove();
}

function insertHistoryRows(container, rows) {
  if (!rows.length) return;
  const historyId = (row) => Number(row?.dataset.historyId);
  if (!container.firstElementChild || historyId(rows[0]) > historyId(container.lastElementChild)) {
    container.append(...rows);
  } else if (historyId(rows.at(-1)) < historyId(container.firstElementChild)) {
    container.prepend(...rows);
  } else {
    let cursor = container.firstElementChild;
    for (const row of rows) {
      while (cursor && historyId(cursor) < historyId(row)) cursor = cursor.nextElementSibling;
      container.insertBefore(row, cursor);
    }
  }
}

function syncMessageFolds(target) {
  const visibleRows = [...target.rows.values()].filter(({ id }) => target.elements.get(id)?.hidden === false);
  const historical = new Map(historicalMessageLimits(visibleRows, target.workbench, unfoldedTurns));
  const changedFolds = [];
  for (const [id, fold] of target.folds) {
    const eligible = historical.has(id);
    if (fold?.setHistorical(eligible) && eligible) changedFolds.push(fold);
  }
  for (const [id, limits] of historical) {
    if (target.folds.has(id)) continue;
    const fold = prepareMessageFold(target.elements.get(id), id, limits, t);
    target.folds.set(id, fold);
    changedFolds.push(fold);
  }
  refreshMessageFolds(changedFolds);
}

function syncTurnTimings(target) {
  // The oldest loaded page may start in the middle of a turn.
  let hasContent = target.before != null;
  const rows = [...target.rows.values()].sort((left, right) => left.id - right.id);
  for (const row of rows) {
    const element = target.elements.get(row.id);
    if (!element) continue;
    if (row.role === 'completed' || row.role === 'stopped') {
      element.hidden = row.role === 'completed' && !hasContent;
      hasContent = false;
    } else if (row.role === 'user' && !target.workbench.has(row.id)) {
      hasContent = false;
    } else if (!element.hidden && (target.workbench.has(row.id) || row.role === 'skill'
        || row.text?.trim() || row.thought || row.images || row.tools?.length)) {
      hasContent = true;
    }
  }
}

function renderHistory(target, added, older) {
  const messages = byId('messages');
  const scroller = byId('history');
  const height = scroller.scrollHeight;
  const top = scroller.scrollTop;
  const late = !older && added[0]?.id < Number(messages.lastElementChild?.dataset.historyId);
  const anchor = late ? [...messages.children].find((row) =>
    row.classList.contains('message')
    && row.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top) : null;
  const anchorTop = anchor?.getBoundingClientRect().top;
  const { changed: deliveriesChanged, previews } = reconcileDeliveries(target.key, added);
  paintMessageSelection();
  if (!target.rows.size) {
    messages.replaceChildren(make('div', 'empty', t('noMessages')));
    return deliveriesChanged;
  }
  if (target.rows.size === added.length) messages.replaceChildren();
  const machine = machines.find(({ id }) => id === active.node);
  const roster = machine?.agents || [];
  const context = { node: active.node, agent: active.id, thread: active.thread };
  const linkTarget = chatTarget();
  const rows = added.map((row) => {
    if (row.role === 'stopped' || row.role === 'completed') {
      const notice = make('p', 'turn-timing');
      if (row.role === 'stopped') systemMessageCard(notice, 'compact');
      const duration = elapsedLabel(row.durationMs);
      const clock = messageClock(row.time);
      if (row.role === 'stopped') notice.append(make('span', '', t('turnStopped')));
      if (duration) notice.append(make('span', '', t('turnElapsed', { duration })));
      if (clock) notice.append(clock);
      notice.dataset.historyId = row.id;
      target.elements.set(row.id, notice);
      return notice;
    }
    const skills = row.skills && historySkillLinks(row.skills, row.id, context);
    if (row.role === 'skill') {
      skills.dataset.historyId = row.id;
      target.elements.set(row.id, skills);
      return skills;
    }
    const workbench = workbenchMessage(row, active.direction, roster, t);
    const human = row.role === 'user' && !workbench;
    const element = make('article', human ? 'message human' : 'message');
    element.dataset.historyId = row.id;
    const recordedFileLink = active.kind === 'codex' && row.role === 'assistant' && Number.isSafeInteger(row.id) && row.id > 0;
    chatLinkTargets.set(element, recordedFileLink ? { ...linkTarget, message: row.id } : linkTarget);
    if (workbench) target.workbench.set(row.id, workbench);
    target.elements.set(row.id, element);
    const pick = make('input', 'message-pick');
    pick.type = 'checkbox';
    pick.setAttribute('aria-label', t('selectMessage'));
    const select = (value) => {
      if (target !== chatSession.transcript || !target.selected) return;
      pick.checked = value;
      element.classList.toggle('picked', value);
      if (value) target.selected.add(row.id);
      else target.selected.delete(row.id);
      paintMessageSelection();
    };
    pick.addEventListener('change', () => select(pick.checked));
    const startSelection = () => {
      if (target !== chatSession.transcript) return;
      if (!target.selected) {
        pushWorkspaceLayer({ messageSelection: target.key });
        target.selected = new Set();
      }
      select(true);
    };
    const referenceText = workbench?.question ? [workbench.title, workbenchNoticeText(workbench, row.text)].join('\n\n') : row.text;
    const reply = quoteRole(row) && (referenceText.trim() || row.images) ? () => {
      if (target !== chatSession.transcript) return;
      const quote = historyQuote({ ...row, text: referenceText });
      if (quote) setDraftQuote(quote);
    } : null;
    const copy = row.text || row.quote || workbench ? () => copyMessages([row]) : null;
    const selectText = copy ? () => {
      if (target === chatSession.transcript) showMessageText(readableMessages([row]));
    } : null;
    bindChatPress(element, { select: startSelection, reply, copy, selectText, time: row.time });
    element.addEventListener('click', (event) => {
      if (target.selected && !event.target.closest('input')) {
        event.preventDefault();
        select(!pick.checked);
        return;
      }
      followChatLink(event);
    });
    if (workbench) {
      paintWorkbenchHistoryCard(element, workbench, row, { pick });
    } else {
      element.setAttribute('aria-label', t(human ? 'you' : 'agent'));
      const images = Array.from({ length: Math.min(32, Number(row.images) || 0) }, (_, index) => ({
        src: pathWith('/api/history-image', { node: active.node, agent: active.id, thread: active.thread, message: row.id, index }),
      }));
      const content = messageContent(row.text, human, images, previews.get(row.id), row.quote);
      element.append(pick, content);
      if (row.thought) paintMessageThought(element, row, content, t);
      const clock = human && messageClock(row.time);
      if (clock) element.append(clock);
      if (!human) paintMessageTools(element, row.tools, t, language, toolDetails, {
        node: active.node, agent: active.id, thread: active.thread,
      });
    }
    if (skills) element.append(skills);
    return element;
  });
  for (const [index, element] of rows.entries()) applyMessageFilter(element, added[index]);
  insertHistoryRows(messages, rows);

  syncTurnTimings(target);
  syncMessageFolds(target);

  if (older || anchor) {
    if (anchor) scroller.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    else scroller.scrollTop = top + scroller.scrollHeight - height;
  }
  return deliveriesChanged;
}

async function send(text = chatInput.value, retry = null, nextTurn = null) {
  const view = chatSession.view;
  if (!view || !canWrite() || !executorViewReady(view) || byId('send').disabled) return;
  const { key } = view;
  if (retry && retry.key !== key) return;
  const draftVersion = chatState.draftVersion(key);
  const images = retry ? retry.images || [] : chatState.draftImages(key);
  const quote = retry ? retry.quote : chatState.draftQuote(key);
  if (!text.trim() && !images.length) return;
  const change = view.status?.profileChange || chatState.restoredProfile(key, view.target);
  if (change?.waiting) return toast(t('loadingModelStatus'));
  if (change) {
    const labels = { model: 'model', effort: 'thinkingLevel', permission: 'permission' };
    const rows = change.changed.map((field) => make('p', 'sheet-copy', t(labels[field]) + ' · '
      + change.previous[field] + ' → ' + (change.current[field] || t('unverifiedSetting'))));
    const accept = button(t('reviewRestoredSettings'), 'primary', () => {
      if (chatSession.view === view && JSON.stringify(view.status?.profileChange) === JSON.stringify(change)) {
        chatState.acknowledgeProfile(key, change.current);
        delete view.status.profileChange;
      }
      closeSheet();
    });
    showSheet(t('restoredSettingsChanged'), [...rows, make('p', 'sheet-note', t('restoredDraftSafe')),
      sheetActions(button(t('cancel'), 'secondary', closeSheet), accept)], { trigger: byId('send') });
    return;
  }
  const previous = retry || chatState.failedDelivery(key, text, images, quote);
  if (deliveryUncertain(previous) || (previous?.target && !sameChatTarget(previous.target, view.target))) {
    notifications.revealIssue('delivery/' + previous.id);
    return;
  }
  if (images.length && !imageContext()) { toast(t('imageAttachmentUnavailable')); return; }
  acknowledgeChatActivity(view);
  const features = activeFeatures();
  if (antigravityQueueMode(features) === 'unavailable') return toast(t('agyQueueUnavailable'));
  const questionCard = canComposeDuringQuestion(view) && view.status.picker.kind === 'choice' ? view.status.picker : null;
  if (!questionCard && !retry && !quote && !images.length && features.commands
      && /^\/[a-z][a-z0-9-]*(?: +[^\x00-\x1f\x7f]*)?$/i.test(text.trim())) return runSlash(text, view);

  if (pickerBlocksInput(view)) return;
  const { steerTurnId, queueTurnId, deferAgy: deferred, steerIfBusy, nativeAgy } = deliveryRoute(view, features, images, chatState.settings(key).pending);
  if (previous && previous.steerTurnId !== steerTurnId && (previous.steerTurnId || steerTurnId)) {
    toast(t('steerChanged'));
    return;
  }
  const followUp = previous ? previous.followUp === true : Boolean(nextTurn);
  if ((nextTurn && nextTurn !== steerTurnId) || (followUp && (!steerTurnId || !view.status?.followUpReady))) return toast(t('steerChanged'));
  const deferAgy = previous?.deferAgy || deferred;
  const operation = chatSession.begin(view);
  if (!operation) return;
  hideSuggestions();
  reportExecutorView(view);
  let entry;
  try {
    if (questionCard) {
      paintComposer();
      const current = () => chatSession.isCurrent(operation) && view.status?.picker?.key === questionCard.key
        && !active?.pane.inMode && !disconnected && canComposeDuringQuestion(view);
      try {
        const result = await submitChatChoice(view, current, () => postPicker(view, questionCard, 'main-prompt'));
        if (!result?.changed || !chatSession.isCurrent(operation)) {
          if (result && chatSession.isCurrent(operation)) toast(t('pickerUnknown'));
          return;
        }
      } catch (error) {
        if (chatSession.isCurrent(operation)) toast(chatChoiceError(error));
        return;
      } finally {
        if (chatSession.isCurrent(operation)) refreshChatStatus(true);
      }
    }
    if (previous && view.target.thread) {
      paintComposer();
      await loadHistory();
      if (!chatSession.isCurrent(operation) || disconnected) return;
    }
    const { pending } = chatState.settings(operation.key);
    const now = chatSession.transcript;
    const delivery = chatState.beginDelivery(operation.key, {
      text, images, quote, previous, queueTurnId, steerTurnId, followUp, deferAgy, target: operation.target,
      settings: (features.model || features.permission) ? pending : undefined,
      after: operation.target.thread && now.loaded ? now.latest + 1 : null,
      replaceDraft: !retry && chatState.draftVersion(operation.key) === draftVersion && chatInput.value === text,
    });
    if (!delivery) {
      if (deferAgy) toast(t('agyQueueDraftUnavailable'));
      return;
    }
    entry = delivery.entry;
    const requestedSettings = entry.settings ?? undefined;
    const pendingVersion = chatState.pendingVersionFor(operation.key, requestedSettings);
    exitMessageSelection();
    if (delivery.clearDraft) chatInput.value = '';
    paintComposer();
    paintOutgoing();
    chatScroll.follow();
    const release = !entry.deferAgy && rightPanel.releaseInput(operation.target);
    if (release) {
      const released = await release;
      if (!chatSession.owns(operation)) return;
      if (!chatSession.isCurrent(operation)) throw new Error(t('chatSendTargetChanged'));
      if (!released) throw new Error(t('chatTerminalReleaseUnconfirmed'));
    }
    if (disconnected) throw new Error(connectionError);
    chatState.markAttempted(entry);
    const direct = nativeAgy && !entry.deferAgy;
    const receipt = await api(entry.steerTurnId || direct ? '/api/steer-prompt' : entry.deferAgy || entry.queueTurnId ? '/api/queue-prompt' : '/api/prompt', 'POST', {
      ...operation.target, text: quotedPrompt(entry.text, entry.quote), requestId: entry.id, settings: requestedSettings, protocolVersion: 1,
      ...(direct && { nativeAgy: true }),
      ...(entry.steerTurnId && { turnId: entry.steerTurnId }),
      ...(entry.followUp && { followUp: true }),
      ...(entry.queueTurnId && { queueTurnId: entry.queueTurnId }),
      ...(entry.deferAgy && steerIfBusy && { steerIfBusy: true }),
      ...(entry.deferAgy && { defer: entry.deferAgy === true ? 'antigravity' : entry.deferAgy }),
      ...(images.length && { images: images.map(({ mime, content }) => ({ mime, content })) }),
    });
    if (!chatSession.owns(operation)) return;
    if (direct && (!receipt?.localAdmission || typeof receipt.steered !== 'boolean' || receipt.protocolReceipt?.requestId !== entry.id)) throw new Error(t('steerUnknown'));
    if (entry.deferAgy && receipt?.manual) throw new Error(t('agyQueueLegacyHold'));
    if (entry.deferAgy && (receipt?.queued !== true || receipt.queueId !== entry.id)) throw new Error(t('chatQueueUnavailable'));
    if (entry.steerTurnId && (!receipt?.steered || receipt.turnId !== entry.steerTurnId || Boolean(entry.followUp) !== Boolean(receipt.followUp))) throw new Error(t('steerUnknown'));
    chatState.sent(entry, receipt);
    if (receipt.settingsApplied && requestedSettings) acceptChatSettings(operation, requestedSettings, pendingVersion);
    if (entry.deferAgy) chatState.acceptQueuedSettings(entry.key, pendingVersion);
    if (chatSession.isCurrent(operation)) {
      if (entry.steerTurnId || direct) toast(t(entry.followUp ? 'piQueued' : receipt.localAdmission ? 'cliSubmitted' : 'steerAccepted'));
      if (entry.deferAgy) toast(t('agyMessageQueued'));
      reconcileDeliveries(entry.key, chatSession.transcript.rows.values());
      paintOutgoing();
      loadHistory();
      chatQueue.refresh(true);
    }
  } catch (error) {
    if (error.code === 'agy_queue_unavailable' && entry?.deferAgy) {
      delete entry.deferAgy;
      error.message = t('agyQueueUnavailable');
    }
    const uncertain = entry?.attempted && !entry.deferAgy && (error.status === undefined || error.status < 400 || error.status >= 500)
      && error.code !== 'trae_queue_unavailable';
    if (!entry || !chatSession.owns(operation) || !chatState.failed(entry, entry.steerTurnId ? t(uncertain ? 'steerUnknown' : 'steerChanged') : error.message, error.code, uncertain)) return;
    if (chatSession.isCurrent(operation)) {
      if (chatInputBlockErrors.includes(error.code) || error.code?.startsWith('trae_queue_') || entry.steerTurnId) refreshChatStatus(true);
      if (error.code === 'agy_queue_waiting') chatQueue.refresh(true);
      chatInput.value = chatState.draft(entry.key);
      resizeComposer();
      paintOutgoing();
    }
  } finally {
    finishChatOperation(operation);
    paintChatIssues();
    paintArchivedExecutorDraft();
  }
}

function choice(label, detail, action) {
  const row = button('', 'sheet-row', action);
  row.dataset.tooltipOverflow = '.choice, small';
  row.append(make('span', 'choice', label), make('small', '', detail));
  return row;
}

// Build every record menu row with a leading glyph, including disabled actions.
function menuChoice(purpose, icon, label, detail, action) {
  const row = choice(label, detail, action);
  row.prepend(glyph(icon));
  return menuAction(row, purpose);
}

function switchModule() {
  stateFilters.close();
  const rows = Object.entries(labels).filter(([name]) => canNavigate(name)).map(([name, label]) => {
    const shortcut = shortcuts.navigation[name];
    const row = choice(label, shortcut.label, () => { closeSheet(); navigate(name); });
    row.setAttribute('aria-label', label);
    row.setAttribute('aria-keyshortcuts', shortcut.aria);
    row.classList.add('navigation-option');
    row.prepend(glyph(navigationIcon(name)));
    row.setAttribute('aria-current', String(name === route));
    return row;
  });
  const trigger = byId('modules');
  showSheet(t('mainNavigation'), rows, {
    anchor: trigger, trigger, navigation: true, menu: true, adaptive: true, align: 'start',
  });
}

function loadLaunchOptions(node, target, owner, scene) {
  return api(pathWith('/api/agent-launch-options', { node: node.id, target,
    ...(owner && { ownerNode: owner.node, direction: owner.direction }), ...(scene && { scene }) }));
}

function launchWorkspaceAgent(form, node, target) {
  const role = agentRoleLabel(t, target.role === LaunchRole.Executor ? AgentRole.Executor : AgentRole.Owner);
  return createWithProgress(form, {
    label: t('startingAgentOnMachine', { machine: node.name, role }),
    create: () => api('/api/agents', 'POST', { node: node.id, ...target }),
    locate({ pane, paneId }) {
      if (!pane?.key && !paneId) return {};
      const machine = onlineMachine(node.id);
      const agent = machine?.agents?.find((item) => {
        if (!item.pane || item.exited || item.stale) return false;
        if (pane?.key) return item.pane.key === pane.key;
        if (item.pane.pane !== paneId) return false;
        return target.session ? item.pane.session === target.session
          : (target.goal && item.pane.folder) || isDirectionOwner(item) && machine.sessions?.some(({ id, title }) =>
            id === item.pane.session && title === target.newSession);
      });
      if (agent && (supportsChat(agent) || agent.state === 'blocked' || agent.kind !== 'codex')) return { machine, agent };
    },
    open({ machine, agent }) {
      const targetScope = scope === 'all' ? scope : node.id;
      if (route !== 'agents' || scope !== targetScope) navigate('agents', targetScope);
      if (agent) {
        openRecord(withMachine(agent, machine));
        if (agent.blockedReason === 'hook_review') openPaneTerminal(node.id, agent.pane, { title: agent.title, takeInput: true });
      } else {
        if (opened) closeWorkspaceDetail();
        void refresh();
        toast(t('agentStarted', { role }));
      }
    },
  });
}

function newAgentSheet(trigger) {
  const preferred = scope === 'all' ? active?.node : scope;
  const form = newAgentForm({
    t, machines, preferred, setPicker, loadOptions: loadLaunchOptions,
    launch: (node, target) => launchWorkspaceAgent(form, node, target),
  });
  anchoredSheet(trigger, t('newAgent'), form);
}

function subdirectionDirections() {
  return machines.filter((machine) => machine.state === 'online' && !machine.catalogStale)
    .flatMap((machine) => (machine.sessions || []).flatMap((session) => {
      const owner = liveDirectionOwner(machine, { session: session.id });
      const direction = owner?.direction || session.pane?.direction;
      if (!direction || session.pane?.directionHostOwner) return [];
      const location = subdirectionLocation({ node: machine.id, session: session.id, direction });
      return location ? [location] : [];
    }));
}

const legacyExecutorRequests = new WeakMap();

function launchLegacySubdirection(form, { machine, session }) {
  const key = machine.id + '/' + session.id;
  let request = legacyExecutorRequests.get(form);
  if (request?.key !== key) {
    request = { key, id: crypto.randomUUID() };
    legacyExecutorRequests.set(form, request);
  }
  return launchWorkspaceAgent(form, machine, { session: session.id, pane: session.pane.key,
    role: LaunchRole.Executor, requestId: request.id });
}

function chooseSubdirection(trigger) {
  const directions = subdirectionDirections();
  if (!directions.length) return;
  const form = make('form', 'workspace-form');
  const picker = make('button', 'picker-button');
  const label = make('label', '', t('session'));
  const notice = make('p', 'sheet-note');
  notice.setAttribute('role', 'status');
  const submit = make('button', 'primary', t('addSubdirection'));
  submit.type = 'submit';
  label.append(picker);
  form.append(label, notice, sheetActions(submit));
  const counts = new Map();
  for (const { session } of directions) counts.set(session.title, (counts.get(session.title) || 0) + 1);
  const options = directions.map(({ machine, session }, index) => ({ value: String(index),
    label: counts.get(session.title) > 1 ? t('subdirectionTarget', { direction: session.title, machine: machine.name }) : session.title }));
  const parent = executorOwner(active?.node, active);
  const preferred = directions.findIndex(({ target }) =>
    target.node === (parent?.node || active?.node)
    && target.direction === (parent?.direction || active?.direction || active?.pane?.direction)
    && (parent || target.session === active?.pane?.session));
  const update = () => { submit.disabled = !picker.value; };
  setPicker(picker, t('session'), options, String(preferred), update,
    { selectFirst: false, placeholder: t('chooseManagedDirection') });
  update();
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const selection = directions[picker.value];
    const current = canWrite() && subdirectionLocation(selection.target, selection.owner);
    if (!current) { notice.textContent = t('directionChatUnavailable'); return; }
    if (!current.legacy || current.hosts.length > 1) {
      showSubdirectionForm(current, trigger, current.target.node, options[picker.value].label);
      return;
    }
    picker.disabled = submit.disabled = true;
    notice.textContent = '';
    try { await launchLegacySubdirection(form, current); }
    catch (error) { notice.textContent = error.message; }
    finally { picker.disabled = false; update(); }
  });
  anchoredSheet(trigger, t('addSubdirection'), form);
}

const terminalCreation = {
  session: ['session', 'createTerminalSession', 'sessions'],
  window: ['createWindowOption', 'createTerminalWindow', 'terminal'],
  pane: ['createPaneOption', 'createTerminalPane', 'terminal'],
};

function terminalTargets(kind) {
  return machines.filter((node) => node.state === 'online' && (kind === 'session'
    ? node.terminalSessionCreation : node.sessions?.some((session) => session.pane)));
}

function creationOptions() {
  if (!signedIn || !canWrite() || workspace.hidden) return [];
  if (route === 'favorites') return [];
  if (route === 'kanban') return localAccess ? [['task', 'createTaskOption', 'select', true]] : [];
  if (route === 'sessions') {
    const choices = Object.entries(terminalCreation).map(([kind, [label, , icon]]) =>
      [kind, label, icon, terminalTargets(kind).length > 0]);
    return choices.some(([, , , enabled]) => enabled) ? choices : [];
  }
  const online = machines.filter(({ state }) => state === 'online');
  return [
    ['direction', 'newAgent', 'agents', online.some(canCreateDirection)],
    ['executor', 'addAgentToSession', 'terminal', subdirectionDirections().length > 0],
  ].filter(([, , , enabled]) => enabled);
}

function showCreateMenu(trigger) {
  stateFilters.close();
  const options = creationOptions().map(([role, label, icon, enabled]) => {
    const item = choice(t(label), '', () => {
      if (role === 'task') showNewTask(trigger);
      else if (route === 'sessions') showTerminalCreation(role, trigger);
      else if (role === 'executor') chooseSubdirection(trigger);
      else newAgentSheet(trigger);
    });
    item.disabled = !enabled;
    menuAction(item, 'add');
    item.prepend(glyph(icon));
    return item;
  });
  if (options.length) actionSheet(t('createItem'), options, trigger, trigger);
}

function showNewTask(trigger) {
  const form = make('form', 'workspace-form');
  const title = make('input');
  title.required = true;
  title.maxLength = 240;
  title.autocomplete = 'off';
  const brief = make('textarea');
  brief.required = true;
  brief.maxLength = 6000;
  brief.rows = 5;
  const field = (key, input) => {
    const label = make('label', '', t(key));
    label.append(input);
    return label;
  };
  const notice = make('p', 'sheet-note');
  notice.setAttribute('role', 'status');
  const submit = make('button', 'primary', t('createTask'));
  submit.type = 'submit';
  form.append(field('taskTitle', title), field('kanbanDescription', brief), notice, sheetActions(submit));
  let request;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled || !title.value.trim() || !brief.value.trim()) return;
    const values = { title: title.value.trim(), description: brief.value.trim() };
    if (request?.title !== values.title || request?.description !== values.description) {
      request = { ...values, requestId: crypto.randomUUID() };
    }
    title.disabled = brief.disabled = submit.disabled = true;
    notice.textContent = '';
    try {
      await createWithProgress(form, {
        label: t('creatingTask'),
        async create() {
          const task = await api('/api/tasks', 'POST', request);
          if (!Number.isSafeInteger(task.id) || task.id <= 0) throw new Error(t('requestFailed'));
          return task;
        },
        open(task) {
          if (route !== 'kanban') navigate('kanban');
          selectTask(String(task.id), task.title);
          void taskList.refresh(true);
        },
      });
    } catch (error) { notice.textContent = error.message; }
    finally { title.disabled = brief.disabled = submit.disabled = false; }
  });
  anchoredSheet(trigger, t('createTask'), form);
}

function showTerminalCreation(kind, trigger) {
  const nodes = terminalTargets(kind);
  if (!nodes.length) return;
  const form = make('form', 'workspace-form');
  const machine = make('button', 'picker-button');
  const session = make('button', 'picker-button');
  const window = make('button', 'picker-button');
  const launchType = make('button', 'picker-button');
  const name = make('input');
  name.required = kind === 'session';
  name.maxLength = 128;
  name.autocomplete = 'off';
  const notice = make('p', 'sheet-note');
  notice.setAttribute('role', 'status');
  const title = t(terminalCreation[kind][1]);
  const submit = make('button', 'primary', title);
  submit.type = 'submit';
  const field = (label, input) => {
    const element = make('label', '', t(label));
    element.append(input);
    return element;
  };
  const launchTypeField = field('windowLaunchType', launchType);
  const fields = launchFields({ t, target: 'agent', load: loadLaunchOptions, update, setPicker });
  form.append(field('machine', machine));
  if (kind === 'session') form.append(field('sessionName', name));
  else form.append(field('tmuxSession', session));
  if (kind === 'pane') form.append(field('createWindowOption', window));
  if (kind !== 'pane') form.append(launchTypeField, fields.element);
  form.append(notice, sheetActions(submit));

  const selectedNode = () => nodes.find(({ id }) => id === machine.value);
  const standalone = () => launchType.value === 'agent';
  const sessions = () => (selectedNode()?.sessions || []).filter(({ pane }) => pane && (!standalone() || !pane.direction));
  const target = () => sessions().find(({ id }) => id === session.value);
  function update() {
    const ready = kind === 'session' ? name.value.trim() : kind === 'pane' ? window.value : session.value;
    submit.disabled = !machine.value || !ready || !fields.ready;
  }
  const configureLaunch = () => {
    const node = selectedNode();
    const mayOpenAgent = kind === 'session' ? node?.agentSessionCreation
      : kind === 'window' && (node?.sessions || []).some(({ pane }) => pane && !pane.direction);
    const available = mayOpenAgent && node?.sidebar?.launchProfiles;
    launchTypeField.hidden = !available;
    setPicker(launchType, t('windowLaunchType'), [
      { value: 'shell', label: t('terminal') }, ...(available ? [{ value: 'agent', label: t('agent') }] : []),
    ], launchType.value, refreshLocations);
  };
  const windows = () => {
    if (kind === 'pane') {
      const current = target();
      const activeWindow = selectedPane.get(activeKey);
      const preferred = current?.windows?.find((entry) => entry.panes.some(({ key }) => key === activeWindow))?.id;
      setPicker(window, t('createWindowOption'), (current?.windows || []).filter(({ panes }) => panes.length)
        .map(({ id, index, title, panes }) => ({ value: id, label: index + ': ' + directionWindowTitle(t, title, panes) })),
        preferred || current?.pane.window, update);
    }
    update();
  };
  function refreshLocations() {
    fields.machine(standalone() ? selectedNode() : null);
    if (kind !== 'session') {
      setPicker(session, t('tmuxSession'), sessions().map(({ id, title }) => ({ value: id, label: title })),
        session.value || (active?.node === machine.value ? active.id : undefined), windows);
    }
    windows();
  }
  const locations = () => {
    configureLaunch();
    refreshLocations();
  };
  setPicker(machine, t('machine'), nodes.map(({ id, name }) => ({ value: id, label: name })),
    scope === 'all' ? active?.node : scope, locations);
  locations();
  name.addEventListener('input', update);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const destination = target();
    const selected = destination?.windows?.find(({ id }) => id === window.value);
    const anchor = kind === 'pane' ? selected?.panes[0] : destination?.pane;
    if (kind !== 'session' && !anchor) return;
    const payload = kind === 'session' ? { node: machine.value, name: name.value.trim() }
      : { node: machine.value, session: destination.id, anchor: anchor.key, split: kind === 'pane' };
    const profile = standalone() ? fields.profile() : undefined;
    const enabled = [machine, session, window, name, launchType, fields.element, submit].filter((field) => !field.disabled);
    for (const field of enabled) field.disabled = true;
    notice.textContent = '';
    try {
      await createShell(kind, payload, form, profile);
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      for (const field of enabled) field.disabled = false;
      update();
    }
  });
  anchoredSheet(trigger, title, form);
}

function createShell(kind, payload, form, profile) {
  return createWithProgress(form, {
    label: profile ? t('startingCodingAgent') : t(terminalCreation[kind][1]) + '…',
    async create() {
      if (!profile) return api(kind === 'session' ? '/api/sessions' : '/api/panes', 'POST', payload);
      const { node, name, session, anchor: pane } = payload;
      const destination = kind === 'session' ? { newSession: name } : { session, pane };
      const receipt = await api('/api/agents', 'POST', { node, ...destination, profile });
      return receipt.pane || receipt;
    },
    locate(pane) {
      const machine = onlineMachine(payload.node);
      const session = machine?.sessions?.find(({ id, title }) => pane.session || payload.session
        ? id === (payload.session || pane.session) : title === payload.name);
      const livePane = session && (pane.key ? sessionPane(session, pane.key)
        : session.windows?.flatMap((window) => window.panes).find(({ pane: id }) => id === pane.paneId));
      if (livePane) return { machine, session, pane: livePane };
    },
    open({ machine, session, pane }) {
      const item = withMachine({ ...session, sessionRecord: true }, machine);
      const key = recordKey(item);
      const alreadyOpen = opened && key === activeKey && route === 'sessions';
      if (alreadyOpen) rememberWorkspaceView();
      expandedSessions.add(key);
      expandedSessionWindows.set(key + '/window/' + pane.window, true);
      saveSidebarExpansion();
      selectedPane.set(key, pane.key);
      if (alreadyOpen) {
        paintWorkspace();
        save('pushState', true, null, true);
      } else openRecord(item, { target: 'sessions', node: scope === 'all' ? scope : machine.id });
      if (!profile && canWrite()) terminalView.takeInput();
    },
  });
}

function shellSheet(item, trigger) {
  if (route !== 'sessions' || !item?.pane) return;
  const key = recordKey(item);
  const selected = selectedPane.get(key);
  const anchor = item.windows?.flatMap((window) => window.panes).find((pane) => pane.key === selected) || item.pane;
  const form = make('form', 'workspace-form');
  const placement = make('button', 'picker-button');
  setPicker(placement, t('placement'), [
    { value: 'window', label: t('newWindow') }, { value: 'split', label: t('splitPane') },
  ], 'window');
  const label = make('label', '', t('placement'));
  label.append(placement);
  const submit = make('button', 'primary', t('newTerminal'));
  submit.type = 'submit';
  const summary = make('p', 'sheet-note', item.host + ' / ' + item.title);
  form.append(label, summary, sheetActions(submit));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = placement.disabled = true;
    summary.textContent = item.host + ' / ' + item.title;
    try {
      await createShell(placement.value === 'split' ? 'pane' : 'window', {
        node: item.node, session: item.id, anchor: anchor.key, split: placement.value === 'split',
      }, form);
    } catch (error) {
      summary.textContent = error.message;
    } finally { submit.disabled = placement.disabled = false; }
  });
  anchoredSheet(trigger, t('newTerminal'), form);
}

const workspaceOperations = {
  pin: (payload) => api('/api/pins', 'POST', payload),
  close: (payload) => api('/api/close', 'POST', payload),
  folder: ({ node, ...payload }) => api('/api/agents/organization', 'POST', payload),
  order: ({ scope, ...payload }) => api('/api/pinned-' + scope + '-order', 'POST', payload),
};

function paintWorkspaceCatalog() {
  machines = workspaceChanges.view();
  dispatchModels.syncCatalog();
  const selected = route === 'agents' && selection.get(route);
  const machine = selected && machines.find(({ id }) => selected.startsWith(id + '/'));
  const archive = (!mobile.matches || opened || currentHistoryView()?.opened)
    && executorExitHistory(machine, selected, active?.title);
  const view = chatSession.view;
  const closingView = archive && view && [view.target.node, view.target.agent, view.target.pane].join('/') === selected ? view : null;
  if (archive) {
    // A view can learn about the close after typing began. Keep its local
    // draft and switch to a read-only copy even if local storage rejected it.
    if (closingView && chatInput.dataset.thread === closingView.key
        && chatInput.value !== chatState.draft(closingView.key)) {
      chatState.saveDraft(closingView.key, chatInput.value);
    }
    selection.set('agents', null);
    opened = false;
  }
  workspaceSearch.update();
  openKanbanBoard?.updateScopeName();
  if (isAgentWorkspace()) {
    if (!restoreWorkspaceView()) paintWorkspace();
  }
  else {
    paintPalette();
    if (route === 'kanban') paintHeader();
  }
  paintChatIssues();
  if (archive) {
    writeHistoryView('replaceState', { ...historyView(Boolean(currentHistoryView()?.up)), selected, opened: true,
      conversation: { node: archive.node, thread: closingView?.target.thread || archive.thread } });
    openTerminatedHistory(archive, undefined, { draftKey: closingView?.key, liveSelection: selected });
  }
}

async function changeWorkspace(kind, payload, { confirmed } = {}) {
  const edit = workspaceChanges.begin(kind, payload);
  const render = () => {
    if (kind === 'close' || !isAgentWorkspace()) return paintWorkspaceCatalog();
    machines = workspaceChanges.view();
    paintCollection();
  };
  render();
  let receipt;
  try {
    if (kind === 'pin' && payload.pinned && !payload.relative) agentPins.scrollTop = 0;
    receipt = await workspaceChanges.send(edit, workspaceOperations[kind]);
  } catch (error) {
    if (workspaceChanges.rollback(edit)) {
      render();
      if (kind === 'close') toast(closeError(error), true);
      else if (error.code === 'folder_unpin_failed') toast(t('folderUnpinFailed'), true);
      else toast(error.message);
      refresh();
    }
    return false;
  }
  if (!workspaceChanges.commit(edit)) return false;
  confirmed?.(receipt);
  await refresh(true);
  return true;
}

async function refresh(force = false, followUp = false) {
  if (!signedIn || disconnected || (syncing && !force)) return;
  scheduler.cancel();
  const revision = ++refreshing;
  syncing = true;
  try {
    const query = new URLSearchParams(states.filter((state) => !matchesSelection(selectedAgentStates, state)).map((state) => ['hide', state]));
    const { result, tag, pending, changes } = await api('/api/workspace' + (query.size ? '?' + query : ''),
      'GET', null, undefined, force ? '' : overview);
    if (!signedIn || revision !== refreshing) return;
    scheduler.offer(changes);
    // A slow peer can finish just after the first response. Pick up its
    // result once within the gateway cooldown, without starting a retry loop.
    if (pending && !followUp) scheduler.followUp(() => {
      if (!document.hidden && revision === refreshing) void refresh(false, true);
    });
    const fingerprint = tag || JSON.stringify(result);
    const settled = workspaceChanges.observe(result?.nodes);
    if (result && (fingerprint !== overview || force || settled)) {
      promoteChats(result.nodes.filter(({ catalogStale }) => !catalogStale));
      notifications.observeAgents(result.nodes);
      sharedDirections = result.sharedTasks === true;
      executorPlacements = result.executorPlacements === true;
      directionAssignments = result.directionAssignments || [];
      overview = fingerprint;
      paintWorkspaceCatalog();
      notifications.setNodeStatuses(result.nodes.flatMap((machine) => {
        const status = machineStatus(machine);
        return status ? [{ id: machine.id, name: machine.name || machine.id, status }] : [];
      }));
    } else if (settled) paintWorkspaceCatalog();
    openCompletionLink();
    reportExecutorView(chatSession.view);
    void recoverBrowserExecutorViews();
  } catch (error) {
    if (signedIn && force) toast(error.message);
  } finally { if (revision === refreshing) syncing = false; }
}

function configureSettings() {
  byId('kanban-empty-lanes').checked = showEmptyKanbanLanes;
  byId('unfolded-chat-turns').value = unfoldedTurns;
  byId('large-touch-buttons').checked = document.documentElement.hasAttribute('data-large-touch-buttons');
  const choices = linkModes.map((value) => ({ value, label: t('linkMode_' + value) }));
  setPicker(byId('link-preference'), t('openLinks'), choices, linkMode, (mode) => {
    linkMode = mode;
    saveLinkPreference(mode);
  });
  const modes = workbenchAppearance.modes.map((value) => ({ value, label: t('appearance_' + value) }));
  for (const [setting, label] of [['theme', 'darkMode'], ['motion', 'reduceMotion']]) {
    setPicker(byId(setting + '-preference'), t(label), modes, workbenchAppearance.get(setting),
      (value) => workbenchAppearance.set(setting, value));
  }
}

async function loadKeys() {
  try {
    const keys = await api('/api/passkeys');
    byId('key-list').replaceChildren(...keys.map((key) => {
      const row = make('div', 'settings-row');
      const icon = make('span', 'row-glyph');
      icon.append(glyph('key'));
      const copy = make('span', 'row-copy');
      const grant = { role: key.role || 'viewer', nodes: key.nodes || [] };
      const names = grant.nodes.map((id) => machines.find((machine) => machine.id === id)?.name || id);
      const label = key.role ? accessLabel(t, key.role) : t('accessInactive');
      copy.append(make('b', '', key.label), make('small', '', [label, ...names].join(' · ')));
      row.append(icon, copy);
      row.append(button(t('accessEdit'), 'plain', () => sheet(t('accessRole'), accessForm({
        t, machines, setPicker, grant, submitLabel: t('accessSave'), async save(next) {
          await api('/api/passkeys/access', 'POST', { id: key.id, grant: next });
          closeSheet();
          loadKeys();
        },
      }))));
      if (keys.length > 1) row.append(button(t('remove'), 'plain', () => sheet(t('removePasskey'),
        make('p', 'sheet-copy', t('removePasskeyConfirmation')),
        sheetActions(button(t('remove'), 'secondary danger', async () => {
          closeSheet();
          try { await api('/api/passkeys', 'DELETE', { id: key.id }); loadKeys(); } catch (error) { toast(error.message); }
        })))));
      return row;
    }));
  } catch (error) { if (signedIn) toast(error.message); }
}

function inviteDevice(event) {
  const trigger = event.currentTarget;
  const title = t('setupAnotherDevice');
  const form = accessForm({ t, machines, setPicker, grant: { role: 'viewer', nodes: [] }, submitLabel: t('accessCreateInvite'), async save(grant) {
    const { url, expiresInMinutes } = await api('/api/passkeys/invitations', 'POST', { grant });
    if (!signedIn || !appSettings.isOpen || byId('settings-account').hidden) return;
    const panel = make('div', 'pane-form');
    const label = make('label', '', t('enrollmentLink'));
    const input = make('input');
    input.readOnly = true;
    input.autocomplete = 'off';
    input.value = url;
    label.append(input);
    const copy = button(t('copyLink'), 'primary', async () => {
      try {
        await navigator.clipboard.writeText(url);
        copy.textContent = t('linkCopied');
      } catch {
        input.focus();
        input.select();
      }
    });
    panel.append(label, sheetActions(copy));
    sheet(title, make('p', 'sheet-copy', t('deviceInviteHelp', { count: expiresInMinutes })), panel);
  } });
  showSheet(title, [form], { trigger });
}

function authenticate(invite = null, label = null) {
  return authenticatePasskey(postAuth, t('passkeyBrowser'), { invite, label });
}

function registerSheet() {
  if (logoutPending) return;
  const form = make('form', 'pane-form');
  const label = make('label', '', t('deviceName'));
  const input = make('input');
  input.placeholder = t('deviceExample');
  input.maxLength = 64;
  input.required = true;
  label.append(input);
  const submit = make('button', 'primary', t('createPasskey'));
  submit.type = 'submit';
  form.append(label, sheetActions(submit));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await authenticate(enrollment, input.value.trim() || t('passkeyLabel'));
      const session = await api('/api/session');
      const wasSignedIn = signedIn;
      enrollment = null;
      closeSheet();
      signedOn(session);
      if (wasSignedIn) loadKeys();
    } catch (error) { closeSheet(); (signedIn ? toast : (value) => status('login-error', value))(error.message); }
  });
  sheet(t('addPasskey'), form);
  input.focus();
}

function signedOn(session, restoreDrafts = false) {
  if (session?.authenticated !== true) throw new Error(t('passkeyRequired'));
  if (logoutPending) return;
  applyAccess(session);
  if (signedIn) return;
  const direct = session.loopback === true;
  const previousView = sessionMarker(sessionViewKey);
  if (restoreDrafts && (previousView === accessView || (!previousView && direct))) {
    chatState.restore(t('sendUnconfirmed'), t('sendInterruptedBeforeSubmission'),
      [t('requestFailed'), t('sshTunnelUnavailable'), t('gatewayUnavailable')], t('agyQueueAcceptanceUnconfirmed'));
  }
  else {
    chatState.forget();
    clearWorkspaceViews();
  }
  sessionMarker(sessionViewKey, accessView);
  nextAuthGeneration();
  signedIn = true;
  changelog.start();
  favorites.availabilityChanged();
  directSession = direct;
  browserSignInRequested = false;
  disconnectedSignOut.hidden = direct;
  status('login-error');
  const url = new URL(location.href);
  overview = '';
  selectWorkspaceLocation(url);
  refresh(true);
  restoreBoardLocation(url);
  if (openWorkbenchLink(url) && !kanbanTaskDialog.open) {
    const destination = new URL(location.href);
    for (const key of ['direction', 'executor', 'node', 'task', 'fromTask']) destination.searchParams.delete(key);
    history.replaceState(history.state, '', destination);
  }
}

function signedOut() {
  changelog.close();
  pinOrder.cancel();
  nextAuthGeneration();
  clearSidebarExpansion(accessView);
  accessView = null;
  activityGrant = undefined;
  accessNodes = null;
  sessionMarker(sessionViewKey, null);
  signedIn = false;
  directSession = false;
  browserSignInRequested = false;
  disconnectedSignOut.hidden = true;
  if (route !== 'startup') route = 'login';
  pendingWorkspaceView = null;
  scope = 'all';
  opened = false;
  overview = '';
  active = null;
  activeKey = '';
  releaseExecutorView(chatSession.view);
  chatSession.reset();
  paintCodexUpdate();
  executorViews.clear();
  refreshing++;
  syncing = false;
  scheduler.offer(false);
  agentDrag = highlightedDirection = undefined;
  composingPrompt = false;
  settingsEditor = openChatActivity = null;
  kanbanTaskView = null;
  kanbanConfirmationReturn = null;
  workspaceChanges.clear();
  machines = [];
  sharedDirections = executorPlacements = false;
  directionAssignments = [];
  workspaceSearch.reset();
  for (const state of [selection, selectedPane, selectedAgentStates, selectedMachines, selectedSessionStates, selectedTaskStates,
    legacyHiddenMachines, expandedTeams, expandedSessions,
    expandedPinnedSessions, expandedSessionWindows, pendingAgentMoves, suggestionCache, stopRequests, speedRequests, terminalModeRequests]) state.clear();
  onlyUnsent = false;
  chatState.forget();
  byId('chat-goal').hidden = true;
  byId('chat-goal-status').textContent = byId('chat-goal-objective').textContent = '';
  invalidateComposerFocus();
  hideSuggestions();
  closeImageViewers();
  closeTransientPanels();
  toolDetails.reset();
  appSettings.close();
  rightPanel.reset();
  notifications.resetAccount();
  chatReadIssues.clear();
  favorites.reset();
  pushSettings.reset();
  usageSettings.reset();
  taskList.reset();
  listScroll.clear();
  stateFilters.reset();
  agentTreeMode = undefined;
  taskDetails = null;
  taskSelection = undefined;
  window.getSelection()?.removeAllRanges();
  chatInput.blur();
  delete chatInput.dataset.thread;
  chatInput.value = '';
  paintDraftQuote('');
  composerImages.reset();
  byId('command-result').hidden = true;
  const panePicker = byId('detail-session-pane');
  panePicker.hidden = true;
  panePicker.onclick = null;
  panePicker.value = '';
  panePicker.removeAttribute('aria-label');
  const direction = byId('detail-direction');
  direction.hidden = true;
  direction.removeAttribute('aria-label');
  direction.querySelector('span').textContent = '';
  delete chatSpeed.dataset.speed;
  paintMessageSelection();
  agentPins.replaceChildren();
  agentPins.hidden = true;
  agentRows.replaceChildren();
  agentGroups.scrollTop = agentPins.scrollTop = 0;
  for (const id of ['outgoing-messages', 'messages', 'key-list',
    'detail-name', 'detail-context', 'detail-empty', 'detail-session-pane',
    'chat-settings-label', 'chat-permission-label', 'command-result-text', 'chat-suggestions', 'sheet-title', 'sheet-body',
    'picker-title', 'picker-options', 'kanban-task-heading', 'kanban-task-body', 'task-view-title', 'task-view-body']) byId(id).replaceChildren();
  status('login-error');
  for (const id of ['chat-settings', 'chat-permission', 'chat-speed']) {
    const control = byId(id);
    control.removeAttribute('data-tooltip');
    control.removeAttribute('aria-label');
  }
  historyViews.clear();
  clearConfirmationContext();
  clearWorkspaceViews();
  stripHistoryReferences();
  viewRevision++;
  paint();
  if (disconnected) placeConnectionOverlay();
  paintDetailBack();
}

function requirePasskey() {
  if (!signedIn) return;
  signedOut();
  void pushSettings.clearBrowser();
  sessionMarker(sessionEndedKey, crypto.randomUUID());
  sessionMarker(sessionEndedKey, null);
  status('login-error', t('passkeyRequired'));
}

function paintPendingLogout() {
  byId('passkey').disabled = logoutPending;
  byId('enroll').disabled = logoutPending;
  status('login-error', logoutPending ? t('signOutPending') : '');
  if (logoutPending && route === 'startup') showStartupStatus('signOutPending');
}

function completeLogout() {
  logoutPending = false;
  sessionMarker(logoutKey, null);
  paintPendingLogout();
}

async function finishLogout() {
  if (!logoutPending || logoutRequest || disconnected) return;
  logoutRequest = true;
  async function sendLogout() {
    if (!logoutPending || sessionMarker(logoutKey) === null) return;
    await api('/api/logout', 'POST', { pushDevice: pushSettings.device() });
    completeLogout();
  }
  try {
    if (navigator.locks) {
      await navigator.locks.request(logoutKey, { ifAvailable: true }, (lock) => {
        if (lock) return sendLogout();
      });
    } else await sendLogout();
  } catch (error) {
    if (error.status === 401) completeLogout();
    else if (logoutPending) status('login-error', t('signOutPending'));
  } finally {
    logoutRequest = false;
    if (!logoutPending && route === 'startup') void checkConnection();
  }
}

function beginLogout() {
  if (!signedIn || directSession) return;
  logoutPending = true;
  sessionMarker(logoutKey, '1');
  signedOut();
  paintPendingLogout();
  void pushSettings.clearBrowser();
  void finishLogout();
}

window.addEventListener('storage', ({ key, newValue }) => {
  if (key === logoutKey) {
    logoutPending = Boolean(newValue);
    if (logoutPending) signedOut();
    else if (route === 'startup') {
      nextAuthGeneration();
      void checkConnection();
    }
    paintPendingLogout();
  } else if (key === sessionEndedKey && newValue && signedIn) {
    signedOut();
    status('login-error', t('passkeyRequired'));
  }
});

byId('modules').addEventListener('click', switchModule);
byId('chat-goal').addEventListener('click', showChatGoal);
byId('chat-agent-handoff').addEventListener('click', (event) => {
  const view = chatSession.view;
  if (!view) return;
  const note = chatState.draft(codingAgentHandoffKey(view.target));
  if (note) showCodingAgentHandoff(note, { trigger: event.currentTarget,
    use: () => chatSession.view === view && useCodingAgentHandoff(active) });
});
function restoreBoardLocation(url) {
  if (url.searchParams.get('board') === '1' || route === 'kanban' && /^\/kanban\/?$/.test(url.pathname)) {
    showKanbanBoard();
  }
}

function sortableMachines() {
  return machines.filter((node) => node.state === 'online' && node.sidebar);
}

function commonSidebarSort(nodes) {
  const sort = nodes[0]?.sidebar.sort;
  return Object.hasOwn(agentSortOptions, sort) && nodes.every((node) => node.sidebar.sort === sort) ? sort : null;
}

function paintSidebarSort() {
  const trigger = byId('workspace-sort-trigger');
  const isTasks = route === 'kanban';
  const nodes = isAgentWorkspace() ? sortableMachines() : [];
  trigger.hidden = route !== 'agents' && (!canWrite() || (!isTasks && !nodes.length));
  if (trigger.hidden) return;
  const sort = isTasks ? taskSortOptions[taskList.sort] : agentSortOptions[commonSidebarSort(nodes)];
  const name = t('viewOptions') + (sort ? ' · ' + (isTasks ? t(sort.label) : agentSortLabel(sort)) : '');
  trigger.setAttribute('aria-label', name);
  trigger.dataset.tooltip = name;
  trigger.querySelector('use').setAttribute('href', '#icon-' + (sort || agentSortOptions.grouped).icon);
}

function agentSortLabel(option) {
  return t(route === 'sessions' && option === agentSortOptions.grouped ? 'sortByName' : option.label);
}

function viewChoices(trigger, options, selected, label, apply) {
  const rows = Object.entries(options).map(([sort, option]) => {
    const row = choice(label(option), '', async () => {
      mainSheet.close();
      if (sort === selected) return;
      trigger.setAttribute('aria-disabled', 'true');
      try { await apply(sort); }
      catch (error) { toast(error.message); }
      finally { trigger.removeAttribute('aria-disabled'); }
    });
    row.setAttribute('aria-current', String(sort === selected));
    row.prepend(glyph(option.icon));
    if (sort === selected) row.append(glyph('check'));
    return row;
  });
  return rows;
}

function viewSection(label, entries) {
  const section = filterSection(label);
  section.classList.add('view-option-section');
  section.append(...entries);
  return section;
}

function showSidebarSort(trigger) {
  if (trigger.getAttribute('aria-disabled') === 'true' || disconnected) return;
  stateFilters.close();
  const sections = [];
  if (route === 'kanban' && canWrite()) {
    sections.push(viewSection(t('sortTasks'),
      viewChoices(trigger, taskSortOptions, taskList.sort, ({ label }) => t(label), async (sort) => {
        await api('/api/tasks/sort', 'POST', { sort });
        await taskList.refresh(true);
      })));
  }
  const nodes = isAgentWorkspace() ? sortableMachines() : [];
  if (nodes.length && canWrite()) {
    sections.push(viewSection(t('sortSidebar'),
      viewChoices(trigger, agentSortOptions, commonSidebarSort(nodes), agentSortLabel, async (sort) => {
        const changed = nodes.filter((node) => node.sidebar.sort !== sort);
        const results = await Promise.allSettled(changed.map(({ id }) => api('/api/sidebar-sort', 'POST', { node: id, sort })));
        await refresh(true);
        const failed = results.findIndex(({ status }) => status === 'rejected');
        if (failed !== -1) throw new Error(t('sortMachineFailed', { machine: changed[failed].name, error: results[failed].reason.message }));
      })));
  }
  if (route === 'agents') {
    if (sidebarSections.toggleLabel) {
      const toggle = choice(sidebarSections.toggleLabel, '', () => {
        mainSheet.close();
        sidebarSections.toggle();
      });
      toggle.prepend(glyph('grouped-sort'));
      sections.push(viewSection(t('agentGroups'), [toggle]));
    }
    const modes = { unified: { label: 'unifiedTree', icon: 'grouped-sort' }, machines: { label: 'machineTrees', icon: 'machines' } };
    sections.push(viewSection(t('treeLayout'),
      viewChoices(trigger, modes, agentTreeLayout(), ({ label }) => t(label), (mode) => {
        agentTreeMode = mode;
        saveWorkspaceOptions();
        paintWorkspace();
      })));
  }
  if (sections.length) actionSheet(t('viewOptions'), sections, trigger, trigger);
}

function showKanbanBoard(trigger = byId('kanban-trigger')) {
  if (!localAccess || workspace.hidden || kanbanBoardSheet.isOpen) return;
  stateFilters.close();
  openKanbanBoard = kanbanBoard({
    t, setPicker,
    paged: () => mobile.matches,
    showEmpty: showEmptyKanbanLanes,
    scopeName: () => taskMachineScope() !== 'all' ? machineName(taskMachineScope())
      : machineFilterActive() ? t('selectedMachines', { count: scopedMachines().length }) : t('allMachines'),
    machineName,
    async readPage({ state, before }) {
      const node = taskMachineScope();
      const page = await api(pathWith('/api/kanban', {
        ...(node !== 'all' && { node }), ...(state && { state }), ...(before && { before }),
      }));
      return { ...page, tasks: page.tasks.filter(includesTask) };
    },
    openTask: showKanbanTask,
    openAssignee: openKanbanAssignee,
    previewText: taskPreviewText,
  });
  byId('kanban-content').replaceChildren(openKanbanBoard.panel);
  kanbanBoardSheet.open({ trigger, drawer: 'single' });
  setBoardLocation(true);
  openKanbanBoard.reset();
}
byId('workspace-sort-trigger').addEventListener('click', ({ currentTarget }) => showSidebarSort(currentTarget));
byId('kanban-trigger').addEventListener('click', ({ currentTarget }) => showKanbanBoard(currentTarget));
byId('kanban-close').addEventListener('click', () => kanbanBoardSheet.close());
kanbanBoardDialog.addEventListener('close', () => {
  if (kanbanBoardDialog.open) return;
  openKanbanBoard = null;
  byId('kanban-content').replaceChildren();
  setBoardLocation(false);
});
mainSheet.bind(createButton, () => {
  if (route === 'favorites') favorites.edit();
  else showCreateMenu(createButton);
});
new ResizeObserver(paintChatHeaderActions).observe(detailBar);
const sideTerminalPending = new Map();
async function openSideTerminal(target, trigger) {
  const targetKey = activeKey;
  if (sideTerminalPending.has(targetKey)) return;
  if (!target?.chat || target.exited) return;
  if (!target.pane) { toast(t('sideShellOffline')); return; }
  if (!canWrite()) { toast(t('sideShellNoPermission')); return; }
  if (disconnected || machines.find(({ id }) => id === target.node)?.state !== 'online') { toast(t('sideShellOffline')); return; }
  closeSheet();
  const view = chatSession.view;
  const pending = {};
  sideTerminalPending.set(targetKey, pending);
  const current = () => activeKey === targetKey && route === 'agents' && chatSession.view === view;
  try {
    const pane = await api('/api/sidebar-shell', 'POST', { node: target.node, agent: target.id, pane: target.pane.key, session: target.pane.session });
    if (!current()) return;
    showChatTerminal(target.node, pane, t('sideShellTitle', { host: target.host || target.node, cwd: pane.cwd || '?' }), { trigger, takeInput: true });
  } catch (error) {
    if (current()) toast(error.message);
  } finally {
    sideTerminalPending.delete(targetKey);
    // The menu may have been reopened while the shell was starting.
    if (pending.button) pending.button.disabled = false;
  }
}
chatHeaderTerminal.addEventListener('click', (event) => openActiveTerminal(event));
chatMenu.addEventListener('click', (event) => {
  const machine = machines.find(({ id }) => id === active?.node);
  if (chatMenu.hidden || !machine) return;
  const pinned = machine.pinnedAgents?.some((card) => card.pane?.window === active.pane.window);
  showRecordMenu(active, machine, pinned, actionMenuAnchor(event, chatMenu), chatMenu, {
    includeTerminal: chatHeaderTerminal.hidden, includeSideTerminal: !chatHeaderTerminal.hidden,
    includeFilter: Boolean(active.thread && supportsChat()),
  });
});
chatActivityTrigger.addEventListener('click', () => showChatActivity());
chatTasksTrigger.addEventListener('click', () => showChatTasks());
byId('picker-close').addEventListener('click', () => pickerSheet.close());
byId('kanban-task-close').addEventListener('click', () => kanbanTaskSheet.close());
kanbanTaskDialog.addEventListener('close', () => {
  if (kanbanTaskDialog.open) return;
  setKanbanTaskLocation(null);
  const origin = kanbanConfirmationReturn;
  kanbanConfirmationReturn = null;
  if (origin?.revision === viewRevision) showChatActivity(origin.id);
});
byId('previous-message').addEventListener('click', (event) => {
  if (event.isTrusted) acknowledgeChatActivity();
  jumpToPreviousMessage();
});
byId('chat-to-bottom').addEventListener('click', ({ currentTarget, isTrusted }) => {
  if (isTrusted) acknowledgeChatActivity();
  if (document.activeElement === currentTarget) byId('history').focus({ preventScroll: true });
  chatScroll.follow();
  paintMessageNavigation();
});
observeManualScroll(byId('history'), () => acknowledgeChatActivity());
byId('history').addEventListener('scroll', () => {
  loadEarlierAtTop();
  paintMessageNavigation();
}, { passive: true });
let historyWidth;
new ResizeObserver(([entry]) => {
  const width = entry.contentRect.width;
  if (width && width !== historyWidth && chatSession.transcript) refreshMessageFolds(chatSession.transcript.folds.values());
  historyWidth = width;
  paintMessageNavigation();
}).observe(byId('history'));
byId('exit-selection').addEventListener('click', () => {
  if (chatSession.transcript?.selected) exitMessageSelection();
});
byId('copy-selection').addEventListener('click', () => copyMessages(selectedMessages()));
byId('share-selection').addEventListener('click', shareMessages);
function hasOpenDialog() {
  return document.querySelector('dialog:is([open], :popover-open)');
}

function handlePreviewEscape(event) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.target?.closest?.('.terminal-screen, .side-terminal, .terminal-input-row')
      || disconnected || (route !== 'agents' && route !== 'favorites') || hasOpenDialog()
      || (!chatSession.transcript?.selected && !rightPanel.isOpen)) return false;
  event.preventDefault();
  if (!exitMessageSelection()) rightPanel.close();
  return true;
}

let handledCloseShortcut = false;

function handleCloseView(event) {
  if (event.defaultPrevented || !event.cancelable || !shortcuts.closeView.matches(event)) return false;
  const repeating = event.repeat && handledCloseShortcut;
  if (!event.repeat) handledCloseShortcut = false;

  const focused = document.activeElement;
  const target = event.target;
  const terminal = target.closest?.('.terminal-screen, .side-terminal, .terminal-input-row, .terminal-actions');
  const editing = target.isContentEditable || target.closest?.('input, textarea, select, [role="textbox"]');
  const dialog = hasOpenDialog();
  const available = signedIn && !disconnected;
  const favoritesOpen = available && route === 'favorites' && rightPanel.hasTabs;
  const agentPreviewOpen = available && route === 'agents' && rightPanel.isOpen && rightPanel.hasTabs;
  const chatOpen = available && route === 'agents' && active && !byId('chat').hidden && (opened || !mobile.matches);
  const previewOpen = favoritesOpen || agentPreviewOpen;
  const previewPicker = previewOpen && dialog === byId('link-tab-picker');
  const chatFocused = chatOpen && detailElement.contains(focused);
  const previewFocused = previewPicker || rightPanelElement.contains(focused);
  let close;
  if (!terminal && (!dialog || previewPicker) && (!editing || chatFocused && target === chatInput)) {
    if (previewOpen && (favoritesOpen || previewFocused || !chatFocused)) close = rightPanel.closeCurrentTab;
    else if (chatOpen) close = closeWorkspaceDetail;
  }

  // Keep Control-W available to native editors and terminals. Command-W can
  // protect an app window or an open view without dismissing a form or terminal.
  const protect = (isAppWindow() || previewOpen || chatOpen) && (event.metaKey || !editing && !terminal);
  if (!close && !protect && !repeating) return false;
  event.preventDefault();
  handledCloseShortcut = true;
  if (!event.repeat) close?.();
  return true;
}

document.addEventListener('keydown', (event) => {
  if (isAppWindow() && handleCloseView(event)) event.stopPropagation();
}, { capture: true });

// Xterm consumes key events before they bubble to workspace navigation.
// Handle only the workspace shortcuts here and never send them to the pane.
document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || !signedIn || disconnected || hasOpenDialog()
      || !event.target.closest?.('.terminal-screen, .side-terminal, .terminal-actions, .terminal-input-row')) return;
  const match = Object.entries(shortcuts.navigation).find(([, shortcut]) => shortcut.matches(event));
  if (!match) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat && canNavigate(match[0])) navigate(match[0]);
}, { capture: true });

document.addEventListener('keydown', (event) => {
  if (handleCloseView(event)) return;
  if (event.defaultPrevented || !signedIn || disconnected
      || pickerSheet.isOpen || kanbanBoardSheet.isOpen || kanbanTaskSheet.isOpen
      || workspaceSearch.isOpen || event.target.closest?.('.terminal-screen, .side-terminal, .terminal-actions')) return;
  const navigationOpen = mainSheet.isOpen && !byId('navigation-actions').hidden;
  if (shortcuts.settings.matches(event) && (!mainSheet.isOpen || navigationOpen)) {
    event.preventDefault();
    if (!event.repeat) appSettings.open(navigationOpen ? mainSheet.invoker : document.activeElement);
    return;
  }
  if (event.repeat || hasOpenDialog()) return;
  const match = Object.entries(shortcuts.navigation).find(([, shortcut]) => shortcut.matches(event));
  if (!match || !canNavigate(match[0])) return;
  event.preventDefault();
  navigate(match[0]);
});

document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.target.closest?.('.side-terminal, .terminal-actions') || hasOpenDialog()) return;
  if (event.key === 'Escape' && route === 'favorites' && favorites.cancelSelection()) {
    event.preventDefault();
    return;
  }
  if (handlePreviewEscape(event) || route !== 'agents') return;
  if (chatSession.transcript?.selected && !event.repeat && shortcuts.copySelectedMessages(event)
      && !event.target.closest?.('input:not([type="checkbox"]),textarea,[contenteditable]')
      && !window.getSelection()?.toString() && chatSession.transcript.selected.size) {
    event.preventDefault();
    copyMessages(selectedMessages());
  }
});
chatForm.addEventListener('submit', (event) => { event.preventDefault(); send(); });
byId('cancel-quote').addEventListener('click', () => setDraftQuote(null));
byId('detail-direction').addEventListener('click', showConversationSwitcher);
byId('stop-agent').addEventListener('click', stopAgent);
byId('chat-settings').addEventListener('click', showChatSettings);
byId('chat-permission').addEventListener('click', showPermissionSettings);
byId('command-dismiss').addEventListener('click', () => {
  if (chatSession.view) delete chatSession.view.commandResult;
  byId('command-result').hidden = true;
});
function showTerminalLinks(urls, trigger) {
  const rows = urls.map((url) => {
    const link = make('a', 'sheet-row');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.append(glyph('external'), make('span', 'choice terminal-link-choice', url));
    link.addEventListener('click', (event) => {
      if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      closeSheet();
      if (rightPanel.openWebLink(new URL(url))) event.preventDefault();
    });
    return link;
  });
  if (!rows.length) rows.push(activityStatus(t('noTerminalLinks')));
  actionSheet(t('terminalLinks'), rows, trigger, trigger);
}

function mountChatTerminal(source) {
  return mountSideTerminal(sideTerminalTemplate, {
    translate: t, mobile, available: () => !disconnected, requirePasskey, agentColor: terminalAgentColor,
    onActivity: acknowledgeTerminalActivity,
    showLinks: showTerminalLinks,
    openLink(href) {
      if (!rightPanel.openWebLink(new URL(href))) window.open(href, '_blank', 'noopener,noreferrer');
    },
    onClose() {
      const settings = activeChatStatus();
      if (active?.pane.inMode) refresh();
      if (settings?.inputBlock || settings?.terminalDraft || (active?.kind === 'trae' && active?.state === 'working')
          || (checksComposerReadiness() && settings?.inputReady !== true)) refreshChatStatus(true);
    },
  }, source);
}

function terminalTitle(pane, title, agentTerminal = true) {
  const label = directionWindowTitle(t, title || pane.windowName || pane.pane, [pane]);
  return agentTerminal ? t('agentTerminalTitle', { title: label }) : label;
}

function showChatTerminal(node, pane, label, { trigger, takeInput, restoring } = {}) {
  rightPanel.openTerminal(node, pane, { context: activeKey, label, trigger, takeInput, restoring });
}

function rememberPanelTerminal(terminal) {
  const current = currentHistoryView();
  if (!current?.panelOpen || (!current.agentTerminal && !terminal)) return;
  if (current.agentTerminal?.node === terminal?.node && current.agentTerminal?.pane === terminal?.pane) return;
  writeHistoryView('replaceState', { ...current, agentTerminal: terminal });
}

function restoreAgentTerminal(terminal) {
  if (!terminal || disconnected) return;
  const { node, pane: key } = terminal;
  const machine = machines.find(({ id }) => id === node);
  const pane = machine?.sessions?.map((session) => sessionPane(session, key)).find(Boolean)
    || machine?.agents?.find((agent) => agent.pane?.key === key)?.pane;
  if (!pane) return;
  let title;
  if (pane.sidebarShellFor) {
    const previous = /^(?:Terminal|终端|Side terminal|侧边终端) · (.+) · (.+)$/.exec(terminal.title || '');
    title = previous ? t('sideShellTitle', { host: previous[1], cwd: previous[2] }) : t('sideShellOpen');
  } else {
    const isAgent = machine.agents?.some((agent) => agent.pane?.key === key)
      || /^(?:Agent terminal|Agent 终端) · /.test(terminal.title || '');
    const previous = (terminal.title || '').replace(/^(?:Agent terminal|Agent 终端) · /, '');
    title = terminalTitle(pane, previous, Boolean(isAgent));
  }
  showChatTerminal(node, pane, title, { restoring: true });
  return { node, pane: key, title };
}

function openPaneTerminal(node, pane, { takeInput = false, title, trigger, agentTerminal = true } = {}) {
  if (!pane || disconnected) return;
  if (route === 'agents') {
    closeSheet();
    toolDetails.close();
    showChatTerminal(node, pane, terminalTitle(pane, title || active?.title, agentTerminal), {
      trigger, takeInput: Boolean(takeInput && canWrite()),
    });
    return;
  }
  const machine = machines.find(({ id }) => id === node);
  const session = machine?.sessions?.find(({ id }) => id === pane.session);
  if (!session || !sessionPane(session, pane.key)) {
    toast(t('noSessionPane'));
    return;
  }
  const record = withMachine({ ...session, sessionRecord: true }, machine);
  selectedPane.set(recordKey(record), pane.key);
  openRecord(record, { target: 'sessions', node: route === 'sessions' && scope === 'all' ? scope : node });
  if (takeInput && canWrite()) terminalView.takeInput();
}
function openActiveTerminal(event) {
  const { id } = event.currentTarget;
  const viewingMode = id === 'chat-open-terminal' && terminalModeLabels.has(active?.pane.terminalMode);
  openPaneTerminal(active?.node, active?.pane, {
    takeInput: !viewingMode && (event.currentTarget === chatHeaderTerminal || active?.pane.inMode || active?.state === 'blocked'
      || Boolean(activeChatStatus()?.inputBlock) || id === 'chat-open-terminal'),
    trigger: mainSheet.isOpen ? mainSheet.invoker : event.currentTarget,
  });
}
byId('codex-update-start').addEventListener('click', () => changeCodexUpdate('start'));
byId('codex-update-cancel').addEventListener('click', () => changeCodexUpdate('cancel'));
byId('codex-update-terminal').addEventListener('click', openActiveTerminal);
byId('chat-exit-mode').addEventListener('click', async () => {
  const view = chatSession.view;
  const { node, pane } = active || {};
  if (!view || !canWrite() || disconnected || !pane?.inMode
      || !terminalModeLabels.has(pane.terminalMode)) return;
  const key = node + '/' + pane.key;
  if (terminalModeRequests.has(key)) return;
  const request = {};
  terminalModeRequests.set(key, request);
  paintComposer();
  try {
    await api('/api/terminal-mode', 'POST', { node, pane: pane.key, mode: pane.terminalMode });
    await refresh(true);
    if (chatSession.view === view) refreshChatStatus(true);
  } catch (error) {
    if (chatSession.view === view && error.name !== 'AbortError') toast(error.message);
  } finally {
    if (terminalModeRequests.get(key) === request) {
      terminalModeRequests.delete(key);
      if (chatSession.view) paintComposer();
    }
  }
});
byId('chat-open-terminal').addEventListener('click', openActiveTerminal);
byId('command-open-pane').addEventListener('click', openActiveTerminal);
const composerUsesNativeLineBreak = bindTextareaEnter(chatInput, submitComposer);
chatInput.addEventListener('beforeinput', (event) => {
  if (executorViewReady() || composingPrompt) return;
  event.preventDefault();
  if (chatSession.view) paintComposer();
});
chatInput.addEventListener('input', (event) => {
  const view = chatSession.view;
  if (!view || !executorViewReady(view)) return;
  if (event.isTrusted) acknowledgeChatActivity(view);
  const pinBottom = composerUsesNativeLineBreak() && event.inputType === 'insertLineBreak'
    && chatInput.selectionEnd === chatInput.value.length;
  suggestionPreview = undefined;
  chatState.saveDraft(view.key, chatInput.value);
  reportExecutorView(view);
  paintComposer();
  suggestionIndex = 0;
  updateSuggestions();
  if (pinBottom) {
    const { value, selectionEnd } = chatInput;
    // Wait for the textarea's native caret scroll and the composer resize.
    requestAnimationFrame(() => {
      if (chatSession.view === view && document.activeElement === chatInput && chatInput.value === value
          && chatInput.selectionStart === selectionEnd && chatInput.selectionEnd === selectionEnd) {
        chatInput.scrollTop = chatInput.scrollHeight;
      }
    });
  }
});
chatInput.addEventListener('focus', updateSuggestions);
chatInput.addEventListener('blur', () => {
  composingPrompt = false;
  hideSuggestions();
});
chatInput.addEventListener('compositionstart', () => {
  if (!executorViewReady()) return;
  composingPrompt = true;
  hideSuggestions();
  reportExecutorView(chatSession.view);
});
chatInput.addEventListener('compositionend', () => {
  if (!composingPrompt || !chatSession.view) return;
  composingPrompt = false;
  chatState.saveDraft(chatSession.view.key, chatInput.value);
  reportExecutorView(chatSession.view);
  updateSuggestions();
});
function submitComposer() {
  if (!byId('send').disabled) chatForm.requestSubmit();
}

chatInput.addEventListener('keydown', (event) => {
  if (event.isComposing || composingPrompt || event.keyCode === 229) return;
  if (!executorViewReady()) { hideSuggestions(); return; }
  if (!event.defaultPrevented && !chatInput.value && shortcuts.removeLastAttachment(event)
      && composerImages.removeLast()) {
    event.preventDefault();
    return;
  }
  if (byId('chat-suggestions').hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    if (suggestionPreview?.value === chatInput.value && suggestionPreview.end === chatInput.selectionStart
        && chatInput.selectionStart === chatInput.selectionEnd) {
      const { token, original, end } = suggestionPreview;
      chatInput.setRangeText(original, token.start, end, 'end');
      chatState.saveDraft(conversationKey(), chatInput.value);
      paintComposer();
    }
    hideSuggestions();
  } else if (suggestionItems.length && event.key === 'Tab' && !event.shiftKey) {
    event.preventDefault();
    chooseSuggestion(suggestionItems[suggestionIndex]);
  } else if (suggestionItems.length && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
    event.preventDefault();
    const step = event.key === 'ArrowUp' ? -1 : 1;
    suggestionIndex = (suggestionIndex + step + suggestionItems.length) % suggestionItems.length;
    chooseSuggestion(suggestionItems[suggestionIndex], true);
    const list = byId('chat-suggestions');
    list.querySelector('[aria-selected="true"]')?.setAttribute('aria-selected', 'false');
    const selected = byId('suggestion-' + suggestionIndex);
    selected.setAttribute('aria-selected', 'true');
    chatInput.setAttribute('aria-activedescendant', selected.id);
    selected.scrollIntoView({ block: 'nearest' });
  }
});
byId('close').addEventListener('click', mainSheet.close);
overlay.addEventListener('beforetoggle', ({ newState }) => {
  if (newState === 'closed') {
    updateConversationSwitcher = undefined;
    closeChatActivity();
  }
});
overlay.addEventListener('close', () => {
  if (!mainSheet.isOpen) {
    closeChatActivity();
    const archivedSelection = archivedExecutorDraft?.region.isConnected && archivedExecutorDraft.liveSelection;
    archivedExecutorDraft = undefined;
    if (archivedSelection && route === 'agents' && currentHistoryView()?.selected === archivedSelection) rememberWorkspaceView();
  }
  const selection = window.getSelection();
  if (!mainSheet.isOpen && selection?.anchorNode?.parentElement?.closest('.message-text-selection')) selection.removeAllRanges();
});
settingsTrigger.addEventListener('click', () => appSettings.open(byId('modules')));
document.addEventListener('pointerdown', () => { suppressHoldClick = false; }, true);
document.addEventListener('mousedown', (event) => {
  // The compatibility mouse event may focus a menu row before the click is suppressed.
  if (suppressHoldClick) event.preventDefault();
}, true);
document.addEventListener('click', (event) => {
  // The release can land on a dialog or a message moved by the selection UI.
  if (!suppressHoldClick || !event.detail) return;
  suppressHoldClick = false;
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);
byId('large-touch-buttons').addEventListener('change', ({ currentTarget }) => {
  const enabled = currentTarget.checked;
  document.documentElement.toggleAttribute('data-large-touch-buttons', enabled);
  try { localStorage.setItem(largeTouchButtonsKey, String(enabled)); } catch {}
});
byId('unfolded-chat-turns').addEventListener('change', ({ currentTarget }) => {
  const turns = currentTarget.valueAsNumber;
  if (!currentTarget.validity.valid || !Number.isSafeInteger(turns)) {
    currentTarget.value = unfoldedTurns;
    return;
  }
  unfoldedTurns = turns;
  try { localStorage.setItem(unfoldedTurnsKey, String(turns)); } catch {}
  if (chatSession.transcript) syncMessageFolds(chatSession.transcript);
});
byId('kanban-empty-lanes').addEventListener('change', ({ currentTarget }) => {
  showEmptyKanbanLanes = currentTarget.checked;
  try { localStorage.setItem(kanbanEmptyLanesKey, String(showEmptyKanbanLanes)); } catch {}
  openKanbanBoard?.setShowEmpty(showEmptyKanbanLanes);
});
byId('add-key').addEventListener('click', registerSheet);
byId('invite-device').addEventListener('click', inviteDevice);
if (openBrowserSignIn) {
  byId('passkey').textContent = t('signInInBrowser');
  status('browser-passkey-help', t('browserPasskeyHelp'));
}
byId('passkey').addEventListener('click', async (event) => {
  if (logoutPending) return;
  byId('passkey').disabled = true;
  status('login-error');
  try {
    if (openBrowserSignIn) {
      browserSignInRequested = true;
      await openBrowserSignIn();
    } else {
      await authenticate();
      signedOn(await api('/api/session'));
    }
  } catch (error) {
    browserSignInRequested = false;
    if (!logoutPending) status('login-error', error.message);
  } finally { byId('passkey').disabled = logoutPending; }
});
byId('enroll').addEventListener('click', () => {
  if (enrollment) registerSheet();
  else sheet(t('firstDevice'), make('p', 'sheet-copy', t('inviteInstructions')));
});
byId('signout').addEventListener('click', beginLogout);
disconnectedSignOut.addEventListener('click', beginLogout);
byId('install').addEventListener('click', async () => {
  if (installPrompt) { await installPrompt.prompt(); installPrompt = null; }
  else sheet(t('install'), make('p', 'sheet-copy', t(window.matchMedia('(display-mode: standalone)').matches
    ? 'alreadyInstalled' : 'androidInstallInstructions')));
});
window.addEventListener('beforeinstallprompt', (event) => { event.preventDefault(); installPrompt = event; });
window.addEventListener('hashchange', () => {
  if (completionFromHash(location.hash)) {
    refresh(true);
    return;
  }
  const invite = readEnrollment();
  if (invite) {
    enrollment = invite;
    if (route !== 'startup') registerSheet();
  }
});
window.addEventListener('popstate', (event) => {
  const url = new URL(location.href);
  const saved = historyViews.get(event.state?.workbench);
  clearConfirmationContext(saved?.confirmationContext);
  if (!signedIn) {
    if (event.state?.workbench) stripHistoryReferences();
    return;
  }
  pinOrder.cancel();
  taskList.cancelPinOrder();
  viewRevision++;
  pendingWorkspaceView = null;
  workspaceSearch.close();
  closeSheet({ preserveLocation: true });
  appSettings.close();
  const leftFavorites = route === 'favorites';
  if (!saved) {
    if (leftFavorites) rightPanel.restore(false);
    selectWorkspaceLocation(url);
    if (leftFavorites || route === 'favorites') focus('list-heading');
    restoreBoardLocation(url);
    openWorkbenchLink(url);
    return;
  }
  const sameChat = route === 'agents' && saved.route === route && saved.scope === scope
    && saved.opened === opened && saved.selected === activeKey;
  // The panel can be closed while the chat's selection entry is still active.
  if (sameChat && saved.panelOpen && !saved.messageSelection && !rightPanel.isOpen && clearMessageSelection()) {
    history.back();
    return;
  }
  const sameFavorites = route === 'favorites' && saved.route === route && canNavigate(route);
  if (!sameChat && !sameFavorites) {
    clearMessageSelection();
    route = canNavigate(saved.route) ? saved.route : 'agents';
    scope = saved.scope;
    taskSelection = saved.taskSelection;
    opened = saved.opened;
    if (saved.selected || saved.selected === null) selection.set(route, saved.selected);
    if (route === 'sessions' && saved.selected && saved.pane) selectedPane.set(saved.selected, saved.pane);
    paint({ revealDirection: opened });
    if (leftFavorites || route === 'favorites') focus('list-heading');
  }
  if (route === 'agents' && chatSession.transcript && saved.messageSelection === chatSession.transcript.key) {
    chatSession.transcript.selected ??= new Set();
    paintMessageSelection();
  } else clearMessageSelection();
  paintDetailBack();
  if (route === 'favorites') {
    rightPanel.restore(Boolean(saved.panelOpen && rightPanel.hasTabs), sameFavorites);
  } else if (route !== 'agents' || !restoreAgentTerminal(saved.agentTerminal)) {
    rightPanel.restore(route === 'agents' && Boolean(saved.panelOpen && !saved.agentTerminal), sameChat);
  }
  restoreBoardLocation(url);
  if (saved.confirmationReturn?.activity) showChatActivity(saved.confirmationReturn.id);
  else if (saved.confirmationReturn?.task?.split) taskDetails?.focusConfirmation(saved.confirmationReturn.id);
  else if (saved.confirmationReturn?.task) showKanbanTask(saved.confirmationReturn.task, null, { confirmationId: saved.confirmationReturn.id });
  else if (kanbanTaskId(url)) openWorkbenchLink(url);
  if (saved.confirmationContext) void jumpToConfirmationRequest(saved.confirmationContext);
});
mobile.addEventListener('change', () => {
  if (isAgentWorkspace()) paintWorkspace();
  else if (route === 'kanban') {
    paintTasks();
    openKanbanBoard?.reset();
  }
});
workbenchAppearance.subscribe(({ themeChanged }) => {
  if (themeChanged) {
    syncInstallTheme();
    paint();
    terminalView.updateTheme();
  }
  rightPanel.updateAppearance(themeChanged);
});
syncInstallTheme();
for (const dialog of [overlay, pickerDialog, kanbanBoardDialog, kanbanTaskDialog, settingsDialog]) {
  dialog.addEventListener('close', () => { if (disconnected) placeConnectionOverlay(); });
  dialog.addEventListener('cancel', (event) => { if (disconnected) event.preventDefault(); });
}
for (const type of ['pointerdown', 'click', 'contextmenu', 'submit', 'keydown']) {
  document.addEventListener(type, (event) => {
    if (!disconnected || event.target === disconnectedSignOut) return;
    // Keep a focused editor in place so Android IMEs can finish composing into it.
    if (type === 'keydown' && event.key !== 'Tab' && event.target === chatInput) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
}

const viewport = window.visualViewport;
const composerWrap = chatForm.closest('.composer-wrap');
function positionChatToast() {
  const viewportTop = viewport?.offsetTop ?? 0;
  const viewportBottom = Math.min(window.innerHeight, viewportTop + (viewport?.height || window.innerHeight));
  const composer = composerWrap.getBoundingClientRect();
  const bottom = composer.height ? Math.min(composer.top, viewportBottom) : viewportBottom;
  app.style.setProperty('--chat-toast-viewport-top', viewportTop + 'px');
  const toolbarHeight = parseFloat(getComputedStyle(app).getPropertyValue('--toolbar-height')) || 0;
  app.style.setProperty('--chat-toast-room', Math.max(0, bottom - viewportTop - toolbarHeight - 16) + 'px');
}
new ResizeObserver(positionChatToast).observe(composerWrap);
viewport?.addEventListener('scroll', positionChatToast);
function fitViewport() {
  const wasReduced = app.hasAttribute('data-ime');
  if (!fitVisualViewport(app, viewport) && wasReduced && document.activeElement === chatInput) invalidateComposerFocus();
  resizeComposer();
  positionChatToast();
  chatScroll.layoutChanged();
}
window.addEventListener('resize', fitViewport);
window.addEventListener('pageshow', fitViewport);
viewport?.addEventListener('resize', fitViewport);
document.addEventListener('visibilitychange', () => { if (!document.hidden) fitViewport(); });
fitViewport();
chatForm.addEventListener('pointerdown', (event) => {
  if (document.activeElement === chatInput && event.target.closest('button')) event.preventDefault();
});

function watchAppUpdates() {
  const worker = navigator.serviceWorker;
  if (!worker) return;
  function checkVersion() { worker.controller?.postMessage('workbench-version'); }
  worker.addEventListener('message', (event) => {
    if (event.source !== worker.controller) return;
    const { type, version, href } = event.data || {};
    if (signedIn && type === 'workbench-completion' && typeof href === 'string' && href.startsWith('/#')
        && completionFromHash(href.slice(1))) {
      const url = new URL(location.href);
      url.hash = href.slice(1);
      history.replaceState(history.state, '', url);
      refresh(true);
      return;
    }
    if (type !== 'workbench-version' || typeof version !== 'string') return;
    notifications.setAppUpdate(version === appVersion ? null : version);
  });
  worker.addEventListener('controllerchange', checkVersion);
  return worker.register('/sw.js', { updateViaCache: 'none' }).then((registration) => {
    checkVersion();
    let lastCheck = Date.now();
    function check() {
      if (document.hidden || !navigator.onLine || Date.now() - lastCheck < 30_000) return;
      lastCheck = Date.now();
      registration.update().catch(() => {});
    }
    setInterval(check, 60_000);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('online', check);
    return registration;
  }).catch(() => null);
}

const appWorker = watchAppUpdates();
if (logoutPending) paintPendingLogout();
const checkConnection = monitorGateway(connectionChanged, () => authGeneration, () => signedIn || logoutPending);
byId('session-startup-retry').addEventListener('click', async ({ currentTarget }) => {
  currentTarget.disabled = true;
  showStartupStatus(logoutPending ? 'signOutPending' : 'sessionChecking');
  try { await checkConnection(); }
  finally { currentTarget.disabled = false; }
});
function refreshBoard() {
  if (signedIn && !disconnected && route === 'kanban' && !document.hidden) taskList.refresh();
  taskDetails?.refresh();
  if (kanbanTaskSheet.isOpen) kanbanTaskView?.refresh();
}
function refreshActivity() {
  if (signedIn && route === 'agents' && supportsChat() && (opened || !mobile.matches)) {
    loadHistory();
    refreshChatStatus();
    if (!disconnected) chatQueue.refresh();
  }
  if (!disconnected && mainSheet.isOpen) openChatActivity?.refresh?.();
}
document.addEventListener('visibilitychange', () => {
  const view = chatSession.view;
  if (!view?.commandResult?.interactive) return;
  if (document.hidden) paintCommandDialog(view, null);
  else refreshChatStatus(true);
});
window.dispatchEvent(new Event('workbench-shell-ready'));
