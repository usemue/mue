-- Where an ask's answer and a message's latest edit came from (ADR 0020, S1): the claim (or lead wake) and the chat
-- connector it was sent through, as a post records them in `messages.claim_id` and `messages.via`. In a `runs_on:
-- owner` channel the prompt judges an answer or an edited text by these, as it judges a post by its own.
alter table questions add column answered_claim text;
alter table questions add column answered_through text;
alter table messages add column edited_claim text;
alter table messages add column edited_via text;
-- Whether an ask went to the lineage's owner (`to: owner`, or `addressee`'s fallback to it): a hand-off moves only those
-- to the new owner (ADR 0020), never one addressed to a named member who happens to own the lineage. Asks opened before
-- this column stay with whoever they name, except the owner-role ones, which can only mean the owner.
alter table questions add column to_owner boolean not null default false;
update questions set to_owner = true where answered_at is null and to_kind = 'role' and to_id = 'owner';
