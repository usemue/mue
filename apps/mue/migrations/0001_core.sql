-- Mue core schema. SQL is canonical; see docs/adr/0001-first-build-shape.md.

create table config_revisions (
  id text primary key,
  number bigserial unique,
  parent_id text references config_revisions(id),
  schema_version int not null default 1,
  files jsonb not null,
  content_hash text not null,
  actor_id text,
  draft_id text,
  created_at timestamptz not null default now(),
  export_status text not null default 'pending' check (export_status in ('pending','exported','failed')),
  export_commit_sha text,
  export_error text
);

create table config_active (
  singleton smallint primary key default 1 check (singleton = 1),
  revision_id text not null references config_revisions(id)
);

create table members (
  id text primary key,
  created_at timestamptz not null default now(),
  disabled_at timestamptz
);

create table config_drafts (
  id text primary key,
  base_rev text not null references config_revisions(id),
  version bigint not null default 1,
  files jsonb not null,
  diff_hash text not null,
  title text not null default '',
  created_by text not null references members(id),
  created_at timestamptz not null default now(),
  status text not null default 'open' check (status in ('open','applied','closed')),
  applied_rev text references config_revisions(id)
);

create table sessions (
  id text primary key,
  member_id text not null references members(id),
  kind text not null check (kind in ('browser','cli','host','claim')),
  claim_id text,
  token_hash text not null unique,
  device text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  expires_at timestamptz not null,
  revoked_at timestamptz
);

