#!/usr/bin/env bash
# workbench.tmux — layer 1 (agent-agnostic) TPM entrypoint.
#
# Installed as a single @tpm_plugins entry for the whole repo. This root
# entrypoint explicitly sources git/workbench-git.tmux, so no second config
# stanza is needed. Layer 2 can still opt out with @workbench-disable-git.
set -eu
CURRENT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmux set-option -gq @workbench_plugin_dir "$CURRENT_DIR"
tmux set-option -gq @workbench_shared_status 1
tmux set-option -gq @workbench_status_ready 0

# Bridge a tmux option to a global env var, only if the user actually set it —
# leave it alone otherwise so the scripts' own `${VAR:-default}` applies.
bridge_option() {
  val="$(tmux show-option -gqv "$1" 2>/dev/null || true)"
  if [ -n "$val" ]; then
    tmux set-environment -g "$2" "$val"
  fi
}
bridge_option "@workbench-agent" "WORKBENCH_AGENT"
bridge_option "@workbench-git-tool" "WORKBENCH_GIT_TOOL"

# Opinionated defaults remain overrideable through the same tmux options.
if [ -z "$(tmux show-option -gqv @workbench-agent 2>/dev/null || true)" ]; then
  tmux set-option -g @workbench-agent codex
  tmux set-environment -g WORKBENCH_AGENT codex
fi
if [ -z "$(tmux show-option -gqv @workbench-responsive-zoom 2>/dev/null || true)" ]; then
  tmux set-option -g @workbench-responsive-zoom on
fi

# Task names are assigned by agents once, not derived from terminal status/title.
# Users who prefer tmux's automatic names can opt in through this plugin option.
window_automatic_rename="$(tmux show-option -gqv @workbench-window-automatic-rename 2>/dev/null || true)"
case $window_automatic_rename in
  on|off) ;;
  *) window_automatic_rename=off
     tmux set-option -g @workbench-window-automatic-rename off ;;
esac
tmux set-window-option -g automatic-rename "$window_automatic_rename"

. "$CURRENT_DIR/lib/bind-tracked.sh"

# Prepend this plugin's bin/ to the global PATH so anything tmux spawns from
# here on (panes, the agent's own shell-tool calls) can reach these commands
# by bare name — covers every real call site except bootstrapping the very
# first session from a shell tmux never touched (README covers that case).
current_path="$(tmux show-environment -g PATH 2>/dev/null | sed -n 's/^PATH=//p')"
[ -n "$current_path" ] || current_path="$PATH"
case ":$current_path:" in
  *":$CURRENT_DIR/bin:"*) : ;;  # already present (config reload) — don't duplicate
  *) tmux set-environment -g PATH "$CURRENT_DIR/bin:$current_path" ;;
esac

