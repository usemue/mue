-- Email P2a (ADR 0019, amended): a follow-up on send, mail reopening a settled thread, and the contact book. What a
-- follow-up means lives on the email tables, never on `messages`: the thread itself only waits, through Mue's own
-- system wait (a `wait` question with a deadline).

-- The follow-up a draft carries (`follow_up`: 1d, 3d, 1w or an ISO date; proposed in the composer or by a chase), and,
-- once a person sends it, when it is due, who set it and where it stands:
--   pending  approved with a follow-up, not sent yet;   waiting  sent, the thread waits until `follow_up_at`;
--   due      no reply by then (in the sender's Needs me); replied  a correspondent's mail ended it;
--   cleared  a person stopped it;                        chased   a person chased it with a new draft.
alter table email_outbound
  add column follow_up text,
  add column follow_up_reply_ends boolean not null default true,
  add column follow_up_at timestamptz,
  add column follow_up_by text references members(id),
  add column follow_up_state text check (follow_up_state in ('pending','waiting','due','replied','cleared','chased')),
  add column follow_up_changed_at timestamptz,
  -- Who discarded a draft: the timeline's "Draft discarded by @…" line.
  add column discarded_by text references members(id);
create index email_outbound_follow_up on email_outbound (follow_up_at) where follow_up_state in ('pending','waiting');
create index email_outbound_follow_up_by on email_outbound (follow_up_by) where follow_up_state in ('waiting','due');

-- Mail matched to a settled thread reopens it (or says why it stayed settled) and tells the thread's owner once, until
-- they dismiss it. Loop and quarantined mail never get here: they are never posted.
alter table email_inbound
  add column reopened boolean not null default false,
  add column reopen_refused text,
  add column notice_to text references members(id),
  add column notice_dismissed_at timestamptz;
create index email_inbound_notice on email_inbound (notice_to) where notice_to is not null and notice_dismissed_at is null;

-- The contact book: one for the installation. A contact is never a member and never an author: it names an address
-- for the recipient picker. Which channels and threads mailed with it come from `email_messages` (filtered to what the
-- viewer reads), and whether it is suppressed from `email_suppressions`, never from copies here. Removing one keeps
-- every mail; a later mail with the address adds it back.
create table email_contacts (
  id text primary key,
  address text not null unique,
  name text not null default '',
  organisation text not null default '',
  role text not null default '',
  note text not null default '',
  source text not null check (source in ('hand','thread')),
  thread_id text references threads(id) on delete set null,
  added_by text references members(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
