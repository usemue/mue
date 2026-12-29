\set p random(1, 10)
\set r random(1, 500)
select count(*), coalesce(sum(map_bytes), 0) from telemetry.sourcemaps where project_id = 'tp_' || :p and release = 'v' || :r;
