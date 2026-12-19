"""Exercise a real daemon ensure and real sidebars on an isolated tmux server."""

import json
import os
import pathlib
import shlex
import shutil
import subprocess
import sys
import tempfile
import time


old, new = (pathlib.Path(item).resolve(strict=True) for item in sys.argv[1:])
delay = float(os.environ.get("WB_HANDOFF_DELAY", "0"))
upgrade_delay = float(os.environ.get("WB_HANDOFF_UPGRADE_DELAY", delay))
rollback_delay = float(os.environ.get("WB_HANDOFF_ROLLBACK_DELAY", delay))
upgrade_expect = os.environ.get("WB_HANDOFF_UPGRADE_EXPECT", "timeout" if upgrade_delay else "success")
rollback_expect = os.environ.get("WB_HANDOFF_ROLLBACK_EXPECT", "timeout" if rollback_delay else "success")
old_revision = int(os.environ.get("WB_HANDOFF_OLD_REVISION", "11"))
new_revision = int(os.environ.get("WB_HANDOFF_NEW_REVISION", "13"))
delay_target = os.environ.get("WB_HANDOFF_DELAY_TARGET", "@workbench_status_tiny")
assert upgrade_expect in ("timeout", "success") and rollback_expect in ("timeout", "success")
real_tmux = shutil.which("tmux")
assert real_tmux

