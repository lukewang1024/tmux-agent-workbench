function samePane(left, right) {
  return left.node === right.node && left.pane === right.pane;
}

export function sameChatTarget(left, right) {
  return samePane(left, right) && left.agent === right.agent && left.thread === right.thread;
}

function blocks(view, operation) {
  // A new thread in the same pane still shares the native input channel.
  return view.key === operation.key || samePane(view.target, operation.target);
}

export class ChatSession {
  #view = null;
  #operations = new Set();

  get view() { return this.#view; }
  get transcript() { return this.#view?.transcript ?? null; }
  get busy() { return Boolean(this.#view && this.#busy(this.#view)); }
  busyFor(view) { return Boolean(view && this.#busy(view)); }

  #busy(view) {
    for (const operation of this.#operations) if (blocks(view, operation)) return true;
    return false;
  }

  select(key, target) {
    const current = this.#view;
    if (!target) this.#view = null;
    else if (!current || current.key !== key || !sameChatTarget(current.target, target)) {
      this.#view = {
        key, target, status: null,
        transcript: { key, rows: new Map(), elements: new Map(), workbench: new Map(), folds: new Map(),
          before: null, latest: -1, loaded: !target.thread, selected: null },
      };
    }
    return this.#view;
  }

  begin(view) {
    if (!view || view !== this.#view || this.#busy(view)) return null;
    const operation = { key: view.key, target: view.target };
    this.#operations.add(operation);
    return operation;
  }

  owns(operation) {
    return this.#operations.has(operation);
  }

  isCurrent(operation) {
    const view = this.#view;
    return this.owns(operation) && view?.key === operation.key && sameChatTarget(view.target, operation.target);
  }

  finish(operation) {
    if (!this.#operations.delete(operation) || !this.#view) return false;
    return blocks(this.#view, operation);
  }

  promote(previous, key, target, previousThread = null) {
    if (previous === key) return;
    const source = { ...target, thread: previousThread };
    for (const operation of this.#operations) {
      if (operation.key !== previous || !sameChatTarget(operation.target, source)) continue;
      operation.key = key;
      operation.target = target;
    }
  }

  reset() {
    this.#view = null;
    this.#operations.clear();
  }
}
