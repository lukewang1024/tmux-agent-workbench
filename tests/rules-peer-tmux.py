"""Deliver an approved publication through the real paired connector to Codex."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shlex
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener

from daemon_fixture import running_daemon

fixture = runpy.run_path(str(Path(__file__).with_name('rules-codex-tmux.py')))
configure = fixture['configure']
provider = fixture['provider']
wait_for = fixture['wait_for']
stop_fixture = fixture['stop_fixture']
stop_legacy_daemon = fixture['stop_legacy_daemon']


@contextmanager
def background(args, env, log):
    with log.open('ab') as output:
        process = subprocess.Popen(args, env=env, stdin=subprocess.DEVNULL, stdout=output, stderr=output)
        try:
            yield process
            assert process.poll() is None, log.read_text()
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


def write(path, value):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as output:
        json.dump(value, output)


def test(core, web, codex):
    with TemporaryDirectory(prefix='wb-rule-release-') as temporary:
        root = Path(temporary)
        acknowledged = set()

        def act(value):
            text = json.dumps(value.get('input', []))
            receipt = re.search(r'tmux-agent-workbench rules ack --version [0-9a-f]{64} --receipt [0-9a-f-]{36}', text)
            if receipt and receipt[0] not in acknowledged:
                acknowledged.add(receipt[0])
                return 'exec_command', {'cmd': receipt[0], 'workdir': str(root)}
            return None

        with provider(act) as (model_port, seen, hold):
            env, profile = configure(root, model_port)
            tmux_socket = str(root / 'tmux.sock')
            env['TMUX_AGENT_WORKBENCH_TMUX_SOCKET'] = tmux_socket
            env['WORKBENCH_WEB_CORE'] = core
            binary_dir = root / 'bin'
            binary_dir.mkdir()
            (binary_dir / 'tmux-agent-workbench').symlink_to(core)
            env['PATH'] = str(binary_dir) + os.pathsep + env['PATH']
            config = Path(env['XDG_CONFIG_HOME']) / 'tmux-agent-workbench'
            config.mkdir(parents=True)
            (config / 'config.toml').write_text('[notifications]\nenabled = false\nsound = false\n')
            subprocess.run([core, 'hooks', 'install', 'codex'], check=True, env=env, capture_output=True)
            home_config = profile / 'config.toml'
            home_config.write_text(home_config.read_text() + '\n[projects.' +
                                   json.dumps(str(root)) + ']\ntrust_level="trusted"\n')

            with socket.socket() as reservation:
                reservation.bind(('127.0.0.1', 0))
                port = reservation.getsockname()[1]
            origin = f'http://127.0.0.1:{port}'
            gateway_state = root / 'gateway'
            node_state = root / 'node'
            cli = ['node', web]
            gateway = cli + ['serve', '--listen', f'127.0.0.1:{port}', '--origin', origin,
                             '--state', str(gateway_state)]
            connector = cli + ['node', 'run', '--state', str(node_state), '--socket', tmux_socket]
            opener = build_opener(ProxyHandler({}))

            def fetch(path):
                try:
                    with opener.open(origin + path, timeout=1) as response:
                        return json.load(response)
                except (URLError, TimeoutError):
                    return {}

            def node():
                return next((n for n in fetch('/api/workspace').get('nodes', [])
                             if n['id'] == 'rules-fixture' and n.get('snapshotAvailable')), {})

            def tmux(*args):
                return subprocess.check_output(['tmux', '-u', '-S', tmux_socket, *args],
                                               env=env, text=True, timeout=10).strip()

            def screen(pane):
                return tmux('capture-pane', '-p', '-J', '-t', pane)

            def start(pane, text):
                command = shlex.join([codex, '--no-alt-screen', '--no-daemon',
                                      '--dangerously-bypass-hook-trust',
                                      '--dangerously-bypass-approvals-and-sandbox', '-C', str(root), text])
                tmux('respawn-pane', '-k', '-t', pane, command)

            def status():
                return json.loads(subprocess.check_output(
                    [core, 'rules', 'peer', 'status'], env=env, text=True, timeout=10))

            active = tmux('-f', '/dev/null', 'new-session', '-d', '-x', '116', '-y', '38',
                          '-s', 'fixture', '-P', '-F', '#{pane_id}', 'sleep 120')
            try:
                with running_daemon(core, env):
                    with background(gateway, env, root / 'gateway.log'):
                        wait_for(lambda: fetch('/healthz').get('ok'), 'gateway did not start')
                        invitation = subprocess.check_output(cli + ['node', 'invite', 'rules-fixture',
                                                                    '--state', str(gateway_state)], env=env, text=True)
                        subprocess.run(cli + ['node', 'join', '--gateway', origin, '--state', str(node_state)],
                                       input=invitation, check=True, text=True, env=env, capture_output=True)
                        records = json.loads(subprocess.check_output(
                            cli + ['node', 'list', '--state', str(gateway_state)], env=env, text=True))
                        enrollment = next(item['enrolled'] for item in records if item['id'] == 'rules-fixture')
                        write(config / 'agent-rules-peer.json', {'schema': 1, 'node': 'rules-fixture',
                                                                'enrolled': enrollment, 'socket': tmux_socket})
                        with background(connector, env, root / 'connector.log'):
                            wait_for(node, 'the initial connector did not pair')
                            start(active, 'Workbench-fixture-start')
                            wait_for(lambda: any('Workbench-fixture-start' in json.dumps(value) for _, value in seen),
                                     'the original turn did not reach the model')
                            draft = 'WB-peer-unsent-draft'
                            tmux('send-keys', '-t', active, '-l', draft)
                            wait_for(lambda: draft in screen(active), 'the draft was not entered')

                    sections = {'schema': 1, 'executor_autonomy': 'WB-peer-executor-fixture',
                                'owner_coordination': 'WB-peer-owner-fixture'}
                    rendered = ('## Workbench Executor autonomy\n\nWB-peer-executor-fixture\n\n'
                                '## Workbench Owner coordination\n\nWB-peer-owner-fixture\n')
                    version = hashlib.sha256(rendered.encode()).hexdigest()
                    release = {'schema': 1, 'revision': 2, 'version': version, 'publication': sections}
                    write(gateway_state / 'agent-rules-peers.json', {**release, 'nodes': {'rules-fixture': enrollment}})
                    with background(gateway, env, root / 'gateway.log'), background(connector, env, root / 'connector.log'):
                        def busy_queue():
                            report = status()
                            return report.get('version') == version and report.get('counts', {}).get('queued') == 1
                        wait_for(busy_queue, 'reconnect did not queue rules for the original turn')
                        assert draft in screen(active)
                        assert not any('WB-peer-executor-fixture' in json.dumps(value) for _, value in seen)
                        hold.set()
                        wait_for(lambda: status().get('counts', {}).get('read_confirmed') == 1,
                                 'the original process did not acknowledge its queued version')
                        initial = next(row for row in status()['targets'] if row['pane'] == active)
                        assert initial['evidence']['queued_at'] and initial['evidence']['read_at'], initial
                        assert initial['role'] == 'agent'
                        assert draft in screen(active)
                        assert all(draft not in json.dumps(value) for _, value in seen)

                        fresh = tmux('new-window', '-d', '-t', 'fixture:', '-P', '-F', '#{pane_id}', 'sleep 120')
                        start(fresh, 'WB-peer-startup')
                        wait_for(lambda: status().get('counts', {}).get('read_confirmed') == 2,
                                 'the new process did not acknowledge the rules')
                        fresh_row = next(row for row in status()['targets'] if row['pane'] == fresh)
                        assert fresh_row['evidence']['offered_at'] and not fresh_row['evidence']['queued_at'], fresh_row

                        command = [core, 'rules', 'peer', 'apply']
                        staged = {**release, 'node': 'rules-fixture', 'enrolled': enrollment}
                        for fault in ({'revision': 1}, {'enrolled': enrollment + 1}, {'version': '0' * 64}):
                            rejected = subprocess.run(command, input=json.dumps({**staged, **fault}),
                                                      env=env, text=True, capture_output=True, timeout=10)
                            assert rejected.returncode != 0, fault
                        assert status()['version'] == version
                    with background(gateway, env, root / 'gateway.log'), background(connector, env, root / 'connector.log'):
                        wait_for(lambda: node().get('rules', {}).get('counts', {}).get('read_confirmed') == 2,
                                 'the gateway did not read both original receipts after reconnect')
                        repeated = json.loads(subprocess.check_output(
                            [core, 'rules', 'peer', 'sync', '--version', version], env=env, text=True))
                        assert repeated['enqueue_attempts'] == 0, repeated
                        assert len(acknowledged) == 2, acknowledged
                        print('PASS real paired gateway and Codex: offline release, existing busy draft, new startup, read receipts, stale and foreign versions rejected, reconnect without duplicate queue')
            finally:
                hold.set()
                try:
                    stop_fixture(tmux, codex, env)
                finally:
                    if sys.platform.startswith('linux'):
                        stop_legacy_daemon(profile)


if __name__ == '__main__':
    test(*(str(Path(arg).resolve()) for arg in sys.argv[1:]))
