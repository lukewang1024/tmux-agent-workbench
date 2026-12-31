#!/bin/sh
set -eu

repo=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
python_runner="$repo/tests/python.sh"
binary=$repo/target/debug/tmux-agent-workbench
test_root=$(mktemp -d "${TMPDIR:-/tmp}/workbench-v2-test.XXXXXX")
socket=$test_root/tmux.sock

cleanup()
{
  if [ -f "$test_root/local-focus.log" ]; then
    set +x
    exec 2>&9
    printf '%s\n' 'Local focus failure trace:' >&2
    tail -100 "$test_root/local-focus.log" >&2
    tmux -S "$socket" list-clients -F '#{client_name} #{client_width} #{session_id} #{pane_id}' >&2 || true
    tmux -S "$socket" list-panes -a -F '#{pane_id} #{pane_active} #{window_zoomed_flag} #{@responsive_auto_zoom}' >&2 || true
  fi
  tmux -S "$socket" kill-server >/dev/null 2>&1 || true
  if [ -n "${socket_bootstrap:-}" ]; then
    tmux -S "$socket_bootstrap" kill-server >/dev/null 2>&1 || true
  fi
  rm -rf "$test_root"
}
trap cleanup EXIT HUP INT TERM

wait_sidebar_state()
{
  sidebar_target=$1
  sidebar_expected=$2
  sidebar_tries=0
  while :; do
    if tmux -S "$socket" list-panes -t "$sidebar_target" -F '#{@pane_role}' | \
      grep '^sidebar$' >/dev/null; then
      [ "$sidebar_expected" = present ] && return 0
    else
      [ "$sidebar_expected" = absent ] && return 0
    fi
    sidebar_tries=$((sidebar_tries + 1))
    if [ "$sidebar_tries" -ge 100 ]; then
      printf 'Sidebar state timeout: target=%s expected=%s\n' "$sidebar_target" "$sidebar_expected" >&2
      tmux -S "$socket" list-clients -F '#{client_name} #{client_width} #{window_id}' >&2 || true
      tmux -S "$socket" list-panes -t "$sidebar_target" -F '#{pane_id} #{@pane_role} #{window_width} #{@sidebar_user_hidden}' >&2 || true
      return 1
    fi
    sleep 0.1
  done
}

wait_window_option()
{
  option_target=$1
  option_format=$2
  option_expected=$3
  option_tries=0
  while [ "$(tmux -S "$socket" display-message -p -t "$option_target" "$option_format")" != "$option_expected" ]; do
    option_tries=$((option_tries + 1))
    [ "$option_tries" -lt 40 ] || return 1
    sleep 0.05
  done
}

export XDG_CONFIG_HOME="$test_root/config"
export XDG_STATE_HOME="$test_root/state"
export XDG_CACHE_HOME="$test_root/cache"
export XDG_RUNTIME_DIR="$test_root/runtime"
export TMUX_AGENT_WORKBENCH_TMUX_SOCKET="$socket"
export TMUX_AGENT_WORKBENCH_BIN="$binary"

# Integration fixtures must never send notifications or play audio on the host.
api_mock_bin=$test_root/api-mock-bin
mkdir -p "$api_mock_bin"
for api_command in termux-notification termux-media-player termux-vibrate termux-toast; do
  printf '%s\n' '#!/bin/sh' 'exit 0' > "$api_mock_bin/$api_command"
  chmod +x "$api_mock_bin/$api_command"
done
export PATH="$api_mock_bin:$PATH"

# Closing a responsive popup by HUP/INT is a successful user action. Preserve
# other display-popup failures so tmux still reports real launcher errors.
responsive_mock_bin=$test_root/responsive-mock-bin
mkdir -p "$responsive_mock_bin"
ln -s "$repo/tests/fixtures/fake-responsive-tmux" "$responsive_mock_bin/tmux"
for responsive_status in 129 130; do
  MOCK_POPUP_STATUS=$responsive_status \
    PATH="$responsive_mock_bin:$PATH" \
    TMUX_AGENT_WORKBENCH_BIN="$repo/tests/fixtures/fake-responsive-core" \
    "$repo/bin/wb-responsive" @1 /dev/pts/8
done
if MOCK_POPUP_STATUS=7 \
  PATH="$responsive_mock_bin:$PATH" \
  TMUX_AGENT_WORKBENCH_BIN="$repo/tests/fixtures/fake-responsive-core" \
  "$repo/bin/wb-responsive" @1 /dev/pts/8; then
  exit 1
fi

