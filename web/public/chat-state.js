import { AgentRole, agentRole, agentRoleLabel, agentRoleTitle, isDirectionOwner } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';
import { parseQuotedPrompt, quotedPrompt, validQuote } from './chat-quote.js?v=WORKBENCH_CACHE_VERSION';

const draftPrefix = 'workbench-chat-v1/draft/';
const unsentBadgePrefix = 'workbench-chat-v1/unsent-badge/';
const deliveryPrefix = 'workbench-chat-v1/delivery/';
const profilePrefix = 'workbench-chat-v1/observed-profile/';
const settingsPrefix = 'workbench-chat-v1/settings/';
const privateStorageKey = (key) => [draftPrefix, deliveryPrefix, settingsPrefix, unsentBadgePrefix, profilePrefix].some((prefix) => key.startsWith(prefix));

export function storedExecutorDraft(storage, keys) {
  try {
    for (const key of keys) {
      // These records exist only while there is input to keep. Even malformed
      // data for the exact conversation cannot attest that its draft is empty.
      if (storage.getItem(draftPrefix + key) !== null || storage.getItem(settingsPrefix + key) !== null) return 'draft';
    }
    for (const key of Object.keys(storage).filter((key) => key.startsWith(deliveryPrefix))) {
      const entry = JSON.parse(storage.getItem(key));
      if (typeof entry?.key !== 'string') return 'unknown';
      if (keys.includes(entry.key)) return 'draft';
    }
    return 'clear';
  } catch { return 'unknown'; }
}
export const deliveryUncertain = (entry) => Boolean(entry?.uncertain || entry?.errorCode === 'trae_queue_unconfirmed');

// Older connectors advertised only machine-wide Codex controls. The explicit
// conversation contract takes precedence, including an empty capability list.
export function chatFeatures(agent, machine) {
  if (!(agent?.chat ?? agent?.structured)) return {};
  if (agent.chatFeatures) return agent.chatFeatures;
  if (agent.conversation === 'terminal') {
    if (agent.exited || agent.stale || !agent.pane?.key || !Array.isArray(machine?.agents)) return {};
    const matches = machine.agents.filter((candidate) => candidate !== agent
      && !candidate.exited && !candidate.stale
      && candidate.id === agent.id
      && candidate.kind === agent.kind
      && candidate.conversation === 'terminal'
      && candidate.pane?.key === agent.pane.key
      && (agent.thread || null) === (candidate.thread || null)
      && candidate.chatFeatures);
    return matches.length === 1 ? matches[0].chatFeatures : {};
  }
  return { model: true, permission: true, commands: true, skills: true, interrupt: true, sendWhileWorking: true,
    images: Boolean(machine?.imagePrompts), speed: Boolean(machine?.chatSpeed), queue: Boolean(machine?.chatQueue) };
}

function normalizeText(text) {
  return text.replace(/\r\n?/g, '\n').trim();
}

function sameImages(left = [], right = []) {
  return left.length === right.length && left.every((image, index) => image.content === right[index].content);
}

function matchingDelivery(entries, message) {
  const text = normalizeText(quotedPrompt(message.text, message.quote));
  const images = message.images || 0;
  const time = Date.parse(message.time);
  let selected = -1;
  let closest = -Infinity;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.deferAgy || text !== entry.match || images !== (entry.images?.length || 0)) continue;
    const eligible = entry.after === null
      ? entry.state !== 'sending' && time >= entry.startedAt
      : message.id >= entry.after;
    // Older pages may arrive after newer ones. Claim the closest preceding receipt.
    const offset = entry.after ?? -1;
    if (!eligible || offset <= closest) continue;
    closest = offset;
    selected = index;
  }
  return selected;
}

