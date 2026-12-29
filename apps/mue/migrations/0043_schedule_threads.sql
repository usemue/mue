-- The thread a schedule made (ADR 0017, N4 for schedules): a fire (`run_by` null) or a Run now (the member who ran it).
-- Written only by the server, so a schedule's `swarm:` block lets that thread's run start a swarm and no post can claim it.
create table schedule_threads (
  thread_id text primary key references threads(id),
  channel_id text not null,
  schedule_id text not null,
  run_by text,
  created_at timestamptz not null default now()
);

-- A schedule's run leads its swarm from the huddle itself: the huddle gets a `swarm_threads` row of its own kind, so the
-- seat hooks (staging, holds, pauses, the queue) apply to it as to any seat thread. It runs outside `max_running`, and
-- its tokens are not counted against the swarm.
alter table swarm_threads drop constraint swarm_threads_kind_check;
alter table swarm_threads add constraint swarm_threads_kind_check check (kind in ('seat','fork','huddle'));
