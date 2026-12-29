-- Devin (ADR 0028): each of its sessions gets a key of its own, and a spending limit that Devin itself holds.

-- The hash of the key given to this session alone as a secret, in place of its runner's (`runner_keys`). Null: it has none.
alter table runner_sessions add column key_hash text;
create unique index runner_sessions_key on runner_sessions (key_hash) where key_hash is not null;
-- The most its vendor lets it spend in all, as it was started: it cannot be changed there. Null: no limit.
alter table runner_sessions add column vendor_limit bigint;
