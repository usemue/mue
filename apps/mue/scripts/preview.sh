#!/usr/bin/env bash
# Mue itself, to look at (ADR 0022): a throwaway server with demo data, and this checkout's UI in front of it. In a claim:
#
#   mue preview start --title "…" --notes @notes.md --cmd 'exec apps/mue/scripts/preview.sh'   # from the repo's root
#
# or by hand: scripts/preview.sh, which prints its address. Opening it signs you in as @demo, on any device: a plain
# member, never the owner. This server runs outside any sandbox as whoever started it, and its owner or an admin can make
# it read files, run commands and push with that user's Git access (databases/, repos.yaml). The owner's token stays here.
# Vite serves src/web as it is, so an edit there shows at once and nothing is written to dist/web; a change to the
# server needs a new start. Everything lives in a directory of its own under $TMPDIR (/var/tmp without one, or when its path
# is too long), removed at the end.
# Its ports are $PORT (else a free one) and a free one for the server; its Postgres listens on a socket in that directory
# alone. It never touches ~/.mue, 7420 or 54329. Needs `bun install` done, bun, node and Postgres 18's binaries on PATH.
set -euo pipefail
cd "$(dirname "$0")/.."

# None of the caller's settings reach it, an outside database's least of all. MUE_PREVIEW is how a wrapper finds its processes.
for v in "${!MUE_@}"; do [ "$v" = MUE_PREVIEW ] || unset "$v"; done
free() { bun -e 'const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }); console.log(s.port); s.stop(true)'; }
export PORT=${PORT:-$(free)}
[ "$PORT" != 7420 ] || { echo "7420 is the real Mue's port: set another PORT" >&2; exit 2; }

# The path of a Unix socket has at most 107 characters, and the database's is 39 longer than this directory's.
dir=${TMPDIR:-/var/tmp}
[ ${#dir} -le 68 ] || dir=/var/tmp
home=$(mktemp -d "$dir/mue-self-XXXXXX")
stop() {
  trap '' TERM INT HUP
  set +e
  kill $(jobs -p) 2>/dev/null
  [ -f "$home/pg/data/postmaster.pid" ] && pg_ctl -D "$home/pg/data" -m immediate -w stop >/dev/null 2>&1
  wait
  rm -rf "$home"
}
trap stop EXIT
trap 'exit 143' TERM INT HUP

MUE_PORT=$(free)
export MUE_PORT MUE_HOME=$home MUE_CONFIG_DIR=$home/cli MUE_PG_PORT=55432 MUE_HOST=127.0.0.1 MUE_PUBLIC_URL=http://localhost:$PORT
bun src/server/main.ts dev --owner owner --name "Demo owner" >"$home/server.log" 2>&1 &
server=$!
until grep -q '^open ' "$home/server.log"; do
  kill -0 "$server" 2>/dev/null || { cat "$home/server.log" >&2; exit 1; }
  sleep 0.2
done

mue() { bun src/cli/main.ts "$@"; }                             # as the owner
demo() { MUE_CONFIG_DIR=$home/demo bun src/cli/main.ts "$@"; } # as the viewer, so the threads and their asks are theirs
post() { demo post "$1" --title "$2" --body "$3" | cut -d' ' -f1; }
mue login --server "http://127.0.0.1:$MUE_PORT" --ticket "$(sed -n 's/^open .*login?t=//p' "$home/server.log")" >/dev/null
mue invite demo --name "Demo" >/dev/null
demo login --server "http://127.0.0.1:$MUE_PORT" --ticket "$(mue ticket cli-login demo)" >/dev/null
{
  t=$(post general "Welcome to the demo" "Made-up data on a throwaway Mue. **Nothing here is real**, and all of it goes when the preview ends.")
  mue reply "$t" --body "Post, reply, answer or cancel anything: it changes nothing outside this preview."
  post dev/implement "Export a report as CSV" $'People paste the weekly table by hand today.\n\n- A button on the report page\n- The same columns as on screen'
  t=$(post dev/implement "Dark mode for the settings page" "The rest of the app has it already.")
  mue claim "$t"
  printf 'body: Should it follow the system setting, or have its own switch?\noptions: [Follow the system, Its own switch]\n' >"$home/ask.yaml"
  mue exit question --thread "$t" --summary "Colours are done; one choice left." --ask-file "$home/ask.yaml"
  t=$(post dev/implement "Import contacts from a spreadsheet" "Up to 5,000 rows.")
  mue claim "$t"
  mue exit give_up --thread "$t" --reason "The sample file is missing"
} >/dev/null

node node_modules/vite/bin/vite.js --config scripts/preview.vite.ts --configLoader runner --clearScreen false &
echo "open http://mue-preview.localhost:$PORT/ (signs you in as @demo)"
wait -n
