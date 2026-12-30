import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import MarkdownIt from 'markdown-it';
import tar from 'tar-stream';
import { readWorkspaceFile } from '../file-preview.mjs';
import { appLinkClient, githubMarkdownURL, linkPreviewSource, readerURL, workspaceLink } from '../public/link-policy.js';
import { embeddedImageURL } from '../public/image-viewer.js';
import { renderMarkdownAtLine } from '../public/file-preview.js';
import { previewResponseError } from '../public/link-preview.js';
import { androidDocURL } from '../android-docs.mjs';

const source = (url) => linkPreviewSource(new URL(url));
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8"><rect width="12" height="8"/></svg>';

test('Markdown image URLs allow HTTPS and embedded raster images', () => {
  const base = 'https://example.org/docs/charts.md';
  assert.equal(embeddedImageURL('./charts/share%20rate.png', base).href, 'https://example.org/docs/charts/share%20rate.png');
  assert.equal(embeddedImageURL('//example.org/image.png').href, 'https://example.org/image.png');
  assert.equal(embeddedImageURL('data:image/png;base64,AA==', base).href, 'data:image/png;base64,AA==');
  for (const href of ['', 'file:///tmp/example.png', 'javascript:alert(1)', 'http://example.org/image.png',
    'https://user:secret@example.org/image.png', 'data:image/svg+xml;base64,AA==']) {
    assert.equal(embeddedImageURL(href, base), null);
  }
});

test('web preview failures distinguish rate limits, temporary service errors, and unavailable content', () => {
  const github = 'https://api.github.com/repos/owner/project/readme';
  const markdown = '/api/github-markdown';
  const error = (status, headers, endpoint = github) =>
    previewResponseError(new Response(null, { status, headers }), 'application/json', endpoint);
  assert.equal(error(200, { 'content-type': 'application/json; charset=utf-8', 'x-ratelimit-remaining': '0' }), null);
  assert.equal(error(200, { 'content-type': 'text/html', 'x-ratelimit-remaining': '0' }), 'linkPreviewUnavailable');
  assert.equal(error(403), 'linkPreviewUnavailable');
  assert.equal(error(403, { 'x-ratelimit-remaining': '0' }), 'linkPreviewRateLimit');
  assert.equal(error(403, { 'retry-after': '60' }), 'linkPreviewRateLimit');
  assert.equal(error(403, { 'x-ratelimit-remaining': '0' }, markdown), 'linkPreviewUnavailable');
  assert.equal(error(429, {}, markdown), 'linkPreviewRateLimit');
  assert.equal(error(503), 'linkPreviewTemporary');
  for (const status of [401, 404, 410, 413, 415, 424, 501]) assert.equal(error(status), 'linkPreviewUnavailable');
});

