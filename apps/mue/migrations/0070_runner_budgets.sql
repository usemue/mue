-- Budgets of cloud runners (ADR 0028): what their leads spent, and who was told of it.

-- What each lead thread spent on a runner in a calendar month (UTC), in what the runner's vendor counts. No foreign key:
-- what a thread spent counts for its runner whatever becomes of the thread.
create table runner_spend (
  runner text not null,
  thread_id text not null,
  month date not null,
  spent numeric not null default 0,
  primary key (month, runner, thread_id)
);
-- The sessions begun this month, before Mue counted.
insert into runner_spend (runner, thread_id, month, spent)
select runner, thread_id, date_trunc('month', now() at time zone 'utc')::date, sum(spend) from runner_sessions
where spend > 0 and created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc' group by runner, thread_id;

-- Since when the vendor did not say what a session spent though it should have: its turn was over, or it had said so before.
-- Null: it says so, or it is not due yet.
alter table runner_sessions add column unshown_at timestamptz;
-- Until when a stopped session is still read, for what its vendor had not said yet when it was stopped. Null: not stopped, or done.
alter table runner_sessions add column reread_until timestamptz;

-- How far a lead is through its budget, as was last told: `warned` (to the lead), `spent` (to its project's owner, by
-- `notice_id`, and to the leads above it). No row: nothing to tell.
create table lead_budgets (
  thread_id text primary key references threads (id) on delete cascade,
  month date not null,
  level text not null check (level in ('warned', 'spent')),
  notice_id text references questions (id) on delete set null
);
