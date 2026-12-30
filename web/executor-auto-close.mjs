import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hasThread } from './history.mjs';
import { directionMemberKind, DirectionMemberKind } from './public/agent-roles.js';
import { Failure, readJson, writeJson } from './state.mjs';

const paneKey = /^\d+(?:\.\d+){3}$/;
const agentId = /^agent-[a-f0-9]{24}$/;
const closedStatuses = new Set(['closed', 'ended', 'replaced']);
const exitStatuses = new Set(['closed', 'ended']);
const pendingStatuses = new Set(['closing', 'waiting-exit']);
const viewTimeout = 45_000;
const forceReviewTimeout = 90_000;
const eligibleShape = (agent) => [DirectionMemberKind.WindowAgent, DirectionMemberKind.SubdirectionOwner].includes(directionMemberKind(agent))
  && Boolean(agent.direction && agent.pane?.key) && !agent.exited && !agent.stale;
const executorThread = (agent) => agent.taskThread || agent.thread;
const sameInstance = (left, right) => left?.id === right?.id && left?.pane?.key === right?.pane?.key
  && left?.direction === right?.direction && left?.thread === right?.thread
  && left?.instanceStartedAt === right?.instanceStartedAt && executorThread(left) === executorThread(right);
const block = (message) => new Failure(409, message);

export class ExecutorAutoClose {
  #state;
  #fault;
  #run;
  #stopping = false;
  #seen = new Map();
  #forceReviews = new Map();

  constructor(directory, { local, roster, reserve, viewed, changed, nodeOnline, enabled, now = Date.now }) {
    Object.assign(this, { local, roster, reserve, viewed, changed, nodeOnline, enabled, now });
    this.path = join(directory, 'executor-auto-close.json');
    try {
      const state = readJson(this.path, { version: 1, since: now(), legacy: {}, views: {}, cases: {} });
      if (state?.version !== 1 || !Number.isSafeInteger(state.since) || state.since <= 0
          || !['legacy', 'views', 'cases'].every((key) => state[key] && !Array.isArray(state[key])
            && typeof state[key] === 'object')) throw new Error('Invalid executor close state.');
      this.#save(state);
    } catch {
      this.#fault = 'The durable Executor close and browser draft state could not be read or saved.';
    }
  }

