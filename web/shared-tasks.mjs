import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { Failure, nodeName, readJson, writeJson } from './state.mjs';

export const taskRequestLimit = 16 * 1024;
const roles = new Set(['agent', 'inbox', 'retrospective', 'owner', 'worker', 'observer']);
const peerModes = new Set(['directions', 'executors', 'owner', 'executor', 'queue', 'queue-follow-up', 'confirmations', 'answer-confirmation',
  'dispatch-target', 'dispatch-owner', 'continue-target', 'continue-fallback', 'executor-profile-capabilities']);
const utf8 = new TextDecoder('utf-8', { fatal: true });

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

export function requirePeerTaskCall(input, node) {
  if (!isObject(input) || !peerModes.has(input.mode)) {
    throw new Failure(400, 'Unsupported peer task operation.');
  }
  if (['queue', 'queue-follow-up'].includes(input.mode) && input.notice?.node !== node) {
    throw new Failure(403, 'The delivery is addressed to another node.');
  }
}

export function taskBridgeRequest(input, node) {
  if (!isObject(input) || !['run', 'confirm'].includes(input.mode) || !isObject(input.actor)) {
    throw new Failure(400, 'Invalid shared task request.');
  }
  const { role, direction, thread, title } = input.actor;
  if (!roles.has(role) || typeof title !== 'string'
      || [direction, thread].some((value) => value != null && typeof value !== 'string')) {
    throw new Failure(400, 'Invalid shared task actor.');
  }
  const actor = { role, direction, thread, title, ...(node && { node }) };
  if (input.mode === 'confirm') return { mode: 'confirm', actor, task: input.task };
  if (!isObject(input.command) || typeof input.command.command !== 'string') {
    throw new Failure(400, 'Invalid shared task command.');
  }
  return { mode: 'run', actor, command: input.command };
}

async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Failure(400, 'Shared task bridge directories must be private and owned by the Workbench user.');
  }
}

function listen(server, path) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

async function listenBridge(server, path) {
  try {
    await listen(server, path);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    const previous = await lstat(path);
    if (!previous.isSocket() || previous.uid !== process.getuid()) throw error;
    const occupied = await new Promise((resolve, reject) => {
      const probe = createConnection(path);
      probe.setTimeout(1000, () => { probe.destroy(); resolve(true); });
      probe.once('connect', () => { probe.destroy(); resolve(true); });
      probe.once('error', (cause) => {
        if (cause.code === 'ECONNREFUSED') resolve(false);
        else reject(cause);
      });
    });
    const current = await lstat(path);
    if (occupied || current.dev !== previous.dev || current.ino !== previous.ino) throw error;
    await unlink(path);
    await listen(server, path);
  }
}

function sendReply(client, response) {
  client.end(JSON.stringify(response) + '\n');
}

export async function startTaskBridge(local, mode, dispatch) {
  const { socket, marker } = await local.kanbanBridgeInfo();
  if ([socket, marker].some((value) => typeof value !== 'string' || !isAbsolute(value) || value.includes('\0'))
      || marker === socket) {
    throw new Failure(502, 'Core returned invalid shared task bridge paths.');
  }
  for (const path of new Set([dirname(socket), dirname(marker)])) await privateDirectory(path);

  const clients = new Set();
  const server = createServer({ allowHalfOpen: true }, (client) => {
    clients.add(client);
    client.on('error', () => {});
    client.once('close', () => clients.delete(client));
    client.setTimeout(10_000, () => client.destroy());
    const chunks = [];
    let size = 0;
    let received = false;

    function receive(chunk) {
      const newline = chunk.indexOf(10);
      const line = newline === -1 ? chunk : chunk.subarray(0, newline);
      size += line.length;
      if (size <= taskRequestLimit && newline === -1) {
        chunks.push(line);
        return;
      }
      received = true;
      client.removeListener('data', receive);
      if (size > taskRequestLimit) return sendReply(client, { error: 'Shared task request is too large.' });

      chunks.push(line);
      let input;
      try {
        input = JSON.parse(utf8.decode(Buffer.concat(chunks, size)));
      } catch {
        return sendReply(client, { error: 'Invalid shared task JSON.' });
      }
      client.setTimeout(0);
      Promise.resolve().then(() => dispatch(input)).then(
        (result) => sendReply(client, { result }),
        (error) => sendReply(client, { error: error instanceof Failure ? error.message : 'Could not complete the shared task operation.' }),
      );
    }

    client.on('data', receive);
    client.once('end', () => {
      if (!received) sendReply(client, { error: 'Expected a shared task JSON line.' });
    });
  });
  server.maxConnections = 64;

  const close = async () => {
    for (const client of clients) client.destroy();
    await new Promise((resolve) => server.close(resolve));
  };
  await listenBridge(server, socket);
  try {
    await chmod(socket, 0o600);
    writeJson(marker, mode);
  } catch (error) {
    await close();
    throw error;
  }
  return { close };
}

