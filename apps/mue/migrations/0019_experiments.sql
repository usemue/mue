-- Experiments (ADR 0008). An assignment is a lineage's arm in a router, inserted once (on entry, or by a pin
-- before entry); its row lock serialises every segment write for that experiment and lineage. A segment runs
-- from an entry through the router to the out label. Only two code paths write segments (entry and out);
-- outcomes and the report are derived on read from threads, events, claims, questions and messages.
create table experiment_assignments (
  channel_id text not null,
  lineage_id text not null,
  arm text not null,
  -- hash (the bucket on the weights), pin (forced before entry), paused (first arm), concluded (the winner).
  via text not null check (via in ('hash','pin','paused','concluded')),
  bucket int not null,
  -- Each arm's share of the weights at assignment ({"a": 0.5, "b": 0.5}): the sample-ratio check uses these.
  shares jsonb not null,
  created_at timestamptz not null default now(),
  primary key (channel_id, lineage_id)
);
create index experiment_assignments_lineage on experiment_assignments (lineage_id);

create table experiment_segments (
  id text primary key,
  -- Segment order within a lineage. Taken at insert, under the assignment row lock, so it follows lock order;
  -- opened_at (the entering transaction's start) can be older than an earlier segment's.
  seq bigint generated always as identity,
  channel_id text not null,
  lineage_id text not null,
  arm text not null,
  -- The threads created by entering the router while this segment was open. Membership is causal: a thread is
  -- a member when its parent chain reaches one of these through the arm's channels.
  entry_thread_ids text[] not null,
  opened_at timestamptz not null default now(),
  -- The member whose exit created the closing (`closes`-tagged) successor.
  out_thread_id text,
  closed_at timestamptz,
  foreign key (channel_id, lineage_id) references experiment_assignments (channel_id, lineage_id)
);
-- At most one open segment per experiment and lineage.
create unique index experiment_segments_open on experiment_segments (channel_id, lineage_id) where closed_at is null;
create index experiment_segments_lineage on experiment_segments (channel_id, lineage_id, seq);
