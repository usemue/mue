-- The lead lane (ADR 0009). A project's agent lead is woken by a `lead` claim on its lead thread whenever
-- there is something new it may read. A lead claim takes no capacity, channel slot or checkout, and leaves the
-- thread in state `lead`. It ends `lead_idle` (the run went idle; the conversation parks), `lead_fresh` (the lead's
-- `too_long` exit; the next wake starts fresh from projects/<slug>/lead.md) or `lead_revoked` (current policy no
-- longer admits it). End reasons are free text, so they need no constraint.
alter table claims drop constraint claims_kind_check;
alter table claims add constraint claims_kind_check check (kind in ('agent','script','human','lead'));

-- What a lead's wake was built under (I4b): the agent, whether it is an owner or admin agent, the channel and its
-- restriction, and the authors of every input it was given (its prompt, the continuation, follow-ups as they are
-- delivered, and for a continuation the previous wake's). A later wake continues the conversation only while this
-- still holds, and a live wake ends when it stops holding.
alter table claims add column lead_trust jsonb;
