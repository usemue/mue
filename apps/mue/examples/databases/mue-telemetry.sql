-- The admin login Mue provisions with for `mue-telemetry.yaml` (docs/data.md, "Your own telemetry in SQL"). Run it once with
-- psql as the login in Mue's `MUE_DATABASE_URL`, which owns the tables, then set the password with `\password mue_dbadmin`.
--
-- It can create roles and hand out reads of these tables, and nothing else: no write, and none of Mue's other tables.
-- Left out: `gates` and `keys` (secrets) and `ingest_batches`. A table added to `telemetry` later is out of reach until
-- it is granted here and named in the file.
create role mue_dbadmin login createrole;
grant create on database :"DBNAME" to mue_dbadmin;
grant usage on schema telemetry to mue_dbadmin with grant option;
grant select on
  telemetry.analytics_actors_daily, telemetry.analytics_actors_first, telemetry.analytics_dau, telemetry.analytics_events,
  telemetry.analytics_hourly, telemetry.analytics_rollup, telemetry.db_statements, telemetry.error_events,
  telemetry.error_issue_hourly, telemetry.error_issue_transitions, telemetry.error_issue_users, telemetry.error_issues,
  telemetry.feature_flag_changes, telemetry.feature_flags, telemetry.feedback, telemetry.ingest_drops,
  telemetry.leader_jobs, telemetry.metrics_minute, telemetry.projects, telemetry.release_fixes, telemetry.releases,
  telemetry.sourcemaps
to mue_dbadmin with grant option;
-- Mue's own login may drop the masked views, which would otherwise refuse a migration that changes a column they show.
grant mue_dbadmin to current_user;
