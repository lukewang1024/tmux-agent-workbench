import { Failure } from './state.mjs';

const priority = ['blocked', 'review', 'in-progress', 'todo', 'backlog'];

export function taskEnded(state) {
  return state === 'done' || state === 'cancelled' || state === 'archived';
}

export function assignedToAgent({ assignee }, node, agent) {
  return Boolean(assignee?.thread && (assignee.node ?? 'local') === node
    && (assignee.thread === (agent.taskThread || agent.thread)
      || (node === 'local' && assignee.thread === agent.threadAlias)));
}

export function unfinishedAgentTasks(tasks, node, agent) {
  return tasks.filter((task) => !taskEnded(task.state) && assignedToAgent(task, node, agent)).sort((left, right) => priority.indexOf(left.state) - priority.indexOf(right.state) || right.id - left.id);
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
