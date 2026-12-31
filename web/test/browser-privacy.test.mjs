import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readWorkspaceFile } from '../file-preview.mjs';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';

// An installed Playwright can also be supplied through NODE_PATH.
const require = createRequire(import.meta.url);
let playwright;
if (process.platform !== 'android') try { playwright = require('playwright'); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

const thread = '01944000-1111-7777-aaaa-555555555555';
const key = 'local/thread/' + thread;
const chatPrefix = 'workbench-chat-v1/';
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC';
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8"><rect width="12" height="8"/></svg>');
const archive = Buffer.from([0x50, 0x4b, 3, 4, 0, 255]);
const tracker = 'https://privacy.example';
const agent = {
  id: 'privacy-fixture', title: 'Private conversation', kind: 'codex', state: 'idle', chat: true, thread,
  pane: { key: '1.2.3.4', pane: '%4', window: '@3', session: '$2', cols: 80, rows: 24 },
};
const conversation = [
  'Private response',
  String.raw`公式 \(x^2\) 与 $y_1$`,
  String.raw`\[
\frac{1}{2} + \underbrace{a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a+a}_{long}
\]`,
  '![Chat image](' + tracker + '/chat.png)',
  '[![Linked chat image](' + tracker + '/linked.png)](https://elsewhere.example/)',
  '![Inline attachment](data:image/png;base64,' + image + ')',
  '![Untrusted same-origin path](/outside-attachment.png)',
  '<iframe src="' + tracker + '/raw-frame"></iframe>',
  '[Workspace Markdown](file:///fixture/note.md)',
  '[Workspace HTML](file:///fixture/report/index.html)',
  '[Workspace ZIP](file:///fixture/archive.zip)',
  '[Damaged archive](file:///fixture/damaged.zip)',
  '[External Markdown](https://github.com/owner/repo/blob/main/docs/privacy.md)',
  '[Reader article](https://web.dev/articles/privacy)',
  '[External page](' + tracker + '/frame)',
].join('\n\n');
const markdownFile = [
  '# File preview',
  '![File image](' + tracker + '/file.png)',
  '![Workspace attachment](./local.png)',
  '![Workspace diagram](./diagrams/network%20map.svg)',
  '[Open workspace diagram](./diagrams/network%20map.svg)',
].join('\n\n');
const htmlFile = `<!doctype html><html><head><style>h1{color:rgb(10, 20, 30)}</style></head><body>
<h1>Workspace report</h1><img src="./local%20image.png" alt="Report attachment">
<img src="${tracker}/report.png" alt="External image"><script type="text/plain">Internal document data</script>
<a href="#conclusion">Conclusion</a><h2 id="conclusion">Summary</h2></body></html>`;
const article = '<article><h1>Reader article</h1><p>' + 'Reader content and accompanying images. '.repeat(15) +
  '</p><p><picture><source srcset="' + tracker + '/source.png"><img alt="Reader image" src="' + tracker +
  '/reader.png" srcset="' + tracker + '/srcset.png"></picture><iframe src="' + tracker + '/reader-frame"></iframe></p></article>';

async function fixture(t, locale = 'en-US', options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'wb-browser-privacy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // Start the gateway at its own localhost origin to exercise the loopback exemption.
  const port = await new Promise((resolve, reject) => {
    const socket = createServer();
    socket.on('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const { port } = socket.address();
      socket.close((error) => error ? reject(error) : resolve(port));
    });
  });
  const origin = 'http://localhost:' + port;
  const store = new Store(directory);
  const local = { cleanup() {}, close() {}, request(method) {
    assert.equal(method, 'catalog');
    return { agents: [agent], imagePrompts: true };
  } };
  const previousLocale = process.env.LOCALE;
  process.env.LOCALE = locale;
  let gateway;
  try {
    gateway = await startServer({ local, localName: 'Fixture', store, origin, listen: '127.0.0.1:' + port, ...options });
  } finally {
    if (previousLocale === undefined) delete process.env.LOCALE;
    else process.env.LOCALE = previousLocale;
  }
  t.after(() => gateway.close());
  const browser = await playwright.chromium.launch({
    ...(process.env.WORKBENCH_CHROMIUM && { executablePath: process.env.WORKBENCH_CHROMIUM }),
  });
  t.after(() => browser.close());
  return { origin, browser, store };
}

test('direct cold starts and reloads wait for the real session result on desktop and mobile', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  for (const mobile of [false, true]) {
    const base = new URL(origin);
    if (mobile) base.hostname = '127.0.0.1';
    const sessionURL = new URL('/api/session', base).href;
    const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    let hold;
    let workspaceRequests = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/workspace') workspaceRequests++;
    });
    await page.addInitScript(() => {
      window.sawPasskey = false;
      const observer = new MutationObserver(() => {
        const login = document.getElementById('login');
        const workspace = document.getElementById('workspace');
        if (login && !login.hidden && login.getClientRects().length) {
          window.sawPasskey = true;
          observer.disconnect();
        } else if (workspace && !workspace.hidden) observer.disconnect();
      });
      observer.observe(document, { attributes: true, attributeFilter: ['hidden'], childList: true, subtree: true });
    });
    await page.route(sessionURL, async (route) => {
      hold.started.resolve();
      await hold.release.promise;
      await route.continue();
    });
    try {
      for (const reload of [false, true]) {
        hold = { started: Promise.withResolvers(), release: Promise.withResolvers() };
        const before = workspaceRequests;
        await (reload ? page.reload() : page.goto(new URL('/agents', base).href));
        await hold.started.promise;
        assert.equal(await page.locator('#login').isHidden(), true);
        assert.equal(await page.locator('#workspace').isHidden(), true);
        await page.locator('#session-startup').waitFor();
        assert.equal(workspaceRequests, before);
        const received = page.waitForResponse(sessionURL);
        hold.release.resolve();
        const session = await received;
        assert.deepEqual(await session.json(), { authenticated: true, loopback: true });
        assert.equal(session.headers()['cache-control'], 'no-store');
        await page.locator('#groups .record-open').first().waitFor();
        assert.equal(await page.locator('#session-startup').isHidden(), true);
        assert.equal(await page.evaluate(() => window.sawPasskey), false);
      }
    } finally {
      hold?.release.resolve();
      await page.close();
    }
  }
});

test('an unavailable or invalid session check keeps the startup neutral until a retry succeeds', { skip: !playwright, timeout: 20_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const stalled = Promise.withResolvers();
  const timeout = Promise.withResolvers();
  let phase = 'timeout';
  let workspaceRequests = 0;
  const sessionURL = origin + '/api/session';
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/workspace') workspaceRequests++;
  });
  await page.route(sessionURL, async (route) => {
    if (phase === 'timeout') {
      await stalled.promise;
      return route.abort().catch(() => {});
    }
    if (phase === 'unavailable') return route.fulfill({ json: {}, status: 503 });
    if (phase === 'invalid') return route.fulfill({ json: { authenticated: 'true', loopback: true } });
    return route.continue();
  });
  page.on('requestfailed', (request) => {
    if (request.url() === sessionURL && phase === 'timeout') timeout.resolve();
  });
  try {
    await page.goto(origin + '/agents');
    const startup = page.locator('#session-startup');
    const retry = startup.getByRole('button', { name: 'Try again' });
    await startup.waitFor();
    await timeout.promise;
    await retry.waitFor();
    assert.equal(await page.locator('#login').isHidden(), true);
    assert.equal(await page.locator('#workspace').isHidden(), true);
    stalled.resolve();
    for (const [next, code] of [['unavailable', 503], ['invalid', 200]]) {
      phase = next;
      const reply = page.waitForResponse(sessionURL);
      await retry.click();
      assert.equal((await reply).status(), code);
      assert.equal(await page.locator('#login').isHidden(), true);
      assert.equal(await page.locator('#workspace').isHidden(), true);
      assert.equal(workspaceRequests, 0);
    }
    phase = 'valid';
    await retry.click();
    await page.locator('#groups .record-open').first().waitFor();
    assert.equal(await startup.isHidden(), true);
  } finally {
    stalled.resolve();
    await page.close();
  }
});

test('localhost with direct access disabled requires a valid Passkey and respects revocation', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { origin, browser, store } = await fixture(t, 'en-US', { loopbackAuth: false });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  try {
    const authenticator = await page.context().newCDPSession(page);
    await authenticator.send('WebAuthn.enable');
    await authenticator.send('WebAuthn.addVirtualAuthenticator', { options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
    } });
    await page.addInitScript(() => localStorage.setItem('workbench.session-view', 'loopback'));
    const response = page.waitForResponse(origin + '/api/session');
    await page.goto(origin + '/agents#invite=' + store.issue('passkey'));
    assert.deepEqual(await (await response).json(), { authenticated: false });
    const enrollment = page.getByRole('dialog', { name: 'Add a passkey' });
    await enrollment.waitFor();
    assert.equal(await page.locator('#session-startup').isHidden(), true);
    assert.equal(await page.locator('#workspace').isHidden(), true);
    assert.equal((await page.request.get(origin + '/api/workspace')).status(), 401);
    await enrollment.getByRole('textbox', { name: 'Device name' }).fill('Test device');
    await enrollment.getByRole('button', { name: 'Create passkey' }).click();
    const workspace = page.locator('#groups .record-open').first();
    await workspace.waitFor();
    const session = await (await page.request.get(origin + '/api/session')).json();
    assert.ok(session.authenticated && session.viewId && !session.loopback);

    await page.locator('#modules').click();
    await page.locator('#settings-trigger').click();
    await page.locator('#signout').click();
    const passkey = page.locator('#passkey');
    await passkey.click();
    await workspace.waitFor();
    store.writeKeys([]);
    await passkey.waitFor();
    assert.deepEqual(await (await page.request.get(origin + '/api/session')).json(), { authenticated: false });
    assert.equal(await page.locator('#workspace').isHidden(), true);
    assert.equal((await page.request.get(origin + '/api/workspace')).status(), 401);
  } finally { await page.close(); }
});

function bounded(promise) {
  return Promise.race([promise, new Promise((_, reject) => {
    AbortSignal.timeout(5000).addEventListener('abort', () => reject(new Error('Browser request timed out')));
  })]);
}

