-- Chat connectors (ADR 0016): posts waiting on a channel the platform asked to wait (`Later`, a rate limit). The
-- outbox cursor moves past them, so one waiting channel never holds back the others; each drain sends a channel's
-- held posts first, in the order they were written (`xid`, `event_id`: their event's place in the tail), and the
-- channel's later posts join the line behind them until it is empty. A held post sent is recorded in
-- `connector_messages` before its row goes, so it is never sent twice.
create table connector_held (
  connector text not null,
  message_id text not null,
  app text not null,
  channel text not null,
  xid xid8 not null,
  event_id bigint not null,
  primary key (connector, message_id)
);
create index connector_held_order on connector_held (connector, xid, event_id);
