-- Telemetry P2 (ADR 0018, plan telemetry-p2 "Data model"): additions to 0039's `telemetry` schema.

-- The gate's real URL (`--gate-url`, scheme included), so every DSN Mue prints for the project uses its scheme: a plain
-- Bun gate is `http://`, a Worker `https://`. Null until a URL is given; `telemetry projects` then prints no DSN.
alter table telemetry.projects add column gate_url text;

-- D3 per key: each key's events this minute across every gate, Mue's authority for the key's own `retry_after`. A
-- leaked browser key flooding is refused alone; the project's other keys keep flowing.
alter table telemetry.keys add column minute_at timestamptz;
alter table telemetry.keys add column minute_events int not null default 0;

-- Mue's authority for the analytics `sample` directive: the project's analytics events this minute across every gate.
alter table telemetry.projects add column analytics_minute_at timestamptz;
alter table telemetry.projects add column analytics_minute_events int not null default 0;

-- `public`: in bundles (also PostHog's `api_key` / token). `flags_secret`: server-side local evaluation of flags only,
-- never in a bundle, shown once like a gate secret; a gate refuses it on every capture route.
alter table telemetry.keys add column kind text not null default 'public' check (kind in ('public', 'flags_secret'));

-- The flags an error event was captured under (`contexts.flags.values`), and `flags_stamped`: the gate evaluated the
-- project's own flags for this event's user (a client's claim about a flag the project defines never survives the gate).
-- The canary guard counts only stamped events.
alter table telemetry.error_events add column flags jsonb, add column flags_stamped boolean not null default false;

-- `kind`: `error` (an event group) or `metric` (an alert: fingerprint `metric:<kind>:<name>`, open while firing).
-- `expected_rate`: events an hour above which an expected issue reopens (`errors expect --below`). `escalated_at`: the
-- last `escalating` transition (at most one a day). `feedback`: user feedback linked to the issue.
alter table telemetry.error_issues add column kind text not null default 'error' check (kind in ('error', 'metric'));
alter table telemetry.error_issues add column expected_rate int;
alter table telemetry.error_issues add column escalated_at timestamptz;
alter table telemetry.error_issues add column feedback int not null default 0;

-- Analytics (A8): one row per event, daily partitions on `received_at` (made by the sweep, as `error_events`), kept
-- `analytics.retention_days` (90). `distinct_hash`: HMAC under the project's `user_salt` of the `distinct_id`, derived at
-- the gate before scrubbing; the raw id is never stored. `sample_rate`: the fraction kept at the gate (rollups weight 1/rate).
create table telemetry.analytics_events (
  project_id text not null,
  received_at timestamptz not null,
  uuid uuid not null,
  occurred_at timestamptz not null,
  event text not null,
  distinct_hash text,
  session_id text,
  release text,
  environment text,
  trace_id text,
  flags jsonb,
  props jsonb not null default '{}',
  sample_rate real not null default 1,
  wire text not null,
  primary key (project_id, received_at, uuid)
) partition by range (received_at);
create index analytics_events_event on telemetry.analytics_events (project_id, event, received_at);
-- The leader's rollup reads the rows received since its watermark, across projects (H-P2-1's fallback).
create index analytics_events_received on telemetry.analytics_events using brin (received_at);

-- Events an hour of `received_at`, weighted by 1/sample_rate. Added to by the leader every minute from the raw rows
-- received since its watermark (H-P2-1's fallback: ingest only inserts raw rows). Kept 2 years.
create table telemetry.analytics_hourly (
  project_id text not null,
  hour timestamptz not null,
  event text not null,
  release text not null default '',
  environment text not null default '',
  events double precision not null default 0,
  primary key (project_id, hour, event, release, environment)
);

-- Actors a day of `received_at` (DAU/WAU): inserted by the leader with the hourly rollup. Kept `analytics.retention_days`.
create table telemetry.analytics_actors_daily (
  project_id text not null,
  day date not null,
  distinct_hash text not null,
  primary key (project_id, day, distinct_hash)
);

-- Each actor's first occurrence of each event (adoption's "actors first seen" by release): the earliest `occurred_at`,
-- ties broken by `uuid`, kept by the leader with the hourly rollup. Kept `analytics.retention_days` after that occurrence.
create table telemetry.analytics_actors_first (
  project_id text not null,
  event text not null,
  distinct_hash text not null,
  release text not null,
  occurred_at timestamptz not null,
  uuid uuid not null,
  primary key (project_id, event, distinct_hash)
);
create index analytics_actors_first_at on telemetry.analytics_actors_first (project_id, occurred_at);

-- The rollup's watermark: every raw analytics row received before `rolled_to` is in the rollups.
create table telemetry.analytics_rollup (
  one bool primary key default true check (one),
  rolled_to timestamptz not null
);
insert into telemetry.analytics_rollup (rolled_to) values (now());

-- Feature flags (A9): crude v1 targeting (rollout, variants, distinct_id targets, exact/is_set conditions, per-environment
-- overrides). `guard`: the canary kill-switch `{issue_events, window_minutes}`; `guard_version`: the version it last fired
-- on (once per version). Definitions ride the gate config (30 s cache).
create table telemetry.feature_flags (
  id text primary key,
  project_id text not null references telemetry.projects(id),
  key text not null,
  description text not null default '',
  enabled bool not null default true,
  rollout real not null default 0 check (rollout >= 0 and rollout <= 100),
  variants jsonb not null default '[]',
  targets jsonb not null default '[]',
  conditions jsonb not null default '[]',
  environments jsonb not null default '{}',
  payload jsonb,
  guard jsonb,
  guard_version int,
  version int not null default 1,
  updated_by text,
  updated_at timestamptz not null default now(),
  archived_at timestamptz,
  unique (project_id, key)
);

-- Every change of a flag, append-only (`engine:guard` for the kill-switch).
create table telemetry.feature_flag_changes (
  flag_id text not null references telemetry.feature_flags(id),
  version int not null,
  at timestamptz not null default now(),
  actor text,
  diff jsonb not null,
  reason text,
  primary key (flag_id, version)
);

-- RED, pools, statements and vitals (A10): one row per (project, minute, kind, name, release, flag), 24 fixed log-scale
-- buckets from 1 ms to ~60 s, so minutes and processes merge exactly. Daily partitions on `minute`; kept 14 days.
create table telemetry.metrics_minute (
  project_id text not null,
  minute timestamptz not null,
  kind text not null check (kind in ('route', 'pool', 'db', 'vital')),
  name text not null,
  release text not null default '',
  flag text not null default '',
  count bigint not null default 0,
  errors bigint not null default 0,
  sum double precision not null default 0,
  max double precision not null default 0,
  hist int8[] not null,
  primary key (project_id, minute, kind, name, release, flag)
) partition by range (minute);

-- The leader's jobs (rollups, self metrics, alerts, escalations, feedback links, guards), one row each: when one last
-- succeeded, how many runs in a row have failed since, and the last error. `telemetry drops` shows them to admins.
-- The `leader run` row is the run stamp: `last_ok_at` when the minute's jobs last started, `writer` the process that
-- started them (its statement digests continue from their own snapshot only when the previous run was theirs).
create table telemetry.leader_jobs (
  name text primary key,
  last_ok_at timestamptz,
  last_failed_at timestamptz,
  failures int not null default 0,
  last_error text,
  writer text
);

-- Mue's own `pg_stat_statements` texts (already parameterised by Postgres), kept once per queryid.
create table telemetry.db_statements (
  queryid text primary key,
  query text not null,
  first_seen timestamptz not null default now()
);

-- User feedback (S6): scrubbed like every payload (so an email arrives `[Filtered]`; `contact_hash` is derived before
-- scrubbing). Linked to its issue through `event_id` when that event is stored. Kept 365 days.
create table telemetry.feedback (
  id text primary key,
  project_id text not null references telemetry.projects(id),
  received_at timestamptz not null default now(),
  event_id uuid,
  issue_id text references telemetry.error_issues(id),
  message text not null,
  name text,
  contact_hash text,
  url text,
  tags jsonb not null default '{}',
  release text,
  environment text,
  payload jsonb
);
create index feedback_issue on telemetry.feedback (issue_id, received_at);
create index feedback_project on telemetry.feedback (project_id, received_at);
create index feedback_event on telemetry.feedback (project_id, event_id) where issue_id is null;
-- The leader's link pass (`linkFeedback`) reads each project's newest unlinked rows naming an event, a bounded number a minute.
create index feedback_unlinked on telemetry.feedback (project_id, received_at) where issue_id is null and event_id is not null;

-- The partition of a partitioned telemetry table for one UTC day, `<table>_YYYYMMDD` (created here from yesterday, so a
-- minute written just after UTC midnight lands; the sweep calls it for today and
-- 7 days ahead for `error_events`, `analytics_events` and `metrics_minute`).
create function telemetry.ensure_day_partition(parent text, day date) returns void language plpgsql as $$
begin
  execute format('create table if not exists telemetry.%I partition of telemetry.%I for values from (%L) to (%L)',
    parent || '_' || to_char(day, 'YYYYMMDD'), parent, (day::timestamp at time zone 'UTC'), ((day + 1)::timestamp at time zone 'UTC'));
end $$;

select telemetry.ensure_day_partition(t, (now() at time zone 'UTC')::date + d)
from unnest(array['analytics_events', 'metrics_minute']) t, generate_series(-1, 1) d;

-- Feedback names its error event by `event_id`: found without the partition key.
create index error_events_event on telemetry.error_events (event_id);

-- D3 per key for analytics: each key's analytics events this minute (exposures included), against `gate_limits.analytics`.
alter table telemetry.keys add column analytics_minute_at timestamptz;
alter table telemetry.keys add column analytics_minute_events int not null default 0;
