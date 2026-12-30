import { traexLoginHosts } from './local-policy.mjs';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { incarnation } from './protocol/runtime.mjs';
import { managedHarness, upgradeHarness } from './managed-cli.mjs';
import { sessionControl } from './local-agent-session.mjs';
import { Failure } from './state.mjs';
import { conversationAdapter } from './conversation-adapters.mjs';

const run = promisify(execFile);
const changed = () => new Failure(409, 'Recheck the CLI installation and session.', 'cli_changed');
const binding = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

async function installation(command, env) {
  for (const dir of (env.PATH || '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const path = join(dir, command);
    const target = await realpath(path).catch(() => null);
    if (!target) continue;
    const file = await stat(target);
    if (!file.isFile() || !(file.mode & 0o111)) continue;
    if (file.mode & 0o022 || ![0, process.getuid()].includes(file.uid)) throw changed();
    return { path, stamp: binding(path, target, file.dev, file.ino, file.size, file.mtimeMs) };
  }
  throw changed();
}

// Only return a three-state projection. Account identifiers and CLI diagnostics
// never enter a response, a cache key, a log or a persisted job.
async function accountStatus(spec, path, config, source) {
  if (spec.command === 'pi' && source?.socket) {
    const state = await sessionControl(source, 'status').catch(() => null);
    const provider = state?.model?.split('/')[0];
    if (!/^[a-z0-9_-]{1,80}$/i.test(provider || '')) return 'unknown';
    const check = await run(path, ['auth', 'check', '--provider', provider, '--no-refresh', '--json'], config).catch(() => null);
    return check ? 'connected' : 'unknown';
  }
  if (!spec.status) return null;
  const result = await run(path, spec.status, config).catch((error) => error);
  if (result.killed || result.signal) return 'unknown';
  if (spec.command === 'claude') {
    try {
      const { loggedIn } = JSON.parse(result.stdout);
      return loggedIn === true ? 'connected' : loggedIn === false ? 'disconnected' : 'unknown';
    } catch { return 'unknown'; }
  }
  if (spec.command === 'opencode') {
    const counts = [...(String(result.stdout) + result.stderr).matchAll(/(\d+) (?:credentials?|environment variables?)\b/gi)];
    if (result.code !== undefined || !counts.length) return 'unknown';
    return counts.some((m) => Number(m[1]) > 0) ? 'configured' : 'disconnected';
  }
  if (result.code === undefined) return 'connected';
  if (spec.command === 'agy' && result.code === 1) return 'disconnected';
  return /not logged in|not signed in|not authenticated|未登录|没有.{0,12}TRAE.{0,6}登录/i.test(String(result.stdout) + result.stderr)
    ? 'disconnected' : 'unknown';
}

// Login output is untrusted. Allow only the vendor's own authorization pages.
export function signInLink(command, text) {
  const domains = command === 'traex' ? traexLoginHosts()
    : command === 'agy' ? ['accounts.google.com']
    : command === 'claude' ? ['claude.ai', 'platform.claude.com', 'console.anthropic.com'] : [];
  for (const match of text.matchAll(/https:\/\/[^\s<>"']+(?=\s)/g)) {
    try {
      const url = new URL(match[0]);
      if (domains.includes(url.hostname) && !url.username && !url.password && !url.port
          && (command === 'traex' ? /device|authorize/.test(url.pathname)
            : /oauth|authorize/i.test(url.pathname) && url.searchParams.has('client_id'))
          && !url.hash && !url.searchParams.has('access_token')) return url.href;
    } catch {}
  }
}

export function cliCapabilities(entry, source) {
  const adapter = conversationAdapter(entry.kind);
  const features = entry.chatFeatures || adapter?.features || {};
  const acp = Boolean(source?.socket && ['antigravity', 'dsh'].includes(entry.kind));
  const has = (k) => features[k] === true;
  return {
    transport: acp ? 'acp' : source?.socket ? 'session' : adapter?.mode === 'native' ? 'native' : 'terminal',
    images: has('images'), queue: has('queue') || source?.features?.followUp === true, stop: has('interrupt'), model: has('model'),
    permission: has('permission'), speed: has('speed'), commands: has('commands'),
    steering: Boolean(adapter?.steering && (!['antigravity', 'pi'].includes(entry.kind) || source?.socket && source.features?.steering)),
    questions: acp ? Boolean(source.features?.interactions) : process.platform === 'linux',
    resume: Boolean(entry.thread),
  };
}

export class CliLifecycle {
  // Jobs are user-requested operations. They live only until completion or
  // timeout and never share login output with another browser operation.
  jobs = new Map();
  generations = new Map();
  constructor(node) { this.node = node; }

  async handle({ agent, thread, pane, operation = 'inspect', ticket, job, answer }) {
    const entry = await this.node.chatAgent(agent, thread, pane, false);
    const spec = conversationAdapter(entry.kind)?.lifecycle;
    if (!spec || entry.exited || entry.stale) throw changed();
    const source = this.node.agentHistories.get(entry);
    const id = binding(agent, pane, thread, entry.kind, incarnation(this.node.agentProcesses.get(entry)));
    const current = this.jobs.get(spec.command);
    if (['poll', 'cancel', 'authorize'].includes(operation)) {
      if (!current || current.id !== id || current.job !== job) throw changed();
      if (operation === 'authorize') {
        if (current.operation !== 'login' || current.phase !== 'authorization' || !current.child?.stdin?.writable
            || typeof answer !== 'string' || !/^[A-Za-z0-9._~+#/=:-]{4,2048}$/.test(answer)) throw changed();
        current.phase = 'submitted';
        delete current.link;
        current.child.stdin.end(answer + '\n');
        return { phase: current.phase };
      }
      if (operation === 'cancel') {
        if (current.operation !== 'login') throw changed();
        current.child?.kill();
        this.jobs.delete(spec.command);
        return { phase: 'cancelled' };
      }
      return { phase: current.phase, code: current.code, ...(current.link && { link: current.link }) };
    }
    const env = { ...this.node.env, NO_COLOR: '1' };
    const config = { env, cwd: homedir(), timeout: 5500, maxBuffer: 32768, encoding: 'utf8' };
    const installed = await installation(spec.command, env).catch(() => null);
    if (!installed) {
      if (operation !== 'inspect') throw changed();
      return { kind: entry.kind, command: spec.command, version: null, capabilities: cliCapabilities(entry, source) };
    }
    const { path, stamp } = installed;
    const cacheKey = 'cli/' + stamp;
    const probe = async () => {
      const result = await run(path, ['--version'], config).catch(() => null);
      return (result?.stdout || result?.stderr || '').match(/\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?/)?.[0] || null;
    };
    const [version, auth] = await Promise.all([
      this.node.queries.read('capability', cacheKey, probe), accountStatus(spec, path, config, source),
    ]);
    const managed = spec.update === 'managed' && await managedHarness(path, env).catch(() => null);
    const manager = managed && await installation('npm', env).catch(() => null);
    const updatable = spec.update === 'managed' ? Boolean(manager) : Boolean(spec.update);
    const active = this.jobs.get(spec.command)?.child != null;
    const running = updatable ? await this.node.catalog(true) : { agents: [] };
    const busy = (item) => !['idle', 'done'].includes(item.state) || item.pane?.launchPending;
    const inUse = running.agents.some((item) => conversationAdapter(item.kind)?.lifecycle?.command === spec.command && !item.exited && !item.stale && busy(item));
    const update = updatable && version && !inUse && !active;
    const login = Boolean(spec.login) && auth === 'disconnected' && !active;
    const issued = Math.floor(Date.now() / 60000);
    const proof = (at) => binding(id, stamp, version, auth, at, this.generations.get(spec.command));
    if (operation === 'inspect') return {
      kind: entry.kind, command: spec.command, version, auth, capabilities: cliCapabilities(entry, source),
      update: Boolean(update), updateOnIdle: Boolean(updatable && inUse), startupUpdate: Boolean(spec.startupUpdate),
      login, busy: active, ticket: proof(issued),
    };
    if (!ticket || ![proof(issued), proof(issued - 1)].includes(ticket)
        || !(operation === 'login' ? login : operation === 'update' && update)
        || this.jobs.get(spec.command)?.child || (await installation(spec.command, env)).stamp !== stamp) throw changed();
    const latest = await this.node.chatAgent(agent, thread, pane, false);
    if (latest.kind !== entry.kind || latest.stale || latest.exited || (operation === 'update' && busy(latest))
        || this.jobs.get(spec.command)?.child
        || binding(agent, pane, thread, latest.kind, incarnation(this.node.agentProcesses.get(latest))) !== id
        || ![proof(issued), proof(issued - 1)].includes(ticket)) throw changed();
    this.generations.set(spec.command, randomUUID());
    if (operation === 'update' && managed) {
      const record = { job: randomUUID(), id, child: true, operation, phase: 'running' };
      this.jobs.set(spec.command, record);
      const stillIdle = async () => {
        if (this.jobs.get(spec.command) !== record || !await this.node.chatAgent(agent, thread, pane, false)) return false;
        return !(await this.node.catalog(true)).agents.some((item) => item.kind === entry.kind && !item.exited && !item.stale && busy(item));
      };
      void upgradeHarness(managed, manager.path, env, version, stillIdle)
        .then(() => { record.phase = 'finished'; }, () => { record.phase = 'failed'; })
        .finally(() => { delete record.child; this.node.queries.invalidate('capability', cacheKey); });
      return { job: record.job, phase: record.phase };
    }
    const args = operation === 'login' ? spec.login
      : spec.command === 'pi' ? ['update', '--self', '--no-approve'] : [spec.update];
    const child = spawn(path, args, { env, cwd: config.cwd, stdio: [operation === 'login' ? 'pipe' : 'ignore', 'pipe', 'pipe'], timeout: 180000 });
    const record = { job: randomUUID(), id, child, operation, phase: 'running' };
    this.jobs.set(spec.command, record);
    let buffer = '';
    const drain = (chunk) => {
      if (operation !== 'login' || record.phase !== 'running' || !record.child) return;
      buffer = (buffer + chunk).slice(-8192).replace(/\x1b\[[0-9;]*m/g, '');
      if (spec.command !== 'codex') {
        const link = signInLink(spec.command, buffer);
        if (link && spec.command === 'traex') {
          const code = buffer.match(/(?:user code|device code|验证码|设备码)[:：]\s*([a-zA-Z0-9-]{4,20})\b/i)?.[1];
          if (!code && !new URL(link).searchParams.has('user_code')) return;
          record.phase = 'device';
          record.link = link;
          record.code = code;
          buffer = '';
        } else if (link) { record.phase = 'authorization'; record.link = link; buffer = ''; }
        return;
      }
      const code = buffer.match(/^\s*([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\s*$/m)?.[1];
      if (code && buffer.includes('https://auth.openai.com/codex/device')) {
        record.code = code;
        record.phase = 'device';
        buffer = '';
      }
    };
    child.stdin?.on('error', () => child.kill());
    child.stdout.on('data', drain);
    child.stderr.on('data', drain);
    const finish = (code) => {
      if (!record.child) return;
      buffer = '';
      delete record.child;
      delete record.link;
      delete record.code;
      record.phase = code === 0 ? 'finished' : 'failed';
      this.node.queries.invalidate('capability', cacheKey);
    };
    child.once('error', () => finish(-1));
    child.once('close', finish);
    return { job: record.job, phase: record.phase };
  }

  close() {
    for (const record of this.jobs.values()) if (record.operation === 'login') record.child?.kill();
    this.jobs.clear();
  }
}
