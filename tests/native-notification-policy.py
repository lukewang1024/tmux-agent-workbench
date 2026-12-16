"""Exercise live notification policy with real attach, daemon, and tmux processes.

SSH runs the same commands over local pipes and a PTY. Termux helpers record
their calls so the test can click a real generated action on Linux or macOS.
Optionally set WORKBENCH_TEST_LEGACY_CORE to a compatible pre-change binary.
"""
import http.client
import json
import os
from pathlib import Path
import select
import shlex
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from daemon_fixture import running_daemon


OFF = "[notifications]\nenabled = false\nsound = false\n"
SSH = """\
import json, os, shlex, sys
with open(os.environ["NOTIFICATION_TEST_REMOTE"]) as connection:
    core, env = json.load(connection)
command = shlex.split(sys.argv[-1].split("exec tmux-agent-workbench ", 1)[1])
if "-t" in sys.argv:
    env["SSH_TTY"] = os.ttyname(0)
os.execve(core, [core, *command], env)
"""
HELPER = """\
import json, os, sys
with open(os.environ["NOTIFICATION_TEST_LOG"], "a") as log:
    print(json.dumps([os.path.basename(sys.argv[0]), *sys.argv[1:]]), file=log)
"""


def wait_for(check, error, timeout=10):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if result := check():
            return result
        time.sleep(.05)
    raise AssertionError(error)


def environment(root):
    env = dict(os.environ, TERM="xterm-256color")
    for name in ("TMUX", "TMUX_PANE", "TMUX_AGENT_WORKBENCH_TMUX_SOCKET", "TERMUX_VERSION", "WSL_DISTRO_NAME"):
        env.pop(name, None)
    for name in ("CONFIG", "DATA", "STATE", "CACHE", "RUNTIME"):
        directory = root / name.lower()
        directory.mkdir(parents=True)
        env[f"XDG_{name}_HOME" if name != "RUNTIME" else "XDG_RUNTIME_DIR"] = str(directory)
    return env


def config(env, contents):
    path = Path(env["XDG_CONFIG_HOME"]) / "tmux-agent-workbench" / "config.toml"
    path.parent.mkdir(exist_ok=True)
    pending = path.with_suffix(".tmp")
    pending.write_text(contents)
    pending.replace(path)


def recorded_calls(log, command):
    if not log.exists():
        return []
    return [args[1:] for args in map(json.loads, log.read_text().splitlines())
            if args[0] == command]


