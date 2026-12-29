-- What each claim ran under: the thread's revision, run and workspace when it was offered or locked.
-- A later re-pin moves the thread, never what its earlier claims ran: a late transcript keeps the
-- sensitivity of the revision it ran under, and a host's affinity needs the same run and workspace.
-- Claims from before this have none and read the thread's.
alter table claims
  add column config_rev text,
  add column run_key text,
  add column run_workspace text;
