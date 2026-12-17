import { join } from 'node:path';
import { hasThread } from './history.mjs';
import { directionMemberKind, DirectionMemberKind } from './public/agent-roles.js';
import { Failure, readJson, writeJson } from './state.mjs';

const paneKey = /^\d+(?:\.\d+){3}$/;
const agentId = /^agent-[a-f0-9]{24}$/;
const closedStatuses = new Set(['closed', 'ended', 'replaced']);
const pendingStatuses = new Set(['closing', 'waiting-exit']);
const eligibleShape = (agent) => [DirectionMemberKind.WindowAgent, DirectionMemberKind.SubdirectionOwner].includes(directionMemberKind(agent))
  && Boolean(agent.direction && agent.pane?.key) && !agent.exited && !agent.stale;
const executorThread = (agent) => agent.taskThread || agent.thread;
const sameInstance = (left, right) => left?.id === right?.id && left?.pane?.key === right?.pane?.key
  && left?.direction === right?.direction && left?.thread === right?.thread
  && executorThread(left) === executorThread(right);
const block = (message) => new Failure(409, message);

export class ExecutorAutoClose {
  #state;
  #fault;
  #run;
  #stopping = false;

  constructor(directory, { local, roster, reserve, viewed, changed, nodeOnline, enabled, now = Date.now }) {
    Object.assign(this, { local, roster, reserve, viewed, changed, nodeOnline, enabled, now });
    this.path = join(directory, 'executor-auto-close.json');
    try {
      this.#state = readJson(this.path, { version: 1, since: now(), legacy: {}, views: {}, cases: {} });
      if (this.#state?.version !== 1 || !Number.isSafeInteger(this.#state.since) || this.#state.since <= 0
          || !['legacy', 'views', 'cases'].every((key) => this.#state[key] && !Array.isArray(this.#state[key])
            && typeof this.#state[key] === 'object')) throw new Error('Invalid executor close state.');
      this.#save(this.#state);
    } catch {
      this.#fault = 'The durable Executor close and browser draft state could not be read or saved.';
    }
  }

  #save(state) {
    writeJson(this.path, state, { durable: true });
    this.#state = state;
  }

  #inPolicy(agent) {
    return eligibleShape(agent) && agent.kind === 'codex'
      && Number.isSafeInteger(agent.instanceStartedAt) && agent.instanceStartedAt > this.#state.since;
  }

