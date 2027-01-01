import { traexLoginHosts } from './local-policy.mjs';
import { Queries } from './queries.mjs';
import { Changes } from './changes.mjs';
import { openCodeSessionId } from './opencode-session.mjs';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WebSocket, WebSocketServer } from 'ws';
import { DirectionRoster } from './direction-roster.mjs';
import { ExecutorAutoClose } from './executor-auto-close.mjs';
import { AgentTopics } from './agent-topics.mjs';
import { readTaskCards, taskEnded, unfinishedAgentTasks } from './agent-tasks.mjs';
import { LaunchRole, isDirectionOwner } from './public/agent-roles.js';
import { hasTransferredExecutor } from './public/direction-forest.js';
import { agentCloseReview, agentsClosedBy, directionClosePlan, directionCloseRoot, executorDispositions } from './direction-close.mjs';
import { readAndroidDoc } from './android-docs.mjs';
import { Auth, sameSecret } from './auth.mjs';
import { RemoteNode, nodeProtocol, nodeReplyLimit } from './connector.mjs';
import { publicationFor } from './agent-rules.mjs';
import { hasThread, stripGoalContext, workbenchHistoryMessages } from './history.mjs';
import { loadLocale, renderDocument } from './i18n.mjs';
import { legacyLaunchFallback, nativeLaunchProfile, normalizeLaunchOptions,
  validOwnerDefaultsRevision, validMachineDefaultsUpdate } from './launch-options.mjs';
import { isUnsupportedNodeOperation } from './node-compat.mjs';
import { validCodexUpdateTicket } from './codex-update.mjs';
import { readPublicDocument } from './public-document.mjs';
import { decodePromptImages, promptBodyLimit } from './prompt-images.mjs';
import { githubMarkdownURL } from './public/link-policy.js';
import { placePin } from './public/pin-order.js';
import { workspacePathPattern } from './public/workspace-route.js';
import { readReaderSource } from './reader-source.mjs';
import { SharedTasks, startTaskBridge, taskRequestLimit } from './shared-tasks.mjs';
import { Failure, hash, parseOrigin, readJson, writeJson } from './state.mjs';
import { paletteStyles, sidebarPalettes, terminalPalettes } from './theme.mjs';
import { taskConfirmationAction, validDispatchScene } from './tmux.mjs';
import { AccessAudit, IngressLimits, RequestTraffic, auditActor, auditRoute, browserRequestPolicy, clientAddress, httpLimitFailure } from './ingress.mjs';
import { CompletionPush, loopbackPushOwner } from './web-push.mjs';
import { createChangelog } from './changelog.mjs';
import { makeInstanceIcon } from './instance-icon.mjs';
import { profiles } from './instances.mjs';
import { WorkspaceCatalog, browserCatalog, orderedAgentPins, orderedSessionPins, withAssistantTitles } from './workspace-catalog.mjs';
import { acceptsGzip, encodeStaticAssets } from './static-encoding.mjs';
import { Favorites } from './favorites.mjs';
import { validAbsolutePreviewPath, validRelativePreviewPath } from './file-preview.mjs';

const run = promisify(execFile);
const browserModules = ['antigravity-models.js', 'cli-interactions.js', 'history-replay.js', 'agent-subtitle.js', 'refresh.js', 'changelog.js', 'chat-math.js', 'access-settings.js', 'action-menu.js', 'agent-list-item.js', 'agent-sections.js', 'agent-roles.js', 'appearance.js', 'branding-settings.js', 'browser-sign-in.js', 'chat-question.js', 'chat-qr.js', 'chat-queue.js', 'chat-quote.js', 'chat-session.js', 'chat-speed.js', 'chat-state.js', 'composer-focus.js', 'composer-images.js',
  'code-block.js', 'codex-dialog-match.js', 'confirmation-board.js', 'connection.js', 'creation-progress.js', 'direction-chats.js', 'direction-forest.js', 'direction-defaults.js', 'direction-defaults-editor.js', 'direction-modeldial.js', 'dispatch-form.js', 'dom.js', 'executor-views.js', 'favorite-url.js', 'favorites.js', 'file-preview.js', 'image-viewer.js',
  'kanban-board.js', 'launch-fields.js', 'link-actions.js', 'link-panel.js', 'link-policy.js', 'link-preview.js', 'link-tabs.js', 'menu-order.js', 'mermaid-preview.js', 'message-filter.js', 'message-fold.js', 'message-tools.js',
  'machine-cli-defaults.js', 'dispatch-models.js', 'new-agent-form.js', 'notifications.js', 'passkey-auth.js', 'picker.js', 'pin-order.js', 'pinned-list.js', 'push-route.js', 'push-settings.js', 'qr-matrix.js', 'reader-preview.js', 'record-list-item.js', 'scrollable.js', 'settings-dialog.js', 'shortcuts.js',
  'state-filters.js', 'subdirection-form.js', 'task-list.js', 'terminal-keys.js', 'terminal-links.js', 'terminal-viewport.js', 'terminal-selection.js', 'terminal-zoom.js', 'terminal.js', 'tooltips.js', 'usage-settings.js', 'workspace-changes.js', 'workspace-detail.js', 'workspace-layout.js', 'workspace-route.js', 'workspace-search.js'];
const mathFonts = (await readdir(new URL('node_modules/katex/dist/fonts/', import.meta.url))).filter((name) => name.endsWith('.woff2')).sort();
const browserSignIn = '/browser-sign-in';
const diagramRenderer = '/mermaid-renderer.html';
const diagramScript = '/mermaid-renderer.js';
const diagramLibrary = '/vendor/mermaid.js';
const diagramAssets = new Set([diagramRenderer, diagramScript, diagramLibrary]);
const shellEntries = new Map([['/', '/app.js'], [browserSignIn, '/browser-sign-in.js']]);
const shellStartupSource = (await readFile(new URL('public/shell-startup.js', import.meta.url), 'utf8')).trim();
const startupScript = (recovery) => '(' + shellStartupSource + ')(' + (recovery ? JSON.stringify(recovery) : '') + ');';
const shellStartup = startupScript();
const integrity = (data) => 'sha256-' + createHash('sha256').update(data).digest('base64');
const shellStartupPolicy = " '" + integrity(shellStartup) + "'";
const loopbackHosts = ['localhost', '127.0.0.1'];
const catalogMutations = new Set([
  'acknowledge-done', 'add-subdirection', 'answer-chat-question', 'close-target', 'create', 'create-session', 'exit-terminal-mode', 'interrupt', 'kanban-call', 'launch', 'order-agent-window', 'move-agent-folder', 'move-agent-with-handoff',
  'peer-handoff', 'pin', 'acp-decision', 'choose-picker', 'prompt', 'prompt-with-images', 'queue-prompt', 'steer-prompt', 'rename-agent', 'switch-agent-handoff', 'resolve-confirmation', 'sidebar-sort', 'slash-command', 'update-task-confirmation',
]);
const proxyHeader = /^(?:forwarded(?:-.+)?|via|proxy-.+|x-(?:forwarded(?:-.+)?|proxy-.+|original-.+|real-ip|client-ip|envoy-external-address)|cf-connecting-ip|true-client-ip)$/;

function htmlText(value) {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

const assets = new Map([
  ['/', ['public/index.html', 'text/html; charset=utf-8']],
  [browserSignIn, ['public/browser-sign-in.html', 'text/html; charset=utf-8']],
  ['/app.js', ['public/app.js', 'text/javascript; charset=utf-8']],
  ...browserModules.map((name) => ['/' + name, ['public/' + name, 'text/javascript; charset=utf-8']]),
  ['/reset.css', ['public/reset.css', 'text/css; charset=utf-8']],
  ['/style.css', ['public/style.css', 'text/css; charset=utf-8']],
  ['/manifest.webmanifest', ['public/manifest.webmanifest', 'application/manifest+json']],
  ['/sw.js', ['public/sw.js', 'text/javascript; charset=utf-8']],
  ['/icon-192.png', ['public/icon-192.png', 'image/png']],
  ['/icon-512.png', ['public/icon-512.png', 'image/png']],
  ['/providers/chatgpt.svg', ['public/providers/chatgpt.svg', 'image/svg+xml']],
  ['/providers/claude.svg', ['public/providers/claude.svg', 'image/svg+xml']],
  ['/providers/opencode.svg', ['public/providers/opencode.svg', 'image/svg+xml']],
  ['/providers/trae.png', ['public/providers/trae.png', 'image/png']],
  ['/providers/pi.svg', ['public/providers/pi.svg', 'image/svg+xml']],
  ['/providers/antigravity.svg', ['public/providers/antigravity.svg', 'image/svg+xml']],
  ['/providers/dsh.svg', ['public/providers/dsh.svg', 'image/svg+xml']],
  ['/vendor/passkeys.js', ['node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js', 'text/javascript; charset=utf-8']],
  ['/vendor/xterm.js', ['node_modules/@xterm/xterm/lib/xterm.js', 'text/javascript; charset=utf-8']],
  ['/vendor/xterm.css', ['node_modules/@xterm/xterm/css/xterm.css', 'text/css; charset=utf-8']],
  ['/vendor/fit.js', ['node_modules/@xterm/addon-fit/lib/addon-fit.js', 'text/javascript; charset=utf-8']],
  ['/vendor/terminal-unicode.js',
    ['node_modules/@xterm/addon-unicode-graphemes/lib/addon-unicode-graphemes.js', 'text/javascript; charset=utf-8']],
  ['/vendor/katex.js', ['node_modules/katex/dist/katex.min.js', 'text/javascript; charset=utf-8']],
  ['/vendor/katex.css', ['node_modules/katex/dist/katex.min.css', 'text/css; charset=utf-8']],
  ...mathFonts.map((name) => ['/vendor/fonts/' + name, ['node_modules/katex/dist/fonts/' + name, 'font/woff2']]),
  ['/vendor/markdown-it.js', ['node_modules/markdown-it/dist/browser/markdown-it.umd.min.js', 'text/javascript; charset=utf-8']],
  ['/vendor/readability.js', ['node_modules/@mozilla/readability/Readability.js', 'text/javascript; charset=utf-8']],
  ['/vendor/highlight.js', ['node_modules/@highlightjs/cdn-assets/highlight.min.js', 'text/javascript; charset=utf-8']],
  ['/vendor/panzoom.js', ['node_modules/@panzoom/panzoom/dist/panzoom.min.js', 'text/javascript; charset=utf-8']],
  ['/vendor/zxing.js', ['node_modules/@zxing/library/umd/index.min.js', 'text/javascript; charset=utf-8']],
  [diagramRenderer, ['public/mermaid-renderer.html', 'text/html; charset=utf-8']],
  [diagramScript, ['public/mermaid-renderer.js', 'text/javascript; charset=utf-8']],
  [diagramLibrary, ['node_modules/mermaid/dist/mermaid.min.js', 'text/javascript; charset=utf-8']],
]);

function security(res, scriptHash = '') {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  const mdnContent = 'https://raw.githubusercontent.com/mdn/content/main/files/ https://raw.githubusercontent.com/mdn/translated-content/main/files/';
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'" + scriptHash + "; style-src 'self' 'unsafe-inline'; "
    + "img-src 'self' data: https:; "
    + "connect-src 'self' https://api.github.com/repos/ https://docs.github.com/api/article/body " + mdnContent + "; "
    + "frame-src https: http:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
}

function json(res, result, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(result));
}

function taskNodes(task) {
  const assignments = [task.assignee].filter(Boolean);
  return new Set(assignments.length ? assignments.map(({ node }) => node ?? 'local') : ['local']);
}

async function body(req, limit = 64 * 1024) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
    throw new Failure(415, 'Use application/json.');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw new Failure(413, 'Request is too large.');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    return value;
  } catch {
    throw new Failure(400, 'Invalid JSON request.');
  }
}

async function cachedAssets(locale, palettes, app, sourceRevision) {
  const loaded = new Map();
  for (const [path, [file, type]] of assets) {
    const data = await readFile(new URL(file, import.meta.url));
    loaded.set(path, { data, type });
  }
  const { language, messages } = locale;
  const index = loaded.get('/');
  let document = renderDocument(index.data.toString(), locale);
  if (app.name) {
    const name = htmlText(app.name);
    document = document
      .replace('<title>Workbench Web</title>', '<title>' + name + '</title>')
      .replace('<h2 id="app-welcome-name">Workbench Web</h2>', '<h2 id="app-welcome-name">' + name + '</h2>')
      .replace('<span id="app-brand-name">Workbench Web</span>', '<span id="app-brand-name">' + name + '</span>');
  }
  index.data = Buffer.from(document
    .replaceAll('WORKBENCH_THEME_LIGHT', sidebarPalettes.light.paper)
    .replaceAll('WORKBENCH_THEME_DARK', sidebarPalettes.dark.paper));
  const signIn = loaded.get(browserSignIn);
  signIn.data = Buffer.from(renderDocument(signIn.data.toString(), locale));
  for (const path of shellEntries.keys()) {
    const page = loaded.get(path);
    page.data = Buffer.from(page.data.toString().replace('WORKBENCH_SHELL_STARTUP', () => shellStartup));
  }
  const reset = loaded.get('/reset.css');
  const normalize = await readFile(new URL('node_modules/modern-normalize/modern-normalize.css', import.meta.url));
  reset.data = Buffer.concat([normalize, Buffer.from('\n'), reset.data]);
  const styles = loaded.get('/style.css');
  styles.data = Buffer.from(styles.data.toString().replace('/* WORKBENCH_PALETTE */', () => paletteStyles(palettes)));
  const script = loaded.get('/app.js');
  script.data = Buffer.from(script.data.toString().replace('WORKBENCH_LOCALE', () => JSON.stringify({ language, messages }))
    .replace('WORKBENCH_SOURCE_REVISION', () => JSON.stringify(sourceRevision)));
  const worker = loaded.get('/sw.js');
  worker.data = Buffer.from(worker.data.toString()
    .replace('WORKBENCH_MATH_FONTS', () => JSON.stringify(mathFonts.map((name) => '/vendor/fonts/' + name)))
    .replace('WORKBENCH_BROWSER_MODULES', () => JSON.stringify(browserModules.map((name) => '/' + name)))
    .replace('WORKBENCH_PROVIDER_ASSETS', () => JSON.stringify([...loaded.keys()].filter((path) => path.startsWith('/providers/'))))
    .replace("'WORKBENCH_WORKSPACE_PATH'", () => JSON.stringify(workspacePathPattern.source)));
  const manifest = loaded.get('/manifest.webmanifest');
  // Keep the installed shell on the platform theme until the document supplies its palette.
  const manifestData = {
    ...JSON.parse(manifest.data.toString()), lang: language, description: messages.description,
  };
  if (app.name) {
    manifestData.id = app.id;
    manifestData.name = app.name;
    manifestData.short_name = app.name.length > 24 ? app.name.slice(0, 23).trimEnd() + '…' : app.name;
  }
  if (app.color) {
    const revision = app.color.slice(1).toLowerCase();
    manifestData.icons = manifestData.icons.map((icon) => ({
      ...icon, src: new URL(icon.src, 'http://workbench.invalid').pathname + '?brand=' + revision,
    }));
    loaded.set('/icon-192.png', { type: 'image/png', data: makeInstanceIcon(app.color, 192) });
    loaded.set('/icon-512.png', { type: 'image/png', data: makeInstanceIcon(app.color, 512) });
  }
  manifest.data = Buffer.from(JSON.stringify(manifestData));
  for (const [mode, { paper }] of Object.entries(sidebarPalettes)) {
    loaded.set('/manifest-' + mode + '.webmanifest', {
      type: manifest.type,
      data: Buffer.from(JSON.stringify({ ...manifestData,
        theme_color: paper,
        background_color: paper,
      })),
    });
  }
  const fingerprint = createHash('sha256');
  for (const { data } of loaded.values()) fingerprint.update(data);
  const version = fingerprint.digest('hex').slice(0, 16);
  for (const path of ['/', browserSignIn, '/app.js', '/sw.js', diagramRenderer, ...browserModules.map((name) => '/' + name)]) {
    const asset = loaded.get(path);
    asset.data = Buffer.from(asset.data.toString().replaceAll('WORKBENCH_CACHE_VERSION', version));
  }
  for (const [path, entry] of shellEntries) {
    const page = loaded.get(path);
    const script = loaded.get(entry);
    page.data = Buffer.from(page.data.toString().replace('WORKBENCH_ENTRY_INTEGRITY', integrity(script.data)));
    script.startupRecovery = Buffer.from(startupScript({
      title: messages.shellLoadFailed, description: messages.shellTryAgain, retry: messages.shellRetry,
    }));
  }
  for (const asset of loaded.values()) asset.version = version;
  await encodeStaticAssets(loaded.values());
  return loaded;
}

