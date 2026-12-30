#!/usr/bin/env python3
"""Exercise scoped switch lists through real small tmux clients and touch input."""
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
import signal
import socket as socket_module
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unicodedata

from daemon_fixture import running_daemon

repo = Path(__file__).resolve().parents[1]
core = str(Path(sys.argv[1]).resolve())
fixture = str(Path(core).parent / 'examples/codex')
with tempfile.TemporaryDirectory(prefix='wb-switcher-') as directory, ExitStack() as resources:
    root = Path(directory)
    socket = str(root / 'tmux.sock')
    env = dict(os.environ, TERM='xterm-256color', TMUX_AGENT_WORKBENCH_TMUX_SOCKET=socket,
               TMUX_AGENT_WORKBENCH_LANGUAGE='en', TMUX_AGENT_WORKBENCH_BIN=core,
               WORKBENCH_FIXTURE_SECONDS='600')
    for key in ('TMUX', 'TMUX_PANE', 'WORKBENCH_POPUP', 'WORKBENCH_SOURCE_PANE'):
        env.pop(key, None)
    for key in ('XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR'):
        env[key] = str(root / key)
    # Back and Sidebar actions use the installed shell helpers. Supply this
    # checkout's helpers so the fixture also works on an uninstalled machine.
    shim = root / 'bin'
    shim.mkdir()
    (shim / 'tmux-agent-workbench').symlink_to(repo / 'bin/tmux-agent-workbench-cli')
    # Real TTYs here belong to test clients, not desktop application windows.
    # Record any attempted OS activation without launching GUI apps in CI.
    desktop_calls = root / 'desktop-focus-calls'
    for name in ('osascript', 'open'):
        helper = shim / name
        helper.write_text('#!/bin/sh\nprintf "%s\\n" ' + shlex.quote(name) + ' >> ' +
                          shlex.quote(str(desktop_calls)) + '\nprintf "found\\n"\n')
        helper.chmod(0o755)
    env['PATH'] = str(shim) + ':' + str(repo / 'bin') + ':' + env['PATH']
    master, slave = pty.openpty()
    other_master, other_slave = pty.openpty()
    clients = []
    popups = []
    size = [40, 20]
    popup_size = [0, 0, False]
    painted = bytearray()
    runtime_directory = None

    def tmux(*args):
        return subprocess.check_output(['tmux', '-S', socket, *args], env=env, text=True).rstrip('\n')

    def drain(seconds=.1):
        end = time.monotonic() + seconds
        result = b''
        while time.monotonic() < end:
            if select.select([master], [], [], max(0, end - time.monotonic()))[0]:
                result += os.read(master, 65536)
            if select.select([other_master], [], [], 0)[0]:
                os.read(other_master, 65536)
        painted.extend(result)
        return result

    def wait(predicate, label, timeout=8):
        end = time.monotonic() + timeout
        while not predicate():
            if time.monotonic() >= end:
                raise AssertionError((label, screen_rows(),
                                      tmux('list-windows', '-a', '-F', '#{session_name} #{window_id} #{window_name}')))
            drain(.05)

    def shared_sidebar_snapshot():
        # The popup reads the core's paired sidebar snapshot, which can lag
        # behind tmux session creation.
        if runtime_directory is None:
            return {}
        server_key = hashlib.sha256(os.fsencode(os.path.realpath(socket))).hexdigest()[:16]
        request = {'protocol_version': 1, 'id': 'switcher-agents', 'method': 'snapshot.get',
                   'params': {'include_surface': True}}
        try:
            with socket_module.socket(socket_module.AF_UNIX) as conn:
                conn.settimeout(2)
                conn.connect(str(runtime_directory / f'daemon-{server_key}.sock'))
                conn.sendall(json.dumps(request).encode() + b'\n')
                response = json.loads(conn.makefile('rb').readline())
            result = response.get('result') or {}
            if not (result.get('_workbench_surface') or {}).get('sidebar'):
                return {}
            return result
        except (OSError, ValueError, KeyError):
            return {}

    def shared_agents_ready(expected):
        # Verify the paired frame contains all rows needed to overflow before
        # exercising wheel scrolling.
        result = shared_sidebar_snapshot()
        try:
            live = {agent['target']['session_name'] for agent in result.get('agents', []) if not agent['exited']}
            return expected <= live
        except KeyError:
            return False

    def shared_sessions_ready(expected):
        result = shared_sidebar_snapshot()
        try:
            return expected <= {session['session_name'] for session in result.get('sessions', [])}
        except KeyError:
            return False

    def text(needle):
        expected = needle.encode()
        output = b''
        end = time.monotonic() + 8
        while expected not in re.sub(rb'\x1b(?:\[[0-?]*[ -/]*[@-~]|[()][A-Z0-9]|[ -/]*[@-~])', b'', output):
            output += drain(.05)
            if time.monotonic() >= end:
                raise AssertionError(('missing switcher content', needle, output))
        return output

    def client_value(name, fmt):
        return dict(line.split('\t', 1) for line in tmux('list-clients', '-F', '#{client_name}\t' + fmt).splitlines())[name]

    def resize(width, height):
        size[:] = [width, height]
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', height, width, 0, 0))
        os.kill(clients[0].pid, signal.SIGWINCH)
        wait(lambda: client_value(client, '#{client_width} #{client_height}') == f'{width} {height}', 'client resize')
        drain(.15)

    def prepare_popup():
        painted.clear()
        width, height = size
        border = width >= 36 and height >= 12
        popup_size[:] = [min(96, max(32, width * 9 // 10)) if border else width,
                         min(40, max(12, height * 9 // 10)) if border else height, border]

    def screen_rows():
        # Observe the shared surface's actual card position and border.
        screen = {}
        x = y = 0
        tokens = re.findall(r'\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]|[^\x1b]',
                            painted.decode(errors='replace'))
        for token in tokens:
            if token.startswith('\x1b['):
                command, values = token[-1], token[2:-1]
                if any(char not in '0123456789;' for char in values):
                    continue
                numbers = [int(value or 0) for value in values.split(';')]
                amount = numbers[0] or 1
                if command in ('H', 'f'):
                    y, x = amount - 1, (numbers[1] or 1) - 1 if len(numbers) > 1 else 0
                elif command == 'G': x = amount - 1
                elif command == 'd': y = amount - 1
                elif command == 'C': x += amount
                elif command == 'D': x -= amount
                elif command == 'A': y -= amount
                elif command == 'B': y += amount
                elif command in ('J', 'K', 'X'):
                    mode = numbers[0]
                    for col, row in list(screen):
                        if command == 'J':
                            erase = mode == 2 or (mode == 0 and (row, col) >= (y, x)) or (mode == 1 and (row, col) <= (y, x))
                        elif command == 'K':
                            erase = row == y and (mode == 2 or (mode == 0 and col >= x) or (mode == 1 and col <= x))
                        else:
                            erase = row == y and x <= col < x + amount
                        if erase:
                            del screen[col, row]
            elif token.startswith('\x1b'):
                continue
            elif token == '\r': x = 0
            elif token == '\n': y += 1
            # Nerd Font and Powerline glyphs live in Unicode private-use
            # ranges, which Python does not classify as printable.
            elif (token.isprintable() or unicodedata.category(token) == 'Co') and not unicodedata.combining(token):
                screen[x, y] = token
                x += 2 if unicodedata.east_asian_width(token) in ('W', 'F') else 1
        return [''.join(screen.get((col, row), ' ') for col in range(size[0]))
                for row in range(size[1])]

    def content_rect():
        if size[0] < 36 or size[1] < 12:
            return 0, 0, size[0], size[1]
        # A PTY read may stop in the middle of a UTF-8 border redraw. Wait
        # briefly for the complete frame instead of rejecting a partial paint.
        deadline = time.monotonic() + .5
        while True:
            rows = screen_rows()
            for top, row in enumerate(rows):
                if '┌' not in row or '┐' not in row:
                    continue
                left, right = row.index('┌'), row.index('┐')
                for bottom in range(top + 1, len(rows)):
                    if rows[bottom][left] == '└' and rows[bottom][right] == '┘':
                        assert right - left + 1 == min(96, max(32, size[0] * 9 // 10)), rows
                        # The overlay covers the status line and uses the full client height.
                        assert bottom - top + 1 == min(40, max(12, size[1] * 9 // 10)), rows
                        return left + 1, top + 1, right - left - 1, bottom - top - 1
            if time.monotonic() >= deadline:
                break
            drain(.05)
        raise AssertionError(('missing Sidebar popup border', rows))

    def position(x, y):
        left, top, _, _ = content_rect()
        return x + left, y + top

    def press(x, y):
        x, y = position(x, y)
        os.write(master, f'\x1b[<0;{x};{y}M'.encode())

    def release(x, y):
        x, y = position(x, y)
        os.write(master, f'\x1b[<0;{x};{y}m'.encode())

    def tap(x, y):
        press(x, y)
        release(x, y)

    def footer(index):
        _, _, width, height = content_rect()
        if index in (1, 2):
            os.write(master, b'\x1b[5~' if index == 1 else b'\x1b[6~')
        else:
            tap(width // 2, height - (2 if height >= 10 else 1) if index == 0 else height)

    def wheel(down, count=1):
        x, y = position(10, 3)
        event = f'\x1b[<{65 if down else 64};{x};{y}M'.encode()
        for _ in range(count):
            os.write(master, event)
            drain(.05)

    def visible_rows():
        left, top, width, height = content_rect()
        return [row[left:left + width] for row in screen_rows()[top:top + height]]

    def row_text(row):
        # screen_rows keeps a blank continuation cell for wide glyphs so
        # pointer coordinates stay physical; text comparisons skip that cell.
        result, index = '', 0
        while index < len(row):
            character = row[index]
            result += character
            index += 2 if unicodedata.east_asian_width(character) in ('W', 'F') else 1
        return result

    def first_row():
        return 5 if content_rect()[3] >= 10 else 3 if content_rect()[3] >= 6 else 2

    def open_list(kind):
        drain()
        prepare_popup()
        popup = subprocess.Popen([core, 'switch', kind, '--pane', source, '--client', client], env=env,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        popups.append(popup)
        text('Switch ' + {'window': 'windows', 'session': 'sessions', 'agent': 'agents', 'pane': 'panes'}[kind])
        drain()
        return popup

    def search_list(query):
        # Start search as a key, then wait for the rendered query. Matching a
        # raw label can succeed on an old frame before filtering has happened.
        os.write(master, b'/')
        wait(lambda: row_text(visible_rows()[2]).strip() == '/', 'search mode did not open')
        os.write(master, query.encode())
        wait(lambda: row_text(visible_rows()[2]).strip() == '/ ' + query, 'search query did not render')

    def finish_popup(popup):
        # A window switch redraws both attached terminals. Keep their PTYs
        # flowing while tmux closes the popup; a blocking wait can fill the
        # smaller macOS output buffers and prevent that exit from completing.
        deadline = time.monotonic() + 5
        while popup.poll() is None:
            if time.monotonic() >= deadline:
                raise AssertionError(('popup did not finish', popup.args, screen_rows(),
                                      tmux('list-windows', '-a', '-F', '#{session_name} #{window_id} #{window_name}')))
            drain(.05)
        return popup.wait()

    def close(popup):
        os.write(master, b'\x1b')
        finish_popup(popup)
        assert popup.returncode == 0, popup.stderr.read()
        drain(.6)

    def reset():
        tmux('switch-client', '-c', client, '-t', 'source:0')
        tmux('select-pane', '-t', source)
        drain(.15)

    def focused(window=None, pane=None, session='source'):
        value = client_value(client, '#{session_name}\t#{window_id}\t#{pane_id}').split('\t')
        return value[0] == session and (window is None or value[1] == window) and (pane is None or value[2] == pane)

    try:
        for fd in (slave, other_slave):
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 20, 40, 0, 0))
        source = tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'source', '-n', 'window-zero',
                      '-x', '40', '-y', '20', '-P', '-F', '#{pane_id}', '/bin/sh')
        for key, value in (('mouse', 'on'), ('status', 'off'), ('default-shell', '/bin/sh'),
                           ('status-keys', 'emacs'), ('exit-empty', 'off'), ('exit-unattached', 'off')):
            tmux('set-option', '-g', key, value)
        tmux('set-option', '-sg', 'escape-time', '50')
        tmux('select-pane', '-t', source, '-T', 'pane-left')
        second = tmux('split-window', '-d', '-t', source, '-P', '-F', '#{pane_id}', '/bin/sh')
        tmux('select-pane', '-t', second, '-T', 'pane-right')
        hidden = tmux('split-window', '-d', '-t', source, '-P', '-F', '#{pane_id}', '/bin/sh')
        tmux('set-option', '-p', '-t', hidden, '@pane_role', 'sidebar')
        tmux('select-pane', '-t', hidden, '-T', 'hidden-sidebar')
        windows = [tmux('display-message', '-p', '-t', source, '#{window_id}')]
        agent_pane = None
        for index in range(1, 9):
            name = '中文任务：检查窗口和触屏交互' if index == 1 else f'window-{index}'
            window = tmux('new-window', '-d', '-t', 'source', '-n', name, '-P', '-F', '#{window_id}',
                          shlex.quote(fixture) if index == 1 else '/bin/sh')
            windows.append(window)
            if index == 1:
                agent_pane = tmux('display-message', '-p', '-t', window, '#{pane_id}')
        other = tmux('new-session', '-d', '-s', 'other', '-n', 'other-agent-window', '-P', '-F', '#{pane_id}', shlex.quote(fixture))
        resources.enter_context(running_daemon(core, env))
        runtime_report = subprocess.run([core, 'doctor'], env=env, capture_output=True,
                                        text=True, timeout=8, check=False)
        runtime_line = next((line for line in runtime_report.stdout.splitlines()
                             if line.startswith('ok: runtime path ')), None)
        assert runtime_line is not None, (runtime_report.returncode, runtime_report.stdout,
                                          runtime_report.stderr)
        runtime_directory = Path(runtime_line.split(' ', 3)[3])
        for fd in (slave, other_slave):
            clients.append(subprocess.Popen(['tmux', '-S', socket, 'attach-session', '-t', 'source'],
                                            env=env, stdin=fd, stdout=fd, stderr=fd))
        wait(lambda: len(tmux('list-clients', '-F', '#{client_name}').splitlines()) == 2, 'two clients attach')
        client = os.ttyname(slave)
        sibling = os.ttyname(other_slave)
        reset()
        for kind, query, target_window, target_pane, target_session in [
            ('window', '中文', windows[1], None, 'source'),
            ('pane', 'pane-right', None, second, 'source'),
            ('session', 'other', None, other, 'other'),
            ('agent', 'other-agent-window', None, other, 'other'),
        ]:
            print('Checking scoped search:', kind, query, flush=True)
            popup = open_list(kind)
            rows = visible_rows()
            assert rows[first_row() - 2].strip('─ ') == '' and '─' in rows[first_row() - 2], rows
            assert rows[-5].strip('─ ') == '' and '─' in rows[-5], rows
            search_list(query)
            wait(lambda: query in row_text(visible_rows()[first_row() - 1]), 'filtered target did not render')
            os.write(master, b'\r')
            finish_popup(popup)
            wait(lambda: focused(window=target_window, pane=target_pane, session=target_session),
                 'shared switcher lost its scope or callback target')
            assert client_value(sibling, '#{session_name}') == 'source'
            reset()
        print('PASS switch lists share custom navigation, search, identity guards and client isolation', flush=True)
        assert not desktop_calls.exists(), desktop_calls.read_text()
        print('PASS scoped switches stay in their client without desktop terminal activation', flush=True)
        close_pane = tmux('split-window', '-dPF', '#{pane_id}', '-t', source, '/bin/sh')
        tmux('select-pane', '-t', close_pane, '-T', 'close-fixture')
        for answer in (b'n', b'y'):
            popup = open_list('pane')
            wait(lambda: any('close-fixture' in row for row in visible_rows()), 'close target did not render')
            os.write(master, b'\x1b[B')
            os.write(master, b'D')
            text('Close pane')
            assert close_pane in tmux('list-panes', '-F', '#{pane_id}', '-t', source).splitlines()
            os.write(master, answer)
            finish_popup(popup)
            if answer == b'n':
                drain(.2)
                assert close_pane in tmux('list-panes', '-F', '#{pane_id}', '-t', source).splitlines()
            else:
                wait(lambda: close_pane not in tmux('list-panes', '-F', '#{pane_id}', '-t', source).splitlines(),
                     'confirmed close did not remove the selected Pane')
        assert focused(pane=source)
        print('PASS Shift+D confirms an exact Pane in the native switcher', flush=True)
        checking = root / 'opencode'
        checking.write_bytes(Path(fixture).read_bytes())
        checking.chmod(0o700)
        checking_pane = tmux('new-window', '-dPF', '#{pane_id}', '-t', 'source', str(checking))
        def check_target():
            snapshot = json.loads(subprocess.check_output([core, 'snapshot', '--observe', '--json'], env=env, text=True))
            return next((row for row in snapshot['agents'] if row['target']['pane_id'] == checking_pane), None)
        wait(lambda: check_target() is not None, 'the checking Agent was not detected')
        target = check_target()
        assert target['display_state'] == 'unknown', target
        key = tmux('display-message', '-p', '-t', checking_pane,
                   '#{pid}.#{start_time}.#{pane_id}.#{pane_pid}').replace('%', '')
        for answer in (b'n', b'y'):
            prepare_popup()
            popup = subprocess.Popen([core, 'close-target', '--confirm', '--client', client, '--pane', checking_pane,
                                      '--key', key, '--agent', target['instance_id']], env=env,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            popups.append(popup)
            wait(lambda: any('Close agent' in row for row in screen_rows()), 'missing Agent close confirmation')
            os.write(master, b'y')
            wait(lambda: any('Close anyway' in row for row in screen_rows()), 'missing second Agent close confirmation')
            assert tmux('display-message', '-p', '-t', checking_pane, '#{pane_id}') == checking_pane
            os.write(master, answer)
            finish_popup(popup)
            if answer == b'n':
                assert check_target()['instance_id'] == target['instance_id']
            else:
                wait(lambda: check_target() is None, 'confirmed Checking Agent remained active')
        print('PASS Checking allows Close Agent after a second native confirmation', flush=True)
        # All bounded navigation panels must receive backdrop clicks, including
        # overview Sidebar and every filtered list. A hover/scroll/drag outside
        # cancels a held action; only a complete outside tap dismisses.
        tmux('bind-key', '-n', 'MouseDown1Pane', 'set-option', '-g', '@backdrop-leaked', 'yes')
        for kind in ('window', 'session', 'agent', 'pane', 'sidebar'):
            if kind == 'sidebar':
                prepare_popup()
                popup = subprocess.Popen([core, 'sidebar', '--popup', '--pane', source, '--client', client],
                                         env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                popups.append(popup)
                text('󰚩')
                drain(.15)
            else:
                popup = open_list(kind)
            os.write(master, b'\x1b[<35;1;1M\x1b[<65;1;1M')
            drain(.1)
            assert popup.poll() is None, (kind, 'outside hover/wheel dismissed')
            press(10, 5)
            os.write(master, b'\x1b[<32;1;1M\x1b[<0;1;1m')
            drain(.1)
            assert popup.poll() is None and focused(window=windows[0]), (kind, 'outside drag activated or closed')
            os.write(master, b'\x1b[<0;1;1M')
            drain(.1)
            assert popup.poll() is None, (kind, 'closed before release')
            os.write(master, b'\x1b[<0;1;1m')
            finish_popup(popup)
            assert popup.returncode == 0 and focused(window=windows[0]), (kind, popup.stderr.read())
            assert tmux('show-option', '-gqv', '@backdrop-leaked') == '', kind
            drain(.15)
        tmux('unbind-key', '-n', 'MouseDown1Pane')
        print('PASS Sidebar and every filtered list dismiss on outside release without click-through', flush=True)
        # Compatibility pick entrypoints use the same searchable touch menu,
        # with the invoking client retained for the eventual focus operation.
        for kind in ('session', 'agent'):
            drain()
            popup = subprocess.Popen([core, 'pick', kind],
                                     env=dict(env, WORKBENCH_SOURCE_PANE=source, WORKBENCH_TARGET_CLIENT=client),
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            popups.append(popup)
            text('Switch ' + ('sessions' if kind == 'session' else 'agents'))
            os.write(master, b'other')
            wait(lambda: any('/ other' in row for row in screen_rows()), 'picker query did not render')
            os.write(master, b'\r')
            finish_popup(popup)
            assert popup.returncode == 0, popup.stderr.read()
            wait(lambda: focused(session='other', pane=other), 'compatibility picker lost the target client')
            assert client_value(sibling, '#{session_name}') == 'source'
            reset()
        print('PASS public Session/Agent pickers share custom menu search, exact focus and client isolation', flush=True)
        # Both lines of a Sidebar entry must activate the same window, and
        # press-and-hold must not activate before release.
        for part in (0, 1):
            popup = open_list('window')
            y = first_row() + 2 + part
            press(10, y)
            drain(.35)
            assert focused(window=windows[0]), 'press activated before release'
            release(10, y)
            finish_popup(popup)
            assert popup.returncode == 0, popup.stderr.read()
            wait(lambda: focused(window=windows[1]), 'card line did not select current-session window')
            reset()
        print('PASS both Sidebar entry rows select on release inside the bordered modal', flush=True)
        tmux('set-option', '-g', 'status', 'on')
        popup = open_list('window')
        tap(10, first_row() + 2)
        finish_popup(popup)
        wait(lambda: focused(window=windows[1]), 'status bar changed the popup hit target')
        reset()
        tmux('set-option', '-g', 'status', 'off')
        print('PASS bordered navigation keeps the correct target with the status bar visible', flush=True)
        popup = open_list('window')
        wheel(True, 6)
        wait(lambda: 'window-zero' not in visible_rows()[first_row() - 1], 'wheel did not scroll the window list')
        before_refresh = visible_rows()[first_row() - 1]
        drain(1.4)
        assert visible_rows()[first_row() - 1] == before_refresh, 'refresh reset the wheel position'
        assert focused(window=windows[0]) and popup.poll() is None, 'wheel activated a target'
        wheel(False, 8)
        wait(lambda: 'window-zero' in visible_rows()[first_row() - 1], 'wheel up did not stop at the beginning')
        wheel(True)
        drain(.2)
        tap(10, first_row() + 2)
        finish_popup(popup)
        wait(lambda: focused(window=windows[1]), 'click after wheel scrolling chose the wrong window')
        reset()
        print('PASS shared wheel scrolling preserves position through refresh and keeps subsequent clicks accurate', flush=True)
        popup = open_list('window')
        footer(2)
        drain(.15)
        footer(2)
        # tmux can redraw only the numeric suffixes of the window names.
        wait(lambda: any('window-8' in row for row in visible_rows()), 'could not page to the last window')
        footer(1)
        drain(.15)
        footer(1)
        wait(lambda: any('window-zero' in row for row in visible_rows()), 'could not page to the first window')
        search_list('window-8')
        wait(lambda: 'window-8' in visible_rows()[first_row() - 1], 'window search result did not render')
        os.write(master, b'\r')
        finish_popup(popup)
        wait(lambda: focused(window=windows[8]), 'search result did not select last window')
        reset()
        print('PASS touch paging and search reach windows absent from the status bar', flush=True)
        popup = open_list('window')
        press(10, first_row() + 3)
        x, y = position(10, first_row())
        os.write(master, f'\x1b[<32;{x};{y}M'.encode())
        release(10, first_row())
        drain(.2)
        assert focused(window=windows[0]) and popup.poll() is None, 'swipe also activated a card'
        close(popup)
        popup = open_list('pane')
        output = drain(.2)
        search_list('hidden-sidebar')
        wait(lambda: any('No matching results' in row for row in visible_rows()), 'hidden Sidebar matched the pane query')
        os.write(master, b'\x15')
        wait(lambda: any('pane-right' in row for row in visible_rows()), 'cleared pane query did not restore its targets')
        tap(10, first_row() + 3)
        finish_popup(popup)
        wait(lambda: focused(pane=second), 'pane card did not focus the pane')
        reset()
        popup = open_list('session')
        tap(10, 5)
        finish_popup(popup)
        wait(lambda: focused(pane=other, session='other'), 'session card did not restore its active target')
        assert client_value(sibling, '#{session_name}') == 'source'
        reset()
        popup = open_list('agent')
        tap(10, 5)
        finish_popup(popup)
        wait(lambda: focused(pane=other, session='other'), 'Agent list did not focus the actual Agent')
        assert client_value(sibling, '#{session_name}') == 'source'
        reset()
        print('PASS independent session, Agent and pane views, Sidebar exclusion and client isolation', flush=True)
        popup = open_list('window')
        press(10, first_row() + 2)
        tmux('kill-window', '-t', windows[1])
        drain(1.5)
        release(10, first_row() + 2)
        drain(.2)
        assert focused(window=windows[0]) and popup.poll() is None, 'refresh retargeted a held touch'
        close(popup)
        for width, height in ((63, 31), (160, 50)):
            resize(width, height)
            popup = open_list('window')
            _, _, inner_width, inner_height = content_rect()
            assert inner_width + 2 < width and inner_height + 2 < height
            tap(10, first_row() + 2)
            finish_popup(popup)
            wait(lambda: focused(window=windows[2]), 'bounded Sidebar popup click missed its target')
            reset()
        print('PASS phone and desktop popups leave terminal context visible and share accurate hit regions', flush=True)
        for width, height in ((32, 12), (24, 8)):
            resize(width, height)
            popup = open_list('window')
            footer(2)
            drain(.2)
            tap(10, first_row())
            finish_popup(popup)
            target = windows[2]
            wait(lambda: focused(window=target), 'small viewport card was not usable')
            reset()
        resize(40, 20)
        popup = open_list('window')
        search_list('window-8')
        wait(lambda: 'window-8' in visible_rows()[first_row() - 1], 'window search result did not render before resize')
        resize(24, 8)
        tap(10, first_row())
        finish_popup(popup)
        wait(lambda: focused(window=windows[8]), 'keyboard-sized resize lost the selected search result')
        reset()
        resize(40, 20)
        print('PASS disappearing targets and 32/24-column viewports never misroute a touch', flush=True)
        popup = open_list('window')
        footer(0)
        finish_popup(popup)
        wait(lambda: 'Session' in '\n'.join(screen_rows()) and 'Switch windows' not in '\n'.join(screen_rows()),
             'Switch menu did not return after Back')
        os.write(master, b'w')
        text('Switch windows')
        footer(3)
        drain(.6)
        assert focused(window=windows[0])
        assert tmux('display-message', '-p', '-t', source, '#{pane_in_mode}') == '0'
        print('PASS Switch submenu reopens its touch list and Close returns to Sidebar', flush=True)
        # Populate enough Agent groups to overflow the now-independent Agents view.
        for index in range(6):
            tmux('new-session', '-d', '-s', f'zz-agent-{index}', '-n', f'work-{index}', shlex.quote(fixture))
        wait(lambda: shared_agents_ready({f'zz-agent-{index}' for index in range(6)}),
             'new Agent groups were not published to the shared sidebar', timeout=12)
        drain(1.5)
        # A lower current Agent must not open the overview halfway through its
        # groups. The compact icon-only view/sort header stays usable after scrolling.
        prepare_popup()
        lower_pane = tmux('display-message', '-p', '-t', windows[8], '#{pane_id}')
        sidebar = subprocess.Popen([core, 'sidebar', '--popup', '--pane', lower_pane, '--client', client],
                                   env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        popups.append(sidebar)
        text('󰚩')
        wait(lambda: '󰚩' in visible_rows()[0] and '' in visible_rows()[0]
             and '' in visible_rows()[0] and visible_rows()[2].strip() == 'Other Agents',
             'Sidebar hid its status bar or first Agent folder')
        for _ in range(2):
            wheel(True, 12)
            wait(lambda: visible_rows()[2].strip() != 'Other Agents', 'first Agent folder did not scroll away')
            wheel(False, 50)
            wait(lambda: visible_rows()[2].strip() == 'Other Agents', 'wheel could not restore the first Agent folder heading')
            drain(1.4)
            assert visible_rows()[2].strip() == 'Other Agents', 'snapshot refresh hid the restored first group'
        assert '󰚩' in visible_rows()[0] and '' in visible_rows()[0], visible_rows()
        assert visible_rows()[1].strip('─ ') == '' and '─' in visible_rows()[1], visible_rows()
        assert visible_rows()[-2].strip('─ ') == '' and '─' in visible_rows()[-2], visible_rows()
        tap(visible_rows()[0].index('') + 1, 1)
        text('By Priority')
        y, row = next((i, row) for i, row in enumerate(visible_rows(), 1) if 'By Priority' in row)
        tap(row.index('By Priority') + 1, y)
        text('')
        assert '󰚩' in visible_rows()[0] and '' in visible_rows()[0], visible_rows()
        tap(visible_rows()[0].index('') + 1, 1)
        text('By Tag')
        y, row = next((i, row) for i, row in enumerate(visible_rows(), 1) if 'By Tag' in row)
        tap(row.index('By Tag') + 1, y)
        text('')
        wait(lambda: visible_rows()[2].strip() == 'Other Agents', 'grouped sort did not restore the first group')
        os.write(master, b'\x1b')
        finish_popup(sidebar)
        drain(.7)
        assert focused(window=windows[0]), 'opening the overview changed its source window'
        print('PASS overview pins its Agents/sort header and restores the first group after repeated wheel round trips', flush=True)
        for index in range(6):
            tmux('kill-session', '-t', f'zz-agent-{index}')
        # A shared pane ID must still list and focus windows in this client's
        # Session rather than whichever Session tmux finds first.
        tmux('new-session', '-d', '-s', 'linked', '-n', 'linked-only', '/bin/sh')
        tmux('link-window', '-s', 'source:0', '-t', 'linked:5')
        tmux('switch-client', '-c', client, '-t', 'linked:0')
        popup = open_list('window')
        search_list('window-8')
        wait(lambda: any('No matching results' in row for row in visible_rows()), 'linked window query escaped its session')
        os.write(master, b'\x15')
        wait(lambda: any('linked-only' in row for row in visible_rows()), 'cleared linked query did not restore its target')
        tap(10, first_row() + 3)
        finish_popup(popup)
        wait(lambda: focused(window=windows[0], session='linked'), 'linked window chose another Session')
        assert client_value(sibling, '#{session_name}') == 'source'
        reset()
        tmux('kill-session', '-t', 'linked')
        print('PASS linked windows preserve the invoking Session and client', flush=True)
        tmux('respawn-pane', '-k', '-t', other, '/bin/sh')
        popup = open_list('agent')
        wait(lambda: any('No running agents' in row for row in visible_rows()), 'empty Agent state did not render')
        tap(10, first_row())
        assert popup.poll() is None and focused(window=windows[0])
        close(popup)
        print('PASS an empty Agent view stays usable and never turns a blank row into a target', flush=True)
        # The overview Sidebar uses the same wheel/drag controller as filtered
        # views, including when the pointer is over the pinned action bar.
        for index in range(8):
            tmux('new-session', '-d', '-s', f'wheel-{index}', '/bin/sh')
        wait(lambda: shared_sessions_ready({f'wheel-{index}' for index in range(8)}),
             'new sessions were not published to the shared sidebar', timeout=12)
        prepare_popup()
        sidebar = subprocess.Popen([core, 'sidebar', '--popup', '--pane', source, '--client', client],
                                   env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        popups.append(sidebar)
        text('󰚩')
        tap(2, 1)
        views = ('Agents', 'Tasks', 'Sessions')
        wait(lambda: all(label in visible_rows()[row] for row, label in enumerate(views, start=1)),
             'Sidebar view menu did not open')
        tap(3, 4)
        wait(lambda: '' in visible_rows()[0] and any('other' in row for row in visible_rows()),
             'Sidebar session view not ready')
        wheel(True, 20)
        wait(lambda: any('wheel-7' in row for row in visible_rows()), 'Sidebar wheel did not reach the last session')
        after_scroll = visible_rows()[1:-1]
        drain(1.4)
        assert visible_rows()[1:-1] == after_scroll, 'Sidebar refresh pulled the wheel back to its selection'
        assert focused(window=windows[0]), 'Sidebar wheel changed the client target'
        wheel(False, 20)
        wait(lambda: any('other' in row for row in visible_rows()[1:]),
             'Sidebar wheel did not restore the first session')
        assert not any('wheel-7' in row for row in visible_rows()), 'Sidebar wheel could not return to the start'
        for _ in range(12):
            if any('wheel-0' in row for row in visible_rows()):
                break
            wheel(True)
            drain(.1)
        assert any('wheel-0' in row for row in visible_rows()), 'Sidebar could not browse to a session row'
        row = next(index + 1 for index, value in enumerate(visible_rows()) if 'wheel-0' in value)
        press(10, row)
        drain(.2)
        assert focused(window=windows[0]), 'Sidebar activated before release'
        wheel(True)
        release(10, row)
        drain(.2)
        assert sidebar.poll() is None and focused(window=windows[0]), 'wheeling while held also activated the Sidebar row'
        # Session pins are directly touchable even in the bounded popup.
        for _ in range(20):
            if any('wheel-0' in value for value in visible_rows()):
                break
            wheel(False)
            drain(.05)
        row = next(index + 1 for index, value in enumerate(visible_rows()) if 'wheel-0' in value)
        tap(content_rect()[2] - 1, row)
        wait(lambda: tmux('show-option', '-qv', '-t', 'wheel-0', '@workbench_session_focus') == '1',
             'touching the Session pin did not pin the session')
        wait(lambda: ' 1' in visible_rows()[0], 'session pin count did not update')
        assert sidebar.poll() is None and focused(window=windows[0]), 'pin touch also switched sessions'
        wait(lambda: 'wheel-0' in visible_rows()[1], 'pinned Session card did not appear')
        tap(10, 2)
        drain(.2)
        assert sidebar.poll() is None and focused(window=windows[0]), 'selecting a Session closed the popup'
        tap(10, 3)
        finish_popup(sidebar)
        action_log = Path(env['XDG_STATE_HOME']) / 'tmux-agent-workbench' / 'popup-actions.log'
        assert sidebar.returncode == 0, (
            sidebar.stderr.read(), action_log.read_text() if action_log.exists() else '')
        wait(lambda: focused(session='wheel-0'), 'click on the selected Session did not activate it')
        assert client_value(sibling, '#{session_name}') == 'source'
        (Path(env['XDG_STATE_HOME']) / 'tmux-agent-workbench' / 'sidebar-view').unlink(missing_ok=True)
        print('PASS overview Sidebar shares wheel limits, refresh stability and release cancellation with filtered lists', flush=True)
    finally:
        resources.close()
        subprocess.run(['tmux', '-S', socket, 'kill-server'], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for process in popups + clients:
            if process.poll() is None:
                process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=3)
        for fd in (master, slave, other_master, other_slave):
            os.close(fd)
