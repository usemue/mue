-- A thread's claims, newest first: `one_live_claim` covers only live ones, so its ended claims were read by a scan of the table.
create index claims_thread on claims (thread_id, created_at desc);
-- The newest messages of all threads (Needs me's activity reads 30), in that query's order.
create index messages_recent on messages (created_at desc, id desc);
