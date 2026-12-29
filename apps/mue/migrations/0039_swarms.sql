-- Swarms (ADR 0017): runtime rows keyed by the huddle thread, never configuration. Flat: one swarm per huddle, no
-- swarm under another. Rounds can come later as seats and threads of new kinds (the role and kind checks widen).

create table swarms (
  thread_id text primary key references threads(id),
  owner_id text not null references members(id),
  goal text not null default '',
  direction text not null default '',
  state text not null default 'active' check (state in ('active','paused','stopped','ended')),
  -- 'owner' (a manager's pause) or 'stop_rule'; who paused it: a person's pause is resumed only by a person.
  paused_reason text,
  paused_by text,
  max_running int not null default 6 check (max_running between 1 and 100),
  seat_channel text not null,
  -- The stop rule (N5): swarm spend past this percentage of its limit pauses it and asks the owner.
  spend_pct int check (spend_pct is null or spend_pct between 1 and 100),
  stop_fired_at timestamptz,
  -- The swarm's weighted-token limit (null: none). Its spend is its seats' (a heartbeat never writes this row, L14).
  limit_tokens bigint check (limit_tokens is null or limit_tokens > 0),
  seq bigint not null default 0,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table swarm_seats (
  id text primary key,
  swarm_thread text not null references swarms(thread_id),
  member_id text not null references members(id),
  role text not null check (role in ('owner','lead','worker','verifier')),
  state text not null check (state in ('invited','queued','working','idle','waiting','paused','released')),
  brief jsonb,
  briefed_by_member text,
  -- The lead seat whose limit also caps this seat (summed with it and every seat naming it): set at insert on a seat a
  -- lead makes for its own member (invite or fork), never rewritten; it outlives the lead's exit and any successor.
  cap_seat text references swarm_seats(id),
  target text,
  thread_id text references threads(id),
  -- A cap, not a reservation (T2): null is no limit. `spent` is added by heartbeats.
  limit_tokens bigint check (limit_tokens is null or limit_tokens > 0),
  spent bigint not null default 0,
  -- Who paused this seat (a manager's pause): one a person made is resumed only by a person.
  paused_by text,
  -- When its lead was last woken because the seat added no item and posted nothing for SEAT_QUIET_MINUTES.
  nudged_at timestamptz,
  created_at timestamptz not null default now()
);
create index swarm_seats_swarm on swarm_seats (swarm_thread);
create unique index swarm_seats_thread on swarm_seats (thread_id) where thread_id is not null;
create index swarm_seats_member on swarm_seats (swarm_thread, member_id);

create table board_items (
  id text primary key,
  swarm_thread text not null references swarms(thread_id),
  title text not null,
  summary text not null default '',
  -- Fixed statuses (N3); `confirmed` is reached only through the L8 gate.
  status text not null check (status in ('open','investigating','confirmed','dead_end')),
  from_message text references messages(id),
  added_by_seat text references swarm_seats(id),
  verifier_seat text references swarm_seats(id),
  fork_thread text references threads(id),
  fork_mapping jsonb,
  -- The fork's exit has been written back (the hook, or the sweep when the hook found the swarm busy).
  fork_done boolean not null default false,
  version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index board_items_swarm on board_items (swarm_thread);
create unique index board_items_fork on board_items (fork_thread) where fork_thread is not null;

-- Every thread the engine made: a seat's or a fork's (a fork is a seat whose thread may be in another channel, one
-- level), and why it is paused, if it is: its seat or swarm over a limit, its swarm paused, or its seat paused.
create table swarm_threads (
  thread_id text primary key references threads(id),
  swarm_thread text not null references swarms(thread_id),
  kind text not null check (kind in ('seat','fork')),
  seat_id text not null references swarm_seats(id),
  item_id text references board_items(id),
  -- The agent its runs are staged for, again on every ready (ADR 0004); null: an unstaged fork, offered to its channel's workers.
  run_for text references members(id),
  paused text check (paused in ('budget','swarm','seat'))
);
create index swarm_threads_swarm on swarm_threads (swarm_thread);

create table item_links (
  item_id text not null references board_items(id),
  message_id text not null references messages(id),
  evidence boolean not null default false,
  linked_by_seat text references swarm_seats(id),
  at timestamptz not null default now(),
  primary key (item_id, message_id)
);

-- The spend ledger: one row per counted delta, by claim and seat, appended in the heartbeat's transaction.
create table spend (
  id bigint generated always as identity primary key,
  claim_id text not null,
  seat_id text not null references swarm_seats(id),
  delta bigint not null check (delta > 0),
  at timestamptz not null default now()
);
create index spend_seat on spend (seat_id);

-- A post into the huddle (`mue swarm post`): the seat that posted it, and the lead's digest flag (N1).
alter table messages add column swarm_seat text;
alter table messages add column swarm_digest boolean not null default false;
create index messages_swarm on messages (thread_id) where swarm_seat is not null;
