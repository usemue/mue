-- Inbound webhooks: secret material and verified deliveries.
create table channel_hooks (
  id text primary key,
  channel_id text not null references channels(id),
  url_secret_hash text not null unique,
  signing_secret text not null,
  created_by text not null references members(id),
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create table hook_deliveries (
  channel_id text not null,
  delivery_id text not null,
  raw text not null,
  headers jsonb not null,
  received_at timestamptz not null default now(),
  thread_id text,
  primary key (channel_id, delivery_id)
);

-- Manual dispatch: a ready thread in a dispatch: manual channel, staged for one agent's next offer.
alter table threads add column dispatch_to text;
