#!/bin/sh
set -u

dir=$(cd "$(dirname "$0")" && pwd)
. "$dir/helpers.sh"

handoff="$dir/../bin/mux-handoff"
wb_test_setup "wb-test-mux-handoff-$$"
trap wb_test_teardown EXIT

export XDG_STATE_HOME="$WB_TEST_TMPDIR/state"
export XDG_CONFIG_HOME="$WB_TEST_TMPDIR/config"
profile_dir="$XDG_CONFIG_HOME/tmux-agent-workbench/profiles"
mkdir -p "$profile_dir"

received="$WB_TEST_TMPDIR/received-prompt"
cat > "$WB_TEST_BINDIR/fake-handoff-agent" <<'EOF'
#!/bin/sh
set -eu
cp "$1" "$HANDOFF_TEST_OUTPUT"
printf '%s' "${HANDOFF_FIXED_ENV:-}" > "$HANDOFF_TEST_OUTPUT.env"
exec sleep 30
EOF
chmod +x "$WB_TEST_BINDIR/fake-handoff-agent"

cat > "$profile_dir/test-success.conf" <<EOF
adapter=command
description=Test successor
command=$WB_TEST_BINDIR/fake-handoff-agent
env.HANDOFF_TEST_OUTPUT=$received
env.HANDOFF_FIXED_ENV=from-profile
EOF

cat > "$profile_dir/test-failure.conf" <<'EOF'
adapter=command
description=Missing test successor
command=definitely-not-a-real-handoff-command
EOF

new_source()
{
  name=$1
  tmux new-session -d -s "$name" -n agent -c "$WB_TEST_TMPDIR" 'exec sleep 30'
  tmux list-panes -t "$name:agent" -F '#{pane_id}'
}

tmux_context()
{
  pane=$1
  sockpath=$(tmux display-message -p -t "$pane" '#{socket_path}')
  pid=$(tmux display-message -p -t "$pane" '#{pid}')
  sessid=$(tmux display-message -p -t "$pane" '#{session_id}')
  printf '%s,%s,%s\n' "$sockpath" "$pid" "${sessid#\$}"
}

run_handoff()
{
  pane=$1
  shift
  TMUX=$(tmux_context "$pane") TMUX_PANE=$pane "$handoff" "$@"
}

pane_is_absent()
{
  wanted=$1
  ! tmux list-panes -a -F '#{pane_id}' | grep -qxF "$wanted"
}

source1=$(new_source handoff-success)
tmux set-option -p -t "$source1" @workbench_agent codex
tmux set-option -p -t "$source1" @workbench_profile codex-high
if printf 'Continue frobnicator work.\n' | run_handoff "$source1" \
    --target test-success --startup-timeout 3 --no-close >"$WB_TEST_TMPDIR/success.out" 2>&1; then
  success_rc=0
else
  success_rc=$?
fi
wb_assert "successful handoff exits 0" test "$success_rc" -eq 0
wb_assert "source remains with --no-close" tmux display-message -p -t "$source1" '#{pane_id}'
target1=$(tmux list-panes -t handoff-success:agent -F '#{pane_id}' | grep -vxF "$source1")
wb_assert "target pane exists" tmux display-message -p -t "$target1" '#{pane_id}'
wb_assert "target becomes active while source window is active" test "$(tmux display-message -p -t "$target1" '#{pane_active}')" = 1
wb_assert "free-text summary reached successor" grep -q 'Continue frobnicator work.' "$received"
physical_tmp=$(cd "$WB_TEST_TMPDIR" && pwd -P)
wb_assert "mechanical cwd reached successor" grep -q "cwd: $physical_tmp" "$received"
wb_assert "target profile reached successor" grep -q 'target_profile: test-success' "$received"
wb_assert "pane agent identity reached successor" grep -q 'source_agent: codex' "$received"
wb_assert "pane profile identity reached successor" grep -q 'source_profile: codex-high' "$received"
wb_assert "target pane records launched adapter" test "$(tmux show-option -pqv -t "$target1" @workbench_agent)" = command
wb_assert "target pane records launched profile" test "$(tmux show-option -pqv -t "$target1" @workbench_profile)" = test-success
wb_assert "fixed profile environment reached launcher" test "$(cat "$received.env")" = from-profile
wb_assert "source lock clears for --no-close" test -z "$(tmux show-option -pqv -t "$source1" @handoff_in_progress 2>/dev/null || true)"

