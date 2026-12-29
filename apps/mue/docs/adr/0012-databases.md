# 0012 · Databases: Mue as credential custodian

Status: accepted

## Context

Mue manages database access using an admin credential to provision each member's own database user, team or member roles, and an attributed query log. People use the web interface; agents use the CLI without handling passwords. Hidden fields keep PHI and PII out of agent context unless the member is explicitly allowed to reveal them. Postgres, MySQL and SQLite cover the supported engine families.

The interface is a credential custodian using native database grants; a wire-protocol proxy is deferred.

Current prior art:
- Teleport auto user provisioning uses an admin account to create one database user per person,
  with roles taken from their traits, and locks the user rather than dropping it.
- Vault's database engine uses creation and revocation statements, and rotates passwords.
- Bytebase masks columns by requester group in its SQL editor and logs each statement, with its
  row count, per user.
- Governed database MCP servers rely on least-privilege database roles. Masking by result column
  name is the weak spot.

## Decision

- **Configuration is a directory.** Each managed database is one file,
  `databases/<name>.yaml`. It holds the engine, the connection, the admin user, the
  `secrets.yaml` entry that stores the admin password (`admin_secret`), the `roles`, the hidden
  fields (`mask`), the `review` principals and the `limits`. The file contains no credentials.
  Principals use the grant vocabulary: `member:`, `team:`, `kind:`, `role:` and `all`. Only
  installation admins change these files. Removing a member removes them from every list.
  Deleting a team is refused while a database file names it.
- **Mue holds every credential.**
  - The admin password is a secret value: envelope-encrypted, with `edit` granting who may set
    it.
  - Each member who holds a role gets the engine user `<prefix><handle>` with a random 256-bit
    password.
  - Member passwords are stored in `db_credentials`, sealed like secret values: a data key per
    password, wrapped by the installation key. The plaintext is bound to the database, member
    and user as additional authenticated data.
  - No route returns a member's password. The web page, `mue db-query` and an agent's claim token
    all reach the database as the member's own user, through Mue.
  - Postgres receives a SCRAM verifier rather than the password, so the password never appears in
    its logs.
- **Three modes, per database (`mode:`).** Not every database gives Mue an admin credential, so each database can work without one:
  - `provision` (default) is everything below: an admin credential, and one engine user per member.
  - `proxy` provisions nothing. Each member runs as an existing login: their role's `user` and `secret`, or else
    the connection's. That login's own grants are the authorization, read-only or more: Mue adds no guard. A role's
    `access` is optional and descriptive here. Mue still attributes every statement to the member in the log
    (`proxied`, `username`), and a pass checks that every login connects. Hidden fields and narrowing a role to
    tables are configuration errors, because members share a login and the engine cannot tell them apart. Give that
    login fewer grants instead.
  - `auto` is best effort. Mue provisions as far as its admin user is allowed to, with each change in its own
    savepoint (or statement on MySQL), and records every change it could not make. While the last pass is
    incomplete, a member falls back to their role's own login. Mue never falls back to the admin credential, which
    would hand admin rights to a reader. A member whose role names no login is refused, and so is anyone with hidden
    fields, because the engine might not be hiding them. After the next clean pass, members run as their own users
    again.

  A user whose creation failed is created on a later pass with the password Mue already holds, never a new one.
- **The engine enforces; Mue provisions.** A pass reads the engine's state, works out the
  statements needed to match the configuration, and runs them. On Postgres they run in one
  transaction.
  - **Postgres.** Each role becomes a `NOLOGIN` group, `<prefix>g_<role>`, with privileges on its
    schemas or tables:
    - `read` gives `SELECT`;
    - `write` adds `INSERT`, `UPDATE`, `DELETE` and the tables' sequences;
    - `admin` adds `TRUNCATE`, `REFERENCES`, `TRIGGER` and `CREATE` on the schema.

    Members are granted their groups. Every role, user and masked schema Mue creates carries the
    comment `mue:<database>`. Mue refuses to take over a role or schema without that comment.
  - **MySQL and MariaDB.** These engines activate roles differently, so Mue grants privileges to
    each user directly. The privileges are worked out the same way.
  - **When access ends.** A member who loses every role, is suspended or is removed gets a locked
    user stripped of its groups or grants. The user is kept, so the engine's own logs still name
    them.
  - **When passes run.** After every configuration activation, after every suspension or
    restoration, every ten minutes (this picks up new tables and puts drift back), and on demand
    with `mue db-sync`. `--dry-run` reports what a pass would change. `--rotate <handle|all>`
    mints new passwords. A member's first query provisions them if no pass has yet.
- **Network servers only, never Mue's own bundled Postgres.** The Postgres `mue-server` runs itself takes the
  server's own OS user as its superuser (`peer`; any other role gives a password). An entry pointing there would let an installation admin, whose role stops
  short of owner, write Mue's own rows. So:
  - `connection.host` is a host name or address. A Unix socket path (any `/`) or an empty name is refused, in every
    mode and wherever the socket leads. A local server listens on `127.0.0.1` instead.
  - For Postgres, an IPv6 literal (`::1`) is refused too: its driver cuts a host at the first colon. Use `127.0.0.1` or a
    host name. MySQL takes one.
  - This machine at the bundled cluster's port is refused, and so is a SQLite `path` in its folder.
  - Configuration is refused when it adds or changes such an entry. A revision stored before this rule still loads, so
    no upgrade stops on it, but every connection is checked again and refused (`db_target_refused`).
  - Mue's own database can still be managed where `MUE_DATABASE_URL` names a server that checks passwords (below).
