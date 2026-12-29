# Self-hosting

Run Mue on your own machine, let other machines reach it, keep it safe, back it up and upgrade it.

- [Before you start](#before-you-start)
- [Run as a service](#run-as-a-service)
- [Let other machines reach it](#let-other-machines-reach-it)
- [Keep it safe](#keep-it-safe)
- [Backup and restore](#backup-and-restore)
- [Upgrade](#upgrade)
- [Settings](#settings)

## Before you start

Get Mue running once with the [quickstart](../../../README.md#quickstart). It needs:

- Linux or macOS. The service units below are for systemd.
- [Bun](https://bun.sh) 1.3.3 or later (1.4.4 or later for [live previews](previews.md)).
- Postgres 18's programs (`initdb`, `pg_ctl`) on the `PATH`. Mue runs a private Postgres of its own. To use another
  server, set `MUE_DATABASE_URL`.
- Git, and a clone of the repository: the server runs from its source.
- [T3 Code](https://github.com/pingdotgg/t3code) on each machine where agents work, with its providers signed in.

## Run as a service

`bun src/server/main.ts admin install-units` writes systemd user units for the server and the wrappers. Then:

```sh
systemctl --user daemon-reload
systemctl --user enable --now mue-server       # and mue-host@<agent>, for each agent enrolled in ~/.mue/host-<agent>
loginctl enable-linger $USER                   # keep them running without a login session
bun src/server/main.ts admin login-url <you>   # a sign-in link: works once, within 15 minutes
```

A service does not read your shell's profile. Where Postgres's programs are not in `/usr/bin`, as on Debian and Ubuntu,
name their folder with `systemctl --user edit mue-server` before you start it:

```ini
[Service]
Environment=PATH=/usr/lib/postgresql/18/bin:/usr/local/bin:/usr/bin:/bin
```

The data lives in `~/.mue` (`pg/` cluster, `repos/`, `uploads/`, `installation.key`). `MUE_HOME` names another folder.

Mue's own Postgres (`~/.mue/pg`) listens on a Unix socket in a folder only your user can open, and asks every role but
yours for a password. The server puts both right each time it starts. A cluster that an older server left running keeps
its old `fsync=off` until it restarts once: stop the server, run `pg_ctl -D ~/.mue/pg/data -m fast stop`, start the
server.

## Let other machines reach it

The server listens on this machine only (`MUE_HOST` is `127.0.0.1` unless you set it), and its links name
`http://localhost:7420`. For other machines to reach it, wrappers and phones included, either:

- put a reverse proxy on the same machine that ends HTTPS and passes WebSockets (Caddy, nginx, Tailscale Serve), and set
  `MUE_PUBLIC_URL` to its address. This is the one to choose on anything but a network you trust; or
- set `MUE_HOST=0.0.0.0` (every interface) or one address of the machine. Mue itself speaks plain HTTP, so anyone on the
  path can read and change what goes over it, sign-ins and tokens included. `MUE_PUBLIC_URL` is then this machine's
  address on its network unless you set it.

Set them with `systemctl --user edit mue-server`, then restart it:

```ini
[Service]
Environment=MUE_PUBLIC_URL=https://mue.example.com
```

A container needs `MUE_HOST=0.0.0.0` for its published port to work. An older server listened on every interface without
being told: if yours is reached directly from other machines, set `MUE_HOST` before you upgrade it.

## Keep it safe

### Run agents as another Unix user than the server

> [!WARNING]
> An agent that runs as the server's Unix user can read `~/.mue/installation.key` and open Mue's database. With those
> two it can decrypt every secret Mue holds and act as anyone. File permissions do not help: the key's mode is `0600`,
> and the agent *is* that user.

Agents run commands. A wrapper's default access level (`runtime_mode` in its `host.yaml`) is `full-access`, which means
no sandbox. So, for anything beyond trying Mue out alone:

1. Create a Unix user for the agents (`sudo useradd --create-home mue-agents`), or give them a machine of their own.
   Agents that must not see each other's work need a user each.
2. As that user, install T3 Code, sign its providers in, and clone the repositories the agents work in.
3. As that user, install `mue` and enrol the agent as in [Run an agent](agents.md#run-an-agent), so that its
   `MUE_HOST_HOME` is in that user's home.
4. Leave `~/.mue` to the server's user: `chmod 700 ~/.mue`. Do not put the agents' user in `sudo`, `docker` or the
   server user's group.

Text an agent reads can carry instructions: an issue, an email, a web page. Give each agent only the channels, secrets
and Git access its work needs.

### Trust the server you upgrade from

`mue upgrade`, and every wrapper by itself when idle, downloads the `mue` program from the server it is signed in to
(`<server>/cli/`) and checks its SHA-256. The checksum comes from that same server, so it catches a broken download, not
a dishonest server. The files are not signed. In other words:

- Whoever controls your Mue server, or its reverse proxy, can run code on every machine with a wrapper.
- Over plain `http://`, so can anyone on the network path. Mue does not refuse such an address. **Use an `https://`
  address for every machine but the server's own.**
- Enrol machines only with a server you trust that far.

### Other things to know

- The owner and installation administrators can change configuration that runs commands on wrappers (`scripts`) and
  reads files on the server (a SQLite database). Treat those roles as access to the machines.
- Anyone who can read a [backup](#backup-and-restore) can read every secret in it.
- [SECURITY.md](../../../SECURITY.md) says how to report a vulnerability.

## Backup and restore

`bun src/server/main.ts admin backup [dir]` writes `mue.dump` (pg_dump), `repos.tar.gz` (the
workspace and config archive Git repos), `installation.key` and, when uploads are stored in a local
folder (`MUE_UPLOADS` unset or a path), `uploads.tar.gz`. With an S3 store the files stay in the
bucket and are not in the backup. Without that key, secret values cannot be decrypted; with it, anyone can: store the
backup privately.

To restore on a fresh `~/.mue`:

1. Start the server once and stop it. That creates the cluster.
2. `pg_restore --clean --if-exists -d mue -h ~/.mue/pg/sock -p 54329 mue.dump`
3. `tar -C ~/.mue -xzf repos.tar.gz`
4. `tar -C ~/.mue -xzf uploads.tar.gz` (into the parent of `MUE_UPLOADS` when it names a folder; the backup prints the
   command)
5. Copy `installation.key` to `~/.mue/` (mode 600) and start the server.

Work done after the backup is lost. The configuration archive need not match the restored database (it is history only).
If telemetry was offered in SQL ([data](data.md#your-own-telemetry-in-sql)), `pg_restore` reports that its `mue_` roles
do not exist and goes on; only their grants are missing.

## Upgrade

The server runs from its Git clone:

```sh
bun src/server/main.ts admin backup                 # in apps/mue, first
git pull && bun install --cwd ../.. --frozen-lockfile
bun run web:build                                   # the web app
bun run release                                     # the `mue` programs that <server>/cli/ serves to wrappers
systemctl --user restart mue-server
```

The server migrates its database when it starts. Wrappers and installed CLIs then upgrade from the server
([what that trusts](#trust-the-server-you-upgrade-from)). To go back to an older release, read the notes of the feature
you leave behind first: some need an `admin drop-…` command before the older server starts, such as
[run adapters](agents.md#run-adapters). Otherwise restore the backup.

## Settings

Environment variables of the server (`systemctl --user edit mue-server`):

| Variable | Default | What |
| --- | --- | --- |
| `MUE_HOME` | `~/.mue` | Where the data lives |
| `MUE_HOST` | `127.0.0.1` | The address it listens on |
| `MUE_PORT` | `7420` | Its port |
| `MUE_PUBLIC_URL` | `http://localhost:7420`; the machine's network address when `MUE_HOST` is not this machine alone | The address in links, and the one people sign in at |
| `MUE_PG_PORT` | `54329` | The port that names its own Postgres's socket |
| `MUE_DATABASE_URL` | none | Another Postgres to use instead of its own |
| `MUE_UPLOADS` | `<MUE_HOME>/uploads` | A folder, or `s3://bucket[/prefix]` ([Files](data.md#files)) |
| `MUE_PREVIEW_DOMAIN` | none | The wildcard domain of [live previews](previews.md#the-preview-domain) |
| `MUE_LOG` | on | `0` stops the line per request |