def client_policy(core, agent, legacy, disable_on):
    with tempfile.TemporaryDirectory(prefix="wb-notify-") as temp:
        root = Path(temp)
        socket = str(root / "tmux.sock")
        remote = dict(environment(root / "remote"), TMUX_AGENT_WORKBENCH_TMUX_SOCKET=socket)
        local = dict(environment(root / "local"), TERMUX_VERSION="test")
        launch = root / "remote.json"
        # In both cases exercise the old control process when a legacy core
        # is supplied. Its wire format and URL lane must still work.
        launch.write_text(json.dumps([legacy, remote]))
        log = root / "calls"
        local.update(PATH=str(root) + os.pathsep + local["PATH"],
                     NOTIFICATION_TEST_REMOTE=str(launch), NOTIFICATION_TEST_LOG=str(log))
        for file in ("ssh", "termux-notification", "termux-open-url", "am"):
            command = root / file
            command.write_text("#!" + sys.executable + "\n" + (SSH if file == "ssh" else HELPER))
            command.chmod(0o700)

        def tmux(*args):
            return subprocess.check_output(["tmux", "-S", socket, *args],
                                           env=remote, timeout=5, text=True).strip()

        def run(*args, **kwargs):
            return subprocess.check_output([core, *args], env=remote, timeout=12,
                                           text=True, **kwargs)

        def calls(name):
            return recorded_calls(log, name)

        def snapshot():
            return json.loads(run("snapshot", "--json"))

        def current_pane():
            return tmux("list-clients", "-F", "#{pane_id}")

        def click(index):
            args = calls("termux-notification")[index]
            subprocess.run(["sh", args[args.index("--action") + 1]], env=local,
                           check=True, timeout=5)

        def turn():
            thread = str(uuid.uuid4())
            # Each invocation uses a fresh pane so attention IDs and the
            # lifecycle cannot be inherited from the previous test turn.
            pane = tmux("new-window", "-dPF", "#{pane_id}", "-t", "probe",
                        "exec env WORKBENCH_FIXTURE_SECONDS=90 " + shlex.quote(agent))
            pid = int(tmux("display-message", "-p", "-t", pane, "#{pane_pid}"))

            def state(name):
                return next((row for row in snapshot()["agents"]
                             if row["target"]["pane_id"] == pane and row["display_state"] == name), None)

            def hook(event):
                run("hook", "ingest", "codex", event,
                    input=json.dumps({"session_id": thread, "agent_pid": pid}))

            wait_for(lambda: state("unknown") or state("idle"), "agent was not discovered")
            hook("SessionStart")
            hook("UserPromptSubmit")
            wait_for(lambda: state("working"), "hook did not move the agent to working")
            hook("Stop")
            done = wait_for(lambda: state("done"), "completion missing from snapshot")
            assert not done["attention"]["seen"], done["attention"]
            return pane, state

        device_core = legacy if disable_on == "daemon" else core
        daemon_core = core if disable_on == "daemon" else legacy
        master, slave = os.openpty()
        stop_drain = threading.Event()

        def drain_terminal():
            while not stop_drain.is_set():
                if select.select([master], [], [], .1)[0]:
                    os.read(master, 65536)

        drain = threading.Thread(target=drain_terminal)
        drain.start()
        device = None
        try:
            quiet = tmux("-f", "/dev/null", "new-session", "-d", "-s", "probe",
                         "-x", "120", "-y", "40", "-PF", "#{pane_id}", "sleep 90")
            quiet_window = tmux("display-message", "-p", "-t", quiet, "#{window_id}")
            with running_daemon(daemon_core, remote) as daemon:
                error_log = root / "client-errors"
                with error_log.open("wb") as error:
                    device = subprocess.Popen([device_core, "client", "attach", "fixture", "--session", "probe"],
                                              env=local, stdin=slave, stdout=slave, stderr=error)
                wait_for(lambda: current_pane() == quiet, "client did not attach")
                client = tmux("list-clients", "-F", "#{client_name}")

                before, _ = turn()
                wait_for(lambda: len(calls("termux-notification")) == 1, "enabled alert did not arrive")
                click(0)
                wait_for(lambda: current_pane() == before, "notification did not focus the agent")
                tmux("switch-client", "-c", client, "-t", quiet_window)
                tmux("kill-pane", "-t", before)

                env = remote if disable_on == "daemon" else local
                config(env, OFF)
                if disable_on == "daemon":
                    run("reload")
                click(0)  # A notification created before the setting changed.
                _, state = turn()
                for _ in range(2):
                    run("client", "open-url", "--client", client, "https://example.com/notification-test")
                assert len(calls("termux-open-url")) == 2, calls("termux-open-url")
                assert current_pane() == quiet, "notification clicked through the mute"
                if disable_on == "client":
                    assert len(calls("am")) == 1, "muted click opened the terminal app"
                assert len(calls("termux-notification")) == 1, "muted alert reached platform helper"
                assert not state("done")["attention"]["seen"], "muting acknowledged the event"

                config(env, "")
                if disable_on == "daemon":
                    run("reload")
                after, _ = turn()
                wait_for(lambda: len(calls("termux-notification")) == 2, "restored alert did not arrive")
                click(1)
                wait_for(lambda: current_pane() == after, "restored click did not focus the new event")
                assert json.loads(run("daemon", "status"))["pid"] == daemon.pid
                tmux("detach-client", "-t", client)
                assert device.wait(timeout=8) == 0, error_log.read_text()
                assert current_pane() == "", "test client is still attached"
        finally:
            subprocess.run(["tmux", "-S", socket, "kill-server"], env=remote,
                           capture_output=True, timeout=5)
            if device and device.poll() is None:
                try:
                    device.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    device.kill()
                    device.wait(timeout=5)
            stop_drain.set()
            drain.join(timeout=2)
            os.close(master)
            os.close(slave)
        print(f"PASS live {disable_on} mute and restore, stale and new clicks, URL delivery and attention")


