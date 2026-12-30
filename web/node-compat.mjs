import { Queries, policies } from './queries.mjs';
import { Failure } from './state.mjs';

const unknownOperation = 'Unknown node operation.';

export function unsupportedNodeOperation() {
  return new Failure(400, unknownOperation, 'unsupported_node_operation');
}

export function isUnsupportedNodeOperation(error) {
  return error instanceof Failure && error.status === 400
    && (error.code === 'unsupported_node_operation' || (!error.code && error.message === unknownOperation));
}

export function unknownCoreCommand(error) {
  return /unrecognized subcommand|unknown command/.test(error.stderr || '');
}

export function coreSnapshot(stdout, requireSessions = true) {
  const data = JSON.parse(stdout);
  if (data?.schema_version !== 1 || !Array.isArray(data.agents) || (requireSessions && !Array.isArray(data.sessions))) {
    throw new Error('Unsupported Workbench snapshot.');
  }
  return data;
}

export class CoreCapabilities {
  #legacySidebarUntil = 0;

  constructor(run, queries = new Queries()) { this.run = run; this.queries = queries; }

  async supports(args, options) {
    return (await this.supportStatus(args, options)) === true;
  }

  invalidate(args) {
    this.queries.invalidate('capability', args.join(' '));
  }

  supportStatus(args, options) {
    const command = args.join(' ');
    const usage = new RegExp('^[ \\t]*Usage: .* ' + command + '(?:\\s|$)', 'm');
    return this.queries.read('capability', command, () => this.run([...args, '--help'], options).then(
      (help) => usage.test(help) ? true : null,
      (error) => unknownCoreCommand(error) ? false : null,
    ));
  }

  async snapshot(args, hidden) {
    if (this.#legacySidebarUntil <= Date.now()) {
      try {
        return coreSnapshot(await this.run([...args, '--sidebar', ...hidden.flatMap((state) => ['--hide-state', state])]));
      } catch (error) {
        if (!/(?:unexpected|unknown) argument '--sidebar'/.test(error.stderr || '')) throw error;
        this.#legacySidebarUntil = Date.now() + policies.capability.ttl;
      }
    }
    return coreSnapshot(await this.run(args));
  }
}
