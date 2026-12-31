#!/usr/bin/env python3
"""Exercise all Sidebar views through an attached tmux client."""
from contextlib import ExitStack
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import shlex
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unicodedata
import uuid

from daemon_fixture import running_daemon
from terminal_screen import screen_rows

core = str(Path(sys.argv[1]).resolve())
repo = Path(__file__).resolve().parents[1]
fixture = str(repo / 'target/debug/examples/codex')
language = sys.argv[2] if len(sys.argv) > 2 else 'en'
# Keep the pinned count visible alongside the Agent toolbar.
# Narrow header fallbacks and touch geometry are covered by sidebar-mouse.py.
sidebar_columns = os.environ.get('WORKBENCH_TEST_SIDEBAR_WIDTH', '54')
board_icon, filter_icon = '󱂬', ''
agents, tasks, sessions, pinned_sessions, unpin = (
    ('智能体', '任务', '会话', '置顶的会话', '取消置顶会话') if language == 'zh' else
    ('Agents', 'Tasks', 'Sessions', 'Pinned sessions', 'Unpin session'))

with tempfile.TemporaryDirectory(prefix='wb-sidebar-views-') as root, ExitStack() as processes:
    socket = root + '/tmux.sock'
    env = dict(os.environ, TERM='xterm-256color', TMUX_AGENT_WORKBENCH_TMUX_SOCKET=socket,
               TMUX_AGENT_WORKBENCH_LANGUAGE=language, WORKBENCH_FIXTURE_SECONDS='120',
               PATH=str(repo / 'bin') + os.pathsep + os.environ['PATH'])
    for key in ('TMUX', 'TMUX_PANE', 'WORKBENCH_SOURCE_PANE', 'WORKBENCH_POPUP', 'NO_COLOR'):
        env.pop(key, None)
    for key in ('XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'XDG_DATA_HOME'):
        env[key] = root + '/' + key
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 160, 0, 0))
    client = None
    sidebar = None

    def tmux(*args):
        return subprocess.check_output(['tmux', '-S', socket, *args], env=env, text=True).rstrip('\n')

    def drain(seconds=.05):
        data = b''
        until = time.monotonic() + seconds
        while time.monotonic() < until:
            if select.select([master], [], [], max(0, until - time.monotonic()))[0]:
                data += os.read(master, 65536)
        return data

    def screen():
        lines = tmux('capture-pane', '-p', '-t', sidebar).splitlines()
        return lines if lines else ['']

    def showing_view(label, icon):
        header = screen()[0]
        return label in header or icon in header

    def showing_pin_count(count):
        header = screen()[0]
        return f' {count}' in header or f'{count}' in header

    def click(column, row):
        os.write(master, f'\x1b[<0;{column};{row}M\x1b[<0;{column};{row}m'.encode())

    def column_of(line, label):
        before = line[:line.index(label)]
        return 1 + sum(2 if unicodedata.east_asian_width(ch) in ('W', 'F') else 1
                       for ch in before)

    def open_header_board(sort_icon, *labels):
        header = screen()[0]
        controls = header[header.index(sort_icon):].replace(' ', '')
        if '' in header:
            assert controls.startswith(f'{sort_icon}{board_icon}+'), header
        else:
            assert controls.startswith(f'{sort_icon}{board_icon}'), header
        drain(.1)
        click(column_of(header, board_icon), 1)
        expect_output('Kanban', 'WB_BACKDROP', *labels)
        tmux('bind-key', '-n', 'MouseDown1Pane', 'set-option', '-g', '@kanban-click-leaked', 'yes')
        click(160, 24)
        expect_output('WB_BACKDROP')
        assert tmux('show-option', '-gqv', '@kanban-click-leaked') == ''
        tmux('unbind-key', '-n', 'MouseDown1Pane')
        drain(.5)

    def exercise_agent_sort():
        for current, target in (('', ''), ('', '')):
            click(column_of(screen()[0], current), 1)
            if '' in screen()[0]:
                wait(lambda: ('排序' if language == 'zh' else 'Sort') in screen()[1], 'sort popover')
                click(4, 4 if target == '' else 3)
            wait(lambda: target in screen()[0], 'sort control changes the grouping')

    def click_view(index):
        click(2, 1)
        options = (agents, tasks, sessions)
        wait(lambda: all(label in screen()[i + 1] for i, label in enumerate(options)),
             'dropdown renders its three options')
        click(3, index + 2)

    def expect_output(*labels):
        output = b''
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            output += drain()
            rows = screen_rows(output, 160, 24)
            if all(any(label in row for row in rows) for label in labels):
                return rows
        raise AssertionError((labels, rows))

    def wait(predicate, label):
        deadline = time.monotonic() + 12
        while not predicate():
            if time.monotonic() >= deadline:
                state = Path(env['XDG_STATE_HOME']) / 'tmux-agent-workbench'
                panes = tmux('list-panes', '-a', '-F', '#{session_name}:#{pane_id}')
                sidebar_rows = screen() if f'z-source:{sidebar}' in panes.splitlines() else []
                logs = {name: (state / name).read_text() for name in ('sidebar.log', 'popup-actions.log')
                        if (state / name).exists()}
                raise AssertionError((label, sidebar_rows, panes, logs))
            drain()

    def return_to_source():
        tmux('switch-client', '-c', client_name, '-t', 'z-source')
        tmux('select-pane', '-t', sidebar)
        wait(lambda: tmux('display-message', '-p', '-t', sidebar, '#{pane_width}') == sidebar_columns,
             'sidebar width after returning to source')
        drain(.2)

    try:
        tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'a-target', '-n', 'Priority task',
             '-x', '160', '-y', '24', shlex.quote(fixture))
        for option in ('mouse', 'focus-events'):
            tmux('set-option', '-g', option, 'on')
        tmux('set-option', '-g', 'status', 'off')
        # Layout maintenance otherwise restores the default width (26) when a
        # client returns, invalidating coordinates read from a 36-column pane.
        tmux('set-option', '-g', '@sidebar_width', sidebar_columns)
        tmux('new-session', '-d', '-s', 'b-shell', '-n', 'other task',
             '-x', '160', '-y', '24', 'exec sleep 120')
        tmux('new-session', '-d', '-s', 'z-source', '-n', 'source',
             '-x', '160', '-y', '24', r"printf '\033[23;11HWB_BACKDROP'; exec sleep 120")
        a_window = tmux('display-message', '-p', '-t', 'a-target', '#{window_id}')
        b_pane = tmux('display-message', '-p', '-t', 'b-shell', '#{pane_id}')
        b_id = tmux('display-message', '-p', '-t', 'b-shell', '#{session_id}')
        main = tmux('display-message', '-p', '-t', 'z-source', '#{pane_id}')
        tmux('set-option', '-w', '-t', a_window, '@agent_focus', '1')
        processes.enter_context(running_daemon(core, env))
        sidebar = tmux('split-window', '-b', '-h', '-l', sidebar_columns, '-t', 'z-source',
                       '-P', '-F', '#{pane_id}', shlex.quote(core) + ' sidebar')
        tmux('set-option', '-p', '-t', sidebar, '@pane_role', 'sidebar')
        tmux('select-pane', '-t', main)
        client = subprocess.Popen(['tmux', '-S', socket, 'attach-session', '-t', 'z-source'], env=env,
                                  stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        wait(lambda: tmux('display-message', '-p', '-t', sidebar, '#{pane_width}') == sidebar_columns,
             'configured sidebar width')
        wait(lambda: showing_view(agents, '󰚩') and showing_pin_count(1)
             and 'Priority task' in screen()[1], 'initial Agent view and its pinned task')
        assert not any('b-shell' in line for line in screen()), screen()
        client_name = tmux('list-clients', '-F', '#{client_name}').splitlines()[0]
        if language == 'en' and sidebar_columns == '54':
            # Both sidebars stay unfocused. Only the window coming to the
            # foreground should reload the latest disclosure preferences.
            window = tmux('display-message', '-p', '-t', main, '#{window_id}')
            second = tmux('new-window', '-d', '-t', 'z-source', '-n', 'Group witness',
                          '-P', '-F', '#{pane_id}', shlex.quote(fixture))
            other_window = tmux('display-message', '-p', '-t', second, '#{window_id}')
            other = tmux('split-window', '-d', '-b', '-h', '-l', sidebar_columns, '-t', second,
                         '-P', '-F', '#{pane_id}', shlex.quote(core) + ' sidebar')
            tmux('set-option', '-p', '-t', other, '@pane_role', 'sidebar')
            tmux('select-pane', '-t', main)
            tmux('set-option', '-g', 'focus-events', 'off')
            tmux('set-hook', '-g', 'session-window-changed[920]',
                 f"""run-shell -b '{repo}/bin/workbench-responsive-maintain "{core}" "#{{client_name}}"'""")

            def pinned(pane):
                return 'Priority task' in tmux('capture-pane', '-pt', pane)

            def switch_to(target, pane, expected):
                tmux('bind-key', '-n', 'F6', 'select-window', '-t', target)
                start = time.monotonic()
                os.write(master, b'\x1b[17~')
                while time.monotonic() - start < 1.0:
                    if pinned(pane) == expected and tmux('list-clients', '-F', '#{window_id}') == target:
                        print('PASS foreground reload', target, round((time.monotonic() - start) * 1000), 'ms', flush=True)
                        return
                    drain(.005)
                raise AssertionError((target, tmux('list-clients', '-F', '#{window_id}'), tmux('capture-pane', '-pt', pane)))

            def expanded(pane):
                return 'Group witness' in tmux('capture-pane', '-pt', pane)

            wait(lambda: pinned(other) and expanded(other) and expanded(sidebar), 'second sidebar ready')
            row = next(i for i, line in enumerate(screen()) if '▾ z-source' in line)
            click(3, row + 1)
            wait(lambda: not expanded(sidebar), 'folder header responds on the first click')
            tmux('send-keys', '-t', sidebar, 'Right')
            wait(lambda: expanded(sidebar), 'keyboard opens a selected folder')
            click(int(sidebar_columns) - 1, row + 1)
            wait(lambda: any('Expand only this folder' in line for line in screen()), 'folder actions')
            tmux('send-keys', '-t', sidebar, 'Escape')
            wait(lambda: pinned(sidebar), 'closing the menu restores the pins')
            tmux('send-keys', '-t', sidebar, 'P')
            wait(lambda: not pinned(sidebar), 'collapse pins in foreground')
            drain(1.2)
            assert pinned(other), 'inactive window was updated in the background'
            switch_to(other_window, other, False)
            tmux('send-keys', '-t', other, 'g', 'End', 'Enter', 'Escape')
            wait(lambda: not expanded(other), 'fold group on second sidebar')
            tmux('send-keys', '-t', other, 'P')
            wait(lambda: pinned(other), 'expand pins in second window')
            assert not pinned(sidebar) and expanded(sidebar)
            switch_to(window, sidebar, True)
            assert not expanded(sidebar), 'group and pin changes must arrive in one frame'
            tmux('send-keys', '-t', sidebar, 'g', 'End', 'Enter', 'Escape')
            wait(lambda: expanded(sidebar), 'expand group after returning')
            tmux('unbind-key', '-n', 'F6')
            tmux('set-hook', '-gu', 'session-window-changed[920]')
            tmux('set-option', '-g', 'focus-events', 'on')
            tmux('kill-window', '-t', other_window)
        if language == 'zh' and sidebar_columns == '48':
            # A second, narrower window must not constrain a drag in this one.
            tmux('new-session', '-d', '-s', 'narrow', '-x', '109', '-y', '24', 'exec sleep 120')
            other = tmux('split-window', '-b', '-h', '-l', '22', '-t', 'narrow',
                         '-P', '-F', '#{pane_id}', 'exec sleep 120')
            tmux('set-option', '-p', '-t', other, '@pane_role', 'sidebar')
            tmux('bind-key', '-T', 'root', 'MouseDragEnd1Border', 'run-shell', '-b',
                 shlex.quote(core) + ' sidebar-control remember "#{?mouse_pane,#{mouse_pane},#{pane_id}}"')
            for start, end in [(49, 57), (57, 49)]:
                os.write(master, f'\x1b[<0;{start};7M\x1b[<32;{start};7M'.encode())
                drain(.1)
                os.write(master, f'\x1b[<32;{end};7M\x1b[<0;{end};7m'.encode())
                wait(lambda: tmux('show-option', '-gqv', '@sidebar_width') == str(end - 1),
                     'drag saves preferred width')
                wait(lambda: tmux('display-message', '-p', '-t', other, '#{pane_width}') == '28',
                     'narrow window reserves main pane width')
            tmux('kill-session', '-t', 'narrow')
            print('PASS: border drag respects independent window sizes', flush=True)
        assert ' / ' not in screen()[1]
        click(column_of(screen()[0], ''), 1)
        wait(lambda: '▏' in screen()[1], 'mouse focuses Agent search')
        tmux('send-keys', '-t', sidebar, '-l', 'pRiOrItY')
        wait(lambda: 'pRiOrItY' in screen()[1] and 'Priority task' in screen()[2], 'search matches pin')
        tmux('send-keys', '-t', sidebar, 'x', 'Enter')
        wait(lambda: not any('Priority task' in line or 'pRiOrItY' in line for line in screen()), 'hide search and filter unmatched pin')
        tmux('send-keys', '-t', sidebar, '/')
        wait(lambda: 'pRiOrItYx' in screen()[1], 'reopen search with saved query')
        click(column_of(screen()[1], '×'), 2)
        wait(lambda: 'Priority task' in screen()[1], 'closing search restores pin')
        open_header_board('', '(0)')
        exercise_agent_sort()
        for icon, label in [('', '反选标签' if language == 'zh' else 'Invert tags'),
                            ('', '全部收起' if language == 'zh' else 'Collapse all'),
                            ('', '通知' if language == 'zh' else ('Alerts' if int(sidebar_columns) < 27 else 'Notifications'))]:
            click(column_of(screen()[0], icon), 1)
            wait(lambda: any(label in row for row in screen()), 'switch Agent popover to ' + label)
        click(column_of(screen()[1], '×'), 2)
        wait(lambda: 'Priority task' in screen()[1], 'close notifications')
        click(column_of(screen()[0], ''), 1)
        wait(lambda: '×' in screen()[1], 'reopen notifications')
        click(column_of(screen()[0], ''), 1)
        wait(lambda: 'Priority task' in screen()[1], 'repeated trigger closes menu')
        tmux('send-keys', '-t', sidebar, '/')
        wait(lambda: '×' in screen()[1], 'open search from keyboard')
        tmux('send-keys', '-t', sidebar, 'Escape')
        wait(lambda: 'Priority task' in screen()[1], 'escape restores first pin')

        tmux('send-keys', '-t', sidebar, 'f')
        wait(lambda: ('显示全部' if language == 'zh' else 'Show all') in screen()[1], 'keyboard opens filters')
        tmux('send-keys', '-t', sidebar, 'Space', 'Escape')
        wait(lambda: not any('Priority task' in line for line in screen()), 'only show blocked agents')
        tmux('send-keys', '-t', sidebar, '!')
        wait(lambda: 'Priority task' in screen()[1], 'reset filters restores pin')
        if language == 'en' and sidebar_columns == '54':
            # The plus opens the creation menu. Dismiss it without creating a session.
            drain(.15)
            click(column_of(screen()[0], '+'), 1)
            expect_output('Create', 'New session with Agent')
            os.write(master, b'\x1b')
            drain(.5)
            for label in ['Collapse all', 'Expand all']:
                click(column_of(screen()[0], ''), 1)
                wait(lambda: any(label in line for line in screen()), 'group action ' + label)
                index = next(i for i, line in enumerate(screen()) if label in line)
                click(4, index + 1)
                wait(lambda: 'Priority task' in screen()[1], 'group menu closes')
            click(column_of(screen()[0], filter_icon), 1)
            wait(lambda: any('a-target' in line for line in screen()), 'tag available')
            index = next(i for i, line in enumerate(screen()) if 'a-target' in line)
            click(4, index + 1)
            wait(lambda: '✓' in screen()[index], 'tag selected')
            invert = next(i for i, line in enumerate(screen()) if 'Invert tags' in line)
            click(4, invert + 1)
            wait(lambda: '✓' not in screen()[index], 'tag selection inverted')
            tmux('send-keys', '-t', sidebar, 'Escape')
            wait(lambda: 'Priority task' in screen()[1], 'filters closed')
            print('PASS: create, expand/collapse and tag inversion', flush=True)
        if language == 'en' and sidebar_columns == '54':
            pane = tmux('display-message', '-p', '-t', 'a-target', '#{pane_id}')

            def fixture_agent():
                data = json.loads(subprocess.check_output([core, 'snapshot', '--json'], env=env, text=True))
                return next(a for a in data['agents'] if a['target']['pane_id'] == pane)

            data = json.dumps({'session_id': str(uuid.uuid4()), 'agent_pid': fixture_agent()['process']['pid']})
            for event in ['SessionStart', 'UserPromptSubmit', 'Stop']:
                subprocess.check_output([core, 'hook', 'ingest', 'codex', event], env=env, text=True, input=data)
                if event == 'UserPromptSubmit':
                    wait(lambda: fixture_agent()['display_state'] == 'working', 'start fixture turn')
            wait(lambda: fixture_agent()['display_state'] == 'done', 'fixture turn completed')
            click(column_of(screen()[0], ''), 1)
            wait(lambda: any('done' in line for line in screen()[2:]), 'notification appears while open')
            click(4, 2)
            drain(.2)
            assert not fixture_agent()['attention']['seen']
            click(column_of(screen()[1], '×'), 2)
            wait(lambda: 'Clear all' not in screen()[1], 'close without acknowledgement')
            assert not fixture_agent()['attention']['seen']
            click(column_of(screen()[0], ''), 1)
            wait(lambda: 'Clear all' in screen()[1], 'clear action available')
            click(column_of(screen()[1], 'Clear all'), 2)
            wait(lambda: fixture_agent()['attention']['seen'], 'notification acknowledged')
            wait(lambda: 'Clear all' not in screen()[1], 'clear closes panel')
            click(column_of(screen()[0], ''), 1)
            wait(lambda: 'Clear all' in screen()[1], 'reopen immediately')
            assert 'No notifications' in screen()[2], screen()
            tmux('send-keys', '-t', sidebar, 'Escape')
            wait(lambda: 'Clear all' not in screen()[1], 'close notification panel')
            print('PASS: notification arrival, close, clear and immediate reopen', flush=True)
        if language == 'en' and sidebar_columns == '26':
            drain(.1)
            tmux('send-keys', '-t', sidebar, 'K')
            expect_output('Kanban', 'Backlog (0)')
            tmux('display-popup', '-C', '-c', client_name)
            tmux('select-pane', '-t', main)
            drain(.5)
        click_view(2)
        wait(lambda: showing_view(sessions, '') and showing_pin_count(0)
             and any('b-shell' in line for line in screen()), 'switch to Session view')
        assert not any('Priority task' in line for line in screen()), screen()
        assert ('Sessions' not in screen()[0] if language == 'zh' else '会话' not in screen()[0]), screen()
        open_header_board('', '(0)')
        exercise_agent_sort()
        # The pin icon on the session row works with an ordinary touch/click.
        session_row = next(i for i, line in enumerate(screen()) if 'b-shell' in line)
        sidebar_width = int(tmux('display-message', '-p', '-t', sidebar, '#{pane_width}'))
        os.write(master, f'\x1b[<0;{sidebar_width - 1};{session_row + 1}M\x1b[<0;{sidebar_width - 1};{session_row + 1}m'.encode())
        assert tmux('list-clients', '-F', '#{session_name}') == 'z-source'
        tmux('select-pane', '-t', sidebar)
        wait(lambda: tmux('show-option', '-qv', '-t', b_id, '@workbench_session_focus') == '1',
             'pin selected session')
        wait(lambda: showing_pin_count(1) and 'b-shell' in screen()[1], 'pinned session card')
        assert tmux('show-option', '-wqv', '-t', a_window, '@agent_focus') == '1'
        # Cross from the pinned card into the list and back, then open it.
        tmux('send-keys', '-t', sidebar, 'Home', 'Down', 'Up', 'Enter')
        wait(lambda: tmux('list-clients', '-F', '#{session_name}:#{pane_id}') == f'b-shell:{b_pane}',
             'keyboard crosses from ordinary Session rows to pinned Session')
        return_to_source()
        # Real wheel input also traverses the boundary.
        tmux('send-keys', '-t', sidebar, 'Home', 'Down')
        drain(.2)
        os.write(master, b'\x1b[<35;5;4M\x1b[<64;5;4M')
        drain(.2)
        tmux('send-keys', '-t', sidebar, 'Enter')
        wait(lambda: tmux('list-clients', '-F', '#{session_name}:#{pane_id}') == f'b-shell:{b_pane}',
             'wheel crosses from ordinary Session rows to pinned Session')
        return_to_source()
        # The count menu and card context menu use Session-specific wording.
        row = screen()[0]
        before_pin = row.split('', 1)[0]
        pin_column = sum(2 if unicodedata.east_asian_width(ch) in ('W', 'F') else 1
                         for ch in before_pin) + 1
        os.write(master, f'\x1b[<0;{pin_column};1M\x1b[<0;{pin_column};1m'.encode())
        output = b''
        deadline = time.monotonic() + 8
        while pinned_sessions.encode() not in output and time.monotonic() < deadline:
            output += drain()
        assert pinned_sessions.encode() in output and b'b-shell' in output, output[-1500:]
        os.write(master, b'\x1b')
        drain(.7)
        tmux('select-pane', '-t', sidebar)
        drain(.2)
        os.write(master, b'\x1b[<2;5;2M\x1b[<2;5;2m')
        output = b''
        deadline = time.monotonic() + 8
        while unpin.encode() not in output and time.monotonic() < deadline:
            output += drain()
        assert unpin.encode() in output, output[-1500:]
        os.write(master, b'p')
        wait(lambda: tmux('show-option', '-qv', '-t', b_id, '@workbench_session_focus') == '', 'unpin session')
        wait(lambda: showing_pin_count(0), 'unpin reflected in Session view')
        # Re-pin, then switch views and verify each retains only its own pins.
        tmux('send-keys', '-t', sidebar, 'Home', 'Down', 'p')
        wait(lambda: tmux('show-option', '-qv', '-t', b_id, '@workbench_session_focus') == '1', 'repin')
        wait(lambda: 'b-shell' in screen()[1], 'repin shown')
        tmux('send-keys', '-t', sidebar, 'Tab', 'Home', 'Enter')
        wait(lambda: showing_view(agents, '󰚩') and 'Priority task' in screen()[1], 'return to Agent view')
        assert not any('b-shell' in line for line in screen()), screen()
        tmux('send-keys', '-t', sidebar, 'Tab', 'End', 'Enter')
        wait(lambda: showing_view(sessions, '') and 'b-shell' in screen()[1], 'session pin persists across views')
        # A new sidebar process restores the remembered view and session pin.
        tmux('kill-pane', '-t', sidebar)
        sidebar = tmux('split-window', '-b', '-h', '-l', sidebar_columns, '-t', 'z-source',
                       '-P', '-F', '#{pane_id}', shlex.quote(core) + ' sidebar')
        tmux('set-option', '-p', '-t', sidebar, '@pane_role', 'sidebar')
        wait(lambda: showing_view(sessions, '') and 'b-shell' in screen()[1], 'view and pin survive reopen')
        print(f'PASS {language}: independent Agent and Session views, pinning, navigation, menus and persistence', flush=True)

        if language == 'en' and sidebar_columns in ('26', '54'):
            click_view(1)
            wait(lambda: 'No tasks yet' in screen(), 'empty Kanban state')
            header = screen()[0]
            assert 'Kanban' not in header and header.split(board_icon)[1].replace(' ', '').startswith(''), header
            assert screen()[1].startswith('─' * int(sidebar_columns)), screen()
            kanban = Path(env['XDG_STATE_HOME']) / 'tmux-agent-workbench/kanban'
            kanban.mkdir(exist_ok=True, parents=True)
            states = ['backlog', 'todo', 'in-progress', 'blocked', 'review', 'done']
            cards = {i: dict(id=i, revision=1, title=f'Card {i}',
                             description=f'Description for card {i}', state=state, history=[])
                     for i, state in enumerate(states, 1)}
            (kanban / 'tasks.json').write_text(json.dumps(dict(schema='peer-v2', tasks=cards, reviews=[])))

            def task_rows():
                return [line for line in screen() if 'Card ' in line]

            wait(lambda: len(task_rows()) == 6, 'Tasks refresh after board changes')
            assert 'Card 6' in screen()[2], screen()

        if language == 'en' and sidebar_columns == '54':
            counts = '1  1  1  1  1  1'
            wait(lambda: counts in screen()[0], 'wide Tasks header has six inline counts')
            assert filter_icon not in screen()[0], screen()
            click(column_of(screen()[0], counts), 1)
            wait(lambda: len(task_rows()) == 5 and all('Card 1' not in row for row in task_rows()),
                 'clicking the inline Backlog count hides Backlog')
            assert counts in screen()[0], screen()
            tmux('send-keys', '-t', sidebar, '1')
            wait(lambda: len(task_rows()) == 6, 'keyboard restores Backlog from the inline filter')
            open_header_board('↓', 'Backlog (1)', 'Done (1)')
            tmux('send-keys', '-t', sidebar, 'K')
            expect_output('Kanban', 'Backlog (1)', 'Done (1)')
            os.write(master, b'\x1b')
            drain(.7)
            print('PASS wide Tasks header has actionable inline status counts and a Kanban shortcut', flush=True)

        if language == 'en' and sidebar_columns == '26':
            assert filter_icon in screen()[0], screen()
            # The Tasks dropdown can dismiss without changing the view.
            click(2, 1)
            wait(lambda: sessions in screen()[3], 'Tasks dropdown opens')
            tmux('select-pane', '-t', sidebar)
            tmux('send-keys', '-t', sidebar, 'Escape')
            wait(lambda: tasks in screen()[0] and sessions not in screen()[3], 'Escape closes dropdown')

            click(column_of(screen()[0], filter_icon), 1)
            wait(lambda: any('● 4 Blocked (1)' in row for row in screen()), 'filter icon opens status menu')
            blocked_row, blocked_line = next((i, row) for i, row in enumerate(screen(), 1)
                                             if '4 Blocked (1)' in row)
            click(column_of(blocked_line, '4 Blocked'), blocked_row)
            wait(lambda: any('○ 4 Blocked (1)' in row for row in screen()), 'mouse disables Blocked')
            click(1, 12)
            wait(lambda: len(task_rows()) == 5 and all('Card 4' not in row for row in task_rows()),
                 'outside click closes the menu and preserves the mouse filter')

            tmux('send-keys', '-t', sidebar, 'f', 'Down', 'Enter')
            wait(lambda: any('○ 2 To do (1)' in row for row in screen()), 'keyboard navigates the filter menu')
            tmux('send-keys', '-t', sidebar, 'Escape')
            wait(lambda: len(task_rows()) == 4 and all('Card 2' not in row for row in task_rows()),
                 'Escape closes the menu and preserves keyboard filters')
            tmux('send-keys', '-t', sidebar, 'Tab', 'Home', 'Enter')
            wait(lambda: showing_view(agents, '󰚩'), 'switch away from filtered Tasks')
            tmux('send-keys', '-t', sidebar, 'Tab', 'Down', 'Enter')
            wait(lambda: len(task_rows()) == 4, 'filter state persists across views')

            tmux('send-keys', '-t', sidebar, '1', '3', '5', '6')
            wait(lambda: 'No tasks match filters' in screen(), 'filtered empty state')
            tmux('send-keys', '-t', sidebar, '1', '2', '3', '4', '5', '6')
            wait(lambda: len(task_rows()) == 6, 'keyboard restores all six statuses')
            row_one = next(i for i, line in enumerate(screen(), 1) if 'Card 1' in line)
            click(25, row_one)
            wait(lambda: 'Card 1' in task_rows()[0] and json.loads((kanban / 'pins.json').read_text()) == [1],
                 'mouse pins a task and moves it to the top')
            def web_summary():
                return json.loads(subprocess.check_output([core, 'web-tasks'], env=env, text=True))['tasks']

            assert [task['id'] for task in web_summary() if task['pinned']] == [1]
            tmux('send-keys', '-t', sidebar, 'Home', 'p')
            wait(lambda: 'Card 6' in task_rows()[0] and not any(task['pinned'] for task in web_summary()),
                 'keyboard unpins a task in the Web catalog')

            subprocess.check_call([core, 'web-task-pin', '3', 'true'], env=env, stdout=subprocess.DEVNULL)
            wait(lambda: 'Card 3' in task_rows()[0], 'Web pin appears in the running Sidebar')
            subprocess.check_call([core, 'web-task-pin', '3', 'false'], env=env, stdout=subprocess.DEVNULL)
            wait(lambda: 'Card 6' in task_rows()[0], 'Web unpin appears in the running Sidebar')

            drain(.2)
            tmux('send-keys', '-t', sidebar, 'Home', 'Enter')
            expect_output('Task details', 'Description for card 6')
            os.write(master, b'\x1b')
            drain(.5)
            row_one = next(i for i, line in enumerate(screen(), 1) if 'Card 1' in line)
            click(8, row_one)
            detail_rows = expect_output('Task details', 'Description for card 1', 'Esc Close')
            close_row, close_column = next((i, row.index('Esc Close'))
                                           for i, row in enumerate(detail_rows) if 'Esc Close' in row)
            click(close_column + 1, close_row + 1)
            drain(.5)
            open_header_board('↓', 'Backlog (1)', 'Done (1)')

            # The responsive Sidebar and card details both occupy a tmux popup.
            # The handoff must close the Sidebar before opening the card.
            with subprocess.Popen([core, 'sidebar', '--popup', '--pane', main, '--client', client_name],
                                  env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as popup:
                try:
                    expect_output('Tasks', 'Card 6', '× close')
                    os.write(master, b'\t')
                    expect_output('Agents', 'Sessions')
                    os.write(master, b'\t')
                    drain(.2)
                    os.write(master, b'\x1b[H\r')
                    expect_output('Task details', 'Description for card 6')
                    os.write(master, b'\x1b')
                    assert popup.wait(timeout=5) == 0, popup.stderr.read()
                finally:
                    if popup.poll() is None:
                        popup.kill()
            print('PASS Tasks: dropdown, empty states, filters, pins, details, Kanban and popup handoff', flush=True)

        if language == 'en' and sidebar_columns in ('26', '54'):
            drain(.7)
            for card, state in enumerate(('blocked', 'todo', 'backlog'), 7):
                cards[card] = dict(id=card, revision=1, title=f'Card {card}',
                                   description=f'Description for card {card}', state=state, history=[])
            (kanban / 'tasks.json').write_text(json.dumps(dict(schema='peer-v2', tasks=cards, reviews=[])))

            def web(*args):
                return json.loads(subprocess.check_output([core, *args], env=env, text=True))

            def task_order():
                return [int(row.split('Card ', 1)[1].split()[0]) for row in task_rows()]

            def styled_header():
                return tmux('capture-pane', '-p', '-e', '-t', sidebar).splitlines()[0]

            def click_sort_option(label):
                row, line = next((i, text) for i, text in enumerate(screen(), 1) if label in text)
                click(column_of(line, label), row)

            web('web-task-pin', '8', 'true')
            web('web-task-pin', '9', 'true')
            descending = [9, 8, 7, 6, 5, 4, 3, 2, 1]
            ascending = [8, 9, 1, 2, 3, 4, 5, 6, 7]
            priority = [8, 9, 7, 4, 5, 6, 3, 2, 1]
            wait(lambda: task_order() == descending, 'default is number descending with pins first')
            assert web('web-tasks')['sort'] == 'number-desc'

            tmux('select-pane', '-t', sidebar)
            os.write(master, b'\x1b[<35;1;2M')
            drain(.2)
            header = screen()[0]
            sort_column = column_of(header, '↓')
            before_hover = styled_header()
            os.write(master, f'\x1b[<35;{sort_column};1M'.encode())
            wait(lambda: screen()[0] == header and styled_header() != before_hover,
                 'mouse hover highlights the top sort control')
            click(sort_column, 1)
            wait(lambda: any('Number descending ✓' in row for row in screen()),
                 'mouse opens the sort menu with the current option marked')
            click_sort_option('Number ascending')
            wait(lambda: task_order() == ascending and '↑' in screen()[0],
                 'mouse chooses number ascending and closes the menu')
            assert web('web-tasks')['sort'] == 'number-asc'

            tmux('send-keys', '-t', sidebar, 'o', 'End', 'Enter')
            wait(lambda: task_order() == priority and '' in screen()[0],
                 'keyboard chooses status priority with descending ID ties')
            assert web('web-tasks')['sort'] == 'priority'

            click(column_of(screen()[0], ''), 1)
            wait(lambda: any('Status priority ✓' in row for row in screen()), 'sort menu follows local selection')
            click_sort_option('Number descending')
            wait(lambda: task_order() == descending and '↓' in screen()[0],
                 'mouse restores number descending')
            assert web('web-tasks')['sort'] == 'number-desc'

            tmux('send-keys', '-t', sidebar, '4')
            wait(lambda: task_order() == [9, 8, 6, 5, 3, 2, 1], 'Blocked filter is active')
            assert web('web-task-sort', 'priority') == {'sort': 'priority'}
            wait(lambda: task_order() == [8, 9, 5, 6, 3, 2, 1] and '' in screen()[0],
                 'CLI sort refreshes the visible Sidebar with the existing filter')
            tmux('send-keys', '-t', sidebar, '4')
            wait(lambda: task_order() == priority, 'restored filter preserves the shared priority sort')
            assert web('web-task-pin-move', '9', '8', 'true') == {}
            custom = [9, 8, *priority[2:]]
            wait(lambda: task_order() == custom, 'manual pin order appears in the native Sidebar')
            assert [task['id'] for task in web('web-tasks')['tasks']] == custom
            assert web('web-task-sort', 'number-asc') == {'sort': 'number-asc'}
            wait(lambda: task_order() == [9, 8, *ascending[2:]], 'sort leaves manual pin order intact')
            print(f'PASS {sidebar_columns}-column Tasks ordering, sort menu and shared manual pin order', flush=True)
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
