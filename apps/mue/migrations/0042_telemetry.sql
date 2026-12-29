-- Telemetry (ADR 0018, plan "Data model"): error ingest from registered gates. Its own schema, read and written on its
-- own pool (`ctx.tsql`, D8) so a crash loop never starves the work pool; `error_events` is partitioned by day (D7) and
-- left out of backups with `error_issue_users` and `ingest_batches` (backup.ts). The policy lives in the configuration
-- (`telemetry/<slug>.yaml`, D11); these tables hold identity, keys and state.
create schema telemetry;

-- One app (or surface group) reporting to this server. `num` is the DSN's project ID (SDKs parse it as an integer).
-- `held_hour`/`held_count`: the hour the emitter is counting threads in and how many it created (`new_threads_per_hour`).
-- `minute_at`/`minute_events`: the project's events this minute across every gate, Mue's authority for the
-- `retry_after.error` directive. `user_salt`: the key gates hash users under (pseudonymised, one per project so every
-- gate counts a user alike). `digest_*`: the project's held-issues digest thread, when it last got a message and how
-- many held issues wait for the next one (at most one message per 10 minutes).
create table telemetry.projects (
  id text primary key,
  num serial unique,
  slug text not null unique,
  title text not null,
  mue_project text,
  created_by text,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  held_hour timestamptz,
  held_count int not null default 0,
  minute_at timestamptz,
  minute_events int not null default 0,
  user_salt text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  digest_thread text,
  digest_at timestamptz,
  digest_pending int not null default 0
);

