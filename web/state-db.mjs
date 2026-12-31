// Activated only after offline import. The same DB and revision counters are
// used by native tmux clients and the gateway. Never create a missing DB here.
import { createRequire } from 'node:module';
import { lstatSync } from 'node:fs';
import { dirname, join, relative, resolve, basename } from 'node:path';

const connections = new Map();
const require = createRequire(import.meta.url);
const webFile = /^(?:agent-(?:goals|organization|topics|handoffs)|app-branding|direction-(?:dismissals|hosts|roster)|executor-auto-close|favorites|pinned-(?:agent|session)-orders)\.json$/;
const coreFile = /^(?:kanban\/(?:agent-continuity|shared-route|sidebar-topics|topics|tasks)|direction-history-[\da-f]+|agy-message-queue-[\da-f]+\/[^/]+|(?:prompt-receipts|trae-queue-receipts)\/[^/]+|agy-live\/question-attempts\/[^/]+)\.json$/;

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
      card: db.prepare('SELECT body FROM cards WHERE id=?'),
      replaceCard: db.prepare('UPDATE cards SET body=? WHERE id=?'),
      bumpBoard: db.prepare("UPDATE documents SET revision=revision+1 WHERE path='kanban/tasks.json'"),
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
  continuity: 'kanban/agent-continuity.json', tasks: 'kanban/tasks.json', topics: 'kanban/topics.json', pins: 'kanban/pins.json',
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

// This projection is an output, not a dependency of the board or model catalog.
export function sidebarVersion(board) {
  const doc = document(join(board, 'sidebar-topics.json'));
  return doc?.db.revisions.get(JSON.stringify([doc.key]))?.revision;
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

// A switch keeps one logical Agent, even when the provider changes both the
// native conversation ID and the workflow UUID. Call under the Core file locks.
export function transferPeer(root, server, from, to, tasks, verify) {
  const db = database(resolve(root));
  if (!db) throw Error('Peer replacement requires the Workbench state database');
  const read = (path, fallback) => JSON.parse(db.get.get(path)?.body ?? JSON.stringify(fallback));
  const save = (path, value) => db.put.run(path, JSON.stringify(value));
  return db.transaction(() => {
    const active = db.cards.all().filter((row) => {
      const owner = JSON.parse(row.assignee);
      return owner?.thread === from.thread && !owner.node && !['done', 'archived', 'cancelled'].includes(row.state);
    });
    if (tasks.length !== active.length || active.some(({ id }) => !tasks.includes(id))) {
      throw Error('Assignments changed during handoff');
    }
    const aliases = read('kanban/agent-continuity.json', {});
    const display = read('kanban/sidebar-topics.json', {})[from.instance_id];
    if (aliases[to.thread]?.request === to.request) return;
    if (to.thread === from.thread || aliases[to.thread] || !display?.title) throw Error('Missing or conflicting Agent identity');
    const changes = [];
    for (const { id } of active) {
      const card = JSON.parse(db.card.get(id).body);
      if ([card.delivery, ...card.pendingDeliveries || []].some((entry) => entry && entry.queuedAt == null)
          || card.history.findLast((e) => e.kind.startsWith('retire'))?.kind === 'retirement-requested') {
        throw Error('Finish pending task delivery before switching');
      }
      card.history.push({ at: Date.now(), actor: 'Workbench', kind: 'agent-switched', state: card.state,
        previousAssignee: card.assignee, note: 'Accepted handoff to ' + to.kind + ' (' + to.request + ')' });
      card.assignee = { ...card.assignee, thread: to.thread, title: display.title };
      card.revision++;
      changes.push(card);
    }
    const board = 'confirmations/' + server + '/board.json';
    const decisions = read(board, {});
    for (const item of Object.values(decisions)) {
      if (item.skippedAt || (item.resolution && !item.resolution.awaitingDelivery?.length)) continue;
      for (const recipient of [...item.participants, ...item.resolution?.awaitingDelivery || []]) {
        if (recipient.thread !== from.thread) continue;
        if (item.sharedTask || item.resolution) throw Error('Finish pending confirmation delivery before switching');
        recipient.thread = to.thread;
        recipient.title = display.title;
      }
    }
    const orderPath = 'sidebar-pin-orders/' + server + '.json';
    const order = read(orderPath, null);
    // Match SidebarPinOrder::key. Only Codex pins use native thread
    // IDs. A stale pane entry may coexist with the preferred thread key.
    const threadKey = (agent) => agent.kind === 'codex' && /^[0-9a-f-]{36}$/i.test(agent.hook_session_id)
      ? 'thread/' + agent.hook_session_id : null;
    const previous = order?.includes(threadKey(from)) ? threadKey(from) : 'pane/' + from.key;
    const next = threadKey(to) || 'pane/' + to.key;
    if (order?.includes(previous)) {
      save(orderPath, order.filter((key) => key !== next).map((key) => key === previous ? next : key));
    }
    save(board, decisions);
    aliases[to.thread] = { original: aliases[from.thread]?.original || from.thread, request: to.request,
      replaces: [from.instance_id, from.key].join('/'),
      title: display.title, tags: display.tags, group: display.group, cards: tasks };
    save('kanban/agent-continuity.json', aliases);
    for (const card of changes) db.replaceCard.run(JSON.stringify(card), card.id);
    if (changes.length) db.bumpBoard.run();
    verify();
  });
}
