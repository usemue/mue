-- A machine asking to run a person's own agent (ADR 0027): asked before anyone signed in (`mue host connect`), approved by
-- that person in their browser, then collected once by the machine. `code_hash` is the link's code, `secret_hash` what only
-- the machine holds; `check_code` is shown on both sides. `offers` is what the machine said it can run, `run` what the
-- person chose from it. Rows live 15 minutes: the next ask deletes the expired ones.
create table agent_connects (
  id text primary key,
  code_hash text not null unique,
  secret_hash text not null unique,
  check_code text not null,
  machine jsonb not null,
  offers jsonb not null,
  client text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  approved_by text references members (id),
  agent_id text references members (id),
  run jsonb,
  refused_at timestamptz,
  collected_at timestamptz
);
create index agent_connects_expires on agent_connects (expires_at);