async function browserFixture(browser, origin, { direct = false, ...options } = {}) {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 }, ...options });
  let session = 'valid';
  let viewId;
  let logout;
  let prompt;
  let workspaceDenied = false;
  let archiveRevision = 1;
  const external = [];
  const unexpected = [];
  const localImage = Buffer.from(image, 'base64');
  const returned = new Set();
  const task = { id: 7, title: 'Private task title', state: 'todo', description: '![Task image](' + tracker + '/task.png)' };
  function json(route, data, status = 200) { return route.fulfill({ json: data, status }); }
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      external.push({ path: url.pathname, referer: request.headers().referer });
      if (url.href === tracker + '/frame') {
        return route.fulfill({ contentType: 'text/html', body: '<img src="' + tracker + '/iframe-image.png">' });
      }
      return route.fulfill({ contentType: 'image/png', body: localImage });
    }
    switch (url.pathname) {
      case '/sw.js': return route.fulfill({ status: 404 });
      case '/api/session':
        if (direct) return route.continue();
        if (session === 'offline' || session === 'session-unreachable') return route.abort('connectionrefused');
        if (session === 'busy') return json(route, { error: 'Gateway busy' }, 503);
        if (session === 'invalid') return route.fulfill({ status: 200, contentType: 'text/html', body: 'Unexpected response' });
        if (session === 'unauthorized') return json(route, { error: 'Session expired' }, 401);
        return json(route, { authenticated: session === 'valid', ...(viewId && { viewId }) });
      case '/healthz': return session === 'offline' ? route.abort('connectionrefused') : route.continue();
      case '/api/workspace':
        if (workspaceDenied) return json(route, { error: 'Workspace access denied' }, 401);
        return route.continue();
      case '/api/history':
        return json(route, { thread, before: null, latest: 2, messages: [
          { id: 1, role: 'user', text: 'Private history image', images: 1, time: '2026-11-01T12:00:00Z' },
          { id: 2, role: 'assistant', text: conversation, time: '2026-11-01T12:00:01Z' },
        ] });
      case '/api/history-image': return route.fulfill({ contentType: 'image/png', body: localImage });
      case '/api/chat-settings': return json(route, { model: 'fixture-model' });
      case '/api/tasks': return json(route, { tasks: [{ id: task.id, title: task.title, state: task.state, pinned: false }] });
      case '/api/kanban/7': return json(route, task);
      case '/api/kanban': return json(route, { tasks: [{ ...task, preview: task.description }] });
      case '/api/usage': return json(route, {});
      case '/api/passkeys': return json(route, [{ label: 'Private passkey label', created: 0 }]);
      case '/api/prompt':
        if (prompt) return prompt(route);
        return json(route, { error: 'Fixture delivery failed' }, 502);
      case '/api/logout':
        if (logout) return logout(route);
        session = 'revoked';
        return json(route, {});
      case '/api/file-preview': {
        const { path, htmlImage, archiveEntry, archiveVersion } = request.postDataJSON();
        returned.add(path);
        if (path === '/fixture/damaged.zip') {
          return json(route, { code: 'file_preview_unsupported', error: 'Unsupported file.' }, 415);
        }
        if (path === '/fixture/archive.zip') {
          if (archiveEntry) {
            if (archiveVersion !== 'archive-v' + archiveRevision) {
              return json(route, { code: 'archive_changed', error: 'Archive changed.' }, 409);
            }
            const name = archiveEntry.split('/').at(-1);
            const files = {
              'project/README.md': ['text/markdown', Buffer.from('# Archive README\n\n![Archive image](reports/chart.png)\n\n![Archive diagram](reports/chart.svg)')],
              'project/reports/chart.png': ['image/png', localImage],
              'project/reports/chart.svg': ['image/svg+xml', svg],
              'project/reports/result.txt': ['text/plain', Buffer.from(archiveRevision === 1 ? 'Archive result' : 'Updated archive result')],
            };
            const [mime, bytes] = files[archiveEntry];
            return json(route, { path, name, entry: archiveEntry, mime, content: bytes.toString('base64') });
          }
          return json(route, { name: 'archive.zip', archive: {
            version: 'archive-v' + archiveRevision, entries: ['project/reports/result.txt', 'project/reports/chart.png', 'project/reports/chart.svg',
              'project/README.md', 'project/empty/'],
          } });
        }
        if (path === '/fixture/report/index.html') {
          if (htmlImage === './local image.png') return json(route, { mime: 'image/png', content: image });
          assert.equal(htmlImage, undefined);
          return json(route, { mime: 'text/html', content: Buffer.from(htmlFile).toString('base64'), name: 'index.html', path });
        }
        if (path === '/fixture/diagrams/network map.svg') {
          return json(route, { mime: 'text/plain', content: svg.toString('base64'), name: 'network map.svg', path });
        }
        return path.endsWith('/note.md')
          ? json(route, { mime: 'text/markdown', content: Buffer.from(markdownFile).toString('base64'), name: 'note.md', path })
          : json(route, { mime: 'image/png', content: image, name: 'local.png', path });
      }
      case '/api/file-download': {
        const { path, offset, version } = request.postDataJSON();
        assert.ok(['/fixture/archive.zip', '/fixture/damaged.zip'].includes(path));
        assert.deepEqual([offset, version], version ? [3, 'archive-v1'] : [0, undefined]);
        return json(route, { name: '报告.zip', size: archive.length, version: 'archive-v1',
          content: archive.subarray(offset, offset + 3).toString('base64') });
      }
      case '/api/github-markdown':
        return route.fulfill({ contentType: 'text/plain', body: '![Article image](' + tracker + '/article.png)\n\n<img src="' + tracker + '/raw.png">' });
      case '/api/reader-source':
        return route.fulfill({ contentType: 'text/plain', body: article });
      case '/outside-attachment.png':
        unexpected.push(url.pathname);
        return route.abort();
      default: return route.continue();
    }
  });
  return {
    external, returned, unexpected, context,
    session(value) { session = value; },
    sessionView(value) { viewId = value; },
    setLogout(value) { logout = value; },
    setPrompt(value) { prompt = value; },
    denyWorkspace() { workspaceDenied = true; },
    replaceArchive() { archiveRevision++; },
    async page() {
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(error));
      return { page, errors };
    },
  };
}

async function openChat(page, origin) {
  if (page.url() === 'about:blank') await page.goto(origin);
  const record = page.locator('#groups').getByText('Private conversation', { exact: true });
  await record.click();
  await page.locator('#messages').getByText('Private response', { exact: true }).waitFor();
}

test('chat AppLinks offer an explicit regional client link alongside the browser link', {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const { browser, origin } = await fixture(t);
  const path = '/client/chat/chatter/add_by_link?link_token=fixture%2b%3d&key=one&key=two#target%2f1';
  const feishu = 'https://applink.larkoffice.com' + path;
  const larkPath = '/client/chat/open?openChatId=oc_fixture_only#thread';
  const lark = 'https://applink.larksuite.com' + larkPath;
  const text = [
    'Private response',
    '[Fixture group](' + feishu + ')',
    '[Lark group](' + lark + ')',
    '[Ordinary document](https://team.feishu.cn/docx/fixture)',
    '[Unknown AppLink](https://applink.larkoffice.com/client/unsupported/open)',
  ].join('\n\n');
  for (const mobile of [false, true]) {
    const harness = await browserFixture(browser, origin, {
      viewport: { width: mobile ? 320 : 1200, height: 800 }, isMobile: mobile, hasTouch: mobile,
    });
    try {
      const { page, errors } = await harness.page();
      await page.route('**/api/history?*', (route) => route.fulfill({ json: {
        thread, before: null, latest: 1,
        messages: [{ id: 1, role: 'assistant', text, time: '2026-11-01T12:00:01Z' }],
      } }));
      await harness.context.route('https://applink.larkoffice.com/**', (route) => route.fulfill({
        contentType: 'text/html', body: '<h1>Browser fallback fixture</h1>',
      }));
      await page.addInitScript(() => {
        window.clientClicks = [];
        document.addEventListener('click', (event) => {
          const link = event.target.closest('a[href^="lark://"]');
          if (!link) return;
          window.clientClicks.push({ href: link.getAttribute('href'), trusted: event.isTrusted, prevented: event.defaultPrevented });
          event.preventDefault();
        });
      });
      await openChat(page, origin);
      const chat = page.locator('#messages');
      const original = chat.getByRole('link', { name: 'Fixture group', exact: true });
      const client = chat.getByRole('link', { name: 'Open in Feishu (Fixture group)' });
      assert.equal(await chat.locator('a[href^="lark://"]').count(), 2);
      assert.equal(await original.getAttribute('href'), feishu);
      assert.equal(await client.getAttribute('href'), 'lark://applink.feishu.cn' + path);
      assert.equal(await chat.getByRole('link', { name: 'Open in Lark (Lark group)' }).getAttribute('href'),
        'lark://applink.larksuite.com' + larkPath);
      assert.deepEqual(await page.evaluate(() => window.clientClicks), []);
      assert.deepEqual(harness.external, []);

      if (mobile) {
        await client.tap();
      } else {
        await original.focus();
        await page.keyboard.press('Tab');
        assert.equal(await client.evaluate((link) => link === document.activeElement), true);
        await page.keyboard.press('Enter');
      }
      assert.deepEqual(await page.evaluate(() => window.clientClicks), [{
        href: 'lark://applink.feishu.cn' + path, trusted: true, prevented: false,
      }]);
      assert.equal(harness.context.pages().length, 1);
      const [popup] = await Promise.all([page.waitForEvent('popup'), mobile ? original.tap() : original.click()]);
      await popup.getByRole('heading', { name: 'Browser fallback fixture' }).waitFor();
      assert.equal(popup.url(), feishu);
      assert.deepEqual(errors, []);
    } finally {
      await harness.context.close();
    }
  }
});

async function readyImage(locator) {
  await locator.scrollIntoViewIfNeeded();
  const image = await locator.elementHandle();
  try {
    const frame = await image.ownerFrame();
    await frame.waitForFunction((element) => element.complete && element.naturalWidth > 0, image, { timeout: 6000 });
    await image.evaluate((element) => element.decode());
  } finally {
    await image.dispose();
  }
}

function quota(updated_at, used_percent, stale = false) {
  return { updated_at, stale, payload: {
    rate_limits: { primary: { used_percent, window_minutes: 10080 } },
  } };
}

