-- Run summaries and transcripts: one row per claim, uploaded by its host.
-- Sensitive trees keep the summary only, never the raw transcript.
create table session_summaries (
  claim_id text primary key references claims(id),
  summary text not null default '',
  transcript text,
  sensitive bool not null default false,
  provider text,
  model text,
  t3_thread_id text,
  created_at timestamptz not null default now()
);
