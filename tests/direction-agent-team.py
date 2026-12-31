"""Exercise direction permissions and Sidebar status against real tmux panes and a mock Codex."""

from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import select
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import termios
import time
import uuid

from daemon_fixture import running_daemon
from terminal_screen import screen_rows


MOCK = r"""
const { readFileSync, writeFileSync, unlinkSync, appendFileSync, renameSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const root = __dirname;
const argv = process.argv.slice(2);
if (argv[0] === 'exec') {
  const output = argv[argv.indexOf('-o') + 1];
  let task = '';
  process.stdin.on('data', chunk => { task += chunk.toString(); });
  process.stdin.resume();
  process.stdin.on('end', () => {
    const respond = () => {
    if (process.env.WB_FIXTURE_CLASSIFY_FAIL === '1') process.exit(2);
    const tier = task.match(/AUTO_TIER_(luna|terra|sol|unknown)/)?.[1] || 'terra';
    appendFileSync(join(root, 'classifications'), tier + '\n');
    writeFileSync(output, JSON.stringify({ tier, reason: 'Fixture task requires engineering judgment' }));
    process.exit(0);
    };
    setTimeout(respond, Number(process.env.WB_FIXTURE_CLASSIFY_DELAY || 0));
  });
  return;
}
if (process.env.WB_FIXTURE_TOOL === 'claude' && argv[0] === 'auth' && argv[1] === 'status') {
  console.log(JSON.stringify({ apiProvider: 'firstParty', loggedIn: true }));
  process.exit(0);
}
if (argv[0] === 'login' && argv[1] === 'status') {
  const missing = require('node:fs').existsSync(join(root, 'missing-auth'));
  console.log(missing ? 'Not logged in' : 'Logged in');
  process.exit(missing ? 1 : 0);
}
if (argv[0] === 'resume') {
  try {
    if (readFileSync(join(root, 'failed-resume-id'), 'utf8') === argv[1]) {
      process.stderr.write('Fixture: provider cannot open the selected session.\n');
      process.exit(42);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
if (argv[0] === 'queue') {
  if (process.env.WB_FIXTURE_KILL_KANBAN_ASSIGN === '1' && argv[4].startsWith('[Workbench message] ')) {
    const header = JSON.parse(argv[4].slice('[Workbench message] '.length).split('\n', 1)[0]);
    if (header.type !== 'task.assigned') throw new Error('Expected a task assignment');
    const parent = process.ppid;
    const command = execFileSync('ps', ['-ww', '-p', String(parent), '-o', 'command='], { encoding: 'utf8' });
    if (!command.trimStart().startsWith(process.env.WB_FIXTURE_DIRECTION_CORE + ' kanban assign ')) {
      throw new Error('Refusing to signal a process other than the fixture Kanban assign');
    }
    appendFileSync(join(root, 'queue.jsonl'), JSON.stringify(argv) + '\n');
    process.kill(parent, 'SIGKILL');
    process.exit(0);
  }
  const reject = process.env.WB_FIXTURE_REJECT_QUEUE === '1';
  appendFileSync(join(root, reject ? 'rejected-queue.jsonl' : 'queue.jsonl'), JSON.stringify(argv) + '\n');
  process.exit(reject ? 1 : 0);
}
if (argv[0] === 'app-server') {
  if (argv[1] === '-c') {
    const readline = require('node:readline').createInterface({ input: process.stdin });
    readline.on('line', (line) => {
      const request = JSON.parse(line);
      if (request.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
      if (request.method === 'model/list') {
        const data = [['gpt-6-luna', 'medium'], ['gpt-6.1-terra', 'high'], ['gpt-6.2-sol', 'high'], ['fixture-model', 'xhigh']]
          .map(([model, reasoningEffort]) => ({ model, displayName: model, supportedReasoningEfforts: [{ reasoningEffort }] }));
        console.log(JSON.stringify({ id: request.id, result: { data } }));
      }
    });
    return;
  }
  const input = JSON.parse(argv[1]);
  const result = spawnSync(process.execPath, [
    join(root, 'runtime.js'), JSON.stringify(input),
  ], { encoding: 'utf8', env: { ...process.env, ...input.toolEnvironment }, timeout: 8000 });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  process.exit(result.status === null ? 125 : result.status);
}
const pane = process.env.TMUX_PANE;
const ready = join(root, 'ready-' + pane + '.json');
const request = join(root, 'request-' + pane + '.json');
const profile = join(root, 'profile-' + pane);
const windowName = execFileSync('tmux', ['display-message', '-pt', pane, '#{window_name}'], { encoding: 'utf8' }).trim();
const graded = windowName !== 'Report status' && argv.some((arg) => arg.includes('tui.status_line'));
const staged = (argv.some((arg) => arg.includes('tui.status_line')) || process.env.WB_FIXTURE_TOOL === 'claude')
  && argv[argv.length - 1] === '';
function writeReady() {
  writeFileSync(ready, JSON.stringify({ argv, cwd: process.cwd(), pid: process.pid,
    tool: process.env.WB_FIXTURE_TOOL }));
}
if (!staged) writeReady();
if (staged) {
  let input = '';
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdout.write('\x1b[?2004h');
  process.stdin.on('data', (chunk) => {
    input += chunk.toString();
    const start = input.indexOf('\x1b[200~');
    const end = input.indexOf('\x1b[201~');
    if (start >= 0 && end > start) {
      argv[argv.length - 1] = input.slice(start + 6, end);
      writeReady();
      if (windowName === 'Report status') process.stdout.write('\x1b[H\x1b[J');
      input = '';
    }
  });
}
function footer(value) {
  process.stdout.write('\x1b[H\x1b[J› \r\n' + value + '\x1b[1A\x1b[3G');
}
if (staged && process.env.WB_FIXTURE_TOOL === 'claude') {
  process.stdout.write('\x1b[H\x1b[J▝▜██████▀  Opus 5.5 · API Usage Billing\r\n──────────────────────────\r\n❯\r\n──────────────────────────\r\n  ⏵⏵ auto mode on\x1b[3;3H');
} else if (graded || staged) {
  const model = argv[argv.indexOf('--model') + 1];
  const effort = argv.find((arg) => arg.startsWith('model_reasoning_effort='))?.split('"')[1];
  footer((existsSync(join(root, 'footer-mismatch')) ? 'gpt-6.2-sol high' : model + ' ' + effort) + ' Standard');
}
setInterval(() => {
  if (graded || windowName === 'Report status') {
    try {
      footer(readFileSync(profile, 'utf8'));
      unlinkSync(profile);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  let data;
  try { data = JSON.parse(readFileSync(request, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  unlinkSync(request);
  const recovery = data.argv[0] === 'recover-task-read';
  const args = recovery ? [join(root, 'recover-task-read.mjs'), data.argv[1]]
    : data.argv[0] === 'kanban' ? data.argv : ['direction', ...data.argv];
  const result = spawnSync(recovery ? process.execPath : process.env.WB_FIXTURE_DIRECTION_CORE, args,
    { env: { ...process.env, ...data.env }, encoding: 'utf8', timeout: 8000 });
  writeFileSync(data.response + '.tmp', JSON.stringify({
    status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr,
  }));
  renameSync(data.response + '.tmp', data.response);
}, 20);
"""

RUNTIME = r"""
const { spawnSync } = require('node:child_process');
const input = JSON.parse(process.argv[2]);
const result = spawnSync(process.env.WB_FIXTURE_DIRECTION_CORE,
  ['direction', ...input.argv], {
    env: { ...process.env, ...input.nestedEnvironment }, encoding: 'utf8', timeout: 8000,
  });
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
process.exit(result.status === null ? 125 : result.status);
"""


MOCK_AGY = r"""
const { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, renameSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { join } = require('node:path');
const pane = process.env.TMUX_PANE;
const argv = process.argv.slice(2);
if (argv[0] === '--help') {
  console.log(['--model', '--effort', '--mode', '--settings', '--prompt-interactive',
    '--dangerously-skip-permissions', 'models'].join('\n'));
  process.exit(0);
}
if (argv[0] === 'models') {
  console.log('neon-high\tGemini Neon (High)\nneon-low\tGemini Neon (Low)');
  process.exit(0);
}
if (argv[0] === '--version') {
  console.log('1.5.29');
  process.exit(0);
}
if (argv[0] === 'login' && argv[1] === '--status') process.exit(0);
let id = 'agy-' + pane.slice(1);
const options = [
  { id: 'model', type: 'select', currentValue: 'other',
    options: [{ value: 'other', name: 'Other' }, { value: 'neon', name: 'Gemini Neon' }] },
  { id: 'thought_level', type: 'select', currentValue: 'low',
    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  { id: 'mode', type: 'select', currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }, { value: 'auto', name: 'Automatic' }] },
];
const log = (entry) => appendFileSync(join(__dirname, 'agy.jsonl'), JSON.stringify({ pane, ...entry }) + '\n');
if (!argv.includes('acp')) {
  const value = (flag) => argv[argv.indexOf(flag) + 1];
  const command = JSON.parse(value('--settings')).statusLine.command;
  const effort = argv.includes('--effort') ? value('--effort') : 'high';
  const model = argv.includes('--model') ? value('--model') : 'neon';
  let mode = argv.includes('--mode') ? value('--mode') : 'auto';
  let conversation = argv.includes('--conversation') ? value('--conversation') : undefined;
  let input = '';
  let pending = '';
  let pasted = false;
  let ordinal = 0;
  const transcript = (id) => join(process.env.HOME, '.gemini', 'antigravity-cli',
    'brain', id || '', '.system_generated', 'logs', 'transcript.jsonl');
  const savedMode = () => transcript(conversation) + '.fixture-mode';
  if (conversation && !argv.includes('--mode')) {
    try { mode = readFileSync(savedMode(), 'utf8'); } catch {}
  }
  const publish = () => {
    if (conversation && require('node:fs').existsSync(require('node:path').dirname(transcript(conversation)))) {
      writeFileSync(savedMode(), mode);
    }
    spawnSync('sh', ['-c', command], { input: JSON.stringify({ product: 'antigravity', version: '1.5.29',
      cwd: process.cwd(), conversation_id: conversation, model: { id: 'Gemini Neon', effort }, cycle_mode: mode,
      agent_state: 'idle', tool_confirmation_pending: false, transcript_path: transcript(conversation) }), timeout: 1500 });
  };
  const render = () => {
    const rule = '─'.repeat(72);
    const status = [mode === 'default' ? '' : mode, 'Gemini Neon', effort].filter(Boolean).join(' · ');
    const footer = input ? '                  ' : '? for shortcuts    ';
    process.stdout.write('\x1b[?2004h\x1b[?25h\x1b[2J\x1b[H' + rule + '\r\n> ' + input + '\r\n' + rule
      + '\r\n' + footer + status + '\x1b[2;' + (3 + input.length) + 'H');
  };
  const apply = () => {
    const text = input;
    input = '';
    if (!text.trim()) return;
    conversation ||= randomUUID();
    const file = transcript(conversation);
    mkdirSync(require('node:path').dirname(file), { recursive: true });
    const deferReceipt = process.env.WB_FIXTURE_AGY_DEFER_RECEIPT;
    const destination = deferReceipt && require('node:fs').existsSync(deferReceipt) && text.includes('Coding CLI handoff')
      ? file + '.deferred' : file;
    appendFileSync(destination, JSON.stringify({ step_index: ordinal++, type: 'USER_INPUT', source: 'USER_EXPLICIT',
      status: 'DONE', content: '<USER_REQUEST>' + text + '</USER_REQUEST>' }) + '\n');
    log({ text, model, effort });
    publish();
  };
  log({ event: 'initialize', args: argv, text: '' });
  if (conversation) {
    log({ text: '', resumed: conversation });
    try { ordinal = readFileSync(transcript(conversation), 'utf8').trim().split('\n').length; } catch {}
  }
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (data) => {
    pending += data;
    while (pending) {
      if (pending.startsWith('\x1b[200~') || pending.startsWith('\x1b[201~')) {
        pasted = pending.startsWith('\x1b[200~');
        pending = pending.slice(6);
      } else if (['\x1b[F', '\x1bOF'].includes(pending.slice(0, 3))) {
        pending = pending.slice(3);
      } else if (pending.startsWith('\x1b[Z') && !input) {
        const modes = ['default', 'accept-edits', 'auto', 'plan'];
        mode = modes[(modes.indexOf(mode) + 1) % modes.length];
        pending = pending.slice(3);
        publish();
      } else if (pending[0] === '\x1b' && pending.length < 6) {
        break;
      } else {
        const ch = pending[0];
        pending = pending.slice(1);
        if (!pasted && ch === '\r') apply();
        else if (!pasted && ch === '\x04') process.exit(0);
        else if (!pasted && ch === '\x7f') input = input.slice(0, -1);
        else input += ch === '\r' ? '\n' : ch;
      }
    }
    render();
  });
  render();
  publish();
} else {
const frames = createInterface({ input: process.stdin });
frames.on('close', () => process.exit(0));
const emit = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
frames.on('line', (line) => {
  const { id: request, method, params } = JSON.parse(line);
  let result;
  if (method === 'initialize') {
    log({ event: 'initialize', args: process.argv.slice(2), text: '' });
    result = { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server' },
      agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } };
  }
  else if (method === 'session/new') result = { sessionId: id, configOptions: options };
  else if (method === 'session/resume') {
    id = params.sessionId;
    log({ text: '', resumed: id });
    result = { sessionId: id, configOptions: options };
  }
  else if (method === 'session/set_config_option') {
    options.find(({ id }) => id === params.configId).currentValue = params.value;
    result = { configOptions: options };
  } else if (method === 'session/prompt') {
    log({ text: params.prompt.map(({ text }) => text).join('\n'),
      model: options[0].currentValue, effort: options[1].currentValue });
    emit({ method: 'session/update', params: { sessionId: id,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Received.' } } } });
    result = { stopReason: 'end_turn' };
  } else if (method === 'session/close') result = {};
  else return;
  emit({ id: request, result });
});
}
setInterval(() => {
  const path = join(__dirname, 'request-' + pane + '.json');
  let call;
  try { call = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  unlinkSync(path);
  const recovery = call.argv[0] === 'recover-task-read';
  const argv = recovery ? [join(__dirname, 'recover-task-read.mjs'), call.argv[1]]
    : call.argv[0] === 'kanban' ? call.argv : ['direction', ...call.argv];
  const result = spawnSync(recovery ? process.execPath : process.env.WB_FIXTURE_DIRECTION_CORE, argv,
    { env: { ...process.env, ...call.env }, encoding: 'utf8', timeout: 8000 });
  writeFileSync(call.response + '.tmp', JSON.stringify({
    status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr,
  }));
  renameSync(call.response + '.tmp', call.response);
}, 20);
"""


RECOVER_TASK_READ = r"""
import { readdirSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
const runtime = join(process.env.XDG_RUNTIME_DIR, 'tmux-agent-workbench');
const path = readdirSync(runtime).find((name) => /^daemon-.*\.sock$/.test(name));
const client = createConnection(join(runtime, path));
let response = '';
client.setEncoding('utf8');
client.on('connect', () => client.end(JSON.stringify({
  protocol_version: 1, id: 'fixture-task-read', method: 'kanban.recover-show',
  params: { id: Number(process.argv[2]) },
}) + '\n'));
client.on('data', (chunk) => { response += chunk; });
client.on('end', () => {
  const reply = JSON.parse(response);
  if (reply.ok) console.log(JSON.stringify(reply.result));
  else { console.error(reply.error.message); process.exitCode = 1; }
});
"""

AGY_LAUNCHER = """
use std::{env, process::{Command, exit}};

fn main() {
    let status = Command::new(env::var_os("WB_FIXTURE_NODE").unwrap())
        .arg(env::var_os("WB_FIXTURE_AGY_SCRIPT").unwrap())
        .args(env::args_os().skip(1))
        .status()
        .unwrap();
    exit(status.code().unwrap_or(1));
}
"""