for (const scenario of [
  { name: 'tall desktop with reduced motion', width: 1440, height: 1250, motion: 'reduce' },
  { name: 'desktop with motion', width: 1440, height: 900, motion: 'no-preference' },
  { name: 'phone with motion', width: 390, height: 844, motion: 'no-preference', mobile: true, emptyFirst: true },
]) test('Settings holds its frame through delayed Usage on ' + scenario.name, { skip: !playwright, timeout: 30_000 }, async (t) => {
  const { browser, origin } = await fixture(t);
  const harness = await browserFixture(browser, origin, {
    viewport: { width: scenario.width, height: scenario.height }, reducedMotion: scenario.motion,
    isMobile: !!scenario.mobile, hasTouch: !!scenario.mobile,
  });
  const { page, errors } = await harness.page();
  t.after(() => harness.context.close());
  const samples = (type) => ({ type, ready: Promise.withResolvers(), requested: new Set() });
  let pending = samples(scenario.emptyFirst ? 'empty' : 'long');
  await page.route('**/api/usage*', async (route) => {
    const request = pending;
    const provider = new URL(route.request().url()).searchParams.get('provider');
    request.requested.add(provider || 'codex');
    await request.ready.promise;
    if (request.type === 'empty') {
      return route.fulfill({ json: provider ? { status: 'unavailable', reason: 'not_sampled' } : {} });
    }
    if (request.type === 'failed') {
      return route.fulfill({ json: provider ? { status: 'unavailable', reason: 'timeout' }
        : { refresh_failed: true, failure_reason: 'timeout' } });
    }
    const now = Math.floor(Date.now() / 1000);
    if (!provider) return route.fulfill({ json: quota(now, 40) });
    const windows = Array.from({ length: 18 }, (_, index) => ({
      label: provider + ' model ' + index + ' with a long name ' + 'X'.repeat(55),
      remaining: index + 20,
      resets_at: index % 2 ? now + 3600 : null,
    }));
    return route.fulfill({ json: { status: 'ok', updated_at: now, windows } });
  });
  await page.goto(origin);
  await page.evaluate(() => {
    const dialog = document.querySelector('#settings-dialog');
    const panel = dialog.querySelector('.settings-sheet');
    const header = dialog.querySelector('.settings-header');
    const scroller = dialog.querySelector('.settings-content');
    window.settingsFrames = [];
    dialog.addEventListener('beforetoggle', (event) => {
      if (event.newState === 'open') window.settingsFrames = [];
    });
    function measure() {
      if (dialog.open) {
        const { x, y, width, height } = panel.getBoundingClientRect();
        window.settingsFrames.push({ x, y, width, height, header: header.getBoundingClientRect().top,
          bodyWidth: scroller.clientWidth, bodyHeight: scroller.clientHeight,
          scrollHeight: scroller.scrollHeight, scrollTop: scroller.scrollTop });
      }
      requestAnimationFrame(measure);
    }
    requestAnimationFrame(measure);
  });
  const dialog = page.locator('#settings-dialog');
  const close = page.locator('#settings-close');
  const refresh = page.locator('#usage-refresh');
  const open = async () => {
    await page.locator('#modules').click();
    await page.locator('#settings-trigger').click();
    assert.equal(await dialog.locator('.settings-sheet').evaluate((panel) => document.activeElement === panel), true);
  };
  const frames = async (count) => {
    await page.waitForFunction((count) => window.settingsFrames.length >= count, count);
    return page.evaluate(() => window.settingsFrames);
  };
  function stable(trace) {
    for (const key of ['x', 'y', 'width', 'height', 'header', 'bodyWidth', 'bodyHeight']) {
      const values = trace.map((frame) => frame[key]);
      assert.ok(Math.max(...values) - Math.min(...values) <= 0.5, 'Settings moved or resized: ' + key);
    }
  }
  async function releaseAfterOpening() {
    const opening = await frames(18);
    assert.equal(pending.requested.size, 3);
    pending.ready.resolve();
    const trace = await frames(opening.length + 18);
    assert.ok(trace.every(({ scrollTop }) => scrollTop === 0));
    stable(trace);
    return trace;
  }

  try {
    await open();
    const cold = await releaseAfterOpening();
    if (scenario.emptyFirst) {
      await page.locator('#usage-note').getByText('No usage records yet').waitFor();
    } else {
      await page.locator('[data-provider="traex"] meter').last().waitFor({ state: 'attached' });
      assert.ok(cold.at(-1).scrollHeight > cold[0].scrollHeight, 'Long samples must extend the scrollable content');
    }
    await refresh.scrollIntoViewIfNeeded();
    pending = samples('failed');
    await page.evaluate(() => { window.settingsFrames = []; });
    await refresh.click();
    const waiting = await frames(12);
    assert.equal(pending.requested.size, 3);
    pending.ready.resolve();
    await page.locator('#usage-note').getByText(/Refresh failed/).waitFor();
    stable(await frames(waiting.length + 18));
    await close.click();
    await dialog.waitFor({ state: 'hidden' });

    pending = samples('long');
    await open();
    await releaseAfterOpening();
    const lastMeter = page.locator('[data-provider="traex"] meter').last();
    await lastMeter.scrollIntoViewIfNeeded();
    const lastVisible = await lastMeter.evaluate((meter) => {
      const body = meter.closest('.settings-content');
      const bottom = meter.getBoundingClientRect().bottom;
      return body.scrollTop > 0 && bottom <= body.getBoundingClientRect().bottom + 1;
    });
    assert.equal(lastVisible, true);
    await close.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  } finally {
    pending.ready.resolve();
  }
});

test('visible Usage refreshes by clock and by hand, preserving newer readings', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { browser, origin } = await fixture(t);
  const harness = await browserFixture(browser, origin);
  const { page, errors } = await harness.page();
  const start = 1_800_000_000;
  const methods = [];
  let cached = quota(start, 40);
  let fetched = quota(start + 60, 66);
  let pendingRead;
  await page.route('**/api/usage*', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has('provider')) return route.fulfill({ json: { status: 'unavailable', reason: 'not_installed' } });
    const method = route.request().method();
    const automatic = url.searchParams.has('automatic');
    methods.push(automatic ? 'automatic' : method);
    if (method === 'GET' && pendingRead) {
      const { started, release } = pendingRead;
      pendingRead = undefined;
      const previous = cached;
      started.resolve();
      await release.promise;
      return route.fulfill({ json: previous }).catch(() => {});
    }
    return route.fulfill({ json: method === 'GET' ? cached : fetched });
  });
  await page.clock.install({ time: new Date(start * 1_000) });
  await page.goto(origin);
  const settings = page.locator('#settings-trigger');
  const refresh = page.locator('#usage-refresh');
  const waitForQuota = (remaining) => page.locator('#usage-windows meter[value="' + remaining + '"]').waitFor();
  await page.locator('#modules').click();
  await settings.click();
  await waitForQuota(60);
  assert.deepEqual(methods, ['GET']);
  const heading = page.locator('#usage-codex-heading');
  const tooltip = page.locator('#workbench-tooltip:popover-open');
  await heading.scrollIntoViewIfNeeded();
  await refresh.focus();
  await page.keyboard.press('Tab');
  assert.equal(await heading.evaluate((element) => element === document.activeElement), true);
  await tooltip.getByText(/^Sampled/).waitFor();
  const firstSample = await tooltip.textContent();

  await page.clock.fastForward(60_001);
  await waitForQuota(34);
  await page.waitForFunction((previous) => {
    const tooltip = document.querySelector('#workbench-tooltip:popover-open');
    return tooltip?.textContent.startsWith('Sampled') && tooltip.textContent !== previous;
  }, firstSample);
  assert.deepEqual(methods, ['GET', 'GET', 'automatic']);

  const slowRead = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  pendingRead = slowRead;
  try {
    await page.clock.fastForward(60_001);
    await bounded(slowRead.started.promise);
    fetched = quota(start + 120, 88);
    await refresh.click();
    await waitForQuota(12);
    assert.equal(methods.at(-1), 'POST');
  } finally {
    slowRead.release.resolve();
  }

  cached = quota(start, 40, true);
  fetched = quota(start + 120, 88, true);
  await page.clock.fastForward(60_001);
  await page.locator('#usage-note').getByText('The usage sample is out of date.', { exact: true }).waitFor();
  assert.match(await page.locator('#usage-codex-sample').textContent(), /Last recorded/);
  assert.equal(await page.locator('#usage-windows meter').getAttribute('value'), '12');
  assert.deepEqual(methods.slice(-2), ['GET', 'automatic']);

  const suspend = (hidden) => page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  const count = methods.length;
  await suspend(true);
  await page.clock.fastForward(120_001);
  assert.equal(methods.length, count);

  cached = quota(start + 300, 0);
  await suspend(false);
  await waitForQuota(100);
  await page.locator('#settings-close').click();
  const afterClose = methods.length;
  await page.clock.fastForward(180_001);
  assert.equal(methods.length, afterClose);
  assert.deepEqual(errors, []);
});

test('touch Usage shows sample time, refresh failure and recovery', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { browser, origin } = await fixture(t);
  const harness = await browserFixture(browser, origin, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const { page, errors } = await harness.page();
  const start = 1_800_000_000;
  let fail = true;
  await page.route('**/api/usage*', (route) => {
    const result = route.request().method() === 'GET' ? quota(start, 40) :
      fail ? { ...quota(start, 40, true), refresh_failed: true } : quota(start + 60, 70);
    return route.fulfill({ json: result });
  });
  await page.clock.install({ time: new Date(start * 1000) });
  await page.goto(origin);
  await page.locator('#modules').tap();
  await page.locator('#settings-trigger').tap();
  const heading = page.locator('#usage-codex-heading');
  const tooltip = page.locator('#workbench-tooltip:popover-open');
  await page.locator('#usage-windows meter[value="60"]').waitFor();
  await heading.tap();
  await tooltip.getByText(/^Sampled/).waitFor();
  await page.locator('#usage-refresh').tap();
  await page.locator('#usage-note').getByText(/Refresh failed/).waitFor();
  await heading.tap();
  await tooltip.getByText(/^Refresh failed\. Last recorded/).waitFor();
  fail = false;
  await page.locator('#usage-refresh').tap();
  await page.locator('#usage-windows meter[value="30"]').waitFor();
  assert.equal(await page.locator('#usage-note').textContent(), '');
  await heading.tap();
  await tooltip.getByText(/^Sampled/).waitFor();
  assert.deepEqual(errors, []);
});

