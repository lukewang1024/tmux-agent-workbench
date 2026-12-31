import { closeSync, constants, fstatSync, openSync, renameSync, writeSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { Failure, hash } from './state.mjs';

const windowMs = 60_000;
const maxBuckets = 8192;
const auditSize = 5 * 1024 * 1024;
const writes = new Set([
  'cli-lifecycle', 'acp-decision', 'choose-picker', 'prompt', 'steer-prompt', 'queue-prompt', 'hold-queued-prompt', 'resume-queued-prompt', 'remove-queued-prompt', 'interrupt', 'chat-settings',
  'chat-permission', 'chat-command', 'chat-speed', 'codex-update',
  'terminal-mode', 'panes', 'sessions', 'agents', 'subdirections', 'direction-executor-defaults', 'move-agent', 'close', 'executor-close-review', 'attention', 'confirmations',
  'direction-cli-defaults', 'dispatch-models', 'pins', 'pinned-agent-order', 'pinned-session-order', 'sidebar-sort', 'tasks', 'tasks/sort', 'tasks/pin-order',
  'usage', 'file-preview', 'file-download', 'push', 'logout', 'favorites', 'favorites/pin',
  'passkeys', 'passkeys/invitations', 'passkeys/access', 'branding',
]);
const reads = new Set(['history-image', 'history-tool-result', 'history-skill', 'passkeys', 'branding', 'favorites',
  'direction-cli-defaults', 'dispatch-models', 'direction-executor-defaults']);

export function auditRoute(path, method) {
  if (path === '/node/enroll' && method === 'POST') return 'node.enroll';
  if (path === '/node/tasks' && method === 'POST') return 'node.tasks';
  if (method === 'POST' && /^\/api\/auth\/(?:register\/(?:options|finish)|login\/(?:options|finish)|browser\/start)$/.test(path)) {
    return path.slice(5).replaceAll('/', '.');
  }
  if (method === 'POST' && /^\/api\/tasks\/[0-9]+\/pin$/.test(path)) return 'http.tasks.pin';
  if (method === 'DELETE' && /^\/api\/tasks\/[0-9]+$/.test(path)) return 'http.tasks.delete';
  if (method === 'POST' && /^\/api\/kanban\/[0-9]+\/confirmations$/.test(path)) return 'http.kanban.confirmations';
  if (method === 'POST' && /^\/api\/kanban\/[0-9]+\/status$/.test(path)) return 'http.kanban.status';
  if (['POST', 'DELETE'].includes(method) && /^\/api\/kanban\/[0-9]+\/relations\/[0-9]+$/.test(path)) return 'http.kanban.relations';
  const name = path.slice(5);
  if (!path.startsWith('/api/')) return null;
  return ((method === 'GET' && reads.has(name)) || (['POST', 'PUT', 'DELETE'].includes(method) && writes.has(name)))
    ? 'http.' + name.replaceAll('/', '.') : null;
}

const browserBudgets = {
  assets: [2400],
  session: [600],
  catalog: [600, 480],
  conversation: [1200, 960],
  preview: [480, 360],
  read: [420, 360],
  action: [240, 180],
  entry: [180],
  connector: [600],
};

const conversationReads = new Set(['history', 'chat-settings', 'chat-queue', 'confirmations']);
const previewReads = new Set(['history-image', 'history-tool-result', 'history-skill',
  'android-doc', 'reader-source', 'github-markdown']);
const previewPosts = new Set(['file-preview', 'file-download']);
const knownReads = new Set(['branding', 'passkeys', 'agent-launch-options', 'direction-cli-defaults', 'dispatch-models', 'direction-executor-defaults', 'agent-tasks',
  'usage', 'tasks', 'kanban', 'kanban/index', 'chat-capabilities', 'favorites']);

export function browserRequestPolicy(path, method, asset) {
  let bucket;
  let route;
  const name = path.slice(5);
  const api = path.startsWith('/api/');
  if (asset) bucket = route = 'assets';
  else if (path === '/node/tasks' && method === 'POST') {
    bucket = 'connector';
    route = 'node.tasks';
  } else if (method === 'GET' && api) {
    if (name === 'workspace') bucket = 'catalog';
    else if (name === 'session') bucket = 'session';
    else if (conversationReads.has(name)) bucket = 'conversation';
    else if (previewReads.has(name)) bucket = 'preview';
    else bucket = 'read';
    route = bucket !== 'read' || knownReads.has(name) ? 'get.' + name
      : /^kanban\/[0-9]+$/.test(name) ? 'get.kanban.task' : 'get.other';
  } else if (method === 'POST' && api && previewPosts.has(name)) {
    bucket = 'preview';
    route = 'post.' + name;
  } else if (api && !name.startsWith('auth/')) {
    bucket = 'action';
    route = auditRoute(path, method) || 'action.other';
  } else {
    bucket = 'entry';
    route = auditRoute(path, method) || 'entry.other';
  }
  const [client, credential] = browserBudgets[bucket];
  return { bucket, route, client, credential };
}

export class RequestTraffic {
  #counts = new Map();
  #since = Date.now();

  constructor(audit) { this.audit = audit; }

  observe(route, status) {
    const count = this.#counts.get(route) || { total: 0, limited: 0 };
    count.total++;
    if (status === 429) count.limited++;
    this.#counts.set(route, count);
  }

  flush(force = false, now = Date.now()) {
    if (!force && now - this.#since < windowMs) return;
    if (this.#counts.size) this.audit.record({ event: 'http.traffic',
      from: new Date(this.#since).toISOString(), counts: Object.fromEntries(this.#counts) });
    this.#counts.clear();
    this.#since = now;
  }
}

export function httpLimitFailure(error) {
  if (!error?.limit) return;
  return { bucket: error.limit, retryAfter: error.retryAfter };
}

function canonicalAddress(value) {
  if (!isIP(value) || value.includes('%')) return '';
  if (isIP(value) === 4) return value;
  return new URL('http://[' + value + ']').hostname;
}

export function clientAddress(request, origin, trustedProxy) {
  const socket = canonicalAddress(request.socket.remoteAddress);
  if (!trustedProxy) return socket || 'unknown';
  const { host, 'x-real-ip': address, 'x-forwarded-proto': scheme } = request.headersDistinct;
  if (socket !== '127.0.0.1' || host?.length !== 1 || host[0].toLowerCase() !== origin.host
      || scheme?.length !== 1 || scheme[0] !== 'https' || address?.length !== 1) {
    throw new Failure(403, 'The trusted HTTPS proxy is required.');
  }
  const client = canonicalAddress(address[0]);
  if (!client) throw new Failure(403, 'The trusted HTTPS proxy must supply a client address.');
  return client;
}

export class IngressLimits {
  #buckets = new Map();

  consume(scope, identity, maximum, duration = windowMs) {
    const key = scope + ':' + identity;
    const now = Date.now();
    let count = this.#buckets.get(key);
    if (!count || count.until <= now) {
      if (!count && this.#buckets.size >= maxBuckets) {
        this.cleanup(now);
        if (this.#buckets.size >= maxBuckets) {
          const failure = new Failure(429, 'Too many active clients. Try again shortly.', 'rate-limited');
          failure.limit = scope;
          failure.retryAfter = 1;
          throw failure;
        }
      }
      count = { number: 0, until: now + duration };
      this.#buckets.set(key, count);
    }
    if (count.number >= maximum) {
      const failure = new Failure(429, 'Too many requests. Try again shortly.', 'rate-limited');
      failure.limit = scope;
      failure.retryAfter = Math.max(1, Math.ceil((count.until - now) / 1000));
      throw failure;
    }
    count.number++;
  }

  forget(scope, identity) { this.#buckets.delete(scope + ':' + identity); }

  cleanup(now = Date.now()) {
    for (const [key, count] of this.#buckets) if (count.until <= now) this.#buckets.delete(key);
  }
}

export function auditActor(credentialId) {
  return credentialId ? 'passkey:' + hash(credentialId).slice(0, 20) : 'unknown';
}

export class AccessAudit {
  #warned = 0;

  constructor(directory) { this.path = join(directory, 'access-audit.jsonl'); }

  record({ event, actor = 'unknown', client, node, status, from, counts, route, bucket, retryAfter }) {
    const safeNode = typeof node === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(node) ? node : undefined;
    const line = Buffer.from(JSON.stringify({ at: new Date().toISOString(), event, actor, client, node: safeNode, status, from, counts, route, bucket, retryAfter }) + '\n');
    const flags = constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_WRONLY;
    let fd;
    try {
      fd = openSync(this.path, flags, 0o600);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error();
      if (stat.size + line.length > auditSize) {
        closeSync(fd);
        fd = undefined;
        renameSync(this.path, this.path + '.1');
        fd = openSync(this.path, flags | constants.O_EXCL, 0o600);
      }
      writeSync(fd, line);
    } catch {
      if (Date.now() - this.#warned > windowMs) {
        this.#warned = Date.now();
        console.warn('Workbench could not write its access audit log.');
      }
    } finally {
      if (fd !== undefined) { try { closeSync(fd); } catch {} }
    }
  }
}
