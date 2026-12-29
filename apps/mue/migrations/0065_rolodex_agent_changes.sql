-- Rolodex, step 5 (ADR 0024): what an agent the configuration names writes about a person itself.

-- Set on what an agent wrote directly, and on nothing else: one ID for what it wrote about one person at one time, by which
-- it is undone. What a person accepted from an agent is undone by its decision (`email_contact_proposals.change_id`).
alter table email_contact_tags add column change_id text;
alter table email_contact_notes add column change_id text,
  -- One line of why, as on a tag. Who can read it is who can read the note: those who can read its thread.
  add column evidence text;
create index email_contact_tags_change on email_contact_tags (change_id) where change_id is not null;
create index email_contact_notes_change on email_contact_notes (change_id) where change_id is not null;
-- The release before this one reads none of these: it shows such a tag or note as written by the agent, and takes it off by hand.