for (const mobile of [false, true]) test(`Usage providers display availability and recover on ${mobile ? 'touch' : 'desktop'}`, { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { browser, origin } = await fixture(t);
  const harness = await browserFixture(browser, origin, mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {});
  const { page, errors } = await harness.page();
  const start = 1_800_000_000;
  let failed = true;
  await page.route('**/api/usage*', (route) => {
    const provider = new URL(route.request().url()).searchParams.get('provider');
    if (!provider) return route.fulfill({ json: quota(start, 40) });
    if (provider === 'traex' || failed) return route.fulfill({ json: { status: 'unavailable', reason: provider === 'traex' ? 'unsupported' : 'not_signed_in' } });
    return route.fulfill({ json: { status: 'ok', updated_at: start, windows: [{ label: 'Fixture window', remaining: 35 }] } });
  });
  await page.clock.install({ time: new Date(start * 1000) });
  await page.goto(origin); await page.locator('#modules').click(); await page.locator('#settings-trigger').click();
  const agy = page.locator('[data-provider="agy"]'), trae = page.locator('[data-provider="traex"]');
  await agy.getByText('CLI account is not signed in').waitFor();
  await trae.getByText('This CLI version does not expose quota').waitFor();
  assert.equal(await agy.locator('meter').count(), 0);
  failed = false;
  if (mobile) await page.locator('#usage-refresh').tap(); else await page.locator('#usage-refresh').click();
  await agy.locator('meter[value="35"]').waitFor();
  const title = agy.getByRole('heading', { name: 'AGY' });
  if (mobile) await title.tap(); else await title.hover();
  await page.locator('#workbench-tooltip:popover-open').getByText(/^Sampled/).waitFor();
  assert.deepEqual(errors, []);
});

for (const scenario of [
  { name: 'desktop', width: 1440, height: 900, locale: 'en-US', columns: 2, dark: false },
  { name: 'tablet', width: 768, height: 1024, locale: 'zh-CN', columns: 2, dark: false },
  { name: 'phone', width: 390, height: 844, locale: 'en-US', columns: 1, dark: true },
  { name: 'narrow phone', width: 320, height: 740, locale: 'zh-CN', columns: 1, dark: true },
]) test(`compact Usage preserves quota information on ${scenario.name}`, { skip: !playwright, timeout: 30_000 }, async (t) => {
  const { browser, origin } = await fixture(t, scenario.locale);
  const harness = await browserFixture(browser, origin, { locale: scenario.locale,
    viewport: { width: scenario.width, height: scenario.height }, isMobile: scenario.width < 500,
    hasTouch: scenario.width < 500, colorScheme: scenario.dark ? 'dark' : 'light', timezoneId: 'UTC' });
  const { page, errors } = await harness.page();
  const now = 1_800_000_000, reset = Date.UTC(2027, 11, 31, 23, 59) / 1_000;
  const longName = 'Model-with-a-deliberately-long-name-' + 'X'.repeat(45);
  await page.route('**/api/usage*', (route) => {
    const provider = new URL(route.request().url()).searchParams.get('provider');
    if (!provider) {
      const result = quota(now, 40);
      Object.assign(result.payload.rate_limits, {
        primary: { ...result.payload.rate_limits.primary, window_minutes: 300, resets_at: reset },
        secondary: { used_percent: 0, window_minutes: 10080 },
        individual_limit: { used_percent: 93, window_minutes: 15, resets_at: reset },
      });
      return route.fulfill({ json: result });
    }
    return route.fulfill({ json: { status: 'ok', updated_at: now, windows: [
      { label: provider === 'agy' ? 'Gemini Models · Weekly Limit Remaining' : longName, remaining: 23, resets_at: reset },
      { label: provider === 'agy' ? 'Gemini Models · Five Hour Limit Remaining' : 'Second model', remaining: 76, resets_at: provider === 'agy' ? null : reset },
      { label: 'A model without a reset time', remaining: 100 },
      { label: 'Another window', remaining: 7, resets_at: reset },
    ] } });
  });
  await page.clock.install({ time: new Date(now * 1000) });
  await page.goto(origin); await page.locator('#modules').click(); await page.locator('#settings-trigger').click();
  const grid = page.locator('[data-provider="traex"] .quota-grid');
  await grid.locator('meter[value="23"]').waitFor();
  await page.locator('[data-provider="agy"] meter').first().waitFor();
  await page.locator('#usage-windows meter').first().waitFor();
  const usage = page.locator('.settings-section.usage');
  assert.equal(await usage.locator('details.quota-row, .quota-row summary, .quota-detail').count(), 0);
  const layout = await usage.evaluate((section) => {
    const grids = [...section.querySelectorAll('.quota-grid')];
    const rows = [...section.querySelectorAll('.quota-row')];
    const times = [...section.querySelectorAll('time.quota-reset')];
    const scroller = section.closest('.settings-content');
    return {
      grids: grids.map((grid) => ({
        columns: getComputedStyle(grid).gridTemplateColumns.split(' ').length,
        meters: [...grid.querySelectorAll('meter')].map((meter) => {
          const { left, right, top } = meter.getBoundingClientRect();
          return { left, right, top };
        }),
      })),
      rowOverflow: rows.some((row) => row.scrollWidth > row.clientWidth + 1),
      timeWrap: times.some((time) => getComputedStyle(time).whiteSpace !== 'nowrap' || time.scrollHeight > time.clientHeight),
      overflow: scroller.scrollWidth - scroller.clientWidth,
    };
  });
  assert.equal(layout.grids.length, 3);
  const reference = layout.grids[0].meters;
  const trackWidth = reference[0].right - reference[0].left;
  for (const { columns, meters } of layout.grids) {
    assert.equal(columns, scenario.columns);
    for (const [index, meter] of meters.entries()) {
      const column = reference[index % columns];
      assert.ok(Math.abs(meter.right - meter.left - trackWidth) < 0.5, 'all tracks have the same width');
      assert.ok(Math.abs(meter.left - column.left) < 1 && Math.abs(meter.right - column.right) < 1,
        'meter edges align across rows and providers');
      if (columns === 2 && index % columns) {
        assert.ok(Math.abs(meter.top - meters[index - 1].top) < 1, 'paired meters align even when a label wraps');
      }
    }
  }
  assert.equal(layout.rowOverflow, false);
  assert.equal(layout.timeWrap, false);
  assert.ok(layout.overflow <= 1, JSON.stringify(layout));
  assert.deepEqual(await grid.locator('meter').evaluateAll((meters) => meters.map(({ value }) => value)), [23, 76, 100, 7]);
  const codex = usage.getByRole('heading', { name: 'Codex', exact: true });
  assert.equal(await codex.evaluate((title) => title.nextElementSibling.id), 'usage-windows');
  assert.equal(await usage.locator('.quota-legend').count(), 0);
  assert.equal(await usage.getByText(/^(Sampled|采样于)/).filter({ visible: true }).count(), 0);
  const source = usage.getByRole('img', { name: scenario.locale === 'zh-CN' ? '用量数据来源' : 'Usage data sources' });
  const descriptions = page.locator('#usage-source-details');
  const tooltip = page.locator('#workbench-tooltip:popover-open');
  const account = scenario.locale === 'zh-CN' ? /Codex 样本账户未经验证/ : /Codex sample account is unverified/;
  const sampled = scenario.locale === 'zh-CN' ? /^采样于/ : /^Sampled/;
  await descriptions.waitFor({ state: 'hidden' });
  assert.equal(await source.evaluate((element) => element.tagName), 'SPAN');
  assert.equal(await source.getAttribute('aria-describedby'), 'usage-source-details');
  if (scenario.width < 500) {
    await source.tap();
    await tooltip.getByText(account).waitFor();
    await source.tap();
    await tooltip.waitFor({ state: 'hidden' });
  } else {
    await source.hover();
    await tooltip.getByText(account).waitFor();
    await page.mouse.move(0, 0);
    await tooltip.waitFor({ state: 'hidden' });
    await page.locator('#usage-refresh').focus();
    await page.keyboard.press('Shift+Tab');
    assert.equal(await source.evaluate((element) => element === document.activeElement), true);
    await tooltip.getByText(account).waitFor();
    await page.keyboard.press('Escape');
    await tooltip.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#settings-dialog').evaluate((dialog) => dialog.open), true);
  }
  for (const name of ['Codex', 'AGY', 'TraeX']) {
    const title = usage.getByRole('heading', { name, exact: true });
    assert.equal(await title.getAttribute('aria-describedby'), 'usage-' + name.toLowerCase() + '-sample');
    if (scenario.width < 500) await title.tap(); else await title.hover();
    await tooltip.getByText(sampled).waitFor();
  }
  await page.locator('#settings-heading').click();
  await tooltip.waitFor({ state: 'hidden' });
  const row = grid.locator('.quota-row').first();
  const label = row.locator('.quota-label');
  const meter = row.locator('meter');
  const time = row.locator('time');
  assert.equal(await label.textContent(), longName);
  assert.ok((await meter.getAttribute('aria-label')).includes(longName));
  assert.ok((await meter.getAttribute('aria-valuetext')).includes('23'));
  assert.equal(await time.getAttribute('datetime'), new Date(reset * 1000).toISOString());
  if (scenario.locale === 'en-US') assert.match(await time.textContent(), /11:59\s+PM$/);
  assert.equal(await time.getAttribute('tabindex'), null);
  const height = await row.evaluate((element) => element.offsetHeight);
  await meter.click();
  assert.equal(await row.evaluate((element) => element.offsetHeight), height);
  assert.equal(await usage.locator('details.quota-row, .quota-row summary, .quota-detail').count(), 0);
  await tooltip.waitFor({ state: 'hidden' });
  assert.equal(await label.getAttribute('tabindex'), '0');
  if (scenario.width < 500) await label.tap(); else await label.hover();
  await tooltip.getByText(longName, { exact: true }).waitFor();
  const shortWithoutReset = page.locator('[data-provider="agy"] .quota-row').nth(1).locator('.quota-label');
  assert.equal(await shortWithoutReset.textContent(), scenario.locale === 'zh-CN' ? 'Gemini · 5小时' : 'Gemini · 5h');
  if (scenario.width < 500) await shortWithoutReset.tap(); else await shortWithoutReset.hover();
  await tooltip.getByText('Gemini Models · Five Hour Limit Remaining', { exact: true }).waitFor();
  assert.match(await grid.locator('.quota-row').nth(2).locator('.quota-reset').ariaSnapshot(),
    scenario.locale === 'zh-CN' ? /重置时间不可用/ : /Reset time unavailable/);
  if (scenario.width === 390) {
    // A larger text size can exceed the fixed time column without changing its width.
    await page.addStyleTag({ content: '.quota-row time.quota-reset { font-size: 22px; }' });
    await grid.locator('time[tabindex="0"]').first().waitFor();
    await time.tap();
    await tooltip.getByText(await time.getAttribute('aria-label'), { exact: true }).waitFor();
  }
  if (process.env.WORKBENCH_USAGE_SCREENSHOTS) {
    await page.locator('.settings-section.usage').screenshot({ path: join(process.env.WORKBENCH_USAGE_SCREENSHOTS, scenario.name.replaceAll(' ', '-') + '.png') });
  }
  assert.deepEqual(errors, []); await harness.context.close();
});

