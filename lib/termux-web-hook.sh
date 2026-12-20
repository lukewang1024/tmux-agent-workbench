#!/bin/sh
# Start only configured Termux Web gateways bound to this tmux socket.
set -eu
prefix=${PREFIX:?Termux PREFIX is required}
tmux=$prefix/bin/tmux
export SVDIR="$prefix/var/service" LOGDIR="$prefix/var/log"

case ${1:-} in
  register)
    helper=$(CDPATH='' cd -- "$(dirname "$0")" && pwd -P)/termux-web-hook.sh
    escaped=$(printf '%s' "$helper" | sed "s/'/'\\\\''/g")
    set -- "${2:-}"
    if [ -n "$1" ]; then
      set -- -S "$1"
    else
      set --
    fi
    "$tmux" "$@" set-hook -g 'session-created[922]' "run-shell -b \"sh '$escaped' start\""
    ;;
  start)
    socket=$("$tmux" display-message -p '#{socket_path}') || exit 0
    for service in "$SVDIR"/tmux-agent-workbench-web-*; do
      [ -r "$service/web-socket" ] || continue
      IFS= read -r bound < "$service/web-socket" || continue
      [ "$socket" = "$bound" ] || continue
      "$prefix/bin/service-daemon" start >/dev/null 2>&1 || :
      "$prefix/bin/sv" -w 8 start "${service##*/}" >/dev/null 2>&1 || :
    done
    ;;
  *) exit 2 ;;
esac
