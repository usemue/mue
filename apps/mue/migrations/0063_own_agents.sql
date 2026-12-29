-- Own agents (ADR 0027). Which agent is whose is configuration (`own_agent_of:` on its member file); this is what its person
-- chose for it: the whole run and its workspace ({adapter, provider, model, effort, workspace}), from what their machine
-- offers. Null, or no row: nothing chosen yet, so it does not run. `offline_noticed_at`: when its person was last told that
-- its machine is gone, once per time it goes.
create table own_agents (
  agent_id text primary key references members (id),
  run jsonb,
  run_set_at timestamptz,
  offline_noticed_at timestamptz
);

-- A revision Mue made itself, on nobody's authority: the rule it did so under, and the member who asked. `actor_id` is null.
alter table config_revisions add column rule text;
alter table config_revisions add column requested_by text references members (id);

-- Who staged a claim's run (`threads.run_by` is cleared once it starts): an own agent's claim is judged by it while it lives.
alter table claims add column staged_by text references members (id);