test('Usage viewers and denied refreshes fall back to read-only polling', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { browser, origin } = await fixture(t);
  const start = 1_800_000_000;
  for (const role of ['viewer', 'operator']) {
    const harness = await browserFixture(browser, origin);
    const { page, errors } = await harness.page();
    const methods = [];
    let cached = quota(start - 700, 40, true);
    await page.route('**/api/session', (route) => route.fulfill({ json: { authenticated: true, role, nodes: ['local'] } }));
    await page.route('**/api/usage*', (route) => {
      if (new URL(route.request().url()).searchParams.has('provider')) return route.fulfill({ json: { status: 'unavailable', reason: 'not_installed' } });
      const method = route.request().method();
      methods.push(method);
      return method === 'GET' ? route.fulfill({ json: cached })
        : route.fulfill({ status: 403, json: { error: 'Access denied' } });
    });
    await page.clock.install({ time: new Date(start * 1_000) });
    await page.goto(origin);
    await page.locator('#modules').click();
    await page.locator('#settings-trigger').click();
    await page.locator('#usage-windows meter[value="60"]').waitFor();
    await page.locator('#usage-refresh').waitFor({ state: 'hidden' });
    const initial = role === 'viewer' ? ['GET'] : ['GET', 'POST', 'GET'];
    if (role === 'operator') await page.waitForFunction(() => !document.querySelector('#usage-refresh').disabled);
    cached = quota(start + 60, 70);
    await page.clock.fastForward(60_001);
    await page.locator('#usage-windows meter[value="30"]').waitFor();
    assert.deepEqual(methods, [...initial, 'GET']);
    assert.deepEqual(errors, []);
    await harness.context.close();
  }
});

test('browser confirms each external image or iframe and keeps local attachments', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { browser, origin } = await fixture(t);
  const harness = await browserFixture(browser, origin);
  await harness.context.addInitScript(() => {
    if (window === window.top) localStorage.setItem('workbench.link-opening', 'iframe');
  });
  const { page, errors } = await harness.page();
  await openChat(page, origin);
  await readyImage(page.getByAltText('Inline attachment'));
  await readyImage(page.locator('#messages img[src^="/api/history-image?"]'));
  assert.deepEqual(harness.external, []);

  const chat = page.getByRole('button', { name: 'Chat image · Load image from privacy.example', exact: true });
  await chat.evaluate((button) => button.click());
  assert.deepEqual(harness.external, []);
  await chat.click();
  await readyImage(page.getByAltText('Chat image'));
  assert.deepEqual(harness.external, [{ path: '/chat.png', referer: undefined }]);

  await page.getByRole('link', { name: 'Workspace Markdown' }).click();
  await readyImage(page.locator('img[alt="Workspace attachment"][src]'));
  const diagram = page.locator('img[alt="Workspace diagram"]');
  await readyImage(diagram);
  assert.equal(await diagram.evaluate((image) => image.naturalWidth), 12);
  assert.match(await diagram.getAttribute('src'), /^data:image\/svg\+xml;base64,/);
  assert.deepEqual([...harness.returned], ['/fixture/note.md', '/fixture/local.png', '/fixture/diagrams/network map.svg']);
  assert.equal(harness.external.length, 1);
  await page.getByRole('button', { name: 'File image · Load image from privacy.example' }).click();
  await readyImage(page.getByAltText('File image'));

  await page.getByRole('link', { name: 'External Markdown' }).click();
  const frame = page.frameLocator('iframe[title="External Markdown"]');
  const articleImage = frame.getByRole('button', { name: 'Article image · Load image from privacy.example' });
  await articleImage.waitFor();
  assert.equal(harness.external.length, 2);
  await articleImage.click();
  await readyImage(frame.getByAltText('Article image'));

  await page.getByRole('link', { name: 'Reader article' }).click();
  const reader = page.frameLocator('iframe[title="Reader article"]');
  const readerImage = reader.getByRole('button', { name: 'Reader image · Load image from privacy.example' });
  await readerImage.waitFor();
  assert.equal(harness.external.length, 3);
  await readerImage.click();
  await readyImage(reader.getByAltText('Reader image'));

  await page.getByRole('link', { name: 'External page' }).click();
  const loadPage = page.getByRole('button', { name: 'Load external page from privacy.example' });
  await loadPage.waitFor();
  assert.equal(await page.locator('iframe[title="External page"]').count(), 0);
  assert.deepEqual(harness.external.map(({ path }) => path), ['/chat.png', '/file.png', '/article.png', '/reader.png']);
  await loadPage.click();
  await page.frameLocator('iframe[title="External page"]').locator('img').waitFor();
  const expected = ['/chat.png', '/file.png', '/article.png', '/reader.png', '/frame', '/iframe-image.png'];
  assert.deepEqual(harness.external.map(({ path }) => path), expected);

  await page.locator('#modules').click();
  await page.locator('#sheet-body').getByRole('button', { name: 'Tasks', exact: true }).click();
  await page.getByText('Private task title', { exact: true }).click();
  const taskImage = page.getByRole('button', { name: 'Task image · Load image from privacy.example' });
  await taskImage.waitFor();
  assert.deepEqual(harness.external.map(({ path }) => path), expected);
  await taskImage.click();
  await readyImage(page.getByAltText('Task image'));
  assert.deepEqual(harness.external.map(({ path }) => path), [...expected, '/task.png']);
  assert.ok(harness.external.every(({ referer }) => !referer));
  assert.deepEqual(harness.unexpected, []);
  assert.deepEqual(errors, []);
});

test('empty chat Backspace removes the last draft image without affecting text or IME input', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { browser, origin } = await fixture(t);
  const harness = await browserFixture(browser, origin);
  const { page, errors } = await harness.page();
  await openChat(page, origin);
  await page.locator('#messages').getByText('Private history image', { exact: true }).click({ button: 'right' });
  await page.getByRole('button', { name: 'Reply with quote', exact: true }).click();
  const quote = page.locator('#draft-quote').getByText('Private history image');
  await quote.waitFor();
  const input = page.locator('#chat-input');
  const images = page.locator('#draft-images img');
  await input.fill('t');
  const names = ['first.png', 'second.png', 'last.png'];
  await page.locator('#image-picker').setInputFiles(names.map((name) => ({
    name, mimeType: 'image/png', buffer: Buffer.from(image, 'base64'),
  })));
  await images.last().waitFor();
  const attached = () => images.evaluateAll((elements) => elements.map((element) => element.alt));
  assert.deepEqual(await attached(), names);
  // Force overflow so keyboard navigation exercises both clipping edges.
  const strip = page.locator('#draft-images');
  await strip.evaluate((el) => { el.style.width = '140px'; });
  for (const index of [2, 0]) {
    await strip.locator('.remove-image').nth(index).press('Shift+Tab');
    const inset = await strip.locator('.image-preview').nth(index).evaluate((el) => {
      const bounds = el.closest('#draft-images').getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      return el.matches(':focus-visible') && ring > 0 && Math.min(rect.left - bounds.left,
        bounds.right - rect.right, rect.top - bounds.top, bounds.bottom - rect.bottom) >= ring;
    });
    assert.ok(inset, 'the entire keyboard focus ring must fit inside the attachment strip');
  }
  await input.press('End');
  await input.press('Backspace');
  assert.equal(await input.inputValue(), '');
  assert.deepEqual(await attached(), names);
  await input.dispatchEvent('compositionstart');
  await input.press('Backspace');
  assert.deepEqual(await attached(), names);
  await input.dispatchEvent('compositionend');
  await input.press('Backspace');
  assert.deepEqual(await attached(), names.slice(0, -1));
  assert.equal(await input.evaluate((element) => element === document.activeElement), true);
  assert.equal(await quote.isVisible(), true);
  await page.reload();
  await openChat(page, origin);
  await images.last().waitFor();
  assert.deepEqual(await attached(), names.slice(0, -1));
  await quote.waitFor();
  assert.deepEqual(errors, []);
});

async function seedDraft(page) {
  const input = page.locator('#chat-input');
  await input.fill('Private draft');
  await page.locator('#image-picker').setInputFiles({ name: 'private-image.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64') });
  await page.locator('#draft-images img').waitFor();
  const [form, imageRow, entry] = await Promise.all(
    ['#chat-form', '#draft-images', '#chat-input'].map((selector) => page.locator(selector).boundingBox()));
  assert.ok(imageRow.y > form.y && imageRow.y + imageRow.height <= entry.y);
  await page.locator('#send').click();
  await page.waitForFunction((prefix) => Object.keys(localStorage).some((key) =>
    key.startsWith(prefix + 'delivery/') && JSON.parse(localStorage.getItem(key)).state === 'failed'), chatPrefix);
  await page.evaluate(({ key, prefix }) => {
    localStorage.setItem(prefix + 'settings/' + key, JSON.stringify({ model: 'private-model' }));
    localStorage.setItem('workbench.link-opening', 'balanced');
    const draft = JSON.parse(localStorage.getItem(prefix + 'draft/' + key));
    draft.quote = { id: 1, role: 'user', excerpt: 'Private quote' };
    localStorage.setItem(prefix + 'draft/' + key, JSON.stringify(draft));
  }, { key, prefix: chatPrefix });
}

