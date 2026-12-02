import { DirectionMemberKind, directionMemberKind, roleForDirectionMember } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';

const { Owner, SubdirectionOwner, TeamWorker, WindowAgent } = DirectionMemberKind;

export function blockedDirectionExecutors(machine, owner) {
  const kind = directionMemberKind(owner);
  if (kind !== Owner && kind !== SubdirectionOwner) return [];
  const members = directionConversations(machine, owner.pane?.session, owner.direction)?.members || [];
  return members.filter((member) => member.role && member.kind !== Owner && member.agent?.state === 'blocked'
    && member.pane.key !== owner.pane.key
    && (kind === Owner || member.pane.directionParent === owner.pane.pane));
}

export function directionConversations(machine, sessionId, direction) {
  if (!machine || !sessionId || !direction) return null;
  const session = machine.sessions?.find(({ id }) => id === sessionId);
  const panes = new Map((session?.windows || []).flatMap(({ panes }) => panes.map((pane) => [pane.key, pane])));
  const members = new Map();

  function add(pane, agent) {
    const chat = Boolean(agent?.chat ?? agent?.structured);
    const kind = directionMemberKind(agent, pane);
    const title = agent?.title || (kind === Owner && session?.title) || pane.windowName || pane.pane;
    if (!members.has(pane.key) || chat) {
      members.set(pane.key, { pane, agent, kind, role: roleForDirectionMember(kind), title, chat });
    }
  }

  for (const agent of machine.agents || []) {
    if (agent.direction !== direction || agent.pane?.session !== sessionId || agent.stale || agent.exited) continue;
    const pane = panes.get(agent.pane.key);
    if (pane || (agent.chat ?? agent.structured)) add(pane || agent.pane, agent);
  }
  for (const pane of panes.values()) {
    if (pane.direction !== direction || members.has(pane.key)) continue;
    const kind = directionMemberKind(null, pane);
    if (kind !== WindowAgent || pane.directionParent) add(pane);
  }

  const rank = { [Owner]: 0, [SubdirectionOwner]: 1, [TeamWorker]: 2, [WindowAgent]: 2 };
  const ordered = [...members.values()].sort((a, b) => rank[a.kind] - rank[b.kind]);
  const main = ordered.find(({ kind }) => kind === Owner);
  const team = ordered.some(({ kind, pane }) => kind === SubdirectionOwner || kind === TeamWorker || pane.directionParent);
  const owners = new Map(ordered.filter(({ kind }) => kind === Owner || kind === SubdirectionOwner)
    .map((entry) => [entry.pane.pane, entry]));
  const counts = new Map();
  for (const { title } of ordered) counts.set(title, (counts.get(title) || 0) + 1);
  return {
    name: session?.title,
    members: ordered.map((entry) => {
      const fallback = team && (entry.kind === SubdirectionOwner || entry.kind === WindowAgent) ? main : undefined;
      const owner = entry.pane.directionParent ? owners.get(entry.pane.directionParent) : fallback;
      return {
        ...entry, repeatedTitle: counts.get(entry.title) > 1,
        owner: owner && [owner.title, counts.get(owner.title) > 1 && owner.pane.pane].filter(Boolean).join(' · '),
      };
    }),
  };
}
