# 0024 · Rolodex: the contact book as a place to find people

Status: accepted (Rolodex, all five steps; amends [ADR 0019](0019-email.md)'s contact book).

## Context

The contact book (ADR 0019, P2a) named addresses for the recipient picker: a name, an organisation, a role and a note,
in a list under People. It could not answer "who should we contact about SSO?". The design chosen from the proposals is
laser focused on finding people, with everything about a person on their own page. No pipeline, deal stages, boards or
companies table.

## Decision

**One book.** `email_contacts` grows; there is no second store. `/rolodex` lists people, `/rolodex/<id>` is one person, and
`mue contacts` (alias `mue rolodex`) does the same. People → Contacts is one line linking there. `mue email contacts
list|add|edit|remove` still work, on the same routes: an organisation is the company, a note the summary.

**Tags have a history.** A person carries `group:value` tags, the Docs library's form and its filters (`doc-tags.ts`,
unchanged). `email_contact_tags` has a row each time a tag is put on: who, when, from which source, on what evidence and
from which thread, and who took it off when. A tag is on the person while `undone_at` is null. A text array could not say
any of this, and it is needed: by an agent's proposals, its marks and Undo (below). `source` is open to new values; people's own is `manual`.

**The company is a tag.** There is no companies table. The first company and the first role are a person's line ("IT lead at
Hazel Lane School"); any other stays a tag, so nothing is said twice or left out. Changing the line gives the new tag the
old one's `place`.

**Slugs and names.** A value is kept as a slug ("Acme Corp" → `acme-corp`; letters of any script stay). It is shown as the
label the configuration gives it; else, for a company, the spelling last given to it by hand; else the slug in plain words.
What was typed is kept in `spelling` for every group.

**Notes are the team's.** `email_contact_notes` holds what someone wrote about a person, in Markdown, at most 4,000
characters. A note is read by everyone who may use the book, or, linked to a thread, by who can read that thread's channel
now; one from a channel not every member reads says so, with a lock and the channel's name. The link is set when the note is
written, and only to a thread its author may read; a link that is empty or misnamed is refused, not taken as none. Its author edits and deletes it; an administrator deletes any. Deleting
hides it and keeps who did it, so whoever deleted it, or an administrator, can put it back. A thread's notes are never
unlinked from it: that would show them to everyone.

**A person's page** has one order: who they are; Notes, with the box that adds one on top; Timeline; the documents that carry
their company's tag. Who else is at that company stands beside the notes, or below them on a narrow screen. A note being
written is kept in the browser with the thread it will be linked to, so it is never saved for more readers than meant.

**In an email thread.** A sender's name opens their card, over the conversation, which does not move; on a phone it is a sheet
from the bottom. It is their page's own parts (`rolodex-who.tsx`, `rolodex-notes.tsx`), so what one can do the other can: the
line, the summary, the tags, the last three notes and a box to add one. A note written there is always linked to that
thread, and is kept in the browser for that thread alone. A closed card is only hidden, so what was half typed is there when
it opens again. Under the thread's title, one line says who started it. Who may not use the book sees the names as plain text:
the thread says so itself (`email.can_rolodex`), so nobody is offered a card that would be refused.

**Initials** come from the name (`initials`, `src/domain/rolodex.ts`), else from the address, the same wherever a sender is
shown: "Marcus Lee" is ML. The name is the book's, with or without the right to open it: mail already shows it.

**The timeline is read, not stored.** It has a line for each thread they mailed on, with how many mails and who wrote last,
never what a mail says; and a line for what one member changed within ten minutes: tags put on or taken off, the summary,
adding them by hand. It comes from the mail and from the tags' history, so there is no log to keep in step. Notes are not in
it: they have their own place, above.

**People, All addresses, Ignored.** People are those someone tagged, summarised, wrote a note about or added by hand. Mail adds the rest,
which are under All addresses. Ignoring leaves someone out of both and of the recipient picker. Patterns in the
configuration ignore too, until a person takes the address back, which then holds whatever the patterns say. Deleting is an
administrator's, and takes the tags and the notes along.

