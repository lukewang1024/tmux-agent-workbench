import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { Failure } from './state.mjs';

const maxBytes = 16 * 1024;
const states = ['pending', 'queued', 'delivered', 'read_confirmed', 'failed', 'unsupported', 'offline'];
const fields = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function readPolicy(directory) {
  let fd;
  try {
    fd = openSync(join(directory, 'agent-rules-peers.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077) || file.size > maxBytes) {
      throw new Error('unsafe rules publication');
    }
    const data = Buffer.alloc(maxBytes + 1);
    const length = readSync(fd, data, 0, data.length, 0);
    if (length !== file.size) throw new Error('rules publication changed while reading');
    return JSON.parse(data.toString('utf8', 0, length));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Failure(503, 'The Workbench rules publication is unavailable.');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function publicationFor(directory, { id, enrolled }) {
  const policy = readPolicy(directory);
  if (!policy) return null;
  const { schema, revision, version, publication, nodes } = policy;
  if (!fields(policy, ['schema', 'revision', 'version', 'publication', 'nodes']) || schema !== 1
      || !Number.isSafeInteger(revision) || revision < 1 || !nodes || typeof nodes !== 'object' || Array.isArray(nodes)) {
    throw new Failure(503, 'The Workbench rules publication is invalid.');
  }
  if (!Object.hasOwn(nodes, id) || nodes[id] !== enrolled) return null;
  const { executor_autonomy: executor, owner_coordination: owner } = publication ?? {};
  if (!fields(publication, ['schema', 'executor_autonomy', 'owner_coordination'])
      || publication.schema !== 1 || typeof executor !== 'string' || typeof owner !== 'string') {
    throw new Failure(503, 'The Workbench rules contain invalid sections.');
  }
  const normalize = (text) => text.replaceAll('\r\n', '\n').trim();
  const text = '## Workbench Executor autonomy\n\n' + normalize(executor)
    + '\n\n## Workbench Owner coordination\n\n' + normalize(owner) + '\n';
  if (createHash('sha256').update(text).digest('hex') !== version) {
    throw new Failure(503, 'The Workbench rules version does not match its contents.');
  }
  return { schema, node: id, enrolled, revision, version, publication };
}

function report(local, state = local.state) {
  const { node, enrolled, revision, version } = local;
  const counts = Object.fromEntries(states.filter((name) => Number.isSafeInteger(local.counts?.[name]))
    .map((name) => [name, local.counts[name]]));
  return { schema: 1, node, enrolled, revision, version, state, counts,
    ...(typeof local.native_queue === 'boolean' && { nativeQueue: local.native_queue }), checkedAt: Date.now() };
}

export async function reconcileRules(gateway, config, headers, local, signal, pairedPublication) {
  if (signal.aborted || typeof local.coreCommand !== 'function') return null;
  const core = async (args, input) => JSON.parse(await local.coreCommand(['rules', 'peer', ...args], {
    optionalTmux: true, input, timeout: 12_000,
  }));
  const installed = await core(['status']).catch(() => null);
  if (!installed || installed.state === 'disabled') return null;
  if (installed.node !== config.id) return report(installed, 'pairing_mismatch');
  try {
    const paired = await pairedPublication?.();
    if (paired === null) return report(installed, 'waiting_for_approval');
    let body;
    if (paired === undefined) {
      // A connector can still use the first rules-capable gateway during a
      // rolling upgrade. The authenticated control channel takes precedence.
      const response = await fetch(gateway.origin + '/node/rules', {
        headers, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
      if (response.status === 204) return report(installed, 'waiting_for_approval');
      if (!response.ok) return report(installed, 'publication_unavailable');
      body = await response.text();
    } else body = JSON.stringify(paired);
    if (Buffer.byteLength(body) > maxBytes) return report(installed, 'publication_invalid');
    const release = JSON.parse(body);
    if (release?.node !== config.id || release.enrolled !== installed.enrolled
        || !/^[0-9a-f]{64}$/.test(release?.version) || signal.aborted) {
      return report(installed, 'pairing_mismatch');
    }
    if (installed.version !== release.version || installed.revision !== release.revision) {
      await core(['apply'], body);
    }
    if (signal.aborted) return report(installed, 'publication_unavailable');
    return report(await core(['sync', '--version', release.version]));
  } catch {
    return report(installed, 'reconciliation_pending');
  }
}