async function assertCleared(page, { startup = false } = {}) {
  await page.locator(startup ? '#session-startup' : '#login').waitFor();
  if (startup) assert.equal(await page.locator('#login').isHidden(), true);
  assert.deepEqual(await page.evaluate((prefix) => ({
    text: document.body.innerText.includes('Private'),
    hidden: document.body.textContent.includes('Private'),
    input: document.querySelector('#chat-input').value,
    attachments: document.querySelectorAll('#draft-images img, #outgoing-messages img, .image-viewer, .link-page').length,
    keys: Object.keys(localStorage).filter((key) => key.startsWith(prefix)),
    preference: localStorage.getItem('workbench.link-opening'),
    history: history.state,
    navigationKeys: Object.keys(sessionStorage).filter((key) => key.startsWith('workbench.navigation-v1/')),
    path: location.pathname,
  }), chatPrefix), { text: false, hidden: false, input: '', attachments: 0, keys: [], preference: 'balanced',
    history: null, navigationKeys: [], path: '/' });
}

test('workspace HTML renders in an isolated frame with its local images', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const harness = await browserFixture(browser, origin);
  const { page, errors } = await harness.page();
  try {
    await openChat(page, origin);
    await page.locator('#messages').getByRole('link', { name: 'Workspace HTML' }).click();
    const iframe = page.locator('#link-pages iframe');
    const frame = iframe.contentFrame();
    const heading = frame.getByRole('heading', { name: 'Workspace report' });
    await heading.waitFor();
    assert.equal(await heading.evaluate((node) => getComputedStyle(node).color), 'rgb(10, 20, 30)');
    await readyImage(frame.getByRole('img', { name: 'Report attachment' }));
    assert.equal(await iframe.evaluate((node) => node.sandbox.contains('allow-scripts')), false);
    assert.equal(await frame.locator('script').count(), 0);
    assert.equal(await frame.getByRole('img', { name: 'External image' }).getAttribute('src'), null);
    await frame.getByRole('link', { name: 'Conclusion' }).click();
    assert.equal(await frame.locator('body').evaluate(() => location.hash), '#conclusion');
    assert.deepEqual(harness.external, []);
    assert.deepEqual(errors, []);
  } finally { await harness.context.close(); }
});

test('Command-W closes the focused preview tab or chat view and keeps the chat draft', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const harness = await browserFixture(browser, origin);
  await harness.context.addInitScript(() => {
    if (window === window.top) Object.defineProperty(navigator, 'userAgentData', { value: { platform: 'macOS' } });
  });
  const { page, errors } = await harness.page();
  const links = page.locator('#messages');
  const panel = page.locator('#link-panel');
  const chat = page.locator('#chat');
  const input = page.locator('#chat-input');
  await page.routeWebSocket('**/api/terminal?*', (socket) => {
    socket.send(JSON.stringify({ initial: '', cols: 80, rows: 24, writable: false }));
  });
  try {
    await openChat(page, origin);
    await input.fill('Keep typing later');
    await links.getByRole('link', { name: 'Workspace Markdown', exact: true }).click();
    await page.locator('#chat-header-terminal').click();
    await panel.locator('.side-terminal').waitFor();
    await panel.getByRole('button', { name: 'Enable input' }).waitFor();
    const compactTabs = panel.locator('#link-tab-trigger');
    if (await compactTabs.isVisible()) {
      await compactTabs.click();
      const choices = panel.locator('.link-tab-options .link-tab-title');
      await choices.nth(1).waitFor();
      assert.equal(await choices.count(), 2);
      await page.keyboard.press('Escape');
      await choices.first().waitFor({ state: 'hidden' });
    } else assert.equal(await panel.getByRole('tab').count(), 2);
    assert.equal(await chat.isVisible(), true);
    await page.keyboard.press('Meta+w');
    await panel.getByRole('heading', { name: 'File preview' }).waitFor();
    assert.equal(await panel.locator('.side-terminal').count(), 0);
    await links.getByRole('link', { name: 'Workspace HTML', exact: true }).click();
    const html = panel.frameLocator('iframe[title="index.html"]');
    await html.getByRole('link', { name: 'Conclusion' }).focus();
    await page.keyboard.press('Meta+w');
    await panel.getByRole('heading', { name: 'File preview' }).waitFor();
    assert.equal(await panel.locator('iframe[title="index.html"]').count(), 0);
    await chat.waitFor();

    await links.getByRole('link', { name: 'Reader article', exact: true }).click();
    const reader = panel.frameLocator('iframe[title="Reader article"]');
    await reader.locator('main').focus();
    await page.keyboard.press('Meta+w');
    await panel.getByRole('heading', { name: 'File preview' }).waitFor();
    assert.equal(await panel.locator('iframe[title="Reader article"]').count(), 0);

    await panel.getByRole('tabpanel').focus();
    await page.keyboard.press('Meta+w');
    await panel.waitFor({ state: 'hidden' });
    await chat.waitFor();

    await links.getByRole('link', { name: 'Workspace Markdown', exact: true }).click();
    await input.focus();
    await page.keyboard.press('Meta+w');
    await chat.waitFor({ state: 'hidden' });
    await panel.waitFor({ state: 'hidden' });
    await page.locator('#workspace-welcome').waitFor();
    await openChat(page, origin);
    assert.equal(await input.inputValue(), 'Keep typing later');
    assert.deepEqual(errors, []);
  } finally { await harness.context.close(); }
});

test('Agent detail actions flow to the right as panels and their controls appear or disappear', {
  skip: !playwright, timeout: 55_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  for (const width of [1440, 1000, 320, 390]) {
    const mobile = width < 768;
    const harness = await browserFixture(browser, origin, {
      viewport: { width, height: 844 }, isMobile: mobile, hasTouch: mobile,
    });
    try {
      const { page, errors } = await harness.page();
      await openChat(page, origin);
      const panel = page.locator('#link-panel');
      const toggle = page.locator('#toggle-link-panel');
      const terminal = page.locator('#chat-header-terminal');
      const menu = page.locator('#chat-menu');
      const link = page.locator('#messages').getByRole('link', { name: 'Workspace Markdown', exact: true });
      const actionLayout = () => page.locator('.detail-bar').evaluate((header) => {
        const gap = parseFloat(getComputedStyle(header).columnGap);
        const right = header.getBoundingClientRect().right - parseFloat(getComputedStyle(header).paddingRight);
        const buttons = [...header.querySelectorAll(':scope > button:not(#back)')];
        return { gap, right, buttons: buttons.filter((button) => button.getClientRects().length)
          .map((button) => ({ id: button.id, ...button.getBoundingClientRect().toJSON() })) };
      });
      const assertFlow = ({ gap, right, buttons }) => {
        assert.ok(Math.abs(buttons.at(-1).right - right) < 1);
        for (let i = 1; i < buttons.length; i++) assert.ok(Math.abs(buttons[i].left - buttons[i - 1].right - gap) < 1);
      };
      await toggle.waitFor({ state: 'hidden' });
      assert.equal(await toggle.evaluate((button) => button.getClientRects().length), 0);
      assert.equal(await page.getByRole('button', { name: 'Open right panel', exact: true }).count(), 0);
      await menu.waitFor();
      assert.equal(await terminal.isVisible(), true);
      const emptyLayout = await actionLayout();
      assertFlow(emptyLayout);
      assert.equal(emptyLayout.buttons.at(-1).id, 'chat-menu');

      const back = page.locator('#detail #back');
      await back.evaluate((button) => { button.hidden = true; });
      try {
        assert.equal(await back.evaluate((button) => button.getClientRects().length), 0);
        assertFlow(await actionLayout());
      } finally { await back.evaluate((button) => { button.hidden = false; }); }

      if (mobile) await link.tap();
      else await link.press('Enter');
      await panel.getByRole('heading', { name: 'File preview' }).waitFor();
      if (width === 1000) {
        await page.locator('#workspace[data-layout="preview"]').waitFor();
        assert.equal(await page.locator('#list').isVisible(), false);
        assertFlow(await actionLayout());
      }
      if (mobile) await panel.getByRole('button', { name: 'Back to conversation' }).tap();
      else await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'hidden' });
      const reopen = page.getByRole('button', { name: 'Open right panel', exact: true });
      await reopen.waitFor();
      assert.equal(await reopen.getAttribute('aria-expanded'), 'false');
      const withPreview = await actionLayout();
      assertFlow(withPreview);
      assert.equal(withPreview.buttons.at(-1).id, 'toggle-link-panel');
      assert.ok(Math.abs(emptyLayout.buttons.at(-1).right - withPreview.buttons.at(-2).right
        - withPreview.buttons.at(-1).width - withPreview.gap) < 1);
      if (mobile) await reopen.tap();
      else await reopen.press('Enter');
      await panel.getByRole('heading', { name: 'File preview' }).waitFor();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      const openEntry = await page.evaluate(() => history.state.workbench);
      const close = panel.getByRole('button', { name: 'Close Workspace Markdown' });
      if (mobile) await close.tap();
      else await close.press('Enter');
      await panel.waitFor({ state: 'hidden' });
      await toggle.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement.id === 'detail-name');
      await page.waitForFunction((reference) => history.state.workbench !== reference, openEntry);
      await page.goForward();
      assert.equal(await panel.isVisible(), false);
      assert.equal(await toggle.isVisible(), false);
      assert.equal(await terminal.isVisible(), true);
      assertFlow(await actionLayout());
      assert.deepEqual(errors, []);
    } finally { await harness.context.close(); }
  }
});

