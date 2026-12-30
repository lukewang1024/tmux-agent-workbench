// Local evidence only. Do not send account, endpoint, request or session identifiers to the browser.
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { modelRouteFile } from './local-policy.mjs';

const safe = (value) => typeof value === 'string' && !value.includes('://') && /^[a-z0-9][a-z0-9._/+:-]{0,127}$/i.test(value);
const limit = 1024 * 1024;

export function latestRoute(lines, thread) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(thread)) return null;
  let last;
  for (const line of lines.split('\n')) {
    if (!line.includes(thread)) continue;
    let row;
    try { row = JSON.parse(line); } catch { return null; }
    if (row?.agent !== 'codex' || row.session !== thread || row.status !== 200 || row.rejected) continue;
    const time = Date.parse(row.t);
    if (!Number.isFinite(time) || time > Date.now() + 60_000) return null;
    if (last && time < last.time) continue;
    const route = (row.native_session == null || row.native_session === thread)
      && typeof row.response_id === 'string' && row.response_id
      && safe(row.provider) && safe(row.served) && safe(row.req)
      ? { provider: row.provider, served: row.served, requested: row.req, time } : null;
    if (last?.time === time && (last.id !== row.response_id || JSON.stringify(last.route) !== JSON.stringify(route))) return null;
    last = { route, time, id: row.response_id };
  }
  return last?.route || null;
}

export async function readModelRoute(thread, file = modelRouteFile) {
  if (!file) return null;
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || !stat.size) return null;
    const size = Math.min(limit, stat.size);
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, stat.size - size);
    if (bytesRead !== size || buffer[size - 1] !== 10) return null;
    return latestRoute(buffer.toString('utf8', size < stat.size ? buffer.indexOf(10) + 1 : 0), thread);
  } catch { return null; }
  finally { await handle?.close().catch(() => {}); }
}
