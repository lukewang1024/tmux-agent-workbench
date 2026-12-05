import { button, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function mountCreationProgress({ t, refresh, isOpen, close }) {
  return async function createWithProgress(form, { label, create, locate, open }) {
    async function showProgress(work) {
      const progress = make('div', 'creation-progress');
      progress.popover = 'manual';
      progress.setAttribute('role', 'status');
      const spinner = make('span', 'operation-pending');
      spinner.setAttribute('aria-hidden', 'true');
      const message = make('span');
      progress.append(spinner, message);
      form.append(progress);
      progress.showPopover();
      message.textContent = label;
      try { await work(); }
      finally { progress.remove(); }
    }

    async function finish(result) {
      if (!locate) {
        if (isOpen(form)) {
          close();
          open(result);
        }
        return;
      }
      const deadline = performance.now() + 30_000;
      let refreshAt = 0;
      while (isOpen(form)) {
        const destination = locate(result);
        if (destination) {
          close();
          open(destination);
          return;
        }
        const now = performance.now();
        if (now >= deadline) break;
        if (now >= refreshAt) {
          void refresh();
          refreshAt = now + 1200;
        }
        await new Promise((done) => setTimeout(done, 200));
      }
      if (!isOpen(form)) return;
      const notice = make('p', 'sheet-note', t('creationNotReady'));
      notice.setAttribute('role', 'status');
      const retry = button(t('creationCheckAgain'), 'secondary', async () => {
        retry.disabled = true;
        try { await showProgress(() => finish(result)); }
        finally { retry.disabled = false; }
      });
      form.replaceChildren(notice, retry);
      retry.focus({ preventScroll: true });
    }

    await showProgress(async () => finish(await create()));
  };
}