test('right panel tabs support middle click and scoped tab actions', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const harness = await browserFixture(browser, origin);
  const { page, errors } = await harness.page();
  const panel = page.locator('#link-panel');
  const links = page.locator('#messages');
  const tabs = panel.locator('#link-tabs .link-tab-title');
  const tab = (name) => tabs.filter({ hasText: name });
  const open = (name) => links.getByRole('link', { name, exact: true }).click();
  const selected = () => panel.locator('#link-tabs [aria-selected="true"]').textContent();
  const action = (name) => page.getByRole('button', { name, exact: true });
  try {
    await page.setViewportSize({ width: 1900, height: 900 });
    await openChat(page, origin);
    await open('Workspace Markdown');
    await panel.getByRole('link', { name: 'Open workspace diagram' }).click();
    await readyImage(panel.locator('img.workspace-file-image[alt="network map.svg"]'));
    await open('External Markdown');
    assert.equal(await selected(), 'External Markdown');

    await panel.locator('iframe[title="External Markdown"]').focus();
    await tab('Open workspace diagram').click({ button: 'middle' });
    assert.equal(await tabs.count(), 2);
    assert.equal(await selected(), 'External Markdown');
    assert.equal(await page.evaluate(() => document.activeElement.title), 'External Markdown');

    await tab('External Markdown').click({ button: 'right' });
    await action('Close other tabs').waitFor();
    assert.equal(await action('Close tabs to the right').count(), 0);
    await action('Copy link').waitFor();
    await page.locator('.sheet').getByRole('link', { name: 'Open in browser' }).waitFor();
    const tabMenu = await page.locator('#sheet-body .sheet-row').allTextContents();
    assert.ok(tabMenu.findIndex((label) => label.includes('Copy link')) < tabMenu.findIndex((label) => label.includes('Close tab')));
    await page.keyboard.press('Escape');

    await tab('Workspace Markdown').click();
    await panel.getByRole('link', { name: 'Open workspace diagram' }).click();
    await tab('Workspace Markdown').click({ button: 'middle' });
    await tab('External Markdown').click({ button: 'middle' });
    assert.equal(await selected(), 'Open workspace diagram');
    await open('Workspace Markdown');
    await open('External Markdown');
    await tab('Workspace Markdown').click({ button: 'right' });
    await action('Close tabs to the right').click();
    assert.deepEqual(await tabs.allTextContents(), ['Open workspace diagram', 'Workspace Markdown']);
    assert.equal(await selected(), 'Workspace Markdown');

    await tab('Open workspace diagram').click({ button: 'right' });
    await action('Close other tabs').click();
    assert.equal(await selected(), 'Open workspace diagram');

    await open('Workspace Markdown');
    await open('External Markdown');
    await page.setViewportSize({ width: 1000, height: 900 });
    const pickerTrigger = panel.locator('#link-tab-trigger');
    const picker = panel.locator('#link-tab-picker');
    await pickerTrigger.click();
    await picker.getByRole('button', { name: 'Workspace Markdown', exact: true }).click({ button: 'middle' });
    assert.equal(await selected(), 'External Markdown');
    if (!(await picker.isVisible())) await pickerTrigger.click();
    await picker.getByRole('button', { name: 'External Markdown', exact: true }).click({ button: 'right' });
    await action('Close tab').click();
    assert.deepEqual(await tabs.allTextContents(), ['Open workspace diagram']);
    await tab('Open workspace diagram').click({ button: 'right' });
    await action('Close tab').click();
    await panel.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  } finally { await harness.context.close(); }
});

for (const mobile of [false, true]) test(`relative history links keep their source on ${mobile ? 'mobile' : 'desktop'}`, {
  skip: !playwright, timeout: 25_000,
}, async (t) => {
  const { origin, browser } = await fixture(t);
  const harness = await browserFixture(browser, origin, mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {});
  const { page } = await harness.page();
  const path = './members/executor/report.csv';
  const requests = [];
  try {
    await page.route('**/api/history?*', (route) => route.fulfill({ json: { before: null, messages: [
      { id: 41, role: 'assistant', text: 'Private response\n\n[Original report](' + path + ')' },
      { id: 49, role: 'assistant', text: '[Later report](' + path + ')' },
    ] } }));
    await page.route('**/api/file-preview', (route) => {
      const input = route.request().postDataJSON();
      requests.push(input);
      const report = input.message === 41 ? 'original report body' : 'later report body';
      return route.fulfill({ json: { path: '/fixture/report.csv', name: 'report.csv', mime: 'text/plain',
        content: Buffer.from(report).toString('base64') } });
    });
    await openChat(page, origin);
    const panel = page.locator('#link-panel');
    for (const [label, body] of [['Original report', 'original report body'], ['Later report', 'later report body']]) {
      const link = page.locator('#messages').getByRole('link', { name: label });
      if (mobile) await link.tap(); else await link.click();
      await panel.getByText(body, { exact: true }).waitFor();
      if (mobile) await panel.getByRole('button', { name: 'Back to conversation' }).tap();
    }
    const target = { node: 'local', agent: agent.id, thread, pane: agent.pane.key, path };
    assert.deepEqual(requests, [{ ...target, message: 41 }, { ...target, message: 49 }]);
  } finally { await harness.context.close(); }
});

test('workspace files can refresh in their existing tab or by reopening the link', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const directory = await mkdtemp(join(tmpdir(), 'wb-preview-refresh-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'note.md');
  const harness = await browserFixture(browser, origin);
  const { page, errors } = await harness.page();
  let reads = 0;
  await page.route('**/api/file-preview', async (route) => {
    if (route.request().postDataJSON().path !== '/fixture/note.md') return route.fallback();
    reads++;
    return route.fulfill({ json: await readWorkspaceFile(filename, directory) });
  });
  const panel = page.locator('#link-panel');
  const tab = panel.getByRole('tab', { name: 'Workspace Markdown', exact: true });
  const fileLink = page.locator('#messages').getByRole('link', { name: 'Workspace Markdown', exact: true });
  const reload = async () => {
    await tab.click({ button: 'right' });
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  };
  try {
    await page.setViewportSize({ width: 1900, height: 900 });
    await writeFile(filename, '# Original file');
    await openChat(page, origin);
    await fileLink.click();
    await panel.getByRole('heading', { name: 'Original file' }).waitFor();
    const previewId = await tab.getAttribute('aria-controls');

    await page.locator('#messages').getByRole('link', { name: 'External Markdown' }).click();
    await writeFile(filename, '# Refreshed file');
    await reload();
    const preview = panel.locator('#' + previewId);
    await preview.getByText('Refreshed file', { exact: true }).waitFor({ state: 'attached' });
    assert.equal(await preview.isVisible(), false);
    assert.equal(await panel.getByRole('tab', { name: 'External Markdown' }).getAttribute('aria-selected'), 'true');
    await tab.click();
    await panel.getByRole('heading', { name: 'Refreshed file' }).waitFor();
    assert.equal(reads, 2);

    await writeFile(filename, '# Reopened file');
    await fileLink.click();
    await panel.getByRole('heading', { name: 'Reopened file' }).waitFor();
    assert.equal(await tab.count(), 1);
    assert.equal(await tab.getAttribute('aria-controls'), previewId);
    assert.equal(reads, 3);
    assert.deepEqual(errors, []);
  } finally { await harness.context.close(); }
});

test('archive directories expand and open files in the link panel, alongside the download action', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const harness = await browserFixture(browser, origin);
  const { page, errors } = await harness.page();
  try {
    await openChat(page, origin);
    await page.locator('#messages').getByRole('link', { name: 'Workspace ZIP' }).click();
    const directory = page.getByRole('region', { name: 'Archive contents' });
    await directory.getByRole('button', { name: 'README.md' }).press('Enter');
    await page.getByRole('heading', { name: 'Archive README' }).waitFor();
    await readyImage(page.getByAltText('Archive image'));
    await readyImage(page.getByAltText('Archive diagram'));
    await page.getByRole('tab', { name: 'README.md', exact: true }).click({ button: 'right' });
    await page.getByRole('button', { name: 'Close tab', exact: true }).click();
    const result = directory.getByRole('button', { name: 'result.txt' });
    assert.equal(await result.isVisible(), false);
    const folder = directory.locator('summary').getByText('reports', { exact: true });
    await folder.click();
    await result.click();
    const content = page.locator('#link-pages .workspace-file-text');
    await content.getByText('Archive result', { exact: true }).waitFor();
    harness.replaceArchive();
    const tabs = page.locator('#link-panel');
    const resultTab = tabs.getByRole('tab', { name: 'result.txt', exact: true });
    await resultTab.click({ button: 'right' });
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await content.getByText('Updated archive result', { exact: true }).waitFor();

    // After reopening the changed archive, the entry still uses the same tab.
    await page.locator('#messages').getByRole('link', { name: 'Workspace ZIP' }).click();
    await folder.click();
    await result.click();
    await content.getByText('Updated archive result', { exact: true }).waitFor();
    assert.equal(await resultTab.count(), 1);
    await page.getByRole('button', { name: 'Close result.txt' }).click();
    assert.equal(await result.isVisible(), true);
    await folder.click();
    await result.waitFor({ state: 'hidden' });
    await page.locator('#link-pages').getByRole('button', { name: 'Download file' }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await harness.context.close(); }
});

test('file types without a preview can be downloaded from the link panel', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  const harness = await browserFixture(browser, origin);
  const { page, errors } = await harness.page();
  try {
    await openChat(page, origin);
    await page.locator('#messages').getByRole('link', { name: 'Damaged archive' }).click();
    const ready = page.waitForEvent('download');
    await page.locator('#link-pages').getByRole('button', { name: 'Download file' }).click();
    const download = await ready;
    assert.equal(download.suggestedFilename(), '报告.zip');
    assert.deepEqual(await readFile(await download.path()), archive);
    assert.deepEqual(harness.external, []);
    assert.deepEqual(errors, []);
  } finally { await harness.context.close(); }
});

