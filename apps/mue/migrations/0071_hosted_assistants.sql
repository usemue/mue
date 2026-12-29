-- Hosted assistants (ADR 0027): people's own agents in the cloud, on the runner `own_agents.hosted` names (ADR 0028).

-- How a person's own agent came to run there: by `policy: cloud` (policy), or by an administrator's approval (approved,
-- by `hosting_by`). `ended`: an administrator took it back, so the policy does not give it again. Null: never.
alter table own_agents add column hosting text check (hosting in ('policy', 'approved', 'ended'));
alter table own_agents add column hosting_by text references members (id);
alter table own_agents add column hosting_at timestamptz;

-- Whose spend it is: a hosted assistant's budget is its person's, for all of its conversations together.
alter table runner_spend add column member_id text;
update runner_spend s set member_id = (select r.member_id from runner_sessions r where r.thread_id = s.thread_id and r.runner = s.runner order by r.created_at desc, r.id desc limit 1);
create index runner_spend_member on runner_spend (month, member_id);

-- The hash of the one-time code in the message that starts a wake: without it the runner's key and the wake's ID, which
-- the thread's page shows, open nothing. Null: a wake from before codes.
alter table claims add column redeem_hash text;

-- A person's asks for one, for their page and the administrators' answer.
create index questions_own_agent_host on questions ((action->>'agent_id'), created_at) where action->>'type' = 'own_agent.host';
