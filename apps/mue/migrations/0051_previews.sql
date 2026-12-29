-- Live previews (ADR 0022): a server process a wrapper runs from a claim's worktree, bound to that thread and wrapper.
-- The wrapper owns the process and its port; `stopping` is this server asking the wrapper to end it (`ended_reason` says
-- why), `ended` that it is gone.
create table previews (
  id text primary key,
  thread_id text not null references threads(id),
  lineage_id text not null,
  claim_id text not null references claims(id),
  host_id text not null references hosts(id),
  member_id text not null references members(id),
  port integer,
  title text,
  notes text,
  state text not null default 'starting' check (state in ('starting', 'live', 'stopping', 'ended')),
  started_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  expires_at timestamptz not null,
  ended_at timestamptz,
  ended_reason text,
  stopped_by text references members(id),
  check ((state in ('stopping', 'ended')) = (ended_reason is not null)),
  check ((state = 'ended') = (ended_at is not null))
);
create index previews_open_host on previews (host_id) where state <> 'ended';
create index previews_open_thread on previews (thread_id) where state <> 'ended';
