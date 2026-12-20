import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProviderUsage, parseAgy, parseTrae } from '../usage-providers.mjs';

test('provider parsing rejects fabricated data and maps model quotas', () => {
  assert.throws(() => parseAgy('{"command":{"data":{"groups":[]}}}'), /no_quota/);
  assert.throws(() => parseTrae({ dailyUsage: null }, { data: [] }), /not_signed_in/);
  const models = { data: [{ displayName: 'Fixture model', businessMetadata: { internal_daily_quota_key: 'fixture', is_internal_usage_limit: true } }] };
  const rows = parseTrae({ usage: { usage_percent: 20, reset_time: 1800000000 }, dailyUsage: [{ quotaKey: 'fixture', quotaLimit: '10', quotaRemaining: '3', usagePercent: 70 }] }, models);
  assert.deepEqual(rows.map(({ label, remaining }) => [label, remaining]), [['7d', 80], ['Fixture model', 30]]);
});

test('provider refresh isolates failures, joins concurrent requests and recovers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'usage-providers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agy = join(root, 'agy'), trae = join(root, 'traecli'), mode = join(root, 'mode'), calls = join(root, 'calls');
  await writeFile(agy, `#!${process.execPath}\nconst fs = require('fs'); const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8'); fs.appendFileSync(${JSON.stringify(calls)}, 'A'); if (mode === 'login') { console.error('not signed in'); process.exit(1); } if (mode === 'old') { console.error('unexpected argument \"usage\"'); process.exit(1); } setTimeout(() => console.log(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{name:'Fixture',buckets:[{name:'Window',remaining_fraction:0.25,reset_time:'2028-01-01T00:00:00Z'}]}] } } })), 100);\n`);
  await writeFile(trae, `#!${process.execPath}\nconst readline = require('readline'); let mode = require('fs').readFileSync(${JSON.stringify(mode)}, 'utf8'); if(mode==='old-cli'){console.error('unexpected argument --listen');process.exit(1)} readline.createInterface({input:process.stdin}).on('line', s => {const m=JSON.parse(s); if (!m.id) return; let result = m.id===1 ? {} : m.id===2 ? {dailyUsage:[{quotaKey:'m',usagePercent:40}]} : {data:[{displayName:'Model',businessMetadata:{internal_daily_quota_key:'m'}}]}; console.log(JSON.stringify(mode==='old' && m.id===2 ? {id:m.id,error:{code:-32601}} : mode==='login' && m.id===2 ? {id:m.id,error:{code:-32603,message:'unauthorized'}} : {id:m.id,result}));});\n`);
  await chmod(agy, 0o755); await chmod(trae, 0o755); await writeFile(mode, 'ok');
  const env = { ...process.env, PATH: root + ':' + process.env.PATH };
  const client = new ProviderUsage();
  assert.equal((await client.read('agy', false, env)).reason, 'not_sampled');
  const [a, b] = await Promise.all([client.read('agy', true, env), client.read('agy', true, env)]);
  assert.deepEqual(a, b); assert.equal(a.windows[0].remaining, 25); assert.equal(await readFile(calls, 'utf8'), 'A');
  assert.equal((await client.read('traex', true, env)).windows[0].remaining, 60);
  await writeFile(mode, 'old'); assert.equal((await client.read('traex', true, env)).reason, 'unsupported');
  assert.equal((await client.read('agy', true, env)).reason, 'unsupported');
  await writeFile(mode, 'old-cli'); assert.equal((await client.read('traex', true, env)).reason, 'unsupported');
  await writeFile(mode, 'login'); assert.equal((await client.read('agy', true, env)).reason, 'not_signed_in');
  assert.equal((await client.read('traex', true, env)).reason, 'not_signed_in');
  await writeFile(mode, 'ok'); assert.equal((await client.read('agy', true, env)).status, 'ok');
  const realNow = Date.now;
  try { Date.now = () => Date.parse('2029-01-01T00:00:00Z'); assert.equal((await client.read('agy', true, env)).stale, true); }
  finally { Date.now = realNow; }
  assert.equal((await client.read('traex', true, { ...env, PATH: '/nonexistent' })).reason, 'not_installed');
});
