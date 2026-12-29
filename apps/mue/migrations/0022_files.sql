-- Files (ADR 0011): images and other files pasted into a thread. The bytes live in the file store
-- (a private folder, or a private S3 bucket), keyed by the row's ID and never by the uploaded name;
-- these rows are their metadata. A file is the uploader's alone until a message carries it, then
-- whoever can read that message's thread can read it. Files no message took are swept after a day.
-- An upload is bound to where it may be posted (`target`): a thread ID for a reply, a channel ID
-- for a new thread; a message elsewhere cannot carry it.
create table files (
  id text primary key,
  uploader_id text not null references members(id),
  target text not null,
  thread_id text references threads(id),
  message_id text references messages(id),
  name text not null,
  mime text not null,
  size int not null check (size > 0),
  sha256 text not null,
  created_at timestamptz not null default now(),
  check ((thread_id is null) = (message_id is null))
);
create index files_message on files (message_id) where message_id is not null;
create index files_thread on files (thread_id) where thread_id is not null;
create index files_unattached on files (created_at) where message_id is null;
create index files_pending on files (uploader_id) where message_id is null;