create table enrolment_tickets (
  id text primary key,
  token_hash text not null unique,
  purpose text not null check (purpose in ('setup','invite','host','cli-login','login')),
  member_id text references members(id),
  created_by text references members(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);

create table hosts (
  member_id text primary key references members(id),
  adverts jsonb not null default '{}',
  version text,
  last_seen_at timestamptz,
  draining_at timestamptz
);

create table channels (
  id text primary key,
  created_at timestamptz not null default now(),
  retired_at timestamptz
);

create table channel_slots (
  channel_id text not null references channels(id),
  slot int not null,
  claim_id text,
  retired bool not null default false,
  primary key (channel_id, slot)
);

create table lineages (
  root_id text primary key,
  config_rev text not null references config_revisions(id),
  process_id text not null,
  title text not null,
  owner_id text references members(id),
  prio smallint check (prio between 1 and 4),
  project_id text,
  task_id text,
  source jsonb,
  created_at timestamptz not null default now(),
  closed_at timestamptz
);

create table threads (
  id text primary key,
  channel_id text not null references channels(id),
  lineage_id text not null,
  parent_id text references threads(id),
  rework_of text references threads(id),
  title text not null,
  config_rev text not null references config_revisions(id),
  process_id text not null,
  run_key text,
  run_workspace text not null default '_none',
  state text not null check (state in ('blocked','ready','claimed','waiting','settled','failed','cancelled','migrated')),
  trust text not null default 'trusted' check (trust in ('trusted','untrusted')),
  priority int check (priority between 0 and 65535),
  prio smallint not null default 5,
  eff_prio int not null,
  lineage_created_at timestamptz not null,
  resume jsonb,
  resume_host_id text,
  affinity_until timestamptz,
  project_id text,
  task_id text,
  claim_id text,
  exit text,
  outcome text,
  summary text,
  fail_reason text,
  system_grant jsonb,
  version bigint not null default 0,
  author_kind text not null check (author_kind in ('member','system')),
  author_id text references members(id),
  via text,
  offer_lapses int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index threads_ready on threads (eff_prio, prio, lineage_created_at, created_at) where state = 'ready';
create index threads_channel on threads (channel_id, created_at desc);
create index threads_lineage on threads (lineage_id);
create index threads_parent on threads (parent_id);

create table thread_deps (
  thread_id text not null references threads(id),
  depends_on_id text not null references threads(id),
  mode text not null default 'hard' check (mode in ('hard','soft')),
  primary key (thread_id, depends_on_id)
);
create index thread_deps_target on thread_deps (depends_on_id);

create table thread_refs (
  thread_id text not null references threads(id),
  key text not null,
  value text not null,
  live bool not null default true,
  set_by text,
  created_at timestamptz not null default now(),
  primary key (thread_id, key)
);
create index thread_refs_lookup on thread_refs (key, value);

create table claims (
  id text primary key,
  thread_id text not null references threads(id),
  channel_id text not null references channels(id),
  member_id text not null references members(id),
  host_id text references members(id),
  script text,
  kind text not null check (kind in ('agent','script','human')),
  scope jsonb,
  status text not null check (status in ('offered','active','stale','ended')),
  offered_until timestamptz,
  slot int,
  lease_until timestamptz,
  t3_thread_id text,
  started_at timestamptz,
  last_heartbeat_at timestamptz,
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  end_reason text,
  usage jsonb,
  exit_code int,
  stderr_tail text
);
create unique index one_live_claim on claims (thread_id) where status <> 'ended';
create index claims_offered on claims (offered_until) where status = 'offered';
create index claims_host_live on claims (host_id) where status <> 'ended';
create index claims_member on claims (member_id, created_at desc);

create table messages (
  id text primary key,
  thread_id text not null references threads(id),
  author_kind text not null check (author_kind in ('member','contact','system')),
  author_id text references members(id),
  via text,
  claim_id text,
  trust text not null default 'trusted' check (trust in ('trusted','untrusted')),
  kind text not null default 'post' check (kind in ('root','post','exit','event')),
  body text not null,
  created_at timestamptz not null default now(),
  edited_at timestamptz,
  tsv tsvector generated always as (to_tsvector('simple', body)) stored
);
create index messages_thread on messages (thread_id, created_at);
create index messages_tsv on messages using gin (tsv);

create table message_edits (
  message_id text not null references messages(id),
  body text not null,
  edited_by text,
  edited_at timestamptz not null default now()
);

create table mentions (
  message_id text not null references messages(id),
  member_id text not null references members(id),
  primary key (message_id, member_id)
);

create table questions (
  id text primary key,
  thread_id text references threads(id),
  from_id text,
  blocking bool not null,
  to_kind text not null check (to_kind in ('member','role','system')),
  to_id text,
  body text not null default '',
  pattern text not null check (pattern in ('question','approval','review','wait','fyi')),
  options jsonb,
  default_exit text,
  default_hold bool not null default false,
  deadline timestamptz,
  deadline_step interval,
  urgency text,
  evidence jsonb,
  action jsonb,
  answer text,
  answered_by text,
  answered_at timestamptz,
  answered_via text,
  escalations smallint not null default 0,
  created_at timestamptz not null default now()
);
create index questions_open on questions (to_kind, to_id) where answered_at is null;

create table thread_reads (
  reader_id text not null,
  thread_id text not null references threads(id),
  last_message_id text,
  primary key (reader_id, thread_id)
);

create table follows (
  member_id text not null references members(id),
  thread_id text not null references threads(id),
  primary key (member_id, thread_id)
);

create table events (
  id bigserial primary key,
  xid xid8 not null default pg_current_xact_id(),
  created_at timestamptz not null default now(),
  kind text not null,
  kind_version smallint not null default 1,
  thread_id text,
  lineage_id text,
  channel_id text,
  from_state text,
  to_state text,
  exit text,
  actor_id text,
  via text,
  claim_id text,
  request_id text,
  payload jsonb
);
create index events_thread on events (thread_id, id);
create index events_xid on events (xid, id);

create table requests (
  member_id text not null,
  key text not null,
  request_id text not null,
  route text not null,
  body_hash text not null,
  status int not null,
  response jsonb,
  created_at timestamptz not null default now(),
  primary key (member_id, key)
);

create table kill_switches (
  id text primary key,
  scope_kind text not null check (scope_kind in ('installation','host','channel_tree')),
  scope_id text,
  mode text not null check (mode in ('drain','stop')),
  reason text not null,
  set_by text,
  created_at timestamptz not null default now(),
  lifted_by text,
  lifted_at timestamptz
);

create table schedule_fires (
  channel_id text not null,
  schedule_id text not null,
  fire_at timestamptz not null,
  thread_id text,
  primary key (channel_id, schedule_id, fire_at)
);

create table detector_firings (
  detector text not null,
  subject_id text not null,
  fired_at timestamptz not null default now(),
  thread_id text,
  primary key (detector, subject_id)
);

create table ops_overrides (
  id text primary key,
  scope_kind text not null,
  scope_id text not null,
  field text not null,
  value jsonb not null,
  set_by text,
  reason text,
  created_at timestamptz not null default now(),
  expires_at timestamptz
);
