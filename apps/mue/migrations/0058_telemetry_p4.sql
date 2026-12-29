-- Telemetry P4 (ADR 0018 "P4").

-- Step 0 (P3-55, P3-57): `bad_source`, a frame a map resolved to no source or an impossible position, apart from
-- `no_map` (no stored map covers it).
alter table telemetry.error_events drop constraint error_events_sym_status_check;
alter table telemetry.error_events add constraint error_events_sym_status_check
  check (sym_status in ('ok', 'partial', 'no_map', 'bad_source', 'budget', 'error'));

-- C3: analytics past `analytics.events_per_minute` are refused for the rest of the minute (`retry_after.analytics`,
-- counted at the gate), never sampled: the hourly rollup counts rows. `analytics_events.sample_rate` is unused from here
-- on (its default, 1, fills it) and kept: a release that fails is rolled back with its migrations applied, and the one
-- before this still writes it. A later migration drops it.

-- C4: statement digests are computed in SQL. `db_statements` keeps every statement's last `pg_stat_statements` counts
-- (`calls`, `ms`, `seen_at`); the leader's one statement reads the view, joins this snapshot, returns the deltas and
-- updates it, so whichever node leads computes the same deltas (no per-process baseline, no writer on the run stamp).
-- `leader_jobs.writer` is unused from here on and kept for the same reason, to drop later with `sample_rate`.
alter table telemetry.db_statements add column calls bigint, add column ms double precision, add column seen_at timestamptz;
