const probeInterval = 3000;
const failuresBeforeDisconnect = 3;
const minimumFailureSpacing = 2500;

function probe(path, timeout) {
  return fetch(path, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(timeout) }).catch(() => null);
}

export function monitorGateway(report, authGeneration, checkWhenHidden) {
  let checking = false;
  let failureGeneration;
  let failures = 0;
  let lastFailure = -Infinity;

  async function check() {
    if (checking) return;
    checking = true;
    const generation = authGeneration();
    const started = performance.now();
    let reachable;
    let session;
    try {
      const response = await probe('/api/session', probeInterval);
      // An HTTP response establishes reachability. Check the independent health
      // endpoint when the session request cannot even get response headers.
      reachable = Boolean(response || await probe('/healthz', 1500));
      if (response?.status === 401) session = { authenticated: false };
      else if (response?.ok) {
        const data = await response.json().catch(() => null);
        if (typeof data?.authenticated === 'boolean') session = data;
      }
    } finally { checking = false; }
    if (generation !== authGeneration()) return;
    if (reachable || failureGeneration !== generation) {
      failureGeneration = generation;
      failures = 0;
      lastFailure = -Infinity;
    }
    if (reachable) {
      report({ reachable, session });
    } else if (failures < failuresBeforeDisconnect && started - lastFailure >= minimumFailureSpacing) {
      lastFailure = started;
      if (++failures === failuresBeforeDisconnect) report({ reachable });
    }
  }

  function checkVisible() { if (!document.hidden) check(); }
  window.addEventListener('online', check);
  window.addEventListener('focus', checkVisible);
  window.addEventListener('pageshow', checkVisible);
  window.addEventListener('offline', check);
  document.addEventListener('visibilitychange', checkVisible);
  setInterval(() => { if (!document.hidden || checkWhenHidden()) check(); }, probeInterval);
  check();
  return check;
}
