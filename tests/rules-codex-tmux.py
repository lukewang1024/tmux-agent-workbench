"""Exercise the installed Codex input queue against an isolated model and tmux."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import select
import shlex
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
import time
import uuid

from daemon_fixture import running_daemon


def wait_for(check, description, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.1)
    raise AssertionError(description)


@contextmanager
def provider(action=None):
    seen = []
    hold = Event()

    class Model(BaseHTTPRequestHandler):
        def log_message(self, *unused):
            pass

        def do_GET(self):
            self.send_error(404)

        def do_POST(self):
            value = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            seen.append((self.path, value))
            number = len(seen)
            if 'Workbench-fixture-start' in json.dumps(value) and 'Workbench-fixture-queued' not in json.dumps(value):
                hold.wait(20)
            tool = action(value) if action else None
            if tool:
                name, arguments = tool
                item = {'id': f'fc-{number}', 'type': 'function_call', 'name': name,
                        'arguments': json.dumps(arguments), 'status': 'completed',
                        'call_id': f'call-{number}'}
            else:
                item = {'id': f'msg-{number}', 'type': 'message', 'role': 'assistant',
                        'status': 'completed', 'content': [{'type': 'output_text',
                                                            'text': 'fixture complete', 'annotations': []}]}
            response = {'id': f'resp-{number}', 'status': 'completed', 'output': [item],
                        'usage': {'input_tokens': 7, 'output_tokens': 3, 'total_tokens': 10}}
            frames = [
                {'type': 'response.created', 'response': {'id': response['id']}},
                {'type': 'response.output_item.added', 'output_index': 0, 'item': item},
                {'type': 'response.output_item.done', 'output_index': 0, 'item': item},
                {'type': 'response.completed', 'response': response},
            ]
            body = ''.join('event: ' + x['type'] + '\ndata: ' + json.dumps(x) + '\n\n' for x in frames).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(('127.0.0.1', 0), Model) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_port, seen, hold
        finally:
            hold.set()
            server.shutdown()
            thread.join()


def configure(root, port):
    profile = root / 'codex'
    profile.mkdir()
    (profile / 'config.toml').write_text(f'''model="gpt-5"
model_provider="fixture"
check_for_update_on_startup=false
approval_policy="never"
web_search="disabled"
sandbox_mode="workspace-write"
[sandbox_workspace_write]
network_access=false
[model_providers.fixture]
name="Fixture"
base_url="http://127.0.0.1:{port}/v1"
wire_api="responses"
requires_openai_auth=false
''')
    env = dict(os.environ, CODEX_HOME=str(profile), TERM='xterm-256color')
    for suffix in ('CONFIG', 'STATE', 'CACHE', 'DATA'):
        env['XDG_' + suffix + '_HOME'] = str(root / suffix.lower())
    env['XDG_RUNTIME_DIR'] = str(root / 'run')
    for key in ('TMUX', 'TMUX_PANE', 'CODEX_SQLITE_HOME', 'OPENAI_API_KEY', 'CODEX_THREAD_ID'):
        env.pop(key, None)
    for key in ('NO_PROXY', 'no_proxy'):
        env[key] = ','.join(filter(None, [env.get(key), '127.0.0.1', 'localhost']))
    return env, profile


def stop_fixture(tmux, codex, env):
    try:
        tmux('kill-server')
    finally:
        # Newer Codex launches a separate app-server daemon. Stop it using
        # only the isolated profile before its temporary directory is removed.
        subprocess.run([codex, 'app-server', 'daemon', 'stop'], env=env,
                       capture_output=True, timeout=8)


def stop_legacy_daemon(profile):
    # This CLI's queue can start a detached daemon even when the TUI embeds
    # its app server. Match only the exact isolated profile and pin the PID.
    expected = os.fsencode(f'CODEX_HOME={profile}')
    for proc in Path('/proc').glob('[0-9]*'):
        try:
            command = (proc / 'cmdline').read_bytes().split(b'\0')
            if command[1:3] != [b'app-server', b'daemon']:
                continue
            fd = os.pidfd_open(int(proc.name))
            try:
                if expected not in (proc / 'environ').read_bytes().split(b'\0'):
                    continue
                poll = select.poll()
                poll.register(fd, select.POLLIN)
                signal.pidfd_send_signal(fd, signal.SIGTERM)
                if not poll.poll(3000):
                    signal.pidfd_send_signal(fd, signal.SIGKILL)
                    assert poll.poll(3000), 'legacy Codex fixture daemon did not exit'
            finally:
                os.close(fd)
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue


def test(codex):
    with TemporaryDirectory(prefix='wb-rule-queue-') as tmp, provider() as (port, seen, hold):
        root = Path(tmp)
        env, profile = configure(root, port)
        socket = str(root / 'tmux.sock')

        def tmux(*args):
            return subprocess.check_output(['tmux', '-u', '-S', socket, *args],
                                           env=env, text=True, timeout=5).strip()

        def screen():
            return tmux('capture-pane', '-p', '-J', '-t', '%0')

        command = shlex.join([codex, '--no-alt-screen', '-C', str(root),
                              'Workbench-fixture-start'])
        try:
            tmux('-f', '/dev/null', 'new-session', '-d', '-x', '118', '-y', '38', command)
            try:
                wait_for(lambda: any('Workbench-fixture-start' in json.dumps(x) for x in seen),
                         'the model never saw the first turn')
            except AssertionError:
                print(screen(), file=sys.stderr)
                raise
            rollout = wait_for(lambda: next(iter(profile.glob('sessions/**/*.jsonl')), None),
                               'missing session rollout')
            with rollout.open() as stream:
                thread = json.loads(stream.readline())['payload']['id']
            native = subprocess.run([codex, 'queue', '--thread', thread, '--message',
                                     'Workbench-fixture-queued'], env=env, text=True,
                                    capture_output=True, timeout=8)
            assert native.returncode == 0, (native.stdout, native.stderr)
            print('queue receipt:', native.stdout.strip())
            tmux('send-keys', '-t', '%0', '-l', 'Workbench-fixture-unsent-draft')
            wait_for(lambda: 'Workbench-fixture-unsent-draft' in screen(), 'draft not visible')
            assert not any('Workbench-fixture-queued' in json.dumps(x) for x in seen), (
                'the input queue interrupted the in-progress turn',
                [(path, [key for key in value], 'Workbench-fixture-start' in json.dumps(value))
                 for path, value in seen],
            )
            hold.set()
            wait_for(lambda: any('Workbench-fixture-queued' in json.dumps(x) for x in seen[1:]),
                     'the queued message did not reach the next turn')
            assert 'Workbench-fixture-unsent-draft' in screen(), 'the draft was lost'
            assert all('Workbench-fixture-unsent-draft' not in json.dumps(x) for x in seen)
            print('PASS real Codex: queue waited for the turn boundary and retained the unsent draft')
        finally:
            stop_fixture(tmux, codex, env)


def test_release(codex, core, resume_codex=None):
    with TemporaryDirectory(prefix='wb-rule-release-') as tmp:
        root = Path(tmp)
        calls = set()

        def act(value):
            content = json.dumps(value.get('input', []))
            receipt = re.search(r'tmux-agent-workbench rules ack --version [0-9a-f]{64} --receipt [0-9a-f-]{36}', content)
            command = None
            if 'WB-fixture-owner-sync' in content and 'sync' not in calls:
                calls.add('sync')
                command = 'tmux-agent-workbench rules sync --approved > ' + shlex.quote(str(root / 'sync.json'))
            elif 'WB-fixture-after-restart' in content and 'restart' not in calls:
                calls.add('restart')
                command = 'tmux-agent-workbench rules sync --approved > ' + shlex.quote(str(root / 'restart.json'))
            elif 'WB-fixture-after-replacement' in content and 'replacement' not in calls:
                calls.add('replacement')
                command = ('tmux-agent-workbench rules status --approved > ' +
                           shlex.quote(str(root / 'replacement.json')))
            elif 'WB-fixture-scope-denied' in content and 'denied' not in calls:
                calls.add('denied')
                command = ('tmux-agent-workbench rules sync --approved > ' + shlex.quote(str(root / 'foreign.json'))
                           + ' 2> ' + shlex.quote(str(root / 'denied')))
            elif receipt and receipt.group() not in calls:
                call = receipt.group()
                calls.add(call)
                path = root / ('status-' + call.rsplit(' ', 1)[1] + '.json')
                command = (call + ' >> ' + shlex.quote(str(root / 'ack.jsonl')) +
                           ' && tmux-agent-workbench rules status --approved > ' + shlex.quote(str(path)))
            if command:
                assert any(tool.get('name') == 'exec_command' for tool in value['tools'])
                return 'exec_command', {'cmd': command, 'workdir': str(root)}
            return None

        with provider(act) as (port, seen, hold):
            env, _ = configure(root, port)
            socket = str(root / 'tmux.sock')
            binary_path = root / 'bin'
            binary_path.mkdir()
            (binary_path / 'tmux-agent-workbench').symlink_to(core)
            env['PATH'] = str(binary_path) + os.pathsep + env['PATH']
            env['TMUX_AGENT_WORKBENCH_TMUX_SOCKET'] = socket
            config = Path(env['XDG_CONFIG_HOME']) / 'tmux-agent-workbench'
            config.mkdir(parents=True)
            (config / 'config.toml').write_text('[notifications]\nenabled = false\nsound = false\n')
            subprocess.run([core, 'hooks', 'install', 'codex'], check=True, env=env, capture_output=True)
            home_config = Path(env['CODEX_HOME']) / 'config.toml'
            original = home_config.read_text()
            home_config.write_text(original + '\n[projects.' + json.dumps(str(root)) + ']\ntrust_level="trusted"\n')
            if resume_codex:
                legacy_root = root / 'legacy'
                legacy_root.mkdir()
                _, legacy_profile = configure(legacy_root, port)
                legacy_env = dict(env, CODEX_HOME=str(legacy_profile))
                legacy_config = legacy_profile / 'config.toml'
                legacy_config.write_text(legacy_config.read_text() + '\n[projects.' +
                                         json.dumps(str(root)) + ']\ntrust_level="trusted"\n')

            def tmux(*args):
                return subprocess.check_output(['tmux', '-u', '-S', socket, *args],
                                               env=env, text=True, timeout=10).strip()

            def publish(path, value):
                with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as stream:
                    json.dump(value, stream)

            def snapshot():
                return json.loads(subprocess.check_output([core, 'snapshot', '--json'], env=env, text=True))

            def screen(pane):
                return tmux('capture-pane', '-p', '-J', '-t', pane)

            def existing(pane, *, working=False):
                return next((a for a in snapshot()['agents'] if a['target']['pane_id'] == pane
                             and not a['exited'] and a.get('verified_session_id')
                             and (not working or a['base_state'] == 'working')), None)

            def start(pane, initial=None):
                args = [codex, '--no-alt-screen', '--dangerously-bypass-hook-trust',
                        '--dangerously-bypass-approvals-and-sandbox', '-C', str(root)]
                if initial:
                    args.append(initial)
                tmux('respawn-pane', '-k', '-t', pane, shlex.join(args))

            def start_legacy(pane, *args):
                command = ['env', 'CODEX_HOME=' + str(legacy_profile), resume_codex,
                           '--no-daemon', '--no-alt-screen', '--dangerously-bypass-approvals-and-sandbox',
                           '-C', str(root), *args]
                tmux('respawn-pane', '-k', '-t', pane, shlex.join(command))

            def observed_file(name):
                path = root / name
                try:
                    return json.loads(path.read_text())
                except (FileNotFoundError, json.JSONDecodeError):
                    return None

            own, foreign = str(uuid.uuid4()), str(uuid.uuid4())
            try:
                owner_pane = tmux('-f', '/dev/null', 'new-session', '-d', '-x', '118', '-y', '38',
                                  '-s', 'Rules-fixture', '-P', '-F', '#{pane_id}', 'sleep 120')
                tmux('split-window', '-d', '-t', owner_pane, 'sleep 120')
                executor_pane = tmux('new-window', '-d', '-t', 'Rules-fixture:', '-P', '-F',
                                     '#{pane_id}', 'sleep 120')
                conflict_pane = tmux('new-window', '-d', '-t', 'Rules-fixture:', '-P', '-F',
                                     '#{pane_id}', 'sleep 120')
                new_pane = tmux('new-window', '-d', '-t', 'Rules-fixture:', '-P', '-F',
                                '#{pane_id}', 'sleep 120')
                foreign_pane = tmux('new-session', '-d', '-s', 'Foreign-fixture', '-P', '-F',
                                    '#{pane_id}', 'sleep 120')
                legacy_pane = tmux('new-window', '-d', '-t', 'Rules-fixture:', '-P', '-F',
                                   '#{pane_id}', 'sleep 120') if resume_codex else None
                expected = {owner_pane, executor_pane, conflict_pane, new_pane}
                if legacy_pane:
                    expected.add(legacy_pane)
                for name, direction, pane in [('Rules-fixture', own, owner_pane),
                                              ('Foreign-fixture', foreign, foreign_pane)]:
                    tmux('set-option', '-t', name, '@workbench_direction', direction)
                    tmux('set-option', '-p', '-t', pane, '@workbench_direction_expert', direction)
                with running_daemon(core, env):
                    start(conflict_pane, 'WB-fixture-conflict-bootstrap')

                    def idle_conflict():
                        agent = existing(conflict_pane)
                        return agent if agent and agent['base_state'] == 'idle' else None

                    conflict = wait_for(idle_conflict, 'conflict fixture did not establish an idle thread')
                    # Simulate a hook that missed Stop while the actual native
                    # composer remains idle. The session and PID stay exact.
                    subprocess.run([core, 'hook', 'ingest', 'codex', 'UserPromptSubmit'],
                                   input=json.dumps({'agent_pid': conflict['process']['pid'],
                                                     'session_id': conflict['verified_session_id']}),
                                   env=env, text=True, check=True, capture_output=True, timeout=10)

                    def screen_hook_disagree():
                        agent = existing(conflict_pane)
                        return agent and agent['hook_health'] == 'conflict' and agent['display_state'] == 'idle'

                    wait_for(screen_hook_disagree, 'the idle screen did not disagree with the fixture hook')
                    if legacy_pane:
                        start_legacy(legacy_pane, 'WB-fixture-resume-seed')
                        wait_for(lambda: 'fixture complete' in screen(legacy_pane),
                                 'legacy Codex did not create a completed turn')
                        rollout = wait_for(lambda: next(iter(legacy_profile.glob('sessions/**/*.jsonl')), None),
                                           'legacy Codex did not record its seed thread')
                        with rollout.open() as stream:
                            resumed_thread = json.loads(stream.readline())['payload']['id']
                        start_legacy(legacy_pane, 'resume', resumed_thread)
                        wait_for(lambda: 'fixture complete' in screen(legacy_pane),
                                 'legacy Codex did not resume the original thread')
                        subprocess.run([resume_codex, 'queue', '--thread', resumed_thread,
                                        '--message', 'Workbench-fixture-start legacy'], env=legacy_env,
                                       check=True, capture_output=True, timeout=10)
                        try:
                            wait_for(lambda: any('Workbench-fixture-start legacy' in json.dumps(value)
                                                 for _, value in seen), 'legacy Codex did not enter its original turn')
                        except AssertionError:
                            print(screen(legacy_pane), file=sys.stderr)
                            raise
                        legacy_agent = next(a for a in snapshot()['agents']
                                            if a['target']['pane_id'] == legacy_pane and not a['exited'])
                        assert not legacy_agent.get('verified_session_id') and not legacy_agent.get('hook_session_id'), legacy_agent
                        tmux('send-keys', '-t', legacy_pane, '-l', 'WB-fixture-legacy-draft')
                        wait_for(lambda: 'WB-fixture-legacy-draft' in screen(legacy_pane),
                                 'legacy draft did not appear')
                    start(executor_pane, 'Workbench-fixture-start modern')
                    executor = wait_for(lambda: existing(executor_pane, working=True),
                                        'executor hooks did not establish its live working thread')
                    wait_for(lambda: any('Workbench-fixture-start modern' in json.dumps(value) for _, value in seen),
                             'executor did not enter an active model turn')
                    publication = config / 'agent-rules.json'
                    publish(publication, {'schema': 1, 'executor_autonomy': 'WB-fixture-executor-autonomy',
                                          'owner_coordination': 'WB-fixture-owner-coordination'})
                    version = json.loads(subprocess.check_output([core, 'rules', 'version'],
                                                                  env=env, text=True))['version']
                    publish(config / 'agent-rules-audience.json', {'version': version, 'directions': [own]})
                    start(owner_pane, 'WB-fixture-owner-sync')
                    sync = wait_for(lambda: observed_file('sync.json'), 'owner never synchronized the release')
                    queued = next(x for x in sync['targets'] if x['pane'] == executor_pane)
                    assert queued['state'] == 'queued', queued
                    assert queued['thread'] == executor['verified_session_id'], queued
                    reconciled = next(x for x in sync['targets'] if x['pane'] == conflict_pane)
                    assert reconciled['state'] in {'queued', 'delivered', 'read_confirmed'}, reconciled
                    assert reconciled['thread'] == conflict['verified_session_id'], reconciled
                    if legacy_pane:
                        reused = next(x for x in sync['targets'] if x['pane'] == legacy_pane)
                        assert reused['state'] == 'queued' and reused['thread'] == resumed_thread, reused
                        assert 'WB-fixture-legacy-draft' in screen(legacy_pane)
                    assert all(x['direction'] == own for x in sync['targets'])
                    assert not any('WB-fixture-executor-autonomy' in json.dumps(value)
                                   for _, value in seen if 'Workbench-fixture-start' in json.dumps(value))
                    draft = 'WB-fixture-unsubmitted'
                    tmux('send-keys', '-t', executor_pane, '-l', draft)
                    wait_for(lambda: draft in tmux('capture-pane', '-p', '-J', '-t', executor_pane),
                             'executor draft did not appear')
                    hold.set()
                    start(new_pane, 'WB-fixture-new-session')
                    start(foreign_pane, 'WB-fixture-scope-denied')
                    wait_for(lambda: (root / 'denied').exists() and 'outside the approved audience' in
                             (root / 'denied').read_text(), 'foreign direction did not get rejected')
                    def acknowledgements():
                        path = root / 'ack.jsonl'
                        return path.exists() and len(path.read_text().splitlines()) >= len(expected)
                    wait_for(acknowledgements, 'native tool did not record all reading receipts')
                    assert draft in tmux('capture-pane', '-p', '-J', '-t', executor_pane)
                    assert all(draft not in json.dumps(value) for _, value in seen)
                    if legacy_pane:
                        assert 'WB-fixture-legacy-draft' in screen(legacy_pane)
                        assert all('WB-fixture-legacy-draft' not in json.dumps(value) for _, value in seen)
                    def all_read():
                        for path in root.glob('status-*.json'):
                            status = observed_file(path.name)
                            if (status and {x['pane'] for x in status['targets']} == expected and
                                    all(x['state'] == 'read_confirmed' for x in status['targets'])):
                                return status
                        return None
                    final = wait_for(all_read, 'no reading receipt confirmed the final status')
                    assert {x['pane'] for x in final['targets']} == expected
                    assert all(x['state'] == 'read_confirmed' for x in final['targets']), final
                    assert next(x for x in final['targets'] if x['pane'] == executor_pane)['evidence']['queued_at']

                # Restart only the isolated Workbench daemon. The original
                # CLIs, threads and local receipts remain in place.
                with running_daemon(core, env):
                    def idle_owner():
                        agent = existing(owner_pane)
                        return agent if agent and agent['base_state'] == 'idle' else None
                    owner = wait_for(idle_owner, 'owner did not recover its idle session')
                    subprocess.run([codex, 'queue', '--thread', owner['verified_session_id'],
                                    '--message', 'WB-fixture-after-restart'],
                                   check=True, capture_output=True, env=env, timeout=10)
                    try:
                        recovered = wait_for(lambda: observed_file('restart.json'),
                                             'owner did not retry the same publication after daemon restart')
                    except AssertionError:
                        print(tmux('capture-pane', '-p', '-J', '-t', owner_pane), file=sys.stderr)
                        raise
                    assert recovered['enqueue_attempts'] == 0, recovered
                    assert all(x['state'] == 'read_confirmed' for x in recovered['targets']), recovered
                    if legacy_pane:
                        start_legacy(legacy_pane, 'WB-fixture-new-legacy-process')
                        wait_for(lambda: 'fixture complete' in screen(legacy_pane),
                                 'replacement legacy process did not finish its turn')
                        subprocess.run([codex, 'queue', '--thread', owner['verified_session_id'],
                                        '--message', 'WB-fixture-after-replacement'], env=env,
                                       check=True, capture_output=True, timeout=10)
                        replacement = wait_for(lambda: observed_file('replacement.json'),
                                               'owner did not inspect the replaced process')
                        row = next(x for x in replacement['targets'] if x['pane'] == legacy_pane)
                        assert row['state'] == 'pending' and row['thread'] is None and 'evidence' not in row, row
                        print('PASS real legacy Codex: verified hookless resume, busy queue, explicit receipt and replacement fence')
                    print('PASS Workbench with real Codex: startup, hook/display conflicts, busy boundary, draft, ACL, reading receipts and daemon restart')
            finally:
                try:
                    stop_fixture(tmux, codex, env)
                finally:
                    if resume_codex:
                        stop_legacy_daemon(legacy_profile)


if __name__ == '__main__':
    codex = str(Path(sys.argv[1]).resolve())
    if len(sys.argv) == 2:
        test(codex)
    else:
        resume_codex = str(Path(sys.argv[3]).resolve()) if len(sys.argv) == 4 else None
        test_release(codex, str(Path(sys.argv[2]).resolve()), resume_codex)
