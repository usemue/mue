-- Department lead channels (ADR 0009). A project's `lead_channel:` in `projects/<slug>/project.yaml`, as
-- written: its lead thread lives there instead of the installation's `leads:` channel, so a department runs its
-- projects' leads in a channel it controls. Null when the file names none. A `leads:` change moves only the lead
-- threads of projects where this is null; a path that no longer resolves leaves the thread where it is.
alter table projects add column lead_channel text;
