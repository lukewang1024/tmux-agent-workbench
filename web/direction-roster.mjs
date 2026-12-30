import { descendantsOf, directionDescendants, directionForest } from './public/direction-forest.js';
import { join } from 'node:path';
import { readJson, writeJson } from './state.mjs';

const identity = (agent) => agent.thread || agent.rosterThread || agent.id;
const dismissalKey = ({ node, id, at }) => JSON.stringify([node, id, at]);
const endedRecord = ({ agent, dismissed }) => agent.terminatedAt && !dismissed;

export class DirectionRoster {
  #missing = new Map();
  #members;
  #dismissals;
  #hosts;
  #pendingForceExits = [];

  constructor(directory) {
    this.path = join(directory, 'direction-roster.json');
    this.#members = readJson(this.path, []);
    this.dismissalsPath = join(directory, 'direction-dismissals.json');
    this.#dismissals = readJson(this.dismissalsPath, []);
    this.hostsPath = join(directory, 'direction-hosts.json');
    this.#hosts = readJson(this.hostsPath, []);
  }

  registerHost(owner, direction, node) {
    if (this.hostNodes(owner, direction).includes(node)) return;
    const hosts = [...this.#hosts, { owner, direction, node }];
    writeJson(this.hostsPath, hosts);
    this.#hosts = hosts;
  }

  hostNodes(owner, direction) {
    return this.#hosts.filter((host) => host.owner === owner && host.direction === direction).map(({ node }) => node);
  }

  clearHosts(owner, direction) {
    const hosts = this.#hosts.filter((host) => host.owner !== owner || host.direction !== direction);
    if (hosts.length === this.#hosts.length) return;
    writeJson(this.hostsPath, hosts);
    this.#hosts = hosts;
  }

  terminated(node, id, at, assignments = []) {
    const member = this.#members.find((member) => member.node === node && identity(member) === id);
    if (this.#instanceClosures(node).some((entry) =>
      member ? entry.instance === member.id : entry.id === id)) return null;
    if (member) return member.terminatedAt === at ? member : null;
    const assignment = assignments.find((entry) => entry.executorNode === node
      && entry.executorThread === id && entry.terminatedAt === at);
    return assignment && { node, id, thread: id, kind: 'codex', terminatedAt: at };
  }

  taskExecutorHistory(node, { thread, direction }) {
    const matches = this.#members.filter((entry) => entry.node === node
      && (entry.taskThread || entry.thread) === thread && (!direction || entry.direction === direction)
      && (entry.terminatedAt || this.#dismissals.some((dismissal) => dismissal.node === node && dismissal.instance === entry.id)));
    return matches.length === 1 ? matches[0] : null;
  }

  dismiss(node, id, at, assignments, { cascade, authorize = () => {} } = {}) {
    const owner = this.terminated(node, id, at, assignments);
    if (!owner) return false;
    const targets = [{ node, id, at }];
    if (cascade) {
      if (!owner.expert) return false;
      for (const { agent, machine } of directionDescendants(this.#directionNodes(assignments), assignments, node, owner.id)) {
        if (!agent.terminatedAt) return false;
        targets.push({ node: machine.id, id: identity(agent), at: agent.terminatedAt });
      }
    }
    for (const target of targets) authorize(target.node);
    const additions = this.#undismissed(targets);
    if (cascade && additions.filter((entry) => entry.node !== node || entry.id !== id).length !== cascade) return false;
    this.#saveDismissals(additions);
    return true;
  }

  endedDescendants(node, id, assignments, visible) {
    const owner = this.#members.find((member) => member.node === node && member.id === id && member.expert);
    if (!owner?.direction || !visible(node) || this.#dismissals.some((entry) =>
      entry.node === node && entry.instance === owner.id)) return null;
    return directionDescendants(this.#directionNodes(assignments, visible), assignments, node, id)
      .filter(endedRecord)
      .map(({ agent, machine }) => ({ node: machine.id, id: identity(agent), at: agent.terminatedAt, instance: agent.id }));
  }

  endedDescendantCounts(assignments, visible) {
    const roots = directionForest(this.#directionNodes(assignments, visible), assignments, () => false, undefined,
      { separatePins: false });
    const counts = new Map();
    for (const root of roots) {
      if (!root.agent.expert || root.dismissed || !root.children.length) continue;
      const count = descendantsOf(root).filter(endedRecord).length;
      if (!count) continue;
      if (!counts.has(root.machine.id)) counts.set(root.machine.id, []);
      counts.get(root.machine.id).push([root.agent.id, count]);
    }
    return counts;
  }

  dismissEndedDescendants(targets, current, assignments, mayDismiss) {
    const eligible = new Set(current.map(dismissalKey));
    const outstanding = this.#undismissed(targets);
    const additions = outstanding
      .filter((target) => eligible.has(dismissalKey(target))
        && this.terminated(target.node, target.id, target.at, assignments) && mayDismiss(target))
      .map(({ node, id, at }) => ({ node, id, at }));
    this.#saveDismissals(additions);
    return { dismissed: additions.length, skipped: outstanding.length - additions.length };
  }

  #directionNodes(assignments, visible = () => true) {
    const nodes = new Map();
    const add = (id) => { if (!nodes.has(id)) nodes.set(id, []); };
    for (const { rosterPin, ...member } of this.#members) {
      add(member.node);
      nodes.get(member.node).push(member);
    }
    for (const { executorNode } of assignments) add(executorNode);
    return [...nodes].filter(([id]) => visible(id)).map(([id, records]) => ({
      id,
      agents: records.filter((member) => !member.terminatedAt).map((member) => {
        // An offline host's last observed root still anchors its archived descendants.
        const owner = member.rosterOwner;
        return owner && owner.direction === member.direction
          ? { ...member, pane: { directionHostOwner: owner.node } } : member;
      }),
      ...this.#terminationView(id, records),
    }));
  }

  #undismissed(targets) {
    const dismissed = new Set(this.#dismissals.filter((entry) => !entry.instance).map(dismissalKey));
    return targets.filter((target) => !dismissed.has(dismissalKey(target)));
  }

  recordClose(node, agents) {
    const additions = agents.map((agent) => ({
      node, id: identity(agent), ...(agent.terminatedAt && !agent.exited
        ? { at: agent.terminatedAt } : { instance: agent.id }),
    }));
    this.#saveDismissals(additions.filter((target) => !this.#dismissals.some((entry) =>
      entry.node === target.node && entry.id === target.id && entry.instance === target.instance && entry.at === target.at)));
  }

  #executorInstance(node, agent) {
    return this.#members.find((member) => member.node === node && member.id === agent.id
      && member.thread === agent.thread && member.direction === agent.direction);
  }

  // The close journal owns this intent. Hide the exact record from
  // concurrent workspace reads while native close is still settling.
  setPendingForceExits(targets) {
    this.#pendingForceExits = targets.map(({ node, agent, thread }) => ({ node, instance: agent, id: thread }));
  }

  #instanceClosures(node) {
    return [...this.#dismissals, ...this.#pendingForceExits]
      .filter((entry) => entry.node === node && entry.instance);
  }

  prepareExecutorExit(node, agent) {
    if (!this.#executorInstance(node, agent)) throw new Error('The original Executor history was not recorded.');
    writeJson(this.path, this.#members, { durable: true });
  }

  recordExecutorExit(node, agent, terminatedAt) {
    const record = this.#executorInstance(node, agent);
    if (!record) return false;
    if (record.terminatedAt) return true;
    const members = this.#members.map((member) => member === record ? { ...record, terminatedAt } : member);
    writeJson(this.path, members, { durable: true });
    this.#members = members;
    this.#missing.delete(node + '/' + identity(record));
    return true;
  }

  executorExited(node, agent) {
    return Boolean(this.#executorInstance(node, agent)?.terminatedAt);
  }

  #saveDismissals(additions) {
    if (!additions.length) return;
    const updated = [...this.#dismissals, ...additions];
    writeJson(this.dismissalsPath, updated, { durable: true });
    this.#dismissals = updated;
  }

  #terminationView(node, records) {
    const dismissals = this.#dismissals.filter((entry) => entry.node === node);
    const manual = this.#instanceClosures(node);
    const instances = new Set(manual.map(({ instance }) => instance));
    const identities = new Set(records.map(identity));
    const threads = new Set(manual.filter(({ id }) => !identities.has(id)).map(({ id }) => id));
    for (const member of records) {
      if (!instances.has(member.id)) continue;
      threads.add(identity(member));
      if (member.taskThread) threads.add(member.taskThread);
    }
    return {
      dismissedTerminations: dismissals.filter(({ instance }) => !instance),
      ...(threads.size && { manuallyClosedThreads: [...threads] }),
      terminatedAgents: records.filter(({ id, terminatedAt }) => terminatedAt && !instances.has(id)),
    };
  }

  apply(nodes, assignments = []) {
    const visible = new Set(nodes.map(({ id }) => id));
    const ownership = new Map(assignments.map((entry) => [entry.executorNode + '/' + entry.executorThread, entry]));
    let changed = false;
    const output = nodes.map((node) => {
      const members = this.#members.filter((member) => member.node === node.id);
      const records = new Map(members.map((member) => [identity(member), member]));
      const unbound = new Map(members.filter((member) => !member.thread).map((member) => [member.id, member]));
      const observed = new Set();
      if (node.state === 'online' && node.snapshotAvailable && !node.catalogStale) {
        const orders = new Map(node.sidebar?.agentRows?.map(({ id }, index) => [id, index]));
        const pins = new Map(node.pinnedAgents?.map(({ id }, index) => [id, index]));
        const boundInstances = new Map();
        for (const member of members) {
          if (!member.thread) continue;
          const previous = boundInstances.get(member.id);
          if (!previous || !member.terminatedAt || previous.terminatedAt) boundInstances.set(member.id, member);
        }
        for (const agent of node.agents || []) {
          const previous = boundInstances.get(agent.id);
          // Loss of history binding does not establish that the same instance ended.
          const thread = agent.thread || agent.rosterThread || previous?.thread;
          const id = thread || agent.id;
          if (agent.stale) {
            // A Checking item still present in the inventory cannot prove absence.
            const checking = previous ? identity(previous) : id;
            observed.add(checking);
            this.#missing.delete(node.id + '/' + checking);
            continue;
          }
          if (agent.exited) {
            const member = records.get(id);
            const earlierClose = member?.id !== agent.id && this.#dismissals.some((entry) =>
              entry.node === node.id && entry.instance === agent.id);
            if (member && !earlierClose && !member.terminatedAt && Number.isFinite(agent.terminatedAt)) {
              records.set(id, { ...member, terminatedAt: agent.terminatedAt });
              changed = true;
            }
            continue;
          }
          if (thread && unbound.has(agent.id)) {
            records.delete(agent.id);
            this.#missing.delete(node.id + '/' + agent.id);
            changed = true;
          }
          observed.add(id);
          this.#missing.delete(node.id + '/' + id);
          const taskThread = agent.taskThread || (thread === previous?.thread ? previous?.taskThread : undefined);
          const assignment = ownership.get(node.id + '/' + (taskThread || thread));
          if (!agent.direction && !assignment) {
            if (records.delete(id)) changed = true;
            continue;
          }
          const rosterOwner = assignment && (!assignment.executorDirection || !agent.direction || assignment.executorDirection === agent.direction)
            ? { node: assignment.ownerNode, direction: assignment.ownerDirection }
            : agent.pane?.directionHostOwner && !agent.pane.directionParent
              ? { node: agent.pane.directionHostOwner, direction: agent.direction } : undefined;
          const member = {
            node: node.id, id: agent.id, thread: thread || agent.thread, title: agent.title,
            ...(agent.manualTitle && { manualTitle: agent.manualTitle }),
            kind: agent.kind, direction: agent.direction, expert: Boolean(agent.expert),
            ...(taskThread && { taskThread }),
            paneId: agent.pane?.pane, parentPane: agent.pane?.directionParent,
            session: agent.session, fixedPin: agent.fixedPin, state: agent.state,
            rosterOrder: orders.get(agent.id), rosterPin: pins.get(agent.id),
            ...(rosterOwner && { rosterOwner }),
          };
          if (JSON.stringify(records.get(id)) !== JSON.stringify(member)) {
            records.set(id, member);
            changed = true;
          }
        }

        // Require separate successful inventory reads. An offline node or a cached
        // snapshot cannot establish that an agent has stopped.
        for (const [id, member] of records) {
          if (observed.has(id) || member.terminatedAt || !node.catalogObservedAt) continue;
          const key = node.id + '/' + id;
          const before = this.#missing.get(key);
          if (!before) this.#missing.set(key, node.catalogObservedAt);
          else if (node.catalogObservedAt - before >= 2_000) {
            records.set(id, { ...member, terminatedAt: node.catalogObservedAt });
            this.#missing.delete(key);
            changed = true;
          }
        }
      } else {
        for (const id of records.keys()) this.#missing.delete(node.id + '/' + id);
      }

      this.#members = [...this.#members.filter((member) => member.node !== node.id), ...records.values()];
      const termination = this.#terminationView(node.id, [...records.values()]);
      return {
        ...node, ...termination,
        terminatedAgents: termination.terminatedAgents
          .map(({ rosterOwner, ...record }) => ({
            ...record, ...(rosterOwner && visible.has(rosterOwner.node) && { rosterOwner }),
          })),
      };
    });
    if (changed) writeJson(this.path, this.#members);
    return output;
  }
}