test('GitHub links resolve only to the public preview endpoints', () => {
  assert.deepEqual(source('https://github.com/owner/repository/pull/42/files?ignored=1#fragment'), {
    kind: 'diff', label: 'owner/repository #42',
    endpoint: 'https://api.github.com/repos/owner/repository/pulls/42/files',
  });
  const article = source('https://docs.github.com/zh/enterprise-cloud@latest/get-started/using-github-docs/github-docs-api/#examples');
  assert.equal(article.kind, 'article');
  assert.equal(new URL(article.endpoint).origin, 'https://docs.github.com');
  assert.equal(new URL(article.endpoint).pathname, '/api/article/body');
  assert.equal(new URL(article.endpoint).searchParams.get('pathname'),
    '/zh/enterprise-cloud@latest/get-started/using-github-docs/github-docs-api');
  assert.deepEqual(source('https://github.com/owner/repository/?tab=readme-ov-file#usage'), {
    kind: 'readme', endpoint: 'https://api.github.com/repos/owner/repository/readme',
  });
  assert.equal(source('https://github.com/sindresorhus/modern-normalize').endpoint,
    'https://api.github.com/repos/sindresorhus/modern-normalize/readme');
  const blob = '/owner/project/blob/feature/docs/diagram%20notes.md';
  const markdown = source('https://github.com' + blob + '#diagram');
  assert.equal(markdown.kind, 'article');
  assert.equal(new URL(markdown.endpoint, 'http://localhost').searchParams.get('path'), blob);
  assert.equal(markdown.raw, 'https://raw.githubusercontent.com/owner/project/feature/docs/diagram%20notes.md');
  for (const path of ['//remote.example/note.md', '/owner/repo/blob/main/a.js',
    '/owner/repo/blob/main/%2e%2e/note.md', '/owner/repo/blob/main/%2fnote.md']) assert.equal(githubMarkdownURL(path), null);
  assert.equal(source('https://github.com/owner/repository/issues'), null);
  assert.equal(source('https://github.com:8080/owner/repository/pull/42/files'), null);
  assert.equal(source('https://secret@github.com/owner/repository/pull/42/files'), null);
  assert.equal(source('https://docs.github.com/api/article/body'), null);
  assert.equal(source('https://example.com/owner/repository/pull/42/files'), null);
});

test('unrecognized HTTPS links and Android app intents are left to the browser', () => {
  assert.equal(source('https://maps.app.goo.gl/example'), null);
  assert.equal(source('https://play.google.com/store/apps/details?id=example.app'), null);
  assert.equal(source('https://github.com/apps/example'), null);
  assert.equal(source('https://github.com/owner/repository/pull/42'), null);
  assert.equal(source('intent://example/#Intent;scheme=https;end'), null);
  assert.equal(source('http://github.com/owner/repository'), null);
});

test('browser-only domains and their subdomains bypass previews in every mode', () => {
  for (const address of [
    'https://team.larkoffice.com/wiki/example?from=chat#heading',
    'https://team.feishu.cn/docx/example',
    'https://team.feishuapp.cn/baseapp/example',
    'https://team.larkoffice.com/channel/example',
    'https://nested.cloud.bytedance.net/',
    'https://team.larksuite.com/docs/example',
    'https://larkoffice.com/',
    'https://nested.team.feishu.cn/sheets/example',
    'https://team.larksuite.com./messenger',
  ]) {
    for (const mode of ['balanced', 'browser', 'iframe']) {
      assert.equal(linkPreviewSource(new URL(address), mode), null, address + ' ' + mode);
    }
  }
  for (const address of [
    'https://team.larkoffice.com.example/wiki/example',
    'https://otherlarkoffice.com/wiki/example',
    'https://feishuapp.cn.example/',
    'https://notcloud.bytedance.net/',
    'https://example.org/wiki/example',
  ]) {
    assert.deepEqual(linkPreviewSource(new URL(address), 'iframe'), { kind: 'iframe' });
  }
});

test('AppLink client actions use the regional launch host and preserve query and fragment bytes', () => {
  const suffix = '/client/chat/chatter/add_by_link?link_token=fixture%2btoken%3D&from=a+b&from=a%20b&empty=#section%2f1';
  for (const [host, nativeHost, label] of [
    ['applink.feishu.cn', 'applink.feishu.cn', 'openInFeishu'],
    ['applink.larkoffice.com', 'applink.feishu.cn', 'openInFeishu'],
    ['applink.larksuite.com', 'applink.larksuite.com', 'openInLark'],
  ]) {
    assert.deepEqual(appLinkClient('https://' + host + suffix), { href: 'lark://' + nativeHost + suffix, label });
  }
  const wrapped = '/client/web_url/open?mode=window&url='
    + encodeURIComponent('https://example.org/path?q=a%2Fb&next=%23first#second') + '#outer%2fanchor';
  assert.equal(appLinkClient('https://applink.feishu.cn' + wrapped)?.href, 'lark://applink.feishu.cn' + wrapped);
  assert.equal(appLinkClient('https://APPLINK.FEISHU.CN/client/calendar/open?#')?.href,
    'lark://applink.feishu.cn/client/calendar/open?#');
});

