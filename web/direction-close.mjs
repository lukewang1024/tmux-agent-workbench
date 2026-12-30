import { assignedToAgent, unfinishedAgentTasks } from './agent-tasks.mjs';
import { DirectionMemberKind, directionMemberKind } from './public/agent-roles.js';
import { directionDescendants } from './public/direction-forest.js';
import { Failure, hash } from './state.mjs';

export function agentsClosedBy(catalog, { scope, agent, pane, session, window, linked }) {
  return (catalog.agents || []).filter((item) => {
    if (item.exited || item.stale || !item.pane) return false;
    const target = item.pane;
    if (scope === 'agent') return target.key === pane && item.id === agent;
    if (scope === 'pane') return target.key === pane;
    if (scope === 'window') return !linked && target.session === session && target.window === window;
    return scope === 'session' && target.session === session && !target.linked;
  });
}

export function directionCloseRoot(agents, scope) {
  if (scope !== 'agent' && scope !== 'session') return null;
  return agents.find((agent) => agent.direction && (directionMemberKind(agent) === DirectionMemberKind.Owner
    || (scope === 'agent' && directionMemberKind(agent) === DirectionMemberKind.SubdirectionOwner)));
}

export function directionClosePlan(nodes, assignments, node, owner) {
  const descendants = directionDescendants(nodes, assignments, node, owner.id);
  const executors = [];
  const stopped = [];
  for (const { agent, machine, dismissed } of descendants) {
    if (agent.terminatedAt) {
      if (!dismissed) stopped.push({ node: machine.id, agent });
      continue;
    }
    if (agent.stale || agent.exited || !agent.pane?.key || agent.canClose === false || machine.state !== 'online') {
      throw new Failure(409, 'An Executor cannot be verified for closing. Refresh the list and try again.');
    }
    executors.push({ node: machine.id, agent });
  }
  const identities = executors.map(({ node, agent }) => [node, agent.id, agent.pane.key].join('/')).sort();
  return { executors, stopped, token: hash(JSON.stringify([node, owner.id, owner.pane.key, identities])) };
}

export const executorDispositions = ['keep-all', 'close-done', 'close-all'];

export function agentCloseReview(node, agent, plan, tasks) {
  const unfinished = tasks && unfinishedAgentTasks(tasks, node, agent);
  const completed = [];
  const executors = (plan?.executors || []).map((member) => {
    const active = tasks && unfinishedAgentTasks(tasks, member.node, member.agent);
    const lastAssignment = tasks?.reduce((last, task) => {
      if (!assignedToAgent(task, member.node, member.agent)) return last;
      const at = task.latestUpdate?.at;
      const lastAt = last?.latestUpdate?.at;
      const isNewer = at != null && lastAt != null && at !== lastAt ? at > lastAt : !last || task.id > last.id;
      return isNewer ? task : last;
    }, null);
    const done = member.agent.state === 'done' && active?.length === 0 && !['cancelled', 'archived'].includes(lastAssignment?.state);
    if (done) completed.push(member);
    return [member.node, member.agent.id, member.agent.state, active?.map(({ id }) => id).sort(), done];
  });
  const token = hash(JSON.stringify([node, agent.id, agent.pane.key, agent.state,
    unfinished?.map(({ id }) => id).sort(), plan?.token, executors.sort()]));
  return {
    token, completed,
    summary: {
      token, state: agent.state, taskCount: unfinished?.length,
      tasks: unfinished?.map(({ id, title, state }) => ({ id, title, state })),
      executorCount: executors.length, completedCount: completed.length,
    },
  };
}
