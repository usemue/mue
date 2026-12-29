-- Work on cloud runners (ADR 0028): a runner's session is a lead's, or one thread's work, claim after claim.

alter table runner_sessions add column kind text not null default 'lead' check (kind in ('lead', 'work'));
-- Of its claim now: whether it was reminded to take an exit, whether it was told that its budget runs low (and the notice
-- to administrators of that, when no lead looks after the thread), and whether its run was summed up after it ended.
alter table runner_sessions add column reminded boolean not null default false;
alter table runner_sessions add column warned boolean not null default false;
alter table runner_sessions add column notice_id text references questions (id) on delete set null;
alter table runner_sessions add column summed boolean not null default false;