test('AppLink client actions require a canonical service host and a supported route', () => {
  const host = 'applink.feishu.cn';
  const path = '/client/chat/open';
  const address = 'https://' + host;
  for (const href of [
    'http://' + host + path, '//' + host + path, 'feishu://' + host + path, 'lark://' + host + path,
    'https://applink.feishu.cn.example.org' + path, 'https://team.feishu.cn' + path,
    'https://applink%2efeishu.cn' + path, 'https://applink.feishu.cn.' + path,
    'https://applіnk.feishu.cn' + path, 'https://user@' + host + path, address + '@example.org' + path,
    address + ':443' + path, address + ':8080' + path, address + '\\' + path,
    address + '/client/chat/close', address + '/client/chat/open/', address + '/client/chat/%2e/open',
    address + '/client/%63hat/open', address + '//client/chat/open', address + '/client/chat/open?x=%',
    address + path + '?x=%0a', address + path + '?x=hello\tworld', address + path + '?brand_t=fixture',
    address + path + '?lk_unique=false&lk_unique=true',
  ]) assert.equal(appLinkClient(href), null, href);

  const webView = address + '/client/web_url/open?url=';
  for (const url of ['', 'https:///example.org', '//example.org/', 'https://user:password@example.org/',
    'file:///example', 'javascript:example()', 'lark://example', 'http://example.org/',
    'https://example.org/path\nfragment', 'https:\\example.org']) {
    assert.equal(appLinkClient(webView + encodeURIComponent(url)), null, url);
  }
  assert.equal(appLinkClient(webView + 'https%3A%2F%2Fexample.org&url=https%3A%2F%2Felsewhere.example'), null);
});

test('reader view is limited to approved public article paths', () => {
  const guide = new URL('https://web.dev/articles/manifest-updates?hl=zh-cn&unrelated=1#android');
  const preview = linkPreviewSource(guide);
  assert.equal(preview.kind, 'reader');
  assert.equal(new URL(preview.endpoint, 'http://localhost').searchParams.get('url'),
    'https://web.dev/articles/manifest-updates?hl=zh-cn');
  for (const url of ['https://web.dev/', 'https://web.dev.evil.example/articles/test', 'https://web.dev:8001/articles/test',
    'https://web.dev/articles/%2fevil', 'https://login@web.dev/articles/test']) assert.equal(readerURL(new URL(url)), null);
});

test('smart and iframe modes share the allowlisted preview routes', () => {
  for (const [address, kind] of [
    ['https://github.com/owner/repository/pull/42/files#change', 'diff'],
    ['https://github.com/owner/repository', 'readme'],
    ['https://github.com/owner/repository/blob/main/docs/architecture.md', 'article'],
    ['https://docs.github.com/en/rest/pulls/pulls', 'article'],
    ['https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe', 'article'],
    ['https://developer.android.com/design/ui/mobile/guides/foundations/system-bars', 'article'],
    ['https://web.dev/articles/manifest-updates#android', 'reader'],
  ]) {
    const url = new URL(address);
    const balanced = linkPreviewSource(url);
    assert.equal(balanced.kind, kind);
    assert.deepEqual(linkPreviewSource(url, 'iframe'), balanced);
    assert.equal(linkPreviewSource(url, 'browser'), null);
  }
});

test('only iframe mode previews regular web links outside the allowlist', () => {
  for (const address of ['http://example.com/', 'https://github.com/owner/project/issues', 'https://web.dev/']) {
    const url = new URL(address);
    assert.equal(linkPreviewSource(url, 'balanced'), null);
    assert.equal(linkPreviewSource(url, 'browser'), null);
    assert.deepEqual(linkPreviewSource(url, 'iframe'), { kind: 'iframe' });
  }
  for (const address of ['intent://maps/#Intent;end', 'https://user:pass@example.com/']) {
    assert.equal(linkPreviewSource(new URL(address), 'iframe'), null);
  }
});

