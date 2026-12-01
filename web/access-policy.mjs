export const ownerGrant = Object.freeze({ role: 'owner', nodes: Object.freeze([]) });

export function normalizeGrant(grant, isPaired) {
  if (grant === null || typeof grant !== 'object' || Array.isArray(grant) || !Object.hasOwn(grant, 'role')
      || Object.keys(grant).some((key) => key !== 'role' && key !== 'nodes')) return null;
  const { role, nodes } = grant;
  if (role === 'owner') {
    if (Object.hasOwn(grant, 'nodes') && (!Array.isArray(nodes) || nodes.length !== 0)) return null;
    return ownerGrant;
  }
  if ((role !== 'operator' && role !== 'viewer') || !Object.hasOwn(grant, 'nodes')
      || !Array.isArray(nodes) || !nodes.length) return null;

  const allowed = new Set();
  for (const node of nodes) {
    if (typeof node !== 'string' || (node !== 'local' && !allowed.has(node) && !isPaired(node))) return null;
    allowed.add(node);
  }
  return { role, nodes: [...allowed] };
}

export function storedGrant(grant, isPaired) {
  // Deduplicate new input, but reject persisted grants that were never normalized.
  const normalized = normalizeGrant(grant, isPaired);
  if (normalized && normalized.role !== 'owner' && normalized.nodes.length !== grant.nodes.length) return null;
  return normalized;
}
