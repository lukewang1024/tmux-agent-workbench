import { document, securityInventory, securityFiles, securityTransaction } from './state-db.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalizeGrant, ownerGrant, storedGrant } from './access-policy.mjs';

export const stateHome = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
export const workbenchState = join(stateHome, 'tmux-agent-workbench');
export const defaultState = join(workbenchState, 'web');
export const secret = () => randomBytes(32).toString('base64url');
export const hash = (value) => createHash('sha256').update(value).digest('hex');
export const isSecret = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

const invitationLifetimeMinutes = 10;

export class Failure extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    if (code) this.code = code;
  }
}

export function readJson(path, fallback = null) {
  const doc = document(path);
  if (doc) {
    const row = doc.db.get.get(doc.key);
    return row ? JSON.parse(row.body) : fallback;
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export function writeJson(path, contents, { durable = false } = {}) {
  const doc = document(path);
  if (doc) {
    doc.db.put.run(doc.key, JSON.stringify(contents));
    return;
  }
  const temporary = path + '.' + secret();
  writeFileSync(temporary, JSON.stringify(contents, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: durable });
  try {
    renameSync(temporary, path);
    if (durable) {
      const directory = openSync(join(path, '..'), 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  } finally {
    remove(temporary);
  }
}

function remove(path) {
  const doc = document(path);
  if (doc) return doc.db.remove.run(doc.key).changes > 0;
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export function parseOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new Failure(400, 'Provide a valid gateway origin.'); }
  const localhost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && localhost))
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash
  ) throw new Failure(400, 'Use an HTTPS origin or a loopback HTTP origin.');
  return url;
}

const nodeIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
function isNodeId(value) {
  return typeof value === 'string' && nodeIdPattern.test(value) && !['local', 'all'].includes(value);
}

export function nodeName(value) {
  if (!isNodeId(value)) {
    throw new Failure(400, 'Invalid node name. Use letters, digits, dots, underscores or hyphens.');
  }
  return value;
}

