-- Lead kinds, instances and conclude (ADR 0009, "Ownership and lifecycle are server-held"). A project is its row: the
-- owner (`owner_id`), whether it is a kind (`kind`), the kind it is an instance of (`kind_of`), when it was concluded
-- (`concluded_at`) and whether its project.yaml is gone (`retired`) are held here and changed only by verbs, never by
-- the file. `paused` follows from them, so no write can race it. `lead_prompt` is projected like the other lead
-- fields, so an instance's inherited settings are compared with the row, not with git history.
alter table projects add column kind boolean not null default false,
  add column kind_of text, add column concluded_at timestamptz,
  add column retired boolean not null default false, add column lead_prompt text;
-- On main, paused is set only by retiring a project (its project.yaml deleted).
update projects set retired = paused;
alter table projects drop column paused;
alter table projects add column paused boolean generated always as (retired or concluded_at is not null) stored;
create index projects_kind_of on projects (repo, kind_of) where kind_of is not null;
