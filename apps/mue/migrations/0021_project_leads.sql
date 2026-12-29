-- Project leads (ADR 0009). A project starts from a goal and a lead; its declaration stays in
-- `projects/<slug>/project.yaml` and these columns are its projection. A project with a lead has exactly one
-- lead thread, in the installation's `leads:` channel. A lead thread rests in its own state, `lead`: it never
-- settles, and every open-state filter (queues, My work, counts, flow) leaves it out without a change of its own.
alter table projects
  add column goal text,
  add column lead_id text,
  add column lead_template text,
  add column lead_model text,
  add column lead_effort text,
  add column parent_slug text,
  add column lead_thread_id text references threads(id);

alter table threads drop constraint threads_state_check;
alter table threads add constraint threads_state_check
  check (state in ('blocked','ready','claimed','waiting','settled','failed','cancelled','migrated','lead'));

-- The project slug a lead thread belongs to; its access is the project's (read on the plan), not its channel's.
alter table threads add column lead_of text;
create unique index threads_lead_of on threads (lead_of) where lead_of is not null;
alter table threads add constraint threads_lead_state check ((lead_of is null) = (state <> 'lead'));