-- A public ingest key: in bundles by design.
create table telemetry.keys (
  id text primary key,
  project_id text not null references telemetry.projects(id),
  public_key text not null unique,
  allowed_origins text[] not null default '{}',
  environment text,
  created_by text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

-- A registered gate: its Standard Webhooks secret, base64 without `whsec_` (as channel_hooks keeps it).
-- `project_ids`: the projects it may write to and is told about; null only for a gate made with `--all-projects`.
-- `last_seen_at`, `version`, `last_error*`: what Mue last saw of it (written at most once a minute), for operators.
create table telemetry.gates (
  id text primary key,
  signing_secret text not null,
  project_ids text[],
  created_by text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  last_seen_at timestamptz,
  version text,
  last_error text,
  last_error_at timestamptz
);

-- A gate's batch by its `webhook-id`, kept 24 h: a retried batch gets the stored answer.
create table telemetry.ingest_batches (
  gate_id text not null,
  webhook_id text not null,
  at timestamptz not null default now(),
  answer jsonb,
  primary key (gate_id, webhook_id)
);
create index ingest_batches_at on telemetry.ingest_batches (at);

-- A release, auto-created by its first event or registered (`mue telemetry release`). `registered_at`: when it was
-- registered, for the D2 `--no-ancestry` fallback ("a release registered after the resolve").
create table telemetry.releases (
  project_id text not null references telemetry.projects(id),
  version text not null,
  sha text,
  registered bool not null default false,
  registered_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (project_id, version)
);

create table telemetry.error_issues (
  id text primary key,
  project_id text not null references telemetry.projects(id),
  fingerprint_hash text not null,
  grouping_version int not null,
  type text not null,
  culprit text not null,
  level text not null,
  platform text not null,
  status text not null default 'open' check (status in ('open', 'resolved', 'ignored', 'expected')),
  resolved_in jsonb,
  resolved_at timestamptz,
  regressed_at timestamptz,
  ignored_until timestamptz,
  -- Reopen once `events` reaches this (the count at the ignore plus `--events`).
  ignored_events bigint,
  held bool not null default false,
  held_at timestamptz,
  first_seen timestamptz not null,
  last_seen timestamptz not null,
  first_release text,
  last_release text,
  events bigint not null default 0,
  users int not null default 0,
  minute_at timestamptz,
  minute_stored int not null default 0,
  unknown_release_events bigint not null default 0,
  thread_id text,
  unique (project_id, fingerprint_hash)
);

-- "This release contains the commit that resolved that issue", recorded from a git checkout (D2).
create table telemetry.release_fixes (
  project_id text not null,
  version text not null,
  issue_id text not null references telemetry.error_issues(id),
  primary key (project_id, version, issue_id),
  foreign key (project_id, version) references telemetry.releases(project_id, version)
);
-- An issue's fix rows are replaced on each status change and on a regression.
create index release_fixes_issue on telemetry.release_fixes (issue_id);

-- `users`: users first seen on the issue in that hour.
create table telemetry.error_issue_hourly (
  issue_id text not null references telemetry.error_issues(id),
  hour timestamptz not null,
  events int not null default 0,
  users int not null default 0,
  primary key (issue_id, hour)
);

-- Distinct users per issue, at most 10k per issue: pseudonymised at the gate (an HMAC under the project's salt), never
-- the raw value. `at` is refreshed at most daily while the user keeps reporting; the sweep drops hashes past retention.
create table telemetry.error_issue_users (
  issue_id text not null,
  user_hash text not null,
  at timestamptz not null default now(),
  primary key (issue_id, user_hash)
);
-- The hourly retention sweep deletes by age: without this it reads the whole table every hour.
create index error_issue_users_at on telemetry.error_issue_users (at);

-- Every status change, append-only. Unemitted `new` and `regressed` rows are the emitter's outbox (D5). A transient failure
-- (database, pool, network, lock timeout) counts `retries` and waits until `next_attempt_at` (5 s, 30 s, then every
-- 5 min), never giving up; any other failure counts `attempts`, and a row that failed 5 times is skipped and shown in
-- `mue telemetry drops` with its `last_error`.
create table telemetry.error_issue_transitions (
  id bigserial primary key,
  issue_id text not null references telemetry.error_issues(id),
  at timestamptz not null default now(),
  from_status text,
  to_status text not null,
  kind text not null,
  actor text,
  reason text,
  release text,
  sha text,
  emitted_at timestamptz,
  attempts int not null default 0,
  retries int not null default 0,
  next_attempt_at timestamptz,
  last_error text
);
create index error_issue_transitions_issue on telemetry.error_issue_transitions (issue_id, id);
create index error_issue_transitions_outbox on telemetry.error_issue_transitions (id) where emitted_at is null;

-- Daily partitions on `received_at` and no default one: an event with no partition is counted (`no_partition`), not stored.
create table telemetry.error_events (
  project_id text not null,
  received_at timestamptz not null,
  event_id uuid not null,
  issue_id text not null,
  occurred_at timestamptz,
  release text,
  environment text,
  platform text,
  trace_id text,
  span_id text,
  parent_span_id text,
  session_id text,
  user_hash text,
  sdk text,
  payload jsonb not null,
  primary key (project_id, received_at, event_id)
) partition by range (received_at);
create index error_events_trace on telemetry.error_events (trace_id);
create index error_events_issue on telemetry.error_events (issue_id, received_at);

-- What was dropped, by whom (`gate`, `client_report`, `mue`), per project and hour. `project_id` is `unknown` for a
-- project number Mue does not know.
create table telemetry.ingest_drops (
  project_id text not null,
  hour timestamptz not null,
  category text not null,
  reason text not null,
  source text not null check (source in ('gate', 'client_report', 'mue')),
  count bigint not null default 0,
  primary key (project_id, hour, category, reason, source)
);

-- The partition for one UTC day, `error_events_YYYYMMDD`; the telemetry sweep calls it for today and 7 days ahead.
create function telemetry.ensure_partition(day date) returns void language plpgsql as $$
begin
  execute format('create table if not exists telemetry.%I partition of telemetry.error_events for values from (%L) to (%L)',
    'error_events_' || to_char(day, 'YYYYMMDD'), (day::timestamp at time zone 'UTC'), ((day + 1)::timestamp at time zone 'UTC'));
end $$;

-- A fresh database ingests before its first sweep.
select telemetry.ensure_partition((now() at time zone 'UTC')::date);
select telemetry.ensure_partition((now() at time zone 'UTC')::date + 1);

-- Mue's own project (D13): number 1, no key until an admin makes one.
insert into telemetry.projects (id, slug, title) values ('tp_mue', 'mue', 'Mue');
