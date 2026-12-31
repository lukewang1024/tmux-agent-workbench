// Interactive tmux actions use the same owner-checked loopback routes as the PWA.
// Neither a list projection nor a tmux pane number authorizes a write.
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { localMoves, peerHandoffText, peerProfiles, sidebarMenu } from './public/menu-order.js';

const plain = text => String(text ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
async function localApi(path, data) {
  const port = process.env.TMUX_AGENT_WORKBENCH_WEB_PORT || '7080';
  if (!/^\d{1,5}$/.test(port)) throw new Error('Invalid local Workbench port');
  const origin = 'http://127.0.0.1:' + port;
  const response = await fetch(origin + '/api/' + path, {
    method: data ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.message || value.error || response.statusText);
  return value;
}

export async function runAction([action, agent, paneId, windowId, lang], { api, ask, print }) {
  const t = (en, zh) => lang === 'zh' ? zh : en;
  const stale = () => { throw new Error(t('Agent changed. Reopen its menu.', '智能体已变化，请重新打开菜单。')); };
  async function resolve() {
    const machine = (await api('workspace')).nodes.find(n => n.id === 'local' && n.state === 'online');
    const item = machine?.agents.find(a => a.id === agent && !a.exited && !a.stale && a.pane?.pane === paneId && a.pane.window === windowId);
    if (!item || !sidebarMenu(item, machine).includes(action)) stale();
    return { item, machine };
  }
  const { item, machine } = await resolve();
  const { pane, organization: info } = item;
  const target = { node: 'local', agent, pane: pane.key, thread: item.thread || null };
  print(item.title);
  const yes = async label => (await ask(label + ' [y/N] ')).toLowerCase() === 'y';
  async function check() {
    const { item: fresh } = await resolve();
    if (fresh.pane.key !== pane.key || fresh.thread !== item.thread || fresh.pane.handoff?.marker !== pane.handoff?.marker) stale();
    return fresh;
  }
  async function pick(options, label) {
    options.forEach((option, i) => print((i + 1) + '. ' + option));
    const value = await ask(label + ' [1–' + options.length + '] ');
    return /^[1-9]\d*$/.test(value) ? Number(value) - 1 : -1;
  }
  if (action === 'organize') {
    const custom = info.custom || {};
    print(t('Enter keeps the current value. A dash restores automatic settings.', '回车保留原值，输入 - 恢复自动设置。'));
    const field = async (label, current, visible) => {
      const value = await ask(label + ' [' + plain(current || visible) + '] ');
      return value === '-' ? '' : value || current || '';
    };
    const title = await field(t('Title', '标题'), custom.title, info.title);
    const group = await field(t('Folder', '文件夹'), custom.group, info.group);
    const tags = await field(t('Manual tags, comma separated', '手动标签，逗号分隔'), custom.tags?.join(', '), '');
    const input = { key: info.key, title, group, tags: tags.split(/[,，]/).map(s => s.trim()).filter(Boolean) };
    if (custom.group && !group) {
      if (!await yes(t('Restore automatic folder ', '恢复自动文件夹 ') + plain(info.automaticGroup))) return;
      input.confirmAutomatic = JSON.stringify([custom.group, info.automaticGroup || '']);
    }
    if (!await yes(t('Save?', '保存？'))) return;
    const latest = (await check()).organization;
    if (latest.key !== info.key || JSON.stringify(latest.custom) !== JSON.stringify(info.custom)) stale();
    await api('agents/organization', input);
  } else if (action === 'rename') {
    const title = await ask(t('New title: ', '新标题：'));
    if (!title) return;
    await check();
    await api('agents/rename', { node: 'local', agent, direction: item.direction, pane: paneId, key: pane.key,
      window: windowId, session: pane.session, windowName: pane.windowName, revision: pane.renameRevision, title });
  } else if (action === 'move') {
    const destinations = localMoves(item, machine);
    const dest = destinations[await pick(destinations.map(d => d.name || d.title || d.id), t('Move to direction', '移动到方向'))];
    if (!dest || !await yes(t('Move?', '确认移动？'))) return;
    await check();
    await api('move-agent', { node: 'local', agent, pane: pane.key, source: pane.session, destination: dest.id, direction: dest.moveDirection });
  } else if (action === 'cli') {
    const call = (operation, args) => api('cli-lifecycle', { ...target, operation, ...args });
    const info = await call('inspect');
    print([info.command, info.version, info.auth].filter(Boolean).join(' · '));
    print(Object.keys(info.capabilities || {}).filter(key => info.capabilities[key] === true).join(' · '));
    const ops = ['login', 'update'].filter(key => info[key]);
    if (!ops.length) { await ask(t('Enter to close', '回车关闭')); return; }
    const op = ops[await pick(ops.map(key => key === 'login' ? t('Sign in', '登录') : t('Update CLI', '更新 CLI')), t('Action', '操作'))];
    if (!op || !await yes(t('Confirm ', '确认 ') + op + '?')) return;
    await check();
    const { job } = await call(op, { ticket: info.ticket });
    let shown = false;
    for (;;) {
      const result = await call('poll', { job });
      if (result.phase === 'finished') break;
      if (result.phase === 'failed') throw new Error(t('CLI operation failed', 'CLI 操作失败'));
      if (!shown && ['authorization', 'device'].includes(result.phase)) {
        shown = true;
        const url = new URL(info.command === 'codex' ? 'https://auth.openai.com/codex/device' : result.link);
        const hosts = { traex: info.traexLoginHosts || [], codex: ['auth.openai.com'], agy: ['accounts.google.com'],
          claude: ['claude.ai', 'platform.claude.com', 'console.anthropic.com'] };
        if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts[info.command]?.includes(url.hostname)) {
          await call('cancel', { job });
          throw new Error('Invalid sign-in URL');
        }
        print(url.href);
        if (result.phase === 'device') print(result.code);
        else {
          const answer = await ask(t('Authorization code: ', '授权码：'), true);
          if (!answer) { await call('cancel', { job }); return; }
          await call('authorize', { job, answer });
        }
      }
      await sleep(1000);
    }
  } else {
    const state = pane.handoff;
    const control = (action, profile, requestId = randomUUID()) => api('peer-handoff',
      { ...target, action, profile, requestId, expected: state?.marker || '' });
    if (state) {
      print(state.profile + ' · ' + state.phase);
      const ops = [];
      if (['failed','blocked','requested'].includes(state.phase)) ops.push('retry');
      if (!['starting','committing'].includes(state.phase)) ops.push('cancel');
      ops.push('refresh');
      const labels = { retry: t('Retry', '重试'), cancel: t('Cancel handoff', '取消交接'), refresh: t('Refresh','刷新') };
      const op = ops[await pick(ops.map(key => labels[key]), t('Handoff progress', '交接进度'))];
      if (!op) return;
      if (op === 'refresh') return runAction([action, agent, paneId, windowId, lang], { api, ask, print });
      if (!await yes(labels[op] + '?')) return;
      await check();
      if (op === 'cancel' || state.phase === 'blocked') return control(op, state.profile);
    }
    const selected = peerProfiles[await pick(peerProfiles.map(p => p.label), t('Target CLI', '目标 CLI'))];
    if (!selected) return;
    const note = await ask(t('Additional context (optional): ', '补充交接信息（选填）：'));
    if (!await yes(t('Check unsent drafts first. Hand off to ', '请先检查未发草稿。确认交接给 ') + selected.label + '?')) return;
    await check();
    const requestId = randomUUID();
    await control('prepare', selected.value, requestId);
    await api('prompt', { ...target, text: peerHandoffText(selected.value, requestId, note), requestId, protocolVersion: 1 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let hidden = false;
  const output = new Writable({ write(chunk, _, done) { if (!hidden) process.stdout.write(chunk); done(); } });
  const reader = createInterface({ input: process.stdin, output, terminal: true });
  const ask = async (prompt, secret = false) => {
    process.stdout.write(plain(prompt));
    hidden = secret;
    try { return (await reader.question('')).trim(); }
    finally { hidden = false; if (secret) process.stdout.write('\n'); }
  };
  try { await runAction(process.argv.slice(2), { api: localApi, ask, print: value => console.log(plain(value)) }); }
  catch (error) { console.error(plain(error.message)); process.exitCode = 1; }
  finally { reader.close(); }
}
