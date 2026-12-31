# Data

Secrets, the databases Mue gives members access to, and files on threads.

- [Secrets](#secrets)
- [Databases](#databases)
- [Files](#files)

## Secrets

`secrets.yaml` (installation administrators) defines each secret: its description, the environment variable a run gets
it as, whether agents' runs (`agent_visible`) and code steps (`script_env`) may receive it, and who may `use`, `reveal`
and `edit` it. Values are never in configuration: they are stored encrypted, each set a new version.

**Secrets** in the sidebar (also in Configuration's explorer) does all of it: an administrator adds, edits or removes a
definition, applied at once or proposed, and gives a new secret its first value in the same step. From the CLI, edit
`secrets.yaml` as any configuration file, then:

```sh
mue secrets                            # those you hold a grant on (administrators: all, and values left with no definition)
mue secret-set <name> < value-file     # set or rotate: edit holders and administrators
mue secret-reveal <name>               # reveal holders only
mue secret-delete <name>               # clear the value; the definition stays
mue secret-audit <name> [--limit N]    # who set, revealed, cleared or received it (edit or reveal holders, administrators)
```

A secret that only Mue itself uses, such as a sign-in provider's client secret, says `delivery: server`. While it does,
no run gets it and nobody can reveal it, so it takes no `use` or `reveal` grant, and no channel may name it. A person who
administers Mue can change the definition, and the stored value is then delivered and revealed as any other. Mue refuses that
change from an agent, but an agent that administers Mue can get round it by making itself a person or signing in as one: give
an agent that role only if you trust it with these values too.

A run receives any other secret when its channel names it in `access.secrets` and `process.secrets`, its agent holds `use` and
`reveal`, and the definition lets its kind of run have it.

Clearing a value stops delivery and reveals at once. Versions that runs were or may have been given stay encrypted for
one use: Mue redacts them from what those runs and their continuations write, as it does an old version after a
rotation. While a run that was offered the secret has not ended, that is every version, delivered or not; they stay
after it ends. Other versions are deleted. Mue uses secrets itself for databases, email, Slack and sign-in: a connection whose
secret is cleared can stop working until it has a new value, and the page names those it knows of to administrators.

Removing a definition leaves its value stored unless you clear it too (the page offers to). Administrators see such a
value in the list as not defined, and clear it there or with `mue secret-delete`. Otherwise, defining the name again
gives the old value to whoever holds the new definition: the New secret form asks whether to keep or clear it first; an
edit of `secrets.yaml` does not ask.

## Databases

Mue manages access to databases (ADR 0012). Each database is one file in a `databases/` directory of the
configuration, so you can add as many as you like. Mue logs in with an admin credential and creates one database
user per member who holds a role. It keeps every password itself, encrypted, and runs every query, from the web, the
CLI or an agent, as the member's own user, so the database's own grants decide what each member can do.

```yaml
# databases/app.yaml (installation admins); the admin password is a secrets.yaml entry: mue secret-set app-admin
title: App (production)
engine: postgres                  # postgres | mysql | sqlite
connection: { host: db.internal, port: 5432, database: app, ssl: require, admin_user: mue_admin, admin_secret: app-admin }
roles:
  analysts: { access: read, members: [team:agents, member:ada] }        # read | write | admin
  support:  { access: write, tables: [orders, users], members: [team:support] }
mask:                             # hidden fields: **** for everyone but reveal
  columns: [users.email, users.phone]
  reveal: [team:compliance]
review: [member:ada]              # reads everyone's query log, besides installation admins
limits: { statement_timeout: 30s, max_rows: 1000 }
# sqlite: connection: { path: /srv/data/app.db }, whole-file read or write roles, no mask
```

**No admin credential?** Set `mode: proxy`. Mue then provisions nothing: each role names an existing login
(`user` and `secret`), or members share `connection.user` and `connection.secret`. That login's own grants decide what
members can do, and Mue logs every statement under the member who sent it. `mode: auto` provisions as far as its
admin user is allowed to. While a pass is incomplete, members fall back to their role's login; anyone with hidden fields
is refused until the next clean pass.

```yaml
mode: proxy
connection: { host: db.internal, database: app, user: reporting, secret: app-reporting }   # the shared login
roles:
  analysts: { members: [team:agents] }                                     # runs as reporting
  support:  { access: write, user: support_rw, secret: app-support, members: [team:support] }
```

`connection.host` is a host name or address; for Postgres, not an IPv6 literal such as `::1`: use `127.0.0.1` or a host
name. Mue does not connect through a Unix socket, nor to the Postgres it runs itself: that one takes the server's own user
as its superuser, so an entry there would hand an admin all of Mue's data. For a database on the Mue server, let it listen on `127.0.0.1`.

- **Postgres**: the admin user needs `CREATEROLE`, `CREATE` on the database for the `<schema>__masked` schemas, and
  must own the tables, be a superuser, or hold what it hands out `WITH GRANT OPTION`. On PlanetScale, `admin_user` is
  `<role>.<branch id>`, as its router wants: Mue adds what follows the dot to every user it logs in.
- **MySQL or MariaDB**: the admin user needs `CREATE USER`, the privileges it hands out `WITH GRANT OPTION`, and
  `CREATE VIEW`/`CREATE` for `<db>__masked`.

Provisioning runs after every configuration change, every suspension, every ten minutes, and on demand with
`mue db-sync <db>` (add `--dry-run` to preview, or `--rotate <handle|all>` for new passwords). Users of members who
lose their role are locked, not dropped. On Postgres, a read role runs one statement per query, in a read-only
transaction.

**Databases** in the sidebar (`/db`) has four tabs:
- **Browse**: page through and sort tables; double-click a cell to change that one row.
- **SQL**: a SQL console with autocomplete for keywords, tables, columns and aliases. Ctrl+Enter runs it.
- **Query log**: every statement, by member.
- **Access**: roles, hidden fields and provisioning.

The CLI does the same, so an agent never handles a password:

```sh
mue dbs                                    # databases you hold a role on
mue db-schema app                          # tables and columns (hidden ones marked)
mue db-query app "select status, count(*) from orders group by 1"
mue db-rows app users --limit 20 --order id --desc
mue db-edit app orders --key id:=42 --set status=shipped
mue db-logs --database app --since 1h --member codex --json   # reviewers: everyone; others: their own
```

### Your own telemetry in SQL

`examples/databases/mue-telemetry.yaml` makes Mue's own `telemetry` tables (Postgres) a read-only database, so a member
can join errors to metrics: `mue db-query mue-telemetry "select …"`. It leaves out `gates`, `keys` and
`ingest_batches`, and hides what clients sent as they sent it. **Whoever holds the role reads every telemetry project**,
also those they may not read in Mue. It needs `MUE_DATABASE_URL`: the bundled Postgres of `mue-server dev` is never one
of these databases. It takes an operator once:

1. On PlanetScale, prove it first on a branch that is not production, with that branch's default login:
   `MUE_PROBE_URL='postgresql://…?sslmode=verify-full' bun scripts/telemetry-db-role-probe.ts`. It works in a database
   of its own and removes what it made.
2. As the login in `MUE_DATABASE_URL`: `psql "$MUE_DATABASE_URL" -v ON_ERROR_STOP=1 -f examples/databases/mue-telemetry.sql`,
   then `\password mue_dbadmin` in psql with a new password (`openssl rand -hex 32`).
3. Add `mue-db-admin: {}` to `secrets.yaml` and merge it, then `mue secret-set mue-db-admin < password-file`.
4. Merge `databases/mue-telemetry.yaml` with your host, database, `admin_user` and `members`, then preview with
   `mue db-sync mue-telemetry --dry-run` and run `mue db-sync mue-telemetry`. A pass that fails changes nothing.

A query here runs on Mue's own server, each on a connection of its own, and Mue sets no limit per member: enough of them
at once can take the connections Mue itself needs. Keep `statement_timeout` short, and cap each member's login in psql,
as in step 2, once a pass has made it (later passes keep the cap; a query over it is refused):

```sql
set role mue_dbadmin;
alter role mue_codex connection limit 3;   -- mue_<handle>
reset role;
```

To undo it, remove the file, then in psql, as in step 2:

```sql
set role mue_dbadmin;
drop schema telemetry__masked cascade;
do $$ declare r text; begin
  for r in select rolname from pg_roles where shobj_description(oid, 'pg_authid') = 'mue:mue-telemetry' loop
    execute format('grant %1$I to current_user; drop owned by %1$I; drop role %1$I', r);
  end loop;
end $$;
reset role;
drop owned by mue_dbadmin;
drop role mue_dbadmin;
```

## Files

Paste, drop or attach files in a reply or a new thread (ADR 0011). Images (PNG, JPEG, GIF, WebP) show on the message;
anything else is a download. From the CLI: `mue reply <thread> --body "…" --file shot.png` (repeat `--file`; `post` takes it
too), and `mue file <id> --output <path>`. Files are at most 25 MB, images 10 MB. An upload is made for one thread
(`POST /v1/files?thread=<id>`) or for a new thread in one channel (`?channel=<path>`), and only a message there can carry
it; the CLI and the web pass that for you. Only people who can read the thread can read its files. An upload no message
took is deleted after a day, and one person may hold at most 50 of them, 100 MB in all (the server's
`MUE_UPLOAD_PENDING_FILES` and `MUE_UPLOAD_PENDING_BYTES`). The agent that works a thread finds its files in
its claim folder, listed in its prompt; images are also attached to its first message, so the model sees them.

Where the bytes live is the server's `MUE_UPLOADS`: unset, the private folder `<MUE_HOME>/uploads`; `s3://<bucket>[/prefix]`,
a private S3 bucket (on AWS, with the machine's instance role).