test('file links preserve the path and supported line anchors', () => {
  assert.deepEqual(workspaceLink('file:///tmp/a%20b.md#L21-L23'), { path: '/tmp/a b.md', line: 21 });
  assert.deepEqual(workspaceLink('/workbench/a.js:4:9'), { path: '/workbench/a.js', line: 4 });
  assert.deepEqual(workspaceLink('src/a.js'), { path: 'src/a.js', line: null });
  assert.deepEqual(workspaceLink('README:5'), { path: 'README', line: 5 });
  for (const href of ['file://a-machine/share/a', 'https://example.com/a', '//example.com/a', '#heading', '/x%00', '/x%zz']) {
    assert.equal(workspaceLink(href), null);
  }
});

test('Markdown line links mark the matching rendered block and preserve formatting', () => {
  const md = MarkdownIt({ html: false, breaks: true });
  const text = '# Introduction\r\n\r\n## Section\r\n\r\n- **first**\r\n- second\r\n\r\n| heading |\r\n| - |\r\n| value |\r\n\r\n```js\r\nconsole.log(1);\r\n```';
  assert.match(renderMarkdownAtLine(md, text, 3), /<h2 data-file-line="3">Section<\/h2>/);
  assert.match(renderMarkdownAtLine(md, text, 5), /<li data-file-line="5"><strong>first<\/strong>/);
  assert.match(renderMarkdownAtLine(md, text, 10), /<tr data-file-line="10">\s*<td>value<\/td>/);
  assert.match(renderMarkdownAtLine(md, text, 13), /<pre><code data-file-line="13" class="language-js">/);
  assert.equal(renderMarkdownAtLine(md, text, 99), md.render(text));
});

test('file previews read bounded content from the selected workspace and reject escapes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-file-preview-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'workspace');
  const cwd = join(workspace, 'child');
  await mkdir(cwd, { recursive: true });
  const shared = join(directory, 'shared');
  await mkdir(shared);
  const sharedFile = join(shared, 'notes.md');
  const text = join(workspace, 'read me.md');
  const outside = join(directory, 'outside.txt');
  await writeFile(text, '# 预览\n');
  await writeFile(sharedFile, '# Attached workspace\n');
  await writeFile(outside, 'external contents');
  await symlink(outside, join(cwd, 'escape'));
  await symlink(outside, join(shared, 'escape'));
  await writeFile(join(cwd, 'large.txt'), Buffer.alloc(768 * 1024 + 1, 32));
  await writeFile(join(cwd, 'binary'), Buffer.from([0, 1]));
  await writeFile(join(cwd, 'diagram.SVG'), svg);
  await writeFile(join(cwd, 'binary.svg'), Buffer.from([0, 1]));
  for (const path of [text, '../read me.md']) {
    const file = await readWorkspaceFile(path, cwd, { repository: workspace });
    assert.equal(file.mime, 'text/markdown');
    assert.equal(Buffer.from(file.content, 'base64').toString(), '# 预览\n');
  }
  assert.equal(Buffer.from((await readWorkspaceFile(sharedFile, cwd, { repository: workspace, additionalRoots: [shared] })).content, 'base64').toString(),
    '# Attached workspace\n');
  await assert.rejects(readWorkspaceFile(outside, cwd, { repository: workspace, additionalRoots: [shared] }), { status: 403, code: 'file_preview_outside' });
  await assert.rejects(readWorkspaceFile(join(shared, 'escape'), cwd, { repository: workspace, additionalRoots: [shared] }), { status: 403 });
  await assert.rejects(readWorkspaceFile('escape', cwd, { repository: workspace }), { status: 403 });
  const owner = { allowOutsideWorkspace: true };
  for (const path of [outside, '../../outside.txt', 'escape']) {
    const preview = await readWorkspaceFile(path, cwd, owner);
    assert.equal(preview.path, outside);
    assert.equal(Buffer.from(preview.content, 'base64').toString(), 'external contents');
  }
  await assert.rejects(readWorkspaceFile(shared, cwd, owner), { status: 415 });
  await assert.rejects(readWorkspaceFile('large.txt', cwd, owner), { status: 413 });
  await assert.rejects(readWorkspaceFile('binary', cwd, owner), { status: 415 });
  await assert.rejects(readWorkspaceFile('binary.svg', cwd, owner), { status: 415 });
  const vector = await readWorkspaceFile('diagram.SVG', cwd, { repository: workspace });
  assert.equal(vector.mime, 'image/svg+xml');
  assert.equal(Buffer.from(vector.content, 'base64').toString(), svg);
  await assert.rejects(readWorkspaceFile('missing.txt', cwd, owner), { status: 404 });
});

