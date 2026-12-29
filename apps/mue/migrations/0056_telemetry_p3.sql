-- Telemetry P3 (ADR 0018). Step 0: DAU read model.

-- Distinct actors a day of `received_at`, per (project, day, environment): what `analytics dau` reads (a count of
-- `analytics_actors_daily` rows took 3.3 s at 200k actors × 30 days; B12c's bar is 500 ms). The leader adds an actor
-- once a day, in the same statement that inserts its `analytics_actors_daily` row, under the environment of its first
-- event that day in the rollup's order: summed over environments a day is exactly the distinct actors of that day.
-- Counts, no actor: kept as long as `analytics_hourly` (2 years) and in backups. WAU stays on `analytics_actors_daily`.
create table telemetry.analytics_dau (
  project_id text not null,
  day date not null,
  environment text not null default '',
  actors int not null default 0,
  primary key (project_id, day, environment)
);

-- Days rolled up before this migration: their environment is unknown here (`''`).
insert into telemetry.analytics_dau (project_id, day, environment, actors)
select project_id, day, '', count(*) from telemetry.analytics_actors_daily group by 1, 2;

-- P3's own (steps 2–4): Debug-ID source maps, symbolication at ingest, grouping v2.

-- One minified file's map for a (project, release), keyed by its Debug ID (plan "The model"). A lookup never leaves
-- the event's project: the key is (project_id, debug_id). The map's bytes live in the FileStore under a Mue-made `fl_`
-- key (`file_key`), never in `files` (so `sweepFiles` and the file routes never see them) and never served back.
-- `name` is the minified file's path relative to the upload directory: display and lookup text, never a path.
-- `last_used_at` is stamped by the telemetry leader from each process's "used" set, never on the ingest path.
create table telemetry.sourcemaps (
  project_id text not null references telemetry.projects(id),
  debug_id uuid not null,
  release text not null,
  name text not null,
  map_bytes int not null check (map_bytes >= 0),
  min_sha256 text not null,
  map_sha256 text not null,
  file_key text not null,
  uploaded_by text,
  uploaded_at timestamptz not null default now(),
  last_used_at timestamptz,
  -- Set when retention or `sourcemaps delete` retires the artifact: lookups and caps ignore it from then on, its blob is
  -- deleted next, then the row. A failed blob delete leaves the row retired, so the hourly job retries it.
  retired_at timestamptz,
  primary key (project_id, debug_id)
);
create index sourcemaps_name on telemetry.sourcemaps (project_id, name);
create index sourcemaps_release on telemetry.sourcemaps (project_id, release);

-- Per exception, its frames as the maps resolved them (scrubbed), next to the raw payload, which is never rewritten;
-- and how symbolication went (`ok | partial | no_map | budget | error`, null when no frame needed a map).
alter table telemetry.error_events
  add column frames_sym jsonb,
  add column sym_status text check (sym_status in ('ok', 'partial', 'no_map', 'budget', 'error'));