**Finding.** Every word must be found: anywhere in a name, address or summary (marked there), anywhere in a note
you may read (told as a reason, by the line it is in), or at the start of a word of
a tag's value or label (told as a reason, three at most; on the person's line it is marked there instead, and told only when
the words name it by its slug alone). A filter takes a value's label too (`concern:Single sign-on`); a tag written as it is
kept is always itself. Most reasons first, then latest contact, and the page says so. The rules are one
pure module (`src/domain/rolodex.ts`): the server runs it for the CLI, the page as you type over the whole book it read.
Nothing stops at a row limit; the page draws 200 rows at a time and says how many there are.

**Who knows about whom.** Who may use the book is unchanged (ADR 0019): a member who may reply on a channel with an address,
or an administrator; never an untrusted claim. Within it, someone seen only in channels you cannot read is not there: not in
a list, count, search, suggestion or the names on a draft, and opening them is a 404. The thread's channel is read live, so a
moved thread changes who knows. Someone added by hand is visible to everyone who may use the book, and someone
with a note to whoever may read that note: a note you cannot read makes nobody known, counts for nothing and finds nothing. Adding an address that
is already there is refused, and says nothing more of a person hidden from you. Last contact, follow-ups and evidence count
only threads you may read. Why an address is suppressed stays an administrator's to know. One query (`book` in
`src/server/contacts.ts`) decides all of it.

**People write, agents propose.** Only a person in their own session writes everything here. A run reads and proposes; a
trusted run whose agent the configuration lists adds tags and notes itself (below), and nothing else.

**A proposal is not on the person.** `email_contact_proposals` holds one tag or one note a row, beside the book, until a person
decides. A run, trusted or not, proposes only from the thread its live claim is on, only for an address that wrote or was
written to there, in any group. It learns nothing from the answer: whether the person has the tag, was
ignored, or a proposal was turned down, it is told the same. A tag its thread proposed once is never asked again, whatever was
decided, and neither is a tag taken off that this thread had put on: another thread is other evidence. A note is known only by
its exact text: the same note is not asked again, one worded otherwise is. A thread's runs
propose at most 200 things. The secrets a run was given are scrubbed from its note, and refused in a tag.

**People suggest the same way** (2026-12-23: available to people and agents alike). The route is one; a person may leave
the thread out, for everyone who may use the book, and is told when the tag is there or already waits. What was turned
down may be suggested again.

**Who decides.** A proposal about a thread is seen by who may use the book and read that thread's channel now; one about no
thread, by who knows the person. Agents are never sent one: it is a stranger's text. Needs me has a card per person, counted
as one, and the first decision is everyone's. Accepting writes what is ticked as whoever accepts, as proposed or as they changed
it, with `proposed_by` beside `added_by`, and decides only the proposals it names: one that came meanwhile still waits. A tag
the person has is left as it is, and a proposed spelling never renames a company others carry; one the accepter types does,
as by hand. A note is shown fenced, as text,
until it is accepted.

**A decision can be undone** by anyone who may write and read what it was about, and redone. Undo takes off what it wrote,
nothing else, and its proposals wait again; redo puts back what that undo took off, a note with its later edits; a company
spelled anew since keeps that name. Decided
again since, the old one is over.

**A listed agent writes directly.** `contacts: agents:` names them; it is empty until an administrator merges a name. Such a
run puts a tag or a note on someone the agent already knows, from the thread its live claim holds, with one line of evidence
it cannot leave out. All of it is read again in the transaction that writes. **A run on a thread with outside mail only
proposes, listed or not:** the trust is the thread's, so no configuration opens it. It never edits, removes, ignores or adds
a person, and its spelling renames no company others carry. Its tag may be in any group, as a person's may, so a listed agent
can start a new tag group by itself.

**An agent's words are marked.** A tag, a role or company on the person's line, or a note an agent wrote carries a robot: who,
when, the evidence and the thread. No confidence score: nobody can check one. The value is the person's, and stays visible to
who knows them; the evidence and the link are only for who can read the thread.

