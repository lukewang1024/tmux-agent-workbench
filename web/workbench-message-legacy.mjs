// Compatibility with envelopes written before Workbench used a structured first line.
const directionReportHeader = /^\[Workbench direction · Subagent report · (%\d+)\]\r?\n/;
const directionAssignmentHeader = /^\[Workbench direction · Expert assignment · (%\d+)\]\r?\n/;
const userAssignmentHeader = /^\[Workbench direction · User assignment\]\r?\n/;
// These are the exact first lines emitted by older Core launchers.
const assignedOwner = 'Read AGENTS.md, adopt the subdirection owner role, and carry out the assignment below.';
const assignedMember = "You are a Workbench direction subagent. Keep work scoped to assignments from the user and this direction’s expert. Write one closing report per assignment with outcomes, verification, and remaining blockers using tmux-agent-workbench direction report --message '...'. Workbench delivers your latest report when your turn finishes. Keep progress in your own conversation or task card. Request human decisions with tmux-agent-workbench direction confirmations request --title '...' --message '...'. If the user settles a listed item in chat, record it with tmux-agent-workbench direction confirmations resolve --id ID --message '...'.";
const readyMessages = new Map([
  ['Read AGENTS.md and adopt the direction expert role. Wait for user guidance or a Workbench message before taking action.',
    'Waiting for user guidance or a Workbench message.'],
  ['Read AGENTS.md and adopt the subdirection owner role. Wait for user guidance or an assignment from the direction owner.',
    'Waiting for user guidance or an assignment.'],
  [assignedMember + ' Stay idle for an assignment.', 'Waiting for an assignment.'],
  ['Read the workspace AGENTS.md. You are the single machine-wide Workbench tmux manager. Confirm readiness without running tools or changing tmux; wait for a queued ticket.',
    'Waiting for a Workbench automatic split ticket.'],
]);
const inboxAssignmentHeader = /^\[Workbench Inbox · 用户委派\](?:[ \t]+([^\r\n]*))?(?:\r?\n|$)/;
const inboxNoticeHeader = /^\[Workbench Inbox · ([^\]\r\n]+)\](?:[ \t]+([^\r\n]*))?(?:\r?\n|$)/;
const directionNoticeHeader = /^\[Workbench direction · Expert (assignment update|scope update|review|note) · (%\d+)\](?:[ \t]+([^\r\n]*))?(?:\r?\n|$)/;
const terminalNoticeHeader = /^\[Workbench direction · 全屏 TUI 切换回执\]\r?\n/;
const workspaceNoticeHeader = /^\[Workbench (跨方向依赖 · [^\]\r\n]+|#[1-9]\d* \/ [^\]\r\n]+)\](?:[ \t]+([^\r\n]*))?(?:\r?\n|$)/;
const confirmationNotice = /^\[Workbench confirmation · Resolved · ([0-9a-f-]+)\]\r?\n([^\r\n]+)\r?\n\r?\nQuestion: ([\s\S]+?)\r?\n\r?\nAnswer: ([\s\S]+?)\r?\n\r?\nApply this answer to the existing work\. If this confirmation ID was already handled, do not repeat the action\.[ \t\r\n]*$/;
const handoffHeader = /^You are taking over an in-progress coding task from another coding agent\.\r?\n(?:[^\r\n]+\r?\n){5}\r?\n\[workbench context\]\r?\nsource_session: ([^\r\n]*)\r?\nsource_window: ([^\r\n]*)\r?\nsource_pane: %\d+\r?\n(?:[^\r\n]+\r?\n){8}\r?\n\[agent handoff\]\r?\n/;
const executorHandoffHeader = /^\[Workbench Executor handoff(?: · Task #([1-9]\d*))?\]\r?\n/;
const managerTicketHeader = /^Process this Workbench automatic split ticket\. Check `tmux-agent-workbench auto-split status` and match ticket ID `([0-9a-f-]+)` before making changes\./;
const kanbanNoticeHeader = /^\[Workbench Task · ([1-9]\d*) · revision ([1-9]\d*)\]\r?\n([^\r\n]+)\r?\n\r?\n/;
const kanbanAssignmentFooter = /\r?\n\r?\nRead this card with tmux-agent-workbench kanban show ([1-9]\d*)\. Update it with your current revision\. If you already acted on this notification, do not repeat the action\.[ \t\r\n]*$/;
const kanbanUpdateFooter = /\r?\n\r?\nView this card with tmux-agent-workbench kanban show ([1-9]\d*)\. Do not reply or update the card just to acknowledge this notice\.[ \t\r\n]*$/;
const kanbanRetirementBody = /^The Owner accepted the result and asked you to reflect and end your Executor session\.\r?\nRecord lessons and unresolved follow-up with tmux-agent-workbench kanban retire ([1-9]\d*) --revision ([1-9]\d*) --note 'Reflection'\. Once it succeeds, end your session\. If you already acted on this notification, do not repeat the action\.[ \t\r\n]*$/;
const directionReportMetadata = /^\[Workbench report metadata\] ([^\r\n]+)\r?\n/;
const directionStatusHeader = /^\[Workbench direction · subagent updates\]\r?\n([^\r\n]+)(?:\r?\nUse direction status for the live roster\.[^\r\n]*)?$/;
// Compatibility with earlier plain-text watcher messages.
const legacyWatchHeader = /^\[自动巡检 (watch-[a-z0-9-]{1,64})\](?:[ \t]+|\r?\n)/i;
const directionStates = new Set(['unknown', 'idle', 'working', 'blocked', 'done']);

function watchNotice(message) {
  const watch = legacyWatchHeader.exec(message.text);
  if (watch) {
    const title = watch[1];
    const lines = message.text.slice(watch[0].length).trim().split(/\r?\n/);
    if (lines.at(-1) === '通知编号 ' + title) lines.pop();
    const text = lines.join('\n').trimEnd();
    if (text) return { ...message, role: 'workbench', text, workbench: { kind: 'watch', title } };
    return message;
  }
  return message;
}

export function legacyWorkbenchMessage(message, titles, { hasThread, parseMetadata, reportTitle }) {
  const ready = readyMessages.get(message.text);
  if (ready) return { ...message, role: 'workbench', text: ready, workbench: { kind: 'system' } };
  const bootstrap = message.text.match(/^([^\r\n]+)\r?\n\r?\n/);
  const launchBody = bootstrap && (bootstrap[1] === assignedOwner || bootstrap[1] === assignedMember + ' Carry out the assignment below.')
    ? message.text.slice(bootstrap[0].length) : message.text;
  const task = kanbanNoticeHeader.exec(message.text);
  if (task) {
    const id = Number(task[1]);
    const revision = Number(task[2]);
    const title = task[3].trim();
    const body = message.text.slice(task[0].length);
    const footer = kanbanUpdateFooter.exec(body) || kanbanAssignmentFooter.exec(body);
    const retirement = kanbanRetirementBody.exec(body);
    let text;
    if (footer?.[1] === task[1]) text = body.slice(0, footer.index).trim();
    else if (retirement?.[1] === task[1] && retirement[2] === task[2]) text = body.trim();
    if (!title || !text || !Number.isSafeInteger(id) || !Number.isSafeInteger(revision)) return message;
    return { ...message, role: 'workbench', text, workbench: { kind: 'task', id, revision, title } };
  }
  const inbox = message.text.match(inboxAssignmentHeader);
  if (inbox) {
    const body = message.text.slice(inbox[0].length);
    const text = [inbox[1]?.trim(), body].filter((part) => part?.trim()).join('\n\n');
    if (!text) return message;
    return { ...message, role: 'workbench', text, workbench: { kind: 'assignment', title: 'Inbox', source: 'inbox' } };
  }
  const confirmation = message.text.match(confirmationNotice);
  if (confirmation) {
    const [, id, rawTitle, question, answer] = confirmation;
    const title = reportTitle(rawTitle);
    if (!hasThread(id) || !title || !question.trim() || !answer.trim()) return message;
    return { ...message, role: 'workbench', text: answer, workbench: { kind: 'confirmation', id, title, question } };
  }
  const assignment = launchBody.match(directionAssignmentHeader);
  if (assignment) {
    const text = launchBody.slice(assignment[0].length);
    if (!text.trim()) return message;
    return { ...message, role: 'workbench', text, workbench: { kind: 'assignment', pane: assignment[1] } };
  }
  const userBody = bootstrap?.[1] === assignedOwner ? launchBody : message.text;
  const userAssignment = userBody.match(userAssignmentHeader);
  if (userAssignment) {
    const text = userBody.slice(userAssignment[0].length);
    if (!text.trim()) return message;
    return { ...message, role: 'workbench', text, workbench: { kind: 'assignment', source: 'user' } };
  }
  const directionNotice = message.text.match(directionNoticeHeader);
  if (directionNotice) {
    const [, type, pane, subject] = directionNotice;
    const text = [subject, message.text.slice(directionNotice[0].length)].filter((part) => part?.trim()).join('\n\n');
    if (!text) return message;
    return { ...message, role: 'workbench', text, workbench: { kind: 'directionNotice', type, pane } };
  }
  const executorHandoff = message.text.match(executorHandoffHeader);
  if (executorHandoff) {
    const taskId = executorHandoff[1] && Number(executorHandoff[1]);
    const text = message.text.slice(executorHandoff[0].length);
    if (!text.trim() || (taskId !== undefined && !Number.isSafeInteger(taskId))) return message;
    return { ...message, role: 'workbench', text, workbench: { kind: 'handoff', ...(taskId && { taskId }) } };
  }
  const ticket = message.text.match(managerTicketHeader);
  if (ticket && hasThread(ticket[1]) && parseMetadata(message.text.slice(message.text.indexOf('\n') + 1))?.id === ticket[1]) {
    return { ...message, role: 'workbench', workbench: { kind: 'managerTicket' } };
  }
  for (const [header, kind] of [[inboxNoticeHeader, 'inbox'], [workspaceNoticeHeader, 'workspaceNotice'],
    [terminalNoticeHeader, 'terminalNotice'], [handoffHeader, 'handoff']]) {
    const notice = message.text.match(header);
    if (!notice) continue;
    const title = kind === 'handoff' ? reportTitle(notice[2] || notice[1]) : reportTitle(notice[1]);
    const subject = kind === 'handoff' ? '' : notice[2];
    const text = [subject, message.text.slice(notice[0].length)].filter((part) => part?.trim()).join('\n\n');
    if (!text) return message;
    return { ...message, role: 'workbench', text, workbench: { kind, ...(title && { title }) } };
  }
  const report = message.text.match(directionReportHeader);
  if (report) {
    const pane = report[1];
    const body = message.text.slice(report[0].length);
    const metadata = body.match(directionReportMetadata);
    const recordedTitle = metadata && reportTitle(parseMetadata(metadata[1])?.title);
    const text = recordedTitle ? body.slice(metadata[0].length) : body;
    if (!text.trim()) return message;
    if (recordedTitle) titles.set(pane, recordedTitle);
    return { ...message, role: 'workbench', text, workbench: { kind: 'report', pane, title: titles.get(pane) } };
  }
  const status = message.text.match(directionStatusHeader);
  if (!status) return watchNotice(message);
  const rows = parseMetadata(status[1]);
  if (!Array.isArray(rows) || !rows.length || rows.some((row) => typeof row?.pane !== 'string'
    || !/^%\d+$/.test(row.pane) || !directionStates.has(row.state))) return message;
  const members = rows.map(({ pane, state, title, blockedReason }) => {
    title = reportTitle(title);
    if (title) titles.set(pane, title);
    return { pane, state, title, ...(state === 'blocked' && blockedReason === 'hook_review' && { blockedReason }) };
  });
  return { ...message, role: 'workbench', text: '', workbench: { kind: 'status', members } };
}
