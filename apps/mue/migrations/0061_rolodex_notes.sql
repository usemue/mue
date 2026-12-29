-- Rolodex, step 2 (ADR 0024): what the team writes about a person.

-- A note is read by whoever may use Rolodex, or, linked to a thread, by whoever can read that thread's channel now.
create table email_contact_notes (
  id text primary key,
  contact_id text not null references email_contacts(id) on delete cascade,
  body text not null check (body <> ''),
  -- `manual`: written by hand. Open to new values.
  source text not null default 'manual',
  -- Null: from the contact book before Rolodex, which did not record who wrote it. Such a note makes nobody known: only who
  -- knows the person without it reads it, as before.
  added_by text references members(id),
  added_at timestamptz not null default now(),
  edited_at timestamptz,
  -- Never set null when a thread goes: the note would become everyone's to read.
  thread_id text references threads(id),
  -- Deleted, by whom: hidden, and kept so it can be put back.
  undone_by text references members(id),
  undone_at timestamptz
);
create index email_contact_notes_contact on email_contact_notes (contact_id);

-- The notes that did not fit a summary (0059) become team notes, as they were written. Above them, an organisation or role
-- no tag was made of: a server from before Rolodex, put back after 0059, still wrote those columns.
with kept as (
  select c.id, string_agg(g.label || ': ' || trim(g.text), E'\n' order by g.name) lines
  from email_contacts c, lateral (values ('company', 'Organisation', c.organisation), ('role', 'Role', c.role)) g(name, label, text)
  where trim(g.text) <> ''
    and not exists (select 1 from email_contact_tags t where t.contact_id = c.id and starts_with(t.tag, g.name || ':') and t.spelling = trim(g.text))
    and strpos(E'\n' || c.note || E'\n', E'\n' || g.label || ': ' || trim(g.text) || E'\n') = 0
  group by c.id
)
insert into email_contact_notes (id, contact_id, body, added_at)
select 'cn_' || replace(gen_random_uuid()::text, '-', ''), c.id, concat_ws(E'\n', k.lines, nullif(c.note, '')), c.updated_at
from email_contacts c left join kept k on k.id = c.id
where c.note ~ '\S' or k.lines is not null;

-- `note` stays, with its text: the release before this one reads it, and may be put back. This one does not. A later
-- migration drops it. That release reads neither of these two.
alter table email_contacts drop column organisation, drop column role;
