-- Targeted board delivery (ADR 0017 addendum): the swarm `seq` up to which a seat has been given the board (a delta at a
-- turn boundary, a cold-start slice, or its own `mue board` read), and whether a worker has hunted blind first (its first
-- `mue swarm wait` or board read). Seats there already start from the swarm's current seq; one that has waited before
-- has hunted blind.
alter table swarm_seats add column last_seen_seq bigint not null default 0;
alter table swarm_seats add column blind_done boolean not null default false;
update swarm_seats x set last_seen_seq = s.seq from swarms s where s.thread_id = x.swarm_thread;
update swarm_seats x set blind_done = true where x.thread_id is not null and exists (select 1 from questions q where q.thread_id = x.thread_id and q.pattern = 'wait');