function acceptsLoopback(req, origin, hosts, requireOrigin = false) {
  if (!hosts.size || req.socket.localAddress !== '127.0.0.1' || !req.socket.remoteAddress?.startsWith('127.')
      || (req.socket.encrypted ? 'https:' : 'http:') !== origin.protocol || !/^\/(?![/\\])/.test(req.url)
      || Object.keys(req.headers).some((name) => proxyHeader.test(name))) return false;
  const { host, origin: requestOrigin, 'sec-fetch-site': site } = req.headersDistinct;
  const authority = host?.[0].toLowerCase();
  if (host?.length !== 1 || !hosts.has(authority)
      || (site && (site.length !== 1 || !['same-origin', 'none'].includes(site[0])))) return false;
  if (!requestOrigin) return !requireOrigin && req.method === 'GET';
  return requestOrigin.length === 1 && requestOrigin[0] === origin.protocol + '//' + authority;
}

export async function startServer({ local, localName, store, listen, origin, cert, key, fabric = [], terminalTheme,
  appName, appId = '/', iconColor, appProfile,
  pushRequest, loopbackAuth = true, trustedProxy = false, sharedTasks = false, executorAutoClose = true, changeHistory }) {
  const url = parseOrigin(origin);
  const isLoopbackOrigin = loopbackHosts.includes(url.hostname);
  if (trustedProxy && (isLoopbackOrigin || url.protocol !== 'https:')) {
    throw new Failure(400, 'Trusted proxy mode requires a dedicated HTTPS origin.');
  }
  const directHosts = new Set(loopbackAuth && isLoopbackOrigin
    ? loopbackHosts.map((name) => name + (url.port ? ':' + url.port : '')) : []);
  const passkeyHost = !isIP(url.hostname) && /^[A-Za-z0-9][A-Za-z0-9.-]+$/.test(url.hostname);
  if (!passkeyHost && (!loopbackAuth || !isLoopbackOrigin)) throw new Failure(400, 'Use a DNS name for WebAuthn.');
  const binding = /^(?:127\.0\.0\.1|localhost):(\d+)$/.exec(listen);
  const port = Number(binding?.[1]);
  if (!binding || port > 65535) {
    throw new Failure(400, 'Use --listen 127.0.0.1:PORT or localhost:PORT.');
  }
  if (Boolean(cert) !== Boolean(key)) {
    throw new Failure(400, 'Provide both TLS files or neither.');
  }
  if (appName !== undefined && (typeof appName !== 'string' || !appName.trim() || appName.length > 60)) {
    throw new Failure(400, 'Use a PWA name between 1 and 60 characters.');
  }
  if (typeof appId !== 'string' || !appId.startsWith('/') || appId.startsWith('//') || appId.includes('..') || /[?#\\]/.test(appId)) {
    throw new Failure(400, 'Use a PWA ID path such as /personal-workbench.');
  }
  if (iconColor !== undefined && !/^#[0-9a-fA-F]{6}$/.test(iconColor)) throw new Failure(400, 'Use a six-digit hex icon color.');

  const changelog = changeHistory || await createChangelog();
  const locale = await loadLocale();
  const appTheme = await terminalPalettes(terminalTheme);
  const brandPath = join(store.directory, 'app-branding.json');
  const defaultColor = iconColor?.toUpperCase() || profiles.blue.color;
  const defaultProfile = appProfile || Object.keys(profiles).find((key) => profiles[key].color === defaultColor) || 'custom';
  const savedBrand = readJson(brandPath);
  let branding = {
    name: typeof savedBrand?.name === 'string' && savedBrand.name.trim() && savedBrand.name.length <= 60
      ? savedBrand.name.trim() : appName?.trim() || 'Workbench Web',
    profile: typeof savedBrand?.profile === 'string' && (savedBrand.profile === 'custom' || Object.hasOwn(profiles, savedBrand.profile))
      ? savedBrand.profile : defaultProfile,
    color: typeof savedBrand?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(savedBrand.color)
      ? savedBrand.color.toUpperCase() : defaultColor,
  };
  if (branding.profile !== 'custom' && profiles[branding.profile]?.color !== branding.color) {
    branding = { name: appName?.trim() || 'Workbench Web', profile: defaultProfile, color: defaultColor };
  }
  const hasSavedBrand = Boolean(savedBrand && typeof savedBrand.name === 'string');
  const brandEnabled = hasSavedBrand || appName !== undefined || appProfile !== undefined || iconColor !== undefined;
  const staticFiles = await cachedAssets(locale, appTheme, {
    name: brandEnabled ? branding.name : undefined, id: appId, color: branding.color,
  }, changelog.revision);
  async function applyBranding(next) {
    const updated = await cachedAssets(locale, appTheme, { name: next.name, id: appId, color: next.color }, changelog.revision);
    writeJson(brandPath, next);
    branding = next;
    for (const [path, file] of updated) staticFiles.set(path, file);
  }
  const auth = new Auth(store, url);
  const favorites = new Favorites(store.directory);
  const agentTopics = local.taskBoardDirectory && new AgentTopics(store.directory, local.taskBoardDirectory);
  const localSession = Symbol('loopback session');
  const limits = new IngressLimits();
  const audit = new AccessAudit(store.directory);
  const traffic = new RequestTraffic(audit);
  const auditEvents = new WeakMap();
  const localAccess = Object.freeze({ role: 'owner', nodes: null });

  function credentialId(session) { return auth.sessions.get(session)?.credentialId; }
  function actor(session) { return session === localSession ? 'loopback' : auditActor(credentialId(session)); }

  function access(session) {
    if (session === localSession) return localAccess;
    const grant = auth.authorization(session);
    if (!grant) throw new Failure(401, 'Sign in to Workbench.');
    return grant;
  }

  function pushOwner(id, grant) {
    return 'passkey:' + id + (grant.version === 'legacy' ? '' : ':' + hash(grant.version));
  }

  function canRead(grant, id) {
    return grant.role === 'owner' || grant.nodes.includes(id);
  }

  function grantNode(session, id, write = false) {
    const grant = access(session);
    if (typeof id !== 'string' || !canRead(grant, id) || (write && grant.role === 'viewer')) {
      throw new Failure(403, 'This passkey does not allow that operation.');
    }
    return id;
  }

  async function requestNode(req, session, id, method, args, write = false) {
    const entry = auditEvents.get(req);
    if (entry) entry.node = id;
    const machine = node(grantNode(session, id, write));
    try {
      const result = await machine.request(method, args);
      if (write && method === 'close-target' && catalogNode(id) === machine) catalogs.confirmClose(id, args);
      grantNode(session, id, write);
      return result;
    } finally {
      if (write && catalogMutations.has(method) && catalogNode(id) === machine) catalogs.invalidate(id);
    }
  }

  async function savePinOrder(req, session, pinScope, { node: id, source, target, before }, pin) {
    const entry = auditEvents.get(req);
    const scopeName = pinScope === 'agent' ? 'Agent' : 'Session';
    if (entry) entry.node = id;
    const machine = node(grantNode(session, id, true));
    const catalog = await machine.request('catalog', { hidden: [], fresh: true });
    grantNode(session, id, true);
    if (catalog.snapshotAvailable === false || catalog.catalogStale) throw new Failure(503, 'The node snapshot is unavailable.');
    const shared = pinScope === 'agent' && typeof catalog.sharedPinOrder === 'boolean';
    // Gateway-owned orders must stay synchronous from this read through the write.
    // Native orders are moved relative to the latest order under Core's file lock.
    const savedOrder = store.pinnedOrders(pinScope)[id];
    const current = shared ? await catalogs.agentPins(machine, catalog, savedOrder)
      : (pinScope === 'session' ? orderedSessionPins : orderedAgentPins)(catalog, savedOrder);
    if (pin) {
      const card = current.find((item) => pinScope === 'session' ? item.id === pin.target
        : item.pane?.window === pin.target && item.pane?.key === pin.pane);
      source = card?.pinOrderKey;
      target = pin.relative ?? current.find((item) => item.pinOrderKey && item.pinOrderKey !== source)?.pinOrderKey;
      before = pin.relative ? pin.before : true;
      if (!target) return;
    }
    const active = current.flatMap(({ pinOrderKey }) => pinOrderKey ? [pinOrderKey] : []);
    if (!active.includes(source) || !active.includes(target)) {
      throw new Failure(409, `Pinned ${scopeName}s changed. Refresh and try again.`);
    }
    grantNode(session, id, true);
    if (catalogNode(id) !== machine) throw new Failure(503, 'The node is offline or has not been paired.');
    if (shared) {
      await machine.request('move-pinned-agent', { active, source, target, before });
    } else {
      const order = new Set(Array.isArray(savedOrder) ? savedOrder : []);
      for (const key of active) order.add(key);
      const updated = placePin([...order], { source, target, before }, (key) => key);
      store.writePinnedOrder(pinScope, id, updated);
      catalogs.reorderPins(id, pinScope, updated);
      return;
    }
    catalogs.invalidate(id);
  }

  async function resolveLaunchProfile(req, session, id, profile, target, legacyExecutor = false) {
    const explicit = nativeLaunchProfile(profile);
    if (target === 'executor' && explicit !== profile) {
      throw new Failure(400, 'The selected CLI is unavailable for new Executors. Choose an available CLI.');
    }
    if (target === 'executor') {
      const options = await requestNode(req, session, id, 'launch-options', { target: 'managed' }, true)
        .catch((error) => {
          if (!isUnsupportedNodeOperation(error)) throw error;
        });
      if (options?.executorLaunchProfile !== true) {
        throw new Failure(409, 'Update Workbench on the execution machine before creating an Executor.');
      }
      return explicit;
    }
    if (id === 'local' || (explicit !== undefined && !legacyExecutor)) return explicit;
    // An older connector may still use a bridge for a launch without a profile.
    const options = await requestNode(req, session, id, 'launch-options', { target }, true)
      .catch((error) => {
        if (!isUnsupportedNodeOperation(error)) throw error;
      });
    const native = legacyLaunchFallback(options, target);
    if (!native) return explicit;
    if (legacyExecutor) {
      // The legacy spawn operation ignores profiles.
      throw new Failure(409, 'Update Workbench on this machine before creating an Executor.');
    }
    return native;
  }

  async function historyArchive(session, id, { agent, thread, terminatedAt, task = null }) {
    if (task !== null) {
      grantNode(session, id);
      if (!/^[1-9]\d*$/.test(task) || !Number.isSafeInteger(Number(task))
          || !hasThread(thread) || agent !== thread || terminatedAt !== null) {
        throw new Failure(400, 'Invalid task history target.');
      }
      const { assignee: executor } = await readSharedTask(session, task);
      grantNode(session, id);
      const archived = executor?.thread === thread && (executor.node ?? 'local') === id
        && directionRoster?.taskExecutorHistory(id, executor);
      if (!archived?.kind) throw new Failure(404, 'Archived history is unavailable.');
      return { archivedKind: archived.kind, thread: archived.thread };
    }
    if (terminatedAt === null) return {};
    grantNode(session, id);
    const at = Number(terminatedAt);
    if (!Number.isSafeInteger(at) || at < 1 || !(hasThread(thread) || openCodeSessionId(thread)) || agent !== thread) {
      throw new Failure(400, 'Invalid archived history target.');
    }
    const archived = directionRoster?.terminated(id, agent, at)
      || directionRoster?.terminated(id, agent, at, await local.directionAssignments?.().catch(() => []) || []);
    if (!archived || archived.thread !== thread || (openCodeSessionId(thread) && archived.kind !== 'opencode')) {
      throw new Failure(404, 'Archived history is unavailable.');
    }
    return { archivedKind: archived.kind };
  }

  function requireOwner(session) {
    if (access(session).role !== 'owner') throw new Failure(403, 'An owner passkey is required.');
  }

  function limitAuth(client) {
    limits.consume('auth.client', client, 35);
    limits.consume('auth.total', '*', 600);
  }
  const push = new CompletionPush(store.directory, url, { request: pushRequest });
  const remote = new Map();
  const taskHandoffs = new SharedTasks(local, node, () => remote.keys(), store.directory);
  const tasks = sharedTasks ? taskHandoffs : null;
  const movingAgents = new Map();
  const directionRoster = tasks ? new DirectionRoster(store.directory) : null;
  const closingTargets = new Set();
  const closingDirections = new Map();
  const startingHostedExecutors = new Set();
  const legacyCompletionPeers = new WeakSet();
  const leases = new Map();
  function inputConflict(holder) {
    if (holder.chatOperation) {
      return new Failure(409, 'Another chat operation is still running. Wait for it to finish, then retry.', 'chat_operation_busy');
    }
    if (holder.handoff || holder.socket.readyState !== WebSocket.OPEN) {
      return new Failure(409, 'Terminal input is still finishing. Wait a moment, then retry.', 'terminal_input_finishing');
    }
    return new Failure(409, 'A terminal has input control. Release it in that terminal, then retry.', 'terminal_input_busy');
  }
  const browserSockets = new Set();
  const executorClose = directionRoster && local.executorCloseCandidates && new ExecutorAutoClose(store.directory, {
    local, roster: directionRoster, enabled: executorAutoClose === true,
    reserve(pane) {
      const key = 'local/' + pane;
      if (closingTargets.has(key) || movingAgents.has(key)) {
        throw new Failure(409, 'Another operation owns this Executor pane.');
      }
      closingTargets.add(key);
      return () => closingTargets.delete(key);
    },
    viewed(pane) {
      const key = 'local:' + pane;
      if (leases.get(key)?.chatOperation) return 'busy';
      return leases.has(key) || [...browserSockets].some(({ viewedPane }) => viewedPane === key);
    },
    changed(target) {
      catalogs.confirmClose('local', target);
      catalogs.invalidate('local');
    },
    nodeOnline: (id) => Boolean(catalogNode(id)),
  });
  function terminalControl(lease) {
    const holder = leases.get(lease);
    if (!holder) return null;
    return holder.handoff || holder.socket?.readyState !== WebSocket.OPEN ? 'busy' : holder.controlId;
  }

  function notifyTerminalControl(lease, revoked) {
    const holder = leases.get(lease);
    const control = terminalControl(lease);
    for (const viewer of browserSockets) {
      if (viewer === holder) continue;
      if (viewer === revoked) viewer.revoke(control);
      else if (viewer.lease === lease) viewer.controlChanged(control);
    }
  }
  const peers = new WebSocketServer({ noServer: true, maxPayload: nodeReplyLimit, perMessageDeflate: false });
  const browser = new WebSocketServer({ noServer: true, maxPayload: 48 * 1024, perMessageDeflate: false });
  const queries = new Queries();
  const catalogs = new WorkspaceCatalog({ inventory: workspaceNodes, lookup: catalogNode,
    pinnedOrders: (scope) => store.pinnedOrders(scope), assistantTitle: locale.messages.personalAssistant });

  const changes = new Changes(local.taskBoardDirectory, () => {
    local.queries?.invalidate('confirmations');
    catalogs.live.requestRefresh('local');
  }, local.stateKey);

  function errorMessage(error, fallback) {
    const message = error instanceof Failure ? error.message : fallback;
    // English messages also come from connectors running earlier versions.
    return Object.hasOwn(locale.errors, message) ? locale.errors[message] : message;
  }

  function fabricStatus() {
    if (fabric.length) void queries.read('fabric', '', async () => {
      const { stdout } = await run('machine-fabric', ['context'], { timeout: 3000, maxBuffer: 1_000_000 });
      return new Map((JSON.parse(stdout).result?.executors || []).map((item) => [item.executorId, item.health]));
    }).catch(() => {});
    return queries.peek('fabric', '') ?? new Map();
  }

  function catalogNode(id) {
    if (id === 'local') return local;
    const peer = remote.get(id);
    return peer?.socket.readyState === WebSocket.OPEN && peer.authorized() ? peer : null;
  }

  function node(id) {
    if (id === 'local') return local;
    const peer = remote.get(id);
    if (!peer) throw new Failure(503, 'The node is offline or has not been paired.');
    if (!peer.authorized()) {
      peer.socket.terminate();
      throw new Failure(503, 'The node is offline or has not been paired.');
    }
    return peer;
  }

  function authenticateNode(req) {
    const { 'x-workbench-node': ids, authorization, 'x-workbench-protocol': versions } = req.headersDistinct;
    const id = ids?.length === 1 && ids[0];
    const token = authorization?.length === 1 && authorization[0].match(/^Bearer (.+)$/)?.[1];
    const record = store.isPaired(id) && store.enrolled(id);
    if (!record || !sameSecret(record.digest, token) || versions?.length !== 1 || versions[0] !== nodeProtocol) {
      throw new Failure(401, 'Node authentication failed.');
    }
    return record;
  }

  function kanbanFilter(session, requested) {
    if (!tasks) {
      grantNode(session, 'local');
      return undefined;
    }
    if (requested === null && access(session).role === 'owner') return undefined;
    const id = grantNode(session, requested ?? 'local');
    if (id !== 'local' && !store.isPaired(id)) throw new Failure(403, 'This passkey does not allow that operation.');
    return id;
  }

  function taskReader(req) {
    // Older renderers have no lane for Cancelled. Gate the snapshot in Core
    // so it cannot change between the compatibility check and the read.
    return req.headers['x-workbench-task-states'] === '2' ? {} : { legacyTaskClient: true };
  }

  async function readKanban(req, session, query, filter) {
    const entry = auditEvents.get(req);
    if (entry) entry.node = filter ?? 'local';
    const result = await local.request('kanban', { ...query, ...taskReader(req), ...(filter && { node: filter }) });
    kanbanFilter(session, filter ?? null);
    const grant = access(session);
    if (!tasks || grant.role === 'owner') return result;
    return { ...result, tasks: result.tasks.filter((card) =>
      [...taskNodes(card)].some((node) => canReadPairedNode(grant, node))) };
  }

  function canReadPairedNode(grant, id) {
    return canRead(grant, id) && (id === 'local' || store.isPaired(id));
  }

  async function readSharedTask(session, id, reader) {
    const card = await local.request('kanban', { id, ...reader });
    const grant = access(session);
    if (grant.role !== 'owner' && ![...taskNodes(card)].some((node) => canReadPairedNode(grant, node))) {
      throw new Failure(403, 'This passkey does not allow that operation.');
    }
    return card;
  }

  function remoteTaskNodes(session, card) {
    const grant = access(session);
    const nodes = taskNodes(card);
    for (const event of card.history || []) {
      if (event.kind === 'executor-reassigned' && event.previousAssignee?.node) {
        nodes.add(event.previousAssignee.node);
      }
    }
    return [...nodes].filter((id) => id !== 'local' && canReadPairedNode(grant, id));
  }

  async function linkedConfirmations(req, session, nodes, task) {
    return Promise.allSettled(nodes.map(async (id) => {
      const result = await requestNode(req, session, id, 'kanban-call', { mode: 'confirmations', task });
      const items = result?.items;
      if (!Array.isArray(items)) throw new Failure(502, 'Could not read or update confirmations.');
      return items.filter((item) => item?.taskId === task && hasThread(item.id))
        .map((item) => ({ ...item, node: id }));
    }));
  }

  function withTaskRelations(session, card) {
    if (!Array.isArray(card.relatedTasks)) return card;
    const grant = access(session);
    const relatedTasks = card.relatedTasks.flatMap(({ id, title, state, nodes, executionNode, missing }) => {
      if (grant.role !== 'owner' && !nodes?.some((node) => canReadPairedNode(grant, node))) return [];
      const offline = executionNode && executionNode !== 'local'
        && canReadPairedNode(grant, executionNode) && !catalogNode(executionNode);
      return [missing ? { id, missing: true } : { id, title, state, ...(offline && { offline: true }) }];
    });
    return { ...card, relatedTasks };
  }

  async function taskDetail(req, session, id) {
    const reader = taskReader(req);
    if (!tasks) return withTaskRelations(session, await requestNode(req, session, 'local', 'kanban', { id, ...reader }));
    const { confirmations, confirmationSkip, ...card } = await readSharedTask(session, id, reader);
    const replies = await linkedConfirmations(req, session, remoteTaskNodes(session, card), Number(id));
    const items = replies.flatMap((reply) => reply.status === 'fulfilled' ? reply.value : []);
    const localAccess = canRead(access(session), 'local');
    if (items.length) {
      const linked = [...(localAccess ? confirmations ?? [] : []), ...items]
        .sort((left, right) => Number(right.createdAt ?? 0) - Number(left.createdAt ?? 0));
      return withTaskRelations(session, { ...card, confirmations: linked, confirmationSkip: true });
    }
    return withTaskRelations(session, localAccess ? { ...card, confirmations, confirmationSkip } : card);
  }

  async function answerTaskConfirmation(req, session, input) {
    const updateLocal = () => requestNode(req, session, 'local', 'update-task-confirmation', input, true);
    if (!tasks) return updateLocal();
    if (access(session).role === 'viewer') throw new Failure(403, 'This passkey does not allow that operation.');
    const action = taskConfirmationAction(input);
    const { task, id: confirmation } = input;
    const matchesId = ({ id }) => id?.toLowerCase() === confirmation.toLowerCase();
    const card = await readSharedTask(session, task);
    const localAccess = canRead(access(session), 'local');
    const remoteNodes = remoteTaskNodes(session, card);
    if (localAccess && (!remoteNodes.length || card.confirmations?.some(matchesId))) {
      return updateLocal();
    }
    const replies = await linkedConfirmations(req, session, remoteNodes, Number(task));
    const matches = replies.flatMap((reply) => reply.status === 'fulfilled' ? reply.value : []).filter(matchesId);
    access(session);
    if (matches.length > 1) throw new Failure(409, 'This confirmation is linked on multiple assigned nodes.');
    if (matches.length === 1) {
      const id = matches[0].node;
      const current = await readSharedTask(session, task);
      if (!remoteTaskNodes(session, current).includes(id)) throw new Failure(404, 'This confirmation is unavailable.');
      const updated = await requestNode(req, session, id, 'kanban-call', {
        mode: 'answer-confirmation', task: Number(task), id: confirmation,
        ...(action === 'resolve' && { message: input.message.trim() }),
        ...(action === 'skip' && { skip: true }),
      }, true);
      return { ...updated, node: id };
    }
    const unavailable = replies.find((reply) => reply.status === 'rejected');
    if (unavailable) throw unavailable.reason;
    throw new Failure(404, 'This confirmation is unavailable.');
  }

  function workspaceNodes() {
    const inventory = new Map(store.listNodes().map((record) => [record.id,
      { id: record.id, name: record.id, state: catalogNode(record.id) ? 'online' : record.connected ? 'offline' : 'pending' }]));
    for (const id of store.pendingNodes()) {
      if (!inventory.has(id)) inventory.set(id, { id, name: id, state: 'pending' });
    }
    const discovered = fabricStatus();
    for (const [id, executor] of fabric) {
      if (!inventory.has(id)) inventory.set(id, { id, name: id, state: 'pending', fabric: discovered.get(executor) || 'unknown' });
    }
    return [{ id: 'local', name: localName, state: 'online' }, ...inventory.values()];
  }

  function movesThroughDirection(move, node, owner) {
    if (!move.transfer) {
      return move.node === node && (move.source === owner.pane.session || move.direction === owner.direction);
    }
    return (move.transfer.ownerNode === node && move.transfer.ownerDirection === owner.direction)
      || (move.destinationNode === node && move.direction === owner.direction);
  }

  async function planDirectionClose(req, session, target, catalog, owner, assignments) {
    const related = owner.expert ? assignments.filter(({ ownerNode, ownerDirection }) =>
      ownerNode === target.node && ownerDirection === owner.direction) : [];
    const hosted = new Set(owner.expert ? directionRoster?.hostNodes(target.node, owner.direction) || [] : []);
    const peers = new Map([...hosted].map((id) => [id, true]));
    for (const { executorNode, terminatedAt } of related) {
      if (executorNode !== target.node) peers.set(executorNode, peers.get(executorNode) || !terminatedAt);
    }
    const snapshot = (id, records) => ({
      ...records, id, state: 'online', catalogObservedAt: Date.now(),
    });
    const nodes = [snapshot(target.node, catalog), ...await Promise.all([...peers].map(async ([id, needsLive]) => {
      grantNode(session, id, true);
      if (!needsLive && !catalogNode(id)) return { id, state: 'offline' };
      const records = await requestNode(req, session, id, 'catalog', { fresh: true }, true);
      if (!records.snapshotAvailable) throw new Failure(503, 'An Executor’s machine is unavailable. Try again when it is online.');
      if (hosted.has(id)) {
        const observed = new Set(records.agents.filter((agent) => !agent.exited && !agent.stale).map((agent) => agent.pane?.key));
        const launching = (records.sessions || []).some((entry) => (entry.windows || []).some((window) =>
          window.panes.some((pane) => pane.directionHostOwner === target.node && pane.direction === owner.direction
            && pane.directionSubowner && !observed.has(pane.key))));
        if (launching) throw new Failure(409, 'An Executor is starting. Try again.');
      }
      return snapshot(id, records);
    }))];
    const current = directionRoster?.apply(nodes, assignments) || nodes;
    const plan = directionClosePlan(current, assignments, target.node, owner);
    for (const member of [...plan.executors, ...plan.stopped]) grantNode(session, member.node, true);
    return plan;
  }

  async function closeReviewTasks(target, agent, plan) {
    const members = [{ node: target.node, agent }, ...(plan?.executors || [])];
    if (!members.some(({ node, agent }) => (tasks || node === 'local') && (agent.direction || agent.thread))) return [];
    try { return await readTaskCards(local); }
    catch { /* The confirmation names an unavailable task board explicitly. */ }
  }

  async function readAgentTasks(req, session, query) {
    const id = query.get('node') || 'local';
    grantNode(session, id);
    const agent = query.get('agent');
    const pane = query.get('pane');
    const thread = query.get('thread') || null;
    if (!/^agent-[0-9a-f]{24}$/.test(agent || '') || !/^\d+(?:\.\d+){3}$/.test(pane || '')
        || (thread && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(thread))) throw new Failure(400, 'Invalid Agent task target.');
    if (!tasks && id !== 'local') return { tasks: [] };
    const catalog = await requestNode(req, session, id, 'catalog', {});
    const [record] = agentsClosedBy(catalog, { scope: 'agent', agent, pane });
    if (!record || !catalog.snapshotAvailable || (record.thread || null) !== thread) {
      throw new Failure(409, 'The active Agent changed. Reopen the conversation.');
    }
    const cards = await readTaskCards(local);
    grantNode(session, id);
    return { tasks: unfinishedAgentTasks(cards, id, record) };
  }

  async function closeWorkspaceTarget(req, session, input) {
    const { previewDirection, directionConfirmation, inactiveOnly, previewAgent, agentConfirmation, executorDisposition,
      draftReview, draftsChecked, forceConfirmation, forceCloseHeld, forceCloseUnknown, ...target } = input;
    // Only the gateway may construct a node-side close exemption.
    if ('heldClose' in target || 'unknownQueueClose' in target
        || (forceCloseUnknown !== undefined && (forceCloseUnknown !== true || !agentConfirmation || forceCloseHeld))
        || (forceCloseHeld !== undefined && (forceCloseHeld !== true || !agentConfirmation))) {
      throw new Failure(400, 'Invalid close request.');
    }
    if (forceCloseHeld || forceCloseUnknown) requireOwner(session);
    grantNode(session, target.node, true);
    const agentReview = previewAgent === true || agentConfirmation !== undefined;
    const readOnly = previewDirection === true || previewAgent === true;
    if (inactiveOnly !== undefined && (inactiveOnly !== true || target.scope !== 'agent' || previewDirection || directionConfirmation || agentReview)) {
      throw new Failure(400, 'Invalid close request.');
    }
    if ((draftReview !== undefined || draftsChecked !== undefined) && inactiveOnly !== true) {
      throw new Failure(400, 'A draft review must use protected Executor close.');
    }
    if (forceConfirmation !== undefined && (inactiveOnly !== true || target.node !== 'local' || !hasThread(forceConfirmation))) {
      throw new Failure(400, 'Force quit requires a confirmed protected Executor close.');
    }
    if ((previewAgent !== undefined || agentConfirmation !== undefined || executorDisposition !== undefined)
        && (target.scope !== 'agent' || previewDirection !== undefined || directionConfirmation !== undefined
          || (previewAgent !== undefined && (previewAgent !== true || agentConfirmation !== undefined))
          || (agentConfirmation !== undefined && (typeof agentConfirmation !== 'string' || !/^[0-9a-f]{64}$/.test(agentConfirmation)))
          || (executorDisposition !== undefined && (!agentConfirmation || !executorDispositions.includes(executorDisposition))))) {
      throw new Failure(400, 'Invalid close request.');
    }
    if (!directionRoster && !previewDirection && !directionConfirmation && !inactiveOnly && !agentReview) {
      return requestNode(req, session, target.node, 'close-target', target, true);
    }
    if (!['agent', 'pane', 'window', 'session'].includes(target.scope) || typeof target.pane !== 'string'
        || (previewDirection !== undefined && previewDirection !== true)
        || (directionConfirmation !== undefined && (typeof directionConfirmation !== 'string'
          || !/^[0-9a-f]{64}$/.test(directionConfirmation)))) {
      throw new Failure(400, 'Invalid close request.');
    }
    if (inactiveOnly) {
      requireOwner(session);
      if (!executorClose) throw new Failure(503, 'Protected Executor close is unavailable on this gateway.');
      const catalog = await requestNode(req, session, target.node, 'catalog', { fresh: true }, true);
      requireOwner(session);
      return executorClose.manual({ ...target, forceConfirmation }, catalog, actor(session), () => requireOwner(session));
    }
    const key = target.node + '/' + target.pane;
    if (closingTargets.has(key)) throw new Failure(409, 'This target is already closing.');
    const reserved = [];
    function reserveClose(node, pane) {
      const member = node + '/' + pane;
      if (reserved.includes(member)) return;
      if (closingTargets.has(member) || movingAgents.has(member)) {
        throw new Failure(409, 'An Agent is already moving or closing. Try again.');
      }
      closingTargets.add(member);
      reserved.push(member);
    }
    if (!readOnly) reserveClose(target.node, target.pane);
    try {
      const catalog = await requestNode(req, session, target.node, 'catalog', { fresh: true }, true);
      const agents = agentsClosedBy(catalog, target);
      const owner = directionCloseRoot(agents, target.scope);
      if (owner?.expert && startingHostedExecutors.has(target.node + '/' + owner.direction)) {
        throw new Failure(409, 'An Executor is starting. Try again.');
      }
      if (agentReview && (!catalog.snapshotAvailable || agents.length !== 1 || agents[0].canClose === false)) {
        throw new Failure(409, 'The close target changed. Refresh the list and try again.');
      }
      if (!readOnly) {
        for (const agent of agents) reserveClose(target.node, agent.pane.key);
        if (owner) {
          if ([...movingAgents.values()].some((move) => movesThroughDirection(move, target.node, owner))) {
            throw new Failure(409, 'An Executor is moving. Try again.');
          }
          closingDirections.set(key, { node: target.node, owner });
        }
      }
      const group = target.scope === 'session' || target.scope === 'window';
      if (group && catalog.snapshotAvailable === false) {
        throw new Failure(503, 'The Workbench snapshot is unavailable. Try again when it is ready.');
      }
      const assignments = directionRoster && (owner || group) ? await local.directionAssignments?.() || [] : [];
      if (group && hasTransferredExecutor(agents, assignments, target.node)) {
        throw new Failure(409, 'This tmux target hosts Executors assigned elsewhere. Close the direction from Agents.');
      }
      if (owner && target.scope === 'session') {
        const sessionGroup = catalog.sessions?.find(({ id }) => id === target.session);
        if (!sessionGroup?.canClose || (sessionGroup.closeKey || sessionGroup.pane?.key) !== target.pane) {
          throw new Failure(409, 'The close target changed. Refresh the list and try again.');
        }
      }
      const plan = owner && await planDirectionClose(req, session, target, catalog, owner, assignments);
      if ((previewDirection || directionConfirmation) && !plan) {
        throw new Failure(409, 'The close target changed. Refresh the list and try again.');
      }
      if (previewDirection) return { executorCount: plan.executors.length, token: plan.token };
      const executors = plan?.executors || [];
      let toClose = executors;
      if (agentReview) {
        const cards = await closeReviewTasks(target, agents[0], plan);
        grantNode(session, target.node, true);
        for (const { node } of executors) grantNode(session, node, true);
        const review = agentCloseReview(target.node, agents[0], plan, cards);
        const agent = agents[0];
        if ((previewAgent || forceCloseUnknown) && ['codex', 'traex'].includes(agent.kind)
            && agent.thread && agent.chatFeatures?.queue && agent.chat && !executors.length
            && !agent.backgroundTasks && ['idle', 'done'].includes(agent.state)) {
          let queue;
          try {
            queue = await requestNode(req, session, target.node, 'chat-queue', {
              agent: agent.id, thread: agent.thread, pane: agent.pane.key, closeReview: true,
            });
          } catch (error) {
            if (error.code !== 'message_queue_unavailable' || error.status !== 503) throw error;
            const token = createHash('sha256').update(JSON.stringify(
              [review.token, 'unknown-queue', agent.kind, agent.thread])).digest('hex');
            if (previewAgent) return { ...review.summary, token, queueUnknown: true,
              canForce: access(session).role === 'owner' };
            if (forceCloseUnknown && agentConfirmation === token) {
              target.unknownQueueClose = { thread: agent.thread, kind: agent.kind };
              review.token = token;
            }
          }
          if (previewAgent && (queue?.thread !== agent.thread || !Array.isArray(queue.items))) {
            throw new Failure(409, 'Unable to verify the message queue. Review Close Agent again.');
          }
          if (previewAgent && queue.items.length) {
            return { ...review.summary, queueCount: queue.items.length, canForce: false,
              previews: queue.items.slice(0, 3).map(({ text, attachments }) => ({ text: (text || '').slice(0, 100), attachments })) };
          }
        }
        if (forceCloseUnknown && !target.unknownQueueClose) {
          throw new Failure(409, 'The message queue changed. Review Close Agent again.', 'close_queue_changed');
        }
        if (agent.kind === 'antigravity' && agent.thread && agent.chatFeatures?.queueFenced) {
          const queue = await requestNode(req, session, target.node, 'chat-queue', {
            agent: agent.id, thread: agent.thread, pane: agent.pane.key, closeReview: true,
          });
          if (queue.thread !== agent.thread || !Array.isArray(queue.items)) {
            throw new Failure(409, 'Unable to verify the message queue. Review Close Agent again.');
          }
          if (queue.items.length) {
            const canForce = access(session).role === 'owner' && !executors.length && !agent.stale
              && !agent.backgroundTasks && ['idle', 'done'].includes(agent.state)
              && /^[a-f0-9]{64}$/.test(queue.heldRevision || '');
            const token = createHash('sha256').update(JSON.stringify([review.token, agent.thread, queue.heldRevision])).digest('hex');
            if (previewAgent) return { ...review.summary, token, queueCount: queue.items.length,
              canForce, held: Boolean(queue.heldRevision), previews: queue.items.slice(0, 3).map(({ text, attachments }) =>
                ({ text: (text || '').slice(0, 100), attachments })) };
            if (!forceCloseHeld || !canForce || token !== agentConfirmation) {
              throw new Failure(409, 'The message queue changed. Review Close Agent again.', 'close_queue_changed');
            }
            target.heldClose = { thread: agent.thread, revision: queue.heldRevision };
            review.token = token;
          }
        }
        if (forceCloseHeld && !target.heldClose) {
          throw new Failure(409, 'The message queue changed. Review Close Agent again.', 'close_queue_changed');
        }
        if (previewAgent) return review.summary;
        if (agentConfirmation !== review.token || Boolean(executors.length) !== Boolean(executorDisposition)) {
          throw new Failure(409, 'The close details changed. Open Close again to review them.');
        }
        if (executorDisposition === 'keep-all') toClose = [];
        if (executorDisposition === 'close-done') toClose = review.completed;
      } else if ((directionConfirmation || executors.length) && directionConfirmation !== plan?.token) {
        throw new Failure(409, 'The direction changed. Open Close direction again to confirm its Executors.');
      }
      for (const { node, agent } of toClose) reserveClose(node, agent.pane.key);
      const alreadyCovered = new Set(agents.map(({ id }) => id));
      for (const { node, agent } of toClose) {
        if (node === target.node && alreadyCovered.has(agent.id)) continue;
        await requestNode(req, session, node, 'close-target',
          { node, scope: 'agent', agent: agent.id, pane: agent.pane.key }, true);
        directionRoster?.recordClose(node, [agent]);
      }
      const result = await requestNode(req, session, target.node, 'close-target', target, true);
      directionRoster?.recordClose(target.node, agents.length || target.scope !== 'agent' ? agents : [{ id: target.agent }]);
      for (const { node, agent } of plan?.stopped || []) directionRoster?.recordClose(node, [agent]);
      if (owner?.expert && toClose.length === executors.length) directionRoster?.clearHosts(target.node, owner.direction);
      return result;
    } finally {
      for (const member of reserved) closingTargets.delete(member);
      if (!readOnly) closingDirections.delete(key);
    }
  }

  async function directionExecutorDefaults(req, session, nodeId, direction, update) {
    if (!hasThread(direction)) throw new Failure(400, 'Choose a Workbench direction.');
    try {
      const { thread, executorDefaults } = await requestNode(req, session, nodeId,
        'kanban-call', { mode: 'dispatch-owner', direction }, true);
      if (!hasThread(thread) || !executorDefaults) {
        throw new Failure(409, 'Update Workbench on the Owner’s machine to use direction Executor defaults.');
      }
      if (update === undefined) return executorDefaults;
      return await requestNode(req, session, nodeId, 'direction-executor-defaults', { direction, thread, update }, true);
    } catch (error) {
      if (isUnsupportedNodeOperation(error) || /unknown variant|Unsupported peer task operation/i.test(error.message)) {
        throw new Failure(409, 'Update the Workbench Connector and Core on the Owner’s machine.');
      }
      throw error;
    }
  }

  async function machineDefaults(req, session, nodeId, write = false) {
    const options = await requestNode(req, session, nodeId, 'launch-options', { target: 'machine-defaults' }, write)
      .catch((error) => {
        if (!isUnsupportedNodeOperation(error)) throw error;
        return {};
      });
    if (options.machineCliDefaultsProtocol !== 1 || !options.machineCliDefaults) return { machineCliDefaults: null };
    return {
      machineCliDefaults: options.machineCliDefaults,
      providers: normalizeLaunchOptions(options).providers.filter(({ managed }) => managed),
    };
  }

  async function directionDefaultsOverview(req, session, nodeId, direction, role, tier, settings) {
    const options = await requestNode(req, session, nodeId, 'launch-options', { target: 'executor-defaults' }, true)
      .catch(() => null);
    const catalog = options?.agentTeamDispatch;
    const sceneCatalogAvailable = catalog?.version === 1 && Array.isArray(catalog.scenes);
    const scenes = new Map([['', { id: '' }]]);
    if (sceneCatalogAvailable) {
      for (const { id, label, label_en } of catalog.scenes.filter(Boolean)) {
        if (validDispatchScene(id) && typeof label === 'string') {
          const modelDial = catalog.modelDial?.scenes?.[id];
          const modelDialIssue = catalog.modelDial?.unavailable_scenes?.[id]?.code;
          scenes.set(id, { id, label, ...(typeof label_en === 'string' && { label_en }),
            ...(modelDialIssue === 'desktop_evidence_insufficient' && { modelDialIssue }),
            ...(Array.isArray(modelDial) && { modelDial, modelDialStale: catalog.modelDial.stale === true }) });
        }
      }
    }
    const defaults = settings.defaults;
    for (const scope of [defaults, ...Object.values(defaults?.roles || {})]) {
      for (const id of Object.keys(scope?.scenes || {})) {
        if (validDispatchScene(id) && !scenes.has(id)) scenes.set(id, { id, saved: true });
      }
    }
    const rows = [...scenes.values()];
    if (options?.directionExecutorDefaults === true) {
      for (let index = 0; index < rows.length; index += 6) {
        await Promise.all(rows.slice(index, index + 6).map(async (row) => {
          try {
            row.effective = await requestNode(req, session, nodeId, 'executor-selection', {
              direction, role, tier, scene: row.id || undefined, settings,
            }, true);
          } catch (error) {
            row.issue = isUnsupportedNodeOperation(error) ? 'unsupported' : error.message;
          }
        }));
      }
    }
    requireOwner(session);
    grantNode(session, nodeId, true);
    const familyCoverage = catalog?.modelDial?.families;
    const available = new Map(normalizeLaunchOptions(options).providers.filter(({ managed }) => managed)
      .map((provider) => [provider.id, provider]));
    const executorProviders = Array.isArray(catalog?.clis) ? catalog.clis.map((id) =>
      ({ id, available: available.has(id), ...(available.get(id) || {}) })) : undefined;
    return { ...settings, scenes: rows, sceneCatalogAvailable,
      ...(executorProviders && { executorProviders }),
      ...(familyCoverage && { modelDialFamilies: familyCoverage, modelDialStale: catalog.modelDial.stale === true }) };
  }

  async function addWorkspaceSubdirection(req, session, input) {
    const { node: host, owner, name, message, requestId, dispatchTier, scene } = input;
    if (input.hostOwner !== undefined || input.executorDefaults !== undefined) throw new Failure(400, 'Choose a Workbench direction.');
    if (owner === undefined) {
      const profile = await resolveLaunchProfile(req, session, host, input.profile, 'executor');
      return requestNode(req, session, host, 'add-subdirection',
        profile === undefined ? input : { ...input, profile }, true);
    }
    const hosted = host !== owner?.node;
    if (!owner || !hasThread(owner.direction) || (hosted && (!directionRoster || !hasThread(requestId)))
        || !/^\$\d+$/.test(owner.session || '') || typeof owner.agent !== 'string' || typeof owner.pane !== 'string') {
      throw new Failure(400, 'Choose a Workbench direction.');
    }
    grantNode(session, host, true);
    grantNode(session, owner.node, true);
    const key = owner.node + '/' + owner.direction;
    if (startingHostedExecutors.has(key) || [...closingDirections.values()].some(({ node, owner: closing }) =>
      node === owner.node && closing.direction === owner.direction)) {
      throw new Failure(409, 'The direction is closing or another Executor is starting. Try again.');
    }
    startingHostedExecutors.add(key);
    try {
      const catalog = await requestNode(req, session, owner.node, 'catalog', { fresh: true }, true);
      const exact = catalog.snapshotAvailable && catalog.agents?.find((agent) => !agent.exited && !agent.stale
        && isDirectionOwner(agent) && agent.id === owner.agent && agent.direction === owner.direction
        && agent.pane?.key === owner.pane && agent.pane.session === owner.session);
      if (!exact) throw new Failure(409, 'The direction changed. Reopen it and try again.');
      if (!hosted) {
        const profile = await resolveLaunchProfile(req, session, host, input.profile, 'executor');
        return await requestNode(req, session, host, 'add-subdirection', {
          session: owner.session, direction: owner.direction, name, message, profile, requestId, dispatchTier, scene,
        }, true);
      }
      const destination = await requestNode(req, session, host, 'catalog', {}, true);
      if (destination.hostedSubdirectionCreation !== true || !destination.snapshotAvailable) {
        throw new Failure(503, 'This machine does not support adding subdirections yet.');
      }
      const [profile, executorDefaults, launchOptions] = await Promise.all([
        resolveLaunchProfile(req, session, host, input.profile, 'executor'),
        directionExecutorDefaults(req, session, owner.node, owner.direction),
        requestNode(req, session, host, 'launch-options', { target: 'managed' }, true),
      ]);
      if (launchOptions.directionExecutorDefaults !== true) {
        throw new Failure(409, 'Update Workbench on the execution machine before using direction Executor defaults.');
      }
      grantNode(session, owner.node, true);
      // Remember the host before dispatch so a lost launch reply cannot hide an Executor from Close direction.
      directionRoster.registerHost(owner.node, owner.direction, host);
      return await requestNode(req, session, host, 'add-subdirection', {
        hostOwner: owner.node, direction: owner.direction, name, message, profile, requestId, dispatchTier, scene, executorDefaults,
      }, true);
    } finally {
      startingHostedExecutors.delete(key);
    }
  }

  async function completionCatalogs(after, pending) {
    const results = await Promise.allSettled(['local', ...remote.keys()].map(async (id) => {
      const machine = node(id);
      if (!legacyCompletionPeers.has(machine)) {
        try {
          const events = await machine.request('completion-candidates', { after });
          if (!pending(id, events)) return null;
        } catch (error) {
          // Only older connectors need the combined catalog poll.
          if (id === 'local' || !isUnsupportedNodeOperation(error)) throw error;
          legacyCompletionPeers.add(machine);
        }
      }
      const catalog = await machine.request('catalog', { hidden: [] });
      return { id, machine, display: withAssistantTitles(catalog, locale.messages.personalAssistant) };
    }));
    const nodes = results.flatMap(({ status, value }) => {
      if (status !== 'fulfilled' || !value || catalogNode(value.id) !== value.machine) return [];
      return [{ ...value.display, id: value.id, state: 'online' }];
    });
    return { nodes };
  }

  function authorized(req, loopback, touch = req.method !== 'GET') {
    const session = auth.session(req, touch) || (loopback ? localSession : null);
    if (!session) throw new Failure(401, 'Sign in to Workbench.');
    access(session);
    const entry = auditEvents.get(req);
    if (entry) entry.actor = actor(session);
    return session;
  }

  async function handle(req, res) {
    const request = new URL(req.url, url);
    const path = request.pathname;
    const method = req.method;
    const assetPath = workspacePathPattern.test(path) ? '/' : path;
    security(res, method === 'GET' && shellEntries.has(assetPath) ? shellStartupPolicy : '');
    if (method === 'GET' && path === '/healthz') return json(res, { ok: true });
    const event = auditRoute(path, method);
    const staticAsset = method === 'GET' && staticFiles.has(assetPath);
    const policy = browserRequestPolicy(path, method, staticAsset);
    res.once('finish', () => traffic.observe(policy.route, res.statusCode));
    const entry = event && { event };
    if (event) {
      auditEvents.set(req, entry);
      res.once('finish', () => audit.record({ ...entry, status: res.statusCode }));
    }
    const client = clientAddress(req, url, trustedProxy);
    if (entry) entry.client = client;
    limits.consume('http.client.' + policy.bucket, client, policy.client);
    if (staticAsset) {
      const file = staticFiles.get(assetPath);
      const requestedVersion = request.searchParams.get('v');
      const versionedCode = /^(?:text\/javascript|text\/css);/.test(file.type) && !diagramAssets.has(assetPath);
      const stale = versionedCode && /^[a-f0-9]{16}$/.test(requestedVersion) && requestedVersion !== file.version;
      // A document from before startup recovery was introduced can still load this entry.
      const gzip = !stale && file.gzip && acceptsGzip(req.headers['accept-encoding']);
      const data = stale ? file.startupRecovery : gzip ? file.gzip : file.data;
      if (!data) throw new Failure(409, 'This Workbench asset belongs to another version.');
      if (file.gzip) res.setHeader('Vary', 'Accept-Encoding');
      if (gzip) res.setHeader('Content-Encoding', 'gzip');
      if (path === diagramRenderer) {
        // This frame has an opaque origin even when its URL is opened directly.
        res.removeHeader('X-Frame-Options');
        res.setHeader('Content-Security-Policy', "sandbox allow-scripts; default-src 'none'; script-src 'self'; "
          + "style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
      } else if (path === diagramScript || path === diagramLibrary) {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      }
      if (requestedVersion === file.version && browserModules.includes(assetPath.slice(1))) {
        res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      }
      if (path.startsWith('/manifest') || path === '/icon-192.png' || path === '/icon-512.png') {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      }
      res.writeHead(200, { 'content-type': file.type, 'content-length': data.length,
        'x-workbench-asset-version': file.version });
      return res.end(data);
    }

    if (path === '/node/enroll' && method === 'POST') {
      if (req.headers.origin) throw new Failure(403, 'Node pairing requires the connector.');
      limitAuth(client);
      return json(res, store.enroll((await body(req)).invite), 201);
    }
    if (path === '/node/rules' && method === 'GET') {
      const record = authenticateNode(req);
      limits.consume('rules.node', record.id, 30);
      const publication = publicationFor(store.directory, record);
      res.setHeader('cache-control', 'no-store');
      if (!publication) return res.writeHead(204).end();
      return json(res, publication);
    }
    if (path === '/node/tasks') {
      if (!tasks || method !== 'POST') throw new Failure(404, 'Page not found.');
      if (req.headersDistinct.origin) throw new Failure(403, 'Shared task requests require the connector.');
      limits.consume('node.tasks.client', client, 120);
      const record = authenticateNode(req);
      limits.consume('node.tasks.node', record.id, 120);
      limits.consume('node.tasks.total', '*', 600);
      const input = await body(req, taskRequestLimit);
      if (authenticateNode(req).digest !== record.digest) throw new Failure(401, 'Node authentication failed.');
      entry.actor = 'connector';
      entry.node = record.id;
      return json(res, { result: await tasks.run(input, record.id) });
    }
    const passkeyOnly = path === '/api/logout' || path === '/api/passkeys'
      || path.startsWith('/api/passkeys/') || path.startsWith('/api/auth/');
    const loopback = !passkeyOnly && acceptsLoopback(req, url, directHosts);
    if ((method === 'POST' || method === 'DELETE') && !loopback) auth.writeOrigin(req);
    if (path === '/api/session' && method === 'GET') {
      const session = auth.session(req, false);
      const grant = session && auth.authorization(session);
      return json(res, {
        authenticated: Boolean(grant) || loopback,
        ...(grant && { viewId: hash('workbench-ui:' + session).slice(0, 24) }),
        ...(!grant && loopback && { loopback: true }),
        ...(grant && grant.role !== 'owner' && { role: grant.role, nodes: grant.nodes }),
      });
    }
    if (path.startsWith('/api/auth/') && method === 'POST') {
      if (!passkeyHost) throw new Failure(400, 'Use a DNS name for WebAuthn.');
      limitAuth(client);
      if (path === '/api/auth/register/options') return json(res, await auth.registrationOptions(req, await body(req)));
      if (path === '/api/auth/register/finish') {
        const cookie = await auth.register(req, await body(req));
        if (cookie) res.setHeader('Set-Cookie', cookie);
        return json(res, {});
      }
      if (path === '/api/auth/browser/start') return json(res, { ticket: auth.issuePending('browser-sign-in') });
      if (path === '/api/auth/login/options') {
        const input = req.headers['content-length'] > 0 || req.headers['transfer-encoding'] ? await body(req) : {};
        return json(res, await auth.authenticationOptions(input.browserTicket));
      }
      if (path === '/api/auth/login/finish') {
        const input = await body(req);
        const cookie = await auth.login(input);
        if (entry) entry.actor = auditActor(input.response.id);
        res.setHeader('Set-Cookie', cookie);
        return json(res, {});
      }
    }

    if (!path.startsWith('/api/')) throw new Failure(404, 'Page not found.');
    const session = authorized(req, loopback);
    if (session !== localSession && policy.credential) {
      limits.consume('http.credential.' + policy.bucket, actor(session), policy.credential);
    }
    if (path === '/api/changes' && method === 'GET') {
      requireOwner(session);
      return changes.subscribe(res, () => requireOwner(session));
    }
    if (path === '/api/query-metrics' && method === 'GET') {
      requireOwner(session);
      return json(res, { ...queries.metrics(), ...catalogs.live.queries.metrics(), ...local.queries?.metrics(), ...agentTopics?.queries.metrics() });
    }
    const favoritePin = path === '/api/favorites/pin' && method === 'POST';
    if (favoritePin || (path === '/api/favorites' && ['GET', 'POST', 'DELETE'].includes(method))) {
      // Workbench owners share a workspace; restricted passkeys cannot read it.
      requireOwner(session);
      if (method === 'GET') return json(res, favorites.read());
      const input = await body(req, 24 * 1024);
      requireOwner(session);
      if (favoritePin) return json(res, favorites.setPinned(input?.ids, input?.pinned));
      if (method === 'POST') return json(res, favorites.add(input));
      return json(res, favorites.remove(input?.ids === undefined ? [input?.id] : input.ids));
    }
    if (path === '/api/changelog' && method === 'GET') {
      const previous = request.searchParams.get('from');
      if (!previous && request.searchParams.has('recent')) {
        return json(res, { revision: changelog.revision, changes: await changelog.recent?.() ?? null });
      }
      return json(res, { revision: changelog.revision, changes: previous && changelog.compare
        ? await changelog.compare(previous) : null });
    }
    if (path === '/api/branding' && method === 'GET') return json(res, { ...branding, appId });
    if (path === '/api/branding' && method === 'PUT') {
      requireOwner(session);
      const input = await body(req);
      if (Object.keys(input).some((key) => !['name', 'profile', 'color'].includes(key))) {
        throw new Failure(400, 'Only the app name and icon color can be changed here.');
      }
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (!name || name.length > 60) throw new Failure(400, 'Use an app name between 1 and 60 characters.');
      if (typeof input.profile !== 'string') throw new Failure(400, 'Choose an icon color profile.');
      const color = input.profile === 'custom' ? input.color : profiles[input.profile]?.color;
      if (typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color)) {
        throw new Failure(400, 'Choose a preset profile or a six-digit hex icon color.');
      }
      const next = { name, profile: input.profile, color: color.toUpperCase() };
      if (next.profile !== 'custom' && profiles[next.profile]?.color !== next.color) {
        throw new Failure(400, 'The selected profile and icon color do not match.');
      }
      await applyBranding(next);
      return json(res, { ...branding, appId });
    }
    if (path === '/api/android-doc' && method === 'GET') {
      const article = await readAndroidDoc(request.searchParams.get('path'));
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
      return res.end(article);
    }
    if (path === '/api/reader-source' && method === 'GET') {
      const page = await readReaderSource(request.searchParams.get('url'));
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(page);
    }
    if (path === '/api/github-markdown' && method === 'GET') {
      const source = githubMarkdownURL(request.searchParams.get('path'));
      if (!source) throw new Failure(400, 'Invalid Markdown preview path.');
      const markdown = await readPublicDocument(source, { mime: 'text/plain', limit: 512 * 1024 });
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(markdown);
    }
    if ((path === '/api/file-preview' || path === '/api/file-download') && method === 'POST') {
      const input = await body(req);
      const download = path === '/api/file-download';
      const relativePath = validRelativePreviewPath(input.path);
      if (!relativePath && !validAbsolutePreviewPath(input.path)) throw new Failure(400, 'Invalid file path.');
      const message = relativePath ? input.message : undefined;
      if (message !== undefined && (!Number.isSafeInteger(message) || message < 1)) throw new Failure(400, 'Invalid message.');
      const source = { agent: input.agent, thread: input.thread, pane: input.pane, path: input.path,
        ...(message !== undefined && { message }) };
      if (!download && input.resolveFavorite === true) {
        requireOwner(session);
        if (!relativePath || !hasThread(input.thread)
            || typeof input.agent !== 'string' || typeof input.pane !== 'string') {
          throw new Failure(400, 'Invalid file path.');
        }
        const file = await requestNode(req, session, input.node, 'favorite-file-resolve', source);
        requireOwner(session);
        return json(res, file);
      }
      const options = download ? { offset: input.offset ?? 0, version: input.version } : {
        ...(input.htmlImage !== undefined && { htmlImage: input.htmlImage }),
        ...(input.archiveEntry !== undefined && { archiveEntry: input.archiveEntry, archiveVersion: input.archiveVersion }),
      };
      if (input.favorite === true) {
        requireOwner(session);
        if (!validAbsolutePreviewPath(input.path)) throw new Failure(400, 'Invalid file path.');
        const file = await requestNode(req, session, input.node, download ? 'favorite-file-download' : 'favorite-file-preview',
          { path: input.path, ...options });
        requireOwner(session);
        return json(res, file);
      }
      const allowOutsideWorkspace = access(session).role === 'owner';
      const file = await requestNode(req, session, input.node, download ? 'file-download' : 'file-preview', {
        ...source,
        ...options,
        ...(allowOutsideWorkspace && { allowOutsideWorkspace }),
      });
      if (allowOutsideWorkspace) requireOwner(session);
      return json(res, file);
    }
    if (path === '/api/push' || path === '/api/logout') {
      const grant = access(session);
      const owner = session === localSession ? loopbackPushOwner : pushOwner(grant.credentialId, grant);
      if (path === '/api/push') {
        if (method === 'GET') return json(res, push.status(owner, request.searchParams.get('device')));
        if (method === 'POST') {
          const { device, subscription, includeSummary } = await body(req, 8192);
          if (session !== localSession && !auth.valid(session)) throw new Failure(401, 'Sign in to Workbench.');
          return json(res, includeSummary === undefined
            ? push.subscribe(owner, device, subscription) : push.setSummary(owner, device, includeSummary));
        }
        if (method === 'DELETE') {
          push.remove(owner, (await body(req, 8192)).device);
          return json(res, {});
        }
      } else if (method === 'POST' && (req.headers['content-length'] > 0 || req.headers['transfer-encoding'])) {
        push.remove(owner, (await body(req)).pushDevice);
      }
    }
    if (path === '/api/logout' && method === 'POST') {
      auth.endSession(session);
      res.setHeader('Set-Cookie', auth.cookieHeader('', true));
      for (const client of browserSockets) if (client.session === session) client.socket.close(4001, 'Signed out');
      return json(res, {});
    }
    if (path === '/api/passkeys' && method === 'GET') {
      requireOwner(session);
      return json(res, auth.passkeys(session));
    }
    if (path === '/api/passkeys' && method === 'DELETE') {
      const input = await body(req);
      requireOwner(session);
      auth.revoke(session, input.id);
      for (const client of browserSockets) {
        if (client.session !== localSession && !auth.valid(client.session)) client.socket.close(4001, 'Passkey revoked');
      }
      return json(res, {});
    }
    if (path === '/api/passkeys/invitations' && method === 'POST') {
      requireOwner(session);
      limitAuth(client);
      const input = req.headers['content-length'] > 0 || req.headers['transfer-encoding'] ? await body(req) : {};
      requireOwner(session);
      return json(res, auth.issuePasskeyInvitation(session, input.grant), 201);
    }
    if (path === '/api/passkeys/access' && method === 'POST') {
      const input = await body(req);
      requireOwner(session);
      auth.updateGrant(session, input.id, input.grant);
      for (const client of browserSockets) {
        if (client.session !== localSession && !auth.valid(client.session)) client.socket.close(4001, 'Passkey access changed');
      }
      return json(res, {});
    }
    if (path === '/api/direction-executor-defaults' && ['GET', 'POST'].includes(method)) {
      requireOwner(session);
      const input = method === 'POST' ? await body(req) : Object.fromEntries(request.searchParams);
      const { node: nodeId, direction, revision, defaults, role, tier } = input;
      if (method === 'POST' && (!Number.isSafeInteger(revision) || revision < 0
          || !Object.hasOwn(input, 'defaults') || (defaults !== null && (Array.isArray(defaults) || typeof defaults !== 'object')))) {
        throw new Failure(400, 'Choose a direction and supply its Executor defaults revision.');
      }
      const overview = method === 'GET' && (role !== undefined || tier !== undefined);
      if (overview && (!['executor', 'subdirection'].includes(role) || !['luna', 'terra', 'sol'].includes(tier))) {
        throw new Failure(400, 'Choose an Executor type and task tier.');
      }
      const settings = await directionExecutorDefaults(req, session, nodeId, direction,
        method === 'POST' ? { revision, defaults } : undefined);
      return json(res, overview ? await directionDefaultsOverview(req, session, nodeId, direction, role, tier, settings) : settings);
    }
    if (path === '/api/dispatch-models' && ['GET', 'POST'].includes(method)) {
      requireOwner(session);
      if (method === 'GET') {
        const nodeId = request.searchParams.get('node');
        const data = await requestNode(req, session, nodeId, 'launch-options', { target: 'dispatch-models' });
        if (!data?.matrix || !data.policy) throw new Failure(409, 'Update Workbench Core and Connector on this machine.');
        return json(res, data);
      }
      const { node: nodeId, revision, cli, tier, profile } = await body(req, 2048);
      if (!Number.isInteger(revision) || revision < 0 || revision > 0xffffffff
          || !['luna', 'terra', 'sol'].includes(tier)
          || !['codex', 'traex', 'antigravity', 'claude', 'opencode', 'pi', 'dsh'].includes(cli)
          || (profile !== null && (!profile || profile.cli !== cli || typeof profile.model !== 'string'
            || !profile.model || Object.entries(profile).some(([k, v]) =>
              !['cli', 'model', 'effort', 'speed'].includes(k) || typeof v !== 'string' || v.length > 128)))) {
        throw new Failure(400, 'Invalid dispatch model change.');
      }
      return json(res, await requestNode(req, session, nodeId, 'set-dispatch-model',
        { revision, cli, tier, profile }, true));
    }
    if (path === '/api/direction-cli-defaults' && ['GET', 'POST'].includes(method)) {
      requireOwner(session);
      if (method === 'GET') {
        return json(res, await machineDefaults(req, session, request.searchParams.get('node')));
      }
      const { node: nodeId, role, revision, cli, mode } = await body(req);
      if (!validMachineDefaultsUpdate({ role, revision, cli, mode })) throw new Failure(400, 'Invalid machine CLI default.');
      const options = await machineDefaults(req, session, nodeId, true);
      if (!options.machineCliDefaults) {
        throw new Failure(409, 'Update the Workbench Connector and Core on this machine.');
      }
      return json(res, await requestNode(req, session, nodeId, 'set-machine-cli-default', { role, revision, ...(role === 'permission' ? { mode } : role === 'cli-permission' ? { cli, mode } : { cli }) }, true));
    }
    if (path === '/api/peer-handoff' && method === 'POST') {
      requireOwner(session);
      const { node, agent, pane, thread, action, requestId, profile, expected } = await body(req, 2048);
      if (typeof node !== 'string' || typeof agent !== 'string' || !agent || agent.length > 200
          || typeof thread !== 'string' || !thread || typeof pane !== 'string' || !/^\d+(?:\.\d+){3}$/.test(pane)
          || !['prepare', 'cancel', 'retry'].includes(action) || !hasThread(requestId)
          || !['codex-machine', 'traex-machine', 'agy-machine', 'claude-machine'].includes(profile)
          || typeof expected !== 'string' || expected.length > 160 || (action !== 'prepare' && !expected)) {
        throw new Failure(400, 'Invalid handoff request.');
      }
      grantNode(session, node, true);
      if (action !== 'cancel' && leases.has(node + ':' + pane)) throw inputConflict(leases.get(node + ':' + pane));
      const result = await requestNode(req, session, node, 'peer-handoff',
        { agent, pane, thread, action, requestId, profile, expected }, true);
      catalogs.invalidate(node);
      return json(res, result);
    }
    if (path === '/api/agent-switch' && ['GET', 'POST'].includes(method)) {
      requireOwner(session);
      const commit = method === 'POST';
      const input = commit ? await body(req, 4096) : Object.fromEntries(request.searchParams);
      const { node: machine, agent, pane, provider, review, requestId, profileReview, model } = input;
      if (typeof machine !== 'string' || typeof agent !== 'string' || !agent || agent.length > 200
          || typeof pane !== 'string' || !/^\d+(?:\.\d+){3}$/.test(pane)
          || (commit && (!['codex', 'claude', 'traex', 'antigravity', 'opencode', 'pi', 'dsh'].includes(provider)
            || !hasThread(requestId) || !/^[0-9a-f]{64}$/.test(review || '')
            || (profileReview !== undefined && !/^[0-9a-f]{64}$/.test(profileReview || ''))
            || (model !== undefined && (provider !== 'codex' || typeof model !== 'string'
              || !/^[A-Za-z0-9_][A-Za-z0-9._/+:@-]{0,127}$/.test(model)))))) {
        throw new Failure(400, 'Choose an Agent and a coding CLI.');
      }
      grantNode(session, machine, true);
      const key = machine + '/' + pane;
      const lease = machine + ':' + pane;
      if (closingTargets.has(key) || movingAgents.has(key)) throw new Failure(409, 'The Agent is moving or closing.');
      if (commit && leases.has(lease)) throw inputConflict(leases.get(lease));
      if (commit) closingTargets.add(key);
      try {
        requireOwner(session);
        const result = await requestNode(req, session, machine, commit ? 'switch-agent-handoff' : 'agent-switch-options',
          { agent, pane, ...(commit && { provider, review, requestId, ...(profileReview && { profileReview }),
            ...(model && { model }) }) }, commit);
        requireOwner(session);
        if (result.paneId) catalogs.invalidate(machine);
        return json(res, result);
      } catch (error) {
        if (!isUnsupportedNodeOperation(error)) throw error;
        throw new Failure(409, 'Update Workbench on this agent’s machine to switch its coding CLI.', 'agent_switch_unsupported');
      } finally {
        if (commit) closingTargets.delete(key);
      }
    }
    if (path === '/api/agent-launch-options' && method === 'GET') {
      const target = request.searchParams.get('target');
      const options = await requestNode(req, session, request.searchParams.get('node'), 'launch-options',
        { target: ['agent', 'direction'].includes(target) ? target : 'managed' });
      const dispatchPolicy = target === 'executor' && options.dispatchRouting === true
        && (options.executorLaunchProfile === true ? options.dispatchPolicy
          : await local.kanbanCall({ mode: 'run', actor: { role: 'observer', title: 'Workbench administrator' },
            command: { command: 'dispatch-policy' } }));
      const direction = request.searchParams.get('direction');
      const ownerNode = request.searchParams.get('ownerNode');
      const executionNode = request.searchParams.get('node');
      const scene = request.searchParams.get('scene') || undefined;
      let selections;
      if (target === 'executor' && direction && options.directionExecutorDefaults === true) {
        const settings = await directionExecutorDefaults(req, session, ownerNode, direction);
        const tiers = ['luna', 'terra', 'sol'];
        if (!options.agentTeamDispatch && (settings.defaults || scene)) {
          selections = Object.fromEntries(tiers.map((tier) => [tier, {
            issue: 'Update Agent Team on the execution machine or explicitly choose a verified profile for this launch.',
          }]));
        }
        if (options.agentTeamDispatch) {
          selections = Object.fromEntries(await Promise.all(tiers.map(async (tier) => {
            try {
              return [tier, await requestNode(req, session, executionNode, 'executor-selection', {
                direction, role: 'subdirection', tier, scene, settings,
              })];
            } catch (error) {
              return [tier, { issue: error.message }];
            }
          })));
        }
      }
      return json(res, { ...normalizeLaunchOptions(options), ...(dispatchPolicy && { dispatchPolicy }),
        ...(selections && { selections }) });
    }
    if (path === '/api/agents/organization' && method === 'POST' && agentTopics) {
      requireOwner(session);
      return json(res, await agentTopics.save(await body(req),
        (id, args) => requestNode(req, session, id, 'move-agent-folder', args, true),
        (id, args) => requestNode(req, session, id, 'pin', args, true),
        (id, args) => requestNode(req, session, id, 'order-agent-window', args, true)));
    }
    if (path === '/api/workspace' && method === 'GET') {
      const progressive = req.headers['x-workbench-catalog'] === '1';
      const ready = directionRoster && Promise.all([
        local.directionAssignments?.().catch(() => []) ?? [],
        local.executorHandoffCapabilities?.() ?? {},
      ]);
      const result = await catalogs.read(request.searchParams.getAll('hide').slice(0, 4), () => {
        const grant = access(session);
        return (id) => canRead(grant, id);
      }, { observe: Boolean(directionRoster), progressive, ready,
        background: progressive });
      if (directionRoster) {
        const [assignments, handoff] = await ready;
        result.nodes = result.nodes.filter(({ id }) => canRead(access(session), id));
        result.nodes = directionRoster.apply(result.nodes, assignments).map(({ catalogObservedAt, ...machine }) => machine);
        const visible = new Set(result.nodes.map(({ id }) => id));
        result.sharedTasks = true;
        if (handoff.executorPlacements === true) result.executorPlacements = true;
        result.directionAssignments = assignments.filter(({ ownerNode, executorNode }) =>
          visible.has(ownerNode) && visible.has(executorNode)
          && canRead(access(session), ownerNode) && canRead(access(session), executorNode));
        const grant = access(session);
        const counts = directionRoster.endedDescendantCounts(assignments, (id) => visible.has(id) && canReadPairedNode(grant, id));
        for (const machine of result.nodes) {
          if (counts.has(machine.id)) machine.endedDirectionCounts = Object.fromEntries(counts.get(machine.id));
        }
      }
      executorClose?.workspace(result, req.headers['x-workbench-executor-views']);
      if (agentTopics && access(session).role === 'owner') {
        // Apply after permissions, roster bookkeeping and close checks. Never modify cached node records.
        result.nodes = await agentTopics.apply(result.nodes).catch(() => result.nodes);
      }
      res.setHeader('Vary', 'X-Workbench-Catalog, X-Workbench-Executor-Views');
      if (!progressive) return json(res, result);
      if (changes.available && access(session).role === 'owner') res.setHeader('X-Workbench-Changes', '1');
      const view = browserCatalog(result, req.headers['if-none-match']);
      res.setHeader('ETag', view.tag);
      if (view.pending) res.setHeader('X-Workbench-Catalog-Pending', '1');
      if (view.body === null) return res.writeHead(304).end();
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(view.body);
    }
    if (path === '/api/executor-auto-close' && method === 'GET') {
      requireOwner(session);
      if (!executorClose) throw new Failure(503, 'Protected Executor close is unavailable on this gateway.');
      return json(res, executorClose.status());
    }
    if (path === '/api/executor-close-review' && method === 'POST' && executorClose) {
      requireOwner(session);
      const target = await body(req);
      if (target.node !== 'local' || target.scope !== 'agent') throw new Failure(400, 'Choose a local Executor.');
      if (target.forceReview !== undefined && target.forceReview !== true) throw new Failure(400, 'Invalid Force quit review.');
      if (target.savedBrowserDraft !== undefined && (target.forceReview !== true || target.savedBrowserDraft !== true)) {
        throw new Failure(400, 'Invalid browser draft evidence.');
      }
      const catalog = await requestNode(req, session, target.node, 'catalog', { fresh: true }, true);
      requireOwner(session);
      const review = await executorClose.review(target, catalog, actor(session));
      requireOwner(session);
      return json(res, review);
    }
    if (path === '/api/executor-view' && method === 'POST' && executorClose) {
      const input = await body(req);
      grantNode(session, input.node);
      if (input.node !== 'local') throw new Failure(400, 'Choose a local Executor view.');
      return json(res, executorClose.view(input, actor(session), closingTargets.has('local/' + input.pane)));
    }
    if (path === '/api/direction-roster/dismiss' && method === 'POST' && directionRoster) {
      const { node: id, agent, terminatedAt, cascade } = await body(req);
      if (typeof agent !== 'string' || !agent || agent.length > 128 || !Number.isSafeInteger(terminatedAt) || terminatedAt <= 0
          || (cascade !== undefined && (!Number.isSafeInteger(cascade) || cascade < 1))) {
        throw new Failure(400, 'Invalid terminated Agent.');
      }
      grantNode(session, id, true);
      const assignments = await local.directionAssignments?.().catch(() => []) || [];
      grantNode(session, id, true);
      if (!directionRoster.dismiss(id, agent, terminatedAt, assignments, {
        cascade, authorize: (nodeId) => grantNode(session, nodeId, true),
      })) {
        throw new Failure(409, 'The terminated Agent record changed.');
      }
      return json(res, {});
    }
    if (path === '/api/direction-roster/dismiss-ended' && method === 'POST' && directionRoster) {
      const { node: id, agent, records } = await body(req);
      const batch = records !== undefined;
      if (batch ? agent !== undefined || !Array.isArray(records) || !records.length || records.length > 200
          || records.some((item) => typeof item?.id !== 'string' || !item.id || item.id.length > 128
            || !Number.isSafeInteger(item.at) || item.at <= 0)
          || new Set(records.map((item) => item.id)).size !== records.length
        : typeof agent !== 'string' || !agent || agent.length > 128) throw new Failure(400, 'Invalid Agent records.');
      grantNode(session, id, true);
      const mayWriteNode = (nodeId) => {
        try { grantNode(session, nodeId, true); }
        catch (error) {
          if (error instanceof Failure && error.status === 403) return false;
          throw error;
        }
        return nodeId === 'local' || store.isPaired(nodeId);
      };
      const readAssignments = async () => {
        try { return await local.directionAssignments?.() ?? []; }
        catch { throw new Failure(503, 'Could not verify direction ownership. Try again.'); }
      };
      const assignments = await readAssignments();
      grantNode(session, id, true);
      // Scope a flat batch to the exact records shown before confirmation.
      // A newer termination of the same thread is a different record.
      const resolve = (list) => batch ? records.map(({ id: thread, at }) => {
        const member = directionRoster.terminated(id, thread, at, list);
        return { node: id, id: thread, at, instance: member?.id, pinned: member?.rosterPin !== undefined };
      }) : directionRoster.endedDescendants(id, agent, list, mayWriteNode);
      const targets = resolve(assignments);
      if (!targets) throw new Failure(409, 'The Agent record changed. Refresh and try again.');
      if (!targets.length) return json(res, { dismissed: 0, skipped: 0 });

      const checks = new Map(await Promise.all([...new Set([id, ...targets.map(({ node }) => node)])].map(async (nodeId) => {
        const machine = catalogNode(nodeId);
        // An offline machine can still have a confirmed archived record.
        let catalog;
        try { catalog = await machine?.request('catalog', { fresh: true }); }
        catch { /* Leave this machine's records for retry. */ }
        return [nodeId, { machine, catalog }];
      })));
      const latestAssignments = await readAssignments();
      grantNode(session, id, true);
      const verified = (nodeId) => {
        const check = checks.get(nodeId);
        return check && mayWriteNode(nodeId) && check.machine === catalogNode(nodeId)
          && (!check.machine || check.catalog?.snapshotAvailable);
      };
      if (batch && (!checks.get(id)?.catalog?.snapshotAvailable || checks.get(id).catalog.catalogStale)) {
        return json(res, { dismissed: 0, skipped: targets.length });
      }
      if (!verified(id)) throw new Failure(503, 'Could not verify the Agent record. Try again.');
      directionRoster.apply([...checks].flatMap(([nodeId, { catalog }]) => {
        if (!catalog || !verified(nodeId)) return [];
        catalogs.invalidate(nodeId);
        // A single lookup during this action must not infer an exit from absence.
        return [{ ...catalog, id: nodeId, state: 'online' }];
      }), latestAssignments);
      const current = resolve(latestAssignments);
      if (!current) throw new Failure(409, 'The Agent record changed. Refresh and try again.');
      // Exclude targets that lost access from both the write and the result counts.
      const permitted = targets.filter(({ node }) => mayWriteNode(node));
      return json(res, directionRoster.dismissEndedDescendants(permitted, current, latestAssignments, (target) => {
        if (!verified(target.node)) return false;
        if (batch && (!target.instance || target.pinned || !current.some((item) =>
          item.id === target.id && item.instance === target.instance && !item.pinned))) return false;
        const catalog = checks.get(target.node).catalog;
        const agents = [...catalog?.agents || [], ...catalog?.pinnedAgents || []];
        return !agents.some((item) => !item.exited && (item.id === target.instance || item.thread === target.id || item.rosterThread === target.id || item.taskThread === target.id));
      }));
    }
    const pinScope = { '/api/pinned-agent-order': 'agent', '/api/pinned-session-order': 'session' }[path];
    if (pinScope && method === 'POST') {
      const scopeName = pinScope === 'session' ? 'Session' : 'Agent';
      const { node: id, source, target, before } = await body(req);
      if (typeof id !== 'string' || typeof source !== 'string' || typeof target !== 'string'
          || source === target || typeof before !== 'boolean') throw new Failure(400, `Invalid pinned ${scopeName} order.`);
      await savePinOrder(req, session, pinScope, { node: id, source, target, before });
      return json(res, {});
    }
    if (path === '/api/usage' && (method === 'GET' || method === 'POST')) {
      const refresh = method === 'POST';
      const automatic = refresh && request.searchParams.get('automatic') === '1';
      const provider = request.searchParams.get('provider');
      if (provider && !['agy', 'traex'].includes(provider)) throw new Failure(400, 'Unknown usage provider.');
      return json(res, await requestNode(req, session, 'local', 'usage', {
        refresh, ...(automatic && { automatic }), ...(provider && { provider }),
      }, refresh));
    }
    if (path === '/api/agent-tasks' && method === 'GET') {
      return json(res, await readAgentTasks(req, session, request.searchParams));
    }
    if (path === '/api/tasks' && method === 'GET') {
      return json(res, await requestNode(req, session, 'local', 'tasks', taskReader(req)));
    }
    if (path === '/api/tasks' && method === 'POST') {
      const { title, description, requestId } = await body(req);
      return json(res, await requestNode(req, session, 'local', 'task-create', { title, description, requestId }, true), 201);
    }
    if (path === '/api/tasks/sort' && method === 'POST') {
      const input = await body(req);
      return json(res, await requestNode(req, session, 'local', 'task-sort', { sort: input.sort }, true));
    }
    if (path === '/api/tasks/pin-order' && method === 'POST') {
      const { source, target, before } = await body(req);
      return json(res, await requestNode(req, session, 'local', 'task-pin-move', { source, target, before }, true));
    }
    const task = path.match(/^\/api\/tasks\/([0-9]+)$/);
    if (task && method === 'DELETE') {
      return json(res, await requestNode(req, session, 'local', 'task-delete', { id: task[1] }, true));
    }
    const taskPin = path.match(/^\/api\/tasks\/([0-9]+)\/pin$/);
    if (taskPin && method === 'POST') {
      const input = await body(req);
      return json(res, await requestNode(req, session, 'local', 'task-pin',
        { id: taskPin[1], pinned: input.pinned }, true));
    }
    if (path === '/api/kanban' && method === 'GET') {
      const filter = kanbanFilter(session, request.searchParams.get('node'));
      return json(res, await readKanban(req, session, {
        state: request.searchParams.get('state'), before: request.searchParams.get('before'),
      }, filter));
    }
    if (path === '/api/kanban/index' && method === 'GET') {
      const hidden = new Set(request.searchParams.getAll('hideMachine').slice(0, 64));
      const selected = new Set(request.searchParams.getAll('showMachine'));
      const filter = kanbanFilter(session, request.searchParams.get('node'));
      const cards = [];
      let before;
      for (;;) {
        const page = await readKanban(req, session, { before }, filter);
        for (const { id, title, state, node = 'local' } of page.tasks) {
          if (node === null || (!hidden.has(node) && (!selected.size || selected.has(node)))) {
            cards.push({ id, title, state });
          }
        }
        if (page.next == null) return json(res, { tasks: cards });
        if (!Number.isSafeInteger(page.next) || page.next < 1 || (before && page.next >= Number(before))) {
          throw new Failure(502, 'Could not read the task board.');
        }
        before = String(page.next);
      }
    }
    if (['/api/kanban/dispatch-policy', '/api/kanban/dispatch-stats'].includes(path) && method === 'GET') {
      requireOwner(session);
      return json(res, await local.kanbanCall({ mode: 'run', actor: { role: 'observer', title: 'Workbench administrator' },
        command: { command: path.split('/').at(-1) } }));
    }
    const dispatchTask = path.match(/^\/api\/kanban\/([1-9][0-9]*)\/dispatch$/);
    if (dispatchTask && ['GET', 'POST'].includes(method)) {
      requireOwner(session);
      const id = Number(dispatchTask[1]);
      if (!Number.isSafeInteger(id)) throw new Failure(400, 'Invalid task.');
      const task = tasks ? await readSharedTask(session, id) : await local.request('kanban', { id });
      if (taskEnded(task.state)) throw new Failure(409, 'Choose an unfinished task.');
      const origin = task.assignee?.node ?? 'local';
      grantNode(session, origin, true);
      if (method === 'GET') {
        const target = request.searchParams.get('node') ?? origin;
        if (target !== origin && !tasks) throw new Failure(409, 'Enable shared Tasks before choosing another machine.');
        const { executors } = await requestNode(req, session, target, 'kanban-call', { mode: 'executors' });
        return json(res, { executors,
          ownerNode: origin, shared: Boolean(tasks) });
      }
      const input = await body(req);
      const { node: target, pane, revision, action, preview, requestId, expectedThread,
        tier, reason, cli, model, effort, speed, overrideReason, expectedDefaultsRevision, expectedSelection, scene } = input;
      if (!Number.isSafeInteger(revision) || revision < 1 || !/^%[0-9]+$/.test(pane)
          || !['assign', 'reassign', 'resume'].includes(action) || !['luna', 'terra', 'sol'].includes(tier)
          || (expectedDefaultsRevision !== undefined && (!Number.isSafeInteger(expectedDefaultsRevision) || expectedDefaultsRevision < 0))
          || (expectedSelection !== undefined && (typeof expectedSelection !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSelection)))
          || (scene !== undefined && (typeof scene !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(scene)))
          || typeof preview !== 'boolean' || typeof reason !== 'string' || !reason.trim()
          || !hasThread(expectedThread) || !hasThread(requestId)
          || [cli, model, effort, speed, overrideReason].some((value) => value != null && typeof value !== 'string')) {
        throw new Failure(400, 'Choose the next-stage tier, enter a reason and select its Executor.');
      }
      grantNode(session, target, true);
      if (target !== origin && !tasks) throw new Failure(409, 'Enable shared Tasks before choosing another machine.');
      const verified = await requestNode(req, session, target, 'kanban-call', { mode: 'executor', pane });
      if (!hasThread(verified.thread) || verified.thread !== expectedThread) throw new Failure(409, 'Agent changed. Refresh the task.');
      requireOwner(session);
      grantNode(session, target, true);
      const result = await taskHandoffs.routeAsUser(actor(session), verified.direction, {
        command: 'route', id, node: target, pane, revision, action, preview, requestId, expectedThread,
        tier, reason, cli, model, effort, speed, overrideReason, expectedDefaultsRevision, expectedSelection, scene,
      });
      return json(res, result);
    }
    const kanbanTask = path.match(/^\/api\/kanban\/([0-9]+)$/);
    if (kanbanTask && method === 'GET') {
      return json(res, await taskDetail(req, session, kanbanTask[1]));
    }
    const taskRelation = path.match(/^\/api\/kanban\/([1-9][0-9]*)\/relations\/([1-9][0-9]*)$/);
    if (taskRelation && ['POST', 'DELETE'].includes(method)) {
      requireOwner(session);
      const [, taskId, targetId] = taskRelation;
      const task = Number(taskId);
      const target = Number(targetId);
      if (!Number.isSafeInteger(task) || !Number.isSafeInteger(target) || task === target) {
        throw new Failure(400, 'Choose two different tasks.');
      }
      const result = await local.kanbanCall({ mode: 'set-relation', task, target, linked: method === 'POST' });
      requireOwner(session);
      return json(res, result);
    }
    const taskStatus = path.match(/^\/api\/kanban\/([1-9][0-9]*)\/status$/);
    if (taskStatus && method === 'POST') {
      requireOwner(session);
      const input = await body(req);
      const task = Number(taskStatus[1]);
      const { revision, state, note } = input;
      if (!Number.isSafeInteger(task) || !Number.isSafeInteger(revision) || revision < 1
          || typeof state !== 'string' || typeof note !== 'string' || !note.trim()
          || Buffer.byteLength(note.trim()) > 6000 || Object.keys(input).some((key) => !['revision', 'state', 'note'].includes(key))) {
        throw new Failure(400, 'Choose a task status and enter a reason.');
      }
      requireOwner(session);
      const result = await local.kanbanCall({
        mode: 'set-status', task, revision, state, note, actor: 'Workbench administrator (' + actor(session) + ')',
      });
      if (result.revision !== revision) tasks?.schedule();
      requireOwner(session);
      return json(res, result);
    }
    const taskConfirmation = path.match(/^\/api\/kanban\/([0-9]+)\/confirmations$/);
    if (taskConfirmation && method === 'POST') {
      const input = await body(req);
      if (Object.keys(input).some((key) => !['id', 'message', 'retry', 'skip'].includes(key))) {
        throw new Failure(400, 'Invalid confirmation request.');
      }
      return json(res, await answerTaskConfirmation(req, session, { task: taskConfirmation[1], ...input }));
    }
    if (path === '/api/history' && method === 'GET') {
      const id = request.searchParams.get('node') || 'local';
      const before = Number(request.searchParams.get('before'));
      const [agent, thread] = ['agent', 'thread'].map((key) => request.searchParams.get(key));
      const archive = await historyArchive(session, id, { agent, thread, terminatedAt: request.searchParams.get('terminatedAt'),
        task: request.searchParams.get('task') });
      const includeSkills = request.searchParams.get('includeSkills') === '1';
      const questionReceipt = request.searchParams.get('questionReceipt');
      if (questionReceipt && !/^[a-f0-9]{64}$/u.test(questionReceipt)) throw new Failure(400, 'Invalid question receipt.');
      const page = await requestNode(req, session, id, 'history', {
        agent, before, thread, ...archive, ...(includeSkills && { includeSkills }), ...(questionReceipt && { questionReceipt }),
      });
      // Older connectors can still include goal context in their history pages.
      const { taskThread, ...history } = page;
      const messages = page.messages.flatMap((message) => {
        if (message.role !== 'user') return [message];
        const text = stripGoalContext(message.text);
        return text.trim() || message.images ? [{ ...message, text }] : [];
      });
      const timeline = workbenchHistoryMessages(messages, {
        thread: archive.thread ?? thread, ...(hasThread(taskThread) && { taskThread }),
      }).filter(({ workbench }) => workbench?.kind !== 'status');
      return json(res, { ...history, messages: timeline });
    }
    if (path === '/api/chat-queue' && method === 'GET') {
      const [agent, thread, pane] = ['agent', 'thread', 'pane'].map((key) => request.searchParams.get(key));
      if (!agent || !hasThread(thread) || !/^\d+(?:\.\d+){3}$/.test(pane)) throw new Failure(400, 'Invalid queue target.');
      const queue = await requestNode(req, session, request.searchParams.get('node') || 'local', 'chat-queue', { agent, thread, pane });
      if (queue.thread !== thread) throw new Failure(409, 'The active thread changed. Reopen the agent.');
      const items = workbenchHistoryMessages(queue.items.map((item) => ({
        ...item, role: 'user', text: stripGoalContext(item.text),
      })), { thread }).filter(({ workbench }) => workbench?.kind !== 'status');
      return json(res, { thread, items });
    }
    if (path === '/api/confirmations' && method === 'GET') {
      const [agent, thread, pane, before] = ['agent', 'thread', 'pane', 'before'].map((key) => request.searchParams.get(key));
      if (!agent && !thread && !pane) requireOwner(session);
      return json(res, await requestNode(req, session, request.searchParams.get('node') || 'local', 'confirmations', {
        agent, thread, pane, before, resolved: request.searchParams.get('resolved') === '1',
      }));
    }
    if (path === '/api/history-image' && method === 'GET') {
      const args = Object.fromEntries(['agent', 'thread', 'message', 'index'].map((key) => [key, request.searchParams.get(key)]));
      const id = request.searchParams.get('node') || 'local';
      const archive = await historyArchive(session, id, { ...args, terminatedAt: request.searchParams.get('terminatedAt'),
        task: request.searchParams.get('task') });
      const image = await requestNode(req, session, id, 'history-image', { ...args, ...archive });
      if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(image.mime)) throw new Failure(404, 'Image is unavailable.');
      const content = Buffer.from(image.content, 'base64');
      res.writeHead(200, { 'content-type': image.mime, 'content-length': content.length });
      return res.end(content);
    }
    if (path === '/api/history-tool-result' && method === 'GET') {
      const args = Object.fromEntries(['agent', 'thread', 'call', 'result'].map((key) => [key, request.searchParams.get(key)]));
      const id = request.searchParams.get('node') || 'local';
      const archive = await historyArchive(session, id, { ...args, terminatedAt: request.searchParams.get('terminatedAt'),
        task: request.searchParams.get('task') });
      return json(res, await requestNode(req, session, id, 'history-tool-result', { ...args, ...archive }));
    }
    if (path === '/api/history-skill' && method === 'GET') {
      const args = Object.fromEntries(['agent', 'thread', 'message', 'index'].map((key) => [key, request.searchParams.get(key)]));
      if (!args.agent || !hasThread(args.thread) || !/^[1-9]\d*$/.test(args.message || '')
          || !/^\d+$/.test(args.index || '')) throw new Failure(400, 'Invalid recorded skill reference.');
      const id = request.searchParams.get('node') || 'local';
      const archive = await historyArchive(session, id, { ...args, terminatedAt: request.searchParams.get('terminatedAt'),
        task: request.searchParams.get('task') });
      return json(res, await requestNode(req, session, id, 'history-skill', { ...args, ...archive }));
    }
    if ((path === '/api/chat-settings' || path === '/api/chat-capabilities') && method === 'GET') {
      const [agent, thread, pane] = ['agent', 'thread', 'pane'].map((key) => request.searchParams.get(key));
      const kind = request.searchParams.get('kind');
      const operation = path === '/api/chat-settings' ? 'chat-settings' : 'chat-capabilities';
      if (operation === 'chat-capabilities' && !['skills', 'permissions'].includes(kind)) {
        throw new Failure(400, 'Invalid chat capability request.');
      }
      const summary = request.searchParams.get('summary') === '1';
      const result = await requestNode(req, session, request.searchParams.get('node') || 'local', operation, { agent, thread, pane, kind, summary });
      if ((result?.picker || result?.decision || result?.lastRoute !== undefined) && access(session).role !== 'owner') {
        const { picker, decision, lastRoute, ...visible } = result;
        return json(res, visible);
      }
      return json(res, result);
    }
    if (path === '/api/cli-lifecycle' && method === 'POST') {
      requireOwner(session);
      const { node: id, agent, pane, thread, operation, ticket, job, answer } = await body(req, 4096);
      requireOwner(session);
      if (!['inspect', 'update', 'login', 'poll', 'cancel', 'authorize'].includes(operation)
          || typeof agent !== 'string' || typeof pane !== 'string' || !/^\d+(?:\.\d+){3}$/.test(pane)) {
        throw new Failure(400, 'Invalid CLI target.');
      }
      if (closingTargets.has(id + '/' + pane)) throw new Failure(409, 'This target is already closing.');
      const result = await requestNode(req, session, id, 'cli-lifecycle', { agent, thread, pane, operation, ticket, job, ...(operation === 'authorize' && { answer }) }, true);
      requireOwner(session);
      res.setHeader('Cache-Control', 'no-store');
      // A remote node cannot choose the browser's trusted sign-in hosts.
      if (operation === 'inspect' && result?.command === 'traex') {
        return json(res, { ...result, traexLoginHosts: traexLoginHosts() });
      }
      return json(res, result);
    }
    if (path === '/api/codex-update' && method === 'POST') {
      requireOwner(session);
      const { node: id, agent, pane, ticket, action } = await body(req, 4096);
      if (typeof id !== 'string' || typeof agent !== 'string' || !agent || agent.length > 200
          || typeof pane !== 'string' || !/^\d+(?:\.\d+){3}$/.test(pane)
          || !validCodexUpdateTicket(ticket) || !['start', 'cancel'].includes(action)) {
        throw new Failure(400, 'Invalid Codex update target.');
      }
      if (closingTargets.has(id + '/' + pane)) throw new Failure(409, 'This target is already closing.');
      requireOwner(session);
      try {
        return json(res, await requestNode(req, session, id, 'codex-update', { agent, pane, ticket, action, thread: null }, true));
      } catch (error) {
        if (!isUnsupportedNodeOperation(error)) throw error;
        throw new Failure(409, 'This node does not support Codex updates from Workbench.', 'codex_update_unsupported');
      }
    }
    const chatOperation = {
      '/api/acp-decision': 'acp-decision', '/api/choose-picker': 'choose-picker', '/api/steer-prompt': 'steer-prompt', '/api/prompt': 'prompt', '/api/queue-prompt': 'queue-prompt', '/api/remove-queued-prompt': 'remove-queued-prompt',
      '/api/hold-queued-prompt': 'hold-queued-prompt', '/api/resume-queued-prompt': 'resume-queued-prompt',
      '/api/interrupt': 'interrupt', '/api/chat-settings': 'change-chat-settings',
      '/api/chat-question': 'answer-chat-question',
      '/api/chat-permission': 'change-chat-permission', '/api/chat-command': 'slash-command', '/api/chat-speed': 'change-chat-speed',
      '/api/chat-commands': 'chat-capabilities', '/api/terminal-mode': 'exit-terminal-mode',
    }[path];
    if (typeof chatOperation === 'string' && method === 'POST') {
      if (['choose-picker', 'acp-decision'].includes(chatOperation)) requireOwner(session);
      const input = await body(req, ['prompt', 'queue-prompt'].includes(chatOperation) ? promptBodyLimit : undefined);
      if (['choose-picker', 'acp-decision'].includes(chatOperation)) requireOwner(session);
      const attached = chatOperation === 'prompt' && decodePromptImages(input.images).length > 0;
      if (path === '/api/chat-commands') input.kind = 'commands';
      if (typeof input.pane !== 'string' || !/^\d+(?:\.\d+){3}$/.test(input.pane)) throw new Failure(400, 'Invalid Pane.');
      // Discovering the live slash menu can input keys to the target pane.
      // This POST has the same access and lease as other terminal mutations.
      grantNode(session, input.node, true);
      const lease = input.node + ':' + input.pane;
      if (closingTargets.has(input.node + '/' + input.pane)) throw new Failure(409, 'This target is already closing.');
      if (input.node === 'local' && executorClose?.exited(input)) throw new Failure(409, 'This Executor has exited.', 'executor_exited');
      if (['remove-queued-prompt', 'hold-queued-prompt', 'resume-queued-prompt'].includes(chatOperation)
          || chatOperation === 'queue-prompt' && ['antigravity', 'antigravity-fenced', 'antigravity-held'].includes(input.defer)) {
        return json(res, await requestNode(req, session, input.node, chatOperation, input, true));
      }
      const holder = leases.get(lease);
      if (holder) throw inputConflict(holder);
      const operation = { chatOperation };
      leases.set(lease, operation);
      notifyTerminalControl(lease);
      try {
        return json(res, await requestNode(req, session, input.node,
          attached ? 'prompt-with-images' : chatOperation, input, true));
      } finally {
        if (leases.get(lease) === operation) {
          leases.delete(lease);
          notifyTerminalControl(lease);
        }
      }
    }
    if (path === '/api/panes' && method === 'POST') {
      const input = await body(req);
      return json(res, await requestNode(req, session, input.node, 'create', { split: input.split, session: input.session, anchor: input.anchor }, true), 201);
    }
    if (path === '/api/sidebar-shell' && method === 'POST') {
      const { node, agent, pane, session: targetSession } = await body(req);
      try {
        return json(res, await requestNode(req, session, node, 'sidebar-shell', { agent, pane, session: targetSession }, true));
      } catch (error) {
        if (isUnsupportedNodeOperation(error)) throw new Failure(409, 'Update the connector on this machine to open a side terminal.');
        throw error;
      }
    }
    if (path === '/api/sessions' && method === 'POST') {
      const { node: id, name } = await body(req);
      return json(res, await requestNode(req, session, id, 'create-session', { name }, true), 201);
    }
    if (path === '/api/move-agent' && method === 'POST') {
      const input = await body(req);
      const id = grantNode(session, input.node, true);
      const paneKey = id + '/' + input.pane;
      const key = JSON.stringify([id, input.pane]);
      if (movingAgents.has(paneKey)) throw new Failure(409, 'This Agent is already moving.');
      if (closingTargets.has(paneKey) || [...closingDirections.values()]
        .some(({ node, owner }) => movesThroughDirection(input, node, owner))) {
        throw new Failure(409, 'This Agent or direction is closing. Try again.');
      }
      movingAgents.set(paneKey, input);
      try {
        if (input.transfer) {
          const { task, revision, thread, executorDirection, ownerNode, ownerDirection, requestId } = input.transfer;
          const minimumRevision = task === null ? 0 : 1;
          if (!tasks || (task !== null && (!Number.isSafeInteger(task) || task < 1))
              || !Number.isSafeInteger(revision) || revision < minimumRevision
              || ![thread, executorDirection, ownerDirection, requestId, input.direction].every(hasThread)) {
            throw new Failure(400, 'Choose an Executor and a different Workbench Owner.');
          }
          if (task === null && (await local.executorHandoffCapabilities?.())?.executorPlacements !== true) {
            throw new Failure(409, 'Update the Workbench gateway before moving an Executor without a task.');
          }
          const destinationNode = grantNode(session, input.destinationNode, true);
          grantNode(session, ownerNode, true);
          if (destinationNode === ownerNode && input.direction === ownerDirection) {
            throw new Failure(409, 'The Executor already belongs to this Owner.');
          }
          let executor, owner;
          try {
            [executor, owner] = await Promise.all([
              requestNode(req, session, id, 'executor-handoff-source', {
                agent: input.agent, pane: input.pane, session: input.source, thread, direction: executorDirection,
              }, true),
              requestNode(req, session, destinationNode, 'executor-handoff-target', {
                direction: input.direction, session: input.destination,
              }, true),
            ]);
          } catch (error) {
            if (isUnsupportedNodeOperation(error)) throw new Failure(409, 'Update both Workbench nodes before transferring Executors.');
            throw error;
          }
          if (executor?.thread !== thread || executor?.direction !== executorDirection
              || !/^%\d+$/.test(executor.pane || '') || owner?.direction !== input.direction
              || owner?.session !== input.destination || typeof owner.name !== 'string' || !owner.name.trim()) {
            throw new Failure(409, 'The source Executor or destination Owner changed.');
          }
          for (const machine of [id, ownerNode, destinationNode]) grantNode(session, machine, true);
          const boardNode = (name) => name === 'local' ? null : name;
          const result = await local.kanbanCall({
            mode: 'transfer-executor', id: requestId, destinationName: owner.name,
            transfer: { task, revision, thread, executorDirection, ownerDirection,
              executorNode: boardNode(id), ownerNode: boardNode(ownerNode),
              destinationNode: boardNode(destinationNode), destinationDirection: owner.direction },
          });
          tasks.schedule();
          return json(res, { task: result.task, pane: executor.pane, session: input.source, node: id });
        }
        const pending = taskHandoffs.pendingHandoff(key);
        if (pending && (pending.agent !== input.agent || pending.source !== input.source
            || pending.session !== input.destination || pending.receipt.destination !== input.direction)) {
          throw new Failure(409, 'This Agent has a task handoff in progress.');
        }
        const result = pending ?? await requestNode(req, session, id, 'move-agent-with-handoff', input, true);
        const receipt = pending?.receipt ?? result.handoff;
        if (receipt) {
          try {
            await taskHandoffs.handoff(key, {
              node: id, agent: input.agent, source: input.source,
              pane: result.pane, session: result.session, receipt,
            });
            taskHandoffs.start();
            taskHandoffs.schedule();
          } catch {
            if (taskHandoffs.handoffStateExists) taskHandoffs.start({ immediate: false });
            throw new Failure(503, 'The Agent moved but its task handoff is pending.', 'agent-handoff-pending');
          }
        }
        return json(res, { pane: result.pane, session: result.session });
      } finally {
        movingAgents.delete(paneKey);
      }
    }
    if (path === '/api/close' && method === 'POST') {
      return json(res, await closeWorkspaceTarget(req, session, await body(req)));
    }
    if (path === '/api/agents/rename' && method === 'POST') {
      const { node: id, ...rename } = await body(req);
      try {
        return json(res, await requestNode(req, session, id, 'rename-agent', rename, true));
      } catch (error) {
        if (isUnsupportedNodeOperation(error)) {
          throw new Failure(503, 'Update Workbench on this Agent’s node to rename it.', 'rename_unsupported');
        }
        throw error;
      }
    }
    if (path === '/api/subdirections' && method === 'POST') {
      return json(res, await addWorkspaceSubdirection(req, session, await body(req)), 201);
    }
    const operation = {
      '/api/pins': 'pin',
      '/api/sidebar-sort': 'sidebar-sort',
      '/api/agents': 'launch',
      '/api/attention': 'acknowledge-done',
      '/api/confirmations': 'resolve-confirmation',
    }[path];
    if (method === 'POST' && typeof operation === 'string') {
      const input = await body(req);
      if (operation === 'pin' && input.pinned === true) {
        const { relative, before, ...pin } = input;
        if (relative !== undefined && (typeof relative !== 'string' || !relative || typeof before !== 'boolean')) {
          throw new Failure(400, 'Invalid pin position.');
        }
        const result = await requestNode(req, session, pin.node, operation, pin, true);
        await savePinOrder(req, session, pin.scope, pin, input);
        return json(res, result);
      }
      if (operation === 'launch') {
        if (input.ownerDefaultsRevision !== undefined) {
          if (input.role !== LaunchRole.Direction || input.profile !== undefined
              || !validOwnerDefaultsRevision(input.ownerDefaultsRevision)) throw new Failure(400, 'Invalid Owner default revision.');
          const options = await machineDefaults(req, session, input.node, true);
          if (!options.machineCliDefaults) {
            throw new Failure(409, 'Update the Workbench Connector and Core on this machine.');
          }
        } else {
          const profile = await resolveLaunchProfile(req, session, input.node, input.profile,
            input.role === undefined ? 'agent' : input.role === LaunchRole.Executor ? 'executor' : 'managed', input.role === LaunchRole.Executor);
          if (profile !== undefined) input.profile = profile;
        }
      }
      return json(res, await requestNode(req, session, input.node, operation, input, true),
        operation === 'launch' ? 201 : 200);
    }
    throw new Failure(404, 'Page not found.');
  }

  const handler = (req, res) => handle(req, res).catch((error) => {
    if (res.destroyed) return;
    if (res.headersSent) { res.destroy(); return; }
    const status = error instanceof Failure ? error.status : 502;
    const limit = httpLimitFailure(error);
    if (limit) {
      res.setHeader('Retry-After', String(limit.retryAfter));
      const entry = auditEvents.get(req);
      if (entry) Object.assign(entry, limit);
      else {
        const path = new URL(req.url, url).pathname;
        const isAsset = req.method === 'GET' && staticFiles.has(workspacePathPattern.test(path) ? '/' : path);
        audit.record({ event: 'http.rate-limit', route: browserRequestPolicy(path, req.method, isAsset).route,
          status: 429, ...limit });
      }
    }
    json(res, { error: errorMessage(error, 'Workbench could not complete the operation.'),
      code: error instanceof Failure ? error.code : undefined }, status);
  });
  const server = cert ? httpsServer({ cert: await readFile(cert), key: await readFile(key) }, handler) : httpServer(handler);
  server.requestTimeout = 12_000;
  server.headersTimeout = 8000;

  function terminal(socket, req, request, session, principal, source, machineId) {
    const client = { socket, session, principal };
    browserSockets.add(client);
    const connection = randomUUID();
    const log = (event, status) => audit.record({ event: 'terminal.' + event, node: machineId, actor: principal, client: source, status });
    const pane = request.searchParams.get('pane');
    const sidePanel = request.searchParams.get('panel') === 'preview';
    const observeControl = request.searchParams.get('control') === '1';
    const exclusiveRequested = request.searchParams.get('exclusive') === '1';
    let exclusiveView = false;
    const lease = machineId + ':' + pane;
    client.viewedPane = lease;
    let watch;
    let panelResizeSupported = false;
    let closeWatch;
    let sequence = 0;
    let reading = false;
    let queued = 0;
    let writes = Promise.resolve();
    let lastTouch = Date.now();
    let lastHeartbeat = Date.now();
    const valid = () => {
      if (session === localSession) return true;
      const grant = auth.authorization(session);
      return Boolean(grant && canRead(grant, machineId));
    };

    const send = (packet) => {
      if (socket.readyState === WebSocket.OPEN) {
        if (socket.bufferedAmount > 512 * 1024) socket.close(1013, 'Terminal reader is too slow');
        else socket.send(JSON.stringify(packet));
      }
    };
    const report = (error, action) => send({ error: errorMessage(error, 'Terminal unavailable.'),
      ...(error instanceof Failure && error.code && { code: error.code }),
      ...(observeControl && action && { action, ...(action === 'take' && { control: terminalControl(lease) }) }) });
    const release = () => {
      if (leases.get(lease) !== client) return false;
      leases.delete(lease);
      return true;
    };
    if (observeControl) {
      client.lease = lease;
      client.controlChanged = (control) => { if (watch && valid()) send({ control }); };
    }
    client.revoke = (control) => {
      if (valid()) send({ writable: false, ...(observeControl && { control }) });
    };

    const loop = setInterval(async () => {
      if (!valid()) { socket.close(4001, 'Session expired'); return; }
      if (exclusiveView && Date.now() - lastHeartbeat > 15_000) { socket.close(4010, 'Terminal viewer timed out'); return; }
      if (!watch || reading || socket.readyState !== WebSocket.OPEN) return;
      reading = true;
      try {
        const result = await node(machineId).request('read', { watch, after: sequence });
        sequence = result.seq;
        if (valid() && (result.initial || result.data || typeof result.panelResizable === 'boolean')) send(result);
      } catch (error) {
        report(error);
        socket.close(error instanceof Failure && error.code === 'terminal_view_busy' ? 4009 : 1011, 'Terminal connection lost');
      } finally { reading = false; }
    }, 120);

    socket.on('error', () => {});
    socket.on('close', (code) => {
      clearInterval(loop);
      limits.forget('terminal.message', connection);
      log('close', code);
      browserSockets.delete(client);
      if (leases.get(lease) === client) notifyTerminalControl(lease);
      // A disconnected client can still have a terminal write in progress.
      void writes.then(() => {
        if (release()) notifyTerminalControl(lease);
        closeWatch?.();
      });
    });
    socket.on('message', (data) => {
      if (!valid()) { socket.close(4001, 'Session expired'); return; }
      try { limits.consume('terminal.message', connection, 300, 10_000); }
      catch { log('rate-limit', 429); socket.close(1008, 'Too much terminal input'); return; }
      let packet;
      try { packet = JSON.parse(data); } catch { socket.close(1002, 'Invalid terminal message'); return; }
      if (!watch || !packet || typeof packet !== 'object') return;
      lastHeartbeat = Date.now();
      if (packet.type === 'heartbeat') return;
      if (++queued > 32) {
        socket.close(1008, 'Too much terminal input');
        return;
      }
      writes = writes.then(async () => {
        if (socket.readyState !== WebSocket.OPEN || !valid()) return;
        if (['take', 'input', 'resize', 'scroll'].includes(packet.type)) {
          grantNode(session, machineId, true);
          if (session !== localSession && Date.now() - lastTouch >= 15_000) {
            if (!auth.session(req)) { socket.close(4001, 'Session expired'); return; }
            lastTouch = Date.now();
          }
        }
        if (packet.type === 'take') {
          if (closingTargets.has(machineId + '/' + pane)) throw new Failure(409, 'This target is already closing.');
          const holder = leases.get(lease);
          const takeover = holder && holder !== client;
          if (takeover && (!observeControl || !packet.takeover || terminalControl(lease) === 'busy')) throw inputConflict(holder);
          if (takeover && packet.takeover !== holder.controlId) {
            throw new Failure(409, 'Terminal control changed. Check the input status and try again.', 'terminal_control_changed');
          }
          if (holder !== client) {
            // Reserve the lease before waiting, so queued input from the old
            // controller cannot start and no other viewer can claim it.
            const pending = takeover && holder.pendingWrite;
            client.controlId = randomUUID();
            client.handoff = Boolean(pending);
            leases.set(lease, client);
            notifyTerminalControl(lease, takeover ? holder : null);
            if (pending) {
              await pending.catch(() => {});
              client.handoff = false;
              if (socket.readyState !== WebSocket.OPEN || !valid()) {
                if (release()) notifyTerminalControl(lease);
                return;
              }
              try {
                grantNode(session, machineId, true);
              } catch (error) {
                if (release()) notifyTerminalControl(lease);
                throw error;
              }
              notifyTerminalControl(lease);
            }
          }
          log(takeover ? 'input-taken-over' : 'input-enabled', 200);
          send({ writable: true, ...(observeControl && { control: client.controlId }) });
        } else if (packet.type === 'release') {
          const owned = release();
          if (owned) log('input-released', 200);
          send({ writable: false, ...(observeControl && { control: terminalControl(lease) }) });
          if (owned) notifyTerminalControl(lease);
        } else if (packet.type === 'input' || packet.type === 'resize' || packet.type === 'scroll') {
          if (leases.get(lease) !== client && !(packet.type === 'resize' && exclusiveView)) throw new Failure(403, 'Enable terminal input first.', 'terminal_input_required');
          if (packet.type === 'input') {
            // Older connectors forward data verbatim. Keep the Enter in the
            // wire bytes and let newer ones deliver it as a separate key.
            const submit = packet.submit === true && typeof packet.data === 'string';
            const data = submit ? packet.data + '\r' : packet.data;
            client.pendingWrite = Promise.resolve(node(machineId).request('input', {
              watch, data, bracketed: packet.bracketed === true, submit,
              ...(packet.literal === true && { literal: true }),
              ...(packet.binary === true && { binary: true }),
            }));
          } else if (packet.type === 'scroll') {
            if (!exclusiveView) throw new Failure(409, 'This terminal cannot scroll without input on this node.');
            client.pendingWrite = Promise.resolve(node(machineId).request('scroll', { watch, direction: packet.direction,
              steps: packet.steps, x: packet.x, y: packet.y }));
          } else if (!sidePanel || panelResizeSupported) {
            client.pendingWrite = Promise.resolve(node(machineId).request('resize', { watch, cols: packet.cols, rows: packet.rows }));
          }
          try {
            await client.pendingWrite;
          } finally {
            client.pendingWrite = undefined;
          }
        }
      }).catch((error) => {
        if (packet.type === 'take') log('input-denied', error.status || 502);
        report(error, packet.type);
      }).finally(() => { queued--; });
    });

    Promise.resolve().then(async () => {
      if (!valid()) throw new Failure(401, 'Session expired.');
      if (typeof pane !== 'string' || !/^\d+(?:\.\d+){3}$/.test(pane)) throw new Failure(400, 'Invalid Pane.');
      if (closingTargets.has(machineId + '/' + pane)) throw new Failure(409, 'This target is already closing.');
      const target = node(machineId);
      const opened = await target.request('open', { pane, ...(sidePanel && { sidePanel: true }), ...(exclusiveRequested && { exclusive: true }) });
      closeWatch = () => Promise.resolve(target.request('close', { watch: opened.watch })).catch(() => {});
      if (!valid() || socket.readyState !== WebSocket.OPEN) { closeWatch(); return; }
      watch = opened.watch;
      panelResizeSupported = typeof opened.panelResizable === 'boolean';
      exclusiveView = opened.exclusiveView === true;
      sequence = opened.seq;
      log('open', 200);
      send({ initial: opened.initial, rows: opened.rows, cols: opened.cols, resizable: opened.resizable,
        panelResizable: opened.panelResizable, ...(Object.hasOwn(opened, 'terminalMode') && { terminalMode: opened.terminalMode }),
        ...(exclusiveView && { exclusiveView: true }), ...(observeControl && { control: terminalControl(lease),
          canControl: access(session).role !== 'viewer' }) });
    }).catch((error) => {
      log('open', error.status || 502);
      report(error);
      socket.close(error instanceof Failure && error.code === 'terminal_view_busy' ? 4009 : 1011, 'Terminal unavailable');
    });
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    if (shutdown) { socket.destroy(); return; }
    let request;
    try { request = new URL(req.url, url); } catch { socket.destroy(); return; }
    const relay = request.pathname === '/node/control';
    const log = { event: relay ? 'node.connect' : 'terminal.handshake' };
    let denied = 403;
    try {
      log.client = clientAddress(req, url, trustedProxy);
      limits.consume('upgrade.client', log.client, 90);
      if (relay && !req.headersDistinct.origin) {
        const record = authenticateNode(req);
        const id = record.id;
        log.node = id;
        log.actor = 'connector';
        peers.handleUpgrade(req, socket, head, (ws) => {
          const current = () => store.enrolled(id)?.digest === record.digest;
          try {
            if (!current()) { ws.close(4001, 'Node credential revoked'); return; }
            store.markConnected(record);
          } catch { ws.close(1011, 'Unable to record node connection'); return; }
          const previous = remote.get(id);
          if (previous) {
            catalogs.forget(id, previous);
            previous.socket.close(4000, 'Replaced by node reconnect');
          }
          const peer = new RemoteNode(ws, () => {
            catalogs.forget(id, peer);
            if (remote.get(id) === peer) remote.delete(id);
          }, current, () => {
            limits.consume('rules.node', id, 30);
            return publicationFor(store.directory, record);
          });
          remote.set(id, peer);
          peer.heartbeat = true;
          ws.on('pong', () => { peer.heartbeat = true; });
          tasks?.schedule();
          audit.record({ ...log, status: 101 });
        });
        return;
      }
      if (request.pathname === '/api/terminal') {
        const loopback = acceptsLoopback(req, url, directHosts, true);
        if (!loopback) auth.writeOrigin(req);
        const session = authorized(req, loopback, true);
        log.actor = actor(session);
        const machineId = request.searchParams.get('node') || 'local';
        log.node = machineId;
        grantNode(session, machineId);
        const credentialCount = session === localSession ? 0
          : [...browserSockets].filter(({ principal }) => principal === log.actor).length;
        if (browserSockets.size >= 20 || credentialCount >= 6) throw new Failure(429, 'Too many open terminals.');
        browser.handleUpgrade(req, socket, head, (ws) => terminal(ws, req, request, session, log.actor, log.client, machineId));
        return;
      }
    } catch (error) { if (error.status === 429) denied = 429; }
    audit.record({ ...log, status: denied });
    const reason = denied === 429 ? 'Too Many Requests' : 'Forbidden';
    socket.end('HTTP/1.1 ' + denied + ' ' + reason + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });

  const tick = setInterval(() => {
    auth.cleanup();
    limits.cleanup();
    traffic.flush();
    local.cleanup();
    executorClose?.tick();
    for (const peer of remote.values()) {
      if (!peer.authorized() || !peer.heartbeat) peer.socket.terminate();
      else { peer.heartbeat = false; peer.socket.ping(); }
    }
  }, 10_000);

  let bridge;
  let shutdown;
  function close() {
    return shutdown ??= stop();
  }

  async function stop() {
    changes.close();
    const stopped = new Promise((resolve) => server.close(resolve));
    // Request timeouts cover reading the request, not waiting for its handler.
    const deadline = setTimeout(() => server.closeAllConnections(), 5000).unref();
    try {
      taskHandoffs.stop();
      push.close();
      clearInterval(tick);
      await executorClose?.stop();
      traffic.flush(true);
      for (const connection of peers.clients) connection.terminate();
      for (const connection of browser.clients) connection.terminate();
      peers.close();
      browser.close();
      local.close();
      await Promise.all([stopped, bridge?.close()]);
    } finally {
      clearTimeout(deadline);
    }
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  }).catch((error) => { clearInterval(tick); throw error; });
  if (tasks) {
    try {
      bridge = await startTaskBridge(local, 'gateway', (input) => tasks.run(input));
    } catch (error) {
      await close();
      throw error;
    }
  }
  if (tasks || taskHandoffs.handoffStateExists) taskHandoffs.start();
  executorClose?.tick();
  push.start(completionCatalogs, () => {
    const recipients = new Map();
    if (directHosts.size) recipients.set(loopbackPushOwner, localAccess);
    for (const credential of store.keys()) {
      const grant = store.credentialAuthorization(credential);
      if (grant) recipients.set(pushOwner(credential.id, grant), grant);
    }
    return recipients;
  }, (title) => locale.messages.agentFinished.replace('{agent}', () => title),
  (id, agent) => node(id).request('completion-summary', {
    agent: agent.id, thread: agent.thread, pane: agent.pane.key, event: agent.completion, completedAt: agent.completionAt,
  }));
  return {
    address: server.address(),
    close,
  };
}
