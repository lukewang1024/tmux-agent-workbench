#!/bin/sh
set -eu

dir=$(cd "$(dirname "$0")" && pwd)
. "$dir/helpers.sh"

wb_test_setup "wb-test-mux-agent-$$"
trap wb_test_teardown EXIT

unset TMUX TMUX_PANE
export XDG_STATE_HOME="$WB_TEST_TMPDIR/state" XDG_CONFIG_HOME="$WB_TEST_TMPDIR/config"
mux_agent="$dir/../bin/mux-agent"
out="$WB_TEST_TMPDIR/agent-env"
cat > "$WB_TEST_BINDIR/traex" <<'EOF'
#!/bin/sh
set -eu
printf '%s|%s\n' "$WORKBENCH_AGENT" "$WORKBENCH_PROFILE" > "$MUX_AGENT_TEST_OUTPUT"
printf '<%s>\n' "$@" > "$MUX_AGENT_TEST_OUTPUT.args"
if [ -n "${TMUX_PANE:-}" ]; then
  exec sleep 30
fi
EOF
chmod +x "$WB_TEST_BINDIR/traex"
for executable in codex claude opencode agy; do
  ln -s "$WB_TEST_BINDIR/traex" "$WB_TEST_BINDIR/$executable"
done

cat > "$WB_TEST_BINDIR/agent-team" <<'EOF'
#!/bin/sh
set -eu
[ "$1" = start ]
tool=$2
shift 2
exec "$tool" "$@"
EOF
chmod +x "$WB_TEST_BINDIR/agent-team"

MUX_AGENT_TEST_OUTPUT=$out WORKBENCH_AGENT=trae "$mux_agent"
wb_assert "mux-agent dispatches the trae family to traex" test -s "$out"
wb_assert "mux-agent exports source identity for later handoffs" test "$(cat "$out")" = 'trae|trae-default'
wb_assert "mux-agent defaults Trae to YOLO" grep -qxF '<--dangerously-bypass-approvals-and-sandbox>' "$out.args"

for agent in codex claude opencode agy; do
  MUX_AGENT_TEST_OUTPUT="$out.$agent" WORKBENCH_AGENT=$agent "$mux_agent"
done
wb_assert "mux-agent defaults Codex to YOLO" grep -qxF '<--yolo>' "$out.codex.args"
wb_assert "AGY skips tool approval" grep -qxF '<--dangerously-skip-permissions>' "$out.agy.args"
MUX_AGENT_TEST_OUTPUT=$out.manual tmux-agent-workbench agent start codex --ask-for-approval on-request
wb_assert "explicit permission overrides the machine default" test "$(head -1 "$out.manual.args")" = '<--ask-for-approval>'
wb_assert "Claude inherits YOLO from this machine" grep -qxF '<--yolo>' "$out.claude.args"
wb_assert "OpenCode falls back to CLI defaults for unsupported modes" grep -qxF '<--no-yolo>' "$out.opencode.args"

export MUX_AGENT_TEST_OUTPUT="$out.open"
tmux new-session -d -s mux-agent-identity -n agent \
  "MUX_AGENT_TEST_OUTPUT='$out.pane' WORKBENCH_AGENT=trae WORKBENCH_PROFILE=trae-custom '$mux_agent'"
agent_pane=$(tmux list-panes -t mux-agent-identity:agent -F '#{pane_id}')
attempts=0
while [ ! -s "$out.pane" ] && [ "$attempts" -lt 30 ]; do
  sleep 0.1
  attempts=$((attempts + 1))
done
wb_assert "mux-agent stamps agent identity on its pane" test \
  "$(tmux show-option -pqv -t "$agent_pane" @workbench_agent)" = trae
wb_assert "mux-agent stamps profile identity on its pane" test \
  "$(tmux show-option -pqv -t "$agent_pane" @workbench_profile)" = trae-custom

opened=$(tmux-agent-workbench agent open mux-agent-identity "$WB_TEST_TMPDIR" "New Agent" codex 'test $HOME "quote"')
attempts=0
while [ ! -s "$out.open.args" ] && [ "$attempts" -lt 50 ]; do
  sleep 0.1
  attempts=$((attempts + 1))
done
wb_assert "agent open returns the live pane" test "$(tmux display-message -p -t "$opened" '#{pane_id}')" = "$opened"
wb_assert "agent open inherits YOLO" grep -qxF '<--yolo>' "$out.open.args"
wb_assert "agent open preserves literal prompt text" grep -qxF '<test $HOME "quote">' "$out.open.args"
cat > "$WB_TEST_BINDIR/matrix-core" <<'EOF'
#!/bin/sh
case "$*" in
  "dispatch-models --tier sol --cli traex") echo '{"args":["--model","example/model","-c","model_reasoning_effort=high"]}' ;;
  "agent-permission --plain --cli "* ) echo yolo ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$WB_TEST_BINDIR/matrix-core"
export TMUX_AGENT_WORKBENCH_BIN="$WB_TEST_BINDIR/matrix-core"
MUX_AGENT_TEST_OUTPUT=$out.tier tmux-agent-workbench agent start traex --dispatch-tier sol 'literal $HOME'
wb_assert "tier injects model" grep -qxF '<example/model>' "$out.tier.args"
wb_assert "tier preserves prompt" grep -qxF '<literal $HOME>' "$out.tier.args"
wb_assert "tier preserves permission" grep -qxF '<--dangerously-bypass-approvals-and-sandbox>' "$out.tier.args"
MUX_AGENT_TEST_OUTPUT=$out.tier tmux-agent-workbench agent start traex --dispatch-tier terra --model explicit
wb_assert "explicit model wins" grep -qxF '<explicit>' "$out.tier.args"
wb_test_report
