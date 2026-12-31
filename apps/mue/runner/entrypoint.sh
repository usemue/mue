#!/bin/bash
# Boots one ephemeral wrapper of a Mue worker class (ADR 0014) in a container, then becomes it. How to run one: docs/agents.md.
#
# Required:  MUE_SERVER        the Mue server, e.g. https://mue.example.com
#            MUE_CLASS_TOKEN   the class token from `mue fleet rotate <class>` (a secret)
# Optional:  MUE_CLASS         the class's handle, for the default wrapper name
#            MUE_WORKER_NAME   the wrapper's name (default <class>-<ECS task ID>, else the hostname)
#            MUE_CAPACITY      claims run at once (default 1)
#            MUE_ONCE          1: take one claim, then exit (mue host run --once)
#            MUE_IDLE_TIMEOUT  exit after this long without work, such as 5m (mue host run --idle-timeout)
#            MUE_RUNTIME_MODE  T3's access level for every run (default full-access)
#            MUE_WORKSPACES    "name=https://host/repo.git …": each is cloned and advertised as workspace `name`
#            GH_TOKEN          GitHub, for git over HTTPS and gh (read from the environment on each use, never written)
#            ANTHROPIC_API_KEY, OPENAI_API_KEY, …  for the agent CLIs T3 runs
#
# No value of any of these is ever printed. PID 1 (tini) and this script run as root only so that the container's
# environment, which holds the class token, is unreadable to the mue user the agents run as (/proc/<pid>/environ is
# its owner's). Every other process runs as mue, and none but the one enrolment is given the class token.
#
# An image built from an environment (ADR 0029) has its boot.sh in /etc/mue/environment. It runs as mue, after the enrolment.
set -euo pipefail
umask 077

log() { printf '%s mue-runner: %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { log "$*"; exit 64; }

missing=()
for v in MUE_SERVER MUE_CLASS_TOKEN; do [ -n "${!v:-}" ] || missing+=("$v"); done
[ ${#missing[@]} -eq 0 ] || die "missing required environment: ${missing[*]} (docs/agents.md says how to run this image)"
[[ "$MUE_SERVER" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]+)?/?$ ]] || die "MUE_SERVER must be an http(s) origin such as https://mue.example.com"
capacity=${MUE_CAPACITY:-1}
[[ "$capacity" =~ ^[1-9][0-9]?$ ]] || die "MUE_CAPACITY must be a whole number from 1 to 99"
stay=()
case "${MUE_ONCE:-}" in
  "" | 0) ;;
  1) stay+=(--once) ;;
  *) die "MUE_ONCE must be 1, or unset" ;;
esac
if [ -n "${MUE_IDLE_TIMEOUT:-}" ]; then
  [[ "$MUE_IDLE_TIMEOUT" =~ ^[1-9][0-9]*[smh]$ ]] || die "MUE_IDLE_TIMEOUT must be a duration such as 90s, 5m or 1h"
  stay+=(--idle-timeout "$MUE_IDLE_TIMEOUT")
fi
runtime_mode=${MUE_RUNTIME_MODE:-full-access}
[[ "$runtime_mode" =~ ^[a-z-]+$ ]] || die "MUE_RUNTIME_MODE must be a T3 runtime mode such as full-access"

# The class token leaves the environment here: only the enrolment below is given it again.
class_token=$MUE_CLASS_TOKEN
unset MUE_CLASS_TOKEN

# The wrapper's name: given, else <class>-<ECS task ID> (the task metadata endpoint), else the hostname.
name=${MUE_WORKER_NAME:-}
if [ -z "$name" ] && [ -n "${ECS_CONTAINER_METADATA_URI_V4:-}" ]; then
  task=$(curl -fsS --max-time 5 "$ECS_CONTAINER_METADATA_URI_V4/task" | jq -r '.TaskARN // empty' 2>/dev/null || true)
  [ -z "$task" ] || name="${MUE_CLASS:-worker}-${task##*/}"
