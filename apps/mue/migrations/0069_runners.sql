-- Server-run adapters (ADR 0028): an agent's leads on a cloud vendor, driven by this server.

-- A runner's own wrapper row for each agent it runs (`ops/runners.yaml`), beside the agent's machine: the runner's name.
-- Null: a wrapper of ours, on somebody's machine.
alter table hosts add column runner text;
-- An agent still has one permanent wrapper of ours (ADR 0014); a runner's row is not one.
drop index hosts_one_permanent;
create unique index hosts_one_permanent on hosts (member_id) where not ephemeral and runner is null;
create unique index hosts_runner_agent on hosts (runner, member_id) where runner is not null and pruned_at is null;

-- The vendor's session a claim ran in ({kind, id, url}), and when its pass was handed out (`claims.redeem`), once.
alter table claims add column runtime_ref jsonb;
alter table claims add column redeemed_at timestamptz;

-- What a runner's vendor last answered, and its stop switch. `ok_at` moves only on an answer from the vendor. `blocked`: a
-- code (key_missing, key_refused, no_credits), with the vendor's words in `error`, looked at again from `retry_at`.
create table runners (
  name text primary key,
  ok_at timestamptz,
  checked_at timestamptz,
  blocked text,
  error text,
  retry_at timestamptz,
  notice_id text references questions (id) on delete set null,
  stopped_at timestamptz,
  stopped_by text references members (id)
);

-- Which node runs the loop, until when: one row, renewed by each pass.
create table runner_lease (
  one boolean primary key default true check (one),
  holder text not null,
  until timestamptz not null
);

-- The key a person pastes into the vendor: all it does is swap a live wake's ID for that wake's pass. One live key a runner.
create table runner_keys (
  id text primary key,
  runner text not null,
  token_hash text not null unique,
  created_by text references members (id),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create unique index runner_keys_live on runner_keys (runner) where revoked_at is null;

-- A lead thread's own computer. `name` is chosen before the vendor is asked, so a crash in between finds it again.
create table runner_machines (
  runner text not null,
  thread_id text not null references threads (id) on delete cascade,
  name text not null unique,
  environment text not null,
  machine_id text,
  state text not null default 'provisioning',
  -- How many in a row did not start: the wake then ends, and the next one tries once more.
  failures int not null default 0,
  seen_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (runner, thread_id)
);

-- A lead thread's vendor session, at most one live. Saved before the vendor is called: `pending` is the text on its way
-- ({mark, text, full}), where `mark` (the wake's or the message's ID) is in the text, so a restart finds out whether it arrived.
-- `turn_at`: when its turn began, moved on by any time in which nothing looked after it, which `stepped_at` tells.
create table runner_sessions (
  id text primary key,
  runner text not null,
  thread_id text not null references threads (id) on delete cascade,
  member_id text not null references members (id),
  run jsonb not null,
  step text,
  ref jsonb,
  machine_id text,
  state jsonb not null default '{}',
  pending jsonb,
  wake_claim_id text not null references claims (id) on delete cascade,
  turn_at timestamptz not null default now(),
  stepped_at timestamptz not null default now(),
  spend numeric,
  wake_spend numeric not null default 0,
  declines int not null default 0,
  model_noted boolean not null default false,
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  end_reason text
);
create unique index runner_sessions_live on runner_sessions (thread_id) where ended_at is null;
create index runner_sessions_wake on runner_sessions (wake_claim_id);