# Built-in adapters construct each CLI's real interactive initial-prompt argv.
# Fake binaries prove the flags without starting paid/network agent sessions.
adapter_log_dir="$WB_TEST_TMPDIR/adapter-logs"
mkdir -p "$adapter_log_dir"
cat > "$WB_TEST_BINDIR/fake-builtin-agent" <<'EOF'
#!/bin/sh
set -eu
out="$ADAPTER_LOG_DIR/$(basename "$0")"
printf '<%s>\n' "$@" > "$out"
exec sleep 30
EOF
chmod +x "$WB_TEST_BINDIR/fake-builtin-agent"
for executable in codex claude traex opencode agy; do
  ln -s "$WB_TEST_BINDIR/fake-builtin-agent" "$WB_TEST_BINDIR/$executable"
done

cat > "$profile_dir/test-codex.conf" <<EOF
adapter=codex
description=Codex argv test
model=codex-test
effort=high
permissions=auto
env.ADAPTER_LOG_DIR=$adapter_log_dir
EOF
cat > "$profile_dir/test-claude.conf" <<EOF
adapter=claude
description=Claude argv test
model=opus
effort=high
permissions=auto
env.ADAPTER_LOG_DIR=$adapter_log_dir
EOF
cat > "$profile_dir/test-trae.conf" <<EOF
adapter=trae
description=Trae argv test
model=trae-test
permissions=auto
env.ADAPTER_LOG_DIR=$adapter_log_dir
EOF
cat > "$profile_dir/test-opencode.conf" <<EOF
adapter=opencode
description=opencode argv test
model=provider/test
permissions=auto
env.ADAPTER_LOG_DIR=$adapter_log_dir
EOF

for adapter in codex claude trae opencode; do
  adapter_source=$(new_source "handoff-adapter-$adapter")
  printf 'Adapter %s prompt.\n' "$adapter" | run_handoff "$adapter_source" \
    --target "test-$adapter" --startup-timeout 3 --no-close \
    >"$WB_TEST_TMPDIR/adapter-$adapter.out" 2>&1
done
wb_assert "codex adapter enables automatic approval review" grep -qxF '<--approve-for-me>' "$adapter_log_dir/codex"
wb_assert "codex adapter passes model" grep -qxF '<codex-test>' "$adapter_log_dir/codex"
wb_assert "codex adapter passes reasoning effort" grep -qxF '<model_reasoning_effort="high">' "$adapter_log_dir/codex"
wb_assert "claude adapter selects automatic permission review" grep -qxF '<--permission-mode>' "$adapter_log_dir/claude"
wb_assert "claude adapter passes automatic permission mode" grep -qxF '<auto>' "$adapter_log_dir/claude"
wb_assert "claude adapter passes model" grep -qxF '<opus>' "$adapter_log_dir/claude"
wb_assert "claude adapter passes effort" grep -qxF '<high>' "$adapter_log_dir/claude"
wb_assert "trae adapter selects automatic permission review" grep -qxF '<--permission-mode>' "$adapter_log_dir/traex"
wb_assert "trae adapter passes automatic permission mode" grep -qxF '<auto>' "$adapter_log_dir/traex"
wb_assert "trae adapter passes model" grep -qxF '<trae-test>' "$adapter_log_dir/traex"
wb_assert "opencode adapter enables auto approval" grep -qxF '<--auto>' "$adapter_log_dir/opencode"
wb_assert "opencode adapter uses prompt option" grep -qxF '<--prompt>' "$adapter_log_dir/opencode"
wb_assert "built-in adapter prompt contains handoff instruction" grep -q 'taking over an in-progress coding task' "$adapter_log_dir/codex"

