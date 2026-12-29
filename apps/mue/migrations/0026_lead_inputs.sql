-- What each lead wake was given (ADR 0009): the messages its prompt was built from (the root that
-- woke it, the members' posts and the feed digests it was handed) and the follow-ups its host acknowledged. A message is
-- seen by a lead when one of its finished wakes was given it; no timestamp boundary decides it, so a digest or post
-- that commits after an offer was built is never counted as seen by that offer.
create table lead_inputs (
  claim_id text not null references claims(id),
  message_id text not null references messages(id),
  primary key (claim_id, message_id)
);
create index lead_inputs_message on lead_inputs (message_id);

-- A digest's events, as it was rendered (IDs and enums only): a wake folds every digest it has not seen into one block.
create table lead_digests (
  message_id text primary key references messages(id),
  events jsonb not null
);

-- Wakes before this migration saw what their offer's timestamp and their follow-up cursor covered: keep that.
insert into lead_inputs (claim_id, message_id)
select w.id, m.id from claims w join messages m on m.thread_id = w.thread_id
  left join thread_reads r on r.reader_id = w.id and r.thread_id = w.thread_id
where w.kind = 'lead' and m.kind in ('root', 'post', 'digest') and (m.created_at <= w.created_at or m.id <= r.last_message_id)
on conflict do nothing;
