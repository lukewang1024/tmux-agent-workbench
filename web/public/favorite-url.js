export const favoriteURLLimit = 4096;
export const favoriteNameLimit = 160;

export function validFavoriteEntry(entry) {
  if (typeof entry !== 'string' || !entry || entry.length > 1024 || /^[\/]|^[a-z]:/i.test(entry)
      || /[\\\x00-\x1f\x7f]/.test(entry)) return false;
  const segments = entry.split('/');
  return segments.length <= 32 && segments.every((part) => part && part !== '.' && part !== '..');
}

export function validFavoriteFile(path, node, line) {
  return typeof path === 'string' && path.length <= 8192 && path.startsWith('/') && !path.startsWith('//')
    && !/[\x00-\x1f\x7f\\]/.test(path) && typeof node === 'string' && node.length > 0
    && node.length <= 256 && !/[\x00-\x1f\x7f]/.test(node)
    && (line === undefined || Number.isSafeInteger(line) && line > 0);
}

export function favoriteFile(input, node = 'local') {
  if (typeof input !== 'string' || input.length > 8192 || typeof node !== 'string'
      || !node || node.length > 256 || /[\x00-\x1f\x7f]/.test(node)) return null;
  let path = input.trim();
  let line;
  if (/^file:/i.test(path)) {
    try {
      if (!/^file:\/\/\//i.test(path)) return null;
      const url = new URL(path);
      if (url.hostname || url.search || !url.pathname.startsWith('/')) return null;
      const match = /^#L(\d+)(?:-L?\d+)?$/i.exec(url.hash);
      if (url.hash && !match) return null;
      if (match) line = Number(match[1]);
      path = decodeURIComponent(url.pathname);
      const suffix = /:(\d+)(?::\d+)?$/.exec(path);
      if (!line && suffix) { line = Number(suffix[1]); path = path.slice(0, suffix.index); }
    } catch { return null; }
  } else {
    const match = /(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/i.exec(path);
    if (match) { line = Number(match[1] || match[2]); path = path.slice(0, match.index); }
  }
  if (!validFavoriteFile(path, node, line)) return null;
  return { kind: 'file', node, path, ...(line && { line }) };
}

export function favoriteURL(input) {
  if (typeof input !== 'string' || input.length > favoriteURLLimit) return null;
  const text = input.trim();
  if (!/^https?:\/\//i.test(text) || /[\x00-\x1f\x7f\\]/.test(text)) return null;
  try {
    const url = new URL(text);
    return url.username || url.password || url.href.length > favoriteURLLimit ? null : url;
  } catch { return null; }
}