function targetNode(value) {
  if (value === 'local' || value == null) return undefined;
  return nodeName(value);
}

export class SharedTasks {
  #busy = false;
  #recovering = false;
  #scheduled = false;
  #timer;
  #stopped = false;

  constructor(local, lookup, online, directory) {
    this.local = local;
    this.lookup = lookup;
    this.online = online;
    this.handoffPath = join(directory, 'agent-handoffs.json');
    const saved = readJson(this.handoffPath);
    this.handoffStateExists = saved !== null;
    this.handoffs = new Map(saved ?? []);
  }

  #call(node, input) {
    return node === undefined
      ? this.local.kanbanCall(input)
      : this.lookup(node).request('kanban-call', input);
  }

  // This entry is only called after the Web passkey and node grants are checked.
  // Connector requests cannot supply a user role through taskBridgeRequest.
  routeAsUser(title, direction, command) {
    if (command.command !== 'route') throw new Failure(400, 'Expected a route request.');
    return this.#run({ mode: 'run', actor: { role: 'user', direction, title }, command });
  }

  async run(input, source, pendingRecovery) {
    return this.#run(taskBridgeRequest(input, source), pendingRecovery);
  }

  async #run(call, pendingRecovery) {
    if (pendingRecovery && pendingRecovery.expiresAt <= Date.now()) return;

    if (call.mode === 'run') {
      const { actor, command } = call;
      const target = targetNode(command.node ?? actor.node);
      const node = target ?? 'local';
      if (command.command === 'directions') {
        const nodes = [undefined, ...this.online()];
        const results = await Promise.allSettled(nodes.map(async (id) => {
          const { directions } = await this.#call(id, { mode: 'directions' });
          return directions.map((entry) => ({ ...entry, node: id ?? 'local' }));
        }));
        return { directions: results.flatMap((result) => result.status === 'fulfilled' ? result.value : []) };
      }
      if (command.command === 'executors') {
        const { executors } = await this.#call(target, { mode: 'executors' });
        return { executors: executors.map((entry) => ({ ...entry, node })) };
      }
      if (command.command === 'assign') {
        const { direction, name, session } = await this.#call(target, { mode: 'owner', direction: command.direction });
        call.owner = { direction, name, ...(session && { session }), ...(target && { node: target }) };
      }
      if (command.command === 'create' && actor.role !== 'observer' && actor.node && !command.preview) {
        if (command.executor != null) {
          const { thread, title, direction } = await this.#call(actor.node, {
            mode: 'executor', pane: command.executor,
          });
          call.executor = { thread, title, direction, node: actor.node };
        }
      }
      const ownerDefaults = async () => {
        const { thread, executorDefaults } = await this.#dispatchCheck(actor.node, {
          mode: 'dispatch-owner', direction: actor.direction,
        });
        if (!thread || !executorDefaults) {
          throw new Failure(409, 'The paired Owner or its Executor defaults could not be verified. Update Workbench on both nodes and retry.');
        }
        call.executor_defaults = executorDefaults;
      };
      if (actor.node && actor.role !== 'observer'
          && (command.command === 'continue')) await ownerDefaults();
      if (command.command === 'update' && command.state === 'done') {
if (typeof command.verification !== 'string' || !command.verification.trim()) throw new Failure(400, 'Include verification evidence for done.');
        const card = await this.local.kanbanCall({ mode: 'run', actor, command: { command: 'show', id: command.id } });
        const nodes = [actor.node, card.assignee?.node];
        for (const participant of new Set(nodes.map(targetNode).filter(Boolean))) {
          const { items } = await this.#call(participant, { mode: 'confirmations', task: command.id });
          if (!Array.isArray(items) || items.some((item) => !item.skippedAt
              && (!item.resolution || item.resolution.awaitingDelivery?.length !== 0))) {
            throw new Failure(409, 'Settle pending confirmations before closing the task.');
          }
        }
      }
      if (command.command === 'reassign') {
        const previous = await this.local.kanbanCall({ mode: 'run', actor, command: { command: 'show', id: command.id } });
        if (actor.role === 'observer' || !actor.thread || previous.revision !== command.revision) {
          throw new Failure(409, 'Refresh the task and verify the calling Agent.');
        }
        if (previous.assignee?.node) {
          const { items } = await this.#call(previous.assignee.node, { mode: 'confirmations', task: command.id });
          if (!Array.isArray(items) || items.some((item) => !item.skippedAt
              && (!item.resolution || item.resolution.awaitingDelivery?.length !== 0))) {
            throw new Failure(409, 'Resolve or skip the task’s pending confirmations before changing its Executor.');
          }
          call.previous_executor_checked = true;
        }
      }
      if (command.command === 'delegate' || command.command === 'reassign') {
        const { thread, title, direction } = await this.#call(target, {
          mode: 'executor', pane: command.pane,
        });
        call.executor = { thread, title, direction, ...(target && { node: target }) };
      }
      if (command.command === 'continue') {
        const { id, revision, command: _command, ...choice } = command;
        const authorizationChoice = pendingRecovery ? { preview: true } : choice;
        const authorization = await this.local.kanbanCall({
          mode: 'continue-authorize', actor, task: id, revision, choice: authorizationChoice, executor_defaults: call.executor_defaults,
        });
        if (!authorization.recorded) {
          const { owner, executor, executorDirection, profile } = authorization;
          const executionNode = targetNode(executor?.node);
          const ownerNode = targetNode(owner.node);
          for (const participant of new Set([ownerNode, executionNode].filter(Boolean))) {
            const { items } = await this.#call(participant, { mode: 'confirmations', task: id });
            if (!Array.isArray(items) || items.some((item) => !item.skippedAt
                && (!item.resolution || item.resolution.awaitingDelivery?.length !== 0))) {
              throw new Failure(409, 'Settle the task’s confirmations on its paired nodes before continuing.');
            }
          }
          if (profile && executor && executionNode) {
            const capabilities = await this.#dispatchCheck(executionNode, { mode: 'executor-profile-capabilities' });
            if (capabilities.directionExecutorDefaults !== true) {
              throw new Failure(409, 'Update the execution node before continuing with a verified model and account.');
            }
          }
          const original = executor && await this.#call(executionNode, {
            mode: 'continue-target', executor, direction: executorDirection,
            launch: !choice.preview && pendingRecovery === undefined,
            ...(profile && { profile }),
            ...(ownerNode !== executionNode && executorDirection === owner.direction && { hostOwner: ownerNode ?? 'local' }),
          });
          if (pendingRecovery && (this.#stopped || original?.status !== 'ready' || pendingRecovery.expiresAt <= Date.now()
              || original.resumed !== true || original.pane !== pendingRecovery.pane)) return;
          const replacement = choice.fallbackPane && (!executor || original.status === 'unavailable')
            ? await this.#call(ownerNode, { mode: 'continue-fallback', direction: owner.direction,
              pane: choice.fallbackPane, thread: choice.fallbackThread, ...(profile && { verify_profile: true }) }) : undefined;
          call.continuation = { original, replacement, ...(replacement?.actual && { replacementProfile: replacement.actual }) };
        }
      }
      if (command.command === 'route') {
        const { recorded, executorDefaults } = await this.local.kanbanCall({
          mode: 'dispatch-authorize', actor, task: command.id, requestId: command.preview ? undefined : command.requestId,
        });
        if (actor.node && !recorded) await ownerDefaults();
        const observeTarget = !recorded && (target !== undefined || actor.node);
        if (observeTarget) {
          const settings = call.executor_defaults ?? executorDefaults;
          call.dispatch = await this.#dispatchCheck(target, {
            mode: 'dispatch-target', pane: command.pane,
            ...(settings && { resolution: { direction: actor.direction, settings, choice: command } }),
          });
        }
      }
    }
    const result = await this.local.kanbanCall(call);
    if (!pendingRecovery && (call.command?.command !== 'route'
        || (!call.command.preview && call.command.action !== 'resume'))) this.schedule();
    return result;
  }

  async #dispatchCheck(target, input) {
    try {
      return await this.#call(target, input);
    } catch (error) {
      if (!target || !/unsupported|unknown variant|does not support/i.test(error.message)) throw error;
      throw new Failure(409, 'Update the target Workbench Connector and Core before routing a graded assignment.');
    }
  }

  pendingHandoff(key) {
    return this.handoffs.get(key);
  }

  async handoff(key, move) {
    const jobs = new Map(this.handoffs).set(key, move);
    writeJson(this.handoffPath, [...jobs]);
    this.handoffs = jobs;
    this.handoffStateExists = true;
    return this.#commitHandoff(key, move);
  }

  async #commitHandoff(key, move) {
    const machine = targetNode(move.node);
    const { id, thread, source, sourceName, destination, destinationName } = move.receipt;
    await this.local.kanbanCall({
      mode: 'handoff', id, thread,
      source: { direction: source, name: sourceName, ...(machine && { node: machine }) },
      destination: { direction: destination, name: destinationName, ...(machine && { node: machine }) },
    });
    if (this.handoffs.get(key)?.receipt.id === id) {
      const jobs = new Map(this.handoffs);
      jobs.delete(key);
      writeJson(this.handoffPath, [...jobs]);
      this.handoffs = jobs;
    }
  }

  start({ immediate = true } = {}) {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.schedule(), 5000);
    if (immediate) this.schedule();
  }

  stop() {
    this.#stopped = true;
    clearInterval(this.#timer);
  }

  schedule() {
    if (this.#stopped || this.#scheduled) return;
    this.#scheduled = true;
    if (!this.#busy) void this.#pump();
  }

  async #recover(jobs) {
    this.#recovering = true;
    try {
      for (const job of jobs) {
        if (this.#stopped) break;
        try {
          await this.run({ mode: 'run', actor: job.actor,
            command: { command: 'continue', id: job.task, revision: job.revision, ...job.choice } },
          job.actor.node, job);
        } catch {
          // Keep the authorized request while the node or its session is unavailable.
        }
      }
    } finally {
      this.#recovering = false;
    }
  }

  async #pump() {
    this.#busy = true;
    this.#scheduled = false;
    try {
      for (const [key, move] of this.handoffs) {
        if (this.#stopped) break;
        try {
          await this.#commitHandoff(key, move);
        } catch {
          // Keep the receipt so a later request or gateway tick can retry.
        }
      }
      const { deliveries, continuations = [] } = await this.local.kanbanCall({ mode: 'pending' });
      if (!this.#recovering && continuations.length) void this.#recover(continuations);
      const byNode = new Map();
      for (const notice of deliveries) {
        const batch = byNode.get(notice.node) ?? [];
        batch.push(notice);
        byNode.set(notice.node, batch);
      }
      await Promise.all([...byNode.values()].map(async (batch) => {
        for (const notice of batch) {
          if (this.#stopped) break;
          try {
            if (notice.node === 'local') {
              await this.local.kanbanCall(notice.handoff
                ? { mode: 'retry-handoff', key: notice.key }
                : { mode: 'retry-local', task: notice.task, key: notice.key });
              continue;
            }
            // Older connectors must reject this operation instead of silently
            // dropping the required pane check when they deserialize a notice.
            const mode = notice.follow_up_pane === undefined ? 'queue' : 'queue-follow-up';
            const result = await this.#call(targetNode(notice.node), { mode, notice });
            if (result?.queued !== true) continue;
            await this.local.kanbanCall(notice.handoff
              ? { mode: 'ack-handoff', key: notice.key }
              : { mode: 'ack', task: notice.task, key: notice.key });
          } catch {
            // Core retains the notice until the target queues it and the gateway acknowledges it.
          }
        }
      }));
    } catch {
      // A later tick or reconnect retries from the durable outbox.
    } finally {
      this.#busy = false;
      if (this.#scheduled && !this.#stopped) void this.#pump();
    }
  }
}
