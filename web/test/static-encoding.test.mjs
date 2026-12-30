import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { startServer } from '../server.mjs';
import { Store } from '../state.mjs';
import { acceptsGzip, encodeStaticAssets } from '../static-encoding.mjs';

test('static encoding honors explicit preferences over wildcard and rejects invalid qualities', () => {
  for (const value of ['gzip', 'br, GZip; q=0.8, deflate', '*', 'gzip;Q=1.000', 'gzip;q=0.5, identity;q=0']) {
    assert.equal(acceptsGzip(value), true, value);
  }
  for (const value of [undefined, '', 'br', 'identity', 'gzip;q=0', 'gzip;q=0.000, *;q=1', 'gzip;q=0, gzip',
    'gzip;q=0.4,identity;q=0.9', 'gzip;q=2', 'gzip;q=oops', 'gzip;q=1;other', 'notgzip']) {
    assert.equal(acceptsGzip(value), false, value);
  }
});

test('static precompression preserves only script and stylesheet alternatives', async () => {
  const data = Buffer.from('const header = "fixture";\n'.repeat(500));
  const assets = ['text/javascript', 'text/css', 'text/html', 'application/json', 'image/svg+xml']
    .map((type) => ({ data, type: type + '; charset=utf-8' }));
  assets.push({ data: Buffer.from('small'), type: 'text/javascript; charset=utf-8' });
  await encodeStaticAssets(assets);
  for (const asset of assets.slice(0, 2)) {
    assert.ok(asset.gzip.length < data.length);
    assert.deepEqual(gunzipSync(asset.gzip), data);
    assert.equal(asset.data, data);
  }
  for (const asset of assets.slice(2)) assert.equal(asset.gzip, undefined);
});

test('gateway gzip uses final integrity bytes and never replaces a stale version recovery', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-encoding-'));
  let gateway;
  t.after(async () => {
    try { await gateway?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const local = { cleanup() {}, close() {}, request: () => ({ snapshotAvailable: true, agents: [] }) };
  gateway = await startServer({ local, localName: 'fixture', store: new Store(directory),
    origin: 'http://localhost', listen: '127.0.0.1:0' });
  const read = (path, encoding = 'gzip') => new Promise((resolve, reject) => {
    get('http://127.0.0.1:' + gateway.address.port + path, { headers: { 'accept-encoding': encoding } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({ headers: res.headers, status: res.statusCode, data: Buffer.concat(chunks) }));
    }).once('error', reject);
  });
  const page = await read('/');
  assert.equal(page.headers['content-encoding'], undefined);
  const version = page.headers['x-workbench-asset-version'];
  for (const path of ['/app.js', '/style.css']) {
    const zipped = await read(path + '?v=' + version);
    const original = await read(path, 'gzip;q=0, *');
    assert.equal(zipped.status, 200);
    assert.equal(zipped.headers['content-encoding'], 'gzip');
    assert.equal(zipped.headers['cache-control'], 'no-store');
    assert.equal(zipped.headers['x-workbench-asset-version'], version);
    assert.equal(Number(zipped.headers['content-length']), zipped.data.length);
    assert.equal(original.headers['content-encoding'], undefined);
    assert.equal(original.headers.vary, 'Accept-Encoding');
    assert.equal(zipped.headers.vary, 'Accept-Encoding');
    assert.deepEqual(gunzipSync(zipped.data), original.data);
    if (path === '/app.js') {
      const digest = createHash('sha256').update(original.data).digest('base64');
      assert.ok(page.data.includes('integrity="sha256-' + digest + '"'));
    }
  }
  const stale = await read('/app.js?v=0000000000000000');
  assert.equal(stale.status, 200);
  assert.equal(stale.headers['content-encoding'], undefined);
  assert.deepEqual(stale.data, (await read('/app.js?v=0000000000000000', 'identity')).data);
  assert.ok(stale.data.length < (await read('/app.js', 'identity')).data.length);
  assert.equal((await read('/style.css?v=0000000000000000')).status, 409);
  assert.equal((await read('/api/session')).headers['content-encoding'], undefined);
});
