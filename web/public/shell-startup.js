function startWorkbenchShell(legacy) {
  const retryKey = 'workbench-shell-retry';
  const startup = new AbortController();
  let retrying = false;

  function legacyDialog() {
    const dialog = document.createElement('dialog');
    dialog.id = 'shell-recovery';
    dialog.style.cssText = 'max-width:min(24rem, calc(100% - 2rem));padding:1.25rem';
    const title = document.createElement('h2');
    title.id = 'shell-recovery-title';
    title.textContent = legacy.title;
    dialog.setAttribute('aria-labelledby', title.id);
    const description = document.createElement('p');
    description.textContent = legacy.description;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = legacy.retry;
    dialog.append(title, description, button);
    document.body.prepend(dialog);
    return dialog;
  }

  function showRecovery() {
    if (startup.signal.aborted) return;
    const dialog = document.getElementById('shell-recovery') || (legacy && document.body && legacyDialog());
    if (!dialog) {
      document.addEventListener('DOMContentLoaded', showRecovery, { once: true, signal: startup.signal });
      return;
    }
    if (dialog.open) return;
    dialog.querySelector('button').addEventListener('click', () => location.reload(), { once: true });
    dialog.addEventListener('cancel', (event) => event.preventDefault());
    dialog.autofocus = true;
    dialog.showModal();
  }

  function retry() {
    if (retrying) return;
    retrying = true;
    try {
      if (!sessionStorage.getItem(retryKey)) {
        sessionStorage.setItem(retryKey, '1');
        location.reload();
        return;
      }
    } catch {
      // A browser without session storage can still retry using the recovery dialog.
    }
    showRecovery();
  }

  if (legacy) {
    retry();
    return;
  }

  const timer = setTimeout(showRecovery, 15_000);
  window.addEventListener('error', (event) => {
    const target = event.target;
    const loadFailed = target.id === 'workbench-entry' || target.rel === 'stylesheet';
    const scriptFailed = target === window && event.filename?.startsWith(location.origin + '/');
    if (loadFailed || scriptFailed) retry();
  }, { capture: true, signal: startup.signal });
  window.addEventListener('workbench-shell-ready', () => {
    startup.abort();
    clearTimeout(timer);
    document.getElementById('shell-recovery')?.close();
    try { sessionStorage.removeItem(retryKey); } catch {}
  }, { once: true });
}
