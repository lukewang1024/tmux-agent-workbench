#!/bin/sh
# Many resize notifications for one window must not queue behind the layout lock.
set -eu
root=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export XDG_RUNTIME_DIR="$tmp" PATH="$tmp:$PATH"
ln -s "$root/tests/fixtures/fake-responsive-tmux" "$tmp/tmux"
cat >"$tmp/core" <<'CORE'
#!/bin/sh
set -eu
printf '%s\n' "$*" >>"$XDG_RUNTIME_DIR/calls"
if [ "$3" = '@40' ]; then
  i=0
  until [ -f "$XDG_RUNTIME_DIR/ready" ]; do
    i=$((i + 1))
    [ "$i" -lt 200 ] || exit 1
    sleep 0.05
  done
fi
CORE
chmod +x "$tmp/core"
maintain_window() {
  "$root/bin/workbench-responsive-maintain" "$tmp/core" "$1"
}
maintain_window @40 &
first=$!
i=0
until [ -s "$tmp/calls" ]; do
  i=$((i + 1))
  [ "$i" -lt 100 ] || exit 1
  sleep 0.05
done
i=0
while [ "$i" -lt 30 ]; do
  maintain_window @40
  i=$((i + 1))
done
maintain_window @41
touch "$tmp/ready"
wait "$first"
maintain_window @40
[ "$(grep -cx 'sidebar-control maintain @40' "$tmp/calls")" = 2 ]
[ "$(grep -cx 'sidebar-control maintain @41' "$tmp/calls")" = 1 ]
[ ! -d "$tmp/workbench-window-12345-40.lock" ]
