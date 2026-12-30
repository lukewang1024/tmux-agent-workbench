// One witness per document and conversation. A new tab always gets a new
// token, even when the browser duplicates sessionStorage. Only a tab sharing
// this origin's storage and able to acquire the witness lock can recover it.
const prefix = 'workbench-executor-view/';
const lockName = (input) => prefix + input.view;

export function protectExecutorView(input, keys) {
  const finished = Promise.withResolvers();
  const ready = Promise.withResolvers();
  if (!navigator.locks) return { ready: Promise.resolve(), release() {}, addKeys() {}, blockRecovery() {} };
  let locked = false;
  let blocked = false;
  const remember = () => {
    if (!locked) return;
    try { localStorage.setItem(lockName(input), JSON.stringify({ input, keys, blocked })); } catch {}
  };
  void navigator.locks.request(lockName(input), () => {
    locked = true;
    remember();
    ready.resolve();
    return finished.promise.finally(() => { locked = false; });
  }).catch(() => ready.resolve());
  return {
    ready: ready.promise, release: finished.resolve,
    addKeys(extra) {
      keys = [...new Set([...keys, ...extra])];
      remember();
    },
    blockRecovery(value) {
      if (blocked === value) return;
      blocked = value;
      remember();
    },
  };
}

export function forgetExecutorView(input) {
  try { localStorage.removeItem(lockName(input)); } catch {}
}

export async function recoverExecutorViews(verify, send, targets) {
  if (!navigator.locks) return;
  let entries;
  try { entries = Object.keys(localStorage).filter((key) => key.startsWith(prefix)); } catch { return; }
  for (const key of entries) {
    try {
      await navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        const stored = JSON.parse(localStorage.getItem(key));
        if (!stored?.input || stored.blocked || lockName(stored.input) !== key || !Array.isArray(stored.keys)
            || !targets.has(stored.input.agent + '/' + stored.input.pane)) return;
        const result = verify([...new Set([...stored.keys, ...targets.get(stored.input.agent + '/' + stored.input.pane)])]);
        const reply = await send({ ...stored.input, protocol: 2, hold: result !== 'clear',
          report: true, evidence: result, recovery: true });
        if (result === 'clear' || reply.missing) forgetExecutorView(stored.input);
      });
    } catch { /* Keep the witness available for another connection. */ }
  }
}
