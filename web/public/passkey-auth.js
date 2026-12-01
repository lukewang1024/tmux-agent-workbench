const browserSignInComplete = 'workbench-browser-sign-in-complete';

export async function authenticatePasskey(post, unavailable, { invite = null, label = null, browserTicket } = {}) {
  const passkeys = window.SimpleWebAuthnBrowser;
  if (!passkeys?.browserSupportsWebAuthn()) throw new Error(unavailable);
  const registering = Boolean(invite || label);
  const base = '/api/auth/' + (registering ? 'register' : 'login');
  const { options, ticket } = await post(base + '/options', { invite, label, browserTicket });
  const response = registering
    ? await passkeys.startRegistration({ optionsJSON: options })
    : await passkeys.startAuthentication({ optionsJSON: options });
  await post(base + '/finish', { ticket, response });
}

export function browserSignInLauncher(post, onComplete, blocked) {
  let tab;
  window.addEventListener('message', (event) => {
    if (event.origin === location.origin && event.source === tab && event.data === browserSignInComplete) onComplete();
  });
  return async () => {
    if (tab && !tab.closed) { tab.focus(); return; }
    // Open a normal browser tab during the click. Navigating an existing tab
    // keeps this same-origin route outside the installed app's link handling.
    tab = window.open('about:blank', '_blank');
    if (!tab) throw new Error(blocked);
    try {
      const { ticket } = await post('/api/auth/browser/start', {});
      if (!tab.closed) tab.location.replace(location.origin + '/browser-sign-in#' + new URLSearchParams({ ticket }));
    } catch (error) {
      tab.close();
      throw error;
    }
  };
}

export function returnFromBrowserSignIn() {
  try {
    const app = window.opener;
    if (!app || app.closed || app.location.origin !== location.origin) return false;
    app.postMessage(browserSignInComplete, location.origin);
    app.focus();
    window.close();
    return true;
  } catch {
    return false;
  }
}
