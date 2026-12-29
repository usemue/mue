-- The secret names offered with each claim (its pin's process.secrets at offer time), so uploads and
-- exits are redacted with what the claim was given rather than the thread's current pin. Null for
-- claims offered before this migration and for human claims: those fall back to the current pin.
alter table claims add column secrets text[];
