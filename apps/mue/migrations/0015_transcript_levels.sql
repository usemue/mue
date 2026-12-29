-- Transcript levels (ADR 0006): what each run's upload kept. `maximum` stores T3's transcript items
-- as rows in `run_items` (scrubbed); `normal` keeps the text render in `transcript`; `none` the
-- summary only. Rows from before this read as normal when they have text, else none.
-- transcript_bytes: the size kept when stored (the text, or the items' type, tool_name, text columns,
-- `extra` and `source`, plus one per row).
-- Deleting items or nulling their columns later lowers what they add up to: readers say "trimmed".
alter table session_summaries
  add column transcript_level text check (transcript_level in ('maximum', 'normal', 'none')),
  add column transcript_bytes int;

-- One row per T3 turn item of a maximum transcript, at T3's position. A continuation of the same
-- T3 conversation stores only the items after the previous claim's last one. `input`, `output` and
-- `text` hold text (a structured value as its JSON); the item's other fields are in `extra`, and the
-- projection's own fields (visibility, sourceThreadId, sourceItemId) in `source`.
create table run_items (
  claim_id text not null references claims(id) on delete cascade,
  position int not null,
  type text not null,
  status text,
  started_at timestamptz,
  completed_at timestamptz,
  title text,
  tool_name text,
  exit_code int,
  input text,
  output text,
  text text,
  extra jsonb,
  source jsonb,
  primary key (claim_id, position)
);
