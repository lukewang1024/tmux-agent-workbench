import { sidebarMenu } from './public/menu-order.js';
import { terminalSubtitle } from './public/agent-subtitle.js';
import { Queries } from './queries.mjs';
import { boardVersion, boardCards, sidebarVersion } from './state-db.mjs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Failure, hash, readJson, writeJson } from './state.mjs';

// Use the same subject order for initial placement and display.
const subjects = [
  ['工作台', /workbench|工作台|侧栏|sidebar|tmux|切换会话|多 CLI/i],
  ['AutoRun', /autorun|自动运行/i], ['AutoFix', /autofix|自动修复/i],
  ['桌面控制', /computer use|桌面控制|X11|VNC/i],
  ['工作流与知识', /workflow|工作流|知识库|任务群|code review/i],
  ['资源运维', /资源机|CloudIDE|磁盘|Worker|虚拟机|host-only|运维/i],
  ['执行平台', /派单|Remote Agent|Peer|控制台/i],
  ['数据分析', /数据分析|埋点|报表/i], ['产品协作', /周报|产品|价值故事/],
];
const facets = [['性能', /性能|延迟|卡顿|快照/], ['复核', /复核|复评|评审|review/i], ['验收', /验收|E2E/i],
  ['移动端', /移动端|手机|Android|iOS/i], ['派单', /派单|调度/], ['会话', /会话|session/i], ['终端', /终端|terminal/i],
  ...['Codex', 'AGY', 'CLI', 'CloudIDE', 'Windows', 'Mac', 'Worker'].map((tag) => [tag, new RegExp(tag, 'i')])];