export class Store {
  constructor(directory) {
    this.directory = directory;
    this.invites = join(directory, 'invites');
    this.nodes = join(directory, 'nodes');
    this.connections = join(directory, 'node-connections');
    this.credentials = join(directory, 'passkeys.json');
    for (const path of [directory, this.invites, this.nodes, this.connections]) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      const owner = statSync(path);
      if (owner.uid !== process.getuid() || (owner.mode & 0o077)) {
        throw new Failure(400, 'Web state directories must be private and owned by the Workbench user.');
      }
    }
  }

  isPaired = (name) => {
    try {
      const record = this.enrolled(name);
      return record?.id === name && typeof record.digest === 'string' && /^[0-9a-f]{64}$/.test(record.digest);
    } catch (error) {
      if (error instanceof Failure || error instanceof SyntaxError) return false;
      throw error;
    }
  };

  validateGrant(grant) {
    const normalized = normalizeGrant(grant, this.isPaired);
    if (!normalized) throw new Failure(400, 'Invalid passkey role or node access.');
    return normalized;
  }

  credentialAuthorization(credential) {
    if (!credential) return null;
    const hasGrant = Object.hasOwn(credential, 'grant');
    const hasVersion = Object.hasOwn(credential, 'authorizationVersion');
    const hasBinding = Object.hasOwn(credential, 'sessionBinding');
    if (hasBinding && (!hasVersion || !isSecret(credential.sessionBinding))) return null;
    if (!hasGrant && hasVersion) return null;
    if (hasVersion && !isSecret(credential.authorizationVersion)) return null;
    const grant = hasGrant ? storedGrant(credential.grant, isNodeId) : ownerGrant;
    return grant ? { ...grant, version: hasVersion ? credential.authorizationVersion : 'legacy' } : null;
  }

  issue(kind, value) {
    const details = kind === 'passkey'
      ? { node: null, grant: this.validateGrant(value === undefined ? ownerGrant : value) }
      : { node: value ?? null };
    const token = secret();
    // Keep a bounded inventory when an operator repeatedly regenerates invitations.
    for (const file of securityFiles(this.invites, readdirSync)) {
      if (!/^[0-9a-f]{64}\.json$/.test(file)) continue;
      const path = join(this.invites, file);
      if ((readJson(path)?.expires ?? 0) < Date.now()) remove(path);
    }
    writeJson(join(this.invites, hash(token) + '.json'), { kind, ...details, expires: Date.now() + invitationLifetimeMinutes * 60_000 });
    return token;
  }

  issuePasskeyLink(origin, grant) {
    return { url: origin + '/#invite=' + this.issue('passkey', grant), expiresInMinutes: invitationLifetimeMinutes };
  }

  invitation(token, kind, consume = false) {
    return securityTransaction(this.directory, () => this.#invitation(token, kind, consume));
  }

  #invitation(token, kind, consume = false) {
    if (!isSecret(token)) {
      throw new Failure(403, 'Invitation is invalid or expired.');
    }
    const path = join(this.invites, hash(token) + '.json');
    const invite = readJson(path);
    const grant = kind === 'passkey' && storedGrant(invite?.grant, this.isPaired);
    if (invite?.kind !== kind || !Number.isSafeInteger(invite.expires) || invite.expires <= Date.now()
        || (kind === 'passkey' && !grant) || (consume && !remove(path))) {
      throw new Failure(403, 'Invitation is invalid or expired.');
    }
    return kind === 'passkey' ? { ...invite, grant } : invite;
  }

  enrolled(name) {
    return readJson(join(this.nodes, nodeName(name) + '.json'));
  }

  enroll(token) {
    return securityTransaction(this.directory, () => this.#enroll(token));
  }

  #enroll(token) {
    const invite = this.invitation(token, 'node');
    const name = nodeName(invite.node);
    if (this.enrolled(name)) throw new Failure(409, 'Revoke the existing node before pairing again.');
    const credential = secret();
    this.invitation(token, 'node', true);
    writeJson(join(this.nodes, name + '.json'), { id: name, digest: hash(credential), enrolled: Date.now() });
    return { id: name, credential };
  }

  #connectionPath(record) {
    if (!/^[0-9a-f]{64}$/.test(record?.digest)) throw new Failure(400, 'Invalid connector credential.');
    return join(this.connections, nodeName(record.id) + '.' + record.digest + '.json');
  }

  markConnected(record) {
    if (record.connected) return;
    const path = this.#connectionPath(record);
    if (!readJson(path) && this.enrolled(record.id)?.digest === record.digest) {
      // Connection metadata must never rewrite or recreate credential records.
      writeJson(path, { at: Date.now() });
      if (this.enrolled(record.id)?.digest !== record.digest) remove(path);
    }
  }

  forgetConnector() {
    return remove(join(this.directory, 'connector.json'));
  }

  pendingNodes() {
    const pending = securityInventory(this.directory, 'invites') ?? securityFiles(this.invites, readdirSync).filter((file) => /^[0-9a-f]{64}\.json$/.test(file))
      .map((file) => readJson(join(this.invites, file)));
    return new Set(pending.filter((invite) => invite?.kind === 'node' && invite.expires > Date.now())
      .map(({ node }) => node));
  }

  listNodes() {
    const nodes = securityInventory(this.directory, 'nodes');
    if (nodes) return nodes.filter((record) => record?.id && /^[0-9a-f]{64}$/.test(record.digest));
    return securityFiles(this.nodes, readdirSync)
      .filter((file) => file.endsWith('.json'))
      .map((file) => readJson(join(this.nodes, file)))
      .filter((record) => record?.id && /^[0-9a-f]{64}$/.test(record.digest))
      .map((record) => {
        const connected = record.connected || readJson(this.#connectionPath(record))?.at;
        return { ...record, ...(connected && { connected }) };
      });
  }

  revokeNode(name) {
    return securityTransaction(this.directory, () => this.#revokeNode(name));
  }

  #revokeNode(name) {
    const record = this.enrolled(name);
    if (!remove(join(this.nodes, nodeName(name) + '.json'))) return false;
    if (record && /^[0-9a-f]{64}$/.test(record.digest)) remove(this.#connectionPath(record));
    return true;
  }

  keys() { return readJson(this.credentials, []); }
  writeKeys(keys) { writeJson(this.credentials, keys); }

  pinnedOrders(scope) {
    return readJson(join(this.directory, `pinned-${scope}-orders.json`), {});
  }

  writePinnedOrder(scope, node, order) {
    writeJson(join(this.directory, `pinned-${scope}-orders.json`), { ...this.pinnedOrders(scope), [node]: order });
  }

  sessions(origin) {
    try { return readJson(join(this.directory, 'browser-sessions-' + hash(origin) + '.json'), []); }
    catch { return []; }
  }

  writeSessions(origin, sessions) {
    writeJson(join(this.directory, 'browser-sessions-' + hash(origin) + '.json'), sessions);
  }
}