  // Old pages can edit a localStorage draft without contacting the server.
  // Permanently record the exposure before giving that page a new target.
  workspace(result, clientGuardsViews, isClosing) {
    if (this.#fault) return;
    const machine = result.nodes.find(({ id }) => id === 'local');
    if (!machine) return;
    const agents = [...(machine.agents || []), ...(machine.pinnedAgents || [])].filter((agent) => this.#inPolicy(agent));
    if (!clientGuardsViews) {
      const legacy = { ...this.#state.legacy };
      for (const agent of agents) {
        if (!isClosing(agent.pane.key)) legacy[agent.pane.key] = true;
      }
      if (Object.keys(legacy).length !== Object.keys(this.#state.legacy).length) this.#save({ ...this.#state, legacy });
      for (const key of ['agents', 'pinnedAgents']) {
        if (machine[key]) machine[key] = machine[key].filter((agent) => !isClosing(agent.pane?.key));
      }
      return;
    }
    const protectedPanes = new Set(agents.map((agent) => agent.pane.key));
    for (const key of ['agents', 'pinnedAgents']) {
      if (machine[key]) machine[key] = machine[key].map((agent) => protectedPanes.has(agent.pane?.key)
        ? { ...agent, executorViewGuard: true } : agent);
    }
  }

  view(input, principal, closing) {
    if (this.#fault) throw new Failure(503, this.#fault);
    const { pane, agent, view, hold } = input;
    if (!paneKey.test(pane || '') || !agentId.test(agent || '') || !hasThread(view) || typeof hold !== 'boolean') {
      throw new Failure(400, 'Choose an Executor conversation and browser view.');
    }
    const current = this.#state.views[view];
    const record = { pane, agent, principal };
    if (current && (current.pane !== pane || current.agent !== agent || current.principal !== principal)) {
      throw block('The browser view belongs to another Executor conversation.');
    }
    if (hold && closing) throw block('The Executor is closing. Reopen its history in a moment.');
    if (hold === Boolean(current)) return {};
    const views = { ...this.#state.views };
    if (hold) views[view] = record;
    else delete views[view];
    this.#save({ ...this.#state, views });
    return {};
  }

  #browserBlock(pane) {
    if (this.#state.legacy[pane]) return 'This pane was exposed to a browser that cannot verify its local drafts.';
    if (Object.values(this.#state.views).some((view) => view.pane === pane)) {
      return 'A browser is viewing this Executor or still holds a possible draft.';
    }
    if (this.viewed(pane)) return 'The Executor terminal is being viewed or has input control.';
  }

  #record(candidate, state, reason, target) {
    const key = String(candidate.task);
    const before = this.#state.cases[key];
    if (before?.state === state && before.reason === reason && before.revision === candidate.revision) return;
    const record = { task: candidate.task, revision: candidate.revision, executor: candidate.executor,
      owner: candidate.owner, state, reason, ...(target && { target }), at: this.now() };
    this.#save({ ...this.#state, cases: { ...this.#state.cases, [key]: record } });
  }

  async #close(candidate, target, original) {
    const pane = target.pane;
    let release;
    let attempted = false;
    try {
      release = this.reserve(pane);
      const inventory = await this.local.request('catalog', { fresh: true });
      const agent = inventory.agents?.find(({ id }) => id === original.id);
      if (!inventory.snapshotAvailable || inventory.catalogStale || !sameInstance(agent, original)
          || !this.#inPolicy(agent) || !['done', 'idle'].includes(agent.state)) {
        throw block('The original Executor changed or has active work.');
      }
      const assignments = await this.local.directionAssignments();
      if (!Array.isArray(assignments)) throw block('The direction assignments could not be verified.');
      const placement = assignments.find((entry) => entry.executorNode === 'local' && entry.executorThread === executorThread(agent));
      if (placement?.ownerNode !== 'local' || placement.ownerDirection !== agent.direction || placement.active) {
        throw block('The Executor assignment changed or still has unfinished work.');
      }
      const history = await this.local.request('history', { thread: agent.thread, archivedKind: agent.kind });
      if (!history?.messages?.length) throw block('The Executor history could not be read from its archive.');
      const reason = this.#browserBlock(pane);
      if (reason) throw block(reason);
      this.roster.apply([{ ...inventory, id: 'local', state: 'online', catalogObservedAt: this.now() }], assignments);
      this.roster.prepareExecutorExit('local', agent);
      this.#record(candidate, 'closing', 'Checking and closing the original Executor.', target);
      attempted = true;
      const result = await this.local.autoCloseExecutor({
        pane: agent.pane.pane, key: pane, agent: agent.id, direction: agent.direction,
        thread: executorThread(agent), task: candidate.task, revision: candidate.revision, since: this.#state.since,
      });
      if (result.exited !== true) {
        this.#record(candidate, 'waiting-exit', 'The original process has not confirmed exit. Workbench will recheck its identity.', target);
        return { status: 'waiting-exit' };
      }
      if (!this.roster.recordExecutorExit('local', agent, this.now())) throw new Error('The Executor record changed during close.');
      this.#record(candidate, 'closed', 'The original Executor exited and its history was retained.', target);
      this.changed(target);
      return { status: 'closed' };
    } catch (error) {
      const uncertain = attempted && (!(error instanceof Failure) || error.code === 'executor_close_uncertain');
      const reason = error instanceof Failure ? error.message
        : attempted ? 'The close result could not be verified.' : 'The live inventory, assignments, or history could not be verified.';
      this.#record(candidate, uncertain ? 'waiting-exit' : 'held', reason, target);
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

  #eligible(candidate, agent) {
    if (!agent) throw block('The original Executor is absent from the live inventory.');
    if (!eligibleShape(agent) || (candidate.executor.direction || candidate.owner.direction) !== agent.direction
        || candidate.owner.direction !== agent.direction || !hasThread(agent.thread)) {
      throw block('The original Executor, its Owner, or its leaf pane could not be verified.');
    }
    if (agent.kind !== 'codex') throw block('This CLI cannot prove its live queue and input draft are empty.');
    if (!this.#inPolicy(agent)) throw block('This Executor predates browser draft protection.');
    if (agent.instanceStartedAt + 1000 > candidate.acceptedAt) {
      throw block('The live Executor process started after the acceptance or its generation is uncertain.');
    }
    const reason = this.#browserBlock(agent.pane.key);
    if (reason) throw block(reason);
    if (agent.canClose !== true || !['done', 'idle'].includes(agent.state)) throw block('The Executor has active work.');
  }

  async manual(target, catalog) {
    if (this.#fault) throw new Failure(503, this.#fault);
    if (target.node !== 'local') throw block('The Owner and Executor must share this node’s task board and close protection.');
    if (!catalog.snapshotAvailable || catalog.catalogStale) throw block('The live Executor inventory is unavailable.');
    const agent = catalog.agents.find((entry) => entry.id === target.agent && entry.pane?.key === target.pane);
    const candidates = await this.local.executorCloseCandidates(this.#state.since);
    const candidate = candidates.find(({ executor, owner }) => !executor.node && !owner.node
      && agent && executor.thread === executorThread(agent));
    if (!candidate) throw block('There is no eligible Owner acceptance for this original Executor.');
    this.#eligible(candidate, agent);
    const previous = this.#state.cases[candidate.task];
    if (previous?.revision === candidate.revision && pendingStatuses.has(previous.state)) {
      throw block('A prior close may still be settling. Workbench is checking the original process.');
    }
    return this.#close(candidate, this.#target(agent), agent);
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
      const agent = inventory.agents.find(({ id }) => id === record.target?.agent);
      const resolved = inventory.agents.some((entry) => !entry.exited && executorThread(entry) === record.executor.thread
        && entry.id !== record.target?.agent);
      if (agent?.stale || (agent && !agent.exited)) {
        const candidate = online.find(({ task, revision }) => task === record.task && revision === record.revision);
        if (candidate && !agent.stale && this.now() - record.at >= 20_000
            && agent.pane?.key === record.target?.pane && agent.thread === record.target.thread) {
          try {
            this.#eligible(candidate, agent);
            // A native signal receipt prevents duplicates even if a reply was lost.
            await this.#close(candidate, record.target, agent);
          } catch { /* A later pass can recheck the original process. */ }
          return;
        }
        continue;
      }
      const assignments = await this.local.directionAssignments();
      if (!Array.isArray(assignments)) continue;
      const [node] = this.roster.apply([{ ...inventory, id: 'local', state: 'online', catalogObservedAt: this.now() }], assignments);
      if (resolved) this.#record(record, 'replaced', 'The thread has a new Executor instance; the old acceptance does not apply.', record.target);
      else if (node.terminatedAgents.some(({ id }) => id === record.target?.agent)) {
        this.#record(record, 'ended', 'The original Executor is in its Owner’s ended history.', record.target);
        this.changed(record.target);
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
