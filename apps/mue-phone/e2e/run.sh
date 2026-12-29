#!/bin/sh
# The walk app's end-to-end run: two throwaway Mue servers (servers.ts, with apps/mue's testkit), then the JVM test
# that drives walk-core against them (WalkE2ETest). Needs bun, Postgres binaries (as apps/mue's tests), a JDK and an
# Android SDK (Gradle configures the app modules too). Temp files go under $E2E_DIR (default /var/tmp, not /tmp);
# keep it short: the Postgres socket path must stay under about 100 characters.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d "${E2E_DIR:-/var/tmp}/mue-walk-e2e.XXXXXX")
export MUE_E2E_FILE="$dir/servers.json"
mkdir -p "$dir/tmp"
(cd "$here/../../mue" && TMPDIR="$dir/tmp" bun "$here/servers.ts") > "$dir/servers.log" 2>&1 &
pid=$!
quit() {
  if [ -f "$MUE_E2E_FILE" ]; then
    curl -fsS -X POST "$(sed 's/.*"control":"\([^"]*\)".*/\1/' "$MUE_E2E_FILE")/quit" > /dev/null 2>&1 || true
  fi
  sleep 1
  kill "$pid" 2> /dev/null || true
  rm -rf "$dir"
}
trap quit EXIT
i=0
until [ -f "$MUE_E2E_FILE" ]; do
  i=$((i + 1))
  if [ $i -gt 120 ] || ! kill -0 "$pid" 2> /dev/null; then cat "$dir/servers.log"; exit 1; fi
  sleep 1
done
cat "$dir/servers.log"
cd "$here/../android"
./gradlew --no-daemon :walk-core:test --tests '*WalkE2ETest*' --rerun
