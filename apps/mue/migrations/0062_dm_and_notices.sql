-- Slack DM assistants and system notices (ADR 0026).
--
-- A direct message to a `dm` kind app goes to the sender's own instance. The whole DM is one conversation, so its links
-- are told apart by the message that started each instance (`thread`). `dm_user` marks them and says whose DM it is
-- (the outside user): the lead's posts go to the DM's top level, and only while that account is linked to the
-- instance's owner. The DM's newest link, live or not, is the one it talks to; the older ones are kept.
alter table connector_threads add column dm_user text;

-- `notice`: Mue's own words in a lead thread, relayed by the chat connectors. It wakes no lead and no wake shows it.
alter table messages drop constraint messages_kind_check;
alter table messages add constraint messages_kind_check check (kind in ('root','post','exit','event','digest','external','notice'));