# Publish Workbench's status model through the adaptive theme's generic context
# interface. The theme owns presentation only; all Agent semantics, usage data,
# commands, and mouse behavior remain here. Recursive formats let either plugin
# load first and survive every later theme repaint.
tmux set-option -g @adaptive_context_state '#{@workbench_window_state}'
tmux set-option -g @adaptive_context_label '#{@workbench_window_label}'
tmux set-option -g @adaptive_context_visible '#{==:#{@workbench_window_has_agent},1}'
tmux set-option -g @adaptive_context_range_open '#[range=user|wb_agent]'
tmux set-option -g @adaptive_context_range_close '#[range=]'
tmux set-option -g @adaptive_session_range_open '#[range=user|wb_sidebar]'
tmux set-option -g @adaptive_session_range_close '#[range=]'
tmux set-option -g @adaptive_host_icon '󰍹'
tmux set-option -g @adaptive_host_range_open '#[range=user|wb_host]'
tmux set-option -g @adaptive_host_range_close '#[range=]'
tmux set-option -g @adaptive_cpu_range_open '#[range=user|wb_cpu]'
tmux set-option -g @adaptive_cpu_range_close '#[range=]'
. "$CURRENT_DIR/lib/host-metrics.sh"
# Register named actions independently of their placement. The theme order
# options compose these IDs into the four status regions.
tmux set-option -goq @adaptive_action_workbench_menu_icon ''
tmux set-option -goq @adaptive_action_workbench_menu_range wb_workbench
tmux set-option -goq @adaptive_action_workbench_menu_visible 1
tmux set-option -goq @adaptive_action_workbench_quick_agent_icon '+'
tmux set-option -goq @adaptive_action_workbench_quick_agent_range wb_quick_agent
tmux set-option -goq @adaptive_action_workbench_quick_agent_visible 1
tmux set-option -goq @adaptive_action_workbench_extract_icon ''
tmux set-option -goq @adaptive_action_workbench_extract_range wb_extract_url
tmux set-option -goq @adaptive_action_workbench_extract_visible 1
tmux set-option -goq @adaptive_status_left_accent_order 'session'
# Remove the retired status-bar action from existing named layouts.
for region in left_accent left_neutral right_accent right_neutral; do
  option="@adaptive_status_${region}_order"
  order=$(tmux show-option -gqv "$option")
  case " $order " in
    *' action:workbench_kanban '*)
      order=$(printf '%s\n' "$order" | awk '{
        for (i = 1; i <= NF; i++) if ($i != "action:workbench_kanban") {
          printf "%s%s", (printed++ ? " " : ""), $i
        }
        printf "\n"
      }')
      tmux set-option -gq "$option" "$order"
      ;;
  esac
done
tmux set-option -goq @adaptive_status_left_neutral_order 'action:workbench_menu action:workbench_quick_agent'
for property in icon range visible active; do
  tmux set-option -guq "@adaptive_action_workbench_kanban_${property}"
done
# Older adaptive themes read numbered slots. Bridge an empty or default
# layout while leaving custom numbered actions in place.
legacy_left=
for slot in 1 2 3; do
  legacy_left="$legacy_left/$(tmux show-option -gqv "@adaptive_action_${slot}_range")"
done
case $legacy_left in
  ///)
    for slot in 1 2 3; do
      if [ -n "$(tmux show-option -gqv "@adaptive_action_${slot}_icon")" ]; then legacy_left=custom; fi
    done
    ;;
  /wb_workbench/wb_quick_agent/)
    if [ -n "$(tmux show-option -gqv @adaptive_action_3_icon)" ]; then legacy_left=custom; fi
    ;;
esac
case $legacy_left in
  ///|/wb_workbench/wb_quick_agent/|/wb_workbench/wb_kanban/wb_quick_agent)
    slot=0
    for action in workbench_menu workbench_quick_agent; do
      slot=$((slot + 1))
      for property in icon range visible active; do
        tmux set-option -gq "@adaptive_action_${slot}_${property}" \
          "$(tmux show-option -gqv "@adaptive_action_${action}_${property}")"
      done
    done
    if [ "$legacy_left" = /wb_workbench/wb_kanban/wb_quick_agent ]; then
      for property in icon range visible active; do
        tmux set-option -guq "@adaptive_action_3_${property}"
      done
    fi
    ;;
esac
for slot in 1 2 3; do
  if [ "$(tmux show-option -gqv "@adaptive_action_${slot}_range")" = wb_kanban ]; then
    for property in icon range visible active; do
      tmux set-option -guq "@adaptive_action_${slot}_${property}"
    done
  fi
done
tmux set-option -goq @adaptive_status_right_accent_order 'context'
tmux set-option -goq @adaptive_status_right_neutral_order \
  'action:workbench_extract cpu time date battery host'
tmux set-option -g @adaptive_usage ''
tmux set-option -g @adaptive_usage_range_open '#[range=user|wb_usage]'
tmux set-option -g @adaptive_usage_range_close '#[range=]'
. "$CURRENT_DIR/lib/status-usage.sh"
tmux set-option -s command-alias[920] \
  "wb-workbench-status-menu=run-shell \"'$CURRENT_DIR/bin/workbench-status-popup' workbench '#{client_name}' '#{pane_id}'\""
