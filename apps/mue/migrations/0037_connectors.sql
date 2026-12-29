-- Chat connectors (ADR 0016): the in-process connector core. A connector is one chat platform's adapter, run inside
-- mue-server; `ops/connectors.yaml` names it and its apps. Only hashes of link codes are stored.

-- A connector's outbox position in the event tail (`cursor_*`), and what it last reported for admins (`status`).
create table connectors (
  name text primary key,
  cursor_xid xid8,
  cursor_id bigint,
  status jsonb
);

-- An outside user verified-linked to a member: only a linked user's messages are posted as that member and can direct
-- a lead or start an instance.
create table connector_identities (
  connector text not null,
  workspace text not null,
  external_user text not null,
  member_id text not null references members(id),
  name text,
  linked_at timestamptz not null default now(),
  primary key (connector, workspace, external_user)
);
create index connector_identities_member on connector_identities (member_id);

-- A link code: an outside user asks (through `app`); a member claims it signed in to Mue in a browser, which is given a
-- value only it holds (`verify_hash`, its hash: the browser has it as a cookie, never in a URL); that same browser signs
-- in to the platform, and the link is made only when the platform names the account the code names. Single use, 15
-- minutes to claim, 10 more to verify.
create table connector_link_codes (
  code_hash text primary key,
  created_at timestamptz not null default now(),
  connector text not null,
  app text not null,
  workspace text not null,
  external_user text not null,
  name text,
  expires_at timestamptz not null,
  claimed_by text references members(id),
  claimed_at timestamptz,
  verify_hash text unique,
  used_at timestamptz
);
create index connector_link_codes_user on connector_link_codes (connector, workspace, external_user);

-- An outside thread linked 1:1 to an instance of a kind (an ephemeral lead). `started_by`: the outside message that
-- started it, answered "started" again if it is sent again.
create table connector_threads (
  connector text not null,
  app text not null,
  workspace text not null,
  channel text not null,
  thread text not null,
  project_id text not null references projects(id),
  created_at timestamptz not null default now(),
  started_by text,
  primary key (connector, app, workspace, channel, thread)
);
create index connector_threads_project on connector_threads (project_id);
create index connector_threads_age on connector_threads (connector, created_at);

-- Every outside message taken in (per app) and every post sent out, so nothing is taken or posted twice. Kept 30 days.
-- An out row with `error` is a post the platform can never take (the adapter said so): recorded, and never sent again;
-- its `external_id` is `failed:<message_id>`.
create table connector_messages (
  connector text not null,
  app text not null,
  workspace text not null,
  channel text not null,
  external_id text not null,
  message_id text,
  direction text not null check (direction in ('in', 'out')),
  error text,
  created_at timestamptz not null default now(),
  primary key (connector, app, workspace, channel, external_id, direction)
);
create unique index connector_messages_out on connector_messages (connector, message_id) where direction = 'out';
create index connector_messages_age on connector_messages (created_at);

-- The outbox decides whether a lead post goes out from the project's lifecycle when the post was written (concluded or
-- retired then: not sent), read from these events.
create index events_project_lifecycle on events ((payload->>'project_id'), created_at)
  where kind in ('project.concluded', 'project.reopened', 'project.retired', 'project.restored');
