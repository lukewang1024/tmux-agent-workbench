import { directionForest } from './public/direction-forest.js';
import { join } from 'node:path';
import { readJson, writeJson } from './state.mjs';

const identity = (agent) => agent.thread || agent.rosterThread || agent.id;

export class DirectionRoster {
  #missing = new Map();
  #members;
  #dismissals;
  #hosts;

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
    if (this.#dismissals.some((entry) => entry.node === node && entry.instance
        && (member ? entry.instance === member.id : entry.id === id))) return null;
    if (member) return member.terminatedAt === at ? member : null;
    const assignment = assignments.find((entry) => entry.executorNode === node
      && entry.executorThread === id && entry.terminatedAt === at);
    return assignment && { node, id, thread: id, kind: 'codex', terminatedAt: at };
  }

  taskExecutorHistory(node, { thread, direction }) {
    const member = this.#members.find((entry) => entry.node === node && entry.thread === thread
      && (!direction || entry.direction === direction));
    if (!member) return null;
    const closed = this.#dismissals.some((entry) => entry.node === node && entry.instance === member.id);
    return member.terminatedAt || closed ? member : null;
  }

  dismiss(node, id, at, assignments, { cascade, authorize = () => {} } = {}) {
    const owner = this.terminated(node, id, at, assignments);
    if (!owner) return false;
    const targets = [{ node, id, at }];
    if (cascade) {
      if (!owner.expert) return false;
      const machines = new Map();
      for (const { rosterPin, ...member } of this.#members) {
        if (!machines.has(member.node)) {
          machines.set(member.node, { id: member.node, agents: [], terminatedAgents: [] });
        }
        machines.get(member.node)[member.terminatedAt ? 'terminatedAgents' : 'agents'].push(member);
      }
      for (const { executorNode } of assignments) {
        if (!machines.has(executorNode)) machines.set(executorNode, { id: executorNode });
      }
      const rows = [...machines.values()].map((machine) => ({
        ...machine, ...this.#terminationView(machine.id, this.#members.filter((member) => member.node === machine.id)),
      }));
      const root = directionForest(rows, assignments, () => false, undefined, { separatePins: false })
        .find(({ machine, agent }) => machine.id === node && identity(agent) === id);
      if (!root) return false;
      const pending = [...root.children];
      for (const { agent, machine, children } of pending) {
        if (!agent.terminatedAt) return false;
        targets.push({ node: machine.id, id: identity(agent), at: agent.terminatedAt });
        pending.push(...children);
      }
    }
    for (const target of targets) authorize(target.node);
    const additions = targets.filter((target) => !this.#dismissals.some((entry) =>
      entry.node === target.node && entry.id === target.id && entry.at === target.at && !entry.instance));
    if (cascade && additions.filter((entry) => entry.node !== node || entry.id !== id).length !== cascade) return false;
    this.#saveDismissals(additions);
    return true;
  }

  recordClose(node, agents) {
    const additions = agents.map((agent) => ({
      node, id: identity(agent), ...(agent.terminatedAt && !agent.exited
        ? { at: agent.terminatedAt } : { instance: agent.id }),
    }));
    this.#saveDismissals(additions.filter((target) => !this.#dismissals.some((entry) =>
      entry.node === target.node && entry.id === target.id && entry.instance === target.instance && entry.at === target.at)));
  }

  #saveDismissals(additions) {
    if (!additions.length) return;
    const updated = [...this.#dismissals, ...additions];
    writeJson(this.dismissalsPath, updated);
    this.#dismissals = updated;
  }

  #terminationView(node, records) {
    const dismissals = this.#dismissals.filter((entry) => entry.node === node);
    const manual = dismissals.filter(({ instance }) => instance);
    const instances = new Set(manual.map(({ instance }) => instance));
    const identities = new Set(records.map(identity));
    const threads = new Set(manual.filter(({ id }) => !identities.has(id)).map(({ id }) => id));
    for (const member of records) if (instances.has(member.id)) threads.add(identity(member));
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
        for (const agent of node.agents || []) {
          if (agent.stale) continue;
          const id = identity(agent);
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
          if (agent.thread && unbound.has(agent.id)) {
            records.delete(agent.id);
            this.#missing.delete(node.id + '/' + agent.id);
            changed = true;
          }
          observed.add(id);
          this.#missing.delete(node.id + '/' + id);
          const assignment = ownership.get(node.id + '/' + agent.thread);
          if (!agent.direction && !assignment) {
            if (records.delete(id)) changed = true;
            continue;
          }
          const rosterOwner = assignment && (!assignment.executorDirection || !agent.direction || assignment.executorDirection === agent.direction)
            ? { node: assignment.ownerNode, direction: assignment.ownerDirection }
            : agent.pane?.directionHostOwner && !agent.pane.directionParent
              ? { node: agent.pane.directionHostOwner, direction: agent.direction } : undefined;
          const member = {
            node: node.id, id: agent.id, thread: agent.thread, title: agent.title,
            kind: agent.kind, direction: agent.direction, expert: Boolean(agent.expert),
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