export function normalizeHistoryMessage(message) {
  const { role, images } = message;
  if (role !== 'user') return message;
  let { text } = message;
  if (Array.isArray(message.imagePlaceholderIds)) {
    for (const [index, id] of message.imagePlaceholderIds.entries()) {
      const label = `[Image #${id}]`;
      if (!text.startsWith(label)) return message;
      text = text.slice(label.length);
      if (index + 1 < message.imagePlaceholderIds.length) text = text.replace(/^ /, '');
    }
  } else {
    // Older connectors report the native Codex-style prefix with spaces.
    for (let index = 1; Number.isSafeInteger(images) && index <= images; index++) {
      const label = '[Image #' + index + ']';
      if (index === images && text === label) return { ...message, text: '' };
      if (!text.startsWith(label + ' ')) return message;
      text = text.slice(label.length + 1);
    }
  }
  const reply = parseQuotedPrompt(text);
  if (reply && reply.quote.id < message.id && (reply.text.trim() || images)) return { ...message, ...reply };
  return text === message.text ? message : { ...message, text };
}

const noticeLabels = {
  system: 'workbenchSystemMessage',
  managerTicket: 'workbenchManagerTicket',
  inbox: 'workbenchInboxNotice',
  watch: 'workbenchWatch',
  workspaceNotice: 'workbenchWorkspaceNotice',
  terminalNotice: 'workbenchTerminalNotice',
  handoff: 'workbenchHandoff',
};
const directionNoticeLabels = {
  'assignment update': 'workbenchAssignmentUpdate',
  'scope update': 'workbenchScopeUpdate',
  review: 'workbenchReview',
  note: 'workbenchDirectionNote',
};

export function workbenchMessage(message, direction, agents, t) {
  const metadata = message.workbench;
  const kind = metadata?.kind;
  if (kind === 'bracketNotice' && message.role === 'user' && typeof metadata.title === 'string' && metadata.title
      && Number.isSafeInteger(metadata.headerLength) && metadata.headerLength > 0 && metadata.headerLength < message.text?.length) {
    return { kind: 'notice', title: metadata.title, headerLength: metadata.headerLength };
  }
  if (message.role !== 'workbench' || !kind) return null;
  if (kind === 'task' && Number.isSafeInteger(metadata.id) && metadata.id > 0
      && typeof metadata.title === 'string' && metadata.title) return metadata;
  if (kind === 'confirmation') return metadata;
  if (kind === 'hookPrompt' && typeof metadata.runId === 'string' && metadata.runId) {
    return { kind: 'notice', labelKey: 'workbenchCodexHookPrompt', runId: metadata.runId };
  }
  if (kind === 'turnInterrupted') return { kind, labelKey: 'workbenchTurnInterrupted' };
  if (kind === 'watch' && !(typeof metadata.title === 'string' && metadata.title)) return null;
  if (Object.hasOwn(noticeLabels, kind)) return {
    kind: 'notice', labelKey: noticeLabels[kind], title: kind === 'handoff' && metadata.taskId
      ? t('kanbanNotice', { id: metadata.taskId }) : metadata.title,
    ...(kind === 'inbox' && { author: 'Inbox', fromLabelKey: 'workbenchNoticeFrom' }),
  };
  if (!['report', 'assignment', 'directionNotice'].includes(kind)) {
    // Only a projected Workbench row can use the generic fallback, never pasted JSON.
    return message.text?.trim() ? { kind: 'notice', labelKey: noticeLabels.system } : null;
  }

  const title = (value) => typeof value === 'string' && !/^%\d+$/.test(value.trim()) ? value.trim() : '';
  function author(member, fallbackRole = AgentRole.Executor) {
    const label = title(member.title);
    if (label) return agentRoleTitle(t, label, fallbackRole);
    if (!direction || typeof member.pane !== 'string' || !/^%\d+$/.test(member.pane)) return agentRoleLabel(t, fallbackRole);
    const matches = agents.filter((agent) => agent.direction === direction && agent.pane?.pane === member.pane
      && !agent.stale && !agent.exited);
    if (matches.length !== 1) return agentRoleLabel(t, fallbackRole);
    const role = agentRole(matches[0]) || fallbackRole;
    return agentRoleTitle(t, title(matches[0].title), role) || agentRoleLabel(t, role);
  }

  if (kind === 'report') return { kind, author: author(metadata) };
  if (kind === 'assignment') return metadata.source === 'user'
    ? { kind, source: 'user' }
    : { kind, author: author(metadata, AgentRole.Owner) };
  const labelKey = Object.hasOwn(directionNoticeLabels, metadata.type)
    ? directionNoticeLabels[metadata.type] : directionNoticeLabels.note;
  return { kind: 'notice', labelKey, author: author(metadata, AgentRole.Owner) };
}