with tempfile.TemporaryDirectory(prefix="wb-ho-") as tmp:
    root = pathlib.Path(tmp)
    socket = root / "tmux.sock"
    env = dict(os.environ, TMUX_AGENT_WORKBENCH_TMUX_SOCKET=str(socket), TERM="xterm-256color")
    for suffix in ("CONFIG", "STATE", "DATA", "CACHE", "RUNTIME"):
        directory = root / suffix.lower()
        directory.mkdir(mode=0o700)
        env[f"XDG_{suffix}_HOME"] = str(directory)
    env["XDG_RUNTIME_DIR"] = str(root / "runtime")
    for key in ("TMUX", "TMUX_PANE"):
        env.pop(key, None)

    # Delay only the first matching tmux call against this fixture's socket.
    bin_dir = root / "bin"
    bin_dir.mkdir()
    wrapper = bin_dir / "tmux"
    wrapper.write_text("""#!/bin/sh
if [ "$1" = -S ] && [ "$2" = "$WB_HO_SOCKET" ] && [ -n "$WB_HO_TARGET" ]; then
    for word in "$@"; do
        if [ "$word" = "$WB_HO_TARGET" ] && mkdir "$WB_HO_ONCE" 2>/dev/null; then
            printf '%s\\n' "injected delay at $word" >> "$WB_HO_TRACE"
            sleep "$WB_HO_DELAY"
            break
        fi
    done
fi
exec REAL_TMUX "$@"
""".replace("REAL_TMUX", shlex.quote(real_tmux)))
    wrapper.chmod(0o700)

    def run(args, *, check=True, extra=None):
        return subprocess.run(args, env={**env, **(extra or {})}, check=check, text=True,
                              capture_output=True, timeout=12)

    def tm(*args, check=True):
        return run([real_tmux, "-S", socket, *args], check=check).stdout.strip()

    def sidebar():
        if tm("display-message", "-p", "-t", sidebar_pane, "#{pane_dead}", check=False) == "1":
            print(tm("capture-pane", "-t", sidebar_pane, "-p", check=False)[-500:].strip(), flush=True)
        row = tm("display-message", "-p", "-t", sidebar_pane,
                 "#{pane_id} #{pane_pid} #{@pane_role} #{@workbench_sidebar_runtime}")
        pane, pid, role, identity = row.split(maxsplit=3)
        assert pane == sidebar_pane and role == "sidebar" and identity.startswith(pid + ":")
        return pane, pid, identity

    def ready(core, revision, *, start=None, wait=10):
        deadline = time.monotonic() + wait
        states = set()
        while time.monotonic() < deadline:
            raw = run([core, "daemon", "status"], check=False)
            if raw.returncode == 0:
                status = json.loads(raw.stdout)
                published = status.get("initial_snapshot_ready", status["generation"] > 0)
                state = (status.get("implementation_runtime_revision", status["runtime_revision"]), status["pid"], published)
                if start is not None and state not in states:
                    signal = "initial_snapshot_ready" if "initial_snapshot_ready" in status else "generation>0"
                    print(f"  status at +{time.monotonic()-start:.3f}s revision/pid/ready={state} ({signal})",
                          flush=True)
                states.add(state)
                if state[0] == revision and state[2]:
                    return state
            time.sleep(.05)
        raise AssertionError(f"never observed requested ready status: {states}")

    def ensure(core, revision, *, label, seconds=0, expect="success"):
        trace = root / f"trace-{label}"
        injection = dict(PATH=str(bin_dir) + os.pathsep + env["PATH"],
                         WB_HO_SOCKET=str(socket), WB_HO_DELAY=str(seconds),
                         WB_HO_TARGET=delay_target if seconds else "",
                         WB_HO_ONCE=str(root / f"once-{label}"), WB_HO_TRACE=str(trace))
        before = sidebar()
        start = time.monotonic()
        with subprocess.Popen([core, "daemon", "ensure"], env={**env, **injection}, text=True,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
            ready(core, revision, start=start, wait=seconds + 10)
            stdout, stderr = process.communicate(timeout=8)
        print(f"{label} ensure rc={process.returncode} stdout={stdout.strip()!r} stderr={stderr.strip()!r}")
        after = sidebar()
        print(f"  sidebar pane={after[0]} pid {before[1]} -> {after[1]}", flush=True)
        assert before[0] == after[0]
        assert tm("display-message", "-p", "-t", main_pane, "#{pane_pid}") == main_pid
        assert trace.exists() == bool(seconds)
        if seconds:
            assert trace.read_text().count("injected") == 1
        if expect == "timeout":
            assert process.returncode != 0 and "did not publish its initial snapshot" in stderr
            assert before == after
        else:
            assert process.returncode == 0 and before[1] != after[1]
        return ready(core, revision)

    try:
        main_pane = tm("-f", "/dev/null", "new-session", "-d", "-P", "-F", "#{pane_id}",
                       "-s", "isolated", "exec sleep 90")
        main_pid = tm("display-message", "-p", "-t", main_pane, "#{pane_pid}")
        run([old, "daemon", "ensure"])
        ready(old, old_revision)
        sidebar_pane = tm("split-window", "-h", "-d", "-P", "-F", "#{pane_id}", "-t", main_pane,
                          "exec " + shlex.quote(str(old)) + " sidebar")
        tm("set-option", "-w", "-t", main_pane, "remain-on-exit", "on")
        tm("set-option", "-p", "-t", sidebar_pane, "@pane_role", "sidebar")
        deadline = time.monotonic() + 5
        while not tm("display-message", "-p", "-t", sidebar_pane, "#{@workbench_sidebar_runtime}"):
            assert time.monotonic() < deadline, "sidebar did not start"
            time.sleep(.05)
        old_state = ready(old, old_revision)
        new_state = ensure(new, new_revision, label="upgrade", seconds=upgrade_delay, expect=upgrade_expect)
        assert old_state[1] != new_state[1]
        if upgrade_expect == "timeout":
            assert ensure(new, new_revision, label="retry-after-upgrade")[1] == new_state[1]
        restored = ensure(old, old_revision, label="rollback", seconds=rollback_delay, expect=rollback_expect)
        assert restored[1] != new_state[1]
        if rollback_expect == "timeout":
            assert ensure(old, old_revision, label="retry-after-rollback")[1] == restored[1]
        print("PASS real ensure, preserved main pane and managed sidebar pane")
    finally:
        run([old, "daemon", "stop"], check=False)
        tm("kill-server", check=False)
