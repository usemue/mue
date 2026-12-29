create schema telemetry;
create table telemetry.releases (project_id text, version text, sha text, primary key (project_id, version));
create table telemetry.error_issues (id text primary key, project_id text not null, fingerprint_hash text not null, grouping_version int not null,
  type text, culprit text, status text default 'open', events bigint default 0, last_seen timestamptz, unique (project_id, fingerprint_hash));
create table telemetry.error_events (project_id text not null, received_at timestamptz not null, event_id uuid not null, issue_id text not null,
  release text, environment text, flags jsonb, payload jsonb not null, frames_sym jsonb, sym_status text,
  primary key (project_id, received_at, event_id)) partition by range (received_at);
create index error_events_issue on telemetry.error_events (issue_id, received_at);
do $$ begin for i in 0..30 loop execute format('create table telemetry.ev_%s partition of telemetry.error_events for values from (%L) to (%L)', i, '2026-11-10'::date + i, '2026-11-10'::date + i + 1); end loop; end $$;
create table telemetry.sourcemaps (project_id text not null, debug_id uuid not null, release text not null, name text not null,
  map_bytes int not null, sha256 text not null, file_key text not null, uploaded_at timestamptz not null default now(), last_used_at timestamptz,
  primary key (project_id, debug_id));
create index sourcemaps_release on telemetry.sourcemaps (project_id, release);
