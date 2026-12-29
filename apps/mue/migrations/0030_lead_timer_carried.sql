-- The timer a lead's wake carries: the project's `wake_at` when the wake was offered. The timer stays set
-- until a wake that carried it finishes (`lead_idle`, `lead_fresh`); a wake that lapses or fails leaves it due.
alter table claims add column lead_timer_at timestamptz;