# Socket path shortening can leave the configured shell runtime uncreated.
# Maintenance must initialize it and release its lock if the client vanished.
responsive_runtime=$test_root/long-runtime-parent-that-the-core-may-not-create/runtime
[ ! -e "$responsive_runtime" ]
# A server-side session-window-changed hook has no client to maintain.
XDG_RUNTIME_DIR="$responsive_runtime" PATH="$responsive_mock_bin:$PATH" \
  "$repo/bin/workbench-responsive-maintain" "$repo/tests/fixtures/fake-responsive-core" ""
[ ! -e "$responsive_runtime" ]
XDG_RUNTIME_DIR="$responsive_runtime" PATH="$responsive_mock_bin:$PATH" \
  "$repo/bin/workbench-responsive-maintain" "$repo/tests/fixtures/fake-responsive-core" /dev/pts/missing
[ -d "$responsive_runtime" ]
[ ! -d "$responsive_runtime/workbench-responsive-12345-_dev_pts_missing.lock" ]

cargo build --quiet --manifest-path "$repo/Cargo.toml" --bin tmux-agent-workbench
"$python_runner" "$repo/tests/menu-termux-tap.py" "$binary"
"$python_runner" "$repo/tests/status-menu-mouse.py" "$binary"
cargo build --quiet --manifest-path "$repo/Cargo.toml" --example codex
"$python_runner" "$repo/tests/session-projections.py" "$binary" "$repo/target/debug/examples/codex"
"$python_runner" "$repo/tests/task-placement.py" "$binary" "$repo/target/debug/examples/codex"
"$python_runner" "$repo/tests/auto-split.py" "$binary" "$repo/target/debug/examples/codex"
"$python_runner" "$repo/tests/auto-split.py" "$binary" "$repo/target/debug/examples/codex" --daemon-auto-split-off
"$python_runner" "$repo/tests/auto-split.py" "$binary" "$repo/target/debug/examples/codex" --incoming-claude
"$python_runner" "$repo/tests/auto-split.py" "$binary" "$repo/target/debug/examples/codex" --incoming-trae
"$python_runner" "$repo/tests/auto-split.py" "$binary" "$repo/target/debug/examples/codex" --incoming-opencode
if command -v node >/dev/null 2>&1; then
  node "$repo/tests/opencode-plugin.mjs"
  node "$repo/tests/opencode-v2-plugin.mjs"
fi
"$python_runner" "$repo/tests/opencode-launch.py"
"$python_runner" "$repo/tests/auto-split-concurrent.py" "$binary" "$repo/target/debug/examples/codex"
"$python_runner" "$repo/tests/switcher.py" "$binary"
"$python_runner" "$repo/tests/task-titles.py" "$binary" "$repo/target/debug/examples/codex"
"$python_runner" "$repo/tests/task-title-exit.py" "$binary" "$repo/target/debug/examples/codex"
"$python_runner" "$repo/tests/sidebar-mouse.py" "$binary"
"$python_runner" "$repo/tests/sidebar-status.py" "$binary"
"$python_runner" "$repo/tests/sidebar-focus.py" "$binary" en
"$python_runner" "$repo/tests/sidebar-focus.py" "$binary" en --menus
"$python_runner" "$repo/tests/sidebar-focus.py" "$binary" zh
"$python_runner" "$repo/tests/sidebar-views.py" "$binary" en
"$python_runner" "$repo/tests/sidebar-views.py" "$binary" zh
WORKBENCH_TEST_SIDEBAR_WIDTH=26 "$python_runner" "$repo/tests/sidebar-views.py" "$binary" en
WORKBENCH_TEST_SIDEBAR_WIDTH=26 "$python_runner" "$repo/tests/sidebar-views.py" "$binary" zh
"$python_runner" "$repo/tests/sidebar-assistant.py" "$binary"
"$python_runner" "$repo/tests/sidebar-team.py" "$binary"
"$python_runner" "$repo/tests/sidebar-upgrade.py" "$binary"
"$python_runner" "$repo/tests/sidebar-naming.py" "$binary"
tmux -f "$repo/tests/fixtures/tmux.conf" -S "$socket" \
  new-session -d -s workbench-test -x 140 -y 40

