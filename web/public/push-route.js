const marker = '#completion=';
const nodePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const agentPattern = /^agent-[a-f0-9]{24}$/;
const panePattern = /^\d{1,20}(?:\.\d{1,20}){3}$/;
const threadPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function target(parts) {
  if (!Array.isArray(parts) || parts.length !== 4) return;
  const [node, id, pane, thread] = parts;
  if (typeof node === 'string' && nodePattern.test(node)
      && typeof id === 'string' && agentPattern.test(id)
      && typeof pane === 'string' && panePattern.test(pane)
      && (thread === null || (typeof thread === 'string' && threadPattern.test(thread)))) {
    return { node, id, pane, thread };
  }
}

export function completionHref(node, agent) {
  const parts = [node, agent.id, agent.pane?.key, agent.thread || null];
  if (target(parts)) return '/' + marker + encodeURIComponent(JSON.stringify(parts));
}

export function completionFromHash(hash) {
  if (!hash.startsWith(marker) || hash.length > 512) return;
  try { return target(JSON.parse(decodeURIComponent(hash.slice(marker.length)))); } catch {}
}

export function findCompletionAgent(machine, { node, id, pane, thread }) {
  if (machine?.id !== node || machine.state !== 'online' || !machine.snapshotAvailable) return;
  return machine.agents?.find((agent) => !agent.exited && !agent.stale && agent.id === id
    && agent.pane?.key === pane && (agent.thread || null) === thread);
}
