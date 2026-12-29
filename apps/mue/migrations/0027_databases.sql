-- Databases (ADR 0012). Definitions live in configuration (databases/<name>.yaml); this is live state.

-- One engine user per member and database. The password is encrypted like a secret value (its own data
-- key, wrapped by the installation key) and never leaves the server: queries run as this user, by Mue.
create table db_credentials (
  database text not null,
  member_id text not null references members(id),
  username text not null,
  ciphertext bytea not null,
  nonce bytea not null,
  wrapped_key bytea not null,
  key_nonce bytea not null,
  created_at timestamptz not null default now(),
  rotated_at timestamptz not null default now(),
  primary key (database, member_id)
);

-- The query log: every statement a member ran through Mue (UI, CLI or agent), as that member's engine user.
create table db_queries (
  id bigserial primary key,
  database text not null,
  member_id text references members(id),
  username text,
  claim_id text,
  session_kind text not null,
  via text not null,                 -- query | rows | edit | schema
  statement text not null,
  params jsonb,
  kind text not null,                -- read | write | ddl | other (first keyword; for reading the log only)
  status text not null,              -- ok | error | refused
  error text,
  rows_returned int,
  rows_affected int,
  duration_ms int,
  masked boolean not null default false,
  proxied boolean not null default false,  -- ran as a shared or role login (proxy mode, or auto while degraded)
  started_at timestamptz not null default now()
);
create index db_queries_by_db on db_queries (database, started_at desc);
create index db_queries_by_member on db_queries (member_id, started_at desc);

-- Each provisioning pass: what it changed on the engine, or why it failed.
create table db_syncs (
  id bigserial primary key,
  database text not null,
  actor_id text references members(id),
  dry_run boolean not null default false,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'running',  -- running | ok | error
  degraded boolean not null default false,  -- auto mode: some change could not be made
  actions jsonb not null default '[]',
  error text
);
create index db_syncs_by_db on db_syncs (database, started_at desc);
