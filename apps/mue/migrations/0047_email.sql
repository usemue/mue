-- Email (ADR 0019): mail to a channel's address arrives through SES (S3 + SNS) as untrusted contact text on a thread;
-- replies are drafts a person holding `send` sends. Five tables: receipts in, the Message-ID index threading reads,
-- drafts out (the only rows the transport reads), provider events, and suppressed addresses.

-- A sent mail's record on its thread: written by the send path only (email-send.ts), never by a member's post.
alter table messages drop constraint messages_kind_check;
alter table messages add constraint messages_kind_check check (kind in ('root','post','exit','event','digest','external'));

-- An inbound mail's `.eml` and attachments are stored by the server for nobody (ADR 0011's uploader is a member).
alter table files alter column uploader_id drop not null;

-- One delivered mail. SNS retries and the S3 backstop sweep both land on the unique provider message ID, so a delivery
-- is handled once. Rows that posted nothing are kept 30 days (E10); `posted` rows follow their thread. A quarantined
-- mail's bytes are kept 30 days too, copied to `quarantine_key` (the bucket's lifecycle expires them).
create table email_inbound (
  id text primary key,
  provider text not null,
  provider_message_id text not null,
  recipient text not null,
  channel_id text,
  s3_key text not null,
  size int,
  sha256 text,
  raw_file_id text references files(id),
  verdicts jsonb not null default '{}',
  from_addr text,
  subject text,
  disposition text not null check (disposition in ('posted','quarantined','rejected','loop')),
  reason text,
  not_participant boolean not null default false,
  quarantine_key text,
  thread_id text references threads(id),
  message_id text references messages(id),
  received_at timestamptz not null,
  staging_deleted_at timestamptz,
  created_at timestamptz not null default now(),
  unique (provider, provider_message_id)
);
create index email_inbound_staged on email_inbound (created_at) where staging_deleted_at is null;
create index email_inbound_thread on email_inbound (thread_id) where thread_id is not null;
create index email_inbound_prune on email_inbound (created_at) where disposition <> 'posted';

-- Every mail Mue took or sent, by its Message-ID (as received: replies quote it byte for byte; matched case-insensitively),
-- within one channel address: threading reads only here (E6), and a header match never crosses addresses. A sender
-- flagged `not_participant` (a valid reply token, but never on the thread) is not a correspondent: never a default To,
-- never "known" to the send gate.
create table email_messages (
  address text not null,
  message_id_header text not null,
  direction text not null check (direction in ('in','out')),
  channel_id text not null,
  thread_id text not null references threads(id),
  message_id text references messages(id),
  from_addr text not null,
  to_addrs text[] not null default '{}',
  cc_addrs text[] not null default '{}',
  subject text not null default '',
  not_participant boolean not null default false,
  created_at timestamptz not null default now()
);
create index email_messages_lookup on email_messages (address, lower(message_id_header));
create index email_messages_thread on email_messages (thread_id);

-- Outbound mail. Every change is a compare-and-set on `state`; the transport drains `approved` rows only and reads
-- nothing else of the thread (the wall, E5). `approved → sending` commits before the provider call, `sending → sent`
-- after: a row stuck in `sending` fails as unknown and is never sent again.
create table email_outbound (
  id text primary key,
  thread_id text not null references threads(id),
  address text not null,
  state text not null default 'draft' check (state in ('draft','send_requested','approved','sending','sent','failed','discarded')),
  to_addrs text[] not null default '{}',
  cc_addrs text[] not null default '{}',
  bcc_addrs text[] not null default '{}',
  subject text not null default '',
  body text not null default '',
  file_ids text[] not null default '{}',
  in_reply_to text,
  refs text[] not null default '{}',
  revision int not null default 1,
  drafted_by text not null references members(id),
  drafted_claim text,
  -- An untrusted run (a claim on an untrusted thread) wrote or changed it: shown on the draft, to the person sending.
  drafted_untrusted boolean not null default false,
  requested_by text references members(id),
  requested_of text references members(id),
  approved_by text references members(id),
  -- Filled in when a person sends it: what the transport composes from, so it never reads the thread.
  from_header text,
  reply_to text,
  message_id_header text,
  -- The thread's trust when a person approved it: the sent mail's `external` record carries it (an untrusted thread's
  -- reply quotes what the mail said, so it is fenced like the mail).
  trust text check (trust in ('trusted','untrusted')),
  provider_message_id text,
  external_message_id text references messages(id),
  attempts int not null default 0,
  next_attempt_at timestamptz,
  error text,
  -- When the thread was told this row failed (a system event and `email.failed`, once).
  failure_noticed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  sending_at timestamptz,
  sent_at timestamptz
);
create index email_outbound_thread on email_outbound (thread_id, created_at);
create index email_outbound_drain on email_outbound (next_attempt_at) where state = 'approved';
create index email_outbound_sending on email_outbound (sending_at) where state = 'sending';
create index email_outbound_failed on email_outbound (id) where state = 'failed' and failure_noticed_at is null;
create unique index email_outbound_provider on email_outbound (provider_message_id) where provider_message_id is not null;

-- SES delivery, bounce, complaint and reject notifications (configuration set → SNS), once each by SNS message ID.
create table email_events (
  id text primary key,
  sns_message_id text not null unique,
  kind text not null,
  bounce_type text,
  recipients text[] not null default '{}',
  provider_message_id text,
  draft_id text references email_outbound(id),
  thread_id text references threads(id),
  payload jsonb not null,
  created_at timestamptz not null default now()
);
create index email_events_draft on email_events (draft_id);

-- Addresses Mue never mails again (E10: kept until an admin removes one): a hard bounce or a complaint, or an admin.
create table email_suppressions (
  address text primary key,
  reason text not null check (reason in ('hard_bounce','complaint','manual')),
  event_id text references email_events(id),
  created_by text references members(id),
  created_at timestamptz not null default now()
);

-- `mue email status`: when each SNS topic's subscription was confirmed (Mue confirms them itself, E2).
create index events_email_subscription on events ((payload->>'topic'), created_at) where kind = 'email.subscription_confirmed';
