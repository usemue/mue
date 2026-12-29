# 0018 Telemetry: errors through a Worker-first gate into a telemetry schema

Status: proposed (prototype P1 of the `telemetry` series).

## Context

Mue builds apps, and Mue itself is one. Production errors from those apps (browser, backend, CLI, several languages)
should land in Mue as work, without flooding threads or burning agent quota when something crash-loops, without leaking
the Mue server's URL or secrets into bundles, and without touching Sentry's FSL-licensed server or Bugsink's PolyForm
code (clean room, A12). The architecture was settled first (S1–S5, 2026-12-09): a Worker-compatible-first gate, a signed
private ingest, a `telemetry` schema with its own pool and daily partitions, scrubbing on the client and at the gate,
dual-forwarding to real Sentry only after scrubbing and never for Canadian-residency projects, and `release` +
`environment` on every event with SHA-based regressions.

## Decision

- **Three layers, one event shape.** SDKs → `mue-gate` (`src/gate/gate.ts`, one `fetch` handler, Web APIs only; a Bun
  binary `mue-gate` and a Worker entry) → Mue's private `POST /v1/telemetry/ingest` → the `telemetry` schema. The
  error wire (Sentry envelopes; P1's lean JSON arm B went in P4) normalises at the gate to one `TelemetryEvent` (a
  subset of the Sentry event schema), so Mue's ingest is wire-agnostic. Formats in `docs/telemetry-wire.md`.
- **Secrets stay in the gate's environment.** A bundle holds only a DSN: the project's public key and the gate's host.
  The gate holds the Mue URL, its Standard Webhooks signing secret (`whsec_`) and any dual-forward DSNs. Mue refuses
  anything not signed by a registered, unrevoked gate; a replayed `webhook-id` gets the stored answer.
- **Mue is the authority; the gate holds caches.** Key configuration (30 s, ETag), token buckets and drop counters live
  per gate process or Worker isolate and are approximate. Every ingest answer carries per-project directives
  (`retry_after` per category, per key and as a project-wide ceiling; `fingerprints` at their store cap) that
  every gate caches and applies, which makes Mue's caps global. A key's errors are refused alone: a leaked browser key
  flooding never silences the project's server key's errors. Analytics past `analytics.events_per_minute` are refused
  for the whole project (P4 C3).
- **Storage.** Schema `telemetry` in the main database, its own pool (`ctx.tsql`: 4 connections, plus 1 for
  the P2 telemetry leader's lease, the work pool's timeouts; ingest works on at most 4 batches at once either way), `error_events` range-partitioned daily on `received_at` with no default partition (an event with no
  partition is counted, not stored), an hourly sweep that creates partitions a week ahead and drops those past
  retention. `mue-server admin backup` keeps issue rows and skips event data, issue users and ingest batches.
- **Issues and the outbox.** Events group by grouping v1 (client fingerprint, else in-app frames without line numbers,
  else type + normalised value, else the normalised message). Ingest writes `new` and `regressed` transitions
  unemitted, in its own transaction on the telemetry pool; the emitter (one leader, the work pool) turns each into
  exactly one thread in the project's issues channel, `trust: untrusted`, event text only inside the untrusted fence.
  A per-project hourly cap holds further issues and lists them in one digest thread. Agents change issue state only
  with `mue errors resolve|expect|ignore|reopen`, which never wake anyone.
- **Regressions by commit ancestry, decided in the caller's checkout.** The server never clones app repositories.
  `mue telemetry release` and `mue errors resolve --in <sha>` run `git merge-base --is-ancestor` locally and send the
  server which releases contain which fixes (`release_fixes`); an event from a release containing the fix reopens the
  issue as regressed, one from a release without it does not, one from an unregistered release never does.
- **Policy is configuration.** `telemetry/<slug>.yaml` (admins) names the issues channel, which transitions emit,
  thresholds, caps, retention, extra scrub rules, residency and forwarding. No file, no emission. A bug lead is an ADR
  0009 project lead on that channel; the server holds no bug-lead logic.
- **Scrubbing twice.** One scrubber module (`src/telemetry/scrub.ts`) runs in Mue's SDKs, in third-party SDKs through
  `mueScrub` (JS) and `mue_scrub.py`, and always at the gate (no production switch). Mue does not scrub a third time.
- **Self-instrumentation** is off unless `MUE_TELEMETRY_DSN` is set; the telemetry routes never report themselves.

## Hardening (council round 1 on P1)

- **A gate is scoped to its projects** (`telemetry.gates.project_ids`; `--all-projects` is an explicit choice) and
  every event's public key must be a live key of its project. A gate secret is no longer a key to the installation.
- **Nothing a client names becomes a row or a byte past the caps.** Drop rows take their category and reason from
  fixed lists (else `other`), at most 500 per report, inside the batch's 1 MB.
- **One bad string never fails a batch.** The normaliser removes NUL, replaces lone surrogates and never cuts a pair;
  Mue normalises again at ingest and refuses an event it cannot read on its own, never the batch for it.