tmux set-option -s command-alias[921] \
  "wb-agent-status-menu=run-shell \"'$CURRENT_DIR/bin/workbench-status-popup' agent '#{client_name}' '#{pane_id}' --focus-agent\""
tmux set-option -s command-alias[922] "wb-sidebar-status=run-shell -b \"$CURRENT_DIR/bin/wb-responsive '#{window_id}' '#{client_name}'\""
tmux set-option -s command-alias[923] \
  "wb-other-status=run-shell -b \"$CURRENT_DIR/bin/workbench-status-click '#{mouse_status_range}' '#{pane_id}' root '#{client_name}' '#{window_id}'\""
status_click_action="if-shell -F '#{==:#{mouse_status_range},wb_prefix}' 'wb-sidebar-status' \"if-shell -F '#{==:#{mouse_status_range},wb_workbench}' 'wb-workbench-status-menu' \\\"if-shell -F '#{==:#{mouse_status_range},wb_agent}' 'wb-agent-status-menu' \\\\\\\"if-shell -F '#{==:#{mouse_status_range},wb_sidebar}' 'wb-sidebar-status' 'wb-other-status'\\\\\\\"\\\"\""
tmux set-option -s command-alias[924] \
  "wb-host-status=run-shell \"'$CURRENT_DIR/bin/workbench-status-popup' host '#{client_name}' '#{pane_id}'\""
tmux set-option -s command-alias[925] \
  "wb-usage-status=run-shell \"'$CURRENT_DIR/bin/workbench-agent-usage' menu '#{client_name}'\""
tmux set-option -su command-alias[928] 2>/dev/null || true
tmux set-option -s command-alias[929] \
  "wb-metrics-status=run-shell \"'$CURRENT_DIR/bin/workbench-host-metrics-menu' '#{client_name}' '#{pane_id}'\""
tmux set-option -s command-alias[930] \
  "wb-quick-agent-status=run-shell \"'$CURRENT_DIR/bin/workbench-status-popup' create '#{client_name}' '#{pane_id}'\""
tmux set-option -s command-alias[926] "wb-static-status=$status_click_action"
tmux set-option -s command-alias[927] \
  'wb-status-route=if-shell -F "#{==:#{mouse_status_range},wb_cpu}" wb-metrics-status "if-shell -F '\''#{==:#{mouse_status_range},wb_host}'\'' wb-host-status \"if-shell -F '\''#{==:#{mouse_status_range},wb_usage}'\'' wb-usage-status wb-static-status\""'
# Open after release so each status action receives a complete click event.
# Empty branches must emit nothing: display-message -p enters the output pager.
# Unbound mouse motion (including pane borders) must not consume prefix.
# Bound prefix commands retain their normal behaviour; Escape cancels.
# Copy root mouse actions so clicks cancel prefix and keep their original
# action and mouse coordinates (send-keys -K loses the mouse event).
tmux bind-key -T root MouseDown3Status if-shell -F '#{==:0,1}' '' ''
tmux list-keys -T root | sed -En \
  '/ -T root +(Mouse|Wheel)/ { s/ -T root / -T prefix /; s/( -T prefix +[^ ]* +)/\1switch-client -T root \\; /; p; }' | tmux source-file -
# tmux reports motion through Any but does not accept MouseMove* bindings.
# Event-local mouse formats cover panes, borders and status (including column
# zero); they are empty for keyboard events, which keep the normal root reset.
tmux bind-key -T prefix Any if-shell -F \
  '#{||:#{!=:#{mouse_pane},},#{!=:#{mouse_status_line},}}' \
  'switch-client -T prefix' ''
