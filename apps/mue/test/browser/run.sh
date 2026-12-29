#!/usr/bin/env bash
# Runs one browser suite against its own throwaway dev server:
# a fresh MUE_HOME under $TMPDIR (default /tmp), its own ports, bound to 127.0.0.1, an admin token
# from the login ticket `dev` prints. Stops the server and its Postgres cluster afterwards, removes the MUE_HOME, and
# prints the server's log when the suite fails.
#
#   MUE_PLAYWRIGHT=<path to a playwright module> [MUE_CHROMIUM=<browser>] test/browser/run.sh project-page
#
# Needs a built UI in dist/web, Postgres 18's binaries on PATH, node, curl and jq. Optional: MUE_PORT (default 17600),
# MUE_PG_PORT (default 55600), MUE_CLEAR_LEADS=1 to remove the seed's `leads:` first, so project-page's matrix owns its
# leads channel and runs L1 and P4 instead of skipping them.
#
# The server keeps everything under its fresh MUE_HOME: run.sh sets MUE_HOME, MUE_HOST, MUE_PUBLIC_URL and MUE_BASE,
# and unsets MUE_DATABASE_URL, MUE_UPLOADS and MUE_UPLOADS_ENDPOINT, so an inherited outside database or uploads store
# is never written. Other MUE_* variables pass through to the suite.
set -euo pipefail

suite=${1:?usage: test/browser/run.sh <project-page|lead-conversation|lead-templates|docs-workspace|live-refetch|rolodex>}
cd "$(dirname "$0")/../.."
[ -f "test/browser/$suite.mjs" ] || { echo "no suite test/browser/$suite.mjs" >&2; exit 2; }
[ -f dist/web/index.html ] || { echo "no UI in dist/web: build it first" >&2; exit 2; }

home=$(mktemp -d "${TMPDIR:-/tmp}/mue-browser-XXXXXX")
unset MUE_DATABASE_URL MUE_UPLOADS MUE_UPLOADS_ENDPOINT
export MUE_HOME=$home MUE_PORT=${MUE_PORT:-17600} MUE_PG_PORT=${MUE_PG_PORT:-55600} MUE_HOST=127.0.0.1
export MUE_PUBLIC_URL=http://127.0.0.1:$MUE_PORT MUE_BASE=http://127.0.0.1:$MUE_PORT
log=$home/server.log
pid=

stop() {
  status=$?
  set +e
  [ -n "$pid" ] && kill "$pid" 2>/dev/null && wait "$pid" 2>/dev/null
  [ -f "$home/pg/data/postmaster.pid" ] && pg_ctl -D "$home/pg/data" -m fast -w stop >/dev/null
  if [ "$status" -ne 0 ]; then echo "--- server log"; cat "$log"; fi
  rm -rf "$home"
  exit "$status"
}
trap stop EXIT

bun src/server/main.ts dev --owner ci >"$log" 2>&1 &
pid=$!
for _ in $(seq 1 120); do
  grep -q '^open ' "$log" && break
  kill -0 "$pid" 2>/dev/null || { echo "the server exited" >&2; exit 1; }
  sleep 0.5
done
ticket=$(sed -n 's/^open .*login?t=//p' "$log")
[ -n "$ticket" ] || { echo "the server printed no login link in 60 s" >&2; exit 1; }
MUE_TOKEN=$(curl -sSf -X POST "$MUE_BASE/v1/auth/exchange" -H 'content-type: application/json' \
  -d "{\"ticket\":\"$ticket\"}" | jq -er .token)
export MUE_TOKEN

if [ "${MUE_CLEAR_LEADS:-}" = 1 ]; then
  node --input-type=module -e '
    const api = async (method, path, body) => {
      const r = await fetch(process.env.MUE_BASE + path, { method, headers: { authorization: `Bearer ${process.env.MUE_TOKEN}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
      return r.json();
    };
    const f = await api("GET", "/v1/config/file?path=ops/installation.yaml");
    const text = (f.text ?? f.content).replace(/^leads:.*\n?/m, "");
    const d = await api("POST", "/v1/config/drafts", { files: { "ops/installation.yaml": text }, title: "CI: no leads channel" });
    await api("POST", `/v1/config/drafts/${d.id}/merge`, { expected_version: Number(d.version), diff_hash: d.diff_hash });
  '
fi

node "test/browser/$suite.mjs"
