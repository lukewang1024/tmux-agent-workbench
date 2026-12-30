import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { Auth } from '../auth.mjs';
import { runConnector } from '../connector.mjs';
import { History } from '../history.mjs';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';
import { LocalNode } from '../tmux.mjs';
import { workspaceLink } from '../public/link-policy.js';

const thread = '01944000-1111-7777-aaaa-555555555555';
const otherThread = '01944000-1111-7777-aaaa-555555555556';
const pane = '1.2.3.4';
const path = './members/executor/output/report.csv';
const link = { agent: 'reporter', thread, pane, path };

async function fixtureFile(filename, content) {
  await mkdir(dirname(filename), { recursive: true });
  await writeFile(filename, content);
}

async function previewNode(directory, label) {
  const codexHome = join(directory, 'codex');
  const history = new History(codexHome);
  const entries = [];
  const workspaces = new Map();
  const offsets = [];
  for (const [agentID, id, direction] of [['reporter', thread, 'alpha'], ['other', otherThread, 'beta']]) {
    const root = join(directory, direction);
    const liveCwd = join(root, 'members/executor');
    const laterCwd = join(root, 'workspace');
    const rollout = join(codexHome, 'sessions', 'rollout-fixture-' + id + '.jsonl');
    const lines = [];
    const append = (type, payload) => lines.push(JSON.stringify({ type, payload }) + '\n');
    const assistant = () => append('response_item', { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: '[Report](' + path + ')' }] });
    append('session_meta', { id, cwd: root });
    append('turn_context', { cwd: root, model: 'fixture' });
    append('response_item', { type: 'function_call_output', output: 'x'.repeat(5 * 1024 * 1024) });
    const first = Buffer.byteLength(lines.join(''));
    assistant();
    const laterContext = Buffer.byteLength(lines.join(''));
    append('turn_context', { cwd: laterCwd, model: 'fixture' });
    const second = Buffer.byteLength(lines.join(''));
    assistant();
    await fixtureFile(rollout, lines.join(''));
    await fixtureFile(join(root, path), label + ' ' + direction + '\n');
    await fixtureFile(join(liveCwd, path), 'live pane cwd\n');
    await fixtureFile(join(liveCwd, 'missing.csv'), 'present only in the pane cwd\n');
    await fixtureFile(join(laterCwd, path), label + ' workspace\n');
    workspaces.set(agentID, liveCwd);
    entries.push({ id: agentID, kind: 'codex', thread: id, pane: { key: pane }, chat: true });
    offsets.push({ first, laterContext, second });
  }
  const node = new LocalNode({ socket: join(directory, 'unused.sock') });
  node.history = history;
  node.catalog = async () => ({ agents: entries, sessions: [], snapshotAvailable: true });
  node.conversationDirectory = async ({ id }) => workspaces.get(id);
  return { node, offsets };
}

