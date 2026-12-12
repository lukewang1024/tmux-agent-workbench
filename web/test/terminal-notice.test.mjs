import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const notice = fileURLToPath(new URL('../terminal-notice.mjs', import.meta.url));
const tmuxAvailable = await run('tmux', ['-V']).then(() => true, () => false);

test('terminal notices paste and submit only into the verified empty provider composer', { skip: !tmuxAvailable }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wb-terminal-notice-'));
  await chmod(directory, 0o700);
  const socket = join(directory, 'tmux.sock');
  const fixture = join(directory, 'terminal.cjs');
  const log = join(directory, 'received');
  const tmux = (...args) => run('tmux', ['-S', socket, ...args], { timeout: 2500 }).then(({ stdout }) => stdout.trim());
  t.after(async () => {
    await tmux('kill-server').catch(() => {});
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(fixture, `
    const fs = require('node:fs');
    process.stdin.setRawMode(true);
    process.stdin.on('data', (chunk) => fs.appendFileSync(process.argv[2], chunk));
    process.stdout.write('\\x1b[?2004h\\x1b[2J\\x1b[H' +
      '────────────\\r\\n❯ ' + (process.argv[3] || '') + '\\r\\n────────────\\r\\n\\x1b[2;3H');
  `);
  const launch = (name, draft = '') => tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F',
    '#{session_id}|#{window_id}|#{pane_id}', '-s', name, process.execPath, fixture, log, draft)
    .then((location) => location.split('|'));
  const empty = await launch('empty');
  const draft = await launch('draft', 'This draft belongs to the operator');
  for (const [, , pane] of [empty, draft]) {
    for (let attempt = 0; attempt < 40; attempt++) {
      if ((await tmux('capture-pane', '-t', pane, '-p')).includes('────────────')) break;
      await delay(30);
    }
  }
  const message = '[Workbench Task · 159 · revision 2]\nVerify this delivery.';
  const send = (target) => run(process.execPath, [notice, socket, ...target, 'claude', message], { timeout: 4500 });
  await assert.rejects(send(draft), /open terminal draft/);
  await assert.rejects(send([empty[0], draft[1], empty[2]]), /Agent moved/);
  await send(empty);
  for (let attempt = 0; attempt < 40; attempt++) {
    if ((await readFile(log, 'utf8').catch(() => '')).includes('Verify this delivery.\x1b[201~\r')) break;
    await delay(30);
  }
  assert.equal(await readFile(log, 'utf8'), '\x1b[200~' + message + '\x1b[201~\r');
});
