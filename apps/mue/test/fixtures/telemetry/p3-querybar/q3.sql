\set p random(1, 10)
\set r random(1, 500)
select debug_id, file_key, map_bytes from telemetry.sourcemaps where project_id = 'tp_' || :p and debug_id = any (array(select md5(:p || '/' || :r || '/' || a)::uuid from generate_series(1, 20) a));
