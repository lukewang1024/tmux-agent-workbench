#!/usr/bin/env python3
"""Serialize and register one Workbench side shell on the local tmux server."""
import fcntl
import json
import os
import shlex
import subprocess
import sys


def main():
    socket, lock_path, key, session, window, pane = sys.argv[1:]
    marker = 'workbench-side-shell-flock-v1:' + key
    guard_owned = False
    flags = os.O_CREAT | os.O_RDWR | getattr(os, 'O_CLOEXEC', 0) | getattr(os, 'O_NOFOLLOW', 0)
    lock_fd = os.open(lock_path + '.lock', flags, 0o600)
    try:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {'error': 'busy'}
        # Legacy gateways use mkdir(lock_path). A uniquely marked symlink is
        # also an atomic EEXIST for mkdir, but lets a later flock holder safely
        # distinguish our own interrupted request from an old live directory.
        if os.path.lexists(lock_path):
            if not os.path.islink(lock_path) or os.readlink(lock_path) != marker:
                return {'error': 'legacy_lock'}
            os.unlink(lock_path)
        try:
            os.symlink(marker, lock_path)
        except FileExistsError:
            return {'error': 'legacy_lock'}
        guard_owned = True
        base = ['tmux', '-u', '-S', socket]

        def tmux(*args):
            return subprocess.run(base + list(args), check=True, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, text=True, timeout=8,
                                  pass_fds=(lock_fd,)).stdout.strip()

        loc = session + ':' + window + '.' + pane
        fmt = '#{pid}|#{start_time}|#{pane_id}|#{pane_pid}|#{session_id}|#{window_id}|#{pane_index}'
        fields = tmux('display-message', '-p', '-t', loc, fmt).split('|')
        if len(fields) != 7 or not fields[2].startswith('%') or fields[0] + '.' + fields[1] + '.' + fields[2][1:] + '.' + fields[3] != key or fields[4:6] != [session, window]:
            return {'error': 'changed'}
        candidates = set()
        for row in tmux('list-panes', '-a', '-F', '#{pane_id}|#{session_id}|#{window_id}|#{pane_dead}|#{@pane_role}|#{@workbench-web-pane}|#{@workbench_web_tool_for}|#{@workbench_sidebar_shell_for}').splitlines():
            part = row.split('|')
            if len(part) == 8 and part[1:4] == [session, window, '0'] and part[4:6] == ['tool', 'split'] and part[6:] == [key, key]:
                candidates.add(part[0])
        if len(candidates) > 1:
            return {'error': 'duplicates'}
        if candidates:
            return {'pane': candidates.pop()}
        index = int(fields[6])
        target = session + ':' + window + '.' + str(index + 1)
        commands = [
            ['split-window', '-d', '-P', '-F', '#{pane_id}', '-t', loc, '-c', '#{pane_current_path}'],
            ['set-option', '-p', '-t', target, '@workbench-web-pane', 'split'],
            ['set-option', '-p', '-t', target, '@pane_role', 'tool'],
            ['set-option', '-p', '-t', target, '@workbench_web_tool_for', key],
            ['set-option', '-p', '-t', target, '@workbench_sidebar_shell_for', key],
        ]
        # The condition and the queued commands run on tmux's server. If the
        # pane index changed before this request arrived, no split is created.
        condition = ('#{&&:#{&&:#{==:#{pane_index},' + str(index) + '},#{==:#{pane_pid},' + fields[3]
                     + '}},#{&&:#{==:#{pid},' + fields[0] + '},#{==:#{start_time},' + fields[1] + '}}}')
        result = tmux('if-shell', '-F', '-t', loc, condition, ' ; '.join(shlex.join(cmd) for cmd in commands))
        if not result.startswith('%') or not result[1:].isdigit():
            return {'error': 'changed'}
        return {'pane': result}
    finally:
        if guard_owned and os.path.islink(lock_path) and os.readlink(lock_path) == marker:
            os.unlink(lock_path)
        os.close(lock_fd)


if __name__ == '__main__':
    try:
        print(json.dumps(main()), flush=True)
    except (OSError, ValueError, subprocess.SubprocessError):
        print(json.dumps({'error': 'unavailable'}), flush=True)
