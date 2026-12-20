#!/bin/sh
# Sourced by the Workbench launcher before Node starts.
workbench_termux_web_dependencies()
{
  web_dir=$1/web
  configure_only=$2
  shift 2

  node_path=${TMUX_AGENT_WORKBENCH_NODE:-${PREFIX:?Termux PREFIX is required}/bin/node}
  if ! "$node_path" -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)' 2>/dev/null; then
    if [ -n "${TMUX_AGENT_WORKBENCH_NODE:-}" ]; then
      echo 'The selected Workbench Node.js must be version 22 or newer.' >&2
      return 1
    fi
    set -- "$@" nodejs
  fi
  if [ "$configure_only" = 0 ]; then
    [ -x "$PREFIX/bin/npm" ] || set -- "$@" npm
    [ -x "$PREFIX/bin/tmux" ] || set -- "$@" tmux
    [ -x "$PREFIX/bin/service-daemon" ] && [ -x "$PREFIX/bin/sv" ] || set -- "$@" termux-services
  fi
  if [ "$#" -gt 0 ]; then
    "$PREFIX/bin/pkg" install -y "$@" || return
  fi
  if [ "$configure_only" = 0 ]; then
    "$PREFIX/bin/npm" ci --omit=dev --prefix "$web_dir" || return
  fi
  TMUX_AGENT_WORKBENCH_NODE=$node_path
  export TMUX_AGENT_WORKBENCH_NODE
}
