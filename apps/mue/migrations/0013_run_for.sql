-- Manual runs (ADR 0004): a thread staged to run for one agent member, now, next or last in its queue.
-- Replaces dispatch_to (a handle; always "next"), which stays as an unused column.
alter table threads add column run_for text references members(id);
alter table threads add column run_mode text check (run_mode in ('now', 'next', 'last'));
alter table threads add column run_at timestamptz;
alter table threads add column run_by text references members(id);
create index threads_run_for on threads (run_for) where run_for is not null;

-- Carry open dispatches across: the handle's member id is the `id:` line of its people file in the
-- active revision, bare, single- or double-quoted.
update threads t set run_for = m.id, run_mode = 'next', run_at = now()
  from config_active a join config_revisions r on r.id = a.revision_id, members m
  where t.dispatch_to is not null and t.state not in ('settled', 'failed', 'cancelled', 'migrated')
    and m.id = substring(r.files->>('people/members/' || t.dispatch_to || '.yaml') from '(?:^|\n)id:[ \t]*["'']?(mb_[0-9a-z]+)');
-- Clear only what was carried, what is closed, or what names a member who is gone; an open dispatch
-- that could not be resolved stays in dispatch_to for an admin to stage again.
update threads t set dispatch_to = null
  where t.dispatch_to is not null
    and (t.run_for is not null or t.state in ('settled', 'failed', 'cancelled', 'migrated')
         or not exists (select 1 from config_active a join config_revisions r on r.id = a.revision_id
                        where r.files ? ('people/members/' || t.dispatch_to || '.yaml')));

-- A claim offered as a staged run is checked against the run's rules (activation, secrets), not the work grant.
alter table claims add column staged boolean not null default false;