test('browser keeps drafts across refresh and outages, and clears every signed-in tab at revocation', { skip: !playwright, timeout: 35_000 }, async (t) => {
  const { browser, origin } = await fixture(t);
  const harness = await browserFixture(browser, origin);
  const { page, errors } = await harness.page();
  await openChat(page, origin);
  await seedDraft(page);
  const expansionKey = 'workbench.navigation-v1/sidebar-expansion';
  await page.evaluate((key) => {
    const access = localStorage.getItem('workbench.session-view');
    localStorage.setItem(key, JSON.stringify({ access, expansion: { teams: ['local/fixture'] } }));
  }, expansionKey);
  await page.reload();
  await openChat(page, origin);
  assert.equal(await page.locator('#chat-input').inputValue(), 'Private draft');
  const form = page.locator('#chat-form');
  const quote = form.locator('#draft-quote');
  const images = form.locator('#draft-images');
  await images.locator('img').waitFor();
  await quote.getByText('Private quote').waitFor();
  const [frame, quoteRow, imageRow, inputRow] = await Promise.all(
    [form, quote, images, form.locator('.composer-input-row')].map((row) => row.boundingBox()));
  assert.ok(frame.y < quoteRow.y && quoteRow.y + quoteRow.height <= imageRow.y
    && imageRow.y + imageRow.height <= inputRow.y && inputRow.y + inputRow.height < frame.y + frame.height);
  await quote.locator('#cancel-quote').click();
  await quote.waitFor({ state: 'hidden' });
  assert.equal(await images.locator('img').count(), 1);
  assert.equal(await form.locator('textarea').inputValue(), 'Private draft');
  await page.locator('#messages').getByText('Private history image', { exact: true }).click({ button: 'right' });
  await page.getByRole('button', { name: 'Reply with quote', exact: true }).click();
  await quote.getByText('Private history image').waitFor();
  assert.deepEqual(Object.keys(await page.evaluate(() => history.state)), ['workbench']);

  const sibling = await harness.page();
  await openChat(sibling.page, origin);
  await page.locator('#messages').getByRole('link', { name: 'Workspace Markdown', exact: true }).click();
  await page.locator('#link-panel').getByRole('heading', { name: 'File preview' }).waitFor();
  await page.locator('#close-link-panel').click();
  const reopen = page.getByRole('button', { name: 'Open right panel', exact: true });
  await reopen.waitFor();
  harness.session('offline');
  await page.locator('#connection-overlay').waitFor({ timeout: 12_000 });
  assert.equal(await reopen.isVisible(), true);
  assert.equal(await sibling.page.locator('#toggle-link-panel').isVisible(), false);
  assert.equal(await page.locator('#chat-input').inputValue(), 'Private draft');
  assert.ok(await page.evaluate((key) => localStorage.getItem(key), expansionKey));
  assert.equal(await page.locator('#messages').getByText('Private response').count(), 1);
  assert.equal(await page.evaluate((key) => Boolean(localStorage.getItem(key)), chatPrefix + 'draft/' + key), true);

  harness.session('valid');
  await page.locator('#connection-overlay').waitFor({ state: 'hidden' });
  await reopen.click();
  await page.locator('#link-panel').getByRole('heading', { name: 'File preview' }).waitFor();
  await page.locator('#close-link-panel').click();
  const viewerButton = page.locator('#draft-images .image-preview');
  await viewerButton.press('Enter');
  await page.locator('.image-viewer[open]').waitFor();
  harness.session('revoked');
  await assertCleared(page);
  await assertCleared(sibling.page);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), expansionKey), null);
  await page.goBack();
  await page.waitForFunction(() => history.state === null);
  await page.reload();
  await assertCleared(page);
  assert.deepEqual([...errors, ...sibling.errors], []);
});

test('browser clears before logout reaches the server and aborts a pending retry', { skip: !playwright, timeout: 30_000 }, async (t) => {
  const { browser, origin } = await fixture(t);
  const harness = await browserFixture(browser, origin);
  const { page, errors } = await harness.page();
  await openChat(page, origin);
  harness.setPrompt((route) => route.fulfill({ status: 409, json: { error: 'Terminal input is busy', code: 'terminal_input_busy' } }));
  await seedDraft(page);
  const promptStarted = Promise.withResolvers();
  const logoutStarted = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let logoutRequests = 0;
  harness.setPrompt(async (route) => {
    promptStarted.resolve();
    await finish.promise;
    await route.fulfill({ json: { error: 'Private late error' }, status: 502 }).catch(() => {});
  });
  harness.setLogout(async (route) => {
    logoutRequests++;
    logoutStarted.resolve();
    await finish.promise;
    harness.session('revoked');
    await route.fulfill({ json: {} });
  });
  try {
    await page.locator('#send').click();
    await bounded(promptStarted.promise);
    await page.locator('#modules').click();
    await page.locator('#settings-trigger').click();
    await page.locator('#key-list').getByText('Private passkey label').waitFor();
    await page.locator('#signout').click();
    await bounded(logoutStarted.promise);
    await assertCleared(page);
    assert.equal(await page.locator('#passkey').isDisabled(), true);
    const sibling = await harness.page();
    const siblingProbe = sibling.page.waitForResponse('**/api/session');
    await sibling.page.goto(origin);
    await siblingProbe;
    await assertCleared(sibling.page, { startup: true });
    assert.equal(logoutRequests, 1);
    assert.deepEqual(sibling.errors, []);
  } finally { finish.resolve(); }
  await page.waitForFunction(() => !localStorage.getItem('workbench.logout-pending'));
  await assertCleared(page);
  assert.deepEqual(errors, []);
});

test('browser can sign out during an outage and finishes server logout after reload', { skip: !playwright, timeout: 25_000 }, async (t) => {
  const { browser, origin } = await fixture(t);
  const harness = await browserFixture(browser, origin);
  const { page, errors } = await harness.page();
  await openChat(page, origin);
  await seedDraft(page);
  harness.session('offline');
  await page.locator('#disconnected-signout').click({ timeout: 12_000 });
  await assertCleared(page);
  assert.equal(await page.locator('#passkey').isDisabled(), true);
  await page.reload();
  await assertCleared(page, { startup: true });
  harness.session('valid');
  await page.waitForFunction(() => !localStorage.getItem('workbench.logout-pending'));
  await page.locator('#connection-overlay').waitFor({ state: 'hidden' });
  await assertCleared(page);
  assert.equal(await page.locator('#passkey').isDisabled(), false);
  assert.deepEqual(errors, []);
});

test('gateway loss needs three consecutive transport failures; HTTP and session errors stay separate',
  { skip: !playwright, timeout: 45_000 }, async (t) => {
    const { browser, origin } = await fixture(t);
    const harness = await browserFixture(browser, origin);
    const { page, errors } = await harness.page();
    await openChat(page, origin);
    const overlay = page.locator('#connection-overlay');
    const chat = page.locator('#chat-input');
    const sessionURL = origin + '/api/session';
    const healthURL = origin + '/healthz';
    const healthFailure = () => page.waitForEvent('requestfailed', {
      predicate: (request) => request.url() === healthURL, timeout: 9000,
    });
    const observeSession = (mode, status) => {
      const received = page.waitForResponse((response) => response.url() === sessionURL && response.status() === status);
      harness.session(mode);
      return received;
    };
    await chat.fill('Keep my draft');
    await observeSession('busy', 503);
    assert.equal(await overlay.isVisible(), false);
    await observeSession('invalid', 200);
    assert.equal(await overlay.isVisible(), false);
    const reachable = page.waitForResponse(healthURL);
    harness.session('session-unreachable');
    assert.equal((await reachable).status(), 200);
    assert.equal(await overlay.isVisible(), false);
    assert.equal(await chat.inputValue(), 'Keep my draft');

    const first = healthFailure();
    harness.session('offline');
    await first;
    assert.equal(await overlay.isVisible(), false);
    await healthFailure();
    assert.equal(await overlay.isVisible(), false);
    await observeSession('valid', 200);
    assert.equal(await overlay.isVisible(), false);

    const firstAfterRestored = healthFailure();
    harness.session('offline');
    await firstAfterRestored;
    assert.equal(await overlay.isVisible(), false);
    await healthFailure();
    assert.equal(await overlay.isVisible(), false);
    await healthFailure();
    await overlay.waitFor();
    await observeSession('busy', 503);
    await overlay.waitFor({ state: 'hidden' });
    assert.equal(await chat.inputValue(), 'Keep my draft');
    await observeSession('unauthorized', 401);
    await page.locator('#login').waitFor();
    assert.equal(await chat.inputValue(), '');
    assert.equal(await overlay.isVisible(), false);
    assert.deepEqual(errors, []);
  });

test('browser treats a private API 401 as auth loss and preserves direct localhost on refresh',
  { skip: !playwright, timeout: 25_000 }, async (t) => {
    const { browser, origin } = await fixture(t);
    const remote = await browserFixture(browser, origin);
    const expired = await remote.page();
    await openChat(expired.page, origin);
    await expired.page.locator('#chat-input').fill('Private draft');
    remote.denyWorkspace();
    await expired.page.locator('#login').waitFor();
    assert.equal(await expired.page.locator('#chat-input').inputValue(), '');
    assert.equal(await expired.page.locator('#messages').textContent(), '');
    assert.deepEqual(expired.errors, []);

    const direct = await browserFixture(browser, origin, { direct: true });
    const local = await direct.page();
    await openChat(local.page, origin);
    await local.page.locator('#chat-input').fill('Private localhost draft');
    await local.page.reload();
    await openChat(local.page, origin);
    assert.equal(await local.page.locator('#chat-input').inputValue(), 'Private localhost draft');
    await local.page.locator('#modules').click();
    await local.page.locator('#settings-trigger').click();
    assert.equal(await local.page.locator('#signout').isVisible(), false);
    assert.deepEqual(local.errors, []);
  });

test('browser discards private content if its signed-in session changes in another tab',
  { skip: !playwright, timeout: 25_000 }, async (t) => {
    const { browser, origin } = await fixture(t);
    const harness = await browserFixture(browser, origin);
    harness.sessionView('a'.repeat(24));
    const { page, errors } = await harness.page();
    await openChat(page, origin);
    await seedDraft(page);
    harness.sessionView('b'.repeat(24));
    await page.locator('#login').waitFor();
    await assertCleared(page);
    assert.deepEqual(errors, []);
  });


test('chat formulas render in desktop and touch history with safe offline assets', { skip: !playwright, timeout: 30000 }, async (t) => {
  const { origin, browser } = await fixture(t);
  for (const options of [{}, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: 'dark' }]) {
    const client = await browserFixture(browser, origin, options);
    await client.context.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.copiedMath = text; } } }));
    const { page, errors } = await client.page();
    await openChat(page, origin);
    const content = page.locator('#messages');
    assert.equal(await content.locator('.katex').count(), 3);
    assert.equal(await content.locator('.chat-math-display .katex-display').count(), 1);
    assert.equal(await content.locator('.chat-math-display').evaluate(e => e.scrollWidth > e.clientWidth), true);
    assert.equal(await page.evaluate(() => document.fonts.check('16px KaTeX_Main')), true);
    const paragraph = content.locator('[data-history-id="2"] .message-content > p').filter({ hasText: '公式' });
    if (options.hasTouch) {
      await paragraph.scrollIntoViewIfNeeded();
      const box = await paragraph.boundingBox();
      const cdp = await client.context.newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
      await page.locator('#overlay[data-drawer][open] > .sheet').waitFor();
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await cdp.detach();
      await page.locator('#overlay').getByRole('button', { name: 'Select text', exact: true }).tap();
      const source = await page.locator('.message-text-selection').innerText();
      assert.ok(source.includes(String.raw`\(x^2\)`));
    } else {
      await paragraph.click({ button: 'right' });
      await page.locator('#overlay').getByRole('button', { name: 'Copy Markdown' }).click();
      await page.waitForFunction(() => window.copiedMath);
      assert.ok((await page.evaluate(() => window.copiedMath)).includes(String.raw`\(x^2\)`));
    }
    assert.deepEqual(errors, []);
    await client.context.close();
  }
});
