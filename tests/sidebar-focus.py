#!/usr/bin/env python3
"""Exercise the pinned focus cards through a real tmux client."""
from contextlib import ExitStack
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import shlex
import socket as socket_module
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unicodedata

from daemon_fixture import running_daemon

core = str(Path(sys.argv[1]).resolve())
fixture = str(Path(__file__).resolve().parents[1] / 'target/debug/examples/codex')
language = sys.argv[2] if len(sys.argv) > 2 else 'zh'
agent_label, pinned_menu, unpin_label = (
    ('智能体', '置顶的智能体', '取消置顶') if language == 'zh' else
    ('Agents', 'Pinned agents', 'Unpin'))
sort_icon = ''

with tempfile.TemporaryDirectory(prefix='wb-sidebar-focus-') as root, ExitStack() as processes:
    socket = root + '/tmux.sock'
    env = dict(os.environ, TERM='xterm-256color', TMUX_AGENT_WORKBENCH_TMUX_SOCKET=socket,
               TMUX_AGENT_WORKBENCH_LANGUAGE=language, WORKBENCH_FIXTURE_SECONDS='120')
    for key in ('TMUX', 'TMUX_PANE', 'WORKBENCH_SOURCE_PANE', 'WORKBENCH_POPUP'):
        env.pop(key, None)
    for key in ('XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR'):
        env[key] = root + '/' + key
    automation_bin = Path(root) / 'automation-bin'
    automation_bin.mkdir()
    automation_marker = Path(root) / 'desktop-automation-calls'
    for name in ('osascript', 'open'):
        fake = automation_bin / name
        fake.write_text('#!/bin/sh\nprintf "%s\\n" "$0" >> "$WORKBENCH_TEST_AUTOMATION_MARKER"\nexit 1\n')
        fake.chmod(0o755)
    env['WORKBENCH_TEST_AUTOMATION_MARKER'] = str(automation_marker)
    env['PATH'] = str(automation_bin) + os.pathsep + env.get('PATH', '')
    if '--menus' in sys.argv:
        command = automation_bin / 'tmux-agent-workbench'
        command.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$WORKBENCH_TEST_AUTOMATION_MARKER"\n')
        command.chmod(0o755)
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 160, 0, 0))
    client = None
    runtime_directory = None

    def tmux(*args):
        return subprocess.check_output(['tmux', '-S', socket, *args], env=env, text=True).rstrip('\n')

    def drain(seconds=.05):
        output = b''
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if select.select([master], [], [], max(0, end - time.monotonic()))[0]:
                output += os.read(master, 65536)
        return output

    def screen():
        return tmux('capture-pane', '-p', '-t', sidebar).splitlines()

    def initial_current_agent_visible():
        lines = screen()
        return (len(lines) > 6 and 'Priority task' in lines[1]
                and any('Task z-source' in line for line in lines[6:])
                and not any(line.strip().endswith('Priority task') for line in lines[6:]))

    def initial_shared_frame_ready():
        if runtime_directory is None:
            return False
        server_key = hashlib.sha256(os.fsencode(os.path.realpath(socket))).hexdigest()[:16]
        request = {'protocol_version': 1, 'id': 'sidebar-startup', 'method': 'snapshot.get',
                   'params': {'include_surface': True}}
        try:
            with socket_module.socket(socket_module.AF_UNIX) as conn:
                conn.settimeout(2)
                conn.connect(str(runtime_directory / f'daemon-{server_key}.sock'))
                conn.sendall(json.dumps(request).encode() + b'\n')
                response = json.loads(conn.makefile('rb').readline())
            result = response.get('result') or {}
            targets = ((result.get('_workbench_surface') or {}).get('sidebar') or {}).get('selection_targets') or {}
            live = {agent['target']['session_name'] for agent in result.get('agents', []) if not agent['exited']}
            expected = {'a-target', 'b-agent', 'c-agent', 'd-agent', 'e-agent', 'f-agent', 'g-agent', 'z-source'}
            if targets.get(sidebar) != main or not expected <= live:
                return False
            board = Path(env['XDG_STATE_HOME']) / 'tmux-agent-workbench/kanban'
            board.mkdir(parents=True, exist_ok=True)
            projection = {}
            for agent in result['agents']:
                name = agent['target']['session_name']
                group = 'Group ' + name[0]
                projection[agent['instance_id']] = dict(title=agent['target']['window_name'],
                                                        group=group, tags=[group, 'Shared'], history=False,
                                                        menu=['cli', 'organize', 'switch'])
            (board / 'sidebar-topics.json').write_text(json.dumps(projection))
            return True
        except (OSError, ValueError, KeyError):
            return False

    def wait(predicate, label):
        deadline = time.monotonic() + 12
        while not predicate():
            if time.monotonic() >= deadline:
                markers = tmux('list-windows', '-a', '-F', '#{session_name}:#{@agent_focus}')
                log = Path(env['XDG_STATE_HOME']) / 'tmux-agent-workbench/popup-actions.log'
                debug = log.with_name('sidebar.log')
                raise AssertionError((label, screen(), markers, log.read_text() if log.exists() else '',
                                      debug.read_text() if debug.exists() else ''))
            drain()

    try:
        tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'a-target', '-n', 'Priority task',
             '-x', '160', '-y', '24', shlex.quote(fixture))
        for option in ('mouse', 'focus-events'):
            tmux('set-option', '-g', option, 'on')
        tmux('set-option', '-g', 'status', 'off')
        for name in ('b-agent', 'c-agent', 'd-agent', 'e-agent', 'f-agent', 'g-agent', 'z-source'):
            tmux('new-session', '-d', '-s', name, '-n', f'Task {name}', '-x', '160', '-y', '24',
                 shlex.quote(fixture))
        tmux('new-session', '-d', '-s', 'm-shell', '-n', 'plain-shell', '-x', '160', '-y', '24',
             'exec sleep 120')
        target = tmux('display-message', '-p', '-t', 'a-target', '#{pane_id}')
        target_window = tmux('display-message', '-p', '-t', target, '#{window_id}')
        shell_window = tmux('display-message', '-p', '-t', 'm-shell', '#{window_id}')
        shell_pane = tmux('display-message', '-p', '-t', 'm-shell', '#{pane_id}')
        shell_sidebar = tmux('split-window', '-b', '-h', '-l', '36', '-t', shell_window,
                             '-P', '-F', '#{pane_id}', 'exec sleep 120')
        tmux('set-option', '-p', '-t', shell_sidebar, '@pane_role', 'sidebar')
        tmux('select-pane', '-t', shell_sidebar)
        main = tmux('display-message', '-p', '-t', 'z-source', '#{pane_id}')
        for window in (target_window, shell_window):
            tmux('set-option', '-w', '-t', window, '@agent_focus', '1')
        processes.enter_context(running_daemon(core, env))
        runtime_report = subprocess.run([core, 'doctor'], env=env, capture_output=True,
                                        text=True, timeout=8, check=False)
        runtime_line = next((line for line in runtime_report.stdout.splitlines()
                             if line.startswith('ok: runtime path ')), None)
        assert runtime_line is not None, (runtime_report.returncode, runtime_report.stdout,
                                          runtime_report.stderr)
        runtime_directory = Path(runtime_line.split(' ', 3)[3])
        # Leave enough room for the view, pinned count, state filters, and
        # controls together; narrower widths are exercised by sidebar-mouse.
        sidebar = tmux('split-window', '-b', '-h', '-l', '54', '-t', 'z-source',
                       '-P', '-F', '#{pane_id}', 'exec sleep 120')
        tmux('set-option', '-p', '-t', sidebar, '@pane_role', 'sidebar')
        # Seed the exact shared frame that can be observed while the sidebar
        # temporarily has focus, then start it in the same disposable pane.
        # Returning to main must not leave that initial scroll in place.
        wait(initial_shared_frame_ready, 'temporary sidebar focus was not shared by the core')
        tmux('respawn-pane', '-k', '-t', sidebar, shlex.quote(core) + ' sidebar')
        wait(initial_current_agent_visible, 'temporary sidebar focus did not select its current agent')
        tmux('select-pane', '-t', main)
        client = subprocess.Popen(['tmux', '-S', socket, 'attach-session', '-t', 'z-source'],
                                  env=env, stdin=slave, stdout=slave, stderr=slave,
                                  start_new_session=True)
        wait(lambda: len(screen()) > 6 and agent_label in screen()[0] and ' 2' in screen()[0]
             and sort_icon in screen()[0] and '' in screen()[0]
             and all(icon in screen()[0] for icon in ('', '', '', '', '+'))
             and 'Priority task' in screen()[1] and 'plain-shell' in screen()[3], 'powerline header')
        if '--menus' in sys.argv:
            # The same ellipsis opens the two menus, regardless of pin state.
            drain(.3)
            for title, pin in [('Priority task', 'Unpin'), ('Task b-agent', 'Pin')]:
                if pin == 'Pin':
                    tmux('send-keys', '-t', sidebar, 'Home')
                    wait(lambda: any(title in line for line in screen()), 'ordinary Agent is visible')
                drain(.5)
                row = next(i for i, line in enumerate(screen(), 1) if title in line)
                os.write(master, f'\x1b[<0;53;{row}M\x1b[<0;53;{row}m'.encode())
                output = b''
                deadline = time.monotonic() + 5
                while b'Close' not in output and time.monotonic() < deadline:
                    output += drain()
                labels = ['CLI and account', 'Agent terminal', pin, 'Edit title and group',
                          'Switch coding agent', 'Close']
                visible = re.sub(rb'\x1b\[[0-9;?]*[a-zA-Z]', b' ', output)
                visible = b' '.join(visible.split())
                offsets = [visible.find(label.encode()) for label in labels]
                assert min(offsets) >= 0 and offsets == sorted(offsets), (title, row, offsets, visible[-600:])
                assert b'Split right' not in output and b'Rename pane' not in output
                os.write(master, b'e')
                wait(lambda: automation_marker.exists(), 'open the title and group editor')
                args = automation_marker.read_text().splitlines()
                assert args[:3] == ['agent', 'menu', 'organize'] and args[3] in json.loads(
                    (Path(env['XDG_STATE_HOME']) / 'tmux-agent-workbench/kanban/sidebar-topics.json').read_text()), args
                assert args[4].startswith('%') and args[5].startswith('@'), args
                automation_marker.unlink()
                drain(.5)
            print('PASS pinned and ordinary Agent menus', flush=True)
            sys.exit(0)
        assert 'Group a' in screen()[2] and 'm-shell' in screen()[4], screen()
        assert ('Agents' not in screen()[0] if language == 'zh' else '智能体' not in screen()[0]), screen()
        assert not any('项已隐藏' in line or ' hidden' in line for line in screen()), screen()
        assert not any(line.strip().endswith('Priority task') for line in screen()[6:]), screen()
        before = tmux('list-panes', '-a', '-F', '#{session_name}:#{window_id}:#{pane_pid}')

        # The count is a touch target for all pinned tasks, including those
        # that would not fit on a short screen.
        def click_pin_count():
            # Layout maintenance can resize the sidebar between visits.
            before_pin = screen()[0].split('', 1)[0]
            pin_column = sum(2 if unicodedata.east_asian_width(ch) in ('W', 'F') else 1
                             for ch in before_pin) + 1
            os.write(master, f'\x1b[<0;{pin_column};1M\x1b[<0;{pin_column};1m'.encode())

        click_pin_count()
        output = b''
        deadline = time.monotonic() + 8
        while pinned_menu.encode() not in output and time.monotonic() < deadline:
            output += drain()
        assert pinned_menu.encode() in output and b'Priority task' in output and b'plain-shell' in output, output[-1500:]
        os.write(master, b'2')
        wait(lambda: tmux('list-clients', '-F', '#{session_name}:#{pane_id}') == f'm-shell:{shell_pane}',
             'focus shell from pinned menu')
        client_name = tmux('list-clients', '-F', '#{client_name}').splitlines()[0]
        tmux('switch-client', '-c', client_name, '-t', 'z-source')
        tmux('select-pane', '-t', main)
        drain(.3)

        # A shell-only card remains usable even when its sidebar was last active.
        tmux('select-pane', '-t', sidebar)
        os.write(master, b'2')
        wait(lambda: tmux('list-clients', '-F', '#{session_name}:#{pane_id}') == f'm-shell:{shell_pane}',
             'focus shell card')
        tmux('switch-client', '-c', client_name, '-t', 'z-source')
        tmux('select-pane', '-t', main)

        # Keyboard navigation crosses from pinned cards to ordinary rows in
        # both directions, and Enter opens the selected pinned card.
        tmux('select-pane', '-t', sidebar)
        tmux('send-keys', '-t', sidebar, 'Home', 'Down', 'Down', 'Up', 'Enter')
        wait(lambda: tmux('list-clients', '-F', '#{session_name}:#{pane_id}') == f'm-shell:{shell_pane}',
             'keyboard navigation did not return from ordinary rows to pinned cards')
        assert not automation_marker.exists(), 'local sidebar focus invoked desktop terminal automation'
        tmux('switch-client', '-c', client_name, '-t', 'z-source')
        tmux('select-pane', '-t', sidebar)
        tmux('send-keys', '-t', sidebar, 'Home')
        drain(.2)
        os.write(master, b'\x1b[<35;5;2M\x1b[<65;5;2M')
        drain(.2)
        tmux('send-keys', '-t', sidebar, 'Enter')
        wait(lambda: tmux('list-clients', '-F', '#{session_name}:#{pane_id}') == f'm-shell:{shell_pane}',
             'mouse wheel did not move between pinned cards')
        tmux('switch-client', '-c', client_name, '-t', 'z-source')
        tmux('select-pane', '-t', sidebar)
        tmux('send-keys', '-t', sidebar, 'Home')
        drain(.2)
        # A touch drag keeps its press cancelled and can cross from a pinned
        # card into ordinary rows without activating anything on release.
        os.write(master, b'\x1b[<0;5;2M\x1b[<32;5;1M\x1b[<0;5;1m')
        drain(.2)
        tmux('send-keys', '-t', sidebar, 'Down', 'Down', 'Down', 'Down', 'Enter')
        c_pane = tmux('display-message', '-p', '-t', 'c-agent', '#{pane_id}')
        wait(lambda: tmux('list-clients', '-F', '#{session_name}:#{pane_id}') == f'c-agent:{c_pane}',
             'touch drag did not cross from pinned cards into ordinary rows')
        tmux('switch-client', '-c', client_name, '-t', 'z-source')
        tmux('select-pane', '-t', main)

        # Normal scrolling never dislodges the focus cards.
        tmux('send-keys', '-t', sidebar, '-N', '12', 'Down')
        wait(lambda: 'Group b' not in screen()[6], 'ordinary list did not scroll')
        assert 'Priority task' in screen()[1] and 'plain-shell' in screen()[3], screen()
        tmux('send-keys', '-t', sidebar, 'Home')
        wait(lambda: 'Group b' in screen()[6], 'Home did not restore the first unpinned group')

        # The selected ordinary agent can be toggled without visiting its pane.
        tmux('select-pane', '-t', sidebar)
        drain(.2)
        # A prior mouse hover on the shell card must not override later
        # keyboard navigation to a different task.
        os.write(master, b'\x1b[<35;5;4M')
        drain(.2)
        tmux('send-keys', '-t', sidebar, 'Home')
        tmux('send-keys', '-t', sidebar, '-N', '3', 'Down')
        drain(.3)
        b_window = tmux('display-message', '-p', '-t', 'b-agent', '#{window_id}')
        os.write(master, b'p')
        wait(lambda: tmux('show-option', '-wqv', '-t', b_window, '@agent_focus') == '1',
             'keyboard selection after focus hover')
        assert tmux('show-option', '-wqv', '-t', shell_window, '@agent_focus') == '1'
        os.write(master, b'p')
        wait(lambda: tmux('show-option', '-wqv', '-t', b_window, '@agent_focus') == '', 'unfocus b')
        tmux('send-keys', '-t', sidebar, 'Home')
        wait(lambda: 'Group b' in screen()[6], 'ordinary list did not return to top')
        os.write(master, b'p')
        wait(lambda: tmux('show-option', '-wqv', '-t', target_window, '@agent_focus') == '', 'remove with p')
        wait(lambda: 'plain-shell' in screen()[1], 'shell is the remaining pin')
        tmux('send-keys', '-t', sidebar, 'Home', 'Down')
        wait(lambda: 'plain-shell' in screen()[1] and any('Priority task' in line for line in screen()[4:]),
             'unpinned task returns to the ordinary list')
        tmux('send-keys', '-t', sidebar, 'Home', 'Down', 'Down')
        os.write(master, b'p')
        wait(lambda: tmux('show-option', '-wqv', '-t', target_window, '@agent_focus') == '1', 'add with p')
        wait(lambda: 'Priority task' in screen()[1], 'focus card returns')

        # The pinned card exposes removal through its context menu as well.
        os.write(master, b'\x1b[<2;5;2M\x1b[<2;5;2m')
        menu_output = b''
        deadline = time.monotonic() + 8
        while unpin_label.encode() not in menu_output and time.monotonic() < deadline:
            menu_output += drain()
        assert unpin_label.encode() in menu_output, menu_output[-1000:]
        os.write(master, b'p')
        wait(lambda: tmux('show-option', '-wqv', '-t', target_window, '@agent_focus') == '', 'context menu removal')
        wait(lambda: 'plain-shell' in screen()[1], 'context removal reflected in the sidebar')
        tmux('set-option', '-w', '-t', target_window, '@agent_focus', '1')
        wait(lambda: 'Priority task' in screen()[1], 'focus card returns after external change')

        # The title and context lines share one selection.
        tmux('select-pane', '-t', main)
        drain(.3)
        os.write(master, b'\x1b[<0;5;2M\x1b[<0;5;2m')
        wait(lambda: tmux('list-clients', '-F', '#{pane_id}') == sidebar, 'select pinned card')
        drain(.2)
        assert tmux('list-clients', '-F', '#{pane_id}') == sidebar
        os.write(master, b'\x1b[<0;5;3M\x1b[<0;5;3m')
        wait(lambda: tmux('list-clients', '-F', '#{session_name}:#{pane_id}') == f'a-target:{target}',
             'activate selected pinned card')
        assert before == tmux('list-panes', '-a', '-F', '#{session_name}:#{window_id}:#{pane_pid}')
        # More pins than both the numeric shortcuts and the terminal height.
        tmux('switch-client', '-c', client_name, '-t', 'z-source')
        tmux('select-pane', '-t', sidebar)
        for number in range(24):
            name = f'pin-{number:02}'
            tmux('new-session', '-d', '-s', name, '-n', name, 'exec sleep 120')
            tmux('set-option', '-w', '-t', name, '@agent_focus', '1')
        wait(lambda: '26' in screen()[0], 'all pins counted')
        assert any('b-agent' in line for line in screen()[1:]), screen()
        tmux('send-keys', '-t', sidebar, 'P')
        wait(lambda: 'Priority task' not in screen()[1], 'collapse pins')
        tmux('send-keys', '-t', sidebar, 'P')
        wait(lambda: 'Priority task' in screen()[1], 'restore pins')
        os.write(master, b'\x1b[<65;5;2M')
        wait(lambda: 'plain-shell' in screen()[1], 'scroll pins independently')
        click_pin_count()
        wait(lambda: any('pin-10' in line for line in screen()), 'open all pins from header')
        tmux('send-keys', '-t', sidebar, 'Escape')
        wait(lambda: 'plain-shell' in screen()[1], 'restore previous pin scroll')
        tmux('send-keys', '-t', sidebar, '0', 'End')
        wait(lambda: any('pin-23' in line for line in screen()), 'last pin in long menu')
        tmux('send-keys', '-t', sidebar, 'Enter')
        wait(lambda: tmux('list-clients', '-F', '#{session_name}') == 'pin-23', 'activate pin 26')
        print('PASS focus cards stay pinned, toggle in the sidebar, and focus the original task', flush=True)
    finally:
        os.close(master)
        os.close(slave)
        if client is not None:
            try:
                client.wait(timeout=5)
            except subprocess.TimeoutExpired:
                client.kill()
                client.wait(timeout=5)
        processes.close()
        subprocess.run(['tmux', '-S', socket, 'kill-server'], env=env,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