  #save(state) {
    writeJson(this.path, state, { durable: true });
    if (state.cases !== this.#state?.cases) {
      this.roster.setPendingForceExits(Object.values(state.cases)
        .filter(({ state, manual, target }) => manual?.forced && target && pendingStatuses.has(state))
        .map(({ target }) => target));
    }
    this.#state = state;
  }

  #canProtect(agent) {
    return eligibleShape(agent) && agent.kind === 'codex'
      && Number.isSafeInteger(agent.instanceStartedAt);
  }

  workspace(result, protocol) {
    const machine = result.nodes.find(({ id }) => id === 'local');
    if (!machine) return;
    // An already open page can switch to history after an exit even when a
    // manual Force quit keeps the Executor out of the ended list.
    const exits = Object.values(this.#state?.cases || {})
      .filter(({ state, target }) => target && exitStatuses.has(state))
      .map(({ target, task, executor }) => ({ agent: target.agent, pane: target.pane, task, thread: executor.thread }));
    if (exits.length) machine.executorExits = exits;
    const clientsCanGuard = protocol === '1' || protocol === '2';
    const agents = [...(machine.agents || []), ...(machine.pinnedAgents || [])].filter((agent) => this.#canProtect(agent));
    const protectedPanes = new Set(agents.map((agent) => agent.pane.key));
    for (const key of ['agents', 'pinnedAgents']) {
      if (!machine[key]) continue;
      machine[key] = machine[key].map((agent) => {
        if (!protectedPanes.has(agent.pane?.key)) return agent;
        // Inventory and terminal clients can still read these records. A page
        // without the view protocol cannot open a structured editor from them.
        return clientsCanGuard ? { ...agent, executorViewGuard: true, ...(protocol === '2' && { executorDraftReview: true }) }
          : { ...agent, chat: false, structured: false };
      });
    }
  }

  view(input, principal, closing) {
    if (this.#fault) throw new Failure(503, this.#fault);
    const { pane, agent, thread, view, hold, protocol, evidence, report, recovery } = input;
    const modern = protocol === 2;
    if (!paneKey.test(pane || '') || !agentId.test(agent || '') || !hasThread(view) || typeof hold !== 'boolean'
        || (protocol !== undefined && !modern) || (report !== undefined && (!modern || report !== true))
        || (recovery !== undefined && (recovery !== true || report !== true))
        || (modern && !(hold ? ['open', 'draft', 'unknown', 'unsaved', 'busy', 'paused'].includes(evidence) : evidence === 'clear'))
        || (modern && ['paused', 'busy'].includes(evidence) && recovery)) {
      throw new Failure(400, 'Choose an Executor conversation and browser view.');
    }
    const current = this.#state.views[view];
    if (current && (current.pane !== pane || current.agent !== agent || current.principal !== principal
        || (current.protocol === 2) !== modern || (current.thread && thread && current.thread !== thread))) {
      throw block('The browser view belongs to another Executor conversation.');
    }
    if (hold && this.exited(input)) throw new Failure(409, 'This Executor has exited.', 'executor_exited');
    const closingError = hold && closing
      && new Failure(409, 'The Executor is closing. Reopen its history in a moment.', 'executor_closing');
    // An existing editor can still report protection during the close
    // reservation. The rejection tells it to stop taking new input.
    if (closingError && !(current && report && !recovery && ['draft', 'unsaved', 'busy'].includes(evidence))) throw closingError;
    if (hold && report && !current) return { missing: true };
    if (!hold && !current) return {};
    if (recovery && current?.evidence === 'unsaved') {
      throw block('This browser had input that could not be saved. Review the original browser before closing.');
    }
    const now = this.now();
    if (hold && !recovery) this.#seen.set(view, now);
    const conversation = current?.thread || (hasThread(thread) ? thread : undefined);
    // Keep the persisted heartbeat within the margin between the browser's
    // editing lease and the gateway timeout, including across gateway restarts.
    const recent = hold && current && (!modern || (current.evidence === evidence && current.thread === conversation
        && (recovery || now - current.at < 10_000)));
    if (!recent) {
      const views = { ...this.#state.views };
      if (hold) views[view] = { pane, agent, principal, at: recovery ? current?.at : now,
        ...(modern && { protocol, evidence, thread: conversation }) };
      else {
        this.#seen.delete(view);
        delete views[view];
      }
      this.#save({ ...this.#state, views });
    }
    if (closingError) throw closingError;
    return {};
  }

  #browserEvidence(agent, { manual = false, force = false } = {}) {
    const pane = agent.pane.key;
    const historical = [];
    const blockers = [];
    const savedDrafts = [];
    if (agent.instanceStartedAt <= this.#state.since) historical.push('older-executor');
    if (this.#state.legacy[pane]) historical.push('older-browser');
    for (const [id, view] of Object.entries(this.#state.views)) {
      const samePane = view.pane === pane;
      const sameThread = view.thread && [agent.thread, executorThread(agent)].includes(view.thread);
      if (!samePane && !sameThread) continue;
      const lastSeen = this.#seen.get(id) ?? view.at;
      const live = lastSeen !== undefined && this.now() - lastSeen < viewTimeout;
      if (view.evidence === 'draft' || view.evidence === 'unsaved') {
        if (!force || view.evidence === 'unsaved') {
          blockers.push(view.evidence);
          continue;
        }
        savedDrafts.push(id);
      }
      if (manual) {
        if (live && view.evidence === 'busy') blockers.push('busy');
        else if (live && samePane && view.agent === agent.id && view.evidence === 'unknown') blockers.push('unverified');
      } else if (view.evidence === 'unknown' || view.evidence === 'paused') {
        blockers.push('unverified');
      } else if (live) blockers.push('viewing');
      else if (view.protocol === 2) blockers.push('disconnected');
      else historical.push('older-view');
    }
    const operation = this.viewed(pane);
    if (operation) blockers.push(operation === 'busy' ? 'busy' : 'terminal');
    return { historical: manual ? [] : [...new Set(historical)], blockers: [...new Set(blockers)], savedDrafts: savedDrafts.sort() };
  }

  #browserBlock(evidence) {
    const reason = [...evidence.blockers, ...evidence.historical][0];
    return ({
      draft: 'A browser reports an unsent draft for this Executor.',
      unsaved: 'A browser has input it could not save. Save or copy it there before using Force quit.',
      viewing: 'A browser still has the Executor conversation open for editing.',
      busy: 'A browser is still preparing or sending input for this Executor.',
      disconnected: 'A disconnected browser has unverified input. Reconnect that browser to verify its drafts.',
      unverified: 'A browser could not verify its saved input. Review that browser’s drafts before closing.',
      terminal: 'The Executor terminal is being viewed or has input control.',
      'older-executor': 'This Executor predates browser draft protection.',
      'older-browser': 'This pane was exposed to a browser that cannot verify its local drafts.',
      'older-view': 'An older browser could not confirm whether it left a draft.',
    })[reason];
  }

  #record(candidate, state, reason, target, manual) {
    const key = String(candidate.task);
    const before = this.#state.cases[key];
    const sameTarget = before?.target?.agent === target?.agent && before?.target?.pane === target?.pane;
    if (before?.state === state && before.reason === reason && before.revision === candidate.revision && sameTarget) return;
    const record = { task: candidate.task, revision: candidate.revision, executor: candidate.executor,
      owner: candidate.owner, state, reason, ...(target && { target }), at: this.now() };
    if (before?.revision === candidate.revision && sameTarget) {
      if (before.draftReview) record.draftReview = before.draftReview;
      manual ||= before.manual;
    }
    if (manual) record.manual = manual;
    this.#save({ ...this.#state, cases: { ...this.#state.cases, [key]: record } });
  }

  async #close(candidate, target, original, manual, authorize) {
    const pane = target.pane;
    const release = this.reserve(pane);
    let attempted = false;
    const recordedManual = manual && { principal: manual.principal, ...(manual.force && { forced: true }) };
    try {
      const inventory = await this.local.request('catalog', { fresh: true });
      const agent = inventory.agents?.find(({ id }) => id === original.id);
      if (!inventory.snapshotAvailable || inventory.catalogStale || !sameInstance(agent, original)
          || !this.#canProtect(agent) || (!manual?.force && !['done', 'idle'].includes(agent.state))) {
        throw block('The original Executor changed or has active work.');
      }
      const assignments = await this.local.directionAssignments();
      if (!Array.isArray(assignments)) throw block('The direction assignments could not be verified.');
      const placement = assignments.find((entry) => entry.executorNode === 'local' && entry.executorThread === executorThread(agent));
      if (placement?.ownerNode !== 'local' || placement.ownerDirection !== agent.direction || (!manual?.force && placement.active)) {
        throw block('The Executor assignment changed or still has unfinished work.');
      }
      const history = await this.local.request('history', { thread: agent.thread, archivedKind: agent.kind });
      if (!history?.messages?.length) throw block('The Executor history could not be read from its archive.');
      const evidence = this.#browserEvidence(agent, { manual: Boolean(manual), force: Boolean(manual?.force) });
      const reason = this.#browserBlock(evidence);
      if (reason) throw block(reason);
      if (manual?.force && JSON.stringify(evidence.savedDrafts) !== JSON.stringify(manual.savedDrafts)) {
        throw block('Browser draft evidence changed. Review Force quit again.');
      }
      authorize?.();
      this.roster.apply([{ ...inventory, id: 'local', state: 'online', catalogObservedAt: this.now() }], assignments);
      this.roster.prepareExecutorExit('local', agent);
      this.#record(candidate, 'closing', 'Checking and closing the original Executor.', target, recordedManual);
      attempted = true;
      const result = await this.local.autoCloseExecutor({
        ...this.#nativeRequest(candidate, agent),
        ...(manual && { manual: true }),
        ...(manual?.force && { force: manual.force }),
      });
      if (result.exited !== true) {
        const reason = result.childrenPending ? 'Some child processes have not confirmed exit.'
          : 'The original process has not confirmed exit. Workbench will recheck its identity.';
        this.#record(candidate, 'waiting-exit', reason, target);
        return { status: 'waiting-exit' };
      }
      if (!this.roster.recordExecutorExit('local', agent, this.now())) throw new Error('The Executor record changed during close.');
      if (manual?.force) this.roster.recordClose('local', [{ id: agent.id, thread: agent.thread }]);
      this.#record(candidate, 'closed', 'The original Executor exited and its history was retained.', target);
      this.changed(target);
      return { status: 'closed' };
    } catch (error) {
      if (error instanceof Failure && (error.status === 401 || error.status === 403)) throw error;
      const uncertain = attempted && (!(error instanceof Failure) || error.code === 'executor_close_uncertain');
      const reason = error instanceof Failure ? error.message
        : attempted ? 'The close result could not be verified.' : 'The live inventory, assignments, or history could not be verified.';
      this.#record(candidate, uncertain ? 'waiting-exit' : 'held', reason, target, recordedManual);
      throw block(reason);
    } finally { release?.(); }
  }

  #match(candidate, inventory) {
    const matches = inventory.agents?.filter((agent) => executorThread(agent) === candidate.executor.thread
      && !agent.exited && !agent.stale) || [];
    if (matches.length > 1) throw block('More than one pane claims the original Executor thread.');
    return matches[0];
  }

  #target(agent) {
    return { node: 'local', scope: 'agent', agent: agent.id, pane: agent.pane.key,
      direction: agent.direction, thread: agent.thread };
  }

  #nativeRequest(candidate, agent) {
    return { pane: agent.pane.pane, key: agent.pane.key, agent: agent.id, direction: agent.direction,
      thread: executorThread(agent), task: candidate.task, revision: candidate.revision, since: this.#state.since };
  }

  #eligible(candidate, agent, manual = false, force = false) {
    if (!agent) throw block('The original Executor is absent from the live inventory.');
    if (!eligibleShape(agent) || (candidate.executor.direction || candidate.owner.direction) !== agent.direction
        || candidate.owner.direction !== agent.direction || !hasThread(agent.thread)) {
      throw block('The original Executor, its Owner, or its leaf pane could not be verified.');
    }
    if (agent.kind !== 'codex') throw block('This CLI cannot prove its live queue and input draft are empty.');
    if (!this.#canProtect(agent)) throw block('The live Executor process identity could not be verified.');
    if (!manual && agent.instanceStartedAt + 1000 > candidate.acceptedAt) {
      throw block('The live Executor process started after the acceptance.');
    }
    if (agent.backgroundTasks > 0 || agent.state === 'background') throw block('The Agent has running background tasks.');
    if (agent.canClose !== true || (!force && !['done', 'idle'].includes(agent.state))) throw block('The Executor has active work.');
    if (!manual) {
      const reason = this.#browserBlock(this.#browserEvidence(agent));
      if (reason) throw block(reason);
    }
  }

  async #candidate(target, catalog, force = false) {
    if (this.#fault) throw new Failure(503, this.#fault);
    if (target.node !== 'local') throw block('The Owner and Executor must share this node’s task board and close protection.');
    if (!catalog.snapshotAvailable || catalog.catalogStale) throw block('The live Executor inventory is unavailable.');
    const agent = catalog.agents?.find((entry) => entry.id === target.agent && entry.pane?.key === target.pane);
    if (!agent || !hasThread(executorThread(agent))) throw block('The original Executor is absent from the live inventory.');
    const candidates = await this.local.executorCloseCandidates(1, force ? executorThread(agent) : undefined);
    const candidate = candidates.find(({ executor, owner }) => !executor.node && !owner.node
      && agent && executor.thread === executorThread(agent));
    if (!candidate) throw block(force ? 'There is no verified local Owner assignment for this Executor.'
      : 'There is no eligible Owner acceptance for this original Executor.');
    this.#eligible(candidate, agent, true, force);
    const previous = this.#state.cases[candidate.task];
    if (previous?.revision === candidate.revision && pendingStatuses.has(previous.state)) {
      throw block('A prior close may still be settling. Workbench is checking the original process.');
    }
    return { candidate, agent, target: this.#target(agent) };
  }

  async review(input, catalog, principal) {
    const wantsForce = input.forceReview === true && Boolean(this.local.reviewExecutorForce);
    const { candidate, agent } = await this.#candidate(input, catalog, wantsForce);
    const { blockers } = this.#browserEvidence(agent, { manual: true });
    // The previous browser bundle uses these fields to display its confirm button.
    const response = { blockers, historical: [], review: blockers.length === 0 && candidate.acceptedAt > 0
      && ['done', 'idle'].includes(agent.state) };
    if (!wantsForce) return response;
    const { blockers: forceBlockers, savedDrafts } = this.#browserEvidence(agent, { manual: true, force: true });
    if (forceBlockers.length) return { ...response, review: false, blockers: forceBlockers };
    const recordedAgent = { ...agent, pane: { key: agent.pane.key } };
    const { task, revision } = candidate;
    let force;
    try {
      const history = await this.local.request('history', { thread: agent.thread, archivedKind: agent.kind });
      if (!history?.messages?.length) throw block('The Executor history could not be read from its archive.');
      const reviewed = await this.local.reviewExecutorForce(this.#nativeRequest(candidate, agent));
      if (response.review && reviewed.ordinary && input.savedBrowserDraft !== true) return response;
      ({ force } = reviewed);
    } catch (error) {
      return { ...response, forceIssue: error.message, forceIssueCode: error.code };
    }
    if (!force) return response;
    const confirmation = randomUUID();
    const now = this.now();
    for (const [key, review] of this.#forceReviews) {
      if (review.expiresAt <= now || (review.agent.id === agent.id && review.principal === principal)) this.#forceReviews.delete(key);
    }
    if (this.#forceReviews.size >= 64) this.#forceReviews.delete(this.#forceReviews.keys().next().value);
    this.#forceReviews.set(confirmation, { task, revision, agent: recordedAgent, principal, force, savedDrafts,
      expiresAt: now + forceReviewTimeout });
    return { ...response, review: false, force: { confirmation,
      processes: force.children.map(({ kind, name }) => ({ kind, ...(kind === 'work' && { name }) })),
      otherPaneCount: force.otherPanes.length, tasks: force.interruptedTasks,
      thread: force.provider.thread, goalPending: force.provider.goalPending, terminal: force.provider.terminal,
      browserDrafts: savedDrafts.length } };
  }

  async manual(input, catalog, principal, authorize) {
    const { candidate, agent, target } = await this.#candidate(input, catalog, Boolean(input.forceConfirmation));
    const manual = { principal };
    if (input.forceConfirmation) {
      const review = this.#forceReviews.get(input.forceConfirmation);
      if (!review || review.principal !== principal || review.expiresAt <= this.now() || !sameInstance(review.agent, agent)
          || review.task !== candidate.task || review.revision !== candidate.revision) {
        throw block('The Force quit review expired or the Executor changed. Review it again.');
      }
      this.#forceReviews.delete(input.forceConfirmation);
      Object.assign(manual, { force: review.force, savedDrafts: review.savedDrafts });
    }
    return this.#close(candidate, target, agent, manual, authorize);
  }

  exited({ agent, pane }) {
    return Object.values(this.#state?.cases || {})
      .some(({ state, target }) => exitStatuses.has(state) && target && target.agent === agent && target.pane === pane);
  }

  async #tick() {
    if (this.#fault || this.#stopping) return;
    await this.local.recoverExecutorClose();
    const past = Object.values(this.#state.cases).filter(({ state }) => pendingStatuses.has(state));
    const candidates = this.enabled ? await this.local.executorCloseCandidates(this.#state.since) : [];
    if ((!past.length && !candidates.length) || this.#stopping) return;
    const online = candidates.filter(({ executor, owner }) => !executor.node && !owner.node);
    for (const candidate of candidates.filter((entry) => !online.includes(entry))) {
      const peer = candidate.executor.node || candidate.owner.node;
      this.#record(candidate, 'held', this.nodeOnline(peer)
        ? 'The Owner and Executor are on a paired node outside this close transaction.'
        : 'The Owner or Executor node is offline and its live state cannot be verified.');
    }
    if (!past.length && !online.length) return;
    const inventory = await this.local.request('catalog', { fresh: true });
    if (!inventory.snapshotAvailable || inventory.catalogStale) return;
    for (const record of past) {
      const target = record.target;
      if (!target || this.#state.cases[record.task] !== record) continue;
      const agent = inventory.agents.find(({ id }) => id === target.agent);
      const resolved = inventory.agents.some((entry) => !entry.exited && executorThread(entry) === record.executor.thread
        && entry.id !== target.agent);
      if (agent?.stale || (agent && !agent.exited)) {
        if ((record.manual || record.draftReview) && !agent.stale && this.now() - record.at >= 20_000) {
          this.#record(record, 'held', 'The Executor is still running after the close request. Try closing it again.', target);
          continue;
        }
        const candidate = online.find(({ task, revision }) => task === record.task && revision === record.revision);
        if (candidate && !agent.stale && this.now() - record.at >= 20_000
            && agent.pane?.key === target.pane && agent.thread === target.thread) {
          try {
            this.#eligible(candidate, agent);
            // A native signal receipt prevents duplicates even if a reply was lost.
            await this.#close(candidate, target, agent);
          } catch { /* A later pass can recheck the original process. */ }
          return;
        }
        continue;
      }
      const assignments = await this.local.directionAssignments();
      if (!Array.isArray(assignments) || this.#state.cases[record.task] !== record) continue;
      this.roster.apply([{ ...inventory, id: 'local', state: 'online', catalogObservedAt: this.now() }], assignments);
      const original = { id: target.agent, thread: target.thread, direction: target.direction };
      if (!resolved && !this.roster.executorExited('local', original)) continue;
      if (record.manual?.forced) this.roster.recordClose('local', [original]);
      if (resolved) {
        this.#record(record, 'replaced', 'The thread has a new Executor instance; the old acceptance does not apply.', target);
      } else {
        if (record.manual?.forced) this.#record(record, 'closed', 'The original Executor exited and its history was retained.', target);
        else this.#record(record, 'ended', 'The original Executor is in its Owner’s ended history.', target);
        this.changed(target);
      }
    }
    for (const candidate of online.sort((a, b) =>
      (this.#state.cases[a.task]?.at || 0) - (this.#state.cases[b.task]?.at || 0))) {
      if (this.#stopping) return;
      const previous = this.#state.cases[candidate.task];
      if (previous?.revision === candidate.revision && (closedStatuses.has(previous.state) || pendingStatuses.has(previous.state))) continue;
      let agent;
      try {
        agent = this.#match(candidate, inventory);
        this.#eligible(candidate, agent);
      } catch (error) {
        this.#record(candidate, 'held', error.message, eligibleShape(agent) ? this.#target(agent) : undefined);
        continue;
      }
      await this.#close(candidate, this.#target(agent), agent).catch(() => {});
      break; // Bound each background pass to a single close transaction.
    }
  }

  tick() {
    this.#run ??= this.#tick().then(() => { this.issue = undefined; }).catch((error) => {
      this.issue = error instanceof Failure ? error.message : 'Could not run the native Executor close checks.';
    }).finally(() => { this.#run = undefined; });
    return this.#run;
  }

  status() {
    return { enabled: this.enabled, since: this.#state?.since, issue: this.#fault || this.issue,
      cases: Object.values(this.#state?.cases || {}) };
  }

  async stop() {
    this.#stopping = true;
    await this.#run;
  }
}
