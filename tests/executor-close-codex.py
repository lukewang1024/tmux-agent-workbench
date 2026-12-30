"""Exercise protected close using real Codex, tmux and an isolated task board."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import runpy
import shlex
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import uuid

from daemon_fixture import running_daemon


def run(core, codex, playwright, previous):
    fixtures = runpy.run_path(str(Path(__file__).with_name('rules-codex-tmux.py')))
    wait = fixtures['wait_for']
    with TemporaryDirectory(prefix='wb-close-') as temp, fixtures['provider']() as (port, seen, hold):
        root = Path(temp)
        env, profile = fixtures['configure'](root, port)
        socket = str(root / 'tmux.sock')
        control = profile / 'app-server-control' / 'app-server-control.sock'
        control.parent.mkdir()
        env.update(TMUX_AGENT_WORKBENCH_TMUX_SOCKET=socket,
                   TMUX_AGENT_WORKBENCH_WEB_DIR=str(Path(__file__).resolve().parents[1] / 'web'))
        hooks = root / 'bin'
        hooks.mkdir()
        (hooks / 'tmux-agent-workbench').symlink_to(core)
        env['PATH'] = str(hooks) + os.pathsep + env['PATH']
        settings = profile / 'config.toml'
        settings.write_text(settings.read_text() +
                            f'\n[projects.{json.dumps(str(root))}]\ntrust_level="trusted"\n')
        config = Path(env['XDG_CONFIG_HOME']) / 'tmux-agent-workbench'
        config.mkdir(parents=True)
        (config / 'config.toml').write_text('[notifications]\nenabled=false\nsound=false\n')
        board = Path(env['XDG_STATE_HOME']) / 'tmux-agent-workbench' / 'kanban' / 'tasks.json'
        board.parent.mkdir(parents=True)

        def mux(*args):
            return subprocess.check_output(['tmux', '-u', '-S', socket, *args], env=env,
                                           text=True, timeout=8).strip()

        def cli(*args, binary=core, data=None, timeout=16):
            return subprocess.run([binary, *args], input=None if data is None else json.dumps(data),
                                  env=env, capture_output=True, text=True, timeout=timeout)

        def snapshot(pane):
            result = cli('snapshot', '--json')
            if result.returncode:
                return None
            return next((a for a in json.loads(result.stdout)['agents']
                         if a['target']['pane_id'] == pane and not a['exited']), None)

        def protected(request, binary=core, **options):
            return cli('web-executor-auto-close', binary=binary, data={**request, **options})

        def launch(mode, task):
            connection = ['--no-daemon'] if mode == 'local' else ['--remote', 'unix://' + str(control)]
            args = [codex, *connection, '--no-alt-screen',
                    '--dangerously-bypass-hook-trust', '-C', str(root),
                    f'Fixture task {task}. Respond with a short sentence.']
            # The real app server owns the provider state. Start a real MCP
            # process on the TUI side too, where production embedded sessions
            # run their companions. Its input closes with this TUI.
            fifo = root / f'mcp-{task}'
            os.mkfifo(fifo, mode=0o600)
            command = (shlex.quote(playwright) + ' < ' + shlex.quote(str(fifo))
                       + ' >/dev/null 2>&1 & exec 3> ' + shlex.quote(str(fifo))
                       + '; exec ' + shlex.join(args))
            if mode == 'unknown':
                command = 'sleep 75 & echo $! > ' + shlex.quote(str(root / 'unknown-pid')) + '; ' + command
            pane = mux('new-window', '-dPF', '#{pane_id}', '-t', 'probe:', '-c', str(root), command)

            def ready():
                agent = snapshot(pane)
                if agent and agent.get('verified_session_id') and agent['display_state'] in ('idle', 'done'):
                    if 'fixture complete' in mux('capture-pane', '-p', '-t', pane):
                        return agent
                return None

            agent = wait(ready, f'Codex did not finish in fixture pane {pane}', timeout=40)
            thread = agent['verified_session_id']
            mux('set-option', '-p', '-t', pane, '@workbench_direction_thread', thread)
            key = mux('display-message', '-p', '-t', pane,
                      '#{pid}.#{start_time}.#{pane_id}.#{pane_pid}').replace('%', '')
            timestamp = time.time_ns() // 1_000_000
            record = {'id': task, 'revision': 2, 'title': f'Fixture {task}', 'description': 'Isolated',
                      'state': 'done', 'owner': {'direction': direction, 'name': 'Owner'},
                      'executor': {'thread': thread, 'direction': direction, 'title': 'Executor'},
                      'history': [
                          {'at': timestamp - 1, 'actor': 'Executor', 'kind': 'updated', 'state': 'review'},
                          {'at': timestamp, 'actor': 'Owner', 'kind': 'updated', 'state': 'done'},
                      ]}
            board.write_text(json.dumps({'tasks': {task: record}, 'retrospectives': []}))
            return {'pane': pane, 'key': key, 'agent': agent['instance_id'], 'direction': direction,
                    'thread': thread, 'task': task, 'revision': 2, 'since': 1, 'manual': True}

        hooks_result = cli('hooks', 'install', 'codex')
        assert hooks_result.returncode == 0, hooks_result.stderr
        direction = str(uuid.uuid4())
        app = subprocess.Popen([codex, 'app-server', '--listen', 'unix://' + str(control)],
                               env=env, cwd=root, stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            wait(control.is_socket, 'real Codex app server did not open its private socket')
            owner = mux('-f', '/dev/null', 'new-session', '-d', '-s', 'probe',
                        '-x', '118', '-y', '38', '-c', str(root), '-PF', '#{pane_id}', 'sleep 170')
            mux('set-option', '-t', 'probe', '@workbench_direction', direction)
            mux('set-option', '-p', '-t', owner, '@workbench_direction_expert', direction)
            with running_daemon(core, env):
                ordinary = launch('ordinary', 1)
                reviewed = protected(ordinary, inspectForce=True)
                assert reviewed.returncode == 0, reviewed.stderr
                plan = json.loads(reviewed.stdout)
                assert 'playwright-mcp' in [child['kind'] for child in plan['force']['children']], plan
                assert plan['ordinary'], plan
                if previous:
                    refused = protected(ordinary, binary=previous)
                    assert refused.returncode and 'still has a subordinate or another process' in refused.stderr, refused
                original_board = hashlib.sha256(board.read_bytes()).digest()
                closed = protected(ordinary)
                assert closed.returncode == 0 and json.loads(closed.stdout)['exited'], closed
                assert hashlib.sha256(board.read_bytes()).digest() == original_board
                print('PASS real Codex with Playwright MCP closes ordinarily'
                      + ('; previous core rejects it' if previous else ''), flush=True)

                forced = launch('unknown', 2)
                blocked = protected(forced)
                assert blocked.returncode and 'still has a subordinate or another process' in blocked.stderr, blocked
                evidence = protected(forced, inspectForce=True)
                assert evidence.returncode == 0, evidence.stderr
                plan = json.loads(evidence.stdout)
                assert not plan['ordinary'] and any(child['kind'] == 'work' for child in plan['force']['children']), plan
                with board.with_suffix('.lock').open('a') as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX)
                    concurrent = protected(forced, force=plan['force'])
                    assert concurrent.returncode and 'task-board change is in progress' in concurrent.stderr, concurrent
                assert snapshot(forced['pane'])
                assert mux('display-message', '-p', '-t', forced['pane'], '#{pane_input_off}') == '0'
                sibling = mux('split-window', '-dPF', '#{pane_id}', '-t', forced['pane'], 'sleep 90')
                rejected = protected(forced, force=plan['force'])
                assert rejected.returncode and 'details changed' in rejected.stderr, rejected
                assert snapshot(forced['pane'])
                assert mux('display-message', '-p', '-t', forced['pane'], '#{pane_input_off}') == '0'
                evidence = protected(forced, inspectForce=True)
                assert evidence.returncode == 0, evidence.stderr
                original_board = hashlib.sha256(board.read_bytes()).digest()
                closed = protected(forced, force=json.loads(evidence.stdout)['force'])
                assert closed.returncode == 0 and json.loads(closed.stdout)['exited'], closed
                assert mux('display-message', '-p', '-t', sibling, '#{pane_dead}') == '0'
                assert hashlib.sha256(board.read_bytes()).digest() == original_board
                for request in (ordinary, forced):
                    transcript = [p for p in profile.glob('sessions/**/*.jsonl') if request['thread'] in p.name]
                    assert len(transcript) == 1 and 'fixture complete' in transcript[0].read_text()
                print('PASS real Force quit preserves task and transcript; stale plan and concurrent board lock are safe', flush=True)

                local = launch('local', 3)
                reviewed = protected(local, inspectForce=True)
                assert reviewed.returncode == 0, reviewed.stderr
                plan = json.loads(reviewed.stdout)
                assert not plan['ordinary'] and plan['force']['provider']['thread'] == 'unloaded', plan
                assert snapshot(local['pane']), 'review must preserve the live TUI'
                print('PASS real in-process Codex remains live when the shared service reports unloaded', flush=True)
                mux('send-keys', '-t', local['pane'], '-l', 'Workbench-fixture-start')
                time.sleep(.3)
                mux('send-keys', '-t', local['pane'], 'Enter')
                wait(lambda: any('Workbench-fixture-start' in json.dumps(body) for _, body in seen),
                     'local turn did not start', timeout=20)
                mux('send-keys', '-t', local['pane'], '-l', 'Workbench-fixture-queued')
                time.sleep(.3)
                mux('send-keys', '-t', local['pane'], 'Tab')
                mux('send-keys', '-t', local['pane'], '-l', 'Workbench-fixture-draft')
                wait(lambda: 'Workbench-fixture-draft' in mux('capture-pane', '-p', '-t', local['pane']),
                     'local draft not visible')
                reviewed = protected(local, inspectForce=True)
                assert reviewed.returncode == 0, reviewed.stderr
                plan = json.loads(reviewed.stdout)
                assert not plan['ordinary'] and plan['force']['provider']['thread'] == 'unloaded', plan
                assert 'Workbench-fixture-queued' in mux('capture-pane', '-p', '-t', local['pane'])
                hold.set()
                wait(lambda: any('Workbench-fixture-queued' in json.dumps(body) for _, body in seen),
                     'local queue was not delivered', timeout=20)
                assert 'Workbench-fixture-draft' in mux('capture-pane', '-p', '-t', local['pane'])
                print('PASS unloaded service can coincide with local active work, queue and draft', flush=True)
        finally:
            try:
                fixtures['stop_fixture'](mux, codex, env)
            finally:
                if app.poll() is None:
                    app.terminate()
                try:
                    app.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    app.kill()
                    app.wait(timeout=8)
                # This helper belongs only to the isolated tmux pane.
                marker = root / 'unknown-pid'
                if marker.exists():
                    pid = int(marker.read_text())
                    try:
                        handle = os.pidfd_open(pid)
                        try:
                            proc = Path(f'/proc/{pid}')
                            if os.fsencode('CODEX_HOME=' + str(profile)) in proc.joinpath('environ').read_bytes().split(b'\0'):
                                signal.pidfd_send_signal(handle, signal.SIGKILL)
                        finally:
                            os.close(handle)
                    except (FileNotFoundError, ProcessLookupError):
                        pass


if __name__ == '__main__':
    args = [str(Path(value).absolute()) for value in sys.argv[1:]]
    run(*args, *([None] if len(args) == 3 else []))
