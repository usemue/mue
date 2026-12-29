-- Multi-page documents (Docs, slice 1): a page of a document folder (`docs/<slug>/<page>.md`, listed in its
-- `index.md`'s `pages:`) is indexed under that index.md (`document`), so the library lists the document once and a
-- search hit on a page names its document. `author` is the handle of the commit that last changed the file, and
-- `updated_at` is that commit's time from now on (it was the time the row was refreshed), and `last_rev` its revision:
-- commit times have one-second precision, so two edits in one second are ordered by revision.
alter table doc_index add column document text, add column author text, add column last_rev integer;
create index doc_index_document on doc_index (repo, document) where document is not null;
create index doc_index_doc_id on doc_index (repo, doc_id) where doc_id is not null;

-- Write receipts (I3): every write of the Docs workspace's write lane carries a client-made `write_id`, and the server
-- records what that write committed, inside the repo's writer queue, keyed by the writer. A client whose answer was
-- lost (a network error, a 5xx, a timeout) asks for the receipt (`docs.receipt`) instead of guessing, and a write sent
-- again with the same ID is never applied twice. Kept 7 days.
create table doc_writes (
  member_id text not null,
  write_id text not null,
  answer jsonb not null,
  created_at timestamptz not null default now(),
  primary key (member_id, write_id)
);
create index doc_writes_created on doc_writes (created_at);

-- Retired document IDs (ADR 0015): once no file under docs/ holds an ID (its document was
-- deleted), a write that gives a file that ID is refused; only Restore brings it back. A move in one commit (a rename,
-- a folder move, a conversion) never retires the ID, as some file holds it in every commit. Identity is then one chain
-- per ID, never a history the server has to guess at.
create table doc_ids_retired (
  repo text not null,
  doc_id text not null,
  path text not null,
  retired_rev integer,
  primary key (repo, doc_id)
);
