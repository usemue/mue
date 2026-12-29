-- Channel reroutes (ADR 0023): what `mue reroute` puts over a channel's configuration until it is lifted. `fields` holds
-- what it changes (run, workspace, worktree, runtime_mode, agents by member ID, prompt, prompt_add, max_concurrent,
-- runs_on); what it leaves out stays the channel's.
create table channel_reroutes (
  id text primary key,
  channel_id text not null references channels (id),
  fields jsonb not null,
  reason text not null,
  by_id text not null,
  -- The project whose lead set it, with a lead's limits, which a merge judges again; null: a channel admin did.
  lead_project text,
  created_at timestamptz not null default now(),
  until timestamptz,
  lifted_at timestamptz,
  -- Null when the server lifted it (its time was up, or a merge it no longer fits).
  lifted_by text,
  lifted_why text check (lifted_why in ('lifted', 'replaced', 'expired', 'configuration', 'rollback'))
);
-- One active reroute per channel.
create unique index channel_reroutes_active on channel_reroutes (channel_id) where lifted_at is null;

-- Null while no reroute is active, so reading the configuration costs nothing more; else an ID that changes with every
-- set and lift, which is how a server knows the reroutes it holds are current.
alter table config_active add column reroutes text;

-- The reroute a claim was offered under.
alter table claims add column reroute_id text;

-- How often in a row a run started after a usage limit's wait met the limit again: each time the next wait is longer.
alter table provider_holds add column strikes int not null default 0;
