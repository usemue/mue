-- Create-only drafts: per path, what the draft expects to find there (`absent`: the path must not exist).
-- Checked when the draft is created and again at merge, against the active revision.
alter table config_drafts add column expect jsonb not null default '{}'::jsonb;
