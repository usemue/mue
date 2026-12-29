\set i random(1, 499800)
select id, grouping_version, fingerprint_hash from telemetry.error_issues where project_id = 'tp_' || (:i % 10 + 1) and fingerprint_hash = any (array(select md5('fp' || g) from generate_series(:i, :i + 199) g));