tmux bind-key -T prefix Escape switch-client -T root
# Route on release so each click toggles the sidebar exactly once.
tmux bind-key -T root MouseDown1Status if-shell -F '#{==:0,1}' '' ''
tmux bind-key -T prefix MouseDown1Status switch-client -T prefix
tmux bind-key -T root MouseUp1Status wb-status-route
tmux bind-key -T prefix MouseUp1Status 'switch-client -T root ; wb-status-route'

# If the optional theme loaded first, ask it to consume the newly registered
# context values once. Future theme repaints read the same retained options.
adaptive_theme_dir="$(tmux show-option -gqv @adaptive_theme_dir 2>/dev/null || true)"
if [ -n "$adaptive_theme_dir" ] && [ -x "$adaptive_theme_dir/tmux-adaptive-theme.tmux" ]; then
  "$adaptive_theme_dir/tmux-adaptive-theme.tmux"
fi

# The public repo picker requires fzf-tmux.
if ! command -v fzf-tmux >/dev/null 2>&1; then
  tmux display-message "tmux-agent-workbench: fzf-tmux not found — the sidebar inspect picker won't work until it's installed"
fi

bind_tracked "@workbench-key-inspect" "@workbench-_bound-inspect" "" \
  "open temporary Git tool" run-shell -b "TMUX_PANE='#{pane_id}' tmux-agent-workbench pick repo"
bind_tracked "@workbench-key-project" "@workbench-_bound-project" "" \
  "pick tmuxinator workbench project" run-shell -b "tmux-agent-workbench pick project"

bind_layout() {
  bind_tracked "$1" "$2" "$3" "$4" run-shell -b \
    "$CURRENT_DIR/bin/workbench-layout '$5' '#{pane_id}'"
}
bind_layout @workbench-key-layout-spread @workbench-_bound-layout-spread e "spread panes without resizing sidebar" -E
bind_layout @workbench-key-layout-next @workbench-_bound-layout-next Space "next layout without resizing sidebar" -n
bind_layout @workbench-key-layout-even-horizontal @workbench-_bound-layout-even-horizontal M-1 "even-horizontal without resizing sidebar" even-horizontal
bind_layout @workbench-key-layout-even-vertical @workbench-_bound-layout-even-vertical M-2 "even-vertical without resizing sidebar" even-vertical
bind_layout @workbench-key-layout-main-horizontal @workbench-_bound-layout-main-horizontal M-3 "main-horizontal without resizing sidebar" main-horizontal
bind_layout @workbench-key-layout-main-vertical @workbench-_bound-layout-main-vertical M-4 "main-vertical without resizing sidebar" main-vertical
bind_layout @workbench-key-layout-tiled @workbench-_bound-layout-tiled M-5 "tiled without resizing sidebar" tiled
bind_layout @workbench-key-layout-main-horizontal-mirrored @workbench-_bound-layout-main-horizontal-mirrored M-6 "main-horizontal-mirrored without resizing sidebar" main-horizontal-mirrored
bind_layout @workbench-key-layout-main-vertical-mirrored @workbench-_bound-layout-main-vertical-mirrored M-7 "main-vertical-mirrored without resizing sidebar" main-vertical-mirrored

