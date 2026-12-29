#!/usr/bin/env bash
# CI's Postgres 18 programs, from the PostgreSQL project's packages (the runner's own version is older). The tests start
# their own throwaway clusters with them.
set -euo pipefail
sudo apt-get update -qq
sudo apt-get install -y -qq postgresql-common ca-certificates sqlite3
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
sudo apt-get install -y -qq --no-install-recommends postgresql-18
echo /usr/lib/postgresql/18/bin >> "$GITHUB_PATH"