source2=$(new_source handoff-failure)
before=$(tmux list-panes -t handoff-failure:agent | wc -l | tr -d ' ')
if printf 'This should fail.\n' | run_handoff "$source2" \
    --target test-failure --startup-timeout 2 >"$WB_TEST_TMPDIR/failure.out" 2>&1; then
  failure_rc=0
else
  failure_rc=$?
fi
after=$(tmux list-panes -t handoff-failure:agent | wc -l | tr -d ' ')
wb_assert "failed target returns nonzero" test "$failure_rc" -ne 0
wb_assert "source survives failed target" tmux display-message -p -t "$source2" '#{pane_id}'
wb_assert "failed target pane is cleaned" test "$after" -eq "$before"
wb_assert "failed handoff releases source lock" test -z "$(tmux show-option -pqv -t "$source2" @handoff_in_progress 2>/dev/null || true)"

source3=$(new_source handoff-cancel)
sed "s|^env.HANDOFF_TEST_OUTPUT=.*|env.HANDOFF_TEST_OUTPUT=$WB_TEST_TMPDIR/cancel-prompt|" \
  "$profile_dir/test-success.conf" > "$profile_dir/test-cancel.conf"
printf 'Cancel case.\n' | run_handoff "$source3" --target test-cancel --timeout 2 --startup-timeout 3 \
  >"$WB_TEST_TMPDIR/cancel-start.out" 2>&1
target3=$(tmux show-option -pqv -t "$source3" @handoff_target_pane)
TMUX=$(tmux_context "$target3") TMUX_PANE=$target3 "$handoff" cancel >"$WB_TEST_TMPDIR/cancel.out"
sleep 3
wb_assert "cancel from target preserves source" tmux display-message -p -t "$source3" '#{pane_id}'
wb_assert "cancel preserves target" tmux display-message -p -t "$target3" '#{pane_id}'
wb_assert "cancel clears source lock" test -z "$(tmux show-option -pqv -t "$source3" @handoff_in_progress 2>/dev/null || true)"

source4=$(new_source handoff-watchdog)
sed "s|^env.HANDOFF_TEST_OUTPUT=.*|env.HANDOFF_TEST_OUTPUT=$WB_TEST_TMPDIR/watchdog-prompt|" \
  "$profile_dir/test-success.conf" > "$profile_dir/test-watchdog.conf"
printf 'Watchdog case.\n' | run_handoff "$source4" --target test-watchdog --timeout 1 --startup-timeout 3 \
  >"$WB_TEST_TMPDIR/watchdog.out" 2>&1
target4=$(tmux show-option -pqv -t "$source4" @handoff_target_pane)
sleep 4
wb_assert "watchdog closes source" pane_is_absent "$source4"
wb_assert "watchdog preserves target" tmux display-message -p -t "$target4" '#{pane_id}'
wb_assert "watchdog clears target pairing" test -z "$(tmux show-option -pqv -t "$target4" @handoff_source_pane 2>/dev/null || true)"

source5=$(new_source handoff-focus)
tmux new-window -d -t handoff-focus: -n elsewhere 'exec sleep 30'
tmux select-window -t handoff-focus:elsewhere
sed "s|^env.HANDOFF_TEST_OUTPUT=.*|env.HANDOFF_TEST_OUTPUT=$WB_TEST_TMPDIR/focus-prompt|" \
  "$profile_dir/test-success.conf" > "$profile_dir/test-focus.conf"
printf 'Focus case.\n' | run_handoff "$source5" --target test-focus --no-close --startup-timeout 3 \
  >"$WB_TEST_TMPDIR/focus.out" 2>&1
active_window=$(tmux display-message -p -t handoff-focus '#{window_name}')
wb_assert "handoff does not pull user from another window" test "$active_window" = elsewhere

