-- Findings (ADR 0018 "Findings"): an issue a person or an agent reports (`mue errors report`), kind `finding`, its
-- fingerprint `finding:<area>:<key>` kept as written. Only the check widens, so the release before this one still runs.
alter table telemetry.error_issues drop constraint error_issues_kind_check;
alter table telemetry.error_issues add constraint error_issues_kind_check check (kind in ('error', 'metric', 'finding'));
