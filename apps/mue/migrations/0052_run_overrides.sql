-- Run overrides (ADR 0023): the whole run a thread, or every later step of a lineage, uses in place of its channel's, with
-- who set it and the session they set it from ({adapter, provider, model, effort, layer, by, at, as}). `threads.run_key`
-- stays the run in effect, so offers match on it as before. `projects.lead_run` is project.yaml's, as the sync stores it.
alter table threads add column run_override jsonb;
alter table lineages add column run_override jsonb;
alter table projects add column lead_run jsonb;
