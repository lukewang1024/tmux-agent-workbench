"""A native AGY must not inherit an earlier ACP wrapper's pane state."""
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
    core = str(Path(sys.argv[1]).resolve())
    with tempfile.TemporaryDirectory(prefix="wb-agy-title-") as temporary:
        root = Path(temporary)
        socket = str(root / "tmux.sock")
        binary = root / "agy.real"
        shutil.copy2(shutil.which("sleep"), binary)
        runtime = root / "runtime"
        runtime.mkdir(mode=0o700)
        env = {**os.environ, "TMUX_AGENT_WORKBENCH_TMUX_SOCKET": socket,
               "XDG_CONFIG_HOME": str(root / "config"), "XDG_STATE_HOME": str(root / "state"),
               "XDG_RUNTIME_DIR": str(runtime)}
        env.pop("TMUX", None)
        env.pop("TMUX_PANE", None)

        def tmux(*args):
            return subprocess.check_output(["tmux", "-S", socket, *args], env=env, text=True, timeout=5).strip()

        def launch(name, footer):
            screen = "────────────\n> \n────────────\n" + footer + "\n"
            command = "printf %s " + shlex.quote(screen) + "; exec " + shlex.quote(str(binary)) + " 120"
            pane = tmux("-f", "/dev/null", "new-session", "-d", "-s", name, "-x", "80", "-y", "20",
                        "-P", "-F", "#{pane_id}", "sh", "-c", command)
            tmux("select-pane", "-t", pane, "-T", "Workbench antigravity Idle")
            return pane

        try:
            running = launch("running", "esc to cancel  auto · Gemini Neon · high")
            idle = launch("idle", "? for shortcuts  auto · Gemini Neon · high")
            background = launch("background", "  ● [17:53:04] check-api running\n"
                                "  ● [17:52:54] check-worker running\n────────────\n"
                                "? for shortcuts  auto · Gemini Neon · high · 2 task(s) · /tasks")
            wrapper = None
            if shutil.which("node"):
                helper = root / "state/tmux-agent-workbench/agy-acp/terminal.mjs"
                helper.parent.mkdir(parents=True)
                helper.write_text("setInterval(() => {}, 1000);\n")
                wrapper = tmux("new-session", "-d", "-s", "wrapper", "-P", "-F", "#{pane_id}",
                               "node", str(helper), "agy")
                tmux("select-pane", "-t", wrapper, "-T", "Workbench antigravity Working")
            deadline = time.monotonic() + 10
            while True:
                snapshot = json.loads(subprocess.check_output([core, "snapshot", "--observe", "--json"], env=env, text=True, timeout=15))
                agents = {item["target"]["pane_id"]: item for item in snapshot["agents"]}
                if running in agents and idle in agents and background in agents and (not wrapper or wrapper in agents):
                    break
                if time.monotonic() >= deadline:
                    raise AssertionError("isolated native AGY fixtures not discovered")
                time.sleep(.1)
            assert agents[running]["base_state"] == "working", agents[running]
            assert agents[idle]["base_state"] == "idle", agents[idle]
            assert agents[running]["rule_id"] == "agy-working-footer", agents[running]
            assert agents[idle]["rule_id"] == "agy-idle", agents[idle]
            assert agents[background]["base_state"] == "idle", agents[background]
            assert agents[background]["display_state"] == "background", agents[background]
            assert agents[background]["background_tasks"] == 2, agents[background]
            assert "background_tasks" not in agents[idle]
            if wrapper:
                assert agents[wrapper]["base_state"] == "working", agents[wrapper]
                assert agents[wrapper]["rule_id"] == "acp-working", agents[wrapper]
            print("PASS native AGY ignores a stale ACP title for working, background and idle panes")
        finally:
            subprocess.run(["tmux", "-S", socket, "kill-server"], env=env, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=10)


if __name__ == "__main__":
    main()
