-- Backfill unrecorded claim pins from the thread's current pin, matching the read-time fallback.
-- Recording the pin keeps later re-pins from changing a late transcript's sensitivity or a host's affinity.
update claims c set config_rev = t.config_rev, run_key = t.run_key, run_workspace = t.run_workspace
  from threads t where t.id = c.thread_id and c.config_rev is null;
