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
  #probes = new Map();
  #legacySidebarUntil = 0;

  constructor(run) { this.run = run; }

  async supports(args, options) {
    return (await this.supportStatus(args, options)) === true;
  }

  invalidate(args) {
    this.#probes.delete(args.join(' '));
  }

  supportStatus(args, options) {
    const command = args.join(' ');
    const cached = this.#probes.get(command);
    if (cached?.until > Date.now()) return cached.task;
    const usage = new RegExp('^[ \\t]*Usage: .* ' + command + '(?:\\s|$)', 'm');
    const task = this.run([...args, '--help'], options).then(
      (help) => usage.test(help) ? true : null,
      (error) => unknownCoreCommand(error) ? false : null,
    );
    const probe = { task, until: Date.now() + 30_000 };
    this.#probes.set(command, probe);
    void task.then((status) => {
      if (status === null) probe.until = Date.now() + 1_000;
    });
    return task;
  }

  async snapshot(args, hidden) {
    if (this.#legacySidebarUntil <= Date.now()) {
      try {
        return coreSnapshot(await this.run([...args, '--sidebar', ...hidden.flatMap((state) => ['--hide-state', state])]));
      } catch (error) {
        if (!/(?:unexpected|unknown) argument '--sidebar'/.test(error.stderr || '')) throw error;
        this.#legacySidebarUntil = Date.now() + 30_000;
      }
    }
    return coreSnapshot(await this.run(args));
  }
}