bind_pane() {
  bind_tracked "$1" "$2" "$3" "$4" run-shell "$CURRENT_DIR/bin/workbench-select-pane '$5'"
}
bind_pane @workbench-key-pane-left @workbench-_bound-pane-left h "select pane left with responsive zoom" -L
bind_pane @workbench-key-pane-down @workbench-_bound-pane-down j "select pane down with responsive zoom" -D
bind_pane @workbench-key-pane-up @workbench-_bound-pane-up k "select pane up with responsive zoom" -U
bind_pane @workbench-key-pane-right @workbench-_bound-pane-right l "select pane right with responsive zoom" -R
bind_pane @workbench-key-pane-last @workbench-_bound-pane-last o "select next pane with responsive zoom" next
bind_pane @workbench-key-pane-previous @workbench-_bound-pane-previous O "select previous pane with responsive zoom" previous
bind_pane @workbench-key-pane-left-ctrl @workbench-_bound-pane-left-ctrl C-h "select pane left with responsive zoom" -L
bind_pane @workbench-key-pane-down-ctrl @workbench-_bound-pane-down-ctrl C-j "select pane down with responsive zoom" -D
bind_pane @workbench-key-pane-up-ctrl @workbench-_bound-pane-up-ctrl C-k "select pane up with responsive zoom" -U
bind_pane @workbench-key-pane-right-ctrl @workbench-_bound-pane-right-ctrl C-l "select pane right with responsive zoom" -R
bind_pane @workbench-key-pane-left-arrow @workbench-_bound-pane-left-arrow Left "select pane left with responsive zoom" -L
bind_pane @workbench-key-pane-down-arrow @workbench-_bound-pane-down-arrow Down "select pane down with responsive zoom" -D
bind_pane @workbench-key-pane-up-arrow @workbench-_bound-pane-up-arrow Up "select pane up with responsive zoom" -U
bind_pane @workbench-key-pane-right-arrow @workbench-_bound-pane-right-arrow Right "select pane right with responsive zoom" -R

bind_tracked @workbench-key-agent-menu @workbench-_bound-agent-menu M-a "open agent command menu" \
  run-shell "$CURRENT_DIR/bin/workbench-menu agent '#{client_name}' '#{pane_id}'"
bind_tracked @workbench-key-mobile-menu @workbench-_bound-mobile-menu M-t "open Workbench menu" \
  run-shell -b "$CURRENT_DIR/bin/tmux-agent-workbench-cli menu --client '#{client_name}' --pane '#{pane_id}'"
bind_tracked @workbench-key-main-menu @workbench-_bound-main-menu m "open Workbench menu" \
  run-shell -b "$CURRENT_DIR/bin/tmux-agent-workbench-cli menu --client '#{client_name}' --pane '#{pane_id}'"
bind_tracked @workbench-key-pane-mark @workbench-_bound-pane-mark M-m "mark pane" \
  select-pane -m

# Attention v2 is an additive Rust subsystem; the existing task/worktree tools
# above remain independent. The public tmux-agent-workbench command is a shell
# dispatcher, so the plugin must resolve the internal Rust core explicitly.
. "$CURRENT_DIR/lib/resolve-core.sh"
ATTENTION_BIN=$(workbench_core_path "$CURRENT_DIR") || ATTENTION_BIN=

