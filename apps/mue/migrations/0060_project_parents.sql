-- Several parents (ADR 0025): `parent:` in project.yaml is one slug or a list, stored as one ordered list. The single
-- column goes, so the two can never disagree; an existing parent becomes a list of one. An older server cannot run
-- after this: README, "Several parents", has the way back. That puts parent_slug back beside parent_slugs, so this may
-- run a second time: it keeps the list of every project whose first parent did not change in between.
alter table projects add column if not exists parent_slugs text[] not null default '{}';
update projects set parent_slugs = case when parent_slug is null then '{}' else array[parent_slug] end
where parent_slug is distinct from parent_slugs[1];
alter table projects drop column parent_slug;
