import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { devNull, tmpdir } from 'node:os';

const run = promisify(execFile);
const unavailable = (reason) => ({ status: 'unavailable', reason });
const number = (v) => typeof v === 'number' && Number.isFinite(v) ? v : null;
const safeLabel = (s, fallback) => typeof s === 'string' && s.trim() ? s.trim().slice(0, 120) : fallback;
const resetAt = (v) => {
  const time = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) / 1000 : NaN;
  return Number.isFinite(time) && time > 0 ? time : null;
};
const quota = (label, remaining, reset) => ({ label, remaining: Math.max(0, Math.min(100, remaining)), resets_at: resetAt(reset) });

export function parseAgy(raw) {
  const data = JSON.parse(raw);
  if (data.status && data.status.toUpperCase() !== 'SUCCESS') throw new Error('authentication_or_upstream');
  const groups = data.command?.data?.groups;
  if (!Array.isArray(groups)) throw new Error('unsupported');
  const rows = [];
  for (const group of groups) for (const bucket of group.buckets || []) {
    if (bucket.disabled) continue;
    const pct = number(bucket.remaining_percentage ?? bucket.remainingPercentage);
    const frac = number(bucket.remaining_fraction ?? bucket.remainingFraction);
    const remaining = pct ?? (frac === null ? null : frac * 100);
    if (remaining === null) continue;
    const groupName = safeLabel(group.displayName || group.groupName || group.name, 'AGY');
    const bucketName = safeLabel(bucket.displayName || bucket.bucketName || bucket.name || bucket.window, '');
    rows.push(quota(bucketName ? `${groupName} · ${bucketName}` : groupName, remaining, bucket.reset_time ?? bucket.resetTime));
  }
  if (!rows.length) throw new Error('no_quota');
  return rows.slice(0, 100);
}

export function parseTrae(usage, models) {
  if (!usage || usage.dailyUsage == null) throw new Error('not_signed_in');
  if (!Array.isArray(usage.dailyUsage) || !Array.isArray(models?.data)) throw new Error('unsupported');
  const names = new Map();
  let metered = false;
  for (const m of models.data) {
    const b = m.businessMetadata || {};
    if (b.is_internal_usage_limit) metered = true;
    if (b.internal_daily_quota_key) names.set(b.internal_daily_quota_key, safeLabel(m.displayName || m.configName || m.model, b.internal_daily_quota_key));
  }
  const rows = [];
  if (usage.usage && metered) {
    const w = usage.usage;
    let remaining = number(w.usage_percent) === null ? null : 100 - w.usage_percent;
    if (number(w.quota_limit) > 0 && number(w.quota_remaining) !== null) remaining = 100 * w.quota_remaining / w.quota_limit;
    if (w.is_depleted) remaining = 0;
    if (remaining !== null) rows.push(quota('7d', remaining, w.reset_time));
  }
  for (const d of usage.dailyUsage) {
    let remaining = number(d.usagePercent) === null ? null : 100 - d.usagePercent;
    const limit = Number(d.quotaLimit), left = Number(d.quotaRemaining);
    if (d.quotaLimit != null && d.quotaRemaining != null && d.quotaLimit !== '' && d.quotaRemaining !== '' && Number.isFinite(limit) && limit > 0 && Number.isFinite(left)) remaining = 100 * left / limit;
    if (d.isDepleted) remaining = 0;
    if (remaining !== null) rows.push(quota(names.get(d.quotaKey) || safeLabel(d.quotaKey, 'Daily'), remaining, d.resetTime));
  }
  if (!rows.length) throw new Error('no_quota');
  return rows.slice(0, 100);
}

