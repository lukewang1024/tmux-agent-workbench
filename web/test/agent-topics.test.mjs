import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentTopics, folderForGoal, organize, topicKey } from '../agent-topics.mjs';

test('goals belong to a node and thread, survive process titles, and follow a new assignment', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-topics-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const write = (file, data) => writeFile(join(dir, file + '.json'), JSON.stringify(data));
  const a = { id: 'a', taskThread: 't', thread: 'provider', title: '运行单测' };
  const b = { id: 'b', thread: 'b', title: '多端文件同步' };
  const nodes = [{ id: 'local', agents: [a, b], pinnedAgents: [a] }, { id: 'other', agents: [a] }];
  const card = { id: 7, title: '快照延迟', state: 'in-progress', assignee: { thread: 't' } };
  await write('tasks', { tasks: { 7: card } });
  await write('agent-topics', { [topicKey('local', a)]: { title: '工作台快照性能', group: '工作台', cards: [7], tags: ['快照'] } });
  const organizer = new AgentTopics(dir, dir);
  const [local, other] = await organizer.apply(nodes);
  assert.equal(local.agents[0].title, '工作台快照性能');
  assert.equal(local.pinnedAgents[0].title, local.agents[0].title);
  assert.notEqual(other.agents[0].title, local.agents[0].title);
  const sidebar = async () => JSON.parse(await readFile(join(dir, 'sidebar-topics.json'), 'utf8'));
  assert.deepEqual((await sidebar()).a.menu, ["organize"]);
  assert.deepEqual((await sidebar()).a.tags, local.agents[0].organization.tags);
  assert.equal((await sidebar()).a.title, local.agents[0].title);
  assert.equal(a.title, '运行单测');
  b.title = 'Report assignment status';
  assert.equal((await new AgentTopics(dir, dir).apply(nodes))[0].agents[1].title, '多端文件同步');
  await write('tasks', { tasks: { 7: { ...card, state: 'review' }, 9: { ...card, id: 9, title: 'AutoFix 群通知' } } });
  await write('topics', { 9: ['自动化', '移动端'], 7: ['自动化'] });
  const info = (await organizer.apply(nodes))[0].agents[0].organization;
  assert.deepEqual(info.tasks, [9, 7]);
  assert.equal(info.group, 'AutoFix');
  assert.equal(info.title, 'AutoFix 群通知');
  assert.equal(info.tags.filter((x) => x === '自动化').length, 1);
  const edit = { key: info.key, group: 'Review', title: '专项', tags: ['质量'] };
  assert.throws(() => organizer.edit({ ...edit, key: 'unknown' }));
  organizer.edit(edit);
  assert.equal((await new AgentTopics(dir, dir).apply(nodes))[0].agents[0].title, '专项');
  assert.equal((await sidebar()).a.group, 'Review');
  organizer.edit({ key: info.key, group: '', title: '', tags: [] });
  assert.equal((await organizer.apply(nodes))[0].agents[0].title, info.title);
});

test('tmux subtitles and web metadata share a single ordered projection', async () => {
  const { terminalSubtitle } = await import('../public/agent-subtitle.js');
  assert.equal(terminalSubtitle({ primary: 8, tasks: [8, 11], group: '工作台', tags: ['工作台', 'Web', 'Web'] }),
    '#8 +1 ·  工作台 · Web');
  assert.equal(terminalSubtitle({ group: '工作台', tags: [] }), ' 工作台');
});