// A launcher or a delivery instruction is not a task subject. Keep CLI
// names as facets, and use the same matching rules before and after launch.
function matchingSubjects(text) {
  const objective = text.replace(/等待\s*(?:Workbench|工作台)\s*(?:正式)?(?:派卡|派单|分配任务)/gi, '');
  return subjects.filter(([, re]) => re.test(objective)).map(([name]) => name);
}
export function folderForGoal(goal) {
  return matchingSubjects(goal)[0] || '其他任务';
}
const generic = /^(?:[[]Workbench|[<{]|Report assignment|Acknowledge|Prepare direction report|Handle (?:Workbench|lifecycle|coding CLI)|Accept coding CLI|Await guidance|Direction Expert|Owner$|Executor$|Codex$|Antigravity$|Previous Agent|__workbench_switch_|[a-f0-9-]{20,}$|(?:等待|准备)(?:接收)?任务|处理 Workbench|确认工作台会话就绪|(?:运行|执行|重跑|跑完|补充)(?:单测|测试|构建|回归)|(?:检查|查看|读取)(?:日志|进度|状态|代码)|更新进度|提交代码|汇报进度)/i;
function useful(text) {
  const title = text?.trim().split('\n')[0];
  return title && !generic.test(title) ? title.replace(/Owner|Executor/gi, 'Agent').slice(0, 96) : '';
}
const priority = ['in-progress', 'review', 'todo', 'blocked', 'backlog', 'done', 'cancelled', 'archived'];
export function topicKey(node, agent) {
  return JSON.stringify([node, agent.taskThread || agent.thread || agent.id]);
}
export function organize(agent, cards, topics, seed, anchor) {
  const active = cards.filter((t) => !['done', 'cancelled', 'archived'].includes(t.state));
  const primary = active[0] || cards[0];
  const selected = active.length ? active : cards.slice(0, 1);
  const curated = seed && (!primary || seed.cards.includes(primary.id)) && !active.some((t) => !seed.cards.includes(t.id));
  const history = Boolean(agent.terminatedAt || /^(Previous Agent |__workbench_switch_)/.test(agent.session));
  const goal = (curated && seed.title) || useful(primary?.title) || anchor || useful(agent.title);
  const title = agent.manualTitle || goal || useful(agent.session) || agent.kind || 'Agent';
  const text = [title, ...selected.map((t) => t.title)].join(' ');
  const labels = selected.flatMap(({ id }) => topics[id] || []);
  const matching = matchingSubjects(text);
  const group = subjects.find(([name]) => labels.includes(name))?.[0] || (curated && seed.group)
    || matching[0] || folderForGoal(agent.pane?.folder ? '' : agent.session || '');
  const tags = [...new Set([group, ...labels, ...(curated ? seed.tags : []), ...matching,
    ...facets.filter(([, re]) => re.test(text)).map(([name]) => name)])];
  return { title, group, tags, history, tasks: active.map(({ id }) => id),
    ...(primary && { primary: primary.id }), ...(active.length > 1 && { goals: active.map((t) => t.title) }) };
}

// Atomic file replacement changes the inode. Keep a small projection between polls,
// never retain task descriptions, messages or evidence in the sidebar index.
export class AgentTopics {
  queries = new Queries();
  #sidebar;
  #sidebarRevision;
  constructor(directory, board) {
    this.board = board;
    this.path = join(directory, 'agent-goals.json');
    this.seeds = readJson(join(directory, 'agent-topics.json'), {});
    this.goals = readJson(this.path, {});
    this.customPath = join(directory, 'agent-organization.json');
    this.custom = readJson(this.customPath, {});
    this.visible = new Set();
    this.placements = new Map();
    this.automaticGroups = new Map();
    this.saving = new Set();
  }
  async save(input, move, unpin, order) {
    const { unpin: pinned, relative, before } = input;
    const drop = pinned || input.arrange;
    const custom = this.custom[input.key];
    if (drop) input = { title: custom?.title || '', tags: custom?.tags || [], key: input.key, group: input.group };
    this.validate(input);
    const { key } = input;
    if (this.saving.has(key)) throw new Failure(409, 'Folder change in progress.');
    const place = this.placements.get(key);
    const group = input.group.trim();
    if (drop && (!group || !place || Boolean(place.pinned) !== Boolean(pinned) || place.pane !== drop.pane || place.agent !== drop.agent
        || place.node !== drop.node || place.window !== drop.window)) {
      throw new Failure(409, 'The pinned Agent changed. Refresh and try again.');
    }
    if (custom?.group && !group && input.confirmAutomatic !== JSON.stringify([custom.group, this.automaticGroups.get(key) || ''])) {
      throw new Failure(409, 'Review the automatic folder before removing the manual folder.');
    }
    const neighbor = relative && this.placements.get(relative.key);
    if (relative && (!drop || typeof before !== 'boolean' || !neighbor || neighbor.pinned || neighbor.node !== place.node
        || neighbor.pane !== relative.pane || neighbor.agent !== relative.agent || neighbor.window === place.window
        || neighbor.group !== group)) throw new Failure(409, 'The destination changed. Refresh and try again.');
    const reorder = () => order(place.node, { agent: place.agent, pane: place.pane,
      relative: { agent: neighbor.agent, pane: neighbor.pane }, before });
    this.saving.add(key);
    try {
      if (drop && !pinned && group === place.group) {
        if (relative) await reorder();
        return { saved: true };
      }
      if (place && (drop || group !== (custom?.group || ''))) {
        const { node, automatic, current, agent, pane, source } = place;
        const folder = group || automatic;
        if (folder !== current) await move(node, { agent, pane, source, folder });
      }
      const saved = this.edit(input);
      if (pinned) {
        try {
          await unpin(place.node, { scope: 'agent', pane: place.pane, target: place.window, pinned: false });
        } catch {
          throw new Failure(409, 'Folder saved. Could not unpin the Agent. Refresh and retry.', 'folder_unpin_failed');
        }
      }
      if (relative) await reorder();
      return saved;
    } finally {
      this.saving.delete(key);
    }
  }
  validate({ key, title, group, tags }) {
    if (!this.visible.has(key)) throw new Failure(409, 'Refresh the Agent list.');
    const valid = (text, max) => typeof text === 'string' && text.length <= max && !/[\x00-\x1f\x7f]/.test(text);
    if (['@pins', '@other', '@history'].includes(group?.trim?.())) throw new Failure(400, 'Reserved folder name.');
    if (!valid(title, 80) || !valid(group, 32) || !Array.isArray(tags) || tags.length > 12
        || tags.some((tag) => !valid(tag, 32))) throw new Failure(400, 'Invalid Agent title, group or tags.');
  }
  edit({ key, title, group, tags }) {
    this.validate({ key, title, group, tags });
    const next = { ...this.custom };
    const value = { title: title.trim(), group: group.trim(), tags: [...new Set(tags.map((t) => t.trim()).filter(Boolean))] };
    if (value.title || value.group || value.tags.length) next[key] = value;
    else delete next[key];
    writeJson(this.customPath, next, { durable: true });
    this.custom = next;
    return { saved: true };
  }
  async #refresh() {
    const [tasks, topics] = ['tasks.json', 'topics.json'].map((name) => join(this.board, name));
    const revision = boardVersion(this.board, ['tasks', 'topics', 'continuity']);
    const stats = revision ? null : await Promise.all([tasks, topics].map((path) => stat(path).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    })));
    const version = revision ?? stats.map((s) => s && [s.ino, s.mtimeMs, s.size].join(':')).join('/');
    return this.queries.read('topics', '', async () => {
      const parse = async (p) => JSON.parse(await readFile(p, 'utf8'));
      const board = revision ? { tasks: boardCards(this.board) } : stats[0] ? await parse(tasks) : {};
      const labels = revision ? readJson(topics, {}) : stats[1] ? await parse(topics) : {};
      const index = new Map();
      for (const { id, title, state, assignee } of Object.values(board.tasks || {})) {
        if (!assignee?.thread) continue;
        const key = topicKey(assignee.node || 'local', assignee);
        if (!index.has(key)) index.set(key, []);
        index.get(key).push({ id, title, state });
      }
      for (const cards of index.values()) cards.sort((a, b) => priority.indexOf(a.state) - priority.indexOf(b.state) || b.id - a.id);
      const continuity = revision ? readJson(join(this.board, 'agent-continuity.json'), {}) : {};
      return { index, labels, continuity };
    }, version);
  }
  async apply(nodes) {
    const { index, labels, continuity } = await this.#refresh();
    let changed = false;
    const visible = new Set();
    const placements = new Map();
    const automaticGroups = new Map();
    const result = nodes.map((node) => {
      const pins = new Map(node.pinnedAgents?.filter((pin) => !pin.fixedPin && !pin.assistant)
        .map((pin) => [pin.id, pin.pane?.key]));
      const assistants = new Set(node.pinnedAgents?.filter((a) => a.assistant).map((a) => a.id));
      const decorate = (agent, live) => {
        if (assistants.has(agent.id) || agent.kind === 'shell') return agent;
        const key = topicKey(node.id, agent);
        const prior = node.id === 'local' && continuity[agent.taskThread || agent.thread];
        const seed = prior || this.seeds[key];
        const cards = index.get(key) || [];
        const goal = useful(agent.title);
        if (!seed && !cards.length && !this.goals[key] && !agent.manualTitle && !agent.terminatedAt
            && goal && goal !== agent.session && (agent.taskThread || agent.thread)) {
          this.goals[key] = goal;
          changed = true;
        }
        const organization = organize(agent, cards, labels, seed, this.goals[key]);
        const automatic = organization.tasks.length ? organization.group : agent.pane?.initialFolder || organization.group;
        if (agent.pane?.folder) {
          organization.group = agent.pane.folder;
          organization.tags = [...new Set([organization.group, ...organization.tags])];
        }
        if (prior?.replaces) organization.replaces = prior.replaces;
        organization.key = hash(prior ? topicKey(node.id, { thread: prior.original }) : key);
        if (live || !automaticGroups.has(organization.key)) automaticGroups.set(organization.key, automatic);
        if (agent.pane?.key && !agent.exited && !agent.terminatedAt && !agent.stale
            && live && !organization.history) {
          placements.set(organization.key, { node: node.id, agent: agent.id, pane: agent.pane.key,
            group: this.custom[organization.key]?.group || organization.group,
            window: agent.pane.window, pinned: !agent.fixedPin && !agent.pane.linked && !agent.pane.teamPane
              && pins.get(agent.id) === agent.pane.key,
            source: agent.pane.session, current: agent.pane.folder, automatic });
        }
        visible.add(organization.key);
        const custom = this.custom[organization.key];
        if (custom) {
          organization.custom = custom;
          if (custom.group) {
            organization.group = custom.group;
            organization.automaticGroup = automatic;
          }
          if (custom.title) organization.title = custom.title;
          organization.tags = [...new Set([organization.group, ...custom.tags, ...organization.tags])];
        }
        return { ...agent, title: organization.title, organization };
      };
      return { ...node, ...Object.fromEntries(['agents', 'pinnedAgents', 'terminatedAgents']
        .filter((key) => node[key]).map((key) => [key, node[key].map((agent) => decorate(agent, key === 'agents'))])) };
    });
    // Publish only the local display projection. Never let a remote node or
    // a terminated instance overwrite a live tmux Agent with the same ID.
    const local = result.find((node) => node.id === 'local');
    if (local && local.state !== 'offline' && local.snapshotAvailable !== false && !local.catalogStale) {
      const index = new Map();
      for (const agent of [...local.agents || [], ...local.pinnedAgents || []]) {
        if (!agent.organization || agent.exited || agent.terminatedAt) continue;
        const { title, group, tags, history } = agent.organization;
        if (index.has(agent.id)) continue;
        index.set(agent.id, { title, group, tags, history, menu: sidebarMenu(agent, local), subtitle: terminalSubtitle(agent.organization) });
      }
      const projection = Object.fromEntries([...index].sort(([a], [b]) => a.localeCompare(b)));
      const signature = JSON.stringify(projection);
      // Partial catalogs can be empty during a refresh. A stale entry is
      // harmless: the terminal only consults IDs in its live inventory.
      if (index.size) {
        try {
          if (signature !== this.#sidebar || sidebarVersion(this.board) !== this.#sidebarRevision) {
            writeJson(join(this.board, 'sidebar-topics.json'), projection);
            this.#sidebarRevision = sidebarVersion(this.board);
            this.#sidebar = signature;
          }
        } catch { /* A read-only board can still serve the Web view. */ }
      }
    }
    this.visible = visible;
    this.placements = placements;
    this.automaticGroups = automaticGroups;
    if (changed) {
      try { writeJson(this.path, this.goals); } catch { /* Keep the session goals in memory on a read-only volume. */ }
    }
    return result;
  }
}