- **Users are pseudonymised at the gate, before scrubbing** (HMAC under a per-project salt): stored hashes are
  pseudonymous, not anonymous. A field the client's scrubber already replaced (`[Filtered]`) is skipped, so the next
  one (email, then IP) counts the user; `{{auto}}` behind a proxy on the gate's machine is the proxy's last
  `X-Forwarded-For` hop, as Mue's own `clientOf` reads it.
- **Ingest takes a batch by issue**: one upsert per issue with `events + n`, set-based users, hourly row and stored
  events. Measured with 8 gates on one crash-loop fingerprint (`scripts/telemetry-hotrow.ts`), per-event upserts kept
  most telemetry connections waiting on the issue row's lock.
- **Operators see the gate and the emitter.** `mue telemetry gates` shows each gate's projects, last request, version
  and last error (written only by a request whose signature verified: a stranger naming a gate never does);
  `telemetry key-new` and `project-new` name the live gates that will serve the key, or warn that none will.
- **Digests coalesce**: one message per project per 10 minutes at most, listing at most 50 issue IDs.
- **Retention per project**: partitions go at the longest `retention_days` (1 to 3650, checked when the policy is
  read); a shorter project's events and user hashes are deleted past its own, in bounded batches (user hashes found by
  an index on `at`).

## Hardening (council round 2 on P1)

- **A failing Mue is never sent more.** The gate answers a `5xx` like a network failure: one retry with the same
  `webhook-id` (after `Retry-After`, at most 5 s), then the batch counts `upstream_failed`. Splitting a failed batch
  (round 1) made up to 2n − 1 posts for n events just when Mue was short of locks or connections.
- **No per-address lockout on the gate routes.** It refused a valid gate when another client at the same address
  failed (an old gate after rotation, a skewed neighbour, shared Worker egress). The cheap checks before the body are
  the defence: headers, timestamp window, length, a gate registered in memory. While the gates cannot be read Mue
  answers `503` (`Retry-After: 1`) from one failed lookup a second, never `unknown_gate` for a real gate.
- **The emitter never gives up on a transient failure.** A database, pool, network or lock-timeout failure (SQLSTATE
  classes 08, 40, 53, 57, 58, 55P03, or a broken connection) waits 5 s, 30 s, then every 5 min; a pool blip
  or a restart no longer loses an issue's thread. Any other failure (rendering, data) is tried 5 times, then skipped.
  `mue telemetry drops` lists both: the given-up rows first, then the rows backing off (with their next attempt), and
  says "(first 50 shown)" past 50. A digest thread someone closed takes no more messages.
- **Client-reported counts are clamped, never refused**: an item at the gate to 1e6, a drop row at Mue to 1e9, so the
  real drops merged into a row are kept.

## P2: analytics, flags, metrics and feedback (prototype P2, plan `telemetry-p2`)

- **One ingest, wire-agnostic.** A signed batch also carries `analytics`, `feedback` and `metrics` lists; PostHog
  capture v0/v1 at the gate (arm A; arm B, `@mue/telemetry` JSON on `/v1/a`, went in P4) produces the normalised
  `AnalyticsEvent`. Mue cleans every item again, and every refusal is a drop row, so sent − stored = Σ drops on every
  path (H-P2-3). A `413` past a cap (1000 events, 1 MB) is counted on every path each time it is answered, and a
  resend counts again: an over-count, never a hole. (P3 step 0: v0 left them uncounted for @posthog/core's halving
  v0 sender; the probe, `scripts/telemetry-v0-probe.ts`, found no sender of today's that halves: a raw sender and
  posthog-python, on v1, never resend, and posthog-js resends a `> 1 MB` body unchanged.) Identifiers (`distinct_hash`, feedback `contact_hash`) are HMACs under the project's salt, derived at
  the gate before scrubbing; the raw ids are never stored.
- **Analytics ingest is insert-only (H-P2-1, measured).** Set-based rollup upserts per batch kept 2.6 telemetry backends
  waiting on a hot event name's row (`scripts/telemetry-hotrow.ts --analytics`, pass < 1). Ingest inserts raw rows only;
  the leader adds the rows received since its watermark (`analytics_rollup.rolled_to`) to `analytics_hourly`,
  `analytics_actors_daily` and `analytics_actors_first` every minute, in transactions of at most 5 minutes of
  `received_at`, moving the watermark in the same transaction (no row counted twice) and never past a still-running
  ingest transaction (a late commit is counted next run). Lock waits then averaged 0.3. (P3 step 0: the leader's lease
  connection, the pool's fifth, let a fifth ingest transaction at once onto the hot project and key rows, and lock
  waits rose to 1.2; ingest works on at most 4 batches at once again, their reads and transaction together, whatever
  the pool holds: 0.1.)