export function isWorkbenchInbox(agent) {
  return isDirectionOwner(agent) && (agent.session === 'Inbox' || agent.title === 'Inbox');
}

export function workbenchMessageSender(row, recipient, agents) {
  const message = row.workbench;
  if (row.role !== 'workbench' || !recipient || !['assignment', 'report', 'directionNotice', 'inbox'].includes(message?.kind)) return null;
  const fromInbox = (message.kind === 'assignment' && message.source === 'inbox') || message.kind === 'inbox';
  const toInbox = message.kind === 'report' && isWorkbenchInbox(recipient);
  const title = typeof message.title === 'string' ? message.title.trim() : '';
  const matches = agents.filter((agent) => {
    if (agent.id === recipient.id || !agent.pane?.key || agent.stale || agent.exited) return false;
    if (fromInbox) return isWorkbenchInbox(agent);
    if (!/^%\d+$/.test(message.pane || '') || agent.pane.pane !== message.pane) return false;
    if (message.senderThread && (agent.taskThread || agent.thread) !== message.senderThread) return false;
    return Boolean(recipient.direction && agent.direction === recipient.direction)
      || Boolean(toInbox && title && isDirectionOwner(agent) && agent.title === title);
  });
  return matches.length === 1 ? matches[0] : null;
}

function settingParts({ model, effort, label, permission, permissionLabelKey }) {
  return {
    model: model ? { model, ...(effort !== undefined && { effort }), ...(label !== undefined && { label }) } : undefined,
    permission: permission ? { permission, ...(permissionLabelKey !== undefined && { permissionLabelKey }) } : undefined,
  };
}

function queuedSettings(model, permission) {
  if (model || permission) return { model, permission, payload: { ...model, ...permission } };
}

export class ChatState {
  #storage;
  #onUnsentChange;
  #drafts = new Map();
  #deliveries = new Map();
  #restoredSent = new WeakSet();
  #unsent = new Set();
  #pendingSettings = new Map();
  #models = new Map();
  #permissions = new Map();

  constructor(storage, onUnsentChange) {
    this.#storage = storage;
    this.#onUnsentChange = onUnsentChange;
  }

