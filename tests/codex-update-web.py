"""Exercise a genuine Codex startup update in a disposable account and tmux server."""
from argparse import ArgumentParser
from datetime import datetime, timezone
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import socket
from subprocess import check_output, Popen, run, DEVNULL
from tempfile import TemporaryDirectory
import time

from daemon_fixture import running_daemon


def wait_for(read, description, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = read()
        if value:
            return value
        time.sleep(0.15)
    raise AssertionError(description)


def verify(core, release, paired):
    project = Path(__file__).resolve().parents[1]
    with TemporaryDirectory(prefix='wb-codex-update-') as folder:
        root = Path(folder)
        home = root / 'account'
        profile = home / '.codex'
        install = profile / 'packages/standalone'
        old_release = install / 'releases' / release.name
        old_release.parent.mkdir(parents=True)
        run(['cp', '-a', '--reflink=auto', release, old_release], check=True)
        (install / 'current').symlink_to(old_release)
        launcher_dir = home / '.local/bin'
        launcher_dir.mkdir(parents=True)
        launcher = launcher_dir / 'codex'
        launcher.symlink_to(install / 'current/bin/codex')
        env = {key: value for key, value in os.environ.items()
               if not key.startswith(('CODEX_', 'OPENAI_', 'TMUX', 'WORKBENCH_WEB_', 'WORKBENCH_TEST_'))}
        env.update(HOME=str(home), CODEX_HOME=str(profile), PATH=str(launcher_dir) + os.pathsep + env['PATH'],
                   TMUX_AGENT_WORKBENCH_TMUX_SOCKET=str(root / 'tmux.sock'), WORKBENCH_WEB_CORE=str(core), LOCALE='en-US')
        for name in ('config', 'state', 'data', 'cache', 'runtime'):
            folder = root / name
            folder.mkdir(mode=0o700)
            suffix = 'DIR' if name == 'runtime' else 'HOME'
            env[f'XDG_{name.upper()}_{suffix}'] = str(folder)
        old_version = check_output([launcher, '--version'], text=True, env=env).strip().split()[-1]
        if old_version != '0.178.0':
            raise ValueError('Use the official Linux Codex 0.178.0 standalone package as the starting release')
        channel = json.loads(check_output(['/usr/bin/curl', '-qfsS', '--proto', '=https', '--max-time', '25',
                                          'https://releases.openai.com/codex/channels/latest'], env=env))
        target = channel['tag_name'].removeprefix('rust-v')
        assert tuple(map(int, target.split('.'))) > tuple(map(int, old_version.split('.')))
        (profile / 'version.json').write_text(json.dumps({
            'latest_version': target, 'last_checked_at': datetime.now(timezone.utc).isoformat(),
        }))
        with socket.socket() as reserve:
            reserve.bind(('127.0.0.1', 0))
            port = reserve.getsockname()[1]
        origin = f'http://localhost:{port}'
        mux = ['tmux', '-f', '/dev/null', '-S', str(root / 'tmux.sock')]

        def tmux(*args):
            return check_output([*mux, *args], env=env, text=True, timeout=6).strip()

        def get(path):
            http = HTTPConnection('127.0.0.1', port, timeout=5)
            try:
                http.request('GET', path)
                response = http.getresponse()
                return json.load(response) if response.status == 200 else None
            except OSError:
                return None
            finally:
                http.close()

        gateway = connector = None
        try:
            pane = tmux('new-session', '-dPF', '#{pane_id}', '-s', 'codex-update', '-x', '81', '-y', '26',
                        '-c', str(home), str(launcher), '--no-daemon')
            pid = tmux('display-message', '-p', '-t', pane, '#{pane_pid}')
            frame = wait_for(lambda: read_update(tmux, pane, old_version, target), 'No native Codex update prompt')
            assert 'Skip until next version' in frame
            with running_daemon(core, env):
                cli = ['node', project / 'web/cli.mjs']
                gateway_args = ['serve', '--listen', f'127.0.0.1:{port}', '--origin', origin, '--name', 'Update fixture',
                                '--state', root / 'gateway']
                execution_node = 'update-peer' if paired else 'local'
                if paired:
                    gateway_args.extend(['--socket', root / 'gateway.sock', '--observe-snapshot'])
                gateway = Popen([*cli, *gateway_args], cwd=home, env=env, stdin=DEVNULL)
                wait_for(lambda: get('/healthz'), 'Workbench Web did not start')
                if paired:
                    invite = check_output([*cli, 'node', 'invite', execution_node, '--state', root / 'gateway'], env=env)
                    run([*cli, 'node', 'join', '--gateway', origin, '--state', root / 'connector'],
                        input=invite, env=env, cwd=home, timeout=12, check=True)
                    connector = Popen([*cli, 'node', 'run', '--state', root / 'connector'],
                                      env=env, cwd=home, stdin=DEVNULL)

                def find_agent():
                    for node in (get('/api/workspace') or {}).get('nodes', []):
                        if node['id'] != execution_node:
                            continue
                        for agent in node.get('agents', []):
                            if agent.get('kind') == 'codex' and agent['pane']['pane'] == pane and agent.get('chat'):
                                return agent
                    return None

                agent = wait_for(find_agent, 'Workbench did not find the real Codex startup process')
                args = f'agent={agent["id"]}&pane={agent["pane"]["key"]}&node={execution_node}&summary=1'
                status = get('/api/chat-settings?' + args)
                assert status and status.get('codexUpdate', {}).get('phase') == 'available', status
                snapshot = check_output([launcher, '--version'], text=True, env=env).strip()
                assert snapshot == 'codex-cli ' + old_version
                run(['node', project / 'tests/codex-update-browser.mjs', origin, old_version, target, execution_node],
                    cwd=project / 'web', timeout=660, check=True)
                installed = check_output([launcher, '--version'], text=True, env=env).strip()
                assert tuple(map(int, installed.split()[-1].split('.'))) >= tuple(map(int, target.split('.')))
                assert Path('/proc/' + pid + '/exe').resolve() == old_release / 'bin/codex'
                assert read_update(tmux, pane, old_version, target)
                assert tmux('display-message', '-p', '-t', pane, '#{pane_pid}') == pid
                assert (old_release / 'bin/codex').is_file()
                print(f'Verified isolated installed version {installed} and the original running Codex', flush=True)
        finally:
            try:
                for process in (connector, gateway):
                    if process:
                        process.terminate()
                        process.wait(timeout=10)
            finally:
                run([*mux, 'kill-server'], env=env, timeout=8, capture_output=True)


def read_update(tmux, pane, old_version, target):
    frame = tmux('capture-pane', '-p', '-t', pane)
    return frame if f'Update available · {old_version} → {target}' in frame else None


if __name__ == '__main__':
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('core', type=Path)
    parser.add_argument('standalone_release', type=Path)
    parser.add_argument('--paired', action='store_true', help='Connect the isolated execution node to the gateway.')
    options = parser.parse_args()
    verify(options.core.resolve(strict=True), options.standalone_release.resolve(strict=True), options.paired)