- **DAU reads counts, not actors (P3 step 0).** Counting a day's `analytics_actors_daily` rows took 3.3 s at 200k actors
  × 30 days (B12c's bar: 500 ms). The statement of the rollup that inserts an actor's day row adds 1 to that day's count
  in `analytics_dau` (project, day, environment), under the environment of the actor's first event that day in the
  rollup's order; only a row it inserted counts, so each actor counts once a day whichever runs bring it, and the sum
  over environments is exactly the day's distinct actors (B12c checks it against the raw `count(distinct)`). `analytics
  dau` sums those; WAU counts distinct actors over `analytics_actors_daily`, on its own route since P4 (C7). The counts
  hold no actor: kept two years like `analytics_hourly`, and in backups. Rollups lag by about a minute and are keyed by
  `received_at`. (Fix round 1: the first version recomputed the last two hours every minute, which passed the telemetry
  pool's 5 s statement timeout at 20k events a minute.)
- **Leader jobs are visible, and apart from the work sweeper.** The minute jobs (rollups, self metrics, alerts,
  escalations, feedback links, guards) run on their own leader lock (`mue:telemetry-leader`, a session advisory lock on
  a reserved telemetry-pool connection, the pool's fifth) in their own loop, never inside the work sweeper's
  `mue:sweeper`, so a slow telemetry database never holds up offer lapses or lease expiry (S1). The lock only keeps two
  runs from overlapping, and every node's loop ticks each minute, so the leader runs once a minute across nodes by a
  run stamp taken under the lock (`leader_jobs` row `leader run`: no run within 55 s of the last one's start, on any
  node). Statement digests are deltas against the snapshot stored in `db_statements` (P4 C4; until then each process
  kept its own snapshot and the stamp named its `writer`). A run that throws counts on the stamp's row
  (`failures`, `last_error`), which keeps its start time. (Fix round 3 of the P2 council: each node ran the minute's
  jobs, so digests, alert firing minutes and the expected-rate counts were N× with N nodes. Fix round 4: a 90 s
  snapshot age stood in for "another node led", so every run of a catch-up longer than about 30 s re-baselined and
  wrote no digests.) The hourly `telemetrySweep` still
  runs inside `mue:sweeper` (for revise, P2-20). Each job runs its heavy statements in
  transactions with `statement_timeout` 60 s (`set local`; the pools keep 5 s, and `lock_timeout`); the rollup stops
  taking 5-minute chunks after about 30 s of a run (the rest is next minute's). Every run is recorded in
  `telemetry.leader_jobs`: `last_ok_at`, consecutive `failures`, the last error; a job with no success for 5 minutes
  is `overdue`. `mue telemetry drops` (and its page) shows them to admins, overdue first, as `STALE`.
- **Analytics past the budget are refused (P4 C3; P2's `sample` producer is gone).** Past
  `analytics.events_per_minute` across gates Mue answers the project's `retry_after.analytics` for the rest of the
  minute; gates refuse and count each event (`directive`). Errors are never sampled.
- **Flags are answered at the edge.** Definitions ride the gate config (30 s cache, fail-static on Mue outages); the
  hash is PostHog's, ported from posthog-node (MIT) with 0 mismatches against its local evaluation. A `flags_secret`
  key reads local-evaluation definitions only and is refused on every capture route. Every change appends a
  `feature_flag_changes` row.
- **Alerts are issues.** A metric regression is an issue of kind `metric` (fingerprint `metric:<kind>:<name>`) through
  P1's state machine and outbox: `new` or `regressed` only on ok → firing, resolved quietly after 15 quiet minutes.
  Escalating issues, the expected-rate reopen and the canary guard (`guard`: a proposed rollback, once per flag
  version, flag → transition → issue in one transaction) are transitions too: one engine message on an open thread,
  else one thread. The guard counts only the gate's flag evaluation (`flags_stamped` events; a client's claim about a
  defined flag is removed at the gate), from at least 3 distinct users. A client cannot set a flag value on an event;
  it can choose the user (the bucket is the public `sha1("<key>.<id>")`, so ids the flag is on for are found offline),
  so the guard only proposes a rollback: it never writes the flag. Its message names the command a person or agent
  confirms it with: `mue flags set <key> --project <slug>` with `--off` for a canary base and `--env <env>:off` for
  each canary override (the other overrides restated, as `--env` replaces them: as they are, or, when `--off` turns a
  canary base off, with the state they serve now, so one inheriting `enabled` stays on), or a lower rollout. It counts
  only events and issues since the flag's last change (`updated_at`), so a confirm with no new errors is not proposed
  again; any change moves it, a description edit too, which re-arms the window deliberately (P2-18). The proposal is
  written only for the version it counted (a change between the count and the write leaves it to the next minute). (Fix round 3:
  a bare `--off` left an override's canary serving, and errors from before a change proposed again. Fix round 4: the
  restated overrides of a canary base's rollback went off with it.) (Fix round 2 of the P2 council:
  the guard first rolled the flag to 0 itself, which a public-key holder could trigger with three chosen ids.)
- **Mue measures itself in process.** Route RED by Hono route template, vitals, pool counts and `pg_stat_statements`
  deltas (computed in SQL, P4 C4) go straight to the telemetry pool for Mue's own project (no gate hop); a failed flush is a `mue` drop, never a
  retry loop. `MUE_METRICS=0` turns the middleware off. Without `pg_stat_statements` the digests are reported
  unavailable once and looked for again each minute, so creating the extension later needs no restart.
- **Feedback (S6) is headless.** `captureFeedback`, `lastEventId` and `onErrorCaptured` touch no DOM; the gate takes
  Sentry `feedback` and legacy `user_report` items; feedback is scrubbed like every payload and linked to its issue when
  its event is stored, before or after the feedback arrives.

## P3: source maps, symbolication at ingest, grouping v2 (prototype P3, plan `telemetry-p3`)

- **Symbolication happens at ingest, before the fingerprint and outside the transaction.** Grouping v2 needs original
  frames when the issue is chosen, and the thread is written from the stored event when the `new` transition is
  emitted. The pass reads the batch's maps in one query by Debug ID and one by name, fetches blobs from the
  `FileStore`, parses on a cache miss, maps the frames and scrubs every new string with the project's scrubber, at
  each cut and again whole (a source line can hold a secret), then P1/P2's transaction runs with its lock order unchanged: nothing waits on the
  network or the file store inside it. The raw payload is never rewritten; `error_events.frames_sym` and `sym_status`
  (`ok | partial | no_map | bad_source | budget | error`) sit beside it, and every status but `ok` is counted in
  `ingest_drops` (category `symbolicate`). `bad_source` (P4 step 0) is a map that resolved a frame to no source or to an
  impossible line or column (negative, or past 10 M); `no_map` is no stored map for it. A project that uploaded no maps looks nothing up and counts nothing.
- **Cold parses are budgeted, warm work is bounded, the cache is bounded.** Parsed maps live in a per-process LRU capped
  at 96 MB of estimated memory (6× the map text and 80 bytes per decoded segment, as measured on Bun, plus the line
  offsets, code braces and hidden parentheses symbolication adds, charged as they grow: a decoded map held 6–16× its text, and since step 4 below about 2×), keyed by (project, Debug
  ID). A Debug ID is the uploader's word, and `delete` then a new upload revives the row with other bytes under a new
  file key, so a warm map is used only when it was parsed from the row's file key (else it is parsed again). Past `sourcemaps.cold_parses_per_minute` (default 10 per project per process) an event's frames
  stay raw with `sym_status = budget`: a public-key holder can name old maps, and a cold parse blocks the event loop for
  tens of milliseconds. An upload whose estimate (parsed, plus the most symbolication can add) is over half the cache is
  refused `too_large`, so any two maps stay warm together (about 4.7 MB of map text for a Vite app at 96 MB, below the
  16 MB upload cap: Mue's own 4.7 MB web map estimates about 49.6 MB against the 50.3 MB limit, 98 %; bench B18
  prints it).
  A warm map's work is bounded too: one budget of 30 frames per event (innermost first, from the primary exception
  back to its causes; context lines for the first 10 in-app ones), and a function name is found once per (source, gap
  between two code braces): exact, so names never depend on which frame arrived first. The walk
  outward to that function stops after 20 unnamed blocks or 5000 code braces (and 50,000 characters), so a small map of
  nothing but braces cannot make every frame at a new position walk all of them. Limit: a frame inside 20 or more unnamed blocks, or further into its function,
  takes the map's name for the position, else the name the event sent. A block's name is read backwards from its `{`,
  over at most 400 characters, each step one pass with no regex that backtracks: return type, parameters, type
  parameters, then the name right there, so a comment or an earlier property never gives it. A header it cannot read
  (longer than 400 characters, or a return type that ends in `)`) has no name: none is better than a wrong one, which
  the issue states as fact and the grouping hash holds. Braces and parentheses in strings, templates, regexes and
  comments are not code; one pass over the source finds them. It is no parser, so it guesses in two places, and a
  wrong guess can give a frame below it an outer or earlier function's name. A `/` opens a regex by the code before it
  (an operator, an opening bracket, a comma or a word like `return`), never after `)`, `}` or `>`: so not in
  `if (a) /x/.test(b)`. JSX text is read as code: a quote in it hides the braces up to the next one or the end of the
  line, a backtick up to the next backtick, `//` the rest of the line. Checked through `symbolicate` against the
  TypeScript parser inside every function body of Mue's `src` and `test`: no wrong name. Of a run of
  segments at one generated column a lookup takes the first or the last, by one halving search however long the run is.
  A frame's URL path gives at
  most 8 names to look up, the shortest suffixes, however many parts it has; the path rules read a path once, line
  breaks included. These run for any project, with maps or without, on text the public key alone can send. What is left is spread out:
  symbolication lets the server's other work run between two events once it has held the event loop for 20 ms. Limit:
  that bounds each pause, not the total: 100 events whose context windows are all long lines still cost 1.5 to 3 s of
  CPU. Context lines are bounded before
  they are cleaned, so a long source line costs what its 300 kept characters cost (a line whose bound is mostly NULs is
  `[Filtered]`: cleaning it whole would cost the whole line, and cutting the bound could keep a secret's start the cut
  splits). Private keys are taken out of a frame's window of context
  lines before any line is cut, from the BEGIN and END markers of the raw source: a cut line can lose its marker. A key
  that starts before the window or ends after it is filtered to the window's edge. Limit: a window wholly inside a key
  (no marker in its lines) shows the key's body lines, unless another rule takes them. At most 1000 markers are read
  per source: a source with more has every context line `[Filtered]`, plain ones too, so a small map full of markers
  cannot make each frame walk them. A line is put together only as far as its bound. The first window of a source still
  reads the whole source once. After the cut a project's
  `scrub.patterns` read the window as one text, each match's line breaks kept after its `[Filtered]`, and every other
  rule reads each line by itself. So those patterns run with the `m` flag: `^` and `$` mean one line. Limit: a pattern
  that spans lines sees only what the cut kept of a long line. A map's `sources[i]` and `names[i]` are at most 1024 characters each (`bad_map`), since every frame runs the
  path rules over its source name; `sourceRoot` is ignored at parse and capped at upload. Parsing reads only the v3 fields
  `mappings`, `sources`, `names` and `sourcesContent`. At most 100 distinct lookups per project per
  batch (the rest `budget`; one project's names never spend another's) and 20 stored rows per (project, name), newest
  first; blob reads hold a batch at most 3 s **all together** (one deadline per batch, set at its first read; every map
  still unread then is `error`, P4 step 0, P3-62), so a store that never answers costs the gate's 10 s request at
  most 3 s of it, however many maps the batch names. Every map-derived string is cut as Postgres keeps
  text (`safeText`), so one map can never fail the batch's transaction for other projects.