if [ -n "$ATTENTION_BIN" ]; then
  tmux set-option -g @workbench_attention_bin "$ATTENTION_BIN"
  # Sidebars are derived UI, not user panes. Resurrect would otherwise restore
  # each one as an empty shell and then our auto-create hook would add another
  # sidebar beside it. Filter sidebar records and substitute the main-only
  # layout captured by the layout controller.
  tmux set-option -g @resurrect-hook-post-save-layout \
    "'$CURRENT_DIR/bin/workbench-resurrect-save-hook'"
  # Keep the session-less relaunch feature available without requiring a
  # second TPM plugin. The restore hook still requires an exact user voucher.
  if [ -z "$(tmux show-option -gqv @assistant-resurrect-relaunch 2>/dev/null || true)" ]; then
    tmux set-option -g @assistant-resurrect-relaunch on
  fi
  # Respect explicit continuum settings from the user's tmux.conf.
  if [ -z "$(tmux show-option -gqv @continuum-save-interval 2>/dev/null || true)" ]; then
    tmux set-option -g @continuum-save-interval 5
  fi
  if [ -z "$(tmux show-option -gqv @continuum-restore 2>/dev/null || true)" ]; then
    tmux set-option -g @continuum-restore on
  fi
  # Workbench coordinates its assistant adapters, native lifecycle identities,
  # and team metadata around the tmux-resurrect layout snapshot.
  tmux set-option -g @resurrect-hook-post-save-all \
    "'$CURRENT_DIR/bin/workbench-resurrect-save-all'"
  # Preserve any previously configured pre-restore hook when composing ours.
  restore_pre_hook="'$CURRENT_DIR/bin/workbench-resurrect-pre-restore'"
  previous_pre_hook=$(tmux show-option -gqv @resurrect-hook-pre-restore-all 2>/dev/null || true)
  if [ "$previous_pre_hook" != "$restore_pre_hook" ]; then
    tmux set-option -g @workbench-resurrect-prior-pre-restore-all "$previous_pre_hook"
  fi
  tmux set-option -g @resurrect-hook-pre-restore-all "$restore_pre_hook"
  tmux set-option -g @resurrect-hook-post-restore-all \
    "'$CURRENT_DIR/bin/workbench-resurrect-restore-all'"
  expected_version="$(sed -n 's/^version *= *"\([^"]*\)"/\1/p' "$CURRENT_DIR/Cargo.toml" | head -1)"
  installed_version="$($ATTENTION_BIN --version 2>/dev/null | awk '{print $2}')"
  if [ -n "$expected_version" ] && [ "$installed_version" != "$expected_version" ]; then
    tmux display-message "tmux-agent-workbench: binary $installed_version differs from repo $expected_version; run ./install"
  fi
  # Initial config loading precedes the first session. Starting the daemon
  # there makes its has-session liveness check exit before tmux is ready.
  # Reloads can start immediately; cold starts use after-new-session instead.
  daemon_start="\"$ATTENTION_BIN\" daemon ensure >/dev/null 2>&1 || tmux display-message 'tmux-agent-workbench: daemon failed to start; run doctor'"
  tmux set-hook -g 'after-new-session[921]' "run-shell -b \"${daemon_start//\"/\\\"}\""
  tmux run-shell -b "if tmux has-session 2>/dev/null; then $daemon_start; fi"
  tmux set-hook -g 'after-new-window[921]' \
    "run-shell -b '\"$ATTENTION_BIN\" daemon wake >/dev/null 2>&1'"
  tmux set-hook -g 'after-split-window[921]' \
    "run-shell -b '\"$ATTENTION_BIN\" daemon wake >/dev/null 2>&1'"
  tmux set-hook -g 'pane-exited[921]' \
    "run-shell -b '\"$ATTENTION_BIN\" daemon wake >/dev/null 2>&1'"

  "$ATTENTION_BIN" sidebar-control configure
  tmux run-shell -b "\"$ATTENTION_BIN\" sidebar-control ensure-all >/dev/null 2>&1"
  current_delay="$(tmux show-option -gqv @sidebar_auto_create_delay 2>/dev/null || true)"
  [ -n "$current_delay" ] || tmux set-option -g @sidebar_auto_create_delay 0

  bind_tracked "@workbench-key-sidebar" "@workbench-_bound-sidebar" "Tab" \
    "toggle Workbench agent sidebar" run-shell \
    "$CURRENT_DIR/bin/wb-responsive '#{window_id}' '#{client_name}'"
  bind_tracked "@workbench-key-sidebar-all" "@workbench-_bound-sidebar-all" "" \
    "toggle Workbench agent sidebars in all windows" run-shell -b \
    "$ATTENTION_BIN sidebar-control toggle-all"

  if [ "$(tmux show-option -gqv @sidebar_auto_create 2>/dev/null || true)" != "off" ]; then
    tmux set-hook -g 'after-new-window[920]' \
      "run-shell -b 'sleep \"#{@sidebar_auto_create_delay}\"; \"$ATTENTION_BIN\" sidebar-control toggle \"#{window_id}\" --create-only'"
  else
    tmux set-hook -gu 'after-new-window[920]' 2>/dev/null || true
  fi
  tmux set-hook -g 'client-attached[920]' \
    "run-shell -b '$CURRENT_DIR/bin/workbench-responsive-maintain \"$ATTENTION_BIN\" \"#{client_name}\"'"
  tmux set-hook -g 'client-detached[920]' \
    "run-shell -b \"\\\"$ATTENTION_BIN\\\" client remember --attachment '#{hook_client}' --pane '#{hook_pane}' --session '#{hook_session}' >/dev/null 2>&1\""
  tmux set-hook -g 'client-resized[920]' \
    "run-shell -b '$CURRENT_DIR/bin/workbench-responsive-maintain \"$ATTENTION_BIN\" \"#{client_name}\"'"
  tmux set-hook -g 'client-session-changed[920]' \
    "run-shell -b '$CURRENT_DIR/bin/workbench-responsive-maintain \"$ATTENTION_BIN\" \"#{client_name}\"'"
  tmux set-hook -g 'session-window-changed[920]' \
    "run-shell -b '$CURRENT_DIR/bin/workbench-responsive-maintain \"$ATTENTION_BIN\" \"#{client_name}\"'"
  tmux set-hook -g 'window-resized[920]' \
    "run-shell -b '$CURRENT_DIR/bin/workbench-responsive-maintain \"$ATTENTION_BIN\" \"#{hook_window}\"'"
  tmux set-hook -g 'after-kill-pane[920]' \
    "run-shell -b 'sleep 0.05; \"$ATTENTION_BIN\" sidebar-control maintain \"#{window_id}\" >/dev/null 2>&1'"
  tmux set-hook -g 'pane-exited[920]' \
    "run-shell -b 'sleep 0.05; \"$ATTENTION_BIN\" sidebar-control maintain \"#{window_id}\" >/dev/null 2>&1'"
  tmux set-hook -gu 'after-resize-pane[920]' 2>/dev/null || true
  tmux bind-key -T root MouseDragEnd1Border run-shell -b \
    "\"$ATTENTION_BIN\" sidebar-control remember \"#{?mouse_pane,#{mouse_pane},#{pane_id}}\""
  case "$(tmux show-hooks -g client-detached 2>/dev/null)" in
    *'client-detached[930]'*'@last-detached-pane'*)
      tmux set-hook -gu 'client-detached[930]' 2>/dev/null || true
      tmux set-option -gu @last-detached-pane 2>/dev/null || true
      ;;
  esac
  tmux set-hook -gu 'client-attached[930]' 2>/dev/null || true
  tmux set-hook -gu 'client-resized[930]' 2>/dev/null || true

  bind_tracked "@workbench-key-session" "@workbench-_bound-session" "" \
    "pick tmux session by agent attention" run-shell -b \
    "$ATTENTION_BIN pick session 2>/dev/null || tmux display-message 'Workbench: session picker unavailable'"
  bind_tracked "@workbench-key-agent" "@workbench-_bound-agent" "" \
    "pick agent" run-shell -b \
    "$ATTENTION_BIN pick agent 2>/dev/null || tmux display-message 'Workbench: Agent picker unavailable'"
  bind_tracked "@workbench-key-attention" "@workbench-_bound-attention" "" \
    "jump to next agent attention" run-shell -b \
    "$ATTENTION_BIN attention next 2>/dev/null || tmux display-message 'Workbench: attention unavailable'"
else
  tmux display-message "tmux-agent-workbench: attention binary missing; run ./install"
fi

# A configured Termux Web gateway starts with its tmux server.
case ${PREFIX:-} in
  /data/data/com.termux/*)
    sh "$CURRENT_DIR/lib/termux-web-hook.sh" register
    tmux run-shell -b "sh '$CURRENT_DIR/lib/termux-web-hook.sh' start"
    ;;
esac

# Layer 2 ships with this plugin and self-gates on @workbench-disable-git.
# Source it here so one TPM plugin entry is a complete installation.
if [ -f "$CURRENT_DIR/git/workbench-git.tmux" ]; then
  . "$CURRENT_DIR/git/workbench-git.tmux"
fi
