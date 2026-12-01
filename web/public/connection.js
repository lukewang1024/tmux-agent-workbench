export function monitorGateway(report, authGeneration, checkWhenHidden) {
  let checking = false;

  async function check() {
    if (checking) return;
    checking = true;
    const generation = authGeneration();
    let session = null;
    try {
      const response = await fetch('/api/session', { cache: 'no-store', signal: AbortSignal.timeout(3000) });
      if (response.status === 401) session = { authenticated: false };
      else if (response.ok) {
        const data = await response.json();
        if (typeof data?.authenticated === 'boolean') session = data;
      }
    } catch {
      // The Web app can outlive its SSH tunnel or gateway.
    } finally { checking = false; }
    if (generation === authGeneration()) report(session);
  }

  function checkVisible() { if (!document.hidden) check(); }
  window.addEventListener('online', check);
  window.addEventListener('focus', checkVisible);
  window.addEventListener('pageshow', checkVisible);
  window.addEventListener('offline', () => { report(null); check(); });
  document.addEventListener('visibilitychange', checkVisible);
  setInterval(() => { if (!document.hidden || checkWhenHidden()) check(); }, 3000);
  if (!navigator.onLine) report(null);
  check();
  return check;
}