- **A Postgres read role runs one statement in a read-only transaction.** Postgres lets everyone create large objects
  and temporary tables, whatever a role is granted. One statement per query means none can switch the transaction or
  `statement_timeout` off first. A write role may send several; proxy mode and auto mode's fallback login add no guard.
- **Hidden fields are enforced by the engine.** `mask.columns` lists `table.column` or
  `schema.table.column`. Everyone except `mask.reveal` reads those columns as `****`.
  - **Postgres.** A masked member's group gets `SELECT` only on the other columns. A
    `<schema>__masked` schema holds a view of each such table with the hidden columns as `'****'`,
    using `security_invoker` so the member's own grants still apply. The member's `search_path`
    puts that schema first, so `SELECT * FROM users` reads `****`. `public.users.email`, or
    `lower(email)`, is refused by Postgres itself. The `_reveal` companion group holds the hidden
    columns for revealed members.
  - **Partitions.** Only the partitioned table is granted, never its partitions: a grant on one would show the hidden
    columns.
  - **MySQL.** Column-level grants do the same job. A `<db>__masked` database holds
    `SQL SECURITY INVOKER` views. A masked member connects with it as their default database.
  - **Second layer.** Mue also replaces any result column named like a hidden column with `****`,
    in case of a grant mistake.
  - **Edits.** A masked member cannot set a hidden column through the row editor.
- **SQLite is whole-file only.** SQLite has no server and no users, and its `sqlite_dbpage`
  virtual table exposes raw pages even in the shell's safe mode. Mue therefore offers SQLite only
  what it can enforce:
  - roles cover the whole file, read or write;
  - queries run in `sqlite3 -safe` (no `ATTACH`, `VACUUM INTO`, extensions or dot-commands),
    with `-readonly` for readers;
  - `mask`, `tables` and `schemas` are configuration errors.
- **Everything is logged before it runs.** `db_queries` records each statement from a query, a
  table page or a row edit with:
  - the member, their engine user, the claim (when an agent ran it) and the session kind;
  - the statement and the edit's parameters;
  - its kind (from the first keyword, for reading the log only);
  - the status and error, the rows returned or affected, the duration, and whether the member was
    masked.

  The row is written with status `running` first, so an attempt is on record even if Mue stops
  mid-way. Installation admins and the database's `review` principals read everyone's log. Other
  members read their own. Postgres connections carry `application_name = mue/<handle>/<via>`.
  Query answers are never kept in the request cache.
- **Who may use a database.** A member who holds a role and is not suspended. A claim on an
  untrusted thread (webhook input) reaches no database and reads no log. Statements run under the
  database's `statement_timeout` (30 s by default). Answers are cut at `max_rows` (1000 by
  default); a single Postgres read streams through a cursor, so a large table never reaches the
  server whole.
- **Interfaces.** Every action is a route with a CLI verb: `dbs`, `db-schema`,
  `db-query`, `db-rows`, `db-edit`, `db-sync`, `db-syncs` and `db-logs`. The `/db` web page has
  these tabs:
  - **Browse**: tables, pages, sorting, and a double-click edit that changes exactly one row by
    its key or nothing;
  - **SQL**: autocomplete for keywords, tables, columns and aliases. Ctrl+Enter runs the query, or
    only the selection;
  - **Query log**;
  - **Access**: roles, hidden fields and provisioning, with Preview and Sync now for admins.

- **Mue's own database can be one.** `examples/databases/mue-telemetry.yaml` offers the `telemetry` schema (ADR 0018),
  read-only and masked.
  - Its admin login owns nothing: `mue-telemetry.sql` grants it `SELECT` on those tables `WITH GRANT OPTION`, so no
    mistake in the file can give a write or another of Mue's tables. A pass therefore revokes only what a group holds,
    never `ON ALL TABLES`.
  - Masked views would refuse a migration that drops or retypes a column they show. `migrate` drops them when a
    migration is pending and Mue's login may; the pass after the start makes them again. In between, those tables are
    refused, not shown.
  - PlanetScale's router wants `<role>.<branch id>` as the user. Mue takes the part after the dot from `admin_user`, so
    on Postgres an admin role whose real name has a dot is not supported.

## Consequences

- An agent with a read role can answer data questions with `mue db-query`. It never sees a
  password, and hidden fields never enter its context unless it is named in `mask.reveal`.
- `mue db-logs --since 1h --json` is the input for the planned review agent, which will flag
  unusual activity. That agent is not built here.
- Tables created between passes are not granted until the next pass (within ten minutes, or at
  once with `mue db-sync`).
- Statements in the log can contain values that members typed, PII included. The log is limited
  to reviewers for that reason.
- Proxy mode's audit trail is Mue's own log: the engine sees the shared login, plus `application_name =
  mue/<handle>/…` on Postgres.
- A telemetry role is not per project: whoever holds it reads every telemetry project. Session advisory locks are open
  to every database user, so a reader can hold one of Mue's for as long as its statement runs.
- Not supported: per-row policies (RLS), time-boxed or approval-gated access, query rewriting,
  and a wire-protocol proxy for direct client connections. The proxy remains the deferred
  deepening map. Retries of a write are not idempotent, because query answers are kept out of the
  request cache.
- Engines that speak the Postgres protocol with its roles, such as Aurora, Neon, Supabase and RDS,
  use `engine: postgres`. CockroachDB and YugabyteDB probably do too, but are untested. MySQL 8,
  MariaDB, Aurora MySQL and PlanetScale-style MySQL use `engine: mysql`. Only Postgres 18, MySQL
  8.4 and SQLite 3.54 are tested.
