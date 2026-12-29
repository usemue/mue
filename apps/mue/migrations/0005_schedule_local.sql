-- A schedule fires once per local wall-clock occurrence: the repeated hour of a DST fallback is one fire.
alter table schedule_fires add column local_key text;
create unique index schedule_fires_local on schedule_fires (channel_id, schedule_id, local_key);
