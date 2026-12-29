-- The throttled event feed (ADR 0009). The server collects events on a project's tagged threads, and posts
-- in the lead threads below it, and posts at most one digest to its lead thread every `feed_every` (default 5m,
-- `feed_every:` in projects/<slug>/project.yaml), only when something happened. A digest is a system message of its
-- own kind: thread IDs, states, exits and post IDs, never free text. It wakes the lead through the usual admission.
alter table messages drop constraint messages_kind_check;
alter table messages add constraint messages_kind_check check (kind in ('root','post','exit','event','digest'));

-- `feed_every:` as written; null when the file names none (the default applies).
alter table projects add column feed_every text;

-- Where each project's feed stands: the (xid, id) of the last event it has looked at, bounded by the same watermark
-- as the live tail so no committed event is skipped, and when it last posted a digest (null: never).
create table lead_feeds (
  project_id text primary key references projects(id),
  xid xid8 not null,
  event_id bigint not null,
  digest_at timestamptz
);
