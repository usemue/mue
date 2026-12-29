\set i random(1, 500000)
select e.event_id, e.received_at, e.release, e.frames_sym, e.payload->'exception' from telemetry.error_events e where e.issue_id = 'ei_' || :i order by e.received_at desc limit 1;