test('HTML preview images stay within the authorized document directory', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'wb-html-preview-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const report = join(workspace, 'report');
  await mkdir(join(report, 'images'), { recursive: true });
  await writeFile(join(report, 'index.HTML'), '<!doctype html><h1>Report</h1>');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC', 'base64');
  await writeFile(join(report, 'images', 'local.png'), png);
  await writeFile(join(report, 'images', 'local.svg'), svg);
  await writeFile(join(workspace, 'elsewhere.png'), png);
  await symlink(join(workspace, 'elsewhere.png'), join(report, 'linked.png'));

  const index = join('report', 'index.HTML');
  assert.equal((await readWorkspaceFile(index, workspace)).mime, 'text/html');
  const image = await readWorkspaceFile(index, workspace, { htmlImage: './images/local.png' });
  assert.equal(image.mime, 'image/png');
  assert.deepEqual(Buffer.from(image.content, 'base64'), png);
  for (const htmlImage of ['../elsewhere.png', 'linked.png']) {
    await assert.rejects(readWorkspaceFile(index, workspace, { htmlImage, allowOutsideWorkspace: true }),
      { status: 403, code: 'file_preview_outside' });
  }
  await assert.rejects(readWorkspaceFile(index, workspace, { htmlImage: 'index.HTML' }), { status: 415 });
  await assert.rejects(readWorkspaceFile(index, workspace, { htmlImage: './images/local.svg' }), { status: 415 });
  await assert.rejects(readWorkspaceFile(join(workspace, index), report, {
    htmlImage: join(report, 'images', 'local.png'),
  }), { status: 400 });
});

