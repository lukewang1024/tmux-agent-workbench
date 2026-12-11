import { isDirectionOwner } from './public/agent-roles.js';
import { Failure } from './state.mjs';

const priority = ['blocked', 'review', 'in-progress', 'todo', 'backlog'];

export function unfinishedAgentTasks(tasks, node, agent) {
  return tasks.filter(({ state, owner, executor }) => state !== 'done' && (
    (isDirectionOwner(agent) && agent.direction && owner?.direction === agent.direction && (owner.node ?? 'local') === node)
    || (executor?.thread && (executor.node ?? 'local') === node
      && (!executor.direction || !agent.direction || executor.direction === agent.direction)
      && (executor.thread === (agent.taskThread || agent.thread) || (node === 'local' && !executor.node && (owner?.node ?? 'local') === 'local'
        && owner?.direction === agent.direction && executor.thread === agent.threadAlias)))
  )).sort((left, right) => priority.indexOf(left.state) - priority.indexOf(right.state) || right.id - left.id);
}

export async function readTaskCards(local) {
  const cards = [];
  let before;
  for (;;) {
    const page = await local.request('kanban', { before });
    if (!Array.isArray(page?.tasks)) throw new Failure(502, 'Could not read the task board.');
    cards.push(...page.tasks);
    if (page.next == null) return cards;
    if (!Number.isSafeInteger(page.next) || page.next < 1 || (before && page.next >= Number(before))) {
      throw new Failure(502, 'Could not read the task board.');
    }
    before = String(page.next);
  }
}
