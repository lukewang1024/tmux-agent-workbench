import { join } from 'node:path';
import { readJson, writeJson } from './state.mjs';

const identity = (agent) => agent.thread || agent.rosterThread || agent.id;

export class DirectionRoster {
  #missing = new Map();
  #members;

  constructor(directory) {
    this.path = join(directory, 'direction-roster.json');
    this.#members = readJson(this.path, []);
  }

  apply(nodes) {
    let changed = false;
    const output = nodes.map((node) => {
      const members = this.#members.filter((member) => member.node === node.id);
      const records = new Map(members.map((member) => [identity(member), member]));
      const unbound = new Map(members.filter((member) => !member.thread).map((member) => [member.id, member]));
      const observed = new Set();
      if (node.state === 'online' && node.snapshotAvailable && !node.catalogStale) {
        for (const agent of node.agents || []) {
          if (agent.stale) continue;
          const id = identity(agent);
          if (agent.exited) {
            const member = records.get(id);
            if (member && !member.terminatedAt && Number.isFinite(agent.terminatedAt)) {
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
          if (!agent.direction) {
            if (records.delete(id)) changed = true;
            continue;
          }
          const member = {
            node: node.id, id: agent.id, thread: agent.thread, title: agent.title,
            kind: agent.kind, direction: agent.direction, expert: Boolean(agent.expert),
            paneId: agent.pane?.pane, parentPane: agent.pane?.directionParent,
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
      return {
        ...node,
        terminatedAgents: [...records.values()].filter(({ terminatedAt }) => terminatedAt),
      };
    });
    if (changed) writeJson(this.path, this.#members);
    return output;
  }
}
