// Activated only after offline import. The same DB and revision counters are
// used by native tmux clients and the gateway. Never create a missing DB here.
import { createRequire } from 'node:module';
import { lstatSync } from 'node:fs';
import { dirname, join, relative, resolve, basename } from 'node:path';

const connections = new Map();
const require = createRequire(import.meta.url);
const webFile = /^(?:agent-(?:goals|organization|topics|handoffs)|app-branding|direction-(?:dismissals|hosts|roster)|executor-auto-close|favorites|pinned-(?:agent|session)-orders)\.json$/;
const coreFile = /^(?:kanban\/(?:shared-route|sidebar-topics|topics|tasks)|direction-history-[\da-f]+|agy-message-queue-[\da-f]+\/[^/]+|(?:prompt-receipts|trae-queue-receipts)\/[^/]+|agy-live\/question-attempts\/[^/]+)\.json$/;

function database(root, security = false) {
  const dir = join(root, security ? 'security-v1' : 'sqlite-v1');
  if (connections.has(dir)) return connections.get(dir);
  const parent = lstatSync(dir, { throwIfNoEntry: false });
  if (!parent) {
    if (security && lstatSync(join(root, '.security-required'), { throwIfNoEntry: false })) {
      throw Error('Security database unavailable');
    }
    return null;
  }
  const file = join(dir, security ? 'security.sqlite' : 'state.sqlite');
  const info = lstatSync(file);
  if (!parent.isDirectory() || !info.isFile() || info.nlink !== 1
      || [parent, info].some((f) => (f.mode & 0o077) || f.uid !== process.getuid())) {
    throw Error('Unsafe Workbench database');
  }
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  if (security) db.exec('PRAGMA secure_delete=ON');
  db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL');
  if (db.prepare('PRAGMA user_version').get().user_version !== 1
      || (security && db.prepare('PRAGMA application_id').get().application_id !== 1463964483)) {
    db.close();
    throw Error('Unsupported Workbench state schema');
  }
  const conn = {
    get: db.prepare('SELECT body FROM documents WHERE path=?'),
    put: db.prepare('INSERT INTO documents(path,body) VALUES(?,?) ON CONFLICT(path) DO UPDATE SET body=excluded.body,revision=revision+1 WHERE body<>excluded.body'),
    claim: db.prepare('INSERT INTO documents(path,body) VALUES(?,?) ON CONFLICT(path) DO NOTHING'),
    release: db.prepare('DELETE FROM documents WHERE path=? AND body=?'),
    list: db.prepare('SELECT path FROM documents WHERE path GLOB ?'),
    remove: db.prepare('DELETE FROM documents WHERE path=?'),
    transaction(fn) {
      if (db.isTransaction) return fn();
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
    ...(security ? {
      // Resolve the current enrollment and the exact connection generation
      // together. Never retain credential rows in the query cache.
      nodes: db.prepare(`SELECT n.body, c.body AS receipt FROM documents n
        LEFT JOIN documents c ON c.path = 'node-connections/' || json_extract(n.body,'$.id')
        || '.' || json_extract(n.body,'$.digest') || '.json'
        WHERE n.path GLOB 'nodes/*.json'`),
      invites: db.prepare("SELECT body FROM documents WHERE path GLOB 'invites/*.json'"),
    } : {
      revisions: db.prepare("SELECT path,revision FROM documents WHERE path IN (SELECT value FROM json_each(?)) ORDER BY path"),
      cards: db.prepare("SELECT id, json_extract(body,'$.title') title, json_extract(body,'$.state') state, json_extract(body,'$.assignee') assignee FROM cards"),
    }),
  };
  connections.set(dir, conn);
  return conn;
}

const secureRoot = /^(?:passkeys|connector|(?:browser-sessions|web-push)-[a-f0-9]{64})\.json$/;
const secureGroups = new Set(['nodes', 'invites', 'node-connections']);

export function securityInventory(directory, kind) {
  const db = database(resolve(directory), true);
  if (!db) return;
  if (kind === 'nodes') return db.nodes.all().map(({ body, receipt }) => {
    const record = JSON.parse(body);
    const connected = record?.connected || (receipt && JSON.parse(receipt)?.at);
    return connected ? { ...record, connected } : record;
  });
  if (kind === 'invites') return db.invites.all().map(({ body }) => JSON.parse(body));
  throw Error('Unknown security collection');
}

export function securityFiles(directory, fallback) {
  if (!secureGroups.has(basename(directory))) throw Error('Unknown security collection');
  const db = database(dirname(resolve(directory)), true);
  if (!db) return fallback(directory);
  return db.list.all(basename(directory) + '/*.json').map(({ path }) => basename(path));
}

export function securityTransaction(directory, fn) {
  const db = database(resolve(directory), true);
  return db ? db.transaction(fn) : fn();
}

export function document(path) {
  path = resolve(path);
  const group = secureGroups.has(basename(dirname(path))) && path.endsWith('.json');
  if (group || secureRoot.test(basename(path))) {
    const scope = group ? dirname(dirname(path)) : dirname(path);
    const db = database(scope, true);
    return db ? { db, key: relative(scope, path) } : undefined;
  }
  let root = dirname(path);
  while (basename(root) !== 'tmux-agent-workbench') {
    if (dirname(root) === root) return;
    root = dirname(root);
  }
  const key = relative(root, path);
  if (!coreFile.test(key) && !(key.split('/').length === 2 && webFile.test(basename(key)))) return;
  const db = database(root);
  if (db) return { db, key };
}

// Keep all revision lookups on one SQLite snapshot. Security records are
// never present in this registry or in the general-purpose read cache.
export const dependencies = Object.freeze({
  tasks: 'kanban/tasks.json', topics: 'kanban/topics.json', pins: 'kanban/pins.json',
  sort: 'kanban/sort.json', transfers: 'kanban/executor-transfers.json', relations: 'kanban/relations.json',
});
export function boardVersion(board, names = Object.keys(dependencies)) {
  if (!board) return;
  const doc = document(join(board, 'tasks.json'));
  const paths = names.map((name) => {
    if (!Object.hasOwn(dependencies, name)) throw Error('Unknown business dependency');
    return dependencies[name];
  });
  if (doc) return JSON.stringify(doc.db.revisions.all(JSON.stringify(paths)));
}

export function activityVersion(board, socket) {
  if (!socket) return '';
  const doc = document(join(board, 'tasks.json'));
  return JSON.stringify(doc.db.revisions.all(JSON.stringify([
    'servers/' + socket + '.json', 'confirmations/' + socket + '/board.json',
    'sidebar-pin-orders/' + socket + '.json', 'sidebar-view', 'sidebar-agent-sort',
  ])));
}

export function boardCards(board) {
  const { db } = document(join(board, 'tasks.json'));
  return db.cards.all().map((row) => ({ ...row, assignee: JSON.parse(row.assignee) }));
}

export function queueFiles(directory) {
  const doc = document(join(directory, 'probe.json'));
  return doc?.db.list.all(dirname(doc.key) + '/*.json').map(({ path }) => basename(path));
}
