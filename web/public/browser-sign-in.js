import { authenticatePasskey, returnFromBrowserSignIn } from './passkey-auth.js?v=WORKBENCH_CACHE_VERSION';

const button = document.getElementById('sign-in');
const status = document.getElementById('sign-in-error');
let ticket = new URLSearchParams(location.hash.slice(1)).get('ticket') ?? undefined;

async function post(path, payload) {
  const response = await fetch(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    cache: 'no-store', signal: AbortSignal.timeout(13_000),
  }).catch(() => { throw new Error(status.dataset.requestFailed); });
  const data = await response.json().catch(() => { throw new Error(status.dataset.requestFailed); });
  if (!response.ok) throw new Error(data.error || status.dataset.requestFailed);
  return data;
}

async function signIn() {
  if (button.disabled || button.hidden) return;
  window.removeEventListener('focus', start);
  button.disabled = true;
  status.hidden = true;
  const browserTicket = ticket;
  ticket = undefined;
  try {
    await authenticatePasskey(post, status.dataset.unavailable, { browserTicket });
    button.hidden = true;
    document.getElementById('signed-in').hidden = false;
    returnFromBrowserSignIn();
  } catch (error) {
    status.textContent = error.message;
    status.hidden = false;
  } finally { button.disabled = false; }
}

function start() { if (ticket !== undefined) signIn(); }
button.addEventListener('click', signIn);
document.getElementById('return').addEventListener('click', (event) => {
  if (returnFromBrowserSignIn()) event.preventDefault();
});
if (location.hash) history.replaceState(history.state, '', location.pathname);
window.dispatchEvent(new Event('workbench-shell-ready'));
if (document.hasFocus()) start();
else window.addEventListener('focus', start, { once: true });
