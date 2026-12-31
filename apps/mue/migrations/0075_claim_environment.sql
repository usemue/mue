-- Environments (ADR 0029): which one a claim's step named, and what its machine said it was built from. Recorded and shown; no work is refused on a hash.

-- Null: the step named none, or ran on a cloud runner.
alter table claims add column environment text;
-- The environment's hash in the revision the claim's step is pinned to. Null: it has no valid definition there.
alter table claims add column environment_hash text;
-- The hash the wrapper's image was built from. Null: the machine only declares the environment (host mode).
alter table claims add column environment_running text;
