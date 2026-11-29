export function directionConversations(machine, sessionId, direction) {
  if (!machine || !sessionId || !direction) return null;
  const session = machine.sessions?.find(({ id }) => id === sessionId);
  const panes = new Map((session?.windows || []).flatMap(({ panes }) => panes.map((pane) => [pane.key, pane])));
  const members = new Map();

  function add(pane, agent) {
    const chat = Boolean(agent?.chat ?? agent?.structured);
    const role = agent?.expert || pane.directionExpert ? 'owner' : pane.directionSubowner ? 'subowner'
      : pane.directionTeamWorker ? 'worker' : 'subagent';
    const title = agent?.title || (role === 'owner' && session?.title) || pane.windowName || pane.pane;
    if (!members.has(pane.key) || chat) members.set(pane.key, { pane, agent, role, title, chat });
  }

  for (const agent of machine.agents || []) {
    if (agent.direction !== direction || agent.pane?.session !== sessionId || agent.stale || agent.exited) continue;
    const pane = panes.get(agent.pane.key);
    if (pane || (agent.chat ?? agent.structured)) add(pane || agent.pane, agent);
  }
  for (const pane of panes.values()) {
    if (pane.direction !== direction || members.has(pane.key)) continue;
    if (pane.directionExpert || pane.directionSubowner || pane.directionParent || pane.directionTeamWorker) add(pane);
  }

  const rank = { owner: 0, subowner: 1, worker: 2, subagent: 2 };
  const ordered = [...members.values()].sort((a, b) => rank[a.role] - rank[b.role]);
  const main = ordered.find(({ role }) => role === 'owner');
  const team = ordered.some(({ role, pane }) => role === 'subowner' || role === 'worker' || pane.directionParent);
  const owners = new Map(ordered.filter(({ role }) => role === 'owner' || role === 'subowner')
    .map((entry) => [entry.pane.pane, entry]));
  const counts = new Map();
  for (const { title } of ordered) counts.set(title, (counts.get(title) || 0) + 1);
  return {
    name: session?.title, team,
    members: ordered.map((entry) => {
      const fallback = team && (entry.role === 'subowner' || entry.role === 'subagent') ? main : undefined;
      const owner = entry.pane.directionParent ? owners.get(entry.pane.directionParent) : fallback;
      return {
        ...entry, repeatedTitle: counts.get(entry.title) > 1,
        owner: owner && [owner.title, counts.get(owner.title) > 1 && owner.pane.pane].filter(Boolean).join(' · '),
      };
    }),
  };
}
