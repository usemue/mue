-- A lead's own timer: `mue lead-wake <project> --in 2h` wakes the lead at `wake_at`, in the same
-- conversation, with its note. One per project; a new one replaces it, and a wake that carried it and finished spends it.
alter table projects add column wake_at timestamptz;
alter table projects add column wake_note text;
alter table projects add column wake_by text;