def main():
    core = str(Path(sys.argv[1]).resolve())
    plugin = Path(__file__).resolve().parents[1] / 'workbench.tmux'
    with tempfile.TemporaryDirectory(prefix='wb-dir-team-') as temporary:
        root = Path(temporary)
        socket = str(root / 'tmux.sock')
        runtime = root / 'runtime'
        runtime.mkdir(mode=0o700)
        node_path = subprocess.check_output(['node', '-p', 'process.execPath'], text=True).strip()
        node = shlex.quote(node_path)
        codex = root / 'codex'
        codex.write_text(f'#!/bin/sh\nexec {node} {shlex.quote(str(root / "codex.js"))} "$@"\n')
        codex.chmod(0o700)
        for tool in ('claude', 'claude-trae', 'opencode', 'opencode-trae', 'pi', 'pi-trae', 'traex'):
            launcher = root / tool
            launcher.write_text(f'#!/bin/sh\nWB_FIXTURE_TOOL={tool} exec {shlex.quote(str(codex))} "$@"\n')
            launcher.chmod(0o700)
        (root / 'codex.js').write_text(MOCK)
        (root / 'agy.js').write_text(MOCK_AGY)
        agy_yolo = root / 'agy-yolo'
        agy_bad_auth = root / 'agy-bad-auth'
        (root / 'agy-home').mkdir()
        (root / 'trae.js').write_text(MOCK)
        for launcher, script in (('traex', 'trae.js'), ('agy', 'agy.js')):
            command = root / launcher
            backend = f'{node} {shlex.quote(str(root / script))}'
            flags = ''
            if launcher == 'agy' and any(mode in sys.argv for mode in ('--mixed-only', '--continuation-only', '--folders-only')):
                # A Node script alone does not model a native ACP argv. The
                # named process must remain the ancestor of the tool runner.
                native = root / 'native/agy'
                native.parent.mkdir()
                source = root / 'agy-launcher.rs'
                source.write_text(AGY_LAUNCHER)
                subprocess.run(['rustc', '--crate-name', 'fixture_agy', str(source), '-o', str(native)],
                               check=True, capture_output=True)
                backend = shlex.quote(str(native))
                flags = (f'if [ "$1" = acp ] && [ -f {shlex.quote(str(agy_yolo))} ]; '
                         'then set -- --dangerously-skip-permissions "$@"; fi\n')
            if launcher == 'agy':
                flags = (f'export HOME={shlex.quote(str(root / "agy-home"))}\n'
                         'if [ "$1" = --version ]; then printf "1.5.29\\n"; exit 0; fi\n'
                         f'if [ "$1" = login ] && [ "$2" = --status ]; then '
                         f'if [ -f {shlex.quote(str(agy_bad_auth))} ]; then exit 1; fi; exit 0; fi\n') + flags
            command.write_text(f'#!/bin/sh\n{flags}exec {backend} "$@"\n')
            command.chmod(0o700)
        (root / 'runtime.js').write_text(RUNTIME)
        read_recovery = root / 'recover-task-read.mjs'
        read_recovery.write_text(RECOVER_TASK_READ)
        daemon_log = root / 'daemon.log'
        queue_check = root / 'dispatch-check'
        queue_check.write_text(f'#!/bin/sh\ncase "$1" in */executor-readback-cli.mjs|*/agy-live/status.mjs) exec {node} "$@" ;; esac\n'
                               f'exec {node} {shlex.quote(str(root / "dispatch-check.js"))} "$@"\n')
        queue_check.chmod(0o700)
        (root / 'queued-notice.mjs').touch()
        (root / 'dispatch-check.js').write_text(r"""
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { basename, join } = require('node:path');
if (basename(process.argv[2]) === 'queued-notice.mjs') {
  const [, , , thread, digest] = process.argv;
  const entries = readFileSync(join(__dirname, 'queue.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  process.exit(entries.some((entry) => entry[2] === thread
    && createHash('sha256').update(entry[4]).digest('hex') === digest) ? 0 : 1);
}
let queue = {};
try { queue = JSON.parse(readFileSync(join(__dirname, 'dispatch-queue-' + process.argv[4]), 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
process.exitCode = queue.queued ? 2 : queue.active ? 3 : 0;
""")
        config = root / 'config/tmux-agent-workbench'
        config.mkdir(parents=True)
        (config / 'config.toml').write_text(
            '[notifications]\nenabled = false\nsound = false\n'
            '[auto_split]\nenabled = true\nthreshold = 2\nstrategy = "semantic"\n'
        )
        environment = {
            **os.environ,
            'PATH': str(root) + os.pathsep + os.environ['PATH'],
            'TMUX_AGENT_WORKBENCH_BIN': core,
            'TMUX_AGENT_WORKBENCH_NODE': str(queue_check),
            'TMUX_AGENT_WORKBENCH_WEB_DIR': str(plugin.parent / 'web'),
            'TMUX_AGENT_WORKBENCH_LANGUAGE': 'zh',
            'TMUX_AGENT_WORKBENCH_TMUX_SOCKET': socket,
            'XDG_CACHE_HOME': str(root / 'cache'),
            'XDG_CONFIG_HOME': str(root / 'config'),
            'XDG_DATA_HOME': str(root / 'data'),
            'XDG_RUNTIME_DIR': str(runtime),
            'XDG_STATE_HOME': str(root / 'state'),
            'WB_FIXTURE_DIRECTION_CORE': core,
            'WB_FIXTURE_NODE': node_path,
            'WB_FIXTURE_AGY_SCRIPT': str(root / 'agy.js'),
        }
        for key in ('TMUX', 'TMUX_PANE', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_TOOL_CALL_ID', 'NO_COLOR'):
            environment.pop(key, None)
        if '--continuation-only' in sys.argv:
            environment['CODEX_HOME'] = str(root / 'codex-home')
            environment['TRAE_HOME'] = str(root / 'trae-home')

        def run(argv, *, input=None, env=None):
            return subprocess.run(argv, env={**environment, **(env or {})}, input=input, text=True,
                                  capture_output=True, timeout=10)

        def tmux(*argv):
            result = run(['tmux', '-S', socket, *argv])
            assert result.returncode == 0, result.stderr
            return result.stdout.strip()

        def success(result):
            assert result['status'] == 0, result
            return json.loads(result['stdout'])

        def failure(result, needle):
            assert result['status'] and needle in result['stderr'], result

        def result(process):
            return {'status': process.returncode, 'stdout': process.stdout, 'stderr': process.stderr}

        def title(pane, thread, name, destination):
            return result(run([core, 'title', 'set', name, '--session', destination,
                               '--pane', pane, '--session-id', thread]))

        def location(pane):
            return tmux('display-message', '-p', '-t', pane, '#{session_id}:#{window_id}')

        def wait(check, what, *, diagnostic=None):
            deadline = time.monotonic() + 12
            while time.monotonic() < deadline:
                if value := check():
                    return value
                time.sleep(.04)
            raise AssertionError(what if diagnostic is None else (what, diagnostic()))

        def ready(pane):
            path = root / f'ready-{pane}.json'
            return wait(lambda: path.exists() and json.loads(path.read_text()), f'{pane} did not start')

        def start_actor(pane, *argv, env=None):
            output = root / f'response-{uuid.uuid4()}'
            request = root / f'request-{pane}.json'
            staging = request.with_suffix('.tmp')
            staging.write_text(json.dumps({'argv': argv, 'env': env or {}, 'response': str(output)}))
            staging.replace(request)
            return output

        def actor(pane, *argv, env=None):
            output = start_actor(pane, *argv, env=env)
            return wait(lambda: output.exists() and json.loads(output.read_text()), f'{pane} did not run {argv}')

        def human(*argv):
            # Run through the isolated tmux daemon to avoid inheriting the
            # coding agent running the outer test suite as a process ancestor.
            output = root / f'human-{uuid.uuid4()}'
            command = shlex.join([node, str(read_recovery), argv[1]] if argv[0] == 'recover-task-read'
                                 else [core, 'direction', *argv])
            tmux('run-shell', f'{command} > {shlex.quote(str(output))} 2> {shlex.quote(str(output))}.err; '
                 f'printf "%s" "$?" > {shlex.quote(str(output))}.rc')
            return {'status': int(output.with_suffix('.rc').read_text()), 'stdout': output.read_text(),
                    'stderr': output.with_suffix('.err').read_text()}

        def hook(pane, thread, event, kind='codex', **fields):
            if event == 'PermissionRequest' and tmux('display-message', '-p', '-t', pane, '#{window_name}') == 'Report status':
                (root / f'profile-{pane}').write_text('Allow this action?')
                time.sleep(.15)
            response = run([core, 'hook', 'ingest', kind, event],
                           input=json.dumps({'session_id': thread, 'agent_pid': ready(pane)['pid'], **fields}))
            assert response.returncode == 0, response.stderr
            return json.loads(response.stdout)

        def register(pane, kind='codex', session_id=None, **fields):
            pid = ready(pane)['pid']
            thread = session_id or str(uuid.uuid4())
            observed = lambda: json.loads(run([core, 'snapshot', '--json']).stdout)['agents']

            def present():
                return any(a['target']['pane_id'] == pane and (a.get('process') or {}).get('pid') == pid
                           for a in observed())

            wait(present, f'{pane} missing in snapshot')
            hook(pane, thread, 'SessionStart', kind=kind, **fields)
            wait(lambda: any(a['target']['pane_id'] == pane and a.get('hook_session_id') == thread
                             for a in observed()), f'{pane} missing its thread')
            return thread

        def queue_records():
            log = root / 'queue.jsonl'
            return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

        def parse_message(body):
            prefix = '[Workbench message] '
            if not body.startswith(prefix):
                return {}, body
            header, text = body[len(prefix):].split('\n', 1)
            return json.loads(header), text

        def task_notices(task_id):
            return [row for row in queue_records()
                    if parse_message(row[4])[0].get('task', {}).get('id') == int(task_id)]

        def handoff_notices(notice, thread):
            legacy_header, body = notice['body'].split('\n', 1)
            assert legacy_header == ('[Workbench Executor handoff · Task #%d]' % notice['task']
                                     if notice['task'] else '[Workbench Executor handoff]')
            delivered = [parse_message(row[4]) for row in queue_records() if row[2] == thread]
            return [text for header, text in delivered if header.get('id') == notice['key']
                    and header['type'] == 'executor.handoff' and header['recipient']['thread'] == thread
                    and header.get('taskId', 0) == notice['task'] and text == body]

        def roster_updates(thread):
            prefix = '[Workbench direction · subagent updates]\n'
            return [json.loads(body.split('\n', 2)[1])
                    for _, _, recipient, _, body in queue_records()
                    if recipient == thread and body.startswith(prefix)]

        @contextmanager
        def attached_client(session, rows, columns=96):
            master, slave = pty.openpty()
            try:
                fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', rows, columns, 0, 0))
                client = subprocess.Popen(['tmux', '-u', '-S', socket, 'attach-session', '-t', session],
                                          stdin=slave, stdout=slave, stderr=slave,
                                          env=dict(environment, TERM='xterm-256color'))
                try:
                    yield master
                finally:
                    if client.poll() is None:
                        client.terminate()
                    try:
                        client.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        client.kill()
                        client.wait(timeout=5)
            finally:
                os.close(slave)
                os.close(master)

        def make_owner(name):
            owner = success(result(run([core, 'direction', 'create', '--name', name])))['pane']
            thread = register(owner)
            session, window = location(owner).split(':')
            wait(lambda: tmux('show-options', '-pqv', '-t', owner,
                              '@workbench_direction_thread') == thread, 'direction thread was not retained')
            return owner, session, window, thread

        def pane_dead(pane):
            return tmux('display-message', '-pt', pane, '#{pane_dead}') == '1'

        def close_from_menu(pane, session, scope):
            with attached_client(session, 28):
                client = wait(lambda: tmux('list-clients', '-t', session, '-F', '#{client_name}'),
                              'native close fixture did not attach')
                args = [core, 'status-menu', 'menu', '--pane', pane, '--client', client,
                        '--view', 'kill-' + scope, '--json']
                menu = success(result(run(args)))
                button = next(item for item in menu['items'] if item['id'] == 'confirm-kill')
                command = shlex.split(button['command'])
                assert command[:2] == ['run-shell', '-b'], command
                call = run(shlex.split(command[2]))
                assert call.returncode == 0, call.stderr

        def close_from_core(pane):
            tty = tmux('display-message', '-pt', pane, '#{pane_tty}')
            with open(tty, 'wb') as stream:
                stream.write('\x1b]2;codex | Ready | Direction Expert\x07\n› Ask Codex to do anything\n'.encode())
            key = tmux('display-message', '-pt', pane, '#{pid}.#{start_time}.#{pane_id}.#{pane_pid}')
            snapshot = success(result(run([core, 'snapshot', '--observe', '--json'])))
            agent = next(row for row in snapshot['agents'] if row['target']['pane_id'] == pane)
            call = run([core, 'close-target', '--observe', '--pane', pane, '--key',
                        key.replace('%', ''), '--agent', agent['instance_id']])
            assert call.returncode == 0, call.stderr

        def also_remain_closed(pane, initial_pid):
            wait(lambda: pane_dead(pane) or ready(pane)['pid'] != initial_pid,
                 'explicit close did not terminate the owner')
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                assert ready(pane)['pid'] == initial_pid and pane_dead(pane), (
                    'explicitly closed owner resumed', ready(pane))
                time.sleep(.08)

        def create_from_status_plus(session, name, *, managed, task=None, customize=False):
            with attached_client(session, 30) as master:
                screen = bytearray()

                def prompt(text):
                    expected = text.encode()
                    deadline = time.monotonic() + 10
                    while expected not in screen and time.monotonic() < deadline:
                        if select.select([master], [], [], .1)[0]:
                            screen.extend(os.read(master, 65536))
                    assert expected in screen, screen[-3000:].decode(errors='replace')

                prompt('\x1b[?1006h')
                prompt('+')
                # The registered action is padded by one column.
                os.write(master, b'\x1b[<0;2;30M')
                time.sleep(.05)
                os.write(master, b'\x1b[<0;2;30m')
                prompt('新会话与智能体')
                if managed:
                    prompt('添加智能体')
                else:
                    prompt('会话')
                    assert '添加智能体'.encode() not in screen

                def launch_config(shortcut, label):
                    screen.clear()
                    os.write(master, shortcut)
                    prompt('推理档位')
                    prompt('▶ ' + label)
                    if customize:
                        screen.clear()
                        os.write(master, b'm')
                        prompt('模型 ID')
                        screen.clear()
                        os.write(master, b'fixture-model\r')
                        prompt('推理档位')
                        screen.clear()
                        os.write(master, b'e')
                        prompt('xhigh')
                        screen.clear()
                        os.write(master, b'7')
                        prompt('▶ ' + label)
                    screen.clear()
                    os.write(master, b'\r')

                if task is None:
                    launch_config(b'd', '新会话与智能体')
                    prompt('会话名称')
                    os.write(master, (name + '\r').encode())

                    def new_direction():
                        rows = tmux('list-sessions', '-F', '#{session_name}\t#{@workbench_direction}')
                        for row in rows.splitlines():
                            session_name, _, direction = row.partition('\t')
                            if session_name == name and direction:
                                return direction
                        return None

                    created = wait(new_direction, 'ordinary status + did not create a direction')
                    wait(lambda: created in tmux('list-clients', '-F', '#{@workbench_direction}').splitlines(),
                         'native create callback did not switch the attached fixture client')
                    return created

                launch_config(b'u', '添加智能体')
                prompt('智能体名称')
                os.write(master, (name + '\r').encode())
                prompt('初始目标')
                os.write(master, (task + '\r').encode())

                def new_pane():
                    rows = tmux('list-panes', '-s', '-t', session, '-F', '#{pane_id}\t#{window_name}')
                    return next((row.split('\t', 1)[0] for row in rows.splitlines()
                                 if row.split('\t', 1)[1] == name), None)

                created = wait(new_pane, 'menu did not create the named window')
                wait(lambda: created in tmux('list-clients', '-F', '#{pane_id}').splitlines(),
                     'native executor callback did not switch the attached fixture client')
                return created

        def assert_shell_exits(owner):
            window = tmux('display-message', '-pt', owner, '#{window_id}')
            shell = tmux('split-window', '-dPF', '#{pane_id}', '-t', owner, 'exec sh -i')
            assert tmux('display-message', '-pt', shell, '#{remain-on-exit}') == 'off'
            tmux('send-keys', '-t', shell, 'C-d')
            wait(lambda: shell not in tmux('list-panes', '-t', window, '-F', '#{pane_id}').splitlines(),
                 'Ctrl-D did not close the temporary shell')

        def mixed_providers():
            def change(pane, action, task, *args):
                return actor(pane, 'kanban', action, str(task['id']), '--revision', str(task['revision']), *args)

            def web_task(*args):
                return result(run([core, 'web-confirmations', *args]))

            inbox = success(result(run([core, 'direction', 'create', '--name', 'Inbox'])))['pane']
            register(inbox)
            agy_profile = '{"tool":"antigravity","model":"neon","effort":"high"}'
            goal = 'Check the release: 2.0; preserve the task.\nThen report progress.'
            agy_owner = success(result(run([core, 'direction', 'create', '--name',
                                            'Mixed providers', '--profile=' + agy_profile, '--goal-stdin'], input=goal)))['pane']
            agy_session, agy_direction = tmux('display-message', '-pt', agy_owner,
                                               '#{session_id}|#{@workbench_direction}').split('|')
            agy_log = root / 'agy.jsonl'

            def agy_messages(pane, task=None):
                if not agy_log.exists():
                    return []
                return [row for line in agy_log.read_text().splitlines()
                        if (row := json.loads(line))['pane'] == pane and row.get('event') != 'initialize'
                        and (task is None or str(task) in row['text'])]

            def wait_for_agy(pane):
                def snapshot():
                    return success(result(run([core, 'snapshot', '--json'])))['agents']
                return wait(lambda: next((agent for agent in snapshot()
                                          if agent['target']['pane_id'] == pane
                                          and agent['kind'] == 'antigravity' and agent.get('process')), None),
                            'Antigravity terminal process was absent', diagnostic=snapshot)

            assert wait(lambda: agy_messages(agy_owner), 'Antigravity Owner did not apply its launch model')[0]['model'] == 'neon'
            assert agy_messages(agy_owner)[0]['effort'] == 'high'
            initial = agy_messages(agy_owner)[0]['text']
            assert 'direction.launch-assigned' in initial and initial.endswith(goal), initial
            wait_for_agy(agy_owner)
            yolo_profile = '{"tool":"antigravity","model":"neon","effort":"high","yolo":true}'
            yolo_owner = success(result(run([core, 'direction', 'create', '--name',
                                             'YOLO Owner', '--profile=' + yolo_profile])))['pane']
            wait(lambda: agy_messages(yolo_owner), 'YOLO owner did not receive its initial prompt')
            owner_initial = [entry for line in agy_log.read_text().splitlines()
                             if (entry := json.loads(line)).get('event') == 'initialize'
                             and entry['pane'] == yolo_owner]
            assert '--dangerously-skip-permissions' in owner_initial[0]['args'], owner_initial
            assert ('acp' in owner_initial[0]['args']) != sys.platform.startswith('linux'), owner_initial
            assert success(actor(agy_owner, 'kanban', 'list')) == {'tasks': [], 'next': None}
            mixed = success(actor(inbox, 'kanban', 'create', '--title', 'Mixed providers',
                                  '--description', 'Use a second provider and keep the same task.'))
            mixed = success(change(inbox, 'assign', mixed, '--direction', agy_direction))
            mixed_id = str(mixed['id'])
            wait(lambda: agy_messages(agy_owner, mixed_id), 'AGY did not receive the initial assignment')
            args = ('task-context', '--task', mixed_id)
            authority = success(actor(agy_owner, *args))
            assert authority['role'] == 'agent' and authority['cli'] == 'antigravity', authority
            assert authority['direction'] == agy_direction and authority['thread'], authority
            success(actor(inbox, *args))
            failure(human(*args), 'run from a Workbench Agent pane')

            def add_executor(name, profile):
                return success(result(run([core, 'direction', 'add-subdirection', '--session', agy_session,
                                           '--direction', agy_direction, '--name', name,
                                           '--profile=' + profile])))['pane']

            yolo_subdirection = add_executor('YOLO Subdirection', yolo_profile)
            wait(lambda: agy_messages(yolo_subdirection), 'YOLO subdirection did not receive its initial prompt')
            subdirection_initial = [entry for line in agy_log.read_text().splitlines()
                                    if (entry := json.loads(line)).get('event') == 'initialize'
                                    and entry['pane'] == yolo_subdirection]
            assert '--dangerously-skip-permissions' in subdirection_initial[0]['args'], subdirection_initial
            assert ('acp' in subdirection_initial[0]['args']) != sys.platform.startswith('linux'), subdirection_initial

            trae = add_executor('Trae Executor', '{"tool":"traex","model":"DeepSeek-V4-Pro"}')
            trae_id = register(trae, kind='trae')
            trae_args = ready(trae)['argv']
            assert any(pair == ('--model', 'DeepSeek-V4-Pro')
                       for pair in zip(trae_args, trae_args[1:])), trae_args
            agy_yolo.touch()
            executor_profile = json.loads(agy_profile)
            if sys.platform.startswith('linux'):
                executor_profile['permission'] = 'auto'
            agy_executor = add_executor('AGY Executor', json.dumps(executor_profile))
            assert wait(lambda: agy_messages(agy_executor), 'Antigravity Executor did not start')[0]['effort'] == 'high'
            started_executor = wait_for_agy(agy_executor)
            initial = [entry for line in agy_log.read_text().splitlines()
                       if (entry := json.loads(line)).get('event') == 'initialize'
                       and entry['pane'] == agy_executor]
            if sys.platform.startswith('linux'):
                flags = initial[0]['args']
                assert flags[flags.index('--mode') + 1] == 'auto' and '--dangerously-skip-permissions' not in flags, initial
                assert 'acp' not in flags, initial
            else:
                assert initial[0]['args'] == ['--dangerously-skip-permissions', 'acp'], initial
            agy_yolo.unlink()
            candidates = success(actor(agy_owner, 'kanban', 'executors'))['executors']
            chosen = {member['pane']: member for member in candidates}
            assert chosen[trae]['provider'] == 'trae' and chosen[agy_executor]['provider'] == 'antigravity'
            assert chosen[trae]['thread'] != trae_id
            route_card = success(actor(agy_owner, 'kanban', 'create', '--title', 'AGY route readback',
                                       '--description', 'Verify the actual AGY profile before routing.'))
            route = success(change(agy_owner, 'route', route_card, '--pane', agy_executor, '--tier', 'terra',
                                   '--reason', 'AGY fixture', '--cli', 'antigravity', '--model', 'neon',
                                   '--effort', 'high', '--override-reason', 'AGY selected', '--preview'))
            if sys.platform.startswith('linux'):
                assert route['ready'] and route['actual']['cli'] == 'antigravity', route
                assert route['actual']['model'] == 'neon' and route['actual']['effort'] == 'high', route
            else:
                assert not route['ready'] and route['actual'] is None, route
            agy_bad_auth.touch()
            rejected = success(change(agy_owner, 'route', route_card, '--pane', agy_executor, '--tier', 'terra',
                                      '--reason', 'AGY fixture', '--cli', 'antigravity', '--model', 'neon',
                                      '--effort', 'high', '--override-reason', 'AGY selected', '--preview'))
            assert not rejected['ready'] and rejected['actual'] is None, rejected
            agy_bad_auth.unlink()
            mixed = success(change(agy_owner, 'delegate', mixed, '--pane', trae))
            assert mixed['delivery']['queuedAt'] and mixed['assignee']['thread'] == chosen[trae]['thread']
            success(actor(agy_executor, 'kanban', 'show', mixed_id))
            authority = success(actor(trae, *args))
            assert authority['role'] == 'agent' and authority['cli'] == 'trae', authority
            assert authority['thread'] == chosen[trae]['thread'], authority
            success(actor(agy_executor, *args))
            assert any(row[2] == trae_id for row in task_notices(mixed_id))
            assert success(actor(agy_executor, 'kanban', 'show', mixed_id))['revision'] == mixed['revision']
            mixed = success(change(trae, 'update', mixed, '--state', 'in-progress'))
            mixed = success(change(trae, 'update', mixed, '--state', 'blocked', '--note', 'Need user approval'))
            question = success(actor(trae, 'confirmations', 'request', '--task', mixed_id,
                                     '--title', 'Approve the test', '--message', 'Proceed with the fixture?'))
            handoff = ('--pane', agy_executor, '--note', 'Continue with the approved fixture')
            failure(change(agy_owner, 'reassign', mixed, *handoff), 'pending confirmations')
            answer = success(web_task('task-resolve', '--task', mixed_id, '--id', question['id'], '--message=Approved'))
            assert answer['resolution']['message'] == 'Approved'
            mixed = success(change(agy_owner, 'reassign', mixed, *handoff))
            assert mixed['state'] == 'blocked' and mixed['history'][-1]['kind'] == 'executor-reassigned'
            assert mixed['history'][-1]['previousAssignee']['thread'] == chosen[trae]['thread']
            assert mixed['assignee']['thread'] == chosen[agy_executor]['thread']
            success(actor(trae, 'kanban', 'show', mixed_id))
            success(actor(trae, *args))
            authority = success(actor(agy_executor, *args))
            assert authority['role'] == 'agent' and authority['thread'] == chosen[agy_executor]['thread'], authority
            mixed = success(change(trae, 'update', mixed, '--note', 'Peer handoff recorded', '--routine'))
            wait(lambda: agy_messages(agy_executor, mixed_id), 'new Executor did not receive the handoff')
            inherited = success(actor(agy_executor, 'kanban', 'show', mixed_id))['confirmations']
            assert inherited[0]['id'] == question['id'] and inherited[0]['resolution']['message'] == 'Approved'
            before = len(agy_messages(agy_executor, mixed_id))
            success(actor(agy_owner, 'kanban', 'dispatch', mixed_id))
            assert len(agy_messages(agy_executor, mixed_id)) == before
            mixed = success(change(agy_executor, 'update', mixed, '--state', 'in-progress'))
            submission = ('--state', 'review')
            before_review = mixed
            mixed = success(change(agy_executor, 'update', before_review, *submission))
            assert mixed['state'] == 'review' and mixed['revision'] == before_review['revision'] + 1
            assert mixed['history'][-1]['note'] is None
            assert mixed['delivery']['to'] == 'direction-owner' and mixed['delivery']['queuedAt']
            failure(change(agy_executor, 'update', before_review, *submission), 'current revision')
            assert success(change(agy_executor, 'update', mixed, *submission)) == mixed
            success(actor(agy_owner, 'kanban', 'dispatch', mixed_id))
            notices = wait(lambda: [row for row in agy_messages(agy_owner, mixed_id)
                                    if '进行中 → 待验收' in row['text']], 'Owner did not receive the submitted review')
            assert len(notices) == 1
            message = notices[0]['text']
            header, _ = parse_message(message)
            expected_task = {'id': mixed['id'], 'revision': mixed['revision'], 'title': mixed['title']}
            assert header.get('task') == expected_task or (
                f'[Workbench Task · {mixed_id} · revision {mixed["revision"]}]' in message), message
            failure(change(agy_executor, 'update', mixed, '--state', 'done', '--note', 'Executor acceptance'),
                    '--verification')
            mixed = success(change(agy_owner, 'update', mixed, '--state', 'in-progress', '--note', 'Add verification'))
            assert mixed['state'] == 'in-progress'
            mixed = success(change(agy_executor, 'update', mixed, '--state', 'review', '--routine',
                                   '--note', 'Fixture verification attached'))
            assert mixed['state'] == 'review' and mixed['delivery']['to'] == 'direction-owner'
            with_note = wait(lambda: [row for row in agy_messages(agy_owner, mixed_id)
                                     if 'Fixture verification attached' in row['text']],
                             'Owner did not receive the optional review note')
            assert len(with_note) == 1
            failure(change(agy_owner, 'update', mixed, '--state', 'done'), '--verification')
            mixed = success(change(agy_executor, 'update', mixed, '--state', 'done', '--verification', 'Verified'))
            assert mixed['state'] == 'done'
            assert success(result(run([core, 'web-kanban', '--id', mixed_id])))['confirmations'][0]['id'] == question['id']
            print('PASS peer visibility, handoff, confirmation and evidence-backed completion')
            if sys.platform.startswith('linux'):
                followup = success(actor(agy_owner, 'kanban', 'create', '--title', 'Read recovery',
                                         '--description', 'Verify the assigned task and its background.'))
                followup = success(change(agy_owner, 'delegate', followup, '--pane', agy_executor))
                followup_id = str(followup['id'])
                hidden = success(actor(agy_owner, 'kanban', 'create', '--title', 'Other task',
                                       '--description', 'Different assignment.'))
                for task in (mixed, hidden):
                    success(actor(agy_owner, 'kanban', 'relate', followup_id, str(task['id'])))

                recovery = ('recover-task-read', followup_id)
                failure(human(*recovery), 'run from a verified Workbench agent pane')
                success(actor(agy_owner, *recovery))
                success(actor(trae, *recovery))
                success(actor(agy_executor, 'recover-task-read', str(hidden['id'])))
                recovered = success(actor(agy_executor, *recovery))
                assert recovered['id'] == followup['id']
                assert [row['id'] for row in recovered['relatedTasks']] == [mixed["id"],hidden["id"]]
                event = (f'task read recovered: task={followup_id} direction={agy_direction} '
                         f'thread={chosen[agy_executor]["thread"]}')
                assert daemon_log.read_text().count(event) == 1

                marker = Path(environment['XDG_STATE_HOME']) / 'tmux-agent-workbench/agy-live' \
                    / f'{started_executor["process"]["pid"]}.json'
                parked = marker.with_suffix('.fixture')
                marker.rename(parked)
                try:
                    failure(actor(agy_executor, 'kanban', 'show', followup_id), 'has not verified')
                    failure(change(agy_executor, 'update', followup, '--state', 'review'), 'has not verified')
                    response = start_actor(agy_executor, 'kanban', 'show', followup_id)
                    time.sleep(.19)
                    assert not response.exists(), 'read ended while its session was unavailable'
                finally:
                    parked.rename(marker)
                retried = success(wait(lambda: response.exists() and json.loads(response.read_text()),
                                       'the assigned read did not resume after identity became available'))
                assert retried['id'] == followup['id'] and retried['revision'] == followup['revision']
                assert daemon_log.read_text().count(event) == 2
                print('PASS verified read recovery, assignment isolation, background ACL, audit, and session startup race')
            inbox_session = location(inbox).split(':')[0]
            tmux('kill-session', '-t', inbox_session)
            agy_inbox = success(result(run([core, 'direction', 'create', '--name',
                                            'Inbox', '--profile=' + agy_profile])))['pane']
            wait(lambda: agy_messages(agy_inbox), 'AGY Inbox did not start')
            wait_for_agy(agy_inbox)
            new_task = success(actor(agy_inbox, 'kanban', 'create', '--title', 'AGY Inbox task',
                                     '--description', 'Accept from a non-Codex Inbox.'))
            assert new_task['state'] == 'backlog' and new_task['history'][0]['actor_address']['thread']
            assert success(change(agy_inbox, 'assign', new_task, '--direction', agy_direction))['state'] == 'todo'
            print('PASS AGY formal Inbox creates and assigns an active direction')

        def historical_continuation():
            owner, session, _, _ = make_owner('Historical continuation')
            outsider, _, _, _ = make_owner('Other direction')

            def user_reopen(task):
                request = dict(mode='set-status', task=task['id'], revision=task['revision'],
                               state='todo', actor='Fixture user', note='Explicit follow-up')
                success(result(run([core, 'web-kanban-call'], input=json.dumps(request))))
                return success(actor(owner, 'kanban', 'show', str(task['id'])))

            def command(action, task, *args, pane=owner):
                return actor(pane, 'kanban', action, str(task['id']), '--revision', str(task['revision']), *args)

            def spawn(name, tool):
                if tool == 'codex':
                    return success(actor(owner, 'spawn', '--title', name))['pane']
                direction = tmux('display-message', '-pt', owner, '#{@workbench_direction}')
                return success(result(run([core, 'direction', 'add-subdirection', '--session', session,
                                           '--direction', direction, '--name', name,
                                           '--profile=' + json.dumps({'tool': tool})])))['pane']

            def ready_executor(pane, tool):
                native = None
                if tool != 'antigravity':
                    kind = 'codex' if tool == 'codex' else 'trae'
                    native = register(pane, kind=kind)
                    hook(pane, native, 'Stop', kind=kind)
                def find():
                    data = success(actor(owner, 'kanban', 'executors'))['executors']
                    return next((row for row in data if row['pane'] == pane), None)
                found = wait(find, 'verified Executor was absent')
                return found, native

            def card(title, pane=None, description='Old instruction with a unique marker'):
                return success(actor(owner, 'kanban', 'create', '--title', title,
                                     '--description', description,
                                     *(['--executor', pane] if pane else [])))

            def follow_args():
                return '--request-id', str(uuid.uuid4()), '--note', 'New work only'

            for tool in ('codex', 'traex', 'antigravity'):
                pane = spawn(tool + ' historical Executor', tool)
                original, native = ready_executor(pane, tool)
                old_scope = 'Old instruction with a unique marker'
                if tool == 'codex':
                    old_scope += ' about document escrow'
                task = card(tool + ' searchable history', pane, old_scope)
                assert task['delivery']['queuedAt'], task
                task = success(command('update', task, '--state', 'in-progress', pane=pane))
                task = success(command('update', task, '--state', 'review', '--note', 'Review recorded outcome'))
                completion = 'Accepted historical result'
                if tool == 'codex':
                    completion += ' with a reproduced projection drift'
                task = success(command('update', task, '--state', 'done', '--verification', completion))
                failure(command('continue', task, '--preview', pane=outsider), 'user to reopen')
                task = user_reopen(task)
                hits = success(actor(owner, 'kanban', 'search', tool + ' history'))['tasks']
                assert [item['id'] for item in hits] == [task['id']] and hits[0]['state'] == 'todo', hits
                assert success(actor(outsider, 'kanban', 'search', tool + ' history'))['tasks']
                def original_ready():
                    plan = success(command('continue', task, '--preview'))
                    return plan if plan['target']['status'] == 'ready' else None

                wait(original_ready, 'original Executor did not become idle',
                     diagnostic=lambda: command('continue', task, '--preview'))
                if tool == 'codex':
                    hook(pane, native, 'UserPromptSubmit')
                    busy = success(command('continue', task, '--preview'))
                    assert busy['target']['status'] == 'waiting', busy
                    hook(pane, native, 'Stop')
                    wait(original_ready, 'busy historical Executor did not become idle')

                    request = str(uuid.uuid4())
                    args = ('--title', task['title'], '--description', 'New work only', '--request-id', request)
                    review = success(actor(owner, 'kanban', 'intake', *args))
                    assert review['status'] == 'review-history' and review['preferred']['id'] == task['id'], review
                    assert review['original']['status'] == 'ready' and len(review['candidates']) == 1, review
                    failure(actor(owner, 'kanban', 'create', '--title', task['title'],
                                  '--description', 'New work only'), 'Start with kanban intake')
                    related = success(actor(owner, 'kanban', 'intake', '--title', tool + ' searchable history next',
                                            '--preview'))
                    assert related['status'] == 'review-history' and related['preferred'] is None, related
                    assert 'title' in related['candidates'][0]['matchedFields'], related
                    assert 'searchable' in related['candidates'][0]['keywords'], related
                    content = success(actor(owner, 'kanban', 'intake', '--title', 'Release safeguards',
                                            '--description', 'Investigate document escrow and projection drift',
                                            '--request-id', str(uuid.uuid4())))
                    assert content['status'] == 'review-history' and content['preferred'] is None, content
                    evidence = content['candidates'][0]
                    assert evidence['id'] == task['id'] and evidence['matchedFields'] == ['description', 'history'], evidence
                    assert {'escrow', 'projection', 'drift'}.issubset(evidence['keywords']), evidence
                    assert 'projection drift' in evidence['historyPreview'], evidence
                    by_keyword = success(actor(owner, 'kanban', 'search', 'escrow drift'))['tasks']
                    assert [hit['id'] for hit in by_keyword] == [task['id']], by_keyword
                    assert 'projection drift' in by_keyword[0]['historyPreview'], by_keyword
                    assert success(actor(outsider, 'kanban', 'search', 'escrow drift'))['tasks']
                    success(actor(pane, 'kanban', 'intake', '--title', 'Unauthorized intake', '--preview'))


                    intake_request = ('kanban', 'intake', '--task', str(task['id']), '--revision', str(task['revision']),
                                      '--request-id', request, '--description', 'New work only')
                    current = success(actor(owner, *intake_request))
                    assert current['status'] == 'reused' and current['executor']['thread'] == original['thread'], current
                    assert success(actor(owner, *intake_request))['repeated']
                    assert len([row for row in task_notices(task['id']) if 'New work only' in row[4]]) == 1
                    task = success(command('update', current, '--state', 'review', '--note', 'Review recorded outcome'))
                    task = success(command('update', task, '--state', 'done', '--verification', 'Accepted historical result'))
                    task = user_reopen(task)
                    # Simulate a deployed card from before Workbench recorded
                    # Executor identity, with the same native rollout layout.
                    direction = tmux('display-message', '-pt', owner, '#{@workbench_direction}')
                    history = Path(environment['CODEX_HOME']) / 'sessions' / '2025' / '04' / '01'
                    history.mkdir(parents=True)
                    cwd = ready(pane)['cwd']
                    (history / ('rollout-2025-04-01T12-00-00-' + native + '.jsonl')).write_text(
                        json.dumps({'type': 'session_meta', 'payload': {'id': native, 'cwd': cwd}}) + '\n')
                tmux('kill-pane', '-t', pane)
                if tool == 'codex':
                    archive = root / 'state/tmux-agent-workbench/executor-sessions' / direction / (native + '.json')
                    archive.unlink()
                def restorable():
                    plan = success(command('continue', task, '--preview'))['target']
                    return plan if plan['status'] == 'restorable' else None
                wait(restorable, 'closed original did not become recoverable', diagnostic=lambda: command('continue', task, '--preview'))
                args = follow_args()
                if tool == 'codex':
                    closed_history = success(actor(owner, 'kanban', 'intake', '--title', task['title'], '--preview'))
                    assert closed_history['original']['status'] == 'restorable', closed_history
                if tool == 'traex':
                    missing = root / 'missing-auth'
                    missing.touch()
                    guarded = success(command('continue', task, *args))
                    assert guarded['target']['status'] == 'unavailable' and 'login' in guarded['target']['reason'], guarded
                    missing.unlink()
                launched = success(command('continue', task, *args))
                assert launched['target']['status'] == 'starting', launched
                assert launched['deliveryPending'] is True and launched['state'] == 'todo', launched
                recovered = launched['target']['pane']
                if tool != 'antigravity':
                    retry = success(command('continue', task, *args))
                    assert retry['target']['status'] == 'starting' and retry['target']['pane'] == recovered, retry
                    failure(command('continue', task, *follow_args()), 'already prepared')
                    assert ready(recovered)['argv'] == ['resume', native], ready(recovered)
                    if tool == 'codex':
                        tmux('set-option', '-p', '-t', recovered, '@workbench_continuation_started',
                             str(int(time.time()) - 46))
                        delayed = success(command('continue', task, '--preview'))
                        assert delayed['target']['status'] == 'waiting', delayed
                        assert 'No follow-up has been queued' in delayed['target']['reason'], delayed
                        assert len([row for row in task_notices(task['id'])
                                    if 'Carry out this new follow-up' in row[4]]) == 1
                        different = register(recovered)
                        hook(recovered, different, 'Stop')
                        mismatched = success(command('continue', task, '--preview'))
                        assert mismatched['target']['status'] == 'waiting', mismatched
                        assert success(actor(owner, 'kanban', 'show', str(task['id'])))['state'] == 'todo'
                    kind = 'codex' if tool == 'codex' else 'trae'
                    register(recovered, kind=kind, session_id=native)
                    hook(recovered, native, 'Stop', kind=kind)
                else:
                    wait(lambda: any(row.get('pane') == recovered and row.get('resumed')
                                     for line in (root / 'agy.jsonl').read_text().splitlines()
                                     if (row := json.loads(line))), 'AGY did not resume its native conversation')
                def sent_without_retry():
                    result = success(actor(owner, 'kanban', 'show', str(task['id'])))
                    return result['revision'] == task['revision'] + 1 \
                        and result['state'] == 'in-progress' and result['delivery']['queuedAt']

                wait(sent_without_retry, 'recovery did not dispatch without a second continue request')
                current = success(command('continue', task, *args))
                assert current['status'] == 'recovered' and current['repeated'], current
                assert current['executor']['thread'] == original['thread'], current
                assert current['revision'] == task['revision'] + 1, current
                assert success(command('continue', task, *args))['repeated']
                failure(command('continue', task, *args[:2], '--note', 'Different instructions'), 'different inputs')
                if tool == 'antigravity':
                    wait(lambda: any(row.get('pane') == recovered and 'New work only' in row['text']
                                     for line in (root / 'agy.jsonl').read_text().splitlines()
                                     if (row := json.loads(line))), 'AGY did not receive the follow-up')
                    after = [json.loads(line) for line in (root / 'agy.jsonl').read_text().splitlines()]
                    delivered = [row['text'] for row in after if row['pane'] == recovered and row['text']]
                else:
                    delivered = [row[4] for row in task_notices(task['id']) if native == row[2] and 'Carry out this new follow-up' in row[4]]
                    if tool == 'codex':
                        assert len(delivered) == 2
                        delivered = delivered[-1:]
                assert len(delivered) == 1 and 'New work only' in delivered[0], delivered
                assert 'Old instruction' not in delivered[0], delivered
                print('PASS historical task search, closed-session recovery, and deduplication for ' + tool)

            fresh_request = ('kanban', 'intake', '--title', 'Unrelated invoice validation',
                             '--description', 'Define a new invoice check', '--request-id', str(uuid.uuid4()))
            fresh = success(actor(owner, *fresh_request))
            assert fresh['status'] == 'created', fresh
            retried = success(actor(owner, *fresh_request))
            assert retried['status'] == 'existing-card' and retried['id'] == fresh['id'], retried
            assert not success(actor(owner, 'kanban', 'show', str(fresh['id'])))['assignee']
            print('PASS Agent intake searches first, prioritizes original sessions, and reuses its new-card receipt')

            missing = card('Fallback without history')
            unassigned = success(command('continue', missing, '--preview'))
            assert unassigned['target']['status'] == 'unavailable', unassigned
            old = spawn('Unavailable Executor', 'codex')
            former, native = ready_executor(old, 'codex')
            task = card('Fallback when recovery exits', old)
            task = success(command('update', task, '--state', 'in-progress', pane=old))
            task = success(command('update', task, '--state', 'review', '--note', 'Review recorded outcome'))
            task = success(command('update', task, '--state', 'done', '--verification', 'Accepted historical result'))
            task = user_reopen(task)
            tmux('kill-pane', '-t', old)
            (root / 'failed-resume-id').write_text(native)
            request = follow_args()
            recovery = success(command('continue', task, *request))
            pane = recovery['target']['pane']
            wait(lambda: pane_dead(pane), 'failed recovery did not remain available for diagnosis')
            fallback = success(command('continue', task, *request))
            assert fallback['target']['status'] == 'unavailable' and pane in fallback['target']['reason'], fallback
            replacement = spawn('Fresh verified replacement', 'codex')
            executor, _ = ready_executor(replacement, 'codex')
            args = (*request, '--fallback-pane', replacement, '--fallback-thread', executor['thread'])
            fallback = success(command('continue', task, *args))
            assert fallback['status'] == 'replacement' and fallback['fallbackReason'], fallback
            assert success(command('continue', task, *args))['repeated']
            verified = success(actor(owner, 'kanban', 'show', str(task['id'])))
            assert verified['history'][-1]['previousAssignee']['thread'] == former['thread']
            assert verified['continuations'][-1]['fallbackReason'] == fallback['fallbackReason']
            notices = [row for row in task_notices(task['id']) if 'New work only' in row[4]]
            assert len(notices) == 1 and 'Old instruction' not in notices[0][4]
            print('PASS no-history feedback, diagnosed recovery failure, and recorded fallback without replay')

            hosted_direction = str(uuid.uuid4())
            hosted = success(result(run([core, 'direction', 'add-hosted-subdirection',
                                         '--owner-node', 'owner-node', '--direction', hosted_direction,
                                         '--executor-defaults={"revision":0,"defaults":null}',
                                         '--name', 'Past paired Executor', '--request-id', str(uuid.uuid4()),
                                         '--profile={"tool":"codex","model":"gpt-6.1-terra",'
                                         '"effort":"high","no_fast":true}'])))['pane']
            previous, native = ready_executor(hosted, 'codex')
            target = {'mode': 'continue-target', 'executor': {
                'thread': previous['thread'], 'title': previous['title'], 'direction': hosted_direction,
            }, 'direction': hosted_direction, 'hostOwner': 'owner-node', 'launch': False}
            previous_session = location(hosted).split(':', 1)[0]

            def paired(launch):
                return success(result(run([core, 'web-kanban-call'], input=json.dumps({**target, 'launch': launch}))))

            assert paired(False)['status'] == 'ready'
            tmux('kill-pane', '-t', hosted)
            assert previous_session not in tmux('list-sessions', '-F', '#{session_id}').splitlines()
            wait(lambda: paired(False)['status'] == 'restorable',
                 'paired Inventory did not observe the end of the original host', diagnostic=lambda: paired(False))
            restoring = paired(True)
            assert restoring['status'] == 'starting', restoring
            assert paired(True) == restoring
            resumed = restoring['pane']
            assert ready(resumed)['argv'] == ['resume', native]
            assert tmux('display-message', '-pt', resumed, '#{@workbench_direction_host_owner}') == 'owner-node'
            assert tmux('display-message', '-pt', resumed, '#{@workbench_direction_subdirection_owner}') == hosted_direction
            register(resumed, session_id=native)
            hook(resumed, native, 'Stop')
            verified = paired(False)
            assert verified['status'] == 'ready' and verified['resumed'], verified
            assert verified['executor']['thread'] == previous['thread']
            print('PASS paired Core recreates the original hosted direction after its last pane has closed')

        try:
            tmux('-f', '/dev/null', 'new-session', '-ds', 'unmanaged', 'sleep 180')
            tmux('set-option', '-w', '-t', 'unmanaged:', 'remain-on-exit', 'on')
            legacy = tmux('new-session', '-dPF', '#{pane_id}', '-s', 'legacy-exit', 'exec sh -i')
            legacy_id = str(uuid.uuid4())
            legacy_thread = str(uuid.uuid4())
            tmux('set-option', '-t', 'legacy-exit', '@workbench_direction', legacy_id)
            tmux('set-option', '-p', '-t', legacy, '@workbench_direction_expert', legacy_id)
            tmux('set-option', '-p', '-t', legacy, '@workbench_direction_thread', legacy_thread)
            tmux('set-option', '-w', '-t', legacy, 'remain-on-exit', 'on')
            with daemon_log.open('w') as log, running_daemon(core, environment, stderr=log):
                if '--folders-only' in sys.argv:
                    def create_in_folder(title):
                        call = run([core, 'direction', 'create', '--name', title, '--folder', 'unmanaged',
                                    '--cli', 'codex', '--goal-stdin'], input='Check the Workbench')
                        pane = success(result(call))['pane']
                        wait(lambda: (root / f'ready-{pane}.json').exists(), 'missing folder Agent')
                        return pane, register(pane)

                    def info(pane, fmt):
                        return tmux('display-message', '-pt', pane, fmt)

                    first, thread = create_in_folder('one')
                    second, _ = create_in_folder('two')
                    source = info(first, '#{session_id}')
                    assert source == info(second, '#{session_id}')
                    assert info(first, '#{session_name}') == 'unmanaged (2)'
                    assert info(second, '#{@workbench_agent_folder}') == 'unmanaged'
                    assert not info(second, '#{@workbench_direction}')
                    key = info(first, '#{pid}.#{start_time}.#{s/%//:pane_id}.#{pane_pid}')
                    snapshot = success(result(run([core, 'snapshot', '--observe', '--json'])))
                    agent = next(a for a in snapshot['agents'] if a['target']['pane_id'] == first)
                    move = [core, 'direction', 'move-to-folder', '--pane', first, '--source', source,
                            '--agent', agent['instance_id'], '--folder', '工作台', '--key']
                    assert run(move + ['0.0.0.0']).returncode
                    assert info(first, '#{session_id}') == source
                    assert '工作台' not in tmux('list-sessions', '-F', '#{session_name}')
                    other = tmux('split-window', '-dhPF', '#{pane_id}', '-t', first, 'sleep 30')
                    assert run(move + [key]).returncode
                    assert info(other, '#{session_id}') == source
                    tmux('kill-pane', '-t', other)
                    request = {'agent': agent['instance_id'], 'pane': key, 'source': source, 'folder': '工作台'}
                    tmux('set-option', '-w', '-t', first, '@agent_focus', '1')
                    moved = success(result(run([node_path, '--input-type=module', '-e', """
const { LocalNode } = await import(process.env.TMUX_AGENT_WORKBENCH_WEB_DIR + "/tmux.mjs");
const local = new LocalNode({core: process.env.TMUX_AGENT_WORKBENCH_BIN});
try {
  const input = JSON.parse(process.argv[1]);
  const target = (await local.pane(input.pane)).window;
  const result = await local.request('move-agent-folder', input);
  await local.request('pin', {scope:'agent', target, pane:input.pane, pinned:false});
  console.log(JSON.stringify(result));
} finally { local.close(); }
process.exit(0);
""", json.dumps(request)])))
                    assert not info(first, '#{@agent_focus}')
                    assert moved['session'] == info(first, '#{session_id}') != source
                    assert info(first, '#{@workbench_agent_folder}') == '工作台'
                    assert info(first, '#{pid}.#{start_time}.#{s/%//:pane_id}.#{pane_pid}') == key
                    def followed():
                        rows = success(result(run([core, 'snapshot', '--json'])))['agents']
                        return any(a['instance_id'] == agent['instance_id'] and a.get('hook_session_id') == thread
                                   and a['target']['session_id'] == moved['session'] for a in rows)
                    wait(followed, 'Agent lost its thread')
                    sidebar = tmux('split-window', '-dhPF', '#{pane_id}', '-t', first, core, 'sidebar')
                    tmux('set-option', '-pt', sidebar, '@pane_role', 'sidebar')
                    wait(lambda: info(sidebar, '#{@workbench_sidebar_runtime}'), 'sidebar missing')
                    close_from_core(first)
                    wait(lambda: moved['session'] not in tmux('list-sessions', '-F', '#{session_id}').splitlines(),
                         'empty folder was not retired')
                    assert info(second, '#{session_id}') == source
                    script = """
const { LocalNode } = await import(process.env.TMUX_AGENT_WORKBENCH_WEB_DIR + "/tmux.mjs");
const local = new LocalNode({core: process.env.TMUX_AGENT_WORKBENCH_BIN});
try {
  const result = await local.launch({role:'direction', newSession:'Check release',
    goal:'Check release.\\nFix Workbench', profile:{tool:'antigravity'}});
  console.log(JSON.stringify(result));
} finally { local.close(); }
process.exit(0);
"""
                    created = success(result(run([node_path, '--input-type=module', '-e', script])))
                    assert created['pane']['folder'] == '工作台', created
                    log_path = root / 'agy.jsonl'
                    wait(lambda: log_path.exists() and 'Fix Workbench' in log_path.read_text(), 'missing AGY goal')
                    print('PASS Web launch, AGY goal and folder receipt')
                    print('PASS folder isolation, reuse, stale guard, live move, thread and close')
                    return
                if '--inbox-only' in sys.argv:
                    def peer():
                        pane = tmux('new-window', '-dPF', '#{pane_id}', '-t', 'unmanaged:', '-n', 'Inbox', str(codex))
                        wait(lambda: (root / f'ready-{pane}.json').exists(), 'peer failed to start')
                        return pane, register(pane)

                    inbox, thread = peer()
                    other, destination = peer()
                    (config / 'inbox-thread').write_text(thread)
                    for event in ('SessionStart', 'UserPromptSubmit'):
                        output = hook(inbox, thread, event, prompt='Plan a change')
                        assert 'kanban delegate' in str(output), output
                        assert 'kanban delegate' not in str(hook(other, destination, event))
                    hook(other, destination, 'Stop')
                    task = success(actor(inbox, 'kanban', 'create', '--title', 'Intake fixture',
                                         '--description', 'Verify real peer assignment'))
                    key = str(task['id'])
                    success(actor(inbox, 'kanban', 'delegate', key, '--revision', str(task['revision']), '--pane', other))
                    current = success(actor(other, 'kanban', 'show', key))
                    assert destination in json.dumps(current), current
                    wait(lambda: any(row[2] == destination for row in task_notices(task['id'])), 'missing peer delivery')
                    print('PASS Inbox hook isolation, create, delegate, peer read and notification')
                    return
                if '--continuation-only' in sys.argv:
                    historical_continuation()
                    return
                if '--mixed-only' in sys.argv:
                    mixed_providers()
                    return
                wait(lambda: tmux('show-options', '-pqv', '-t', legacy, 'remain-on-exit') == 'on'
                     and not tmux('show-options', '-wqv', '-t', legacy, 'remain-on-exit'),
                     'legacy window-wide retention was not moved to the owner pane')
                assert tmux('show-options', '-wqv', '-t', 'unmanaged:', 'remain-on-exit') == 'on'
                assert_shell_exits(legacy)
                legacy_session = tmux('display-message', '-pt', legacy, '#{session_id}')
                tmux('send-keys', '-t', legacy, 'C-d')
                wait(lambda: tmux('display-message', '-pt', legacy, '#{pane_dead}') == '1'
                     or (root / f'ready-{legacy}.json').exists(), 'owner pane was not retained')
                assert success(result(run([core, 'direction', 'ensure', '--session', legacy_session])))['pane'] == legacy
                argv = ready(legacy)['argv']
                assert 'resume' in argv and legacy_thread in argv, argv
                tmux('kill-session', '-t', 'legacy-exit')

                with attached_client('unmanaged', 28):
                    crashed, crashed_session, _, crashed_thread = make_owner('unexpected-exit')
                    old_pid = ready(crashed)['pid']
                    os.kill(old_pid, signal.SIGKILL)
                    new = wait(lambda: (entry := ready(crashed))['pid'] != old_pid and entry,
                               'unexpected exit did not resume the retained owner',
                               diagnostic=lambda: (
                                   ready(crashed), tmux('display-message', '-pt', crashed,
                                        '#{pane_dead}|#{pane_dead_signal}|#{pane_pid}|#{remain-on-exit}'),
                                   sum('respawn-pane' in row and crashed in row
                                       for row in tmux('show-messages').splitlines())))
                    assert 'resume' in new['argv'] and crashed_thread in new['argv'], new
                    assert location(crashed).split(':')[0] == crashed_session
                    tmux('kill-session', '-t', crashed_session)

                    browser, browser_session, _, browser_thread = make_owner('explicit-core-close')
                    old_pid = ready(browser)['pid']
                    close_from_core(browser)
                    also_remain_closed(browser, old_pid)
                    explicit = success(result(run([core, 'direction', 'ensure', '--session', browser_session])))
                    assert explicit['pane'] == browser, explicit
                    new = wait(lambda: (entry := ready(browser))['pid'] != old_pid and entry,
                               'explicit ensure did not resume the closed owner')
                    assert 'resume' in new['argv'] and browser_thread in new['argv'], new
                    resumed_pid = new['pid']
                    os.kill(resumed_pid, signal.SIGKILL)
                    new = wait(lambda: (entry := ready(browser))['pid'] != resumed_pid and entry,
                               'unexpected exit after manual resume did not recover')
                    assert 'resume' in new['argv'] and browser_thread in new['argv'], new
                    tmux('kill-session', '-t', browser_session)

                    native, native_session, _, _ = make_owner('explicit-menu-close')
                    old_pid = ready(native)['pid']
                    close_from_menu(native, native_session, 'agent')
                    also_remain_closed(native, old_pid)
                    tmux('kill-session', '-t', native_session)

                    owner, session, owner_window, _ = make_owner('explicit-window-close')
                    other = tmux('new-window', '-dt', session, '-PF', '#{window_id}', 'sleep 90')
                    close_from_menu(owner, session, 'window')
                    assert owner_window != other
                    deadline = time.monotonic() + 2
                    while time.monotonic() < deadline:
                        assert tmux('list-windows', '-t', session, '-F', '#{window_id}') == other
                        time.sleep(.08)
                    tmux('kill-session', '-t', session)
                    print('PASS explicit direction Agent and window closes stay closed; crashes and manual resume still work')

                if '--recovery-only' in sys.argv[2:]:
                    return

                tmux('set-option', '-g', '@sidebar_auto_create', 'off')
                tmux('set-option', '-g', '@workbench-disable-git', 'on')
                tmux('run-shell', shlex.join(['bash', str(plugin)]))
                icon = tmux('show-option', '-gqv', '@adaptive_action_workbench_quick_agent_icon')
                status_range = tmux('show-option', '-gqv', '@adaptive_action_workbench_quick_agent_range')
                assert icon == '+' and status_range == 'wb_quick_agent'
                assert tmux('show-option', '-gqv', '@adaptive_action_workbench_quick_agent_visible') == '1'
                tmux('set-option', '-g', 'mouse', 'on')
                tmux('set-option', '-g', 'status-position', 'bottom')
                tmux('set-option', '-g', 'status-left', f'#[range=user|{status_range}] {icon} #[range=]')
                tmux('set-option', '-g', 'status-right', '')
                new_direction = create_from_status_plus('unmanaged', '快捷新建', managed=False)
                # Both managed commands forward the selected CLI, model and role to the new pane.
                state = root / 'state/tmux-agent-workbench'
                profiles = {path: path.read_bytes() if path.exists() else None
                            for path in (state / 'last-direction-launch.json', state / 'last-executor-launch.json')}
                profile = json.dumps({'tool': 'claude', 'model': 'sonnet', 'effort': 'high'})
                created = success(result(run([core, 'direction', 'create', '--name',
                                              'claude-direction-fixture', '--profile=' + profile])))['pane']
                claude_flags = ['--dangerously-skip-permissions', '--model', 'sonnet', '--effort', 'high', '--']
                assert ready(created)['argv'][:-1] == claude_flags
                assert 'All managed Agents are peers' in ready(created)['argv'][-1]
                session_id, direction_id = tmux('display-message', '-p', '-t', created,
                                               '#{session_id}|#{@workbench_direction}').split('|')
                failure(result(run([core, 'direction', 'add-subdirection',
                                    '--session', session_id, '--direction', direction_id,
                                    '--name', 'Claude member',
                                    '--profile={"tool":"claude-trae","model":"DeepSeek-V4.1-Flash"}',
                                    '--message=fixture initial goal'])), 'selected CLI is unavailable')
                request_id = str(uuid.uuid4())
                args = ['add-subdirection', '--session', session_id, '--direction', direction_id,
                        '--name', 'Claude member', '--profile={"tool":"claude","model":"sonnet","effort":"high"}',
                        '--request-id', request_id, '--message=fixture initial goal']
                no_reader = {'TMUX_AGENT_WORKBENCH_NODE': str(root / 'missing-node')}
                selected = success(result(run([core, 'direction', *args], env=no_reader)))
                assert success(result(run([core, 'direction', *args], env=no_reader))) == selected
                receipt = selected['launchReceipt']
                assert receipt['selected']['model'] == 'sonnet' and receipt['selected']['effort'] == 'high'
                assert receipt['actual'] is None and 'not verified' in receipt['verification']
                assert 'fixture initial goal' in ready(selected['pane'])['argv'][-1]
                old_pid = ready(created)['pid']
                os.kill(old_pid, signal.SIGKILL)
                relaunched = success(result(run([core, 'direction', 'ensure', '--session', session_id])))['pane']
                restored = wait(lambda: (entry := ready(relaunched))['pid'] != old_pid and entry,
                                'alternate direction launcher was not restored')
                assert relaunched == created and restored['argv'][:-1] == claude_flags
                tmux('kill-session', '-t', session_id)
                for path, previous in profiles.items():
                    if previous is None:
                        path.unlink(missing_ok=True)
                    else:
                        path.write_bytes(previous)
                print('PASS both direction roles launch and restore the selected CLI and model')
                catalog = success(result(run([core, 'web-launch-profiles'])))
                ids = {provider['id'] for provider in catalog['providers']}
                assert {'claude', 'opencode', 'pi', 'traex'} <= ids
                assert not {'claude-trae', 'opencode-trae', 'pi-trae'} & ids
                with attached_client('unmanaged', 28):
                    caller = tmux('display-message', '-pt', 'unmanaged:', '#{pane_id}')
                    client = wait(lambda: tmux('list-clients', '-t', 'unmanaged', '-F', '#{client_name}'),
                                  'launch menu fixture did not attach')
                    menu = [core, 'status-menu', 'menu', '--pane', caller, '--client', client, '--json']
                    for view in ('launch', 'direction-tool'):
                        listing = success(result(run([*menu, '--view', view])))
                        choices = {item['id'] for item in listing['items']}
                        assert {'claude', 'opencode', 'pi', 'traex'} <= choices, listing
                        assert not {'claude-trae', 'opencode-trae', 'pi-trae'} & choices, listing
                    hidden = success(result(run([*menu, '--view', 'configure', '--tool', 'opencode-trae',
                                                 '--model', 'workbench-trae/DeepSeek-V4.1-Flash'])))
                    assert 'opencode-trae' not in json.dumps(hidden), hidden
                    assert 'DeepSeek-V4.1-Flash' not in json.dumps(hidden), hidden
                saved_agent = state / 'last-agent-launch.json'
                previous_agent = saved_agent.read_bytes() if saved_agent.exists() else None
                direct_commands = root / 'direct-commands'
                direct_commands.mkdir()
                for command in ('tmux', 'env'):
                    (direct_commands / command).symlink_to(shutil.which(command))
                direct_path = str(root) + os.pathsep + str(direct_commands)
                anchor = tmux('new-session', '-dPF', '#{pane_id}|#{session_id}', '-s', 'bridge-reuse-fixture',
                              'exec sleep 45')
                caller, target = anchor.split('|')
                tmux('set-option', '-t', target, 'default-shell', '/bin/sh')
                try:
                    for bridge in ('opencode-trae', 'pi-trae'):
                        saved_agent.write_text(json.dumps({'tool': bridge, 'model': 'workbench-trae/DeepSeek-V4.1-Flash'}))
                        launched = success(result(run([core, 'web-launch-agent', '--pane', caller,
                                                       '--session', target], env={'PATH': direct_path})))['pane']
                        entry = ready(launched)
                        assert entry['tool'] == bridge.removesuffix('-trae'), entry
                        assert '--model' not in entry['argv'], entry
                        tmux('kill-pane', '-t', launched)
                finally:
                    tmux('kill-session', '-t', target)
                    if previous_agent is None:
                        saved_agent.unlink(missing_ok=True)
                    else:
                        saved_agent.write_bytes(previous_agent)
                print('PASS menus omit bridge variants and old launch callbacks and preferences use native defaults')
                assert uuid.UUID(new_direction)
                expert = success(result(run([core, 'direction', 'create', '--name', 'integration'])))['pane']
                assert tmux('show-options', '-pqv', '-t', expert, 'remain-on-exit') == 'on'
                assert not tmux('show-options', '-wqv', '-t', expert, 'remain-on-exit')
                assert_shell_exits(expert)
                print('PASS Agents resume in place and temporary shells close on Ctrl-D')
                root_thread = register(expert)
                primary = success(actor(expert, 'identity'))
                assert primary == {
                    'direction': primary['direction'], 'session': primary['session'], 'pane': expert,
                    'role': 'direction-owner', 'owner': expert, 'socket': str(Path(socket).resolve()),
                }, primary
                other_session = tmux('display-message', '-p', '-t', 'unmanaged:', '#{session_id}')
                failure(actor(expert, 'spawn', '--owner', '--name', 'Outside', '--session', other_session),
                        'current managed session')
                failure(human('spawn', '--owner', '--name', 'No actor', '--session', primary['session']),
                        'run from a Workbench agent pane')
                failure(human('spawn', '--session', primary['session']), 'run from a Workbench agent pane')
                before_product = tmux('list-windows', '-a', '-F', '#{session_id}:#{window_id}')
                failure(human('add-subdirection', '--session', primary['session'], '--direction', str(uuid.uuid4()),
                              '--name', 'Stale direction'), 'direction changed')
                failure(human('add-subdirection', '--session', other_session, '--direction', primary['direction'],
                              '--name', 'Unmanaged direction'), 'direction changed')
                failure(human('add-subdirection', '--session', 'integ', '--direction', primary['direction'],
                              '--name', 'Unknown target'), 'existing managed Workbench direction')
                failure(human('add-subdirection', '--session', '$9999', '--direction', primary['direction'],
                              '--name', 'Removed session'), '')
                assert tmux('list-windows', '-a', '-F', '#{session_id}:#{window_id}') == before_product

                product_name = '产品添加'
                product_task = "核对用户的 '目标'\n保留第二行"
                product = success(human('add-subdirection', '--session', primary['session'],
                                        '--direction', primary['direction'], '--name', product_name,
                                        '--message', product_task))['pane']
                register(product)
                launched = ready(product)
                assert '--yolo' in launched['argv'] and '--no-alt-screen' not in launched['argv']
                assert launched['argv'][launched['argv'].index('--model') + 1] == 'gpt-6.1-terra'
                header, body = parse_message(launched['argv'][-1])
                assert header['type'] == 'direction.launch-assigned' and header['sender']['role'] == 'operator', header
                assert header['title'] == product_name and header['recipient']['direction'] == primary['direction'], header
                assert 'All managed Agents are peers' in header['instruction'] and body == product_task
                assert (Path(launched['cwd']) / 'AGENTS.md').is_file()
                assert tmux('display-message', '-p', '-t', product, '#{window_name}') == product_name
                assert success(actor(product, 'identity')) == {
                    **primary, 'pane': product, 'role': 'subdirection-owner', 'owner': product,
                }

                assert any(member['pane'] == product for member in success(actor(expert, 'status'))['members'])
                request_id = str(uuid.uuid4())
                retry_args = ['add-subdirection', '--session', primary['session'], '--direction', primary['direction'],
                              '--name', 'Retry fixture', '--request-id', request_id, '--message', 'Run once']
                first_launch = success(human(*retry_args))
                assert success(human(*retry_args)) == first_launch
                failure(human(*retry_args[:-1], 'Different task'), 'launch request changed')
                tmux('set-option', '-p', '-t', first_launch['pane'], '@workbench_direction_launch_state', 'starting')
                failure(actor(expert, 'assign', '--pane', first_launch['pane'], '--message', 'Do not send'),
                        'still starting')
                tmux('set-option', '-p', '-t', first_launch['pane'], '@workbench_direction_launch_state', 'complete')
                tmux('respawn-pane', '-k', '-t', first_launch['pane'], 'exec sleep 30')
                failure(human(*retry_args), 'Executor process changed')
                menu_name = '菜单 O\'Reilly "目标" %2'
                menu_task = '检查 \'$HOME\'、"中文"、%1 和 \\路径'
                menu_pane = create_from_status_plus(primary['session'], menu_name, managed=True,
                                                    task=menu_task, customize=True)
                selected = ['-c', 'tui.status_line=["model-with-reasoning"]', '--model', 'fixture-model',
                            '-c', 'model_reasoning_effort="xhigh"', '--yolo', '-c', 'service_tier="default"']
                assert ready(menu_pane)['argv'][:-1] == selected
                header, body = parse_message(ready(menu_pane)['argv'][-1])
                assert header['type'] == 'direction.launch-assigned' and body == menu_task
                assert tmux('show-option', '-pqv', '-t', menu_pane,
                            '@workbench_direction_subdirection_owner') == primary['direction']
                likewise = create_from_status_plus(primary['session'], '快捷独立方向', managed=True)
                assert uuid.UUID(likewise) and likewise != primary['direction']
                no_task = create_from_status_plus(primary['session'], 'No initial task', managed=True, task='')
                assert ready(no_task)['argv'][ready(no_task)['argv'].index('--model') + 1] == 'gpt-6.1-terra'
                header, body = parse_message(ready(no_task)['argv'][-1])
                assert header['type'] == 'lifecycle.ready' and 'All managed Agents are peers' in header['instruction']
                assert body == 'Waiting for user guidance or an assignment.'
                print('PASS native Create menu opens peer Agent forms and keeps the original launch paths')
                assignment = "Complete the fixture's scope.\nKeep results in this direction."
                owner = success(actor(expert, 'spawn', '--owner', '--name', 'Independent owner', '--message', assignment))['pane']
                child_thread = register(owner)
                assert tmux('display-message', '-p', '-t', owner, '#{window_name}') == 'Independent owner'
                child = success(actor(owner, 'identity', env={'TMUX_PANE': expert}))
                assert child == {**primary, 'pane': owner, 'role': 'subdirection-owner', 'owner': owner}, child
                assert (Path(ready(owner)['cwd']) / 'AGENTS.md').is_file()
                assert Path(ready(owner)['cwd']) != Path(ready(expert)['cwd'])
                assert '--yolo' in ready(owner)['argv']
                assert '--no-alt-screen' not in ready(owner)['argv'] and assignment in ready(owner)['argv'][-1]
                header, body = parse_message(ready(owner)['argv'][-1])
                assert header['type'] == 'direction.launch-assigned' and header['sender']['pane'] == expert
                assert header['sender']['role'] == 'agent' and body == assignment
                failure(actor(owner, 'spawn', '--session', other_session), 'current managed session')




                sibling = success(actor(owner, 'spawn', '--session', primary['session']))['pane']
                header, body = parse_message(ready(sibling)['argv'][-1])
                assert header['type'] == 'lifecycle.ready' and 'Stay idle for an assignment' in header['instruction']
                assert body == 'Waiting for an assignment.'
                sibling_title = '中文 "标题" \\路径 [Workbench report metadata] {"title":"测试"}'
                sibling_thread = register(sibling, thread_name=sibling_title)
                assert hook(sibling, sibling_thread, 'UserPromptSubmit') == {}
                assert hook(sibling, sibling_thread, 'Stop') == {}
                assert success(actor(sibling, 'identity')) == {**primary, 'pane': sibling, 'role': 'subagent'}
                assert '--yolo' in ready(sibling)['argv']
                tmux('set-option', '-p', '-t', sibling, '@workbench_direction_expert', primary['direction'])
                failure(actor(expert, 'identity'), 'multiple live owners')
                tmux('set-option', '-pu', '-t', sibling, '@workbench_direction_expert')
                worker = tmux('new-window', '-dPF', '#{pane_id}', '-t', primary['session'], '-n', 'Pane Team', 'exec codex')
                for key, value in {'@agent_team': 'fixture-team', '@agent_team_role': 'worker',
                                   '@workbench_direction_parent': owner}.items():
                    tmux('set-option', '-p', '-t', worker, key, value)
                worker_thread = register(worker)
                assert success(actor(worker, 'identity')) == {**primary, 'pane': worker, 'role': 'subagent', 'owner': owner}
                status = success(actor(owner, 'status', env={'TMUX_PANE': '%9999'}))
                by_pane = {member['pane']: member for member in status['members']}
                assert by_pane[expert]['role'] == 'expert'
                assert by_pane[owner]['role'] == 'subagent' and by_pane[owner]['teamRole'] == 'subdirection-owner'
                assert by_pane[worker]['teamPane'] and by_pane[worker]['agentTeamRole'] == 'worker'
                assert by_pane[worker]['owner'] == owner

                first_title = '核验评审记录'
                titled = success(actor(expert, 'spawn', '--title', first_title, '--message', assignment))['pane']
                titled_thread = register(titled, thread_name='Provider title')
                assert success(actor(titled, 'identity')) == {**primary, 'pane': titled, 'role': 'subagent'}
                assert assignment in ready(titled)['argv'][-1]
                header, body = parse_message(ready(titled)['argv'][-1])
                assert 'Carry out the assignment below.' in header['instruction'] and body == assignment

                def member_title():
                    members = success(actor(expert, 'status'))['members']
                    return next(member['title'] for member in members if member['pane'] == titled)

                wait(lambda: member_title() == first_title, 'director title missing from roster')
                assert tmux('display-message', '-p', '-t', titled, '#{window_name}') == first_title
                second_title = '复核「评论」, #记录'
                reassign = ['assign', '--pane', titled, '--title', second_title, '--message', 'fixture reassignment']
                failure(actor(sibling,'assign','--pane',sibling,'--message','self'), 'another verified Agent')
                failure(actor(expert, *reassign, env={'WB_FIXTURE_REJECT_QUEUE': '1'}), 'Codex could not queue')
                assert tmux('display-message', '-p', '-t', titled, '#{window_name}') == first_title
                assert success(actor(expert, *reassign)) == {'queued': True, 'titleApplied': True}
                assert hook(titled, titled_thread, 'UserPromptSubmit', thread_name='Another provider title') == {}
                assert hook(titled, titled_thread, 'Stop') == {}
                wait(lambda: member_title() == second_title, 'reassigned title missing from roster')
                assert tmux('display-message', '-p', '-t', titled, '#{window_name}') == second_title

                # Exceed the configured split threshold with registered windows.
                extra_owners = [
                    success(actor(expert, 'spawn', '--owner', '--name', f'Extra owner {i}'))['pane']
                    for i in range(5)
                ]
                for pane in extra_owners:
                    register(pane)
                owner_windows = {pane: location(pane) for pane in (owner, *extra_owners)}
                assert len(set(owner_windows.values())) == 6
                assert all(window.startswith(primary['session'] + ':') for window in owner_windows.values())

                ordinary = [
                    tmux('new-window', '-dPF', '#{pane_id}', '-t', other_session + ':', 'exec codex')
                    for _ in range(2)
                ]
                ordinary_threads = [register(pane) for pane in ordinary]
                same = success(title(owner, child_thread, 'Reviewed subdirection', 'integration'))
                assert same['status'] in ('renamed', 'preserved'), same
                for destination in ('unmanaged', 'fresh-session'):
                    failure(title(owner, child_thread, 'Move subdirection', destination),
                            'registered Workbench direction members keep their direction')
                assert success(result(run([core, 'auto-split', 'status'])))['pending'] == []
                assert {pane: location(pane) for pane in owner_windows} == owner_windows

                # A plain agent in the same managed session is still movable.
                unregistered = tmux('new-window', '-dPF', '#{pane_id}', '-t', primary['session'] + ':', 'exec codex')
                moved = success(title(unregistered, register(unregistered), 'Ordinary task', 'fresh-session'))
                assert moved['status'] == 'renamed', moved
                assert tmux('display-message', '-p', '-t', unregistered, '#{session_name}') == 'fresh-session'

                success(actor(expert, 'assign', '--pane', owner, '--message', 'fixture peer assignment'))
                success(actor(expert, 'assign', '--pane', sibling, '--message', 'fixture second peer assignment'))
                failure(actor(expert, 'assign', '--pane', worker, '--message', 'forbidden'), 'live independent Agent matching the requested destination')
                # Verified peers in other sessions are valid destinations, unlike team panes.
                success(actor(expert, 'assign', '--pane', ordinary[0], '--message', 'fixture cross-session peer'))
                success(actor(owner,'assign','--pane',sibling,'--message','peer steering'))
                failure(actor(expert, 'complete', '--pane', worker), 'choose a live Agent')
                assert success(actor(sibling, 'complete', '--pane', owner))['completed']
                completion_option = '@workbench_direction_complete'
                owner_pid = tmux('display-message', '-p', '-t', owner, '#{pane_pid}')
                assert success(actor(owner, 'complete')) == {'pane': owner, 'completed': True}
                assert tmux('display-message', '-p', '-t', owner, '#{pane_dead}') == '0'
                assert success(actor(expert, 'complete', '--pane', owner))['completed']
                reopen_message = 'fixture reopens owner'
                reopen = ['assign', '--pane', owner, '--message', reopen_message]
                failure(actor(expert, *reopen, env={'WB_FIXTURE_REJECT_QUEUE': '1'}), 'Codex could not queue')
                assert tmux('show-option', '-pqv', '-t', owner, completion_option) == primary['direction']
                assert any(member['pane'] == owner and member.get('completed')
                           for member in success(actor(expert, 'status'))['members'])
                success(actor(expert, *reopen))
                assert tmux('show-option', '-pqv', '-t', owner, completion_option) == ''
                assert tmux('display-message', '-p', '-t', owner, '#{pane_pid}') == owner_pid
                assert not any(member['pane'] == owner and member.get('completed')
                               for member in success(actor(expert, 'status'))['members'])
                staged = {'staged': True, 'delivery': 'after-turn'}
                hook(owner, child_thread, 'UserPromptSubmit')
                hook(sibling, sibling_thread, 'UserPromptSubmit')
                assert success(actor(owner, 'report', '--to',root_thread,'--task','42','--message', 'fixture intermediate update')) == staged
                assert success(actor(owner, 'report', '--to', root_thread, '--message', 'fixture peer report')) == staged
                member_report = "中文汇报\n\n保留 '内容' 和正文末尾的换行\n"
                assert success(actor(sibling, 'report', '--to', root_thread, '--message', member_report,
                                     env={'TMUX_PANE': expert})) == staged
                def reports():
                    return [(row[2], *parse_message(row[4])) for row in queue_records()
                            if parse_message(row[4])[0].get('type') == 'direction.reported']

                assert not reports()
                failure(actor(expert, 'report', '--message', 'forbidden'), '--to')
                failure(human('report', '--message', 'forbidden'), 'run from a Workbench Agent pane')
                hook(owner, child_thread, 'Stop')
                hook(sibling, sibling_thread, 'Stop')
                wait(lambda: len(reports()) >= 3,
                     'Agents did not deliver their reports')
                records = queue_records()
                assert sum('#42 fixture intermediate update' in row[4] for row in records)==1
                rejected = [json.loads(line) for line in (root / 'rejected-queue.jsonl').read_text().splitlines()]
                def assignments(rows):
                    results = []
                    for row in rows:
                        header, body = parse_message(row[4])
                        if header.get('type') != 'direction.assigned' or body == 'peer steering':
                            continue
                        assert header['version'] == 1 and header['sender']['pane'] == expert
                        assert header['sender']['thread'] == root_thread and header['recipient']['thread'] == row[2]
                        results.append((row[2], body))
                    return results

                retried = [(titled_thread, 'fixture reassignment'), (child_thread, reopen_message)]
                assert assignments(rejected) == retried, rejected
                assert all(assignments(records).count(item) == 1 for item in retried), records
                for thread, message in [(ordinary_threads[0], 'fixture cross-session peer'),
                                        (child_thread, 'fixture peer assignment'),
                                        (sibling_thread, 'fixture second peer assignment')]:
                    assert (thread, message) in assignments(records)
                owner_title = next(member['title'] for member in success(actor(expert, 'status'))['members']
                                   if member['pane'] == owner)
                for pane, expected_title, message in [(owner, owner_title, 'fixture peer report'),
                                                      (sibling, sibling_title, member_report)]:
                    received = [(header, body) for thread, header, body in reports()
                                if thread == root_thread and header['sender']['pane'] == pane and body == message]
                    assert len(received) == 1, received
                    header, body = received[0]
                    assert header['sender']['title'] == expected_title and body == message
                assert all(not row[4].endswith('\nforbidden') for row in records)

                ask = ['confirmations', 'request', '--title', 'Choose a scope', '--message', 'May I include the second host?']
                pending = success(actor(owner, *ask))
                uid = pending['id']
                assert [party['thread'] for party in pending['participants']] == [child_thread]
                assert success(actor(owner, *ask))['id'] == uid
                assert success(result(run([core,'web-confirmations','list'])))['items'][0]['id']==uid
                assert success(actor(sibling, 'confirmations', 'list'))['items'] == []
                failure(human(*ask), 'run from a Workbench agent pane')
                failure(actor(sibling, 'confirmations', 'resolve', '--id', uid, '--message', 'Conflicting answer'),
                        'Only the user')
                assert not any(uid in row[4] for row in queue_records()), 'request should not queue a chat turn'
                counts = json.loads(run([core, 'web-confirmations', 'counts']).stdout)
                assert counts[child_thread] == 1
                reply = ['confirmations', 'resolve', '--id', uid, '--message', 'One host only.']
                failure(actor(owner,*reply),'Only the user'); saved=success(result(run([core,'web-confirmations',*reply[1:],'--thread',child_thread],env={'WB_FIXTURE_REJECT_QUEUE':'1'})))['resolution']
                assert saved['from']['thread'] == child_thread
                assert [party['thread'] for party in saved['awaitingDelivery']] == [child_thread]
                assert success(actor(owner, 'confirmations', 'list'))['items'][0]['resolution'] == saved
                success(actor(owner, 'confirmations', 'retry', '--id', uid))
                failure(actor(owner, *reply),'Only the user')
                assert success(actor(owner, 'confirmations', 'list'))['items'] == []
                closed = success(actor(owner, 'confirmations', 'list', '--resolved'))['items'][0]
                assert closed['id'] == uid and closed['resolution']['awaitingDelivery'] == []
                deliveries = [row for row in queue_records() if uid in row[4]]
                assert len(deliveries) == 1 and deliveries[0][2] == child_thread and 'One host only.' in deliveries[0][4]
                header, answer = parse_message(deliveries[0][4])
                assert header['id'] == f'{uid}:{child_thread}' and header['confirmation'] == uid
                assert header['type'] == 'confirmation.resolved' and header['question'] == 'May I include the second host?'
                assert answer == 'One host only.'
                failure(actor(owner, 'confirmations', 'resolve', '--id', uid, '--message', 'Overwrite'),
                        'Only the user')
                reverse = success(actor(sibling, 'confirmations', 'request',
                                        '--title', 'Next host', '--message', 'Use staging?'))['id']
                receipt = run([core, 'web-confirmations', 'resolve', '--thread', sibling_thread,
                               '--id', reverse, '--message', 'Use staging.'])
                assert receipt.returncode == 0, receipt.stderr
                staged_answers = [row for row in queue_records() if reverse in row[4]]
                assert sorted(row[2] for row in staged_answers) == sorted([sibling_thread])
                for row in staged_answers:
                    header, answer = parse_message(row[4])
                    assert header['id'] == f'{reverse}:{row[2]}' and header['sender']['role'] == 'operator'
                    assert 'thread' not in header['sender'] and answer == 'Use staging.'
                nested = success(actor(worker, 'confirmations', 'request',
                                       '--title', 'Pane Team decision', '--message', 'Which branch?'))
                assert [party['thread'] for party in nested['participants']] == [worker_thread]
                votes = [subprocess.Popen(
                    [core, 'web-confirmations', 'resolve', '--thread', thread, '--id', nested['id'],
                     '--message', answer], env=environment, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                    for thread, answer in [(worker_thread, 'Main branch'), (worker_thread, 'Feature branch')]]
                for vote in votes:
                    vote.communicate(timeout=10)
                assert sorted(vote.returncode for vote in votes) == [0, 1]
                assert sorted(row[2] for row in queue_records() if nested['id'] in row[4]) == sorted(
                    [worker_thread])
                print('PASS durable confirmations share one ID, deliver both directions and retry only outstanding recipients')

                inbox = success(result(run([core, 'direction', 'create', '--name', 'Inbox'])))['pane']
                retrospective = success(result(run([core, 'direction', 'create', '--name', 'Retrospective'])))['pane']
                register(inbox)
                register(retrospective)
                choices = success(actor(inbox, 'kanban', 'directions'))['directions']
                assert primary['direction'] in {item['direction'] for item in choices}
                assert {'Inbox', 'Retrospective'} <= {item['name'] for item in choices}
                create = ['kanban', 'create', '--title', 'Kanban fixture', '--description', 'Deploy after review',
                          '--source', 'fixture:request:1']
                task = success(actor(owner,*create))
                assert success(actor(retrospective,*create))==task
                task = success(actor(inbox, *create))
                assert success(actor(inbox, *create)) == task
                task_id = str(task['id'])
                assert task['state'] == 'backlog' and task['revision'] == 1
                assert success(actor(expert,'kanban','list'))['tasks'][0]['id']==task['id']

                def change(pane, action, task, *args, env=None):
                    return actor(pane, 'kanban', action, str(task['id']), '--revision',
                                 str(task['revision']), *args, env=env)

                interrupted = change(inbox, 'assign', task, '--direction', primary['direction'],
                                     env={'WB_FIXTURE_KILL_KANBAN_ASSIGN': '1'})
                assert interrupted['signal'] == 'SIGKILL' and interrupted['status'] is None, interrupted
                board_path = Path(environment['XDG_STATE_HOME']) / 'tmux-agent-workbench/kanban/tasks.json'
                saved = json.loads(board_path.read_text())['tasks'][task_id]
                previous_revision = task['revision']
                task = success(actor(inbox, 'kanban', 'show', task_id))
                # Delivery payloads are durable internal data. The CLI reports only their status.
                legacy_message = saved['delivery'].pop('body')
                assert 'Deploy after review' in legacy_message
                saved['delivery'].pop('senderThread', None)
                persisted = saved['delivery'].pop('envelope')
                assert saved.pop('routing')['direction'] == primary['direction']
                assert task == {**saved, 'retrospective': None,'topic':[],'assignee':None,'verification':None}
                assert task['revision'] == previous_revision + 1 and task['history'][-1]['kind'] == 'assigned'
                assert task['state'] == 'todo' and 'owner' not in task
                assert task['delivery']['queuedAt'] is None and task['assignee'] is None
                queued = task_notices(task_id)
                assert len(queued) == 1
                task = success(actor(inbox, 'kanban', 'dispatch', task_id,
                                     env={'TMUX_AGENT_WORKBENCH_WEB_DIR': str(root)}))
                assert task['delivery']['queuedAt']
                assert task_notices(task_id) == queued, 'A retry must acknowledge the existing queue entry'
                header, body = parse_message(queued[0][4])
                assert header['id'] == persisted['id'] == task['delivery']['key']
                assert body == persisted['body'] and header['task']['revision'] == task['revision']
                print('PASS Kanban acknowledges an already queued notification after SIGKILL without sending it twice')
                assert success(actor(expert, 'kanban', 'show', task_id)) == task
                assert success(actor(sibling,'kanban','show',task_id))==task
                task = success(change(sibling,'update',task,'--note','handoff'))
                failure(change(expert, 'delegate', task, '--pane', worker), 'live independent Agent matching the requested destination')
                task = success(change(expert, 'delegate', task, '--pane', owner))
                assert task['assignee']['thread'] == child_thread and task['delivery']['queuedAt']

                def card_confirmations(pane):
                    return success(actor(pane, 'kanban', 'show', task_id)).get('confirmations', [])

                def web_task(*arguments, env=None):
                    return result(run([core, 'web-confirmations', *arguments], env=env))

                linked_ask = ['confirmations', 'request', '--title', 'Choose a scope',
                              '--message', 'May I include the second host?', '--task', task_id]
                assert success(actor(sibling,'kanban','show',task_id))['id']==int(task_id)
                linked = success(actor(owner, *linked_ask))
                linked_id = linked['id']
                assert linked['taskId'] == int(task_id) and linked_id != uid
                assert success(actor(owner, *linked_ask))['id'] == linked_id
                assert card_confirmations(expert) == [linked] == card_confirmations(owner)
                details = success(result(run([core, 'web-kanban', '--id', task_id])))
                assert details['confirmations'] == [linked]
                assert card_confirmations(inbox)==[linked]
                assert 'confirmations' not in success(actor(expert, 'kanban', 'list'))['tasks'][0]
                failure(web_task('task-resolve', '--task', task_id, '--id', uid, '--message=No'),
                        'not found for this task')

                answer=success(web_task('task-resolve','--task',task_id,'--id',linked_id,'--message=Use the first host.'))

                assert card_confirmations(expert) == card_confirmations(owner) == [answer]
                assert answer['resolution']['awaitingDelivery'] == []
                assert answer['resolution']['via']=='kanban'

                second = success(actor(expert, 'confirmations', 'request', '--task', task_id,
                                       '--title', 'Approve the test run', '--message', 'May I run tests?'))
                receipt = success(web_task('task-resolve', '--task', task_id, '--id', second['id'],
                                           '--message=Yes, run the isolated fixture.',
                                           env={'WB_FIXTURE_REJECT_QUEUE': '1'}))
                assert receipt['resolution']['via'] == 'kanban'
                assert receipt['resolution']['awaitingDelivery'][0]['thread'] == root_thread
                assert success(actor(expert, 'confirmations', 'list'))['items'][0] == receipt
                assert receipt in card_confirmations(expert)
                receipt = success(web_task('task-retry', '--task', task_id, '--id', second['id']))
                assert receipt['resolution']['awaitingDelivery'] == []
                assert receipt in success(actor(expert, 'confirmations', 'list', '--resolved'))['items']
                assert receipt in card_confirmations(expert)
                assert [row[2] for row in queue_records() if second['id'] in row[4]] == [root_thread]
                obsolete = success(actor(owner, 'confirmations', 'request', '--task', task_id,
                                           '--title', 'Old approval', '--message', 'Please choose.'))
                old_id = obsolete['id']
                failure(actor(sibling, 'confirmations', 'skip', '--id', old_id), 'Only the user')
                skipped = success(web_task('task-skip', '--task', task_id, '--id', old_id))
                assert skipped['skippedAt'] and skipped['resolution'] is None
                failure(actor(expert,'confirmations','skip','--id',old_id),'Only the user')
                assert skipped in card_confirmations(expert) and skipped in card_confirmations(owner)
                assert not success(actor(expert, 'confirmations', 'list'))['items']
                assert skipped in success(actor(owner, 'confirmations', 'list', '--resolved'))['items']
                assert root_thread not in json.loads(run([core, 'web-confirmations', 'counts']).stdout)
                failure(actor(expert, 'confirmations', 'resolve', '--id', old_id, '--message', 'Too late'),
                        'Only the user')
                failure(web_task('task-skip', '--task', task_id, '--id', second['id']), 'already been answered')
                assert not any(old_id in row[4] for row in queue_records())
                print('PASS Kanban and conversation share linked decisions, enforce user decisions, and retain answers')

                assert task['assignee']['thread']==child_thread
                stale = task
                task = success(change(owner, 'update', task, '--state', 'in-progress'))
                failure(change(owner, 'update', stale, '--note', 'old write'), 'current revision')
                task = success(change(owner, 'update', task, '--state', 'blocked', '--note', 'waiting on input'))
                assert task['delivery']['to'] == 'direction-owner' and task['delivery']['queuedAt']
                task = success(change(expert, 'update', task, '--note', 'Check the staging configuration'))
                assert task['state'] == 'blocked'
                assert task['delivery']['to'] == 'window-subagent' and task['delivery']['queuedAt']
                assert success(change(owner, 'update', task, '--note', 'Check the staging configuration')) == task
                task = success(change(owner, 'update', task, '--state', 'review'))
                assert task['state'] == 'review' and task['history'][-1]['note'] is None
                assert task['delivery']['to'] == 'direction-owner' and task['delivery']['queuedAt']
                failure(change(owner, 'update', task, '--state', 'done', '--note', 'premature close'), '--verification')


                task = success(change(expert, 'update', task, '--state', 'in-progress', '--note', 'Verify the artifact'))
                assert task['state'] == 'in-progress' and task['delivery']['to'] == 'window-subagent'
                assert task['delivery']['queuedAt']
                task = success(change(owner, 'update', task, '--state', 'in-progress'))
                assert task['state'] == 'in-progress'
                task = success(change(owner, 'update', task, '--state', 'review', '--note', 'Verification attached'))
                assert task['state'] == 'review' and task['delivery']['to'] == 'direction-owner'
                assert success(actor(retrospective, 'kanban', 'list', '--unreviewed'))['tasks'] == []
                task = success(change(expert, 'update', task, '--state', 'done', '--verification', 'verified', '--reflect'))
                assert task['state'] == 'done'
                assert task['delivery']['to'] == 'window-subagent' and task['delivery']['queuedAt']
                failure(change(expert, 'retire', task, '--note', 'Different Agent'), 'requested Executor')
                task = success(change(owner, 'retire', task, '--note', 'Keep the verification artifact'))
                assert task['history'][-1]['kind'] == 'retired' and task['delivery'] is None
                assert success(actor(retrospective, 'kanban', 'list', '--unreviewed'))['tasks'][0]['id'] == int(task_id)
                batch = ['kanban', 'retrospective', '--task', task_id, '--summary', 'Keep revision checks.']

                summary = success(actor(retrospective, *batch))
                assert summary['tasks'] == [int(task_id)]
                assert success(actor(retrospective, 'kanban', 'list', '--unreviewed'))['tasks'] == []
                assert success(actor(expert, 'kanban', 'show', task_id))['retrospective'] == summary['id']
                failure(actor(retrospective, *batch), 'unreviewed card')
                notices = task_notices(task_id)
                assert [row[2] for row in notices] == [
                    root_thread, child_thread, root_thread, root_thread, child_thread,
                    root_thread, child_thread, root_thread, child_thread,
                ], notices
                assert all('Deploy after review' not in row[4] and
                           'Do not reply or update the card just to acknowledge this notice.' in row[4]
                           and parse_message(row[4])[0]['type'] == 'task.updated' for row in notices[2:-1])
                assert [row[2] for row in notices if 'Check the staging configuration' in row[4]] == [child_thread]
                assert parse_message(notices[-1][4])[0]['type'] == 'task.retirement-requested'
                assert 'kanban retire' in notices[-1][4]
                own = success(actor(inbox, 'kanban', 'create', '--title', 'No delegation', '--description', 'Direct task'))
                own = success(change(inbox, 'assign', own, '--direction', primary['direction'],
                                     env={'WB_FIXTURE_REJECT_QUEUE': '1'}))
                assert own['delivery']['queuedAt'] is None
                own = success(actor(inbox, 'kanban', 'dispatch', str(own['id'])))
                assert own['delivery']['queuedAt']
                delivery = own['delivery']
                own = success(change(expert, 'update', own, '--state', 'review', '--note', 'ready'))
                assert own['state'] == 'review' and own['assignee'] is None
                finished = success(actor(expert, 'kanban', 'show', task_id))
                assert finished['revision'] == task['revision'] and finished['history'] == task['history']

                create[-1]='fixture:request:2'; direct = success(actor(expert, *create))
                assert direct['id'] != int(task_id), 'distinct source keys must create distinct cards'
                assert 'owner' not in direct and direct['state']=='backlog'
                assert direct['assignee'] is None and direct['delivery'] is None
                direct = success(change(expert, 'update', direct, '--state', 'in-progress'))
                assert direct['state'] == 'in-progress' and direct['delivery'] is None
                assert success(actor(expert, *create)) == direct
                failure(change(expert, 'assign', direct, '--direction', primary['direction']), 'backlog')
                assert success(actor(inbox,*create))==direct
                failure(actor(expert, *create, '--executor', worker), 'live independent Agent matching the requested destination')
                delegated_create = ['kanban', 'create', '--title', 'Owner to Executor',
                                    '--description', 'Return the verified result', '--source', 'fixture:owner:executor',
                                    '--executor', owner]
                assigned = success(actor(expert, *delegated_create, env={'WB_FIXTURE_REJECT_QUEUE': '1'}))
                assert 'owner' not in assigned and assigned['state'] == 'todo'
                assert assigned['assignee']['thread'] == child_thread and assigned['delivery']['queuedAt'] is None
                assert success(actor(owner, 'kanban', 'show', str(assigned['id']))) == assigned
                assigned = success(actor(expert, *delegated_create))
                assert assigned['delivery']['to'] == 'window-subagent' and assigned['delivery']['queuedAt']
                assert success(actor(expert, *delegated_create)) == assigned
                assert success(change(expert,'delegate',direct,'--pane',owner))['assignee']['thread']==child_thread
                events = task_notices(assigned['id'])
                assert [row[2] for row in events] == [child_thread], events
                assert success(actor(sibling,'kanban','show',str(assigned['id'])))==assigned
                print('PASS Agents handle work directly or assign a verified peer without Inbox delivery')

                def staged_executor(tier):
                    launch = success(actor(expert, 'spawn', '--owner', '--name', f'Fixture {tier}',
                                           '--dispatch-tier', tier, '--dispatch-reason', 'Fixture task scope',
                                           '--message', 'Verify the initial model.'))
                    pane = launch['pane']
                    receipt = launch['launchReceipt']
                    assert receipt['tier'] == tier and receipt['reason'] == 'Fixture task scope'
                    assert receipt['actual'] == receipt['selected'] == receipt['recommended']
                    assert 'Verify the initial model.' in ready(pane)['argv'][-1]
                    thread = register(pane)
                    hook(pane, thread, 'Stop')
                    return pane, thread

                policy = success(actor(expert, 'kanban', 'dispatch-policy'))
                assert policy == {
                    'luna': {'cli': 'codex', 'model': 'gpt-6-luna', 'effort': 'medium', 'speed': 'standard'},
                    'terra': {'cli': 'codex', 'model': 'gpt-6.1-terra', 'effort': 'high', 'speed': 'standard'},
                    'sol': {'cli': 'codex', 'model': 'gpt-6.2-sol', 'effort': 'high', 'speed': 'standard'},
                }
                routes = {}
                for tier in policy:
                    pane, thread = staged_executor(tier)
                    card = success(actor(expert, 'kanban', 'create', '--title', f'Budget fixture {tier}',
                                         '--description', 'Exercise the scoped dispatch workflow.'))
                    args = ['--pane', pane, '--expected-thread', thread, '--request-id', str(uuid.uuid4()),
                            '--tier', tier, '--reason', 'Fixture next stage']
                    preview = success(change(expert, 'route', card, *args, '--preview'))
                    assert preview['ready'] and preview['actual'] == policy[tier], preview
                    assert success(actor(expert, 'kanban', 'show', str(card['id']))) == card
                    assert success(change(sibling,'route',card,*args,'--preview'))['ready']
                    if tier == 'luna':
                        missing = ['--cli', 'codex', '--model', 'missing-model', '--effort', 'high',
                                   '--speed', 'standard', '--override-reason', 'Exercise unavailable model']
                        unavailable = success(change(expert, 'route', card, *args, *missing, '--preview'))
                        assert not unavailable['ready'] and 'does not advertise' in unavailable['issue']
                        failure(change(expert, 'route', card, *args, *missing), 'does not advertise')
                    routed = success(change(expert, 'route', card, *args))
                    receipt = routed['history'][-1]['dispatch']
                    assert receipt['actual'] == policy[tier] and receipt['thread'] == thread
                    assert routed['state'] == 'todo' and len(task_notices(card['id'])) == 1
                    assert success(change(expert, 'route', card, *args)) == routed
                    assert len(task_notices(card['id'])) == 1
                    routes[tier] = (pane, thread, routed)

                pane, thread, card = routes['terra']
                overridden = success(change(expert, 'route', card, '--action', 'resume', '--pane', pane,
                                            '--expected-thread', thread,
                                            '--tier', 'luna', '--reason', 'The remaining inputs are fixed',
                                            '--cli', 'codex', '--model', policy['terra']['model'], '--effort', 'high',
                                            '--speed', 'standard', '--override-reason', 'Use the requested model'))
                receipt = overridden['history'][-1]['dispatch']
                assert receipt['tier'] == 'luna' and receipt['overrideReason'] == 'Use the requested model'
                assert receipt['actual'] == policy['terra'] and len(task_notices(card['id'])) == 1

                pane, thread, card = routes['luna']
                resume = ['--action', 'resume', '--pane', pane, '--expected-thread', thread, '--tier', 'sol',
                          '--reason', 'The next step requires a cross-system decision']
                failure(change(expert, 'route', card, *resume), 'must match')
                (root / f'profile-{pane}').write_text('gpt-6.2-sol high Standard')
                wait(lambda: 'gpt-6.2-sol high Standard' in tmux('capture-pane', '-pt', pane), 'phase upgrade not rendered')
                card = success(change(expert, 'route', card, *resume))
                receipt = card['history'][-1]['dispatch']
                assert receipt['previousTier'] == 'luna' and receipt['actual'] == policy['sol']
                assert card['assignee']['thread'] == thread and card['state'] == 'todo'
                assert len(task_notices(card['id'])) == 1, 'Resume should not enqueue another assignment'
                stats = success(actor(expert, 'kanban', 'dispatch-stats'))
                assert stats['verifiedDispatches'] == 5 and stats['tierUpgrades'] == 1
                print('PASS live target routing supports all tiers, override, missing model, old cards, ACL, retry and phase upgrade')

                old_pane, old_thread = staged_executor('luna')
                new_pane, new_thread = staged_executor('terra')
                guard_card = success(actor(expert, 'kanban', 'create', '--title', 'Safe reassignment fixture',
                                     '--description', 'Verify work stays with one Executor.'))
                initial = ['--pane', old_pane, '--tier', 'luna', '--reason', 'Fixed reconciliation']
                preview = success(change(expert, 'route', guard_card, *initial, '--preview'))
                assert preview['target']['thread'] == old_thread and preview['queuesAssignment']
                failure(change(expert, 'route', guard_card, *initial), '--expected-thread')
                failure(change(expert, 'route', guard_card, *initial, '--expected-thread', new_thread), 'different Executor thread')
                guard_assigned = success(change(expert, 'route', guard_card, *initial, '--expected-thread', old_thread,
                                          env={'WB_FIXTURE_REJECT_QUEUE': '1'}))
                assert guard_assigned['delivery']['queuedAt'] is None
                reassign = ['--action', 'reassign', '--pane', new_pane, '--expected-thread', new_thread,
                            '--tier', 'terra', '--reason', 'Continue with technical review']
                failure(change(expert, 'route', guard_assigned, *reassign), 'undelivered Workbench notice')
                failure(change(expert, 'delegate', guard_assigned, '--pane', new_pane), 'route --action reassign')
                assert not task_notices(guard_card['id'])
                guard_assigned = success(actor(expert, 'kanban', 'dispatch', str(guard_card['id'])))
                assignment_key = guard_assigned['delivery']['key']
                assert guard_assigned['delivery']['queuedAt'] and len(task_notices(guard_card['id'])) == 1

                guard_pending = success(actor(old_pane, 'confirmations', 'request', '--task', str(guard_card['id']),
                                        '--title', 'Check pending handoff', '--message', 'May the old Executor release the task?'))
                failure(change(expert, 'route', guard_assigned, *reassign), 'pending confirmations')
                guard_reply = success(web_task('task-resolve','--task',str(guard_card['id']), '--id', guard_pending['id'],
                                      '--message', 'Verified', env={'WB_FIXTURE_REJECT_QUEUE': '1'}))
                assert guard_reply['resolution']['awaitingDelivery']
                failure(change(expert, 'route', guard_assigned, *reassign), 'finish their delivery')
                assert not success(actor(old_pane, 'confirmations', 'retry', '--id', guard_pending['id']))['resolution']['awaitingDelivery']

                guard_queued = root / f'dispatch-queue-{old_thread}'
                guard_queued.write_text(json.dumps({'queued': True}))
                failure(change(expert, 'route', guard_assigned, *reassign), 'still has a queued message')
                guard_queued.write_text(json.dumps({'active': True}))
                failure(change(expert, 'route', guard_assigned, *reassign), 'live and idle')
                unchanged = success(actor(expert, 'kanban', 'show', str(guard_card['id'])))
                assert unchanged['revision'] == guard_assigned['revision']
                assert unchanged['assignee']['thread'] == old_thread and unchanged['delivery']['key'] == assignment_key
                assert len(task_notices(guard_card['id'])) == 1
                guard_queued.unlink()
                handover = success(change(expert, 'route', guard_assigned, *reassign))
                assert handover['assignee']['thread'] == new_thread and handover['state'] == guard_assigned['state']
                assert [row[2] for row in task_notices(guard_card['id'])] == [old_thread, new_thread]
                for pane in (old_pane, new_pane):
                    tmux('kill-window', '-t', tmux('display-message', '-p', '-t', pane, '#{window_id}'))
                print('PASS graded reassignment waits for the old outbox, confirmation delivery, queue and live idle state')

                # A connector resolves the live receiver, deduplicates the
                # gateway's retry, and still accepts a legacy-only notice.
                def connector_notice(notice, env=None, binary=core):
                    return result(run([binary, 'web-kanban-call'],
                                      input=json.dumps({'mode': 'queue', 'notice': notice}) + '\n', env=env))

                peer_id = str(uuid.uuid4())
                peer = {'task': int(task_id), 'key': peer_id, 'node': 'paired-fixture',
                        'direction': primary['direction'], 'thread': None, 'body': legacy_message}
                envelope = {**persisted, 'id': peer_id, 'recipient': {
                    'node': peer['node'], 'direction': peer['direction'],
                }}
                if sender_thread := envelope['sender'].get('thread'):
                    peer['sender_thread'] = sender_thread
                tampered = {**envelope, 'recipient': {**envelope['recipient'], 'thread': sibling_thread}}
                failure(connector_notice({**peer, 'envelope': tampered}), 'invalid shared Tasks delivery')
                failure(connector_notice({**peer, 'envelope': envelope}, {'WB_FIXTURE_REJECT_QUEUE': '1'}),
                        'Codex could not queue')
                assert success(connector_notice({**peer, 'envelope': envelope})) == {'queued': True}
                assert success(connector_notice({**peer, 'envelope': envelope})) == {'queued': True}
                assert success(connector_notice(peer)) == {'queued': True}
                received = [row for row in task_notices(task_id) if parse_message(row[4])[0]['id'] == peer_id]
                assert len(received) == 1 and received[0][2] == root_thread, received
                assert success(connector_notice({**peer, 'key': str(uuid.uuid4())})) == {'queued': True}
                assert len([row for row in queue_records() if row[2] == root_thread and row[4] == legacy_message]) == 1
                if old_core := os.environ.get('WB_FIXTURE_OLD_CORE'):
                    old_key = str(uuid.uuid4())
                    mixed = {**peer, 'key': old_key, 'envelope': {**envelope, 'id': old_key}}
                    before = len(queue_records())
                    assert success(connector_notice(mixed, binary=old_core)) == {'queued': True}
                    assert success(connector_notice(mixed)) == {'queued': True}
                    delivered = queue_records()[before:]
                    assert len(delivered) == 1 and delivered[0][2] == root_thread, delivered
                    header, _ = parse_message(delivered[0][4])
                    assert delivered[0][4] == legacy_message or header.get('id') == old_key, delivered
                    print('PASS previous Core accepts the new wire payload and shares receipts with the upgraded Core')
                print('PASS shared task retries deduplicate structured and legacy delivery across connector versions')

                def bridge(request, env=None):
                    return result(run([core, 'web-kanban-call'], input=json.dumps(request) + '\n', env=env))

                assigned = success(change(owner, 'update', assigned, '--state', 'in-progress'))
                target = success(result(run([core, 'direction', 'create', '--name', 'Transfer target'])))
                header, body = parse_message(ready(target['pane'])['argv'][-1])
                assert header['type'] == 'lifecycle.ready' and 'All managed Agents are peers' in header['instruction']
                assert body == 'Waiting for user guidance or a Workbench message.'
                target_thread = register(target['pane'])
                target_session = tmux('display-message', '-p', '-t', target['pane'], '#{session_id}')
                target_direction = tmux('show-option', '-qv', '-t', target_session, '@workbench_direction')
                assert success(bridge({'mode': 'handoff-owner', 'direction': target_direction}))['session'] == target_session
                source = success(bridge({'mode': 'handoff-executor', 'pane': owner, 'direction': primary['direction']}))
                assert source['thread'] == child_thread
                physical_format = '#{pane_pid}|#{pane_current_path}|#{window_id}|#{session_id}'
                original = tmux('display-message', '-p', '-t', owner, physical_format)
                transfer = {'mode': 'transfer-executor', 'id': str(uuid.uuid4()), 'destinationName': 'Transfer target',
                            'transfer': {'task': assigned['id'], 'revision': assigned['revision'], 'thread': child_thread,
                                         'executorNode': None, 'executorDirection': primary['direction'],
                                         'ownerNode': None, 'ownerDirection': primary['direction'],
                                         'destinationNode': 'paired-fixture', 'destinationDirection': target_direction}}
                assert success(bridge(transfer)) == {'task': assigned['id']}
                card = success(actor(owner, 'kanban', 'show', str(assigned['id'])))
                assert card['state'] == 'in-progress' and card['revision'] == assigned['revision'] + 1
                assert 'owner' not in card and 'executor' not in card
                assert card['assignee']['thread'] == child_thread and card['assignee']['direction'] == primary['direction']
                pending = success(bridge({'mode': 'pending'}))['deliveries']
                notices = [notice for notice in pending if notice.get('handoff') and notice['task'] == assigned['id']]
                for notice, recipient in zip(notices, [root_thread, target_thread, child_thread], strict=True):
                    queue = {'mode': 'queue', 'notice': notice}
                    failure(bridge(queue, {'WB_FIXTURE_REJECT_QUEUE': '1'}), 'Codex could not queue')
                    assert success(bridge(queue)) == {'queued': True}
                    assert success(bridge(queue)) == {'queued': True}
                    assert len(handoff_notices(notice, recipient)) == 1
                    success(bridge({'mode': 'ack-handoff', 'key': notice['key']}))
                assert success(bridge(transfer)) == {'task': assigned['id']}
                assert not any(notice.get('handoff') for notice in success(bridge({'mode': 'pending'}))['deliveries'])
                assert tmux('display-message', '-p', '-t', owner, physical_format) == original
                print('PASS cross-machine handoff retains the original tmux process and retries three notifications without duplicates')

                source = success(bridge({'mode': 'handoff-executor', 'pane': sibling,
                                         'direction': primary['direction']}))
                assert source['thread'] == sibling_thread
                original = tmux('display-message', '-p', '-t', sibling, physical_format)
                roster = lambda: json.loads(run([core, 'web-direction-assignments']).stdout)
                assert not any(entry['executorThread'] == sibling_thread for entry in roster())
                taskless = {'mode': 'transfer-executor', 'id': str(uuid.uuid4()), 'destinationName': 'Transfer target',
                            'transfer': {**transfer['transfer'], 'task': None, 'revision': 0, 'thread': sibling_thread}}
                assert success(bridge(taskless)) == {'task': None}
                placement, = [entry for entry in roster() if entry['executorThread'] == sibling_thread]
                assert placement['task'] is None and placement['revision'] == 1
                assert placement['ownerNode'] == 'paired-fixture' and placement['ownerDirection'] == target_direction
                assert placement['executorNode'] == 'local' and placement['executorDirection'] == primary['direction']
                notices = [notice for notice in success(bridge({'mode': 'pending'}))['deliveries'] if notice.get('handoff')]
                assert success(bridge(taskless)) == {'task': None}
                for notice, recipient in zip(notices, [root_thread, target_thread, sibling_thread], strict=True):
                    assert notice['task'] == 0
                    queue = {'mode': 'queue', 'notice': notice}
                    assert success(bridge(queue)) == success(bridge(queue)) == {'queued': True}
                    assert len(handoff_notices(notice, recipient)) == 1
                    success(bridge({'mode': 'ack-handoff', 'key': notice['key']}))
                assert not any(notice.get('handoff') for notice in success(bridge({'mode': 'pending'}))['deliveries'])
                assert tmux('display-message', '-p', '-t', sibling, physical_format) == original
                print('PASS Agent placement without a task persists across Core calls, with the same process and three deduplicated notices')

                assert tmux('show-option', '-gqv', '@adaptive_action_workbench_kanban_range') == ''
                assert tmux('show-option', '-gqv', '@adaptive_status_left_neutral_order') == (
                    'action:workbench_menu action:workbench_quick_agent')
                assert [tmux('show-option', '-gqv', f'@adaptive_action_{slot}_range') for slot in (1, 2, 3)] == [
                    'wb_workbench', 'wb_quick_agent', '']
                # A custom legacy range still reaches the same board popup.
                old_status = tmux('show-option', '-gqv', 'status-left')
                tmux('set-option', '-g', 'status-left', '#[range=user|wb_kanban] K #[range=]')
                columns, rows = 70, 30
                with attached_client(primary['session'], rows, columns=columns) as master:
                    output = bytearray()

                    def expect_screen(*texts):
                        deadline = time.monotonic() + 10
                        visible = ''
                        while time.monotonic() < deadline:
                            if not select.select([master], [], [], .1)[0]:
                                continue
                            output.extend(os.read(master, 65536))
                            # Tmux emits terminal deltas, so unchanged text can stay on screen.
                            visible = '\n'.join(screen_rows(output, columns, rows, compact=True))
                            if all(text in visible for text in texts):
                                return
                        raise AssertionError((texts, visible))

                    expect_screen(' K ')
                    os.write(master, b'\x1b[<0;2;30M')
                    time.sleep(.05)
                    os.write(master, b'\x1b[<0;2;30m')
                    expect_screen('待分派', '待处理', '进行中')
                    os.write(master, b'\x1b[C' * 5)
                    expect_screen('已完成', 'Kanban fixture')
                    os.write(master, b'\r')
                    expect_screen('Deploy after review', '确认事项', '已答复', 'fixture.')
                    os.write(master, b'q')
                tmux('set-option', '-g', 'status-left', old_status)
                print('PASS real tmux legacy Kanban shortcut opens a horizontally scrollable board and task detail')
                own = success(change(expert, 'update', own, '--state', 'done', '--verification', 'verified'))
                assert own['state'] == 'done' and own['delivery'] == delivery
                assert [row[2] for row in task_notices(own['id'])] == [root_thread]
                for temporary_owner in (inbox, retrospective):
                    tmux('kill-session', '-t', tmux('display-message', '-p', '-t', temporary_owner, '#{session_id}'))
                print('PASS local Kanban intake, peer assignment, queue retry, revision conflicts, and retrospective')

                def detached(thread, argv, nested=None, session=None):
                    input = {'argv': argv, 'nestedEnvironment': nested or {}, 'toolEnvironment': {
                        'TMUX_PANE': '%9999',
                        'CODEX_SESSION_ID': session or thread, 'CODEX_THREAD_ID': thread,
                        'CODEX_TOOL_CALL_ID': 'exec-' + str(uuid.uuid4()),
                    }}
                    return result(run([str(codex), 'app-server', json.dumps(input)]))

                assert success(detached(root_thread, ['identity'])) == primary
                overrides = {'TMUX_PANE': expert, 'CODEX_THREAD_ID': root_thread, 'CODEX_SESSION_ID': root_thread}
                assert success(detached(child_thread, ['identity'], overrides)) == child
                failure(detached(child_thread, ['identity'], session=root_thread), 'verify the Codex tool thread')
                failure(detached(str(uuid.uuid4()), ['identity']), 'no verified live pane')
                failure(detached(child_thread,['spawn','--session',other_session],overrides),'current managed session')

                failure(human('identity'), 'run from a Workbench agent pane')
                print('PASS session identity, independent Agent launch, Team pane isolation and routing')

                notice_expert = success(result(run([core, 'direction', 'create', '--name', 'report-notices'])))['pane']
                notice_thread = register(notice_expert)
                notice_pane = success(actor(notice_expert, 'spawn', '--owner', '--name', 'Report status'))['pane']
                notice_member_thread = register(notice_pane)
                def has_member_state(state):
                    return any(member['pane'] == notice_pane and member['state'] == state
                               for member in success(actor(notice_expert, 'status'))['members'])

                for index in range(2):
                    hook(notice_pane, notice_member_thread, 'Stop')
                    wait(lambda: has_member_state('done'), 'Done did not remain visible in direction status')
                    if index == 0:
                        time.sleep(2)
                    hook(notice_pane, notice_member_thread, 'PermissionRequest')
                    wait(lambda: has_member_state('blocked'), 'Blocked did not appear in direction status')
                    time.sleep(3)
                    assert not roster_updates(notice_thread), 'Blocked roster queued a direction update'
                print('PASS report routing and live status without automatic roster messages')

                # Check the rendered worker row, not the state label on the
                # next line. Give each state a distinct custom theme color.
                tmux('set-option', '-g', '@adaptive_palette', json.dumps({
                    'version': 1, 'accent': 'colour70', 'warning': 'colour178',
                    'info': 'colour75', 'alert': 'colour167',
                }))
                tmux('set-option', '-g', '@sidebar_width', '40')
                with attached_client('unmanaged', 50, 160) as master:
                    wait(lambda: tmux('list-clients', '-t', 'unmanaged', '-F', '#{client_width}') == '160',
                         'wide Sidebar client did not attach')
                    window = tmux('display-message', '-pt', 'unmanaged:', '#{window_id}')
                    wait(lambda: tmux('display-message', '-pt', window, '#{window_width}') == '160',
                         'test window did not resize to the client')
                    opened = run([core, 'sidebar-control', 'toggle', window])
                    assert opened.returncode == 0, opened.stderr
                    sidebar = wait(lambda: tmux('list-panes', '-t', window,
                                                '-f', '#{==:#{@pane_role},sidebar}', '-F', '#{pane_id}'),
                                   'Sidebar pane was not created',
                                   diagnostic=lambda: tmux('list-panes', '-t', window,
                                                           '-F', '#{pane_id} #{@pane_role} #{pane_width}'))

                    def screen(*flags):
                        while select.select([master], [], [], 0)[0]:
                            os.read(master, 65536)
                        return tmux('capture-pane', '-p', *flags, '-t', sidebar).splitlines()

                    wait(lambda: any('Report status' in line and '└' not in line for line in screen()),
                         'peer should be visible without opening a parent', diagnostic=screen)
                    assert not any('负责人' in line or '执行者' in line for line in screen()), screen()

                    def colored_worker(state, glyph, color):
                        # tmux carries the preceding row's foreground across line
                        # breaks. Capture this row on its own to get the actual SGR.
                        def matches():
                            for index, text in enumerate(screen()):
                                if 'Report status' not in text or '└' in text:
                                    continue
                                line = tmux('capture-pane', '-p', '-e', '-t', sidebar,
                                            '-S', str(index), '-E', str(index))
                                prefix, marker, _ = line.partition(glyph)
                                return marker and f'\x1b[38;5;{color}m' in prefix and 'Report status' in line
                            return False
                        wait(matches, f'wrong Sidebar dot color for the {state} peer',
                             diagnostic=lambda: screen('-e'))

                    colored_worker('blocked', '●', 167)
                    # The mock must dismiss the native permission prompt too.
                    # A visible prompt legitimately wins over a Working hook.
                    (root / f'profile-{notice_pane}').write_text('Working (1s • esc to interrupt)')
                    wait(lambda: 'Allow this action?' not in tmux('capture-pane', '-pt', notice_pane),
                         'mock did not dismiss permission prompt')
                    hook(notice_pane, notice_member_thread, 'UserPromptSubmit')
                    colored_worker('working', '●', 178)
                    (root / f'profile-{notice_pane}').write_text('gpt-6.2-sol high Standard')
                    wait(lambda: 'esc to interrupt' not in tmux('capture-pane', '-pt', notice_pane),
                         'mock did not finish work')
                    hook(notice_pane, notice_member_thread, 'Stop')
                    colored_worker('done', '●', 75)
                    snapshot = json.loads(run([core, 'snapshot', '--json']).stdout)
                    event = next(a['attention']['id'] for a in snapshot['agents']
                                 if a['target']['pane_id'] == notice_pane and a['attention'])
                    result_ack = run([core, 'attention', 'ack', event])
                    assert result_ack.returncode == 0, result_ack.stderr
                    colored_worker('idle', '○', 70)
                print('PASS direction worker dots use the tmux palette for Blocked, Working, Done, and Idle')

                # Start on a child window, then exercise focus changes with
                # the same real docked Sidebar process still running.
                child_window = tmux('display-message', '-pt', notice_pane, '#{window_id}')
                lead_window = tmux('display-message', '-pt', notice_expert, '#{window_id}')
                shell = tmux('split-window', '-dP', '-F', '#{pane_id}', '-t', notice_pane, 'exec sleep 120')
                tmux('select-window', '-t', child_window)
                with attached_client('report-notices', 50, 160) as master:
                    wait(lambda: tmux('display-message', '-pt', child_window, '#{window_width}') == '160',
                         'child window did not resize to the client')
                    opened = run([core, 'sidebar-control', 'toggle', child_window])
                    assert opened.returncode == 0, opened.stderr
                    sidebar = wait(lambda: tmux('list-panes', '-t', child_window, '-f',
                                                '#{==:#{@pane_role},sidebar}', '-F', '#{pane_id}'),
                                   'child Sidebar was not created')

                    def peer_line():
                        return next((line for line in screen() if 'Report status' in line and '└' not in line), '')

                    wait(lambda: peer_line().startswith('▏'), 'startup did not mark foreground peer',
                         diagnostic=screen)
                    tmux('select-pane', '-t', shell)
                    wait(lambda: (line := peer_line()) and not line.startswith('▏'),
                         'Sidebar did not observe focus leaving the peer', diagnostic=screen)
                    tmux('select-pane', '-t', notice_pane)
                    wait(lambda: peer_line().startswith('▏'), 'pane focus did not return', diagnostic=screen)
                    tmux('select-window', '-t', lead_window)
                    time.sleep(1.4)
                    tmux('select-window', '-t', child_window)
                    wait(lambda: peer_line().startswith('▏'), 'window focus did not return', diagnostic=screen)
                print('PASS native Sidebar marks foreground peers on open, pane focus, and window return')

                # Pinning a peer must not hide or move others in the same session.
                tmux('set-option', '-w', '-t', lead_window, '@agent_focus', '1')
                window = tmux('new-window', '-dPF', '#{window_id}', '-t', 'unmanaged:', '-n',
                               'pinned-check', 'exec sleep 120')
                tmux('select-window', '-t', window)
                with attached_client('unmanaged', 50, 160) as master:
                    wait(lambda: tmux('display-message', '-pt', window, '#{window_width}') == '160',
                         'pinned Sidebar window did not resize')
                    opened = run([core, 'sidebar-control', 'toggle', window])
                    assert opened.returncode == 0, opened.stderr
                    sidebar = wait(lambda: tmux('list-panes', '-t', window, '-f',
                                                '#{==:#{@pane_role},sidebar}', '-F', '#{pane_id}'),
                                   'pinned test Sidebar missing')
                    wait(lambda: (lines := screen()) and len(lines) > 3
                         and 'report-notices' in lines[1] and '▸' not in lines[1] and peer_line(),
                         'pinned Agent and ordinary peer should both be visible', diagnostic=screen)
                    # The session name also appears in the subtitle and folder header.
                    lines = screen()
                    agent_rows = [line for line, sub in zip(lines, lines[1:]) if sub.rstrip().endswith('Codex')]
                    assert sum('report-notices' in line for line in agent_rows) == 1, screen()
                    assert sum('Report status' in line for line in agent_rows) == 1, screen()
                    line = next(i for i, text in enumerate(screen(), 1) if 'Report status' in text)
                    column = int(tmux('display-message', '-pt', sidebar, '#{pane_left}')) + 6
                    # The first click selects an ordinary peer. The second opens it.
                    for _ in range(2):
                        os.write(master, f'\x1b[<0;{column};{line}M'.encode())
                        time.sleep(.05)
                        os.write(master, f'\x1b[<0;{column};{line}m'.encode())
                        time.sleep(.15)
                    wait(lambda: tmux('display-message', '-pt', 'report-notices:', '#{pane_id}') == notice_pane
                         and tmux('list-clients', '-t', 'report-notices', '-F', '#{client_width}') == '160',
                         'ordinary peer did not open the target pane', diagnostic=screen)
                print('PASS native Sidebar keeps a pinned peer separate and opens the correct Agent')

                for tier in policy:
                    request_id = str(uuid.uuid4())
                    args = ['spawn', '--name', f'Automatic {tier}', '--request-id', request_id,
                            '--message', f'AUTO_TIER_{tier}: reply OK only.']
                    launch = success(actor(expert, *args))
                    assert launch['launchReceipt']['tier'] == tier
                    assert launch['launchReceipt']['actual'] == policy[tier]
                    classifications = (root / 'classifications').read_text()
                    assert success(actor(expert, *args)) == launch
                    assert (root / 'classifications').read_text() == classifications
                failure(actor(expert, 'spawn', '--name', 'Unknown automatic tier',
                              '--message', 'AUTO_TIER_unknown'), 'Select Luna, Terra, or Sol')
                override_profile = json.dumps({'tool': 'codex', 'model': 'gpt-6-luna', 'effort': 'medium',
                                               'no_fast': True, 'yolo': True})
                override_launch = success(actor(expert, 'spawn', '--name', 'Override fixture',
                                                '--dispatch-tier', 'sol', '--dispatch-reason', 'User choice',
                                                '--profile=' + override_profile, '--message', 'Run once'))
                assert override_launch['launchReceipt']['recommended'] == policy['sol']
                assert override_launch['launchReceipt']['actual'] == policy['luna']
                failure(actor(expert, 'spawn', '--name', 'Unavailable fixture', '--dispatch-tier', 'sol',
                              '--profile={"tool":"codex","model":"missing-model","effort":"high","no_fast":true}'),
                        'does not advertise')

                # Old Web's direct Node-to-Core caller has no request ID and
                # times out after 8 seconds. The reserved pane must be returned
                # before grading, and concurrent or later retries must not send
                # the task twice, even after its pane has disappeared.
                old_node = r'''
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
delete process.env.TMUX_AGENT_WORKBENCH_WEB_DIR;
delete process.env.TMUX_AGENT_WORKBENCH_NODE;
const run = promisify(execFile);
const core = process.argv[1], args = JSON.parse(process.argv[2]);
Promise.all([run(core, args), run(core, args)]).then(values => {
  console.log(JSON.stringify(values.map(value => JSON.parse(value.stdout))));
}).catch(error => { console.error(error.stderr || error); process.exit(1); });
'''
                single_node = old_node.replace('run(core, args), run(core, args)', 'run(core, args)')
                legacy_args = ['direction', 'add-subdirection', '--session', primary['session'],
                               '--direction', primary['direction'], '--name', 'Legacy retry fixture',
                               '--message', 'AUTO_TIER_luna: one request']
                legacy_env = {'TMUX_AGENT_WORKBENCH_WEB_DIR': str(root),
                              'TMUX_AGENT_WORKBENCH_NODE': shutil.which('node'),
                              'WB_FIXTURE_CLASSIFY_DELAY': '3000'}
                server_key = hashlib.sha256(str(Path(socket).resolve()).encode()).hexdigest()[:16]
                lock_file = state / 'directions' / f'{server_key}.lock'
                with lock_file.open('a+') as held:
                    fcntl.flock(held, fcntl.LOCK_EX)
                    started = time.monotonic()
                    busy = run(['node', '-e', single_node, core, json.dumps(legacy_args)], env=legacy_env)
                    assert busy.returncode != 0 and 'launch is busy' in busy.stderr, busy.stderr
                    assert 2.5 <= time.monotonic() - started < 7
                    fcntl.flock(held, fcntl.LOCK_UN)
                with lock_file.open('a+') as held:
                    fcntl.flock(held, fcntl.LOCK_EX)
                    def release_soon():
                        time.sleep(.5)
                        fcntl.flock(held, fcntl.LOCK_UN)
                    releaser = threading.Thread(target=release_soon)
                    releaser.start()
                    started = time.monotonic()
                    admitted = run(['node', '-e', single_node, core, json.dumps(legacy_args)], env=legacy_env)
                    releaser.join()
                    assert admitted.returncode == 0, admitted.stderr
                    assert .4 <= time.monotonic() - started < 2.5
                start = time.monotonic()
                legacy = run(['node', '-e', old_node, core, json.dumps(legacy_args)], env=legacy_env)
                assert legacy.returncode == 0, legacy.stderr
                assert time.monotonic() - start < 2.5
                created = json.loads(legacy.stdout)
                assert created[0]['pane'] == created[1]['pane'], created
                pane = created[0]['pane']
                wait(lambda: tmux('show-options', '-pqv', '-t', pane,
                                  '@workbench_direction_launch_state') == 'complete',
                     'legacy launch did not complete')
                legacy_dir = Path(tmux('show-options', '-pqv', '-t', pane,
                                       '@workbench_direction_launch_dir'))
                legacy_file = legacy_dir / 'legacy-launch.json'
                wait(lambda: json.loads(legacy_file.read_text())['phase'] == 'complete',
                     'legacy worker did not record completion')
                fingerprint = json.dumps([server_key, primary['session'], primary['direction'],
                                          'Legacy retry fixture', 'AUTO_TIER_luna: one request',
                                          None, True, None, None],
                                         ensure_ascii=False, separators=(',', ':')).encode()
                digest = hashlib.sha256(fingerprint).hexdigest()
                legacy_index = state / 'directions' / primary['direction'] / 'legacy-requests' / f'{digest}.json'
                saved_index = json.loads(legacy_index.read_text())
                saved_state = json.loads(legacy_file.read_text())
                for uncertain_time in (None, int(time.time()) + 3600):
                    legacy_file.write_text(json.dumps({**saved_state, 'finished_at': uncertain_time}))
                    protected = run(['node', '-e', single_node, core, json.dumps(legacy_args)], env=legacy_env)
                    assert protected.returncode == 0 and json.loads(protected.stdout)[0]['pane'] == pane
                legacy_file.write_text(json.dumps({**saved_state, 'agent_started_at': None}))
                missing_identity = run(['node', '-e', single_node, core, json.dumps(legacy_args)], env=legacy_env)
                assert missing_identity.returncode != 0 and 'process changed' in missing_identity.stderr
                legacy_file.write_text(json.dumps(saved_state))
                foreign = 'legacy-foreign:foreign'
                legacy_index.write_text(json.dumps({**saved_index, 'request': foreign}))
                legacy_file.write_text(json.dumps({**saved_state, 'request': foreign}))
                misplaced = run(['node', '-e', single_node, core, json.dumps(legacy_args)], env=legacy_env)
                assert misplaced.returncode != 0 and 'previous matching Executor' in misplaced.stderr, misplaced.stderr
                legacy_index.write_text(json.dumps(saved_index))
                legacy_file.write_text(json.dumps(saved_state))
                # Completed requests are reused briefly; after expiration an
                # intentional repeat is indistinguishable from a late retry.
                repeat = run(['node', '-e', single_node, core, json.dumps(legacy_args)], env=legacy_env)
                assert repeat.returncode == 0, repeat.stderr
                assert json.loads(repeat.stdout)[0]['pane'] == pane
                legacy_file.write_text(json.dumps({**saved_state, 'finished_at': int(time.time()) - 32}))
                repeat = run(['node', '-e', single_node, core, json.dumps(legacy_args)], env=legacy_env)
                assert repeat.returncode == 0, repeat.stderr
                new_pane = json.loads(repeat.stdout)[0]['pane']
                assert new_pane != pane
                new_dir = Path(tmux('show-options', '-pqv', '-t', new_pane,
                                    '@workbench_direction_launch_dir'))
                new_file = new_dir / 'legacy-launch.json'
                def second_worker():
                    value = json.loads(new_file.read_text())
                    return value if value['phase'] == 'classifying' and value['worker_pid'] else None
                os.kill(wait(second_worker, 'second legacy classifier did not start')['worker_pid'], signal.SIGKILL)
                tmux('respawn-pane', '-k', '-t', new_pane, 'exec sleep 60')
                changed = run(['node', '-e', single_node, core, json.dumps(legacy_args)], env=legacy_env)
                assert changed.returncode != 0 and 'startup changed' in changed.stderr, changed.stderr
                tmux('kill-pane', '-t', new_pane)
                removed = run(['node', '-e', single_node, core, json.dumps(legacy_args)], env=legacy_env)
                assert removed.returncode != 0 and 'previous matching Executor' in removed.stderr, removed.stderr
                quick_args = ['direction', 'spawn', '--session', primary['session']]
                quick = run(['node', '-e', single_node, core, json.dumps(quick_args)], env=legacy_env)
                assert quick.returncode == 0, quick.stderr
                quick_pane = json.loads(quick.stdout)[0]['pane']
                quick_dir = Path(tmux('show-options', '-pqv', '-t', quick_pane,
                                      '@workbench_direction_launch_dir'))
                quick_file = quick_dir / 'legacy-launch.json'
                wait(lambda: json.loads(quick_file.read_text())['phase'] == 'complete',
                     'legacy quick launch did not finish')
                second_quick = run(['node', '-e', single_node, core, json.dumps(quick_args)], env=legacy_env)
                assert second_quick.returncode == 0, second_quick.stderr
                assert json.loads(second_quick.stdout)[0]['pane'] == quick_pane
                quick_state = json.loads(quick_file.read_text())
                quick_file.write_text(json.dumps({**quick_state, 'finished_at': int(time.time()) - 32}))
                second_quick = run(['node', '-e', single_node, core, json.dumps(quick_args)], env=legacy_env)
                assert second_quick.returncode == 0, second_quick.stderr
                assert json.loads(second_quick.stdout)[0]['pane'] != quick_pane
                explicit_args = ['direction', 'add-subdirection', '--session', primary['session'],
                                 '--direction', primary['direction'], '--name', 'Explicit legacy tier',
                                 '--dispatch-tier', 'sol', '--message', 'AUTO_TIER_luna: run once']
                explicit = run(['node', '-e', single_node, core, json.dumps(explicit_args)], env=legacy_env)
                assert explicit.returncode == 0, explicit.stderr
                explicit_pane = json.loads(explicit.stdout)[0]['pane']
                wait(lambda: tmux('show-options', '-pqv', '-t', explicit_pane,
                                  '@workbench_direction_launch_state') == 'complete',
                     'explicit legacy tier did not finish')
                receipt = json.loads(tmux('show-options', '-pqv', '-t', explicit_pane,
                                          '@workbench_launch_receipt'))
                assert receipt['tier'] == 'sol' and receipt['actual'] == policy['sol'], receipt
                bad_args = ['direction', 'add-subdirection', '--session', primary['session'],
                            '--direction', primary['direction'], '--name', 'Unavailable legacy provider',
                            '--profile={"tool":"claude-trae","model":"DeepSeek-V4.1-Flash"}', '--message', 'Run once']
                bad = run(['node', '-e', single_node, core, json.dumps(bad_args)], env=legacy_env)
                assert bad.returncode == 0, bad.stderr
                bad_pane = json.loads(bad.stdout)[0]['pane']
                bad_directory = Path(tmux('show-options', '-pqv', '-t', bad_pane,
                                          '@workbench_direction_launch_dir'))
                bad_file = bad_directory / 'legacy-launch.json'
                wait(lambda: json.loads(bad_file.read_text())['phase'] == 'retryable',
                     'invalid legacy provider did not retain a safe retry')
                before_bad_retry = json.loads(bad_file.read_text())
                def worker_exited(pid):
                    status = run(['ps', '-o', 'stat=', '-p', str(pid)])
                    return status.returncode != 0 or status.stdout.strip().startswith('Z')

                # A separate, persistent terminal makes the recovery steps
                # visible to old Web without writing into the Agent's TUI.
                for preserve_guide in (False, True):
                    guidance_args = ['direction', 'add-subdirection', '--session', primary['session'],
                                     '--direction', primary['direction'], '--name', f'Guidance {preserve_guide}',
                                     '--message', 'AUTO_TIER_luna: recover after preparation']
                    failing_env = {**legacy_env, 'WB_FIXTURE_CLASSIFY_FAIL': '1'}
                    created = run(['node', '-e', single_node, core, json.dumps(guidance_args)], env=failing_env)
                    assert created.returncode == 0, created.stderr
                    original = json.loads(created.stdout)[0]['pane']
                    directory = Path(tmux('show-options', '-pqv', '-t', original, '@workbench_direction_launch_dir'))
                    record = directory / 'legacy-launch.json'
                    def failed_with_guide():
                        value = json.loads(record.read_text())
                        return value if value['phase'] == 'retryable' and (value.get('guidance') or {}).get('pane') else None
                    failed = wait(failed_with_guide, 'recovery guidance did not appear')
                    guide = failed['guidance']['pane']
                    wait(lambda: tmux('display-message', '-p', '-t', original, '#{window_name}').startswith('Sessions: Recovery '),
                         'recovery link did not appear in the original window')
                    content = wait(lambda: (text := tmux('capture-pane', '-p', '-S', '-100', '-t', guide))
                                   and (text if 'Recovery for' in text else None), 'guidance was not rendered',
                                   diagnostic=lambda: {'size': tmux('display-message', '-p', '-t', guide,
                                       '#{pane_width}x#{pane_height} #{pane_dead} #{pane_pid} #{pane_current_command}'),
                                       'record': json.loads(record.read_text()),
                                       'start': tmux('display-message', '-p', '-t', guide, '#{pane_start_command}'),
                                       'text': tmux('capture-pane', '-p', '-S', '-100', '-t', guide)})
                    assert original in content and 'retry creation' in content
                    assert int(tmux('display-message', '-p', '-t', original, '#{pane_pid}')) == failed['pid']
                    wait(lambda: worker_exited(failed['worker_pid']), 'failed guidance worker did not exit')
                    tmux('rename-window', '-t', original, 'User renamed Executor')
                    if preserve_guide:
                        tmux('rename-window', '-t', guide, 'User saved guidance')
                    recovered = run(['node', '-e', single_node, core, json.dumps(guidance_args)], env=legacy_env)
                    assert recovered.returncode == 0 and json.loads(recovered.stdout)[0]['pane'] == original
                    wait(lambda: json.loads(record.read_text())['phase'] == 'complete', 'guidance retry did not complete')
                    assert tmux('display-message', '-p', '-t', original, '#{window_name}') == 'User renamed Executor'
                    present = run(['tmux', '-S', socket, 'display-message', '-p', '-t', guide, '#{pane_id}'])
                    if preserve_guide:
                        assert present.returncode == 0 and present.stdout.strip() == guide, (
                            present.returncode, present.stdout, present.stderr, json.loads(record.read_text()),
                            tmux('list-sessions', '-F', '#{session_id} #{session_name}'))
                        tmux('kill-pane', '-t', guide)
                    else:
                        wait(lambda: run(['tmux', '-S', socket, 'display-message', '-p', '-t', guide,
                                          '#{pane_id}']).stdout.strip() != guide, 'owned guidance was not cleaned up',
                             diagnostic=lambda: {'record': json.loads(record.read_text()),
                                      'window': tmux('display-message', '-p', '-t', guide,
                                          '#{session_id} #{pane_pid} #{window_name} #{window_panes} #{@workbench_recovery_token}')})
                print('PASS recovery guidance preserves Agent input and user names, and cleans only its own unchanged window')
                interrupted_args = ['direction', 'add-subdirection', '--session', primary['session'],
                                    '--direction', primary['direction'], '--name', 'Guidance allocation crash',
                                    '--message', 'AUTO_TIER_luna: recover after crash']
                interrupted_env = {**legacy_env, 'WB_FIXTURE_CLASSIFY_FAIL': '1',
                                   'WORKBENCH_TEST_GUIDANCE_FAULT': 'after-reservation'}
                interrupted = run(['node', '-e', single_node, core, json.dumps(interrupted_args)], env=interrupted_env)
                assert interrupted.returncode == 0, interrupted.stderr
                interrupted_pane = json.loads(interrupted.stdout)[0]['pane']
                interrupted_dir = Path(tmux('show-options', '-pqv', '-t', interrupted_pane, '@workbench_direction_launch_dir'))
                interrupted_file = interrupted_dir / 'legacy-launch.json'
                def interrupted_reservation():
                    value = json.loads(interrupted_file.read_text())
                    return value if value['phase'] == 'retryable' and (value.get('guidance') or {}).get('pane') == '' else None
                reserved = wait(interrupted_reservation, 'guidance reservation was not persisted')
                wait(lambda: worker_exited(reserved['worker_pid']), 'interrupted guidance worker did not exit')
                retry_failure = run(['node', '-e', single_node, core, json.dumps(interrupted_args)],
                                    env={**legacy_env, 'WB_FIXTURE_CLASSIFY_FAIL': '1'})
                assert retry_failure.returncode == 0 and json.loads(retry_failure.stdout)[0]['pane'] == interrupted_pane
                wait(lambda: (value := json.loads(interrupted_file.read_text()))['phase'] == 'retryable'
                     and value['token'] != reserved['token'], 'failed retry did not finish')
                after = json.loads(interrupted_file.read_text())
                assert after['guidance']['token'] == reserved['guidance']['token'] and after['guidance']['pane'] == ''
                windows = tmux('list-windows', '-t', primary['session'], '-F', '#{window_name}')
                assert f'Recovery {interrupted_pane}' not in windows
                wait(lambda: worker_exited(after['worker_pid']), 'second interrupted worker did not exit')
                retry = run(['node', '-e', single_node, core, json.dumps(interrupted_args)], env=legacy_env)
                assert retry.returncode == 0 and json.loads(retry.stdout)[0]['pane'] == interrupted_pane
                wait(lambda: json.loads(interrupted_file.read_text())['phase'] == 'complete', 'interrupted launch did not recover')
                print('PASS interrupted guidance allocation does not duplicate a possibly created window')
                after_window_args = ['direction', 'add-subdirection', '--session', primary['session'],
                                     '--direction', primary['direction'], '--name', 'Guidance created then crash',
                                     '--message', 'AUTO_TIER_luna: recover created guidance']
                after_window_env = {**legacy_env, 'WB_FIXTURE_CLASSIFY_FAIL': '1',
                                    'WORKBENCH_TEST_GUIDANCE_FAULT': 'after-window'}
                created = run(['node', '-e', single_node, core, json.dumps(after_window_args)], env=after_window_env)
                assert created.returncode == 0, created.stderr
                after_window_pane = json.loads(created.stdout)[0]['pane']
                after_window_dir = Path(tmux('show-options', '-pqv', '-t', after_window_pane,
                                             '@workbench_direction_launch_dir'))
                after_window_file = after_window_dir / 'legacy-launch.json'
                def after_window_state():
                    value = json.loads(after_window_file.read_text())
                    return value if value['phase'] == 'retryable' and (value.get('guidance') or {}).get('pane') == '' else None
                orphaned = wait(after_window_state, 'created guidance reservation was not retained')
                token = orphaned['guidance']['token']
                def tagged_guides():
                    rows = tmux('list-panes', '-a', '-F',
                                '#{pane_id}\t#{pane_start_command}')
                    return [row.split('\t')[0] for row in rows.splitlines() if token in row]
                guide = wait(lambda: tagged_guides() or None, 'created guidance did not mark itself')
                assert len(guide) == 1
                wait(lambda: worker_exited(orphaned['worker_pid']), 'crashed guidance worker did not exit')
                resumed = run(['node', '-e', single_node, core, json.dumps(after_window_args)], env=legacy_env)
                assert resumed.returncode == 0 and json.loads(resumed.stdout)[0]['pane'] == after_window_pane
                wait(lambda: json.loads(after_window_file.read_text())['phase'] == 'complete', 'created guidance launch did not recover')
                wait(lambda: not tagged_guides(), 'identified orphaned guidance was not cleaned up')
                print('PASS a guidance window created before a crash is identified and safely cleaned')
                waiting_args = ['direction', 'add-subdirection', '--session', primary['session'],
                                '--direction', primary['direction'], '--name', 'Guidance waiting',
                                '--dispatch-tier', 'luna', '--message', 'AUTO_TIER_luna: recover waiting']
                (root / 'footer-mismatch').write_text('1')
                waiting = run(['node', '-e', single_node, core, json.dumps(waiting_args)], env=legacy_env)
                assert waiting.returncode == 0, waiting.stderr
                waiting_pane = json.loads(waiting.stdout)[0]['pane']
                waiting_dir = Path(tmux('show-options', '-pqv', '-t', waiting_pane, '@workbench_direction_launch_dir'))
                waiting_file = waiting_dir / 'legacy-launch.json'
                def waiting_with_guide():
                    value = json.loads(waiting_file.read_text())
                    return value if value['phase'] == 'waiting' and (value.get('guidance') or {}).get('pane') else None
                waiting_state = wait(waiting_with_guide, 'waiting guidance did not appear')
                (root / 'footer-mismatch').unlink()
                waiting_guide = waiting_state['guidance']['pane']
                content = wait(lambda: (text := tmux('capture-pane', '-p', '-S', '-100', '-t', waiting_guide))
                               and (text if 'direction finish-launch' in text else None), 'waiting guidance was not rendered').replace('\n', ' ')
                assert 'direction finish-launch' in content and '--pane' in content and waiting_pane in content
                assert json.loads((waiting_dir / 'pending-launch.json').read_text())['phase'] == 'waiting'
                assert not (root / f'ready-{waiting_pane}.json').exists()
                (root / f'profile-{waiting_pane}').write_text('gpt-6-luna medium Standard')
                wait(lambda: 'gpt-6-luna medium Standard' in tmux('capture-pane', '-p', '-t', waiting_pane),
                     'corrected model did not appear')
                finish = run([core, 'direction', 'finish-launch', '--pane', waiting_pane])
                assert finish.returncode == 0, finish.stderr
                wait(lambda: json.loads(waiting_file.read_text())['phase'] == 'complete', 'waiting launch did not finish')
                wait(lambda: run(['tmux', '-S', socket, 'display-message', '-p', '-t', waiting_guide,
                                  '#{pane_id}']).stdout.strip() != waiting_guide, 'waiting guidance was not cleaned up')
                print('PASS waiting guidance shows the recovery command and cleans up after finish-launch')
                wait(lambda: worker_exited(before_bad_retry['worker_pid']), 'failed worker did not exit')
                retry_fault_env = {**legacy_env, 'WORKBENCH_TEST_LEGACY_WORKER_FAULT': 'before-spawn'}
                retry_fault = run(['node', '-e', single_node, core, json.dumps(bad_args)], env=retry_fault_env)
                assert retry_fault.returncode != 0 and 'worker was not spawned' in retry_fault.stderr, retry_fault.stderr
                assert json.loads(bad_file.read_text())['phase'] == 'retryable'
                assert tmux('display-message', '-p', '-t', bad_pane, '#{window_name}').startswith('retry ')
                bad_retry = run(['node', '-e', single_node, core, json.dumps(bad_args)], env=legacy_env)
                assert bad_retry.returncode == 0 and json.loads(bad_retry.stdout)[0]['pane'] == bad_pane, bad_retry.stderr
                wait(lambda: (value := json.loads(bad_file.read_text()))['phase'] == 'retryable'
                     and value['token'] != before_bad_retry['token'], 'safe retry was not completed')
                after_bad_retry = json.loads(bad_file.read_text())
                assert after_bad_retry['pid'] == before_bad_retry['pid']
                wait(lambda: worker_exited(after_bad_retry['worker_pid']), 'safe retry worker did not exit')
                retry_identity_env = {**legacy_env, 'WORKBENCH_TEST_LEGACY_WORKER_FAULT': 'identity-unavailable'}
                retry_identity = run(['node', '-e', single_node, core, json.dumps(bad_args)], env=retry_identity_env)
                assert retry_identity.returncode != 0 and 'worker identity unavailable' in retry_identity.stderr, retry_identity.stderr
                wait(lambda: (value := json.loads(bad_file.read_text()))['phase'] == 'retryable'
                     and value['token'] != after_bad_retry['token'] and value['worker_pid'] is not None,
                     'retry worker did not register itself after a lost identity response')
                registered = json.loads(bad_file.read_text())
                assert registered['pid'] == before_bad_retry['pid'] and not (bad_directory / 'pending-launch.json').exists()
                wait(lambda: worker_exited(registered['worker_pid']), 'registered worker did not exit')
                tmux('kill-pane', '-t', bad_pane)
                after_closed = run(['node', '-e', single_node, core, json.dumps(bad_args)], env=legacy_env)
                assert after_closed.returncode != 0 and 'previous matching Executor' in after_closed.stderr, after_closed.stderr
                restart_args = ['direction', 'add-subdirection', '--session', primary['session'],
                                '--direction', primary['direction'], '--name', 'Legacy crashed classifier',
                                '--message', 'AUTO_TIER_luna: resume once']
                restart = run(['node', '-e', single_node, core, json.dumps(restart_args)], env=legacy_env)
                assert restart.returncode == 0, restart.stderr
                restarted_pane = json.loads(restart.stdout)[0]['pane']
                restarted_dir = Path(tmux('show-options', '-pqv', '-t', restarted_pane,
                                          '@workbench_direction_launch_dir'))
                worker_file = restarted_dir / 'legacy-launch.json'
                def running_legacy_worker():
                    value = json.loads(worker_file.read_text())
                    return value if value['phase'] == 'classifying' and value['worker_pid'] else None
                worker = wait(running_legacy_worker, 'legacy classifier did not start')
                os.kill(worker['worker_pid'], signal.SIGKILL)
                retry = run(['node', '-e', single_node, core, json.dumps(restart_args)], env=legacy_env)
                assert retry.returncode == 0 and json.loads(retry.stdout)[0]['pane'] == restarted_pane, retry.stderr
                wait(lambda: tmux('show-options', '-pqv', '-t', restarted_pane,
                                  '@workbench_direction_launch_state') == 'complete',
                     'legacy classifier was not safely resumed')
                uncertain_args = ['direction', 'add-subdirection', '--session', primary['session'],
                                  '--direction', primary['direction'], '--name', 'Uncertain legacy delivery',
                                  '--message', 'AUTO_TIER_luna: do not replay']
                uncertain = run(['node', '-e', single_node, core, json.dumps(uncertain_args)], env=legacy_env)
                assert uncertain.returncode == 0, uncertain.stderr
                uncertain_pane = json.loads(uncertain.stdout)[0]['pane']
                uncertain_dir = Path(tmux('show-options', '-pqv', '-t', uncertain_pane,
                                          '@workbench_direction_launch_dir'))
                uncertain_file = uncertain_dir / 'legacy-launch.json'
                def uncertain_worker():
                    value = json.loads(uncertain_file.read_text())
                    return value if value['phase'] == 'classifying' and value['worker_pid'] else None
                uncertain_state = wait(uncertain_worker, 'uncertain fixture did not start')
                os.kill(uncertain_state['worker_pid'], signal.SIGKILL)
                (uncertain_dir / 'pending-launch.json').write_text(json.dumps({
                    'pane': uncertain_pane, 'pid': uncertain_state['pid'], 'prompt': 'fixture',
                    'tier': 'luna', 'reason': 'fixture', 'recommended': policy['luna'],
                    'selected': policy['luna'], 'phase': 'delivering',
                }))
                time.sleep(.2)
                blocked = run(['node', '-e', single_node, core, json.dumps(uncertain_args)], env=legacy_env)
                assert blocked.returncode != 0 and 'worker cannot be verified' in blocked.stderr, blocked.stderr
                uncertain_file.write_text(json.dumps({**uncertain_state, 'phase': 'starting'}))
                blocked_start = run(['node', '-e', single_node, core, json.dumps(uncertain_args)], env=legacy_env)
                assert blocked_start.returncode != 0 and 'startup may have progressed' in blocked_start.stderr, blocked_start.stderr
                (uncertain_dir / 'pending-launch.json').unlink()
                uncertain_file.write_text(json.dumps({**uncertain_state, 'phase': 'queued',
                                                       'worker_pid': None, 'worker_started_at': None}))
                unverified = run(['node', '-e', single_node, core, json.dumps(uncertain_args)], env=legacy_env)
                assert unverified.returncode != 0 and 'worker cannot be verified' in unverified.stderr, unverified.stderr
                def pane_named(fragment):
                    rows = tmux('list-panes', '-s', '-t', primary['session'], '-F', '#{pane_id}\t#{window_name}')
                    return next((row.split('\t', 1)[0] for row in rows.splitlines() if fragment in row), None)
                fault_args = ['direction', 'add-subdirection', '--session', primary['session'],
                              '--direction', primary['direction'], '--name', 'Spawn fault fixture',
                              '--message', 'AUTO_TIER_luna: retry after startup fault']
                fault_env = {**legacy_env, 'WORKBENCH_TEST_LEGACY_WORKER_FAULT': 'before-spawn'}
                fault = run(['node', '-e', single_node, core, json.dumps(fault_args)], env=fault_env)
                assert fault.returncode != 0 and 'worker was not spawned' in fault.stderr, fault.stderr
                fault_pane = wait(lambda: pane_named('Spawn fault fixture'), 'spawn fault pane missing')
                fault_dir = Path(tmux('show-options', '-pqv', '-t', fault_pane, '@workbench_direction_launch_dir'))
                fault_state = json.loads((fault_dir / 'legacy-launch.json').read_text())
                assert fault_state['phase'] == 'retryable' and fault_state['worker_not_started']
                assert fault_state.get('guidance', {}).get('pane')
                assert tmux('display-message', '-p', '-t', fault_pane, '#{window_name}').startswith('Sessions: Recovery ')
                fixed = run(['node', '-e', single_node, core, json.dumps(fault_args)], env=legacy_env)
                assert fixed.returncode == 0 and json.loads(fixed.stdout)[0]['pane'] == fault_pane, fixed.stderr
                wait(lambda: tmux('show-options', '-pqv', '-t', fault_pane,
                                  '@workbench_direction_launch_state') == 'complete',
                     'spawn fault was not recovered')
                identity_args = ['direction', 'add-subdirection', '--session', primary['session'],
                                 '--direction', primary['direction'], '--name', 'Worker identity fault',
                                 '--message', 'AUTO_TIER_luna: do not replay']
                identity_env = {**legacy_env, 'WORKBENCH_TEST_LEGACY_WORKER_FAULT': 'identity-unavailable'}
                identity = run(['node', '-e', single_node, core, json.dumps(identity_args)], env=identity_env)
                assert identity.returncode != 0 and 'worker identity unavailable' in identity.stderr, identity.stderr
                identity_pane = wait(lambda: pane_named('Worker identity fault'), 'identity fault pane missing')
                identity_dir = Path(tmux('show-options', '-pqv', '-t', identity_pane, '@workbench_direction_launch_dir'))
                identity_state = json.loads((identity_dir / 'legacy-launch.json').read_text())
                assert identity_state['phase'] == 'uncertain' and not identity_state['worker_not_started']
                assert identity_state.get('guidance', {}).get('pane')
                assert tmux('display-message', '-p', '-t', identity_pane, '#{window_name}').startswith('Sessions: Recovery ')
                time.sleep(.3)
                assert not (identity_dir / 'pending-launch.json').exists()
                blocked_identity = run(['node', '-e', single_node, core, json.dumps(identity_args)], env=legacy_env)
                assert blocked_identity.returncode != 0 and 'launch is uncertain' in blocked_identity.stderr, blocked_identity.stderr
                abandoned_name = 'Interrupted allocation'
                abandoned_task = 'AUTO_TIER_luna: resume allocation'
                fingerprint = json.dumps([server_key, primary['session'], primary['direction'],
                                          abandoned_name, abandoned_task, None, True, None, None],
                                         ensure_ascii=False, separators=(',', ':')).encode()
                digest = hashlib.sha256(fingerprint).hexdigest()
                index = state / 'directions' / primary['direction'] / 'legacy-requests' / f'{digest}.json'
                index.parent.mkdir(parents=True, exist_ok=True)
                index.write_text(json.dumps({'pane': '', 'request': f'legacy-{digest}:{digest}',
                                             'directory': str(index.parent / 'unallocated')}))
                abandoned_args = ['direction', 'add-subdirection', '--session', primary['session'],
                                  '--direction', primary['direction'], '--name', abandoned_name,
                                  '--message', abandoned_task]
                recovered = run(['node', '-e', single_node, core, json.dumps(abandoned_args)], env=legacy_env)
                assert recovered.returncode == 0 and json.loads(recovered.stdout)[0]['pane'], recovered.stderr
                print('PASS legacy Web reuses incomplete and recently completed launches; expired launches create new Agents')


        finally:
            run(['tmux', '-S', socket, 'kill-server'])


if __name__ == '__main__':
    main()
