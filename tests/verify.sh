#!/bin/sh
# Full P1 regression suite; the required P0 gate is tests/p0.sh.
set -eu
repo=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$repo"
export TMUX_AGENT_WORKBENCH_WEB_DIR="$repo/web"
python_runner="$repo/tests/python.sh"
# Snapshot and team tests invoke the core before the later cargo test step.
cargo build --locked --bin tmux-agent-workbench
"$python_runner" "$repo/tests/macos-spawn-events.py" "$repo/target/debug/tmux-agent-workbench"
cargo build --locked --example codex
"$python_runner" "$repo/tests/snapshot-observe.py" "$repo/target/debug/tmux-agent-workbench" "$repo/target/debug/examples/codex"
"$python_runner" "$repo/tests/direction-rename.py" "$repo/target/debug/tmux-agent-workbench" "$repo/target/debug/examples/codex"
if [ "$(uname -s)" = Darwin ]; then
  "$python_runner" "$repo/tests/low-process-churn.py" "$repo/target/debug/tmux-agent-workbench"
fi
"$python_runner" -B -m unittest discover -s tests -p test_codex_usage.py
"$python_runner" -B -m unittest discover -s tests -p test_release_prepare.py
"$python_runner" -B -m unittest discover -s tests -p test_botmux.py
"$python_runner" -B -m unittest discover -s tests -p test_daemon_fixture.py
"$python_runner" -B -m unittest discover -s tests -p test_host_metrics.py
"$python_runner" -B -m unittest discover -s tests -p test_reorganise.py
"$python_runner" -B -m unittest discover -s tests -p test_task_windows.py
"$python_runner" -B -m unittest discover -s tests -p test_team_resurrection.py
"$python_runner" -B -m unittest discover -s tests -p test_assistant_resurrection.py
"$python_runner" -B -m unittest discover -s tests -p test_assistant_admin.py
"$python_runner" -B -m unittest discover -s tests -p test_legacy_state_migration.py
sh tests/assistant-sessions.sh
sh test/test-resolve-session.sh
if command -v bash >/dev/null 2>&1; then
  bash --posix test/test-resolve-session.sh
fi
"$python_runner" -B -m unittest discover -s test -p 'test_host_metrics*.py'
"$python_runner" tests/daemon-startup.py
"$python_runner" tests/status-prefix-mouse.py
cargo fmt --check
cargo test --locked
"$python_runner" tests/client-open-url.py
"$python_runner" tests/client-open-url-routing.py target/debug/tmux-agent-workbench
"$python_runner" tests/client-daemon-timeouts.py
"$python_runner" tests/client-rolling-upgrade.py target/debug/tmux-agent-workbench
"$python_runner" tests/client-notifications.py
"$python_runner" tests/native-notification-policy.py target/debug/tmux-agent-workbench target/debug/examples/codex
"$python_runner" tests/client-resume.py target/debug/tmux-agent-workbench
"$python_runner" tests/client-window-resize.py target/debug/tmux-agent-workbench
sh tests/integration-tmux.sh
sh tests/relay-pairing.sh
sh tests/install.sh