async function readAgy(env) {
  try {
    const { stdout } = await run('agy', ['--log-file', devNull, 'usage', '--json'], { env, cwd: tmpdir(), timeout: 18000, maxBuffer: 1024 * 1024 });
    return parseAgy(stdout);
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error('not_installed');
    if (e.killed) throw new Error('timeout');
    const detail = String(e.stderr || '') + ' ' + String(e.stdout || '');
    if (/not logged in|not signed in|sign in|login required|authentication required|unauthenticated/i.test(detail)) throw new Error('not_signed_in');
    if (/unexpected argument.*usage|unknown (command|option)/i.test(detail)) throw new Error('unsupported');
    if (e instanceof SyntaxError) throw new Error('invalid_response');
    if (['unsupported', 'no_quota', 'authentication_or_upstream'].includes(e.message)) throw e;
    throw new Error('refresh_failed');
  }
}

function traeRpc(binary, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['app-server', '--listen', 'stdio://', '-c', 'check_for_update_on_startup=false', '-c', 'analytics.enabled=false'], { env, cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '', errors = '', finished = false, phase = 0, usage;
    const finish = (err, result) => { if (finished) return; finished = true; clearTimeout(timer); child.kill(); if (err) reject(err); else resolve(result); };
    const timer = setTimeout(() => finish(new Error('timeout')), 15000);
    child.on('error', (e) => finish(new Error(e.code === 'ENOENT' ? 'not_installed' : 'refresh_failed')));
    child.stderr.on('data', (chunk) => { if (errors.length < 16384) errors += chunk.toString().slice(0, 16384 - errors.length); });
    child.on('close', () => finish(new Error(/unexpected argument|unknown (command|option)|unrecognized option/i.test(errors) ? 'unsupported'
      : /not logged in|not signed in|unauthenticated|unauthori[sz]ed|authentication required/i.test(errors) ? 'not_signed_in' : 'refresh_failed')));
    child.stdin.on('error', () => finish(new Error('refresh_failed')));
    const send = (v) => child.stdin.write(JSON.stringify(v) + '\n');
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      if (Buffer.byteLength(buf) > 8 * 1024 * 1024) return finish(new Error('invalid_response'));
      let at;
      while ((at = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, at); buf = buf.slice(at + 1); let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id !== phase + 1) continue;
        if (m.error) {
          const message = typeof m.error.message === 'string' ? m.error.message : '';
          const reason = [-32601, -32602].includes(m.error.code) ? 'unsupported'
            : /not logged in|not signed in|sign in|login required|authentication required|not authenticated|unauthenticated|unauthori[sz]ed|token.*(expired|empty)/i.test(message) ? 'not_signed_in'
            : 'authentication_or_upstream';
          return finish(new Error(reason));
        }
        if (phase === 0) { phase++; send({ method: 'initialized' }); send({ id: 2, method: 'model/internalUsage/read', params: {} }); }
        else if (phase === 1) { usage = m.result; phase++; send({ id: 3, method: 'model/list', params: {} }); }
        else { try { finish(null, parseTrae(usage, m.result)); } catch (e) { finish(e); } }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'workbench_usage', version: '1.0' } } });
  });
}
async function readTrae(env) {
  try { return await traeRpc('traecli', env); }
  catch (e) { if (e.message === 'not_installed') return traeRpc('traex', env); throw e; }
}

export class ProviderUsage {
  flights = new Map();
  async read(provider, refresh, env = process.env) {
    if (!['agy', 'traex'].includes(provider)) return unavailable('unsupported');
    if (!refresh) return unavailable('not_sampled');
    if (!this.flights.has(provider)) {
      const action = provider === 'agy' ? readAgy : readTrae;
      const flight = action(env).then((windows) => ({ status: 'ok', updated_at: Date.now() / 1000, stale: windows.some((w) => w.resets_at && Date.now() > (w.resets_at + 60) * 1000), windows }), (e) => unavailable(['not_installed','timeout','unsupported','not_signed_in','no_quota','authentication_or_upstream','invalid_response'].includes(e.message) ? e.message : 'refresh_failed')).finally(() => this.flights.delete(provider));
      this.flights.set(provider, flight);
    }
    return this.flights.get(provider);
  }
}
