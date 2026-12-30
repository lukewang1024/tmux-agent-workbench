function matchingAssignment(agent, assignment) {
  return assignment && (!assignment.executorDirection || !agent.direction
    || assignment.executorDirection === agent.direction) ? assignment : null;
}

export function hasTransferredExecutor(agents, assignments, node) {
  return agents.some((agent) => {
    const assigned = matchingAssignment(agent, assignments.find((entry) => entry.executorNode === node
      && entry.executorThread === (agent.taskThread || agent.thread)));
    return assigned && (assigned.ownerNode !== node || assigned.ownerDirection !== agent.direction);
  });
}

export function directionForest(machines, assignments, isHidden, sortMode, { separatePins = true } = {}) {
  const ranks = { blocked: 4, done: 3, working: 2, background: 1.5, idle: 1 };
  const entries = [];
  const owners = new Map();
  const panes = new Map();
  const executorAssignments = new Map(assignments.map((entry) =>
    [entry.executorNode + '/' + entry.executorThread, entry]));
  for (const machine of machines) {
    const live = new Map((machine.agents || [])
      .filter((agent) => !agent.exited)
      .map((agent) => [agent.id, agent]));
    const pinned = new Map((machine.pinnedAgents || []).map((agent, index) => [agent.id, { agent, index }]));
    const order = new Map((machine.sidebar?.agentRows || []).map((agent, index) => [agent.id, index]));
    const dismissals = new Set((machine.dismissedTerminations || []).map(({ id, at }) => id + '/' + at));
    const closed = new Set(machine.manuallyClosedThreads || []);
    const active = [...live.values()];
    const threads = new Set(active.map((agent) => agent.thread || agent.id));
    const ended = (machine.terminatedAgents || []).filter((agent) => !threads.has(agent.thread || agent.id));
    for (const agent of ended) threads.add(agent.thread || agent.id);
    for (const agent of [...active, ...ended]) if (agent.taskThread) threads.add(agent.taskThread);
    for (const assignment of assignments) {
      if (assignment.executorNode !== machine.id || !assignment.terminatedAt || threads.has(assignment.executorThread)
          || closed.has(assignment.executorThread)) continue;
      threads.add(assignment.executorThread);
      ended.push({
        id: assignment.executorThread, thread: assignment.executorThread, title: assignment.executorTitle,
        direction: assignment.executorDirection, kind: 'codex', terminatedAt: assignment.terminatedAt,
      });
    }
    const represented = new Set([...active, ...ended].map(({ id }) => id));
    const pinnedOnly = [...pinned.values()].map(({ agent }) => agent).filter((agent) =>
      !represented.has(agent.id) && !threads.has(agent.thread || agent.id));
    for (const agent of [...active, ...ended, ...pinnedOnly]) {
      const pin = pinned.get(agent.id);
      const item = pin ? { ...pin.agent, ...agent, pinOrderKey: pin.agent.pinOrderKey } : agent;
      const entry = {
        machine, agent: item, children: [], pin: pin?.index ?? agent.rosterPin, order: order.get(agent.id) ?? agent.rosterOrder,
        dismissed: Boolean(agent.terminatedAt && dismissals.has((agent.thread || agent.id) + '/' + agent.terminatedAt)),
      };
      entries.push(entry);
      if (agent.direction && agent.expert) {
        const key = machine.id + '/' + agent.direction;
        if (!owners.has(key)) owners.set(key, entry);
      }
      const pane = agent.pane?.pane || agent.paneId;
      if (pane && !panes.has(machine.id + '/' + pane)) panes.set(machine.id + '/' + pane, entry);
    }
  }

  const parents = new Map();
  for (const entry of entries) {
    const { agent, machine } = entry;
    // Pinned rows stay accessible in the rack even when their Owner is collapsed.
    if (agent.expert || (separatePins && entry.pin !== undefined)) continue;
    const assignment = matchingAssignment(agent, executorAssignments.get(machine.id + '/' + (agent.taskThread || agent.thread)));
    const assignedOwner = assignment ?? (agent.terminatedAt && agent.rosterOwner && {
      ownerNode: agent.rosterOwner.node, ownerDirection: agent.rosterOwner.direction,
    });
    const nativeParent = agent.pane?.directionParent || agent.parentPane;
    // An assigned Owner may be outside this catalog. Keep the Executor ungrouped
    // until that Owner is visible instead of attaching it to the old direction.
    const parent = assignedOwner
      ? owners.get(assignedOwner.ownerNode + '/' + assignedOwner.ownerDirection)
      : panes.get(machine.id + '/' + nativeParent)
        || owners.get((agent.pane?.directionHostOwner || machine.id) + '/' + agent.direction);
    if (parent && parent !== entry) parents.set(entry, parent);
  }

  const roots = [];
  for (const entry of entries) {
    const parent = parents.get(entry);
    // A malformed pane relationship cannot hide its members or recurse forever.
    const ancestors = new Set([entry]);
    let ancestor = parent;
    while (ancestor && !ancestors.has(ancestor)) {
      ancestors.add(ancestor);
      ancestor = parents.get(ancestor);
    }
    if (parent && !ancestor) parent.children.push(entry);
    else roots.push(entry);
  }
  const priority = ({ pin }) => pin !== undefined ? 0 : 1;
  const rank = ({ agent, children }) => children.reduce((max, child) => Math.max(max, rank(child)), ranks[agent.state] || 0);
  const sort = (a, b) => priority(a) - priority(b)
    || (a.pin ?? Infinity) - (b.pin ?? Infinity)
    || (sortMode === 'prioritized' ? rank(b) - rank(a)
      : (a.agent.session || '').localeCompare(b.agent.session || ''))
    || (a.machine.id === b.machine.id && a.pin === undefined
      ? (a.agent.organization?.group || '').localeCompare(b.agent.organization?.group || '')
        || (a.agent.displayIndex ?? a.agent.pane?.windowIndex) - (b.agent.displayIndex ?? b.agent.pane?.windowIndex)
      : 0)
    || (a.order ?? Infinity) - (b.order ?? Infinity)
    || Number(Boolean(b.agent.terminatedAt)) - Number(Boolean(a.agent.terminatedAt))
    || a.agent.title.localeCompare(b.agent.title);

  function visible(entry) {
    entry.children = entry.children.sort(sort).flatMap(visible);
    if (isHidden(entry.agent.state)) return entry.children;
    return !entry.dismissed || entry.children.length ? [entry] : [];
  }
  const forest = roots.sort(sort).flatMap(visible);
  if (separatePins) {
    const complete = directionForest(machines, assignments, isHidden, sortMode, { separatePins: false });
    const childrenByIdentity = new Map();
    const collect = (entries) => {
      for (const entry of entries) {
        childrenByIdentity.set(JSON.stringify([entry.machine.id, entry.agent.id]), entry.children);
        collect(entry.children);
      }
    };
    collect(complete);
    const annotate = (entries) => {
      for (const entry of entries) {
        entry.ownedChildren = childrenByIdentity.get(JSON.stringify([entry.machine.id, entry.agent.id])) || [];
        annotate(entry.children);
      }
    };
    annotate(forest);
  }
  return forest;
}

export function directionDescendants(machines, assignments, node, agent) {
  const pending = directionForest(machines, assignments, () => false, undefined, { separatePins: false });
  for (const entry of pending) {
    if (entry.machine.id === node && entry.agent.id === agent) {
      return descendantsOf(entry);
    }
    pending.push(...entry.children);
  }
  return [];
}

export function descendantsOf(entry) {
  // Return descendants before their parents so closing a branch leaves its
  // Owner in place until its Executors have been closed.
  const children = [...entry.children];
  for (const child of children) children.push(...child.children);
  return children.reverse();
}
