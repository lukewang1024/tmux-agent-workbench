export const favoriteURLLimit = 4096;
export const favoriteNameLimit = 160;

export function favoriteURL(input) {
  if (typeof input !== 'string' || input.length > favoriteURLLimit) return null;
  const text = input.trim();
  if (!/^https?:\/\//i.test(text) || /[\x00-\x1f\x7f\\]/.test(text)) return null;
  try {
    const url = new URL(text);
    return url.username || url.password || url.href.length > favoriteURLLimit ? null : url;
  } catch { return null; }
}