test('archive previews list nested files and empty directories without returning contents', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-archive-preview-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const zip = Buffer.from('UEsDBBQAAAgAAJhzh13DdgvxBgAAAAYAAAAUAAAA5oql5ZGKL2RhdGEvZmlsZS50eHRzYW1wbGVQSwMEFAAACAAAmHOHXQAAAAAAAAAAAAAAAA0AAADmiqXlkYovZW1wdHkvUEsBAhQDFAAACAAAmHOHXcN2C/EGAAAABgAAABQAAAAAAAAAAAAAAIABAAAAAOaKpeWRii9kYXRhL2ZpbGUudHh0UEsBAhQDFAAACAAAmHOHXQAAAAAAAAAAAAAAAA0AAAAAAAAAAAAQAP1BOAAAAOaKpeWRii9lbXB0eS9QSwUGAAAAAAIAAgB9AAAAYwAAAAAA', 'base64');
  await writeFile(join(directory, 'report.zip'), zip);
  const preview = await readWorkspaceFile('report.zip', directory);
  assert.deepEqual(preview.archive.entries, ['报告/data/file.txt', '报告/empty/']);
  assert.equal(preview.archive.truncated, false);
  assert.equal(preview.content, undefined);
  const download = await readWorkspaceFile('report.zip', directory, { download: { offset: 0 } });
  assert.deepEqual(Buffer.from(download.content, 'base64'), zip);

  const pack = tar.pack();
  pack.entry({ name: '报告/data/file.txt' }, 'sample');
  pack.entry({ name: '报告/empty', type: 'directory' });
  pack.finalize();
  const bytes = Buffer.concat(await Array.fromAsync(pack));
  for (const [name, contents] of [['report.zip', zip], ['report.tar', bytes], ['report.tar.gz', gzipSync(bytes)]]) {
    if (name !== 'report.zip') await writeFile(join(directory, name), contents);
    const { archive } = await readWorkspaceFile(name, directory);
    assert.deepEqual(archive.entries, preview.archive.entries);
    assert.equal(archive.truncated, false);
    const member = { archiveEntry: '报告/data/file.txt', archiveVersion: archive.version };
    const file = await readWorkspaceFile(name, directory, member);
    assert.equal(file.entry, member.archiveEntry);
    assert.equal(file.mime, 'text/plain');
    assert.equal(Buffer.from(file.content, 'base64').toString(), 'sample');
    await assert.rejects(readWorkspaceFile(name, directory, { ...member, archiveEntry: 'absent' }),
      { status: 404, code: 'archive_entry_missing' });
    await assert.rejects(readWorkspaceFile(name, directory, { ...member, archiveEntry: '../plain.txt' }), { status: 400 });
    await assert.rejects(readWorkspaceFile(name, directory, { ...member, archiveVersion: 'previous-archive' }),
      { status: 409, code: 'archive_changed' });
  }
  await writeFile(join(directory, 'damaged.zip'), zip.subarray(0, 10));
  await assert.rejects(readWorkspaceFile('damaged.zip', directory), { status: 415, code: 'file_preview_unsupported' });
});

test('archive previews read only bounded regular entries inside the authorized archive', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-archive-member-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archivePath = join(directory, 'report.tar');
  const workspace = join(directory, 'workspace');
  await mkdir(workspace);
  const pack = tar.pack();
  pack.entry({ name: 'folder/shortcut.md', type: 'symlink', linkname: '/outside.md' });
  pack.entry({ name: 'folder/large.txt' }, Buffer.alloc(768 * 1024 + 1, 'X'));
  pack.entry({ name: 'folder/note.md' }, '# Markdown');
  pack.entry({ name: 'folder/diagram.svg' }, svg);
  pack.finalize();
  await writeFile(archivePath, Buffer.concat(await Array.fromAsync(pack)));
  const { archive } = await readWorkspaceFile(archivePath, directory);
  const member = { archiveEntry: 'folder/note.md', archiveVersion: archive.version };
  await assert.rejects(readWorkspaceFile(archivePath, workspace, member), { status: 403, code: 'file_preview_outside' });
  assert.equal((await readWorkspaceFile(archivePath, directory, member)).mime, 'text/markdown');
  assert.equal((await readWorkspaceFile(archivePath, directory, { ...member, archiveEntry: 'folder/diagram.svg' })).mime, 'image/svg+xml');
  await assert.rejects(readWorkspaceFile(archivePath, directory, { ...member, archiveEntry: 'folder/shortcut.md' }),
    { status: 415, code: 'file_preview_unsupported' });
  await assert.rejects(readWorkspaceFile(archivePath, directory, { ...member, archiveEntry: 'folder/large.txt' }), { status: 413 });
});