test('folder changes use the live node and pane, tags never move windows and reset restores placement', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-folders-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const organizer = new AgentTopics(dir, dir);
  const agent = { id: 'a', thread: 't', title: 'Check release',
    pane: { folder: '工作台', initialFolder: '工作台', key: '1.2.3.4', session: '$5' } };
  const view = async () => (await organizer.apply([{ id: 'remote', agents: [agent] }]))[0].agents[0].organization;
  const { key, group } = await view();
  assert.equal(group, '工作台');
  const calls = [];
  const move = async (node, args) => {
    calls.push([node, args]);
    agent.pane.folder = args.folder;
  };
  const input = { key, title: '', group: '', tags: ['tag'], node: 'local', pane: 'wrong' };
  await organizer.save(input, move);
  assert.equal(calls.length, 0);
  await assert.rejects(organizer.save({ ...input, group: 'Test' }, async () => { throw Error('stale'); }));
  assert.equal((await view()).group, '工作台');
  await organizer.save({ ...input, group: 'Test' }, move);
  assert.deepEqual(calls[0], ['remote', { agent: 'a', source: '$5', pane: '1.2.3.4', folder: 'Test' }]);
  assert.equal((await view()).group, 'Test');
  await assert.rejects(organizer.save(input, move), /automatic folder/);
  await organizer.save({ ...input, confirmAutomatic: JSON.stringify(['Test', '工作台']) }, move);
  assert.equal(calls[1][1].folder, '工作台');
  assert.equal((await view()).group, '工作台');
});

test('pin drop preserves metadata and a later assignment cannot replace a manual folder', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pin-folder-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agent = { id: 'a', thread: 't', title: 'Workbench',
    pane: { key: '1.2.3.4', session: '$2', window: '@4', folder: '工作台', initialFolder: '工作台' } };
  let organizer = new AgentTopics(dir, dir);
  const node = { id: 'local', agents: [agent], pinnedAgents: [agent] };
  const view = async () => (await organizer.apply([node]))[0].agents[0].organization;
  const { key } = await view();
  organizer.edit({ key, title: 'Manual', group: '', tags: ['Web'] });
  const unpin = { node: 'local', agent: 'a', pane: agent.pane.key, window: '@4' };
  const input = { key, group: 'Design', unpin };
  const events = [];
  const move = async (_, { folder }) => { events.push(folder); agent.pane.folder = folder; };
  const remove = async (_, args) => { events.push(args.pinned); node.pinnedAgents = []; };
  await assert.rejects(organizer.save({ ...input, unpin: { ...unpin, window: '@5' } }, move, remove));
  await assert.rejects(organizer.save(input, async () => { throw Error('stale'); }, remove));
  assert.deepEqual(events, []);
  await organizer.save(input, move, remove);
  assert.deepEqual(events, ['Design', false]);
  await writeFile(join(dir, 'tasks.json'), JSON.stringify({ tasks: { 8: {
    id: 8, state: 'todo', title: 'AutoFix rollout', assignee: { thread: 't' } } } }));
  organizer = new AgentTopics(dir, dir);
  const info = await view();
  assert.deepEqual(info.custom, { title: 'Manual', tags: ['Web'], group: 'Design' });
  assert.equal(info.group, 'Design');
  assert.equal(info.automaticGroup, 'AutoFix');
  const reset = { ...info.custom, key, group: '' };
  await assert.rejects(organizer.save({ ...reset, confirmAutomatic: JSON.stringify(['Design', '工作台']) }, move));
  await organizer.save({ ...reset, confirmAutomatic: JSON.stringify(['Design', 'AutoFix']) }, move);
  assert.equal((await view()).group, 'AutoFix');
});

test('launch and sidebar use the business goal without treating the CLI or waiting prompt as a folder', () => {
  for (const [title, expected] of [
    ['等待 Workbench 正式派卡，检查 VNC 连接', '桌面控制'],
    ['用 AGY 检查资源机状态', '资源运维'],
    ['修复工作台侧栏的 AGY 状态', '工作台'],
    ['等待工作台派单', '其他任务'],
  ]) {
    assert.equal(folderForGoal(title), expected);
    const info = organize({}, [{ id: 1, title, state: 'todo' }], {});
    assert.equal(info.group, expected);
    if (title.includes('AGY')) assert.ok(info.tags.includes('AGY'));
  }
});
