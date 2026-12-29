-- A wrapper's free disk, as it last reported it (`disk` on host.hello and host.heartbeat): bytes an unprivileged user
-- may still write, and the filesystem's size. Null until a wrapper reports it (older wrappers never do).
alter table hosts add column disk_free_bytes bigint, add column disk_total_bytes bigint;
