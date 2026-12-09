import { closeSync, constants, fstatSync, openSync, renameSync, writeSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { Failure, hash } from './state.mjs';

const windowMs = 60_000;
const maxBuckets = 8192;
const auditSize = 5 * 1024 * 1024;
const writes = new Set([
  'prompt', 'interrupt', 'chat-settings', 'chat-permission', 'chat-command', 'chat-speed',
  'terminal-mode', 'panes', 'sessions', 'agents', 'subdirections', 'move-agent', 'close', 'attention', 'confirmations',
  'pins', 'pinned-agent-order', 'pinned-session-order', 'sidebar-sort', 'tasks', 'tasks/sort', 'tasks/pin-order',
  'usage', 'file-preview', 'file-download', 'push', 'logout',
  'passkeys', 'passkeys/invitations', 'passkeys/access', 'branding',
]);
const reads = new Set(['history-image', 'history-tool-result', 'history-skill', 'passkeys', 'branding']);

export function auditRoute(path, method) {
  if (path === '/node/enroll' && method === 'POST') return 'node.enroll';
  if (path === '/node/tasks' && method === 'POST') return 'node.tasks';
  if (method === 'POST' && /^\/api\/auth\/(?:register\/(?:options|finish)|login\/(?:options|finish)|browser\/start)$/.test(path)) {
    return path.slice(5).replaceAll('/', '.');
  }
  if (method === 'POST' && /^\/api\/tasks\/[0-9]+\/pin$/.test(path)) return 'http.tasks.pin';
  if (method === 'DELETE' && /^\/api\/tasks\/[0-9]+$/.test(path)) return 'http.tasks.delete';
  if (method === 'POST' && /^\/api\/kanban\/[0-9]+\/confirmations$/.test(path)) return 'http.kanban.confirmations';
  const name = path.slice(5);
  if (!path.startsWith('/api/')) return null;
  return ((method === 'GET' && reads.has(name)) || (['POST', 'PUT', 'DELETE'].includes(method) && writes.has(name)))
    ? 'http.' + name.replaceAll('/', '.') : null;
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
        if (this.#buckets.size >= maxBuckets) throw new Failure(429, 'Too many active clients. Try again shortly.');
      }
      count = { number: 0, until: now + duration };
      this.#buckets.set(key, count);
    }
    if (count.number >= maximum) throw new Failure(429, 'Too many requests. Try again shortly.');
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

  record({ event, actor = 'unknown', client, node, status }) {
    const safeNode = typeof node === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(node) ? node : undefined;
    const line = Buffer.from(JSON.stringify({ at: new Date().toISOString(), event, actor, client, node: safeNode, status }) + '\n');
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
