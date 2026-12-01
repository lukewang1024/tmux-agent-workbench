export const AgentRole = Object.freeze({ Owner: 'owner', Executor: 'executor' });

// A direction's topology matters for routing and grouping. Every member below
// the root owner has the same product-facing role.
export const DirectionMemberKind = Object.freeze({
  Owner: 'owner',
  SubdirectionOwner: 'subowner',
  TeamWorker: 'worker',
  WindowAgent: 'subagent',
});
const { Owner, SubdirectionOwner, TeamWorker, WindowAgent } = DirectionMemberKind;
const memberKinds = new Set(Object.values(DirectionMemberKind));

// The launch request values are also accepted by already deployed connectors.
export const LaunchRole = Object.freeze({ Direction: 'direction', Executor: 'subagent' });

export function directionMemberKind(agent, pane = agent?.pane) {
  if (memberKinds.has(agent?.directionMemberKind)) return agent.directionMemberKind;
  // Older connectors describe roles with these markers.
  if (agent?.expert || pane?.directionExpert) return Owner;
  if (pane?.directionSubowner) return SubdirectionOwner;
  if (pane?.directionTeamWorker) return TeamWorker;
  return agent?.direction || agent?.worker?.direction || pane?.direction ? WindowAgent : null;
}

export function roleForDirectionMember(kind) {
  return kind === Owner ? AgentRole.Owner : memberKinds.has(kind) ? AgentRole.Executor : null;
}

export function agentRole(agent, pane) {
  return roleForDirectionMember(directionMemberKind(agent, pane));
}

export function isDirectionOwner(agent, pane) {
  return agentRole(agent, pane) === AgentRole.Owner;
}

export function agentRoleLabel(t, role) {
  if (role === AgentRole.Owner) return t('agentRoleOwner');
  if (role === AgentRole.Executor) return t('agentRoleExecutor');
  return '';
}

export function executorCountLabel(t, count) {
  return t('agentExecutorCount', { count });
}

export function executorAction(t, key = 'addAgentRole') {
  return t(key, { role: agentRoleLabel(t, AgentRole.Executor) });
}

const legacyRoleTitles = new Map([
  ['direction expert', AgentRole.Owner],
  ['direction owner', AgentRole.Owner],
  ['方向专家', AgentRole.Owner],
  ['subagent', AgentRole.Executor],
  ['subdirection owner', AgentRole.Executor],
  ['team worker', AgentRole.Executor],
  ['子智能体', AgentRole.Executor],
  ['子方向负责人', AgentRole.Executor],
  ['团队子智能体', AgentRole.Executor],
]);

export function agentRoleTitle(t, title, role) {
  const legacy = role && legacyRoleTitles.get(title?.toLowerCase());
  return legacy === role && role ? agentRoleLabel(t, role) : title;
}

export function directionWindowTitle(t, title, panes) {
  const role = legacyRoleTitles.get(title?.toLowerCase());
  return role && panes.some((pane) => agentRole(null, pane) === role) ? agentRoleTitle(t, title, role) : title;
}
