import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

for (const mode of ['default', 'manual', 'auto', 'unsupported', 'yolo-unsupported']) test(`AGY managed startup: ${mode}`, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-yolo-test-'));
  const profile = join(root, 'agy-acp');
  const launcher = join(root, 'fake-agy');
  const audit = join(root, 'audit');
  await mkdir(profile);
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(['acp-session.mjs', 'acp-workbench-terminal.mjs'].map((file) =>
    copyFile(new URL('../' + file, import.meta.url), join(profile, file))));
  await writeFile(launcher, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const audit = ${JSON.stringify(audit)};
const argv = process.argv.slice(2);
fs.appendFileSync(audit, JSON.stringify({argv}) + '\\n');
const send = (frame) => console.log(JSON.stringify({jsonrpc:'2.0',...frame}));
const choices = ['default', ...(${JSON.stringify(mode)}.endsWith('unsupported') ? [] : ['auto'])];
let current = 'default';
const config = () => [{id:'model',type:'select',currentValue:'gemini-4-neon',options:[{value:'gemini-4-neon',name:'Neon'}]},
  {id:'thought_level',type:'select',currentValue:'high',options:[{value:'high',name:'High'}]},
  {id:'mode',type:'select',currentValue:current,options:choices.map(value=>({value,name:value}))}];
readline.createInterface({input:process.stdin}).on('line', line => {
  const m=JSON.parse(line); fs.appendFileSync(audit,JSON.stringify({method:m.method,configId:m.params?.configId})+'\\n');
  if(m.method==='initialize') send({id:m.id,result:{protocolVersion:1,agentInfo:{name:'Antigravity ACP Server'},agentCapabilities:{sessionCapabilities:{close:{}}}}});
  else if(m.method==='session/new') send({id:m.id,result:{sessionId:'native',configOptions:config()}});
  else if(m.method==='session/set_config_option') { if(m.params.configId==='mode') current=m.params.value; send({id:m.id,result:{configOptions:config()}}); }
  else if(m.method==='session/close') send({id:m.id,result:{}});
});
`, { mode: 0o700 });
  const unsupported = mode.endsWith('unsupported');
  const yolo = mode === 'auto' || mode === 'yolo-unsupported';
  const child = spawn(process.execPath, [join(profile, 'acp-workbench-terminal.mjs'), launcher, unsupported ? 'First task' : '',
    JSON.stringify({ yolo, switchDefaultPermission: mode === 'manual', model: 'gemini-4-neon-high' })], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  const done = once(child, 'close');
  child.stdout.resume(); child.stderr.resume();
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); await done; });
  const markerPath = join(profile, child.pid + '.json');
  if (unsupported) {
    const [code] = await done;
    assert.notEqual(code, 0);
    await assert.rejects(readFile(markerPath));
  } else {
    let marker;
    for (let i = 0; i < 200 && !marker; i++) {
      marker = await readFile(markerPath, 'utf8').then(JSON.parse, () => null);
      if (!marker) await delay(20);
    }
    assert(marker, 'startup must publish a session only after configuration');
    const status = await new Promise((resolve, reject) => {
      const socket = createConnection(join(profile, child.pid + '.sock'));
      let data = '';
      socket.on('error', reject);
      socket.on('connect', () => socket.write(JSON.stringify({ thread: marker.id, method: 'status' }) + '\n'));
      socket.on('data', (chunk) => { data += chunk; if (data.endsWith('\n')) { resolve(JSON.parse(data)); socket.destroy(); } });
    });
    assert.equal(status.permission.id, mode === 'manual' ? 'default' : 'auto');
    assert.equal(status.switchYolo, yolo);
    assert.equal(status.model, 'gemini-4-neon');
    assert.equal(status.effort, 'high');
  }
  const events = (await readFile(audit, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events[0].argv, yolo ? ['--dangerously-skip-permissions', 'acp'] : ['acp']);
  assert.equal(events.some(({configId}) => configId === 'mode'), mode === 'auto' || mode === 'default');
  assert.equal(events.some(({method}) => method === 'session/prompt'), false);
});
