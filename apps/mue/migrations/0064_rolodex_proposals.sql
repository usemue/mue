-- Rolodex, step 4 (ADR 0024): what an agent's run read about a person, or a teammate suggests, waiting for a person's yes.

-- One tag or one note proposed for a person. It writes nothing on them until someone accepts it.
create table email_contact_proposals (
  id text primary key,
  contact_id text not null references email_contacts(id) on delete cascade,
  -- The thread it was read on: only who can read that thread's channel now sees the proposal. Null: a person's suggestion
  -- for everyone who may use Rolodex. Never set null when a thread goes: the proposal would become everyone's to read.
  thread_id text references threads(id),
  tag text check (tag ~ '^[a-z0-9][a-z0-9-]*:.'),
  spelling text not null default '',
  note text check (note <> ''),
  -- `email`: a run, from its thread's mail (`claim_id`). `manual`: a person. Open to new values.
  source text not null,
  proposed_by text not null references members(id),
  claim_id text references claims(id),
  -- Several proposed together keep their order.
  proposed_at timestamptz not null default clock_timestamp(),
  -- Nothing to decide when it came: the person had the tag, or it had been taken off after the same thread put it on.
  -- The run that proposed it is not told.
  moot boolean not null default false,
  -- The decision, one ID for all it decided together. Open while there is none, or while it is undone (redo takes it up again).
  change_id text,
  decided_by text references members(id),
  decided_at timestamptz,
  accepted boolean,
  -- What accepting it wrote; null when the person had it already.
  tag_id text references email_contact_tags(id) on delete cascade,
  note_id text references email_contact_notes(id) on delete cascade,
  undone_by text references members(id),
  undone_at timestamptz,
  check ((tag is null) <> (note is null)),
  check ((change_id is null) = (decided_at is null) and (change_id is null) = (accepted is null) and (undone_at is null or change_id is not null))
);
create index email_contact_proposals_contact on email_contact_proposals (contact_id);
create index email_contact_proposals_change on email_contact_proposals (change_id) where change_id is not null;
-- What Needs me counts, on every change.
create index email_contact_proposals_open on email_contact_proposals (proposed_at) where not moot and (change_id is null or undone_at is not null);

-- Who proposed a tag or a note a person then accepted (`added_by`). The release before this one does not read it.
alter table email_contact_tags add column proposed_by text references members(id);
alter table email_contact_notes add column proposed_by text references members(id);
