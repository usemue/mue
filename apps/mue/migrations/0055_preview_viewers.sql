-- Who has a preview open (ADR 0022, step 2). A row is a ticket until the preview's own origin redeems it, then that
-- browser's session there. Only hashes are stored. It ends with the Mue session that asked for it.
alter table previews add column shared boolean not null default false;
create table preview_viewers (
  ticket_hash text primary key,
  token_hash text unique,
  preview_id text not null references previews(id) on delete cascade,
  session_id text not null references sessions(id) on delete cascade,
  expires_at timestamptz not null
);
create index preview_viewers_preview on preview_viewers (preview_id);