  #persist(key, value) {
    try {
      if (value) this.#storage().setItem(key, JSON.stringify(value));
      else this.#storage().removeItem(key);
      return true;
    } catch { return false; }
  }

  clear() {
    this.#drafts.clear();
    this.#deliveries.clear();
    this.#pendingSettings.clear();
    this.#models.clear();
    this.#permissions.clear();
    if (this.#unsent.size) {
      this.#unsent.clear();
      this.#onUnsentChange?.();
    }
  }

  forget() {
    this.clear();
    try {
      const storage = this.#storage();
      for (const key of Object.keys(storage)) {
        if (privateStorageKey(key)) storage.removeItem(key);
      }
    } catch {}
  }

  restore(unconfirmedMessage, interruptedMessage = unconfirmedMessage, uncertainErrors = [], queueUnconfirmed = unconfirmedMessage) {
    this.clear();
    try {
      const storage = this.#storage();
      for (const key of Object.keys(storage)) {
        if (!privateStorageKey(key)) continue;
        let value;
        try { value = JSON.parse(storage.getItem(key)); } catch { continue; }
        if (key.startsWith(settingsPrefix)) {
          if (value?.model || value?.permission) {
            const { model, permission } = settingParts(value);
            this.#pendingSettings.set(key.slice(settingsPrefix.length), queuedSettings(model, permission));
          }
          continue;
        }
        if (typeof value?.text !== 'string') continue;
        if (!validQuote(value.quote)) delete value.quote;
        if (key.startsWith(draftPrefix)) {
          if (value.text || value.images?.length || value.quote) this.#drafts.set(key.slice(draftPrefix.length), value);
          continue;
        }
        if ((!value.text && !value.images?.length) || key !== deliveryPrefix + value.id || typeof value.key !== 'string'
            || !['sending', 'sent', 'failed'].includes(value.state)) continue;
        if (value.state === 'sending') {
          value.state = 'failed';
          value.uncertain = !value.deferAgy && value.attempted !== false;
          value.error = value.deferAgy && value.attempted ? queueUnconfirmed
            : value.uncertain ? unconfirmedMessage : interruptedMessage;
        }
        if (value.state === 'failed' && value.attempted === undefined && !value.errorCode
            && uncertainErrors.includes(value.error)) value.uncertain = true;
        if (value.state === 'sent') this.#restoredSent.add(value);
        this.#queue(value.key).entries.push(value);
      }
      for (const [key, queue] of this.#deliveries) {
        queue.entries.sort((a, b) => a.startedAt - b.startedAt);
        const failed = queue.entries.findLast((entry) => entry.state === 'failed');
        if (failed && !this.#drafts.has(key)) this.saveDraft(key, failed.text, failed.id, failed.images, failed.quote);
      }
      for (const key of this.#drafts.keys()) this.#syncUnsent(key);
      for (const key of this.#deliveries.keys()) this.#syncUnsent(key);
    } catch {}
  }

  hasUnsent(key) { return this.#unsent.has(key); }

  #syncUnsent(key) {
    const draft = this.#drafts.get(key);
    const unsent = Boolean(draft?.text.trim() || draft?.images?.length
      || this.deliveries(key).some(({ state }) => state === 'failed'));
    if (unsent === this.#unsent.has(key)) return;
    if (unsent) this.#unsent.add(key);
    else this.#unsent.delete(key);
    this.#onUnsentChange?.(key);
  }

  draft(key) { return this.#drafts.get(key)?.text || ''; }
  draftImages(key) { return this.#drafts.get(key)?.images || []; }
  draftQuote(key) { return this.#drafts.get(key)?.quote; }

  draftVersion(key) { return this.#drafts.get(key); }

  hasUnpersistedInput(key) {
    const draft = this.#drafts.get(key);
    const entries = this.deliveries(key);
    if (!draft && !entries.length) return false;
    try {
      const storage = this.#storage();
      return Boolean(draft && storage.getItem(draftPrefix + key) !== JSON.stringify(draft))
        || entries.some((entry) => storage.getItem(deliveryPrefix + entry.id) !== JSON.stringify(entry));
    } catch { return true; }
  }

  #setDraft(key, draft) {
    if (draft) this.#drafts.set(key, draft);
    else this.#drafts.delete(key);
    this.#persist(draftPrefix + key, draft);
    this.#syncUnsent(key);
  }

  saveDraft(key, text, retry, images = this.draftImages(key), quote = this.draftQuote(key)) {
    const draft = text || images.length || quote ? {
      text, retry, ...(images.length && { images }), ...(quote && { quote }),
    } : undefined;
    this.#setDraft(key, draft);
  }

  clearDraft(key) { this.saveDraft(key, '', undefined, [], null); }

  settings(key) {
    const pendingVersion = this.#pendingSettings.get(key) ?? null;
    return { pending: pendingVersion?.payload, pendingVersion, model: this.#models.get(key), permission: this.#permissions.get(key) };
  }

  pendingVersionFor(key, settings) {
    const current = this.#pendingSettings.get(key);
    if (!current || !settings) return null;
    const { model, permission } = current;
    return {
      model: model?.model === settings.model && model?.effort === settings.effort ? model : undefined,
      permission: permission?.permission === settings.permission ? permission : undefined,
    };
  }

  observeModel(key, model) { this.#models.set(key, model); }

  // Keep only observed fields, never queued changes or permission credentials.
  restoredProfile(key, target, status) {
    if (!target.thread) return;
    const storageKey = profilePrefix + key;
    let previous;
    try { previous = JSON.parse(this.#storage().getItem(storageKey)); } catch { return; }
    const identity = target.agent + '/' + target.pane;
    if (!status) return previous?.identity && previous.identity !== identity ? { waiting: true } : undefined;
    const current = { identity };
    const changed = [];
    for (const field of ['model', 'effort', 'permission']) {
      const value = field === 'permission' ? status.permission?.mode || status.permission?.id : status[field];
      if (typeof value === 'string' && value) current[field] = value;
      else if (previous?.identity === identity && previous[field]) current[field] = previous[field];
      if (previous?.identity !== identity && previous?.[field] && previous[field] !== current[field]) changed.push(field);
    }
    if (changed.length) return { previous, current, changed };
    if (Object.keys(current).length > 1 && JSON.stringify(previous) !== JSON.stringify(current)) this.#persist(storageKey, current);
  }

  acknowledgeProfile(key, current) {
    return this.#persist(profilePrefix + key, current);
  }

  observeSettings(key, { model, effort, label, speed, models, permission }) {
    if (model) this.observeModel(key, { model, effort, speed, label: label || models?.find((item) => item.id === model)?.label || model });
    if (permission?.mode) this.#permissions.set(key, permission);
  }

  #setPending(key, pending) {
    if (pending) this.#pendingSettings.set(key, pending);
    else this.#pendingSettings.delete(key);
    this.#persist(settingsPrefix + key, pending?.payload);
  }

  queueSettings(key, changes) {
    const current = this.#pendingSettings.get(key);
    const { model, permission } = settingParts(changes);
    this.#setPending(key, queuedSettings(model ?? current?.model, permission ?? current?.permission));
  }

  acceptQueuedSettings(key, version) {
    if (!version) return;
    const current = this.#pendingSettings.get(key);
    this.#setPending(key, queuedSettings(current?.model === version.model ? undefined : current?.model,
      current?.permission === version.permission ? undefined : current?.permission));
  }

  applySettings(key, { model, effort, label, permission }, pendingVersion = this.#pendingSettings.get(key)) {
    const pending = this.#pendingSettings.get(key);
    let pendingModel = pending?.model;
    let pendingPermission = pending?.permission;
    if (model) {
      const current = this.#models.get(key);
      this.observeModel(key, { model, effort, label, speed: current?.model === model ? current.speed : undefined });
      if (pendingModel === pendingVersion?.model) pendingModel = undefined;
    }
    if (permission && pendingPermission === pendingVersion?.permission) pendingPermission = undefined;
    this.#setPending(key, queuedSettings(pendingModel, pendingPermission));
  }

  promote(previous, key, target, previousTarget) {
    if (previous === key) return;
    for (const records of [this.#models, this.#permissions]) {
      if (!records.has(previous)) continue;
      records.set(key, records.get(previous));
      records.delete(previous);
    }
    const pending = this.#pendingSettings.get(previous);
    if (pending) {
      const existing = this.#pendingSettings.get(key);
      this.#setPending(key, existing ? queuedSettings(existing.model ?? pending.model, existing.permission ?? pending.permission) : pending);
      this.#setPending(previous, undefined);
    }
    const draft = this.#drafts.get(previous);
    if (draft) {
      if (!this.#drafts.has(key)) this.#setDraft(key, draft);
      this.clearDraft(previous);
    }
    const queue = this.#deliveries.get(previous);
    if (queue) {
      for (const entry of queue.entries) {
        entry.key = key;
        if (entry.target && ['node', 'agent', 'pane', 'thread'].every((field) => entry.target[field] === previousTarget?.[field])) {
          entry.target = target;
        }
        this.#persist(deliveryPrefix + entry.id, entry);
      }
      const current = this.#deliveries.get(key);
      if (current) {
        current.entries.push(...queue.entries);
        current.entries.sort((a, b) => a.startedAt - b.startedAt);
        for (const id of queue.matched) current.matched.add(id);
      } else this.#deliveries.set(key, queue);
      this.#deliveries.delete(previous);
    }
    this.#syncUnsent(previous);
    this.#syncUnsent(key);
  }

  #queue(key) {
    let queue = this.#deliveries.get(key);
    if (!queue) {
      queue = { entries: [], matched: new Set() };
      this.#deliveries.set(key, queue);
    }
    return queue;
  }

  deliveries(key) { return this.#deliveries.get(key)?.entries || []; }

  *failedDeliveries() {
    for (const { entries } of this.#deliveries.values()) {
      for (const entry of entries) if (entry.state === 'failed') yield entry;
    }
  }

  visibleDeliveries(key, lastUser, { before, firstMessageTime, loading } = {}) {
    // Codex may record several inputs as one user message. Keep unmatched
    // receipts for reconciliation when older pages are opened. The latest page
    // can contain only replies and notices, with no user row to compare against.
    const userTime = Date.parse(lastUser?.time);
    return this.deliveries(key).filter((entry) => {
      if (entry.state !== 'sent' || entry.queued) return true;
      if (loading && this.#restoredSent.has(entry)) return false;
      if (Number.isSafeInteger(entry.after)) return !(lastUser?.id >= entry.after || before > entry.after);
      return !(userTime >= entry.startedAt || (before > 0 && firstMessageTime > entry.startedAt));
    });
  }

  failedDelivery(key, text, images, quote) {
    const match = normalizeText(quotedPrompt(text, quote));
    const matches = this.deliveries(key).filter((entry) =>
      entry.state === 'failed' && entry.text === text && entry.match === match && sameImages(entry.images, images));
    return matches.findLast(deliveryUncertain) || matches.at(-1);
  }

  beginDelivery(key, { text, images = [], quote, previous, settings, queueTurnId, steerTurnId, followUp, deferAgy, after, replaceDraft, target }) {
    const entries = this.deliveries(key);
    if (previous && (deliveryUncertain(previous) || previous.state !== 'failed' || !entries.includes(previous))) return null;
    let entry = previous ?? { id: crypto.randomUUID(), key, text, match: normalizeText(quotedPrompt(text, quote)),
      ...(images.length && { images }), ...(quote && { quote }), ...(queueTurnId && { queueTurnId }), ...(steerTurnId && { steerTurnId }), ...(followUp && { followUp }) };
    if (previous && deferAgy) entry = { ...previous };
    entry.target ??= target;
    if (deferAgy) entry.deferAgy = deferAgy;
    if (entry.queueUnavailable) {
      if (queueTurnId) entry.queueTurnId = queueTurnId;
      else delete entry.queueTurnId;
      delete entry.queueUnavailable;
    }
    // A retry uses the original payload even if a newer setting is queued.
    if (!Object.hasOwn(entry, 'settings')) entry.settings = settings ? { ...settings } : null;
    entry.state = 'sending';
    entry.attempted = false;
    entry.startedAt = Date.now();
    entry.after = after;
    if (entry.deferAgy && !this.#persist(deliveryPrefix + entry.id, entry)) return null;
    if (previous) entries.splice(entries.indexOf(previous), 1);
    this.#queue(key).entries.push(entry);
    if (!entry.deferAgy) this.#persist(deliveryPrefix + entry.id, entry);
    const clearDraft = replaceDraft || this.#drafts.get(key)?.retry === entry.id;
    if (clearDraft) this.clearDraft(key);
    else this.#syncUnsent(key);
    return { entry, clearDraft };
  }

  markAttempted(entry) {
    entry.attempted = true;
    this.#persist(deliveryPrefix + entry.id, entry);
  }

  sent(entry, { after, submittedAt, queued, protocolReceipt }) {
    const entries = this.deliveries(entry.key);
    const index = entries.indexOf(entry);
    if (index < 0) return;
    if (entry.deferAgy && queued === true) {
      // The node now owns the queued message across browser reloads.
      entries.splice(index, 1);
      this.#persist(deliveryPrefix + entry.id, null);
      this.#syncUnsent(entry.key);
      return;
    }
    entry.state = 'sent';
    if (protocolReceipt?.requestId === entry.id) entry.protocolReceipt = protocolReceipt;
    if (queued === true) entry.queued = true;
    if (Number.isSafeInteger(after) && after >= 0) entry.after = after;
    if (Number.isFinite(submittedAt)) entry.startedAt = submittedAt;
    this.#persist(deliveryPrefix + entry.id, entry);
    this.#syncUnsent(entry.key);
  }

  failed(entry, message, code, uncertain = false) {
    if (!this.deliveries(entry.key).includes(entry)) return false;
    entry.state = 'failed';
    entry.error = message;
    entry.errorCode = code;
    entry.uncertain = uncertain;
    // The connector only reports this code before creating a native queue
    // attempt. Keep the turn and request ID for every ambiguous outcome.
    if (entry.queueTurnId && code === 'trae_queue_unavailable') entry.queueUnavailable = true;
    this.#persist(deliveryPrefix + entry.id, entry);
    if (!this.#drafts.has(entry.key)) this.saveDraft(entry.key, entry.text, entry.id, entry.images ?? [], entry.quote);
    else this.#syncUnsent(entry.key);
    return true;
  }

  discardFailed(entry) {
    if (entry.state !== 'failed') return null;
    const queue = this.#deliveries.get(entry.key);
    const index = queue?.entries.indexOf(entry) ?? -1;
    if (index < 0) return null;
    queue.entries.splice(index, 1);
    if (!queue.entries.length) this.#deliveries.delete(entry.key);
    this.#persist(deliveryPrefix + entry.id, null);
    const draftCleared = this.#drafts.get(entry.key)?.retry === entry.id;
    if (draftCleared) this.clearDraft(entry.key);
    else this.#syncUnsent(entry.key);
    return { draftCleared };
  }

  reconcile(key, messages, onMatch) {
    const queue = this.#deliveries.get(key);
    const result = { changed: false, draftCleared: false };
    if (!queue?.entries.length) return result;
    for (const message of messages) {
      if (message.role !== 'user' || queue.matched.has(message.id)) continue;
      const index = matchingDelivery(queue.entries, message);
      if (index < 0) continue;
      if (message.imageFallback) {
        if (queue.entries[index].state !== 'sent') continue;
        // The sending browser may still have the attachment from an older
        // connector. Keep that receipt so reload can restore the preview.
        onMatch?.(message, queue.entries[index]);
        queue.matched.add(message.id);
        result.changed = true;
        continue;
      }
      const [entry] = queue.entries.splice(index, 1);
      onMatch?.(message, entry);
      this.#persist(deliveryPrefix + entry.id, null);
      if (this.#drafts.get(key)?.retry === entry.id) {
        this.clearDraft(key);
        result.draftCleared = true;
      }
      queue.matched.add(message.id);
      result.changed = true;
    }
    if (!queue.entries.length) this.#deliveries.delete(key);
    this.#syncUnsent(key);
    return result;
  }
}