async function previewGateway(t, createNode = previewNode) {
  const directory = await mkdtemp(join(tmpdir(), 'wb-conversation-files-'));
  let gateway;
  let controller;
  let connection;
  t.after(async () => {
    try {
      await disconnect();
      await gateway?.close();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const [gatewayNode, sourceNode] = await Promise.all([
    createNode(join(directory, 'server'), 'gateway'),
    createNode(join(directory, 'source'), 'source'),
  ]);
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  const origin = 'http://localhost:' + port;
  const store = new Store(join(directory, 'state'));
  store.writeKeys([{ id: 'owner' },
    { id: 'viewer', grant: { role: 'viewer', nodes: ['source'] } },
    { id: 'operator', grant: { role: 'operator', nodes: ['source'] } },
    { id: 'local-viewer', grant: { role: 'viewer', nodes: ['local'] } }]);
  const auth = new Auth(store, new URL(origin));
  const cookies = Object.fromEntries(store.keys().map(({ id }) => [id, auth.issueSession(id).split(';')[0]]));
  gateway = await startServer({ local: gatewayNode.node, localName: 'Gateway', store, origin,
    listen: '127.0.0.1:' + port, loopbackAuth: false });
  const configuration = { ...store.enroll(store.issue('node', 'source')), gateway: origin };
  function connect() {
    controller = new AbortController();
    connection = runConnector(configuration, sourceNode.node, controller.signal);
  }
  async function disconnect() {
    controller?.abort();
    await connection;
  }
  async function request(endpoint, input, role = 'owner') {
    const headers = { Origin: origin, ...(cookies[role] && { Cookie: cookies[role] }),
      ...(input && { 'Content-Type': 'application/json' }) };
    const response = await fetch(origin + '/api/' + endpoint, { headers, signal: AbortSignal.timeout(6000),
      ...(input && { method: 'POST', body: JSON.stringify(input) }) });
    return { status: response.status, data: await response.json() };
  }
  async function waitForSource(state) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const { data } = await request('workspace');
      if (data.nodes?.some(({ id, state: actual }) => id === 'source' && actual === state)) return;
      await delay(30);
    }
    assert.fail('Source connector did not become ' + state);
  }
  const preview = (input, role) => request('file-preview', input, role);
  const content = (response) => {
    assert.equal(response.status, 200, response.data.error);
    return Buffer.from(response.data.content, 'base64').toString();
  };
  return { directory, gatewayNode, sourceNode, connect, disconnect, waitForSource, request, preview, content };
}

test('historical relative previews use the source message and node across reconnects', async (t) => {
  const { directory, sourceNode, connect, disconnect, waitForSource, request, preview, content } = await previewGateway(t);
  const [{ first, laterContext, second }, other] = sourceNode.offsets;
  const original = { ...link, message: first, node: 'source' };
  connect();
  await waitForSource('online');

  assert.equal(content(await preview(original)), 'source alpha\n');
  assert.equal(content(await preview({ ...original, node: 'local' })), 'gateway alpha\n');
  assert.equal(content(await preview({ ...original, agent: 'other', thread: otherThread, message: other.first })), 'source beta\n');
  assert.equal(content(await preview({ ...original, message: second })), 'source workspace\n');
  assert.equal(content(await preview({ ...original, message: undefined })), 'live pane cwd\n');
  assert.equal(content(await request('file-download', original)), 'source alpha\n');
  const file = join(directory, 'source/alpha', path);
  assert.equal((await preview({ ...original, resolveFavorite: true })).data.path, file);
  assert.equal(content(await preview({ ...original, path: file })), 'source alpha\n');

  assert.equal((await preview({ ...original, path: 'missing.csv' })).status, 404);
  assert.equal((await preview({ ...original, path: 'invalid\u0000.csv' })).status, 400);
  assert.equal((await preview({ ...original, message: -1 })).status, 400);
  assert.equal((await preview({ ...original, message: first + 1 })).status, 409);
  assert.equal((await preview({ ...original, message: laterContext })).status, 409);
  assert.equal((await preview({ ...original, thread: otherThread })).status, 409);
  assert.equal((await preview({ ...original, pane: '1.2.3.5' })).status, 409);

  const outside = join(directory, 'source/beta', path);
  for (const role of ['viewer', 'operator']) {
    assert.equal(content(await preview(original, role)), 'source alpha\n');
    assert.equal((await preview({ ...original, node: 'local' }, role)).status, 403);
    const result = await preview({ ...original, path: outside, allowOutsideWorkspace: true }, role);
    assert.equal(result.status, 403);
    assert.equal(result.data.code, 'file_preview_outside');
    assert.equal(result.data.content, undefined);
  }

  await disconnect();
  await waitForSource('offline');
  assert.equal((await preview(original)).status, 503);
  connect();
  await waitForSource('online');
  assert.equal(content(await preview(original)), 'source alpha\n');
});

async function antigravityPreviewNode(directory, label) {
  const workspace = join(directory, 'workspace');
  const artifact = join(directory, '.gemini/antigravity-cli/brain', thread, '报告 #1? 100% %2e.md');
  const markdown = '# ' + label + ' Markdown\n\n**Fixture**\n';
  await fixtureFile(artifact, markdown);
  await fixtureFile(join(workspace, 'inside.md'), '# ' + label + ' workspace\n');
  await symlink(artifact, join(workspace, 'outside-link.md'));
  const entry = { id: 'agy-' + label, kind: 'antigravity', thread, pane: { key: pane, pane: '%4' }, chat: true };
  const node = new LocalNode({ socket: join(directory, 'unused.sock') });
  node.catalog = async () => ({ agents: [entry], snapshotAvailable: true });
  node.verify = async (target) => target;
  node.tmux = async (args) => {
    assert.deepEqual(args, ['display-message', '-p', '-t', '%4', '#{pane_current_path}']);
    return workspace + '\n';
  };
  // A same-UUID Codex history must not grant a non-Codex conversation another root.
  node.history.previewRoots = async () => [dirname(artifact)];
  if (label === 'source') node.agentHistories.set(entry, { socket: join(directory, 'acp.sock') });
  return { node, artifact, markdown, request: { agent: entry.id, thread, pane } };
}

test('native and ACP Antigravity preview encoded Markdown links on their authorized node', async (t) => {
  const { gatewayNode, sourceNode, connect, disconnect, waitForSource, preview, content } =
    await previewGateway(t, antigravityPreviewNode);
  connect();
  await waitForSource('online');
  for (const [id, target, scopedRoles] of [
    ['local', gatewayNode, ['local-viewer']], ['source', sourceNode, ['viewer', 'operator']],
  ]) {
    const uri = pathToFileURL(target.artifact);
    uri.hash = 'L3';
    const file = workspaceLink(uri.href);
    assert.deepEqual(file, { path: target.artifact, line: 3 });
    const input = { node: id, ...target.request, path: file.path };
    const result = await preview(input);
    assert.equal(content(result), target.markdown);
    assert.equal(result.data.mime, 'text/markdown');
    assert.equal((await preview(input, 'anonymous')).status, 401);
    assert.equal((await preview({ ...input, pane: '1.2.3.5' })).status, 409);
    assert.equal((await preview({ ...input, node: id === 'local' ? 'source' : 'local' })).status, 409);
    assert.equal((await preview({ ...input, path: dirname(file.path) })).status, 415);
    assert.equal((await preview({ ...input, path: file.path + '.missing' })).status, 404);
    assert.equal((await preview({ ...input, path: '//node/report.md' })).status, 400);
    const deniedRole = id === 'local' ? 'viewer' : 'local-viewer';
    assert.equal((await preview(input, deniedRole)).status, 403);
    for (const role of scopedRoles) {
      assert.match(content(await preview({ ...input, path: 'inside.md' }, role)), /workspace/);
      for (const path of [file.path, 'outside-link.md']) {
        const denied = await preview({ ...input, path, allowOutsideWorkspace: true }, role);
        assert.equal(denied.status, 403);
        assert.equal(denied.data.code, 'file_preview_outside');
        assert.equal(denied.data.content, undefined);
      }
    }
  }
  await disconnect();
  await waitForSource('offline');
  assert.equal((await preview({ ...sourceNode.request, node: 'source', path: sourceNode.artifact })).status, 503);
  connect();
  await waitForSource('online');
  assert.equal(content(await preview({ ...sourceNode.request, node: 'source', path: sourceNode.artifact })), sourceNode.markdown);
});