# Real coding-agent tool runners can strip TMUX and TMUX_PANE. Invoke the
# command from a shell that genuinely lives under a pane, explicitly remove
# both variables, and prove process-ancestry recovery finds that source rather
# than whichever pane happens to be active.
tmux new-session -d -s handoff-ancestry -n agent -c "$WB_TEST_TMPDIR"
tmux set-environment -g XDG_CONFIG_HOME "$XDG_CONFIG_HOME"
ancestry_source=$(tmux list-panes -t handoff-ancestry:agent -F '#{pane_id}')
ancestry_result="$WB_TEST_TMPDIR/ancestry-result"
ancestry_prompt="$WB_TEST_TMPDIR/ancestry-prompt"
ancestry_done="$WB_TEST_TMPDIR/ancestry-done"
sed "s|^env.HANDOFF_TEST_OUTPUT=.*|env.HANDOFF_TEST_OUTPUT=$ancestry_prompt|" \
  "$profile_dir/test-success.conf" > "$profile_dir/test-ancestry.conf"
tmux send-keys -t "$ancestry_source" \
  "printf '%s\\n' 'Ancestry case.' | env -u TMUX -u TMUX_PANE '$handoff' --target test-ancestry --no-close --startup-timeout 3 >'$ancestry_result' 2>&1; printf '%s\\n' \$? >'$ancestry_done'" Enter
attempts=0
while [ ! -s "$ancestry_done" ] && [ "$attempts" -lt 80 ]; do
  sleep 0.1
  attempts=$((attempts + 1))
done
wb_assert "ancestry recovery command completes successfully" test "$(cat "$ancestry_done" 2>/dev/null || true)" -eq 0
wb_assert "handoff recovers pane when tmux variables are stripped" grep -q 'delivered to test-ancestry' "$ancestry_result"
wb_assert "ancestry-recovered source is reported in prompt" grep -q "source_pane: $ancestry_source" "$ancestry_prompt"

# Use fixture snapshots and the isolated socket for guarded close requests.
export TMUX_AGENT_WORKBENCH_BIN="$WB_TEST_BINDIR/handoff-core"
cat > "$TMUX_AGENT_WORKBENCH_BIN" <<'CORE'
#!/bin/sh
case $1 in
  snapshot) tmux list-panes -a -F '#{pane_id}' | jq -Rn --arg socket "$(tmux display-message -p '#{socket_path}')" '{server:$socket,agents: [inputs | {target:{pane_id:.},thread:.,kind:"trae",base_state:"idle",display_state:"idle",instance_id:("agent"+.)}]}' ;;
  agent-permission) echo ask ;;
  web-direction-assignments) cat "$ADAPTER_LOG_DIR/tasks" ;;
  close-target) [ ! -f "$ADAPTER_LOG_DIR/hold" ] || exit 1; test "$2" = --pane && test "$4" = --key && test -n "$5" && tmux kill-pane -t "$3" ;;
  *) exit 1 ;;
esac
CORE
chmod +x "$TMUX_AGENT_WORKBENCH_BIN"
export ADAPTER_LOG_DIR="$adapter_log_dir"
tmux set-environment -g ADAPTER_LOG_DIR "$adapter_log_dir"
tmux set-environment -g TMUX_AGENT_WORKBENCH_BIN "$TMUX_AGENT_WORKBENCH_BIN"
for cli in traex agy; do
  original=$(new_source "handoff-$cli-guarded")
  printf 'Continue with the test.\n' | run_handoff "$original" --require-accept --timeout 1 --target "$cli-machine"
  next=$(tmux show-option -pqv -t "$original" @handoff_target_pane)
  wb_assert "paired $cli successor" test -n "$next"
  [ -n "$next" ] || continue
  wb_assert "accept instructions reach $cli" grep -q 'agent handoff accept' "$adapter_log_dir/$cli"
  if [ "$cli" = agy ]; then
    wb_assert "interactive AGY" grep -q -- '--prompt-interactive' "$adapter_log_dir/$cli"
  fi
  printf '[{"executorThread":"%s","active":true}]\n' "$original" > "$adapter_log_dir/tasks"
  if run_handoff "$next" accept; then blocked=no; else blocked=yes; fi
  wb_assert "active cards prevent acceptance" test "$blocked" = yes
  echo '[]' > "$adapter_log_dir/tasks"
  sleep 2
  wb_assert "no automatic close before acceptance" tmux display-message -pt "$original" '#{pane_id}'
  wb_assert "accept from $cli" run_handoff "$next" accept
  if [ "$cli" = agy ]; then tmux kill-pane -t "$next"; fi
  sleep 3
  if [ "$cli" = agy ]; then
    wb_assert "missing successor protects original" tmux display-message -pt "$original" '#{pane_id}'
  else
    wb_assert "accepted handoff closes original" pane_is_absent "$original"
  fi
