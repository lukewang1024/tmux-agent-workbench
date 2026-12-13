const labels = {
  task: 'messageFilterTask',
  report: 'directionReport',
  assignment: 'directionAssignment',
  other: 'messageFilterOther',
};

export const messageFilterLabels = labels;

export function messageFilterType(row) {
  const kind = row.workbench?.kind;
  if (row.role === 'workbench' && (kind === 'task' || kind === 'report' || kind === 'assignment')) return kind;
  if (kind === 'bracketNotice' && row.role === 'user' && typeof row.workbench.title === 'string'
      && row.workbench.title && Number.isSafeInteger(row.workbench.headerLength)
      && row.workbench.headerLength > 0 && row.workbench.headerLength < row.text?.length) return 'other';
  return row.role === 'workbench' ? 'other' : '';
}

export function readMessageFilter(storage) {
  try {
    const saved = JSON.parse(storage().getItem('workbench-chat-v1/message-filter') || '[]');
    return new Set(Array.isArray(saved) ? saved.filter((type) => Object.hasOwn(labels, type)) : []);
  } catch {
    return new Set();
  }
}

export function saveMessageFilter(storage, hidden) {
  try { storage().setItem('workbench-chat-v1/message-filter', JSON.stringify([...hidden])); } catch {}
}