- **Uploads come only through Mue's authenticated route** (`telemetry.sourcemaps_upload`), with the authority of
  `telemetry release`: installation admins and those who may post in the issues channel, never an untrusted thread's
  claim, a gate or a public key. No new key kind. One gzip JSON artifact a request, 8 MB on the wire, 16 MB inflated;
  200 artifacts and 100 MB of maps per (project, release), 2 GB per project (`sourcemaps.max_total_bytes`: the blobs
  share the host's disk); 600 uploads per (project, minute) per node; every refusal is
  a named problem and an `ingest_drops` row (category `sourcemap`). The first upload of a Debug ID wins: identical bytes
  are `same`, other bytes `debug_id_conflict`. A `same` is a deploy of that map: its one row takes the upload's release
  (under that release's caps) and name (P4 C6: uploading again from the served directory's parent moves a bare name under
  its directory), and `uploaded_at` restarts the retention clock (P3-61), so deleting the old release or retention never
  takes a map in use; a lost blob is written again from the identical bytes (P3-53). A
  retired row whose Debug ID is uploaded again steps aside under a random ID, and the hourly job deletes its blob.
  The blob is written under a fresh `fl_` key before the row commits; a
  refused or failed row deletes it, and a crash in between leaves an orphan blob that no row names (bytes only). Map
  bytes never enter `files` and are never served back.
- **Frames resolve by `debug_meta`, else by the minified file's name, inside the event's own project.** Bun 1.3 and Vite
  8 write `//# debugId=` and the map's `debugId` but no runtime ID map, so `debug_meta` arrives only when a page sets
  `_debugIds` / `_sentryDebugIds`; otherwise the frame's URL path is matched against the uploaded names by the one name rule
  (P4 C6, below; at most 8 names are looked up, the shortest). Anything a client sends only proposes:
  the release metadata changes no frame, and the output is shown inside `fenceUntrusted` like every event field.
  What this costs an app (P3-65, P4 step 0; `project-new` and the upload command print it): a bare name
  (Bun's default `main.js`, hashed or not) resolves only when the file is served at the site's root, so a bundle served under a
  prefix (`/static/`) needs the upload run from the served directory's parent, so its names carry the directory, or a
  Debug ID at runtime. **Upload, then deploy without the `.map` files:** a runtime that finds a map beside the bundle
  (Bun's `// @bun` output) applies it itself, so Mue receives original paths with minified names, looks nothing up,
  shows no context, and the bug opens a second issue beside the browser-symbolicated one (the P3 mock's walkthrough).
- **Grouping v2: the innermost 5 in-app frames that are not minified,** `v2` in the hash input (a frame a partial
  symbolication left minified is skipped on its own). Runtime pseudo-frames (no module, and a file that is absent,
  `<anonymous>`, `[native code]`, `native` or `index N`: `Array.forEach` under a callback, V8's async
  `Promise.all (index 0)`) never count, so a project without maps
  falls back to type + value rather than grouping unrelated errors under the runtime's frame. Every event also gets its v1 hash over the raw frames, and one
  read per batch finds the events whose v1 hash names an existing v1 issue: they keep joining it, so no v1 issue
  splits. New issues are v2; `grouping.version: 1` keeps a project on v1. The gate cannot symbolicate, so it sends both
  hashes over the raw frames (v2 and v1); its per-group drop counts reach the v1 issue by the v1 one (in a v1-pinned
  project always, even in the batch that creates the issue). For a symbolicated
  minified event the v2 hint differs from Mue's hash and its gate-dropped count lands as `unmatched_hint` (counted, not
  lost).
- **Retention is a leader job.** Hourly on the telemetry leader (`leader_jobs` row `sourcemap retention`): artifacts
  neither used nor re-uploaded for `sourcemaps.retention_days` (default 90; the later of `last_used_at` and
  `uploaded_at`) are retired (`retired_at`: lookups and caps ignore them), their
  blobs deleted, then their rows; a blob that fails to delete keeps its row retired for the next hour. Each process
  stamps `last_used_at` for the maps its cache used, once a minute, off the ingest path. `sourcemaps delete` retires a
  release's maps the same way. `sourcemaps` rows are backed up; blobs follow the `FileStore`'s own backup.
- **The thread an agent reads** (`eventText`, the emitter and `mue errors show`) shows symbolicated frames with 5 + 1 + 5
  context lines for the innermost 10 in-app frames, the gate-stamped flags and the release's commit; `--raw` and the
  web's toggle show the frames as sent, and `--json` carries both.

## P4: the lean cut; symbolication off the event loop tried and removed (prototype P4, plan `telemetry-p4`)

- **The losing arms and the mechanisms no bench drove are cut (H-P4-1), one commit each,** every B1–B22 result kept:
  - **C1, P1 arm B:** `@mue/telemetry-lite`, the lite parser, its envelope translator and the gate's `/v1/e`.
    `eventsToEnvelope` moved into `envelope.ts` for the dual-forward.
  - **C2, P2 arm B:** the gate's `/v1/a` and `/v1/f`, the lean parsers and the lean PostHog forward. `@mue/telemetry`'s
    `analytics()` keeps its API and speaks PostHog capture v1 (per-uuid `drop` never resent; the gate's 200 adds
    `quota_limited: ["events"]` and `Retry-After` when it refused any event, and the SDK sends nothing until then) and
    asks `/flags?v=2`; feedback stays an envelope item. One gate route now serves Mue's SDK and the
    third-party ones alike. The removed paths answer `404 not_found`, counted like any unknown path.
  - **C3, the `sample` producer:** past `analytics.events_per_minute` analytics are refused (`retry_after.analytics`,
    the shape errors use) and counted at the gate, never thinned. The rollups count rows;
    `analytics_events.sample_rate` is unused, and a later migration drops it (0058 keeps it, see C4). The cost: an
    over-budget minute keeps fewer events instead of a thinned spread; what was refused is in `telemetry drops`, not estimated by weighting.
  - **C4, the in-process digest snapshot:** one statement on the leader reads `pg_stat_statements`, joins the snapshot
    stored in `db_statements` (`calls`, `ms`, `seen_at`, added by 0058), returns the deltas (a new or reset statement
    counts whole) and stores the new snapshot. Any node that leads computes the same deltas, so the per-process
    snapshot, the stamp's `writer` and the continue-or-baseline rule go, and a restart no longer
    re-baselines; a snapshot older than 5 minutes (a leader gap) only re-baselines, so a gap's calls never land in one
    minute. `db_statements` keeps a row per statement `pg_stat_statements` holds, and the leader prunes a row unseen
    there for the metrics' retention (14 days). Only rows whose counts changed are written, and an unchanged one once a
    day (`seen_at`): rewriting them all every minute was about 5 GB of WAL a day at 5,000 statements. Postgres does not
    parameterise utility statements (`ALTER ROLE … PASSWORD '…'`), so text that may carry a credential is withheld, and
    cleared every minute from rows an earlier release stored.
    `leader_jobs.writer` is unused; 0058 keeps it and C3's `sample_rate`, because a release that fails is rolled back
    with its migrations applied and the one before P4 still writes both. A later migration drops them.
  - **C5, P3's web upload card:** build pipelines upload with `mue telemetry sourcemaps upload`; the Releases card keeps
    the list, the delete button (with a confirm) and a hint line naming the command. `telemetry.sourcemaps_upload` is
    machine-only in the web-parity baseline.
  - **C6, the name heuristics:** the one name rule, below. `HASHED` no longer decides a lookup (it still feeds
    grouping, since step 4 as `hashRule`).
  - **C7, WAU out of `analytics dau`:** `dau` answers the day counts from `analytics_dau` only; WAU's distinct count is
    its own read-only route, `analytics.wau` (`mue analytics dau --wau`), and the web page loads it on its own, so the
    DAU chart never waits for it.

  No table goes. The cuts remove 434 prod lines net (`src/`, B3's P4 split: C1 −247, C2 −109, C3 −35, C4 −16, C5
  −49, C6 +8, C7 +14), short of the 450 the plan set; a shortfall is a result, not a reason to cut more.
- **The one name rule (C6).** A frame resolves by its Debug ID first. Otherwise by name, and only so: the frame's file
  is an `http`, `https`, `file` or `app` URL, or a bare path (any other scheme, `chrome-extension:`, `webpack:` …,
  never matches); its path segments, without origin, query or fragment, end with an uploaded name's segments,
  segment-aligned; a name with no directory (`main.js`, `chunk-ab12cd.js`) matches only a file served at the root,
  where the whole path is that name. The longest matching name wins; within it the row of the event's release, else the
  only row stored under that name, else `no_map`. It replaces P3's special cases, which read
  `HASHED`: a content-hashed bare name matched under any prefix, and another release's row was taken only when it was
  content-hashed and alone. Now a hashed bundle served under a prefix needs its directory in the name (upload from the
  served directory's parent) or a Debug ID, like any other. `project-new`,
  the upload command and the wire doc say so.
- **The string check without the lookbehind regex (H-P4-2a).** `badText` and `cutText` (`normalize.ts`, shared by the
  gate, Mue and `@mue/telemetry`'s `clamp`) test `!s.isWellFormed() || s.includes("\0")` and repair with
  `toWellFormed()` after removing NULs. ES2024's methods are feature-detected once at load: a browser without them
  (before Chrome 111, Safari 16.4, Firefox 119) keeps the regex, never a throw. Both paths give the same verdicts and
  repairs on the verdict corpus; an 80-character string costs 0.052 µs instead of 3.18 µs on Bun 1.3.3.
- **Symbolication in a Bun Worker was built, measured and removed (H-P4-2b, a null result).** One Worker per process
  owned the parsed-map cache, the cold parses and the lookups, with a 2 s deadline per hop and a respawn. Its keep bar
  was B20b with Mue's web map: probe p99 ≤ 3 ms and RSS growth ≤ 120 MB. The probe passed (2.72 / 2.30 / 2.73 ms over
  three full runs) and a cold parse cost main ~2 ms of lag instead of ~200 ms, but RSS growth read 150.2 / 116.4 /
  151.9 MB (the last two with a `smol` Worker heap) over the same 96 MB cache cap; the excess was not attributed
  further (the Worker's own VM and the parse transients are the likely shares). The warm hop also cost main 3.4–3.7 ms of CPU for 100 events × 30 frames, above its 1 ms row. Symbolication
  stays on the event loop, as in P3, and B20b with the web map stays red without it (probe p99 3.04 ms, RSS growth
  289 MB; P3 325 MB): the Worker halved the growth without meeting the bound. What the Worker had folded in stays in process: concurrent batches naming one cold
  map load it once and the waiters spend no cold budget (P3-52), one blob deadline bounds a batch (P3-62), and a cold
  parse over 250 ms logs one line naming the map (P3-45).
- **B12b closes without moving ingest parsing (step 4 not needed).** With the string check, B12b's work-pool probe
  reads 3.07 / 2.90 / 2.76 ms (median 2.90, bar 3; P3 4.48) over three judged 10-minute runs at 10k analytics/min on
  the final head (2.86 / 2.79 / 2.85 with the Worker, which analytics never reach); ingest parsing stays on the loop.
  Mue still spends ~0.63 ms of CPU per analytics event, so the margin is thin. B12c's DAU answers in 2 ms p99 (P3
  1.15 s) now that WAU is its own read (~1.0 s).

## After P4: the fix list (telemetry v1, step 4)

- **B20b's web-map memory was garbage, not the cache (P4-14).** Measured around a cold parse of Mue's 4.8 MB web map
  in a fresh process: RSS grew 59 MB for a map that holds 23 MB. The rest was dead at once (the blob, its text at two
  bytes a character, the encoded mappings), and a minute's ten cold parses ran before the engine collected. Two changes:
  `decodeMappings` reads the segments into two typed arrays, as sourcemap-codec does step for step (0 differences over 2 M
  segments and 1.3 M lookups of random and real mappings; trace-mapping stays as the tests' and the bench's reference),
  so a parsed map holds 10 MB and a parse makes no array per segment; and a map over 1 MB is followed by a full
  collection in a turn of its own. Its cost grows with the live heap: 16 ms at 40 MB, 50 ms at 198 MB. RSS growth over
  300 web maps (B20b, bound 120 MB), on one host: main +169 and +186 MB, the typed arrays alone +135, the collection alone +116, both +72 to +83.
  The probe bar (p99 ≤ 3 ms) is **not judged**: no run of this change had the quiet idle probe the bench asks for, so it still
  needs one on a quiet host. The cache's estimate and the upload limit are unchanged: the estimate now over-counts about 4 times, and lowering it would also raise the limit.
- **A content hash in a bundle's name may have no digit, or a `-` or `_`.** Bun's 8 characters are all letters in 1 build
  of 20, and Vite's (base64url) have no digit or one of the two signs in 2 of 5, so v1 grouping, and v2 without maps,
  split an issue between releases (B21). **Where the frame comes from picks the rule** (`hashRule`), for no rule on letters
  alone tells every word from a hash (`api-parseIDs.js`, `api-XMLtoCSV.js`, `seed-2_1Roles.js`). A file with a URL's host
  (`https://cdn.example/…`, a browser's bundle) gets the wide rule below. Any other (a filesystem path, `app:///…`,
  `file://…`, `webpack://…`) and a name a source map gives get the old one: 8 or more letters and digits, one of each at
  least, no `-` or `_`. The wide rule (`isHash`) tells a hash from a name's last words (`docs-workspace.js`,
  `user-settings.js`), because v2 skips a frame whose file is hashed and an unbundled app's frames must count: letters
  alone are a hash only at 8, the length Bun, esbuild, Vite and Rollup write, and when they read as no word
  (`findById`, `strength`, and `jwtUtils` or `getPgTxn`: a part without a vowel is told by its shape, not by a list of
  abbreviations). Where the two cannot be told apart the name stays: a missed hash splits an issue between builds, a
  masked name merges unrelated ones. Limit: 1.7 % of Bun's hashes, 2.3 % of esbuild's and 8.3 % of Vite's read as words
  and keep their name. Limits of the scope: a server bundle, or one whose frames were rewritten to `app:///…`, with hashed
  chunk names and no maps can still split an issue between builds, as before (the old rule misses 5 % of Bun's hashes,
  19 % of esbuild's and 41 % of Vite's); an app served unbundled to a browser can still have an ordinary name masked,
  which merges its issues.
- **A client's back-off is accounted for.** `@mue/telemetry` reports the events it threw away (`client_report`, never
  rate-limited) and `flush()` is then false. A flag exposure and an `$identify` are kept until the back-off ends: they are
  tracked once per client, so one lost was lost to the experiment until a restart. A report the gate answers with an error
  is kept for the next flush, and the `identify` after a lost one sets the properties that one carried.

## Findings (telemetry v1, step 5)

- **A finding is an issue of kind `finding`** (migration 0066 adds the value to the `kind` check): a problem a person or
  an agent reports (`mue errors report`, the Errors page's Findings tab), not an app. The rest is an error issue's: one
  issue per project and fingerprint, one untrusted thread in the issues channel with the text in a fence, the hourly cap
  and its digest, the state verbs. As with metric alerts, `min_events` and `min_users` do not apply.
- **The fingerprint is the reporter's, kept as written:** `finding:<area>:<key>`, no spaces. The area is what the finding
  is about (a table, route, file or metric), never who or what found it, so two reporters of one problem meet on one
  issue. Mue cannot check that, so the CLI help and the agent skill say it, and to list the open findings first.
  Duplicates that still happen are settled with `expect` or `ignore`: there is no `duplicate_of`.
- **A report after a resolve is a regression,** however the finding was resolved: a report names no release, so there is no
  ancestry to judge. The first report's title stays; each report's body is stored as an event of the issue (up to
  `store_per_minute`, not while expected), so it leaves the database after `retention_days`. The thread keeps its copy.
- **Who may report:** those who may change the project's flags (installation admins and the issues channel's posters),
  never an untrusted thread's claim. No gate has scrubbed the text, so Mue runs the project's scrub rules over it.
  A fingerprint or a title they would change is refused (the first title stays, so lost words could not be put back); a
  body they change is stored filtered, and the answer says so (`body_filtered`). A body over 8,192 characters is refused.

## Reads over the stored data (telemetry v1, step 6)

- **What each read takes from where.** `analytics list` reads raw events by `received_at` (7 days back unless `--since`
  says more, so the partitions read are bounded). `analytics series` reads the hourly rollup, so it lags by about a minute
  and covers two years; a `prop:<key>` split reads raw events, as properties are on no rollup, and goes back only as far as
  the project's `analytics.retention_days`. `metrics series` merges a name's releases and flag splits, percentiles from
  the merged histogram. `errors list --release` finds an issue by its first or last release, or a stored event of it (no
  table lists every release of an issue, so one between them is forgotten with its events, after `retention_days`).
- **A caller chooses the size, so a read refuses rather than cuts.** At most 100 raw events (`more` says older ones match),
  1,500 points a series, 10 values of a split with the rest summed as `other`. The pool's 5 s statement timeout stays; a
  read it ends is a `422 read_timeout` that says how to narrow it, not a 500.
- **A series covers the whole window asked for,** in whole intervals: the first is the one the window starts in, so it may
  begin before it (`--days 1` by the day is yesterday and today). The web merges a long series by its peaks to fit a card.
- **An empty filter is refused** (`--release "$UNSET"`): taken for no filter, it would list everything.
- **Who and how:** those who may read the project, as every other read. Event names, releases, property values and `props`
  are the app's text: the CLI prints them only inside the fence unless they are plain tokens, and never `props` outside it.

## Consequences

- One more process to run per installation (a gate), on-host for development and Canadian residency or on a Worker.
- The issue pipeline, schema and gate are shared by P2 (analytics, flags, metrics) and P3 (source maps).
- Grouping v1 includes in-app caller frames: one throw site reached by two call paths makes two issues. P3's v2 keeps
  only the innermost 5, so callers beyond them no longer split; a shallower throw site (fewer than 5 shared frames, or
  a minifier inlining or a JavaScriptCore tail call dropping frames) still splits by caller.
- The official SDKs continue only `sentry-trace`, not `traceparent`; Mue's SDKs and the gate accept either, and Mue's
  SDKs send both.
