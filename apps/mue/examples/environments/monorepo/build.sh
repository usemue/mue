#!/usr/bin/env bash
# As root while the image is built, on Debian (not Ubuntu, whose `chromium` is a stand-in for the snap, or missing) that
# has Bun 1.3.3 or later and Node 22.12 or later (Vite). A machine that runs these steps itself (host mode) needs the same.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
bun --version
node --version
apt-get update
apt-get install -y --no-install-recommends ca-certificates git openssl postgresql-common procps python3 sqlite3 chromium fonts-liberation
# Postgres 18 from the PostgreSQL project: the tests start clusters of their own with its programs, so no server runs.
/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
apt-get install -y --no-install-recommends postgresql-18
ln -sf /usr/lib/postgresql/18/bin/* /usr/local/bin/
rm -rf /var/lib/apt/lists/*
