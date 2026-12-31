import { Failure } from './state.mjs';

// One instance per LocalNode, shared by its requests and background delivery worker.
// Existing journals still serialize/deduplicate sends. A transition must never
// wait and replay a send against a replacement pane.
const transitions = new Set(['peer-handoff', 'close-target', 'switch-agent', 'switch-agent-handoff',
  'move-agent', 'order-agent-window', 'move-agent-folder', 'move-agent-with-handoff', 'auto-close']);
const inputs = new Set(['prompt', 'prompt-with-images', 'queue-prompt', 'steer-prompt',
  'remove-queued-prompt', 'hold-queued-prompt', 'resume-queued-prompt', 'deliver-queued',
  'answer-chat-question', 'slash-command', 'choose-picker', 'acp-decision', 'interrupt',
  'change-chat-settings', 'change-chat-permission', 'change-chat-speed', 'input']);

export class AgentOperations {
  #active = new Map();
  run(method, args, action, members) {
    if (!transitions.has(method) && !inputs.has(method)) return action();
    return this.#guard(method, args, action, members);
  }
  async #guard(method, args, action, members) {
    const exclusive = transitions.has(method);
    const keys = new Set([args.pane].filter(Boolean));
    if (method === 'close-target' && ['session', 'window'].includes(args.scope)) {
      for (const pane of await members()) {
        if (pane.session === args.session && (args.scope === 'session' || args.window === pane.window)) keys.add(pane.key);
      }
    }
    for (const key of keys) {
      const active = this.#active.get(key);
      if (active && (exclusive || active.exclusive)) {
        if (method === 'deliver-queued') return { issue: 'waiting' };
        throw new Failure(409, 'Wait for the current input or Agent transition to finish.', 'agent_operation_busy');
      }
    }
    for (const key of keys) {
      const state = this.#active.get(key) || { exclusive, count: 0 };
      state.count++;
      this.#active.set(key, state);
    }
    try { return await action(keys); }
    finally {
      for (const key of keys) if (!--this.#active.get(key).count) this.#active.delete(key);
    }
  }
}