"$binary" daemon ensure >/dev/null
first_pid=$("$binary" daemon status | sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p')
"$binary" daemon ensure >/dev/null
second_pid=$("$binary" daemon status | sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p')
[ -n "$first_pid" ] && [ "$first_pid" = "$second_pid" ]

# Lifecycle hooks may fire before the asynchronous plugin startup has created
# its socket, or after a daemon crash. `wake` must recover the daemon rather
# than returning a tmux run-shell failure.
"$binary" daemon stop >/dev/null
tries=0
while "$binary" daemon status >/dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || exit 1
  sleep 0.05
done
"$binary" daemon wake
"$binary" daemon status >/dev/null

"$binary" snapshot --json | grep '"schema_version": 1' >/dev/null

# Theme refresh resumes an idle thread without a new hook or submitted prompt.
printf '%s\n' 'integration phase: hookless theme resume'
"$python_runner" - "$binary" "$socket" "$repo/target/debug/examples/codex" <<'PYTEST'
import json
import subprocess
import sys
import time

binary, socket, fixture = sys.argv[1:]
thread = "01a153e9-75cb-7151-99f4-2ab4d9ffeed7"
title = "codex | Ready | 01a153e9-75cb-7151-99f4-2ab4d..."

def tmux(*args):
    return subprocess.check_output(["tmux", "-S", socket, *args], text=True).strip()

def wait_agent(pane, previous=None):
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        snapshot = json.loads(subprocess.check_output([binary, "snapshot", "--json"]))
        agents = [a for a in snapshot["agents"] if a["target"]["pane_id"] == pane]
        if len(agents) == 1:
            agent = agents[0]
            if (not agent["exited"] and agent["base_state"] == "idle"
                    and agent["state_source"] == "screen"
                    and agent["instance_id"] != previous):
                assert not agent.get("attention")
                assert not agent.get("hook_session_id")
                return agent["instance_id"]
        time.sleep(0.1)
    raise AssertionError(("theme resume left duplicate rows", agents))

tmux("new-session", "-d", "-s", "theme-resume", "env",
     "WORKBENCH_FIXTURE_SECONDS=90", "WORKBENCH_FIXTURE_TITLE=" + title, fixture)
try:
    pane = tmux("display-message", "-p", "-t", "theme-resume", "#{pane_id}")
    previous = wait_agent(pane)
    # Let the daemon observe the exited process before resuming the thread.
    tmux("respawn-pane", "-k", "-t", pane, "sleep 90")
    time.sleep(1.5)
    tmux("respawn-pane", "-k", "-t", pane, "env",
         "WORKBENCH_FIXTURE_SECONDS=90", "WORKBENCH_FIXTURE_TITLE=" + title,
         fixture, "resume", thread)
    wait_agent(pane, previous)
finally:
    tmux("kill-session", "-t", "theme-resume")
print("PASS hookless idle resume removes old completion without a prompt")
PYTEST

# A Codex redraw can replace idle with Working while tmux's cheap pane fields
# remain identical. The daemon must keep sampling at the idle interval.
printf '%s\n' 'integration phase: idle redraw'
tmux -S "$socket" new-session -d -s idle-redraw -x 100 -y 24 \
  "env WORKBENCH_FIXTURE_TRANSITION=1 WORKBENCH_FIXTURE_SECONDS=10 '$repo/target/debug/examples/codex'"
redraw_pane=$(tmux -S "$socket" display-message -p -t idle-redraw '#{pane_id}')
tries=0
until "$binary" agent explain "$redraw_pane" 2>/dev/null | grep '"base_state": "idle"' >/dev/null; do
  tries=$((tries + 1))
  [ "$tries" -lt 40 ] || exit 1
  sleep 0.05
done
before_revision=$(tmux -S "$socket" display-message -p -t "$redraw_pane" \
  '#{pane_title}:#{cursor_x}:#{cursor_y}:#{history_size}')
tries=0
until "$binary" agent explain "$redraw_pane" 2>/dev/null | grep '"base_state": "working"' >/dev/null; do
  tries=$((tries + 1))
  [ "$tries" -lt 100 ] || exit 1
  sleep 0.1
done
after_revision=$(tmux -S "$socket" display-message -p -t "$redraw_pane" \
  '#{pane_title}:#{cursor_x}:#{cursor_y}:#{history_size}')
[ "$before_revision" = "$after_revision" ]
tmux -S "$socket" kill-session -t idle-redraw

mkdir -p "$XDG_CONFIG_HOME/tmux-agent-workbench"
printf '%s\n' '[detection]' 'process_interval_ms = 750' > \
  "$XDG_CONFIG_HOME/tmux-agent-workbench/config.toml"
"$binary" reload >/dev/null
printf '%s\n' 'unknown_key = true' > \
  "$XDG_CONFIG_HOME/tmux-agent-workbench/config.toml"
# Beta configuration is additive: preserve/ignore forward-compatible unknown
# keys instead of preventing the daemon from reloading known settings.
"$binary" reload >/dev/null
"$binary" daemon status >/dev/null
rm "$XDG_CONFIG_HOME/tmux-agent-workbench/config.toml"

mkdir -p "$XDG_CONFIG_HOME/tmux-agent-workbench/manifests"
printf '%s\n' 'version = 99' > \
  "$XDG_CONFIG_HOME/tmux-agent-workbench/manifests/codex.toml"
if "$binary" reload >/dev/null 2>&1; then
  exit 1
fi
"$binary" daemon status >/dev/null
rm "$XDG_CONFIG_HOME/tmux-agent-workbench/manifests/codex.toml"

# Simulate a previous release that owned prefix+a, followed by the user's
# config reclaiming it before this plugin reload. Migration must preserve the
# user binding while retiring the Agent picker's old global default.
tmux -S "$socket" set-option -g @workbench-_bound-agent a
tmux -S "$socket" bind-key -N 'user broadcast' a display-message broadcast
tmux -S "$socket" run-shell "bash '$repo/workbench.tmux'"
[ "$(tmux -S "$socket" show-option -gwv automatic-rename)" = off ]
# The plugin owns the default and an explicit opt-in survives reloading it.
tmux -S "$socket" set-option -g @workbench-window-automatic-rename on
tmux -S "$socket" run-shell "bash '$repo/workbench.tmux'"
[ "$(tmux -S "$socket" show-option -gwv automatic-rename)" = on ]
tmux -S "$socket" set-option -gu @workbench-window-automatic-rename
tmux -S "$socket" run-shell "bash '$repo/workbench.tmux'"
[ "$(tmux -S "$socket" show-option -gwv automatic-rename)" = off ]
sleep 1
tmux -S "$socket" show-hooks -g client-resized | grep 'client-resized\[920\].*workbench-responsive-maintain' >/dev/null
tmux -S "$socket" show-hooks -g client-session-changed | grep 'client-session-changed\[920\].*workbench-responsive-maintain' >/dev/null
tmux -S "$socket" show-hooks -g session-window-changed | grep 'session-window-changed\[920\].*workbench-responsive-maintain' >/dev/null
if tmux -S "$socket" show-hooks -g client-resized | grep 'client-resized\[930\]' >/dev/null; then
  exit 1
fi
tmux -S "$socket" list-keys -T prefix -N | grep 'next layout without resizing sidebar$' >/dev/null
tmux -S "$socket" list-keys -T prefix -N | grep 'select pane left with responsive zoom$' >/dev/null
tmux -S "$socket" list-keys -T prefix -N | grep 'open Workbench menu$' | grep 'M-t' >/dev/null
tmux -S "$socket" list-keys -T prefix -N | grep 'open Workbench menu$' | grep -E '(^| )m( |$)' >/dev/null
tmux -S "$socket" list-keys -T prefix -N | grep 'mark pane$' | grep 'M-m' >/dev/null
[ "$(tmux -S "$socket" show-option -gqv @adaptive_action_workbench_menu_range)" = wb_workbench ]
[ "$(tmux -S "$socket" show-option -gqv @adaptive_action_workbench_menu_visible)" = 1 ]
[ -z "$(tmux -S "$socket" show-option -gqv @adaptive_action_workbench_kanban_range)" ]
[ "$(tmux -S "$socket" show-option -gqv @adaptive_action_workbench_quick_agent_range)" = wb_quick_agent ]
[ "$(tmux -S "$socket" show-option -gqv @adaptive_action_workbench_quick_agent_visible)" = 1 ]
[ "$(tmux -S "$socket" show-option -gqv @adaptive_action_workbench_extract_range)" = wb_extract_url ]
[ "$(tmux -S "$socket" show-option -gqv @adaptive_action_workbench_extract_visible)" = 1 ]
[ "$(tmux -S "$socket" show-option -gqv @adaptive_status_left_accent_order)" = session ]
[ "$(tmux -S "$socket" show-option -gqv @adaptive_status_left_neutral_order)" = 'action:workbench_menu action:workbench_quick_agent' ]
[ "$(tmux -S "$socket" show-option -gqv @adaptive_status_right_accent_order)" = context ]
[ "$(tmux -S "$socket" show-option -gqv @adaptive_status_right_neutral_order)" = 'action:workbench_extract cpu time date battery host' ]
[ "$(tmux -S "$socket" show-option -gqv @workbench_plugin_dir)" = "$repo" ]
tmux -S "$socket" list-keys -T prefix -N | grep 'toggle Workbench agent sidebar$' >/dev/null
if tmux -S "$socket" list-keys -T prefix -N | \
  grep -E 'pick tmuxinator workbench project|new workspace \(feature \+ repos\)|pick agent$' >/dev/null; then
  exit 1
fi
tmux -S "$socket" list-keys -T prefix | grep 'display-message broadcast' >/dev/null
initial_window=$(tmux -S "$socket" display-message -p -t workbench-test:1 '#{window_id}')
wait_sidebar_state workbench-test:1 present

# An explicit toggle-off survives maintenance; toggling again opts back in.
printf '%s\n' 'integration phase: sidebar toggle'
"$binary" sidebar-control toggle "$initial_window"
sleep 1
if tmux -S "$socket" list-panes -t workbench-test:1 -F '#{@pane_role}' | \
  grep '^sidebar$' >/dev/null; then
  exit 1
fi
"$binary" sidebar-control maintain "$initial_window"
if tmux -S "$socket" list-panes -t workbench-test:1 -F '#{@pane_role}' | \
  grep '^sidebar$' >/dev/null; then
  exit 1
fi
"$binary" sidebar-control toggle "$initial_window"
tmux -S "$socket" list-panes -t workbench-test:1 -F '#{@pane_role}' | \
  grep '^sidebar$' >/dev/null

tmux -S "$socket" new-window -d -n sidebar-check
wait_sidebar_state sidebar-check present
tmux -S "$socket" list-keys -T prefix | grep 'wb-responsive' >/dev/null
tmux -S "$socket" list-keys -T root | grep 'MouseUp1Status.*wb-host-status' >/dev/null
tmux -S "$socket" list-keys -T root | grep 'MouseUp1Status.*wb-usage-status' >/dev/null
tmux -S "$socket" list-keys -T root | grep 'MouseUp1Status.*wb-metrics-status' >/dev/null
if tmux -S "$socket" show-options -sv command-alias | grep 'wb-usage-status=.*sleep' >/dev/null; then exit 1; fi
tmux -S "$socket" list-keys -T prefix | grep 'MouseDown1Status.*switch-client -T prefix' >/dev/null
tmux -S "$socket" list-keys -T prefix | grep 'MouseUp1Status.*switch-client -T root' >/dev/null
tmux -S "$socket" list-keys -T root | grep 'MouseUp1Status' >/dev/null
for status_range in wb_prefix wb_tmux wb_agent wb_sidebar wb_extract wb_cpu wb_host wb_usage; do
  [ "${#status_range}" -le 15 ]
done
tmux -S "$socket" list-panes -a -F '#{@pane_role}' | grep '^sidebar$' >/dev/null
responsive_main_pane=$(tmux -S "$socket" list-panes -t sidebar-check \
  -f '#{!=:#{@pane_role},sidebar}' -F '#{pane_id}' | sed -n '1p')
tmux -S "$socket" select-pane -t "$responsive_main_pane"
tmux -S "$socket" resize-pane -Z -t "$responsive_main_pane"
tmux -S "$socket" resize-window -t sidebar-check -x 100
wait_sidebar_state sidebar-check absent
[ "$(tmux -S "$socket" display-message -p -t sidebar-check '#{pane_id}')" = "$responsive_main_pane" ]
# tmux 3.6 clears manual zoom as part of resize-window before window-resized
# hooks run, so responsive maintenance cannot restore that pre-hook state.
if [ "$(tmux -S "$socket" display-message -p -t sidebar-check '#{window_zoomed_flag}')" = 1 ]; then
  tmux -S "$socket" resize-pane -Z -t "$responsive_main_pane"
fi

# An unobserved background window intentionally stays hidden after growing:
printf '%s\n' 'integration phase: responsive restore'
# aggressive-resize may otherwise recreate it at the server's fallback size
# only to destroy it again when a narrow client returns. Attach a real control
# client and make sidebar-check visible before asserting responsive restore.
responsive_fifo=$test_root/responsive-client.in
mkfifo "$responsive_fifo"
exec 7<>"$responsive_fifo"
tmux -S "$socket" -C attach-session -t workbench-test \
  <"$responsive_fifo" >"$test_root/responsive-client.out" 2>&1 &
responsive_client_pid=$!
tries=0
while [ "$(tmux -S "$socket" list-clients -F '#{client_name}' | wc -l | tr -d ' ')" -lt 1 ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || exit 1
  sleep 0.05
done
responsive_client=$(tmux -S "$socket" list-clients -F '#{client_name}' | sed -n '1p')
tmux -S "$socket" switch-client -c "$responsive_client" -t workbench-test:sidebar-check
tmux -S "$socket" refresh-client -t "$responsive_client" -C 140x40
responsive_window=$(tmux -S "$socket" display-message -p -t sidebar-check '#{window_id}')
tries=0
while [ "$(tmux -S "$socket" display-message -p -c "$responsive_client" '#{client_width} #{window_id}')" != "140 $responsive_window" ]; do
  tries=$((tries + 1))
  if [ "$tries" -ge 100 ]; then
    printf '%s\n' 'Responsive control client did not reach the requested window and size' >&2
    tmux -S "$socket" list-clients -F '#{client_name} #{client_width} #{window_id}' >&2 || true
    exit 1
  fi
  sleep 0.1
done
tmux -S "$socket" resize-window -t sidebar-check -x 140
wait_sidebar_state sidebar-check present
kill "$responsive_client_pid" 2>/dev/null || true
exec 7>&-

# Repeated sidebar open/close must not distort the main pane proportions.
printf '%s\n' 'integration phase: layout preserve'
tmux -S "$socket" new-window -d -n layout-preserve
sleep 1
layout_window=$(tmux -S "$socket" display-message -p -t layout-preserve '#{window_id}')
"$binary" sidebar-control toggle "$layout_window"
tmux -S "$socket" split-window -h -t layout-preserve
tmux -S "$socket" select-layout -t layout-preserve even-horizontal >/dev/null
before_widths=$(tmux -S "$socket" list-panes -t layout-preserve \
  -F '#{pane_width}' | paste -sd, -)
"$binary" sidebar-control toggle "$layout_window"
"$binary" sidebar-control toggle "$layout_window"
after_widths=$(tmux -S "$socket" list-panes -t layout-preserve \
  -F '#{pane_width}' | paste -sd, -)
[ "$before_widths" = "$after_widths" ]
"$binary" sidebar-control toggle "$layout_window"
sidebar_width=$(tmux -S "$socket" list-panes -t layout-preserve \
  -f '#{==:#{@pane_role},sidebar}' -F '#{pane_width}')
[ "$sidebar_width" = 26 ]

# Resurrect snapshots must contain only user panes and the main-only layout.
resurrect_file=$test_root/resurrect.txt
tab=$(printf '\t')
tmux -S "$socket" list-panes -t layout-preserve \
  -F "pane${tab}#{session_name}${tab}#{window_index}${tab}0${tab}:-${tab}#{pane_index}${tab}title${tab}:/tmp${tab}#{pane_active}${tab}#{pane_current_command}${tab}:" \
  > "$resurrect_file"
tmux -S "$socket" display-message -p -t layout-preserve \
  -F "window${tab}#{session_name}${tab}#{window_index}${tab}:name${tab}0${tab}:-${tab}#{window_layout}${tab}off" \
  >> "$resurrect_file"
TMUX_AGENT_WORKBENCH_TMUX_SOCKET=$socket \
  "$repo/bin/workbench-resurrect-save-hook" "$resurrect_file"
[ "$(grep -c '^pane' "$resurrect_file")" = 2 ]
saved_layout=$(grep '^window' "$resurrect_file" | cut -f7)
# The layout is derived from the current pane geometry, not the cache captured
# before sidebar creation. Detailed restore/resize coverage lives separately.
[ -n "$saved_layout" ]
"$python_runner" "$repo/tests/resurrect-layout.py"

# Adding a workspace pane while the sidebar is open invalidates the saved main
# layout's pane count. Closing remains successful and preserves the new pane.
tmux -S "$socket" split-window -v -t layout-preserve
"$binary" sidebar-control toggle "$layout_window"
[ "$(tmux -S "$socket" list-panes -t layout-preserve -F '#{pane_id}' | wc -l | tr -d ' ')" = 3 ]

printf '%s\n' '[sidebar]' 'auto_create = false' > \
  "$XDG_CONFIG_HOME/tmux-agent-workbench/config.toml"
"$binary" reload >/dev/null
tmux -S "$socket" new-window -d -n no-auto-sidebar
sleep 1
if tmux -S "$socket" list-panes -t no-auto-sidebar -F '#{@pane_role}' | \
  grep '^sidebar$' >/dev/null; then
  tmux -S "$socket" display-message -p \
    'unexpected auto sidebar: auto=#{@sidebar_auto_create} seeded=#{@workbench_seeded_sidebar_auto_create}' >&2
  tmux -S "$socket" list-panes -t no-auto-sidebar \
    -F 'pane=#{pane_id} role=#{@pane_role} command=#{pane_current_command}' >&2
  exit 1
fi
rm "$XDG_CONFIG_HOME/tmux-agent-workbench/config.toml"
"$binary" reload >/dev/null

tmux -S "$socket" new-window -d -n sole-close
sleep 1
work_pane=$(tmux -S "$socket" list-panes -t sole-close \
  -f '#{!=:#{@pane_role},sidebar}' -F '#{pane_id}' | sed -n '1p')
tmux -S "$socket" select-window -t sole-close
tmux -S "$socket" kill-pane -t "$work_pane"
sleep 1
if tmux -S "$socket" list-windows -F '#{window_name}' | grep '^sole-close$' >/dev/null; then
  exit 1
fi

# Relay click focus runs from SSH without a current tmux client. Exercise exact
printf '%s\n' 'integration phase: relay focus'
# pane targeting and the expired-pane/session fallback against a control client.
focus_fifo=$test_root/focus-client.in
mkfifo "$focus_fifo"
exec 8<>"$focus_fifo"
tmux -S "$socket" -C attach-session -t workbench-test \
  <"$focus_fifo" >"$test_root/focus-client.out" 2>&1 &
focus_client_pid=$!
tmux -S "$socket" new-session -d -s relay-target -x 140 -y 40
tmux -S "$socket" new-window -d -t relay-target -n hidden-target
target_pane=$(tmux -S "$socket" split-window -d -t relay-target:hidden-target -P -F '#{pane_id}')
target_session=$(tmux -S "$socket" display-message -p -t relay-target '#{session_id}')
sleep 1
"$binary" relay focus-target --tmux-socket "$socket" \
  --session-id "$target_session" --pane-id "$target_pane"
tmux -S "$socket" list-clients -F '#{pane_id}' | grep "^$target_pane$" >/dev/null
tmux -S "$socket" kill-pane -t "$target_pane"
"$binary" relay focus-target --tmux-socket "$socket" \
  --session-id "$target_session" --pane-id %999999
tmux -S "$socket" list-clients -F '#{client_session}' | \
  grep '^relay-target$' >/dev/null

# Searchable Session/Agent picker interactions are covered by switcher.py.
# Keep this Agent available for the following focus and responsive tests.
printf '%s\n' 'integration phase: picker'
tmux -S "$socket" new-session -d -s agent-pick -x 140 -y 40 \
  "$repo/target/debug/examples/codex"
tmux -S "$socket" rename-window -t agent-pick:1 agent-pick
agent_pane=$(tmux -S "$socket" display-message -p -t agent-pick:1 '#{pane_id}')
tries=0
while ! "$binary" agent explain "$agent_pane" >/dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || exit 1
  sleep 0.05
done

# Clicking a sidebar makes it active before the handler runs. A cross-window
printf '%s\n' 'integration phase: local focus'
exec 9>&2 2>"$test_root/local-focus.log"
set -x
# These assertions exercise focus itself, independently of responsive hooks.
# Session/window changes trigger the same background path as resize, so stop
# all layout producers and hold their per-client lock after existing work ends.
for focus_hook in client-attached client-resized client-session-changed session-window-changed window-resized after-kill-pane pane-exited after-new-window; do
  tmux -S "$socket" set-hook -gu "$focus_hook[920]"
done
focus_client=$(tmux -S "$socket" list-clients -F '#{client_width} #{client_name}' | \
  sort -n | sed -n '1s/^[0-9][0-9]* //p')
focus_server_pid=$(tmux -S "$socket" display-message -p '#{pid}')
focus_client_key=$(printf '%s' "$focus_client" | tr '/.' '__')
focus_hook_lock=$XDG_RUNTIME_DIR/workbench-responsive-$focus_server_pid-$focus_client_key.lock
if [ ! -d "$XDG_RUNTIME_DIR" ]; then
  printf '%s\n' 'Responsive maintenance did not initialize its shell lock directory' >&2
  exit 1
fi
tries=0
while ! mkdir "$focus_hook_lock" 2>/dev/null; do
  tries=$((tries + 1))
  # Existing maintenance can finish up to eight reconciliation rounds; macOS
  # subprocess startup is slower than Linux. This waits only for test setup.
  if [ "$tries" -ge 300 ]; then
    printf 'Responsive maintenance still owns its client lock: %s\n' "$focus_hook_lock" >&2
    exit 1
  fi
  sleep 0.05
done
# jump must restore the source window's previous pane, otherwise returning to
# that window lands in the sidebar itself.
tmux -S "$socket" new-session -d -s source-restore -x 140 -y 40
source_main=$(tmux -S "$socket" display-message -p -t source-restore '#{pane_id}')
source_sidebar=$(tmux -S "$socket" split-window -h -t source-restore -P -F '#{pane_id}')
tmux -S "$socket" select-pane -t "$source_main"
tmux -S "$socket" select-pane -t "$source_sidebar"
"$binary" focus --session "$(tmux -S "$socket" display-message -p -t agent-pick '#{session_id}')" \
  --window "$(tmux -S "$socket" display-message -p -t "$agent_pane" '#{window_id}')" \
  --pane "$agent_pane" --source-pane "$source_sidebar" --responsive
tries=0
while ! tmux -S "$socket" list-panes -t source-restore -f '#{pane_active}' -F '#{pane_id}' | \
  grep "^$source_main$" >/dev/null; do
  tries=$((tries + 1))
  [ "$tries" -lt 40 ] || exit 1
  sleep 0.05
done

# Interactive Workbench focus is a viewport transition as well as a target
# change. A narrow client must enter responsive zoom even when the destination
# was previously wide and unzoomed.
# Keep a real second work pane: responsive maintenance removes the sidebar,
# and tmux cannot zoom a window that contains only one remaining pane.
tmux -S "$socket" split-window -d -t "$agent_pane"
# The hook lock above also rejects late jobs queued before the hooks retired.
tmux -S "$socket" switch-client -c "$focus_client" -t source-restore
sleep 0.2
if [ "$(tmux -S "$socket" display-message -p -t agent-pick '#{window_zoomed_flag}')" = 1 ]; then
  tmux -S "$socket" resize-pane -Z -t "$agent_pane"
fi
"$binary" focus --session "$(tmux -S "$socket" display-message -p -t agent-pick '#{session_id}')" \
  --window "$(tmux -S "$socket" display-message -p -t "$agent_pane" '#{window_id}')" \
  --pane "$agent_pane" --source-pane "$source_sidebar" --responsive
wait_window_option agent-pick '#{window_zoomed_flag}' 1
wait_window_option agent-pick '#{@responsive_auto_zoom}' 1

# A notification click has no source pane/client and uses plain focus. It must
# not mutate the window-global zoom state based on some other narrow client.
tmux -S "$socket" set-option -wqu -t agent-pick @responsive_auto_zoom
if [ "$(tmux -S "$socket" display-message -p -t agent-pick '#{window_zoomed_flag}')" = 1 ]; then
  tmux -S "$socket" resize-pane -Z -t "$agent_pane"
fi
wait_window_option agent-pick '#{window_zoomed_flag}' 0
"$binary" focus --session "$(tmux -S "$socket" display-message -p -t agent-pick '#{session_id}')" \
  --window "$(tmux -S "$socket" display-message -p -t "$agent_pane" '#{window_id}')" \
  --pane "$agent_pane"
wait_window_option agent-pick '#{window_zoomed_flag}' 0

# Session rows remain actionable even when no last-active non-sidebar pane is
# available: the hidden focus command accepts a session-only target.
tmux -S "$socket" new-session -d -s session-only
session_only_id=$(tmux -S "$socket" display-message -p -t session-only '#{session_id}')
"$binary" focus --session "$session_only_id"
tries=0
while ! tmux -S "$socket" list-clients -F '#{session_id}' | grep "^$session_only_id$" >/dev/null; do
  tries=$((tries + 1))
  [ "$tries" -lt 40 ] || exit 1
  sleep 0.05
done

tmux -S "$socket" kill-server
exec 8>&-
wait "$focus_client_pid" 2>/dev/null || true
tries=0
while "$binary" daemon status >/dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 100 ] || exit 1
  sleep 0.05
done

# A fresh server must be able to bootstrap its daemon solely from plugin
set +x
exec 2>&9 9>&-
rm "$test_root/local-focus.log"
printf '%s\n' 'integration phase: daemon bootstrap'
# sourcing. In particular, the daemon must outlive tmux's short run-shell job.
socket_bootstrap=$test_root/bootstrap.sock
tmux -S "$socket_bootstrap" new-session -d -s bootstrap-test -x 140 -y 40
tmux -S "$socket_bootstrap" set-environment -gu TMUX_AGENT_WORKBENCH_TMUX_SOCKET
tmux -S "$socket_bootstrap" run-shell "bash '$repo/workbench.tmux'"
tries=0
while :; do
  if TMUX_AGENT_WORKBENCH_TMUX_SOCKET=$socket_bootstrap \
    "$binary" daemon status >"$test_root/bootstrap-status" 2>/dev/null; then
    break
  fi
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || exit 1
  sleep 0.05
done
bootstrap_pid=$(sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p' \
  "$test_root/bootstrap-status")
[ -n "$bootstrap_pid" ]
sleep 1
kill -0 "$bootstrap_pid"
tmux -S "$socket_bootstrap" kill-server
tries=0
while TMUX_AGENT_WORKBENCH_TMUX_SOCKET=$socket_bootstrap \
  "$binary" daemon status >/dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 100 ] || exit 1
  sleep 0.05
done

printf '%s\n' 'isolated tmux integration: ok'
