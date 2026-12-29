# P3 query bar (explore, 2026-12-10)

The reads P3 adds, run at scale against the planned schema before any ingest code (P2's lesson). `schema.sql` is the
explore stand-in for `0044_telemetry_p3.sql`; step 2 re-runs `q1.sql`–`q5.sql` (B18f) against the real migration with
`load.sql`'s generator. See ADR 0018, "P3".

    initdb -D pg -U postgres --auth=trust && pg_ctl -D pg -o "-p 55433 -k $PWD -c listen_addresses=''" start
    psql -h $PWD -p 55433 -U postgres -f schema.sql -f load.sql      # ~2 min, 1.8 GB
    pgbench -h $PWD -p 55433 -U postgres -n -c 1 -T 8 -f q1.sql -l postgres   # p50/p99 from pgbench_log.*

Explore (one machine, Postgres 18.6): Q1 issue's symbolicated frames p99 0.65 ms · Q2 v2+v1 lookup (200 hashes) 1.49 ms ·
Q3 debug-ID resolve (20 ids) 0.28 ms · Q4 diagnosis report 1.06 ms · Q5 upload cap check 0.15 ms.
