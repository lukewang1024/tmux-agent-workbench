"""Verify the read-only snapshot against a real, disposable tmux server."""
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def main():
    core, agent = (str(Path(path).resolve()) for path in sys.argv[1:])
    with tempfile.TemporaryDirectory(prefix="wb-observe-") as temporary:
        root = Path(temporary)
        socket = str(root / "tmux.sock")
        runtime = root / "runtime"
        runtime.mkdir(mode=0o700)
        env = {
            **os.environ,
            "TMUX_AGENT_WORKBENCH_TMUX_SOCKET": socket,
            "XDG_CONFIG_HOME": str(root / "config"),
            "XDG_RUNTIME_DIR": str(runtime),
            "XDG_STATE_HOME": str(root / "state"),
        }
        env.pop("TMUX", None)
        env.pop("TMUX_PANE", None)

        def tmux(*args):
            return subprocess.check_output(
                ["tmux", "-S", socket, *args], env=env, text=True, timeout=5
            ).strip()

        try:
            first = tmux("-f", "/dev/null", "new-session", "-d", "-s", "observe",
                         "-P", "-F", "#{pane_id}", agent)
            second = tmux("split-window", "-d", "-P", "-F", "#{pane_id}", "-t", first, agent)
            tmux("set-option", "-p", "-t", first, "@workbench_agent_actions", "before")
            layout = tmux("list-panes", "-a", "-F",
                          "#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{pane_active}|#{window_layout}")

            def observe(*options):
                return json.loads(subprocess.check_output(
                    [core, "snapshot", "--observe", "--json", *options], env=env, text=True, timeout=15
                ))

            snapshots = [observe(), observe()]
            first_identity = None
            for snapshot in snapshots:
                assert snapshot["schema_version"] == 1, snapshot
                assert len(snapshot["sessions"]) == 1, snapshot
                agents = {item["target"]["pane_id"]: item for item in snapshot["agents"]}
                assert set(agents) == {first, second}, snapshot
                assert all(item["kind"] == "codex" for item in agents.values()), snapshot
                identity = {pane: item["instance_id"] for pane, item in agents.items()}
                if first_identity is not None:
                    assert identity == first_identity, snapshots
                first_identity = identity

            watcher = subprocess.Popen(
                ["tmux", "-S", socket, "-C", "attach-session", "-f", "ignore-size", "-t", "observe"],
                env=env, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            try:
                for _ in range(40):
                    if str(watcher.pid) in tmux("list-clients", "-F", "#{client_pid}").splitlines():
                        break
                    time.sleep(.05)
                else:
                    raise AssertionError("control connection did not attach")
                assert all(not agent["visible"] for agent in observe()["agents"]), (
                    "a pipe-only tmux control client must not mark its pane visible"
                )
            finally:
                watcher.terminate()
                watcher.wait(timeout=5)

            window, session = tmux("display-message", "-p", "-t", first,
                                   "#{window_id} #{session_id}").split()
            tmux("set-option", "-wt", window, "@agent_focus", "1")
            tmux("set-option", "-t", session, "@workbench_session_focus", "1")
            view = observe("--sidebar")
            assert "_workbench_surface" not in view, view
            sidebar = view["sidebar"]
            assert sidebar["sessionRows"] == sidebar["pinnedSessions"] == [session], sidebar
            assert sidebar["pinnedAgents"][0]["window"] == window, sidebar
            assert sidebar["agentRows"][0] in ({"group": "Other Agents"}, {"group": "其他任务"}), sidebar
            assert {item["id"] for item in sidebar["agentRows"][1:]} == set(first_identity.values()), sidebar
            assert sidebar["colors"]["working"] == "#e5c07b", sidebar

            assert layout == tmux(
                "list-panes", "-a", "-F",
                "#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{pane_active}|#{window_layout}",
            )
            assert tmux("show-option", "-pqv", "-t", first, "@workbench_agent_actions") == "before"

            def pane_key(pane):
                return tmux("display-message", "-p", "-t", pane,
                            "#{pid}.#{start_time}.#{pane_id}.#{pane_pid}").replace("%", "")

            def close(pane, identity=None, key=None):
                args = [core, "close-target", "--observe", "--pane", pane,
                        "--key", key or pane_key(pane)]
                if identity is not None:
                    args.extend(["--agent", identity])
                return subprocess.run(args, env=env, text=True, capture_output=True, timeout=5)

            def close_group(session, pane, window=None, linked=False, key=None):
                args = [core, "close-group", "--observe", "--session", session,
                        "--key", key or pane_key(pane)]
                if window is not None:
                    args.extend(["--window", window, "--linked", str(linked).lower()])
                return subprocess.run(args, env=env, text=True, capture_output=True, timeout=8)

            # Closing the last Agent must remove the window pin, while keeping the
            # shell and its history. A window with another Agent keeps its pin.
            pinned = tmux("new-window", "-dPF", "#{pane_id}", "-t", session, "exec /bin/sh -i")
            tmux("send-keys", "-t", pinned, "-l", shlex.quote(agent))
            tmux("send-keys", "-t", pinned, "Enter")
            pin_window = tmux("display-message", "-p", "-t", pinned, "#{window_id}")
            tmux("set-option", "-wt", pin_window, "@agent_focus", "1")
            for _ in range(80):
                row = next((item for item in observe()["agents"] if item["target"]["pane_id"] == pinned), None)
                if row: break
                time.sleep(.05)
            assert row, pinned
            result = close(pinned, row["instance_id"])
            assert result.returncode == 0, result.stderr
            assert tmux("display-message", "-p", "-t", pinned, "#{pane_id}") == pinned
            assert tmux("show-option", "-wqv", "-t", pin_window, "@agent_focus") == ""
            assert all(card["window"] != pin_window for card in observe("--sidebar")["sidebar"]["pinnedAgents"])

            shared = tmux("new-window", "-dPF", "#{pane_id}", "-t", session, agent)
            sibling = tmux("split-window", "-dPF", "#{pane_id}", "-t", shared, agent)
            shared_window = tmux("display-message", "-p", "-t", shared, "#{window_id}")
            tmux("set-option", "-wt", shared_window, "@agent_focus", "1")
            for _ in range(80):
                rows = {item["target"]["pane_id"]: item for item in observe()["agents"]}
                if shared in rows and sibling in rows: break
                time.sleep(.05)
            assert shared in rows and sibling in rows, rows
            result = close(shared, rows[shared]["instance_id"])
            assert result.returncode == 0, result.stderr
            assert tmux("show-option", "-wqv", "-t", shared_window, "@agent_focus") == "1"
            assert any(item["target"]["pane_id"] == sibling for item in observe()["agents"])
            tmux("kill-window", "-t", shared_window)
            tmux("kill-window", "-t", pin_window)

            # A process that ignores SIGTERM stays live. Do not silently unpin
            # or claim that a still-live Agent closed successfully.
            stalled = tmux("new-window", "-dPF", "#{pane_id}", "-t", session,
                           "/bin/sh", "-c", 'trap "" TERM; exec "$1"', "fixture", agent)
            stalled_window = tmux("display-message", "-p", "-t", stalled, "#{window_id}")
            tmux("set-option", "-wt", stalled_window, "@agent_focus", "1")
            for _ in range(80):
                stuck = next((item for item in observe()["agents"] if item["target"]["pane_id"] == stalled), None)
                if stuck: break
                time.sleep(.05)
            assert stuck, stalled
            try:
                result = close(stalled, stuck["instance_id"])
                assert result.returncode != 0 and "still running" in result.stderr, result
                assert tmux("show-option", "-wqv", "-t", stalled_window, "@agent_focus") == "1"
                assert any(item["target"]["pane_id"] == stalled for item in observe()["agents"])
            finally:
                subprocess.run(["tmux", "-S", socket, "kill-window", "-t", stalled_window],
                               env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)

            pane = tmux("split-window", "-dPF", "#{pane_id}", "-t", first, "exec /bin/sh -i")
            tmux("send-keys", "-t", pane, "-l",
                 "printf '\\n› Ask Codex to do anything\\n'; " + shlex.quote(agent))
            tmux("send-keys", "-t", pane, "Enter")
            for _ in range(40):
                row = next((item for item in observe()["agents"] if item["target"]["pane_id"] == pane), None)
                if row and row["display_state"] == "idle":
                    break
                time.sleep(.05)
            assert row and row["display_state"] == "idle", row
            target = row["instance_id"]
            assert close(pane, first_identity[first]).returncode != 0
            assert close(pane, key="1.2.3.4").returncode != 0
            for title in ("⠋ Working", "Action Required"):
                tmux("select-pane", "-t", pane, "-T", title)
                refused = close(pane)
                assert refused.returncode != 0 and "Only idle or done" in refused.stderr, refused
            tmux("select-pane", "-t", pane, "-T", "Idle")
            closed = close(pane, target)
            assert closed.returncode == 0, closed.stderr
            for _ in range(40):
                if all(item["target"]["pane_id"] != pane for item in observe()["agents"]):
                    break
                time.sleep(.05)
            else:
                raise AssertionError("the closed agent remained in the pane")
            assert tmux("display-message", "-p", "-t", pane, "#{pane_id}") == pane
            tmux("set-option", "-pt", pane, "@pane_role", "sidebar")
            assert close(pane).returncode != 0
            tmux("set-option", "-pu", "-t", pane, "@pane_role")
            closed = close(pane)
            assert closed.returncode == 0, closed.stderr
            assert set(tmux("list-panes", "-aF", "#{pane_id}").splitlines()) == {first, second}

            for fixture, expected, allowed in (
                ("  Hooks need review\n  1 hook is new or changed.\n\n"
                 "› 1. Review hooks\n  2. Trust all and continue\n"
                 "  3. Continue without trusting (hooks won't run)\n\n"
                 "  enter confirm · esc skip\n", "codex-hook-review", True),
                ("\n" * 55 + "Would you like to run this command?\n"
                 "Allow this action?\n", "codex-approval", False),
            ):
                pane = tmux("new-window", "-dPF", "#{pane_id}", "-t", "observe", "exec /bin/sh -i")
                tmux("resize-window", "-t", pane, "-x", "120", "-y", "76")
                screen = r"\033[2J\033[H" + fixture.replace("\n", r"\n")
                tmux("send-keys", "-t", pane, "-l",
                     "printf %b " + shlex.quote(screen) + "; " + shlex.quote(agent))
                tmux("send-keys", "-t", pane, "Enter")
                for _ in range(40):
                    row = next((item for item in observe()["agents"] if item["target"]["pane_id"] == pane), None)
                    if row and row["display_state"] == "blocked" and row["rule_id"] == expected:
                        break
                    time.sleep(.05)
                else:
                    raise AssertionError(row)
                if allowed:
                    viewport = subprocess.check_output(
                        ["tmux", "-S", socket, "capture-pane", "-pt", pane],
                        env=env, text=True, timeout=5,
                    )
                    assert "Hooks need review" in viewport and not any(
                        line.strip() for line in viewport.splitlines()[-40:]
                    ), viewport
                result = close(pane)
                assert (result.returncode == 0) == allowed, result
                if not allowed:
                    assert "Only idle or done" in result.stderr, result
                    blocked_window = tmux("display-message", "-p", "-t", pane, "#{window_id}")
                    result = close_group(session, pane, blocked_window)
                    assert result.returncode != 0 and "Only idle or done" in result.stderr, result
                    assert close_group(session, pane).returncode != 0
                    assert close(pane, row["instance_id"]).returncode == 0
                    tmux("kill-pane", "-t", pane)
            agy = root / "agy"
            shutil.copy2(agent, agy)
            for height in (76, 42):
                pane = tmux("new-window", "-dPF", "#{pane_id}", "-t", "observe", "exec /bin/sh -i")
                tmux("resize-window", "-t", pane, "-x", "120", "-y", str(height))
                bar = "─" * 120
                footer = "? for shortcuts              auto · Gemini 4 Neon · high"
                screen = r"\033[2J\033[H" + r"\n".join((bar, "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)", bar, footer))
                tmux("send-keys", "-t", pane, "-l",
                     "printf %b " + shlex.quote(screen) + "; exec " + shlex.quote(str(agy)))
                tmux("send-keys", "-t", pane, "Enter")
                for _ in range(40):
                    row = next((item for item in observe()["agents"] if item["target"]["pane_id"] == pane), None)
                    if row:
                        break
                    time.sleep(.05)
                assert row and row["kind"] == "antigravity", row
                viewport = subprocess.check_output(
                    ["tmux", "-S", socket, "capture-pane", "-pt", pane],
                    env=env, text=True, timeout=5,
                )
                sample = "\n".join(viewport.splitlines()[-40:])
                assert footer in viewport and (footer in sample) == (height == 42)
                assert "Auto mode:" not in sample
                assert row["display_state"] == "idle" and row["rule_id"] == "agy-idle", row
                tmux("kill-pane", "-t", pane)

            spare, shell = tmux("new-session", "-d", "-s", "spare", "-PF",
                                "#{session_id} #{pane_id}", "exec /bin/sh -i").split()
            assert close_group(spare, shell, key="1.2.3.4").returncode != 0
            window_id, extra = tmux("new-window", "-d", "-t", spare, "-PF",
                                    "#{window_id} #{pane_id}", "exec /bin/sh -i").split()
            tmux("link-window", "-s", spare + ":" + window_id, "-t", session + ":")
            assert close_group(spare, extra, window_id).returncode != 0
            unlinked = close_group(spare, extra, window_id, linked=True)
            assert unlinked.returncode == 0, unlinked.stderr
            assert window_id in tmux("list-windows", "-t", session, "-F", "#{window_id}").splitlines()
            assert window_id not in tmux("list-windows", "-t", spare, "-F", "#{window_id}").splitlines()
            closed_window = close_group(session, extra, window_id)
            assert closed_window.returncode == 0, closed_window.stderr
            assert window_id not in tmux("list-windows", "-t", session, "-F", "#{window_id}").splitlines()
            tmux("link-window", "-s", session + ":" + window, "-t", spare + ":")
            closed_session = close_group(spare, shell)
            assert closed_session.returncode == 0, closed_session.stderr
            assert spare not in tmux("list-sessions", "-F", "#{session_id}").splitlines()
            assert window in tmux("list-windows", "-t", session, "-F", "#{window_id}").splitlines()
            retained, dead = tmux("new-session", "-d", "-s", "retained", "-PF",
                                  "#{session_id} #{pane_id}", "exec /bin/sh -i").split()
            tmux("set-option", "-wt", dead, "remain-on-exit", "on")
            tmux("send-keys", "-t", dead, "exit", "Enter")
            for _ in range(40):
                if tmux("display-message", "-p", "-t", dead, "#{pane_dead}") == "1":
                    break
                time.sleep(.05)
            else:
                raise AssertionError("the exited pane was not retained")
            closed = close_group(retained, dead)
            assert closed.returncode == 0, closed.stderr
            assert retained not in tmux("list-sessions", "-F", "#{session_id}").splitlines()
            native_panes = {}
            for command, kind in (("pi", "pi"), ("agy", "antigravity")):
                executable = root / command
                shutil.copyfile(agent, executable)
                executable.chmod(0o700)
                pane = tmux("new-window", "-dPF", "#{pane_id}", "-t", session, str(executable))
                native_panes[pane] = kind
            claude = root / "claude/versions/2.1.241"
            claude.parent.mkdir(parents=True)
            shutil.copyfile(agent, claude)
            claude.chmod(0o700)
            launcher = root / "native-bin/claude"
            launcher.parent.mkdir()
            launcher.symlink_to(claude)
            pane = tmux("new-window", "-dPF", "#{pane_id}", "-t", session, str(launcher))
            native_panes[pane] = "claude"
            node = shutil.which("node")
            if node:
                script = root / "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
                script.parent.mkdir(parents=True)
                script.write_text("setInterval(() => {}, 1000);")
                npm_bin = root / "npm/bin/pi"
                npm_bin.parent.mkdir(parents=True)
                npm_bin.symlink_to(script)
                pane = tmux("new-window", "-dPF", "#{pane_id}", "-t", session, node, str(npm_bin))
                native_panes[pane] = "pi"
                unrelated = root / "pi.js"
                unrelated.write_text("setInterval(() => {}, 1000);")
                titled = tmux("new-window", "-dPF", "#{pane_id}", "-t", session, node, "-e",
                              "process.title = 'pi'; setInterval(() => {}, 1000);")
                native_panes[titled] = "pi"
                ignored = tmux("new-window", "-dPF", "#{pane_id}", "-t", session, node, str(unrelated))
            for _ in range(40):
                view = observe("--sidebar")
                rows = {row["target"]["pane_id"]: row for row in view["agents"]}
                if native_panes.keys() <= rows.keys():
                    break
                time.sleep(.05)
            else:
                raise AssertionError(view)
            if node:
                assert ignored not in rows, rows
            sidebar_ids = {row.get("id") for row in view["sidebar"]["agentRows"]}
            for pane, kind in native_panes.items():
                row = rows[pane]
                assert row["kind"] == kind and row["instance_id"] in sidebar_ids, row
                if kind in {"pi", "antigravity"}:
                    assert row["display_state"] == "unknown", row
                    assert close(pane).returncode != 0
                    assert close(pane, row["instance_id"]).returncode == 0
            if node:
                wrapper = root / "codex"
                wrapper.write_text(
                    "const {spawn} = require('node:child_process');\n"
                    "const child = spawn(process.argv[2], [], {detached: true, stdio: 'ignore'});\n"
                    "child.once('spawn', () => console.log('› Ask Codex to do anything'));\n"
                    "const stop = () => { child.kill(); process.exit(0); };\n"
                    "process.once('SIGTERM', stop); process.once('SIGHUP', stop);\n"
                    "setInterval(() => {}, 1000);\n"
                )
                group_pane = tmux("new-window", "-dPF", "#{pane_id}", "-t", session, node, str(wrapper), agent)
                for _ in range(40):
                    row = next((item for item in observe()["agents"] if item["target"]["pane_id"] == group_pane), None)
                    if row and row["display_state"] == "idle":
                        break
                    time.sleep(.05)
                else:
                    raise AssertionError(row)
                refused = close(group_pane)
                assert refused.returncode != 0 and "Only idle or done" in refused.stderr, refused
                exact = close(group_pane, row["instance_id"])
                assert exact.returncode == 0, exact.stderr
                for _ in range(40):
                    if not any(item["target"]["pane_id"] == group_pane for item in observe()["agents"]):
                        break
                    time.sleep(.05)
                else:
                    raise AssertionError("the confirmed process remained active")
            opencode = root / "opencode"
            shutil.copyfile(agent, opencode)
            opencode.chmod(0o700)
            trae = root / "traex"
            shutil.copyfile(agent, trae)
            trae.chmod(0o700)
            trae_home = root / "profile home"
            trae_cli = root / "profile cli"
            picker = (Path(__file__).resolve().parents[1] / "web/test/fixtures/trae-sign-in.txt").read_text()
            editor = "  ┃\n  ┃  Build · Fixture model\n  ╹" + "▀" * 45 + "\n"
            for command, screen, expected, allowed in (
                ("opencode", editor, "opencode-framed-composer", True),
                ("opencode", editor + "  • working · esc interrupt\n", "opencode-working", False),
                ("pi", "────────────────────\n\n────────────────────\n/tmp/fixture\n"
                 "↑7.5k 0.0%/200k (auto)      Fixture Model\n", "pi-idle", True),
                ("agy", "  ⎿ Eligibility check failed: Your current account is not eligible\n",
                 "agy-ineligible", True),
                ("agy", "Do you trust the contents of this project?\nYes, I trust this folder\n",
                 "agy-trust", False),
                ("traex", picker, "trae-authentication", True),
                ("traex", picker + "\n❯ Draft about sign-in\n", "trae-idle", True),
            ):
                pane = tmux("new-window", "-dPF", "#{pane_id}", "-t", session, "exec /bin/sh -i")
                terminal = r"\033[2J\033[H" + screen.replace("\n", r"\n")
                launch = shlex.quote(str(root / command))
                if command == "traex":
                    launch = (f"HOME={shlex.quote(str(trae_home))} TRAECLI_HOME={shlex.quote(str(trae_cli))} "
                              f"TRAE_HOME=relative TRAE_TOKEN=fixture-secret {launch}")
                tmux("send-keys", "-t", pane, "-l",
                     "printf %b " + shlex.quote(terminal) + "; " + launch)
                tmux("send-keys", "-t", pane, "Enter")
                for _ in range(40):
                    row = next((item for item in observe()["agents"] if item["target"]["pane_id"] == pane), None)
                    if row and row.get("rule_id") == expected:
                        break
                    time.sleep(.05)
                else:
                    raise AssertionError((expected, row))
                if expected == "trae-authentication":
                    assert row["display_state"] == "blocked" and row["reason_category"] == "authentication", row
                    fingerprint = row["process"]
                    def profiles(*identities):
                        return json.loads(subprocess.check_output(
                            [core, "web-trae-profiles"], env=env, input=json.dumps(identities), text=True, timeout=5
                        ))

                    assert profiles(fingerprint, agents[first]["process"]) == {
                        str(fingerprint["pid"]): {"HOME": str(trae_home), "TRAECLI_HOME": str(trae_cli)}
                    }
                    clock = "proc_start_ticks" if "proc_start_ticks" in fingerprint else "started_at_ticks"
                    assert profiles({**fingerprint, clock: fingerprint[clock] + 1}) == {}
                    assert profiles({**fingerprint, "executable": str(root / "other-trae")}) == {}
                if command == "agy" and allowed and sys.platform.startswith("linux"):
                    renamed = (root / command).rename(root / "agy.12345.old")
                    changed = next((item for item in observe()["agents"] if item["target"]["pane_id"] == pane), None)
                    renamed.rename(root / command)
                    assert changed and changed.get("rule_id") == expected, changed
                if not allowed:
                    result = close(pane)
                    assert result.returncode != 0, (command, expected, result)
                result = close(pane, row["instance_id"])
                assert result.returncode == 0, (command, expected, result)
                tmux("kill-pane", "-t", pane)
            assert not list(runtime.iterdir()), list(runtime.iterdir())
            assert not (root / "state").exists()
            if node:
                helper = root / "state/tmux-agent-workbench/dsh-live/terminal.mjs"
                helper.parent.mkdir(parents=True)
                helper.write_text("console.log('DeepSeek Harness: no API key for provider\\n\\nDeepSeek >');"
                                  "setInterval(() => {}, 1000);")
                entry = root / "node_modules/@deepseek-ai/dsh/lib/bin.js"
                entry.parent.mkdir(parents=True)
                entry.touch()
                pane = tmux("new-window", "-dPF", "#{pane_id}", "-t", session,
                            node, str(helper), str(entry))
                for _ in range(40):
                    row = next((item for item in observe()["agents"] if item["target"]["pane_id"] == pane), None)
                    if row and row.get("rule_id") == "dsh-authentication":
                        break
                    time.sleep(.05)
                else:
                    raise AssertionError(row)
                assert row["kind"] == "dsh" and row["display_state"] == "blocked", row
                result = close(pane, row["instance_id"])
                assert result.returncode == 0, result.stderr
            print("PASS read-only inventory and guarded close target exact live tmux panes")
        finally:
            subprocess.run(["tmux", "-S", socket, "kill-server"], env=env, check=False,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)


if __name__ == "__main__":
    main()