**Undo is for everyone who may use the book**, on the tag, in the timeline and in What's new. What one run writes about one
person within ten minutes is one change (`change_id`), undone whole or one part at a time, and redone: redo
puts back what the last undo took off, so a tag taken off by hand before that stays off. Undo sticks: what
someone undid, took off or turned down is refused to every agent from the same thread, with who decided. Another thread is
other evidence.

**What's new** (⋯ on `/rolodex`, `mue contacts changes --by agents --since 14d`) lists what agents wrote in the last 14 days, a
row for each change, and what people accepted from agents, under who accepted. It is read from the same rows as the
timeline, with the same rule of who knows whom: a person or a note you cannot see is in no row and no count.

**Configuration.** `contacts:` beside `docs:` in `taxonomy/tags.yaml`:

```yaml
contacts:
  tags:
    - { group: company, label: Company }
    - { group: role, label: Role, labels: { it-lead: IT lead } }
    - { group: concern, label: Cares about, labels: { sso: SSO } }
  ignore: ["no-reply@*"]
  agents: [research]     # may write directly; nobody by default
```

A tag may be in any group, declared or not: `technical:yes` needs no configuration (since 2026-12-24; until then only
declared groups took new tags). A group's name is a slug too, of letters a to z, digits and dashes, at most 40
characters: "Tech Stack:Rust" is `tech-stack:rust`. The declared groups come first, in their order, with the names given
here; any other follows, A–Z, named by its slug in plain words. A declared group typed by its label is that group
("Cares about: SSO" is `concern:sso`), so no second one starts that reads the same. The groups offered while typing are
the declared ones and those on people the reader may see, never one used only on someone hidden from them; documents'
tags are suggested in these alone. Company and role are always there, since the line reads them. With no `tags:`, the
groups are Company, Role, Cares about (`concern`), Uses or wants (`feature`) and Stage. With no `ignore:`, nobody is
ignored by pattern.

## Consequences

- Migration `0059_rolodex.sql` turns organisation and role into tags, their wording kept in `spelling`; a note of
  one line and at most 280 characters becomes the summary. A longer note stays in its column. The live book had none of these on 2026-12-22.
- Migration `0061_rolodex_notes.sql` (step 2) makes a team note of each of those, as it was written and read as plain text.
  Nobody is its author, since the old book did not say, so only an administrator can delete it and nobody can reword it. Such a
  note makes nobody known: it is read by who knows the person without it, so someone seen only in a closed channel stays there.
  An organisation or role that no tag was made of goes into a note too.
- It keeps `note`, with its text, neither read nor written from here: step 1's release shows it, and may be put back. A later
  release drops it. It drops `organisation` and `role`, which step 1's release neither reads nor writes: that release runs on
  the migrated database, where it shows no team notes.
- A server from before Rolodex reads both columns, so going back that far now needs them put back first, filled from the tags
  ([Rolodex](../integrations.md#rolodex)). It shows no note that became a summary, and what it writes to those columns does not become a tag
  when a newer release is back.
- That server refuses a configuration with `contacts:`, also one a thread is only pinned to: the thread's page and its
  channel's list would answer 500. `mue-server admin drop-contacts`, from the newer server, takes the key out of every stored
  revision in place, so pins hold ([Rolodex](../integrations.md#rolodex)). A file it cannot rewrite is named, and nothing changes.
- Migration `0064_rolodex_proposals.sql` (step 4) only adds: the proposals, and `proposed_by` on tags and notes. Step 3's
  release runs on it and shows no proposals.
- Migration `0065_rolodex_agent_changes.sql` (step 5) only adds: `change_id` on tags and notes, `evidence` on notes. Step 4's
  release runs on it and shows what agents wrote as added by them, without the evidence of a note or an Undo of the whole.
- That release refuses a configuration with `contacts: agents:`. `mue-server admin drop-contact-agents` takes the key out of
  every stored revision, as `drop-contacts` does for the whole.
- "Outside mail" is the claimed thread's trust, as everywhere in Mue. A trusted run that opens an email thread with `mue show`
  is still a trusted run: list only agents whose prompt does not send them to read mail.
- An agent proposes nothing until its channel's prompt tells it to: that is Configuration, merged apart from the release.
- Picking a person never makes them known to a thread: the send gate still asks (ADR 0019).
