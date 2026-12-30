"""Measure daemon publication, screen-only changes and IPC on a private tmux server."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import shlex
import shutil
import socket
import subprocess
import tempfile
from threading import Event
import time

from daemon_fixture import running_daemon


def distribution(values):
    values = sorted(values)
    return {key: round(values[min(len(values) - 1, int(len(values) * q))])
            for key, q in [('p50', .50), ('p95', .95), ('max', 1)]} if values else {}


def cpu_ms(pid):
    path = Path(f'/proc/{pid}/stat')
    if not path.exists():
        return None
    ticks = path.read_text().rsplit(')', 1)[1].split()[11:15]
    return round(1000 * sum(map(int, ticks)) / os.sysconf('SC_CLK_TCK'))


def measure(root, options):
    core = str(options.core.resolve(strict=True))
    fixture = shlex.quote(str(options.codex.resolve(strict=True)))
    real_tmux = shutil.which('tmux')
    assert real_tmux
    server = root / 'tmux.sock'
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(('TMUX', 'WORKBENCH', 'CODEX'))}
    for name in ('XDG_STATE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME',
                 'XDG_RUNTIME_DIR'):
        directory = root / name
        directory.mkdir(mode=0o700)
        env[name] = str(directory)
    env.update(TMUX_AGENT_WORKBENCH_TMUX_SOCKET=str(server), HOME=str(root), SHELL='/bin/sh',
               WORKBENCH_FIXTURE_SECONDS=str(options.duration + 90), TERM='xterm-256color')
    config = root / 'XDG_CONFIG_HOME/tmux-agent-workbench/config.toml'
    config.parent.mkdir()
    config.write_text('[notifications]\nenabled = false\n')

    def tmux(*args):
        return subprocess.check_output([real_tmux, '-u', '-S', server, *args], env=env,
                                       cwd=root, text=True, timeout=10).strip()

    # Delay per client, not per pane, to reproduce a loaded tmux server. Log
    # counts only. The wrapper is confined to the disposable daemon's PATH.
    shim = root / 'tmux'
    trace = root / 'captures'
    stall = root / 'stall'
    started = root / 'started'
    delay = f'sleep {options.delay_ms / 1000:.3f}' if options.delay_ms else ':'
    inventory = f'sleep {options.inventory_ms / 1000:.3f}' if options.inventory_ms else ':'
    shim.write_text('#!/bin/sh\ncase "$*" in\n  *capture-pane*)\n'
                    f'    if [ -f {shlex.quote(str(stall))} ]; then\n'
                    f'      : > {shlex.quote(str(started))}\n      sleep 2\n    fi\n'
                    f'    echo "$#" >> {shlex.quote(str(trace))}\n    {delay} ;;\n'
                    f'  *@workbench_team_restore_token*) {inventory} ;;\n'
                    f'esac\nexec {shlex.quote(real_tmux)} "$@"\n')
    shim.chmod(0o700)
    daemon_env = dict(env, PATH=f"{root}{os.pathsep}{env['PATH']}")
    stop = Event()

    def ipc(method='snapshot.get', **params):
        with socket.socket(socket.AF_UNIX) as stream:
            stream.settimeout(10)
            stream.connect(str(endpoint))
            request = dict(protocol_version=1, id='freshness', method=method, params=params)
            stream.sendall(json.dumps(request).encode() + b'\n')
            with stream.makefile('rb') as reader:
                reply = json.loads(reader.readline())
        if method == 'attention.ack':
            assert not reply['ok'] and 'not found' in reply['error']['message'], reply
        else:
            assert reply['ok'], reply
            return reply['result']

    def interact():
        timings = []
        while options.interactive_ms and not stop.wait(options.interactive_ms / 1000):
            start = time.monotonic()
            # Use the real interactive lock without acknowledging an actual event.
            ipc('attention.ack', event_id='fixture-missing')
            timings.append((time.monotonic() - start) * 1000)
        return timings

    requested = {}

    def changes(snapshot, seen):
        for agent in snapshot['agents']:
            pane = agent['target']['pane_id']
            if pane in requested and pane not in seen and agent['base_state'] == 'working':
                seen[pane] = (time.monotonic() - requested[pane]) * 1000

    def sidebar():
        seen, ages = {}, []
        reads = 0
        while not stop.wait(.24):
            snapshot = ipc(include_surface=True)
            reads += 1
            if '_workbench_surface' in snapshot:
                ages.append(time.time() * 1000 - snapshot['observed_at_unix_ms'])
                changes(snapshot, seen)
        return reads, ages, seen

    try:
        panes = []
        for i in range(options.panes):
            start = (['-f', '/dev/null', 'new-session', '-s', 'test', '-x', '160', '-y', '24']
                     if not i else ['new-window', '-t', 'test:'])
            text = 'Ready' if i < options.panes * .9 else 'Working (1s • esc to interrupt)'
            cmd = f"printf '%s\\n' {shlex.quote(text)}; exec {fixture}"
            panes.append(tmux(*start, '-d', '-n', f'fixture{i}', '-P', '-F', '#{pane_id}', cmd))
        launched = time.monotonic()
        with running_daemon(core, daemon_env) as daemon, ThreadPoolExecutor(2) as clients:
            endpoint, = (root / 'XDG_RUNTIME_DIR/tmux-agent-workbench').glob('daemon-*.sock')
            while time.monotonic() - launched < 20:
                initial = ipc()
                if len(initial['agents']) == options.panes:
                    break
                time.sleep(.1)
            states = Counter(a['base_state'] for a in initial['agents'])
            assert len(initial['agents']) == options.panes and states['working'] > 0, states
            assert all(a['base_state'] == 'idle' for a in initial['agents']
                       if a['target']['pane_id'] in panes[:10]), states
            startup = round((time.monotonic() - launched) * 1000)
            begin = time.monotonic()
            first_cpu = cpu_ms(daemon.pid)
            first_count = len(trace.read_text().splitlines())
            interactive = clients.submit(interact)
            shared = clients.submit(sidebar)
            seen, ages, latency, observations = {}, [], [], set()
            next_change = 1
            try:
                while (elapsed := time.monotonic() - begin) < options.duration:
                    if elapsed >= next_change and elapsed < options.duration - 4 and len(requested) < 10:
                        pane = panes[len(requested)]
                        # The sleeping fixture doesn't read stdin. The tty echo
                        # changes the screen without a lifecycle event or title.
                        tmux('send-keys', '-t', pane, '-l', 'Working (1s • esc to interrupt)')
                        requested[pane] = time.monotonic()
                        assert 'esc to interrupt' in tmux('capture-pane', '-p', '-t', pane)
                        next_change += 1.15
                    before = time.monotonic()
                    snapshot = ipc()
                    latency.append((time.monotonic() - before) * 1000)
                    observations.add(snapshot['observed_at_unix_ms'])
                    ages.append(time.time() * 1000 - snapshot['observed_at_unix_ms'])
                    assert not any(a['stale'] for a in snapshot['agents'])
                    changes(snapshot, seen)
                    time.sleep(.1)
            finally:
                stop.set()
            timings = interactive.result()
            reads, shared_ages, shared_seen = shared.result()
            last_cpu = cpu_ms(daemon.pid)
            calls = len(trace.read_text().splitlines()) - first_count
            # A stalled command must still yield well within the hook budget.
            stall.touch()
            deadline = time.monotonic() + 5
            while not started.exists():
                assert time.monotonic() < deadline, 'capture did not start'
                time.sleep(.01)
            before = time.monotonic()
            ipc('attention.ack', event_id='fixture-missing')
            preempted = (time.monotonic() - before) * 1000
            stall.unlink()
            assert not any(a['stale'] for a in ipc()['agents'])
            print(json.dumps(dict(
                panes=options.panes, duration_s=options.duration, startup_ms=startup,
                age_ms=distribution(ages), observations=len(observations), capture_clients=calls,
                cpu_with_children_ms=None if first_cpu is None else last_cpu - first_cpu,
                snapshot_ms=distribution(latency), interactive_ms=distribution(timings),
                stalled_capture_preemption_ms=round(preempted),
                redraws=len(requested), redraw_ms=distribution(seen.values()),
                surface_hits=len(shared_ages), surface_reads=reads,
                surface_age_ms=distribution(shared_ages), surface_redraw_ms=distribution(shared_seen.values()),
            ), indent=2))
            assert requested and seen.keys() == requested.keys() == shared_seen.keys(), (requested, seen, shared_seen)
            assert not options.interactive_ms or timings
            assert preempted < 750, preempted
            assert len(shared_ages) >= reads * .9 and max(shared_seen.values()) < 5000
            assert len(observations) >= options.duration and distribution(ages)['p95'] < 2000
            assert calls < options.panes * options.duration / 2, calls
    finally:
        if server.exists():
            subprocess.run([real_tmux, '-S', server, 'kill-server'], env=env, check=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('core', type=Path)
    parser.add_argument('codex', type=Path)
    parser.add_argument('--panes', type=int, default=40)
    parser.add_argument('--duration', type=int, default=12)
    parser.add_argument('--interactive-ms', type=int, default=450)
    parser.add_argument('--delay-ms', type=int, default=7)
    parser.add_argument('--inventory-ms', type=int, default=0)
    args = parser.parse_args()
    if args.panes < 32 or args.duration < 8 or min(args.delay_ms, args.interactive_ms, args.inventory_ms) < 0:
        parser.error('Use at least 32 panes, 8 seconds, and nonnegative delays')
    with tempfile.TemporaryDirectory(prefix='wb-fresh-', dir='/tmp') as directory:
        measure(Path(directory), args)