def relay_policy(core):
    with tempfile.TemporaryDirectory(prefix="wb-relay-mute-") as temp:
        root = Path(temp)
        log = root / "calls"
        env = dict(environment(root), PATH=temp + os.pathsep + os.environ["PATH"],
                   NOTIFICATION_TEST_LOG=str(log))
        with socket.socket() as reserve:
            reserve.bind(("127.0.0.1", 0))
            port = reserve.getsockname()[1]
        binding = f"[relay]\nport = {port}\n"
        config(env, binding)
        token = "a" * 64
        store = Path(env["XDG_CONFIG_HOME"]) / "tmux-agent-workbench" / "relay.toml"
        store.write_text(f'[[pairings]]\nremote_id = "fixture"\nssh_host = "fixture"\ntoken = "{token}"\n')
        store.chmod(0o600)
        desktop = "osascript" if sys.platform == "darwin" else "notify-send"
        audio = "afplay" if sys.platform == "darwin" else "pw-play"
        for name in (desktop, audio, "ssh", "open"):
            helper = root / name
            helper.write_text("#!" + sys.executable + "\n" + HELPER)
            helper.chmod(0o700)

        def count(name):
            return sum("--help" not in args for args in recorded_calls(log, name))

        def event(event_id):
            body = dict(event_id=event_id, event="task.complete", remote_id="fixture",
                        agent_kind="codex", agent_label="Test", session="probe")
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
            try:
                conn.request("POST", "/v1/events", json.dumps(body), {"Authorization": "Bearer " + token})
                reply = conn.getresponse()
                assert reply.status == 202, reply.status
                reply.read()
                return True
            finally:
                conn.close()

        def click():
            subprocess.run([core, "relay", "focus-click", "--remote-id", "fixture",
                            "--tmux-socket", "/tmp/tmux-1/default", "--session-id", "$1",
                            "--pane-id", "%1"], env=env, check=True, timeout=5)

        def first_event():
            try:
                return event("first")
            except ConnectionRefusedError:
                return False

        with subprocess.Popen([core, "relay", "serve"], env=env) as relay:
            try:
                wait_for(first_event, "relay failed to listen")
                wait_for(lambda: count(desktop) == count(audio) == 1, "enabled relay alerts were not rendered")
                click()
                assert count("ssh") == 1

                config(env, binding + OFF)
                event("muted")
                click()
                assert count("ssh") == 1, "muted relay click called SSH"

                config(env, binding)
                event("muted")  # A retried old event must stay silent.
                event("restored")
                wait_for(lambda: count(desktop) >= 2 and count(audio) >= 2, "restored relay alerts were not rendered")
                assert count(desktop) == count(audio) == 2, "relay rendered a muted event"
            finally:
                relay.terminate()
                relay.wait(timeout=5)
        print("PASS live relay mute and restore, desktop and sound, disabled relay click and legacy retry")


if __name__ == "__main__":
    core, agent = (str(Path(value).resolve()) for value in sys.argv[1:])
    legacy = str(Path(os.environ.get("WORKBENCH_TEST_LEGACY_CORE", core)).resolve())
    for side in ("client", "daemon"):
        client_policy(core, agent, legacy, side)
    relay_policy(core)