done

# An older daemon may break the provisional pane into its own window.
original=$(new_source handoff-replacement)
window=$(tmux display-message -pt "$original" '#{window_id}')
tmux set-option -wt "$original" @agent_focus 1
root="$XDG_STATE_HOME/tmux-agent-workbench"
mkdir -p "$root/kanban"
printf '{"agent%s":{"title":"Keep this title","tags":["Build"],"group":"Tools"}}' "$original" > "$root/kanban/sidebar-topics.json"
printf '{"schema":"peer-v2","reviews":[],"tasks":{}}' > "$root/kanban/tasks.json"
python3 "$dir/../bin/workbench-state-db.py" "$root" || exit 1
key=$(tmux display-message -pt "$original" '#{pid}.#{start_time}.#{s/%//:pane_id}.#{pane_pid}')
nonce=12345678-1234-4123-8123-123456789abc
web_control() { run_handoff "$original" _web "$original" "$key" "$1" "$nonce" traex-machine "$2"; }
marker() { tmux show-option -pqv -t "$original" @handoff_web; }
wb_assert "prepare Web request" web_control prepare ''
wb_assert "cancel pending request" web_control cancel "$(marker)"
if echo late | run_handoff "$original" --require-accept --target traex-machine --request-id "$nonce"; then exit 1; fi
nonce=12345678-1234-4123-8123-123456789abd
wb_assert "new Web request" web_control prepare ''
pending=$(marker)
printf 'Switch this task.\n' | run_handoff "$original" --require-accept --timeout 1 --target traex-machine --request-id "$nonce"
next=$(tmux show-option -pqv -t "$original" @handoff_target_pane)
[ -n "$next" ] || exit 1
tmux break-pane -d -s "$next"
if web_control cancel "$pending"; then exit 1; fi
touch "$ADAPTER_LOG_DIR/hold"
wb_assert "detached successor can accept" run_handoff "$next" accept
sleep 4
wb_assert "failed close is recoverable" test "$(marker)" = "$nonce:traex-machine:blocked:0:$next"
rm "$ADAPTER_LOG_DIR/hold"
wb_assert "retry existing pair" web_control retry "$(marker)"
sleep 4
wb_assert "replacement closes only the source" pane_is_absent "$original"
wb_assert "successor occupies original pinned window" test "$(tmux display-message -pt "$next" '#{window_id}:#{@agent_focus}')" = "$window:1"
original=$(new_source handoff-web-cancel)
key=$(tmux display-message -pt "$original" '#{pid}.#{start_time}.#{s/%//:pane_id}.#{pane_pid}')
wb_assert "prepare cancellable handoff" web_control prepare ''
printf 'Preserve both panes.\n' | run_handoff "$original" --require-accept --timeout 2 --target traex-machine --request-id "$nonce"
next=$(tmux show-option -pqv -t "$original" @handoff_target_pane)
wb_assert "successor starts grace period" run_handoff "$next" accept
wb_assert "cancel during grace period" web_control cancel "$(marker)"
sleep 3
wb_assert "cancel clears Web progress" test -z "$(marker)"
wb_assert "cancel keeps source" test "$(tmux display-message -pt "$original" '#{pane_id}')" = "$original"
wb_assert "cancel keeps successor" test "$(tmux display-message -pt "$next" '#{pane_id}')" = "$next"
wb_test_report
