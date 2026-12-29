-- A thread's asks, oldest first: `questions_open` covers only open ones by who they are for, so a thread page scanned the table.
create index if not exists questions_thread on questions (thread_id, created_at);
-- Threads by state, in some channels or in all: channel counts, a channel's Waiting and Failed tabs, `mue failed`, the
-- sweep's blocked threads. State first, because the sweep, `mue doctor` and configuration merges ask for no channel.
create index if not exists threads_state_channel on threads (state, channel_id);
-- Kill switches still on, which every offer check reads: lifted ones are kept.
create index if not exists kill_switches_active on kill_switches (scope_kind, scope_id) where lifted_at is null;
-- `swarm_seats_member (swarm_thread, member_id)` answers everything this one did.
drop index if exists swarm_seats_swarm;
