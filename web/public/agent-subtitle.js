// Shared display order for the sidebar, pins, switcher and tmux projection.
// Folder membership comes from organization, never the physical session.
export function subtitleParts(info) {
  if (!info) return [];
  const extra = Math.max(0, (info.tasks?.length || 0) - 1);
  const parts = [];
  if (info.primary) parts.push(['task', '#' + info.primary + (extra ? ' +' + extra : '')]);
  if (info.group) parts.push(['folder', info.group]);
  const tags = [...new Set(info.tags || [])].filter((tag) => tag && tag !== info.group);
  for (const tag of tags.slice(0, 2)) parts.push(['tag', tag]);
  return parts;
}

export function terminalSubtitle(info) {
  return subtitleParts(info).map(([type, text]) =>
    type === 'folder' ? '📁 ' + text : type === 'tag' ? '[' + text + ']' : text).join(' · ');
}
