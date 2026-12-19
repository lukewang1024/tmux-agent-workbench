"""Exercise Workbench Agent renames against a disposable tmux server."""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import fcntl
import json
import os
import shutil
import subprocess
import sys
import tempfile
import uuid


def main():
    core, agent = (str(Path(arg).resolve()) for arg in sys.argv[1:])
    with tempfile.TemporaryDirectory(prefix="wb-rename-") as temporary:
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
            "CODEX_HOME": str(root / "codex"),
            "CLAUDE_CONFIG_DIR": str(root / "claude-data"),
            "WORKBENCH_FIXTURE_SECONDS": "120",
        }
        env.pop("TMUX", None)
        env.pop("TMUX_PANE", None)

        def tmux(*args):
            return subprocess.check_output(
                ["tmux", "-u", "-S", socket, *args], env=env, text=True, timeout=5
            ).rstrip("\n")

        def snapshot():
            return json.loads(subprocess.check_output(
                [core, "snapshot", "--observe", "--json", "--sidebar"], env=env, text=True, timeout=10
            ))

        def context(pane):
            pattern = ("#{session_id}\t#{window_id}\t#{pid}.#{start_time}.#{pane_id}.#{pane_pid}"
                       "\t#{@workbench_direction_rename_revision}\t#{@workbench_direction}\t#{window_name}")
            session, window, key, revision, direction, name = tmux(
                "display-message", "-p", "-t", pane, pattern
            ).split("\t")
            return {
                "session": session, "window": window, "pane": pane, "key": key.replace("%", ""),
                "windowName": name, "revision": revision or None, "direction": direction,
                "agent": agent_ids[pane],
            }

        def rename(context, title):
            return subprocess.run([core, "web-rename-agent"], input=json.dumps({**context, "title": title}),
                                  env=env, capture_output=True, text=True, timeout=5)

        def name(pane):
            return tmux("display-message", "-p", "-t", pane, "#{window_name}")

        try:
            direction = str(uuid.uuid4())
            owner = tmux("-f", "/dev/null", "new-session", "-ds", "Direction", "-n", "Owner",
                         "-PF", "#{pane_id}", agent)
            session = tmux("display-message", "-p", "-t", owner, "#{session_id}")
            tmux("set-option", "-t", session, "@workbench_direction", direction)
            tmux("set-option", "-p", "-t", owner, "@workbench_direction_expert", direction)
            executor = tmux("new-window", "-d", "-t", session, "-n", "Executor", "-PF", "#{pane_id}", agent)
            worker = tmux("split-window", "-d", "-t", owner, "-PF", "#{pane_id}", agent)
            for option, value in [("@agent_team_role", "worker"), ("@workbench_direction_parent", owner)]:
                tmux("set-option", "-p", "-t", worker, option, value)
            claude = root / "claude"
            shutil.copy2(agent, claude)
            other = tmux("new-session", "-ds", "Another direction", "-n", "Other Owner", "-PF", "#{pane_id}", str(claude))
            other_session = tmux("display-message", "-p", "-t", other, "#{session_id}")
            other_direction = str(uuid.uuid4())
            tmux("set-option", "-t", other_session, "@workbench_direction", other_direction)
            tmux("set-option", "-p", "-t", other, "@workbench_direction_expert", other_direction)
            threads = {pane: str(uuid.uuid4()) for pane in (owner, executor, worker, other)}
            for pane, thread in threads.items():
                tmux("set-option", "-p", "-t", pane, "@workbench_direction_thread", thread)
            codex_source = Path(env["CODEX_HOME"]) / "session_index.jsonl"
            claude_source = Path(env["CLAUDE_CONFIG_DIR"]) / "projects" / "fixture.jsonl"
            provider_sources = {
                codex_source: json.dumps({"id": threads[owner], "thread_name": "Codex provider name"}) + "\n",
                claude_source: json.dumps({"sessionId": threads[other], "type": "custom-title", "customTitle": "Claude provider name"}) + "\n",
            }
            for source, content in provider_sources.items():
                source.parent.mkdir(parents=True)
                source.write_text(content)
            tmux("send-keys", "-t", owner, "-l", "Unsaved native input")
            pane_layout = "#{session_id}|#{session_name}|#{window_id}|#{pane_id}|#{pane_pid}|#{pane_active}|#{automatic-rename}|#{@workbench_direction}|#{@workbench_direction_parent}|#{@workbench_direction_thread}"
            before = tmux("list-panes", "-a", "-F", pane_layout)
            draft = tmux("capture-pane", "-p", "-t", owner)
            assert "Unsaved native input" in draft
            initial = snapshot()
            agent_ids = {row["target"]["pane_id"]: row["instance_id"] for row in initial["agents"]}
            owner_start = context(owner)
            executor_start = context(executor)
            special = "Owner's 文档, {release} #S | $50 \\review"
            window_special = special.replace("\\", "\\\\")
            result = rename(owner_start, special)
            assert result.returncode == 0, result.stderr
            assert name(owner) == window_special, name(owner)
            assert tmux("display-message", "-p", "-t", owner, "#{session_name}") == "Direction"

            result = rename(context(worker), "Team Executor")
            assert result.returncode == 0, result.stderr
            assert name(owner) == window_special
            result = rename(executor_start, special)
            assert result.returncode == 0, result.stderr
            assert name(executor) == window_special
            other_start = context(other)
            result = rename({**other_start, "direction": direction}, "Wrong direction")
            assert result.returncode != 0 and "name changed" in result.stderr, result.stderr
            assert context(other) == other_start
            result = rename(other_start, "Other Owner review")
            assert result.returncode == 0, result.stderr
            assert name(other) == "Other Owner review"

            fresh = snapshot()
            observed = {row["target"]["pane_id"]: row for row in fresh["agents"]}
            assert observed[owner]["direction_manual_title"] == special, observed[owner]
            assert observed[executor]["direction_manual_title"] == special, observed[executor]
            assert observed[worker]["direction_manual_title"] == "Team Executor", observed[worker]
            assert observed[other]["kind"] == "claude"
            assert observed[other]["direction_manual_title"] == "Other Owner review", observed[other]
            assert {row["target"]["pane_id"]: row["instance_id"] for row in fresh["agents"]} == agent_ids
            assert tmux("list-panes", "-a", "-F", pane_layout) == before
            assert tmux("capture-pane", "-p", "-t", owner) == draft
            assert all(source.read_text() == content for source, content in provider_sources.items())

            original = context(executor)
            for invalid in (" ", "x" * 65, "line\nbreak", "#{window_name}", "#[]", "part; part"):
                result = rename(original, invalid)
                assert result.returncode != 0 and "1–64 characters" in result.stderr, result.stderr
                assert context(executor) == original

            with ThreadPoolExecutor(max_workers=2) as pool:
                attempts = list(pool.map(lambda title: rename(original, title), ("First edit", "Second edit")))
            assert sorted(result.returncode == 0 for result in attempts) == [False, True], attempts
            assert "name changed" in next(result.stderr for result in attempts if result.returncode)
            winner = next(json.loads(result.stdout)["title"] for result in attempts if result.returncode == 0)
            assert name(executor) == winner

            current = context(owner)
            tmux("rename-window", "-t", owner, "Later tmux edit")
            result = rename(current, "Stale editor")
            assert result.returncode != 0 and "name changed" in result.stderr, result.stderr
            assert name(owner) == "Later tmux edit"
            current = context(owner)
            lock, = runtime.rglob(f"task-title-*-{current['window'][1:]}.lock")
            with lock.open("r+") as handle:
                fcntl.flock(handle, fcntl.LOCK_EX)
                result = rename(current, "Locked edit")
                assert result.returncode != 0 and "title is being checked" in result.stderr, result.stderr
            assert context(owner) == current
        finally:
            subprocess.run(["tmux", "-S", socket, "kill-server"], env=env, timeout=5, capture_output=True)


if __name__ == "__main__":
    main()
