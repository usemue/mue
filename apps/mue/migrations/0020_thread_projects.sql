-- Project tags (ADR 0009). A thread can carry several projects. A new thread takes its parent's tags and its
-- channel's `project:` default; members add and remove tags. `added_by` is null for inherited, channel-default,
-- task and backfilled tags. The task link (`lineages.project_id`, `threads.project_id`) is unchanged.
create table thread_projects (
  thread_id text not null references threads(id),
  project_id text not null references projects(id),
  added_by text references members(id),
  created_at timestamptz not null default now(),
  primary key (thread_id, project_id)
);
create index thread_projects_project on thread_projects (project_id, thread_id);

-- Backfill: every thread of a task's lineage carries its project, as inheritance would have given it.
insert into thread_projects (thread_id, project_id)
select t.id, l.project_id from threads t join lineages l on l.root_id = t.lineage_id
where l.project_id is not null and exists (select 1 from projects p where p.id = l.project_id)
on conflict do nothing;
