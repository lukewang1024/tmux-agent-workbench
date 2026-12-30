#!/bin/sh
# The host musl-gcc wrapper uses x86_64 headers even with -m32. Bundled
# SQLite must agree with Rust's i586 musl runtime about stat and pthreads.
set -eu
root=$(mktemp -d "$RUNNER_TEMP/ish-musl.XXXXXX")
cd "$root"
fetch_musl() {
  curl -fsSL --max-time 90 --retry 2 "$1" -o source.tar.gz &&
    echo 'a9a118bbe84d8764da0ea0d28b3ab3fae8477fc7e4085d90102b8596fc7c75e4  source.tar.gz' | sha256sum -c -
}
fetch_musl https://musl.libc.org/releases/musl-1.2.5.tar.gz ||
  fetch_musl https://distfiles.macports.org/musl/musl-1.2.5.tar.gz
tar -xzf source.tar.gz
make -s -C musl-1.2.5 ARCH=i386 prefix="$root" install-headers
{
  echo 'CC_i586_unknown_linux_musl=gcc'
  echo "CFLAGS_i586_unknown_linux_musl=-m32 -march=i586 -nostdinc -isystem $root/include -isystem $(gcc -print-file-name=include)"
} >> "$GITHUB_ENV"
