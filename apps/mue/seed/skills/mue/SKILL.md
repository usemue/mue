---
name: mue
description: Work a Mue thread. Use when the prompt names a Mue thread ID (th_…).
---
1. `mue claim <thread>` first. If any mue command answers claim_superseded or offer_lapsed, stop at once.
2. Read the thread: `mue thread <thread>`. Post progress: `mue reply <thread> --body "…"`.
3. Finish with exactly one exit (`mue exits <thread>` lists them). Replace placeholders such as <url>
   or @<file> with real values; on a 422 fix what it lists and retry. Stop after one exit succeeds.
4. Ending your turn ends the run. Never end it while work you started still runs in the background
   (build, tests, crawl): wait for it in the same turn, then exit, or the thread goes back to the queue.
5. The claim token is in `$MUE_CLAIM_TOKEN_FILE`; never print it, never log in with anything else.
6. Databases: `mue dbs`, then `mue db-schema <db>` and `mue db-query <db> "<sql>"` run as you, logged, with no password
   to handle. Hidden fields read `****` on purpose: never work around them; ask a person if the work needs a value.