fi
name=${name:-$(hostname)}
name=${name:0:64}
[[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "the wrapper name must be letters, digits, dots, dashes and underscores (MUE_WORKER_NAME)"

boot=/etc/mue/environment/boot.sh
user=mue
export HOME=/home/mue USER=mue LOGNAME=mue
if [ "$(id -u)" = 0 ]; then
  # One start only: agents could write to this home, and a ~/.bash_profile or ~/.curlrc left there could read the class token.
  started=/etc/mue/started
  [ ! -e "$started" ] || die "this container ran before: start a new one (docs/agents.md says why)"
  mkdir -p -m 755 "${started%/*}"
  : >"$started"
  as_mue=(setpriv --reuid="$user" --regid="$user" --init-groups --)
else
  [ "$(id -un)" = "$user" ] || die "run as root (the default) or as the $user user"
  # boot.sh comes from the configuration, and must not be able to read the class token there.
  [ ! -e "$boot" ] || die "this image's environment has a boot.sh, so its container must start as root (the default)"
  log "running as $user, not root: the class token stays readable in this container's first process's environment"
  as_mue=()
fi

# git and gh over HTTPS: gh reads GH_TOKEN from the environment when git asks it, so no token is written to disk.
if [ -n "${GH_TOKEN:-}" ]; then
  "${as_mue[@]}" gh auth setup-git --hostname github.com >/dev/null
fi
"${as_mue[@]}" git config --global user.name "${GIT_AUTHOR_NAME:-Mue $name}"
"${as_mue[@]}" git config --global user.email "${GIT_AUTHOR_EMAIL:-mue@localhost}"
# Claude Code reads ANTHROPIC_API_KEY from the environment. Codex only counts as signed in with its login file
# (~/.codex/auth.json, 0600): the key goes in on stdin (printf is a builtin, so it is never in argv).
if [ -n "${OPENAI_API_KEY:-}" ]; then
  printf '%s' "$OPENAI_API_KEY" | "${as_mue[@]}" codex login --with-api-key >/dev/null 2>&1 || die "codex did not take OPENAI_API_KEY"
fi

# Workspaces: blobless partial clones, which git worktrees work from like full ones and which fetch history on demand.
work=$HOME/work
"${as_mue[@]}" mkdir -p "$work"
declare -a workspaces=()
specs=${MUE_WORKSPACES:-}
for spec in ${specs//,/ }; do
  ws=${spec%%=*}
  url=${spec#*=}
  [[ "$spec" == *=* && "$ws" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "MUE_WORKSPACES entries are name=https-url, got an entry without a valid name"
  [[ "$url" =~ ^https://[^@[:space:]]+$ ]] || die "workspace $ws: its URL must be https:// without credentials (GH_TOKEN authenticates)"
  log "cloning workspace $ws"
  "${as_mue[@]}" git clone --quiet --filter=blob:none "$url" "$work/$ws"
  workspaces+=("$ws")
done

# T3 Code, headless on loopback. Its output carries a pairing token: it goes to a file only root can read (0600, opened
# before the drop to mue), never to the container's log.
t3=${T3CODE_CLI_PATH:-/opt/t3/t3}
t3_port=3773
runtime=$HOME/.t3/userdata/server-runtime.json
"${as_mue[@]}" mkdir -p "$HOME/.t3"
(exec "${as_mue[@]}" "$t3" serve --no-browser --host 127.0.0.1 --port "$t3_port" "$work") >"$HOME/.t3/serve.log" 2>&1 &
t3_pid=$!
for _ in $(seq 1 120); do
  [ -s "$runtime" ] && curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$t3_port/" && break
  kill -0 "$t3_pid" 2>/dev/null || die "T3 Code exited while starting (its log: $HOME/.t3/serve.log)"
  sleep 1
done
[ -s "$runtime" ] || die "T3 Code did not start within two minutes (its log: $HOME/.t3/serve.log)"
for ws in "${workspaces[@]}"; do
  "${as_mue[@]}" "$t3" project add --title "$ws" "$work/$ws" >/dev/null
done
log "T3 Code is up with ${#workspaces[@]} workspace(s)"

# host.yaml before setup, so setup keeps it and only issues the wrapper's T3 token and its mue launcher.
host_home=$HOME/.mue/host
"${as_mue[@]}" mkdir -p "$host_home"
jq -n --arg server "${MUE_SERVER%/}" --arg t3 "http://127.0.0.1:$t3_port" --arg mode "$runtime_mode" --argjson capacity "$capacity" \
  '{server: $server, t3: {url: $t3}, runtime_mode: $mode, capacity: $capacity, scripts: true}' \
  | "${as_mue[@]}" bash -c 'umask 077; cat > "$0"' "$host_home/host.yaml"
"${as_mue[@]}" mue host setup --server "${MUE_SERVER%/}" >/dev/null

# From the enrolment until the wrapper takes over, any end (a failed boot.sh, a SIGTERM) says goodbye first: the server would
# otherwise count this wrapper against its class's fleet.max until it has been unheard for offline_after, 2 hours by default.
# All of it runs as mue: boot.sh can write the token file, link it elsewhere or leave a ~/.curlrc, and root could be steered by
# any of them into sending the class token out of /proc/1/environ.
goodbye() {
  local code=$?
  trap - EXIT
  # The session goes to curl on stdin, so it is in no argv.
  "${as_mue[@]}" bash -c '[ -s "$0" ] || exit 0
    printf "header = \"Authorization: Bearer %s\"\n" "$(cat "$0")" \
      | curl -K - -fsS -o /dev/null --max-time 10 --retry 3 --retry-connrefused -H "Content-Type: application/json" -d "{\"reason\":\"terminate\"}" "$1"' \
    "$host_home/token" "${MUE_SERVER%/}/v1/host/bye" \
    || log "could not say goodbye: this wrapper holds its place in the class until the server prunes it"
  exit "$code"
}
trap goodbye EXIT
trap 'exit 143' TERM INT

# The enrolment reads the token from its environment (never argv, so never in ps), and is the only process given it.
log "enrolling wrapper $name with ${MUE_SERVER%/}"
(export MUE_CLASS_TOKEN=$class_token; "${as_mue[@]}" mue host enrol --server "${MUE_SERVER%/}" --name "$name") >&2
unset class_token
cd "$HOME"

# What boot.sh prints stays in the container: it sees the providers' keys, and could print one. It runs in the background,
# since bash acts on a SIGTERM only between foreground commands. What it leaves running (a database, say) stays up.
if [ -e "$boot" ]; then
  log "running the environment's boot.sh"
  boot_log=$HOME/.mue/boot.log
  "${as_mue[@]}" bash -c 'exec timeout --kill-after=10 15m bash "$0" >"$1" 2>&1 </dev/null' "$boot" "$boot_log" &
  code=0
  wait $! || code=$?
  [ "$code" = 0 ] || die "boot.sh failed with exit code $code (124 or 137: it took longer than 15 minutes); what it printed is in $boot_log"
fi

# The wrapper replaces this script (tini's only child), so a SIGTERM reaches it: it tells the server it is going
# (host.bye terminate), its claims follow their channel's on_lost, and it exits 0.
log "starting the wrapper (capacity $capacity, $runtime_mode${stay[*]:+, ${stay[*]}})"
exec "${as_mue[@]}" mue host run "${stay[@]}"
