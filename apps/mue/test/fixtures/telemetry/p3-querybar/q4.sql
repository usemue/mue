\set i random(1, 500000)
select i.id, i.type, i.culprit, i.status, i.events, e.event_id, e.release, r.sha, e.flags, e.frames_sym, e.payload->'breadcrumbs' as crumbs, e.payload->'exception' as ex
from telemetry.error_issues i
cross join lateral (select * from telemetry.error_events e where e.issue_id = i.id order by e.received_at desc limit 1) e
left join telemetry.releases r on r.project_id = i.project_id and r.version = e.release
where i.id = 'ei_' || :i;