test('archive listing is bounded by entry count and encoded reply size', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-archive-limit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pack = tar.pack();
  for (let i = 0; i < 1001; i++) pack.entry({ name: 'records/' + i + '.txt' }, 'content');
  pack.finalize();
  await writeFile(join(directory, 'large.tgz'), gzipSync(Buffer.concat(await Array.fromAsync(pack))));
  const { archive } = await readWorkspaceFile('large.tgz', directory);
  assert.equal(archive.entries.length, 1000);
  assert.equal(archive.truncated, true);

  const longNames = tar.pack();
  const folders = ('目录'.repeat(90) + '/').repeat(4);
  for (let i = 0; i < 250; i++) longNames.entry({ name: folders + i + '.txt' }, 'content');
  longNames.finalize();
  await writeFile(join(directory, 'long-names.tar'), Buffer.concat(await Array.fromAsync(longNames)));
  const reply = (await readWorkspaceFile('long-names.tar', directory)).archive;
  assert.ok(reply.entries.length > 0 && reply.entries.length < 250);
  assert.ok(Buffer.byteLength(JSON.stringify(reply.entries)) <= 256 * 1024 + 2);
  assert.equal(reply.truncated, true);
});

test('unsupported files download in bounded chunks with the same path and identity checks', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-file-download-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'work');
  await mkdir(workspace);
  const name = '报告.bin';
  const path = join(workspace, name);
  const bytes = Buffer.alloc(800 * 1024, 0x35);
  bytes.write('PK\x03\x04\x00', 0, 'binary');
  await writeFile(path, bytes);
  await assert.rejects(readWorkspaceFile(name, workspace), { status: 413 });
  const first = await readWorkspaceFile(name, workspace, { download: { offset: 0 } });
  const beginning = Buffer.from(first.content, 'base64');
  assert.equal(first.name, name);
  assert.equal(first.size, bytes.length);
  assert.ok(beginning.length < bytes.length);
  const download = { offset: beginning.length, version: first.version };
  const next = await readWorkspaceFile(name, workspace, { download });
  assert.equal(next.version, first.version);
  assert.deepEqual(Buffer.concat([beginning, Buffer.from(next.content, 'base64')]), bytes);

  await writeFile(path, bytes.subarray(0, 6));
  await assert.rejects(readWorkspaceFile(name, workspace, { download }), { status: 409 });
  await assert.rejects(readWorkspaceFile(name, workspace), { status: 415, code: 'file_preview_unsupported' });
  const outside = join(directory, 'other.zip');
  await writeFile(outside, bytes.subarray(0, 6));
  await symlink(outside, join(workspace, 'outside.zip'));
  await assert.rejects(readWorkspaceFile('outside.zip', workspace, { download: { offset: 0 } }),
    { status: 403, code: 'file_preview_outside' });
});

test('MDN documentation links map to the corresponding public Markdown source', () => {
  const mdn = 'https://developer.mozilla.org';
  const raw = 'https://raw.githubusercontent.com/mdn/';
  assert.equal(source(mdn + '/en-US/docs/Web/HTTP/Reference/Headers/X-Frame-Options#examples').endpoint,
    raw + 'content/main/files/en-us/web/http/reference/headers/x-frame-options/index.md');
  assert.equal(source(mdn + '/zh-CN/docs/Web/HTTP/Reference/Headers/X-Frame-Options').endpoint,
    raw + 'translated-content/main/files/zh-cn/web/http/reference/headers/x-frame-options/index.md');
  assert.equal(source(mdn + '/en-US/blog/'), null);
  assert.equal(source(mdn + '/en-US/docs/Web/%2fdata'), null);
});

test('Android documentation previews fetch only paths on the official mirror', () => {
  const path = '/design/ui/mobile/guides/foundations/system-bars';
  const preview = source('https://developer.android.com' + path + '?hl=en#gesture-navigation');
  assert.equal(new URL(preview.endpoint, 'http://localhost:7080').searchParams.get('path'), path);
  assert.equal(androidDocURL(path).href, 'https://developer.android.google.cn' + path + '?hl=en');
  for (const invalid of ['//example.com/secret', 'https://example.com', '/%2e%2e/secret', '/file?url=example']) {
    assert.throws(() => androidDocURL(invalid), /Invalid Android documentation path/);
  }
});
