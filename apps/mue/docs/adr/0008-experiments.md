# 0008 · Experiments

Status: accepted

## Context

An A/B test compares alternative channel graphs on real work: speed, pick-up wait, claimed time, agent run time and human involvement. The step routing into the test must not know its internals. Each arm needs a mapped transition out.

A forwarding out channel, runtime routing rewrites and per-verb segment hooks complicate access checks and state consistency. A compile-time out label and derived segment state keep those invariants local. The invariants below have tests in `test/experiments.test.ts`.

## Decision

An **experiment** is a channel with `process.experiment`: `salt`, two or more weighted `arms` (an id and an
entry channel each), `out.to`, `status` (`running | paused | concluded`) and, when concluded, `winner`.
That channel is a **router**. The step that routes into the test names only the router.

**I1. Out is a compile-time label, not a channel.**
- An arm channel's static exit may write `create: [{ channel: <router>/out }]`. Before successors are checked,
  the compiler rewrites that successor's channel to `out.to`, keeps every other option (title, body, `after`,
  refs), and tags it `closes: <router id>`. No `<router>/out` channel exists at run time and no `byPath` entry
  is added, so a `fields.*` value, `on_error`, the resolver, a project channel, a schedule or a webhook cannot
  name it. The tagged successor is checked and created like any other static successor: confinement,
  `after`, refs and the hand-off body. Nothing is forwarded and no grants are borrowed.
- Placement: only in a static `create:` of a channel in one of that router's arms. It must be one successor in
  the same lineage (no `count: 0..n`, `new_lineage` or `from_task`). A real channel at `<router>/out` is refused.
- Every arm must reach the label over static routes. A `fields.*` route cannot, because it cannot name the label.
- The flow view marks an exit through the label with `closes`, so the canvas can draw a counter node.
  The exits help shows it as `out → <out.to>`.

**I2. Routers are resolved before anything else, and `createThread` refuses them.**
- `createThread` throws 409 `router_target` for a router, so a missed path refuses loudly instead of
  bypassing the test. Every caller resolves first with `resolveTarget`, inside the locked transaction and
  before any other check on that target. For an exit successor that means before `max_loops`, confinement
  and `after`. Hand posts, schedules, webhooks and project task starts go through `createRoot`, which pre-mints
  the thread id so a new lineage can be hashed before it exists. `createRoot` takes the shared config guard and
  reads its target again from the active revision, because some callers read the configuration before their
  transaction: a merge that turns the target into a router in between is either seen there (the thread is routed)
  or waits and then refuses with `router_has_work`. It is never bypassed.
- The compiler refuses a router as `on_error.channel`, `installation.resolver`, an arm or `out.to`. It also
  refuses a router with exits, run, script, prompt, policy or `on_error`, and arms or `out.to` across a
  sensitive-tree boundary. Merging a configuration that turns a channel with unfinished threads into a router is
  refused (409 `router_has_work`). As a backstop, an `on_error` fallback or resolver that is a router in the
  active revision is skipped, the same as a missing one.
- Authority: when the caller chooses a router target (a hand post, or a `fields.*` successor), the caller needs
  `post` on the router **and on every arm's entry channel**, checked before the router is resolved. The answer
  never depends on the arm, so it neither leaks the arm nor lets a poster re-roll lineages. Read and priority
  checks for a hand post use the router. Configured routes (static exits, schedules, webhooks, project
  channels) keep their own rules.
- Retry and reopen never re-resolve. Rework creates its replacement in the original thread's channel, an arm
  channel, so the assignment does not change. A thread left in a channel that has since become a router is
  not put back to work there: reopen, retry (with or without `--repin`), repin and rework all refuse with 409
  `router_target`. If a lineage's stored arm is no longer configured, the creation is
  refused with 409 `arm_retired`. The row is never rewritten.
- A `new_lineage` successor into a router is hashed on its own new lineage. Lineages spawned inside an arm
  are not experiment members (no inheritance).

**I3. Assignment is insert-once, and it is the per-lineage lock.** `insert … on conflict do nothing`, then
`select … for update` on `experiment_assignments (channel_id, lineage_id)`. The loser of a race takes the
winner's arm. That row lock serialises every segment write for the experiment and lineage. The row stores
`arm`, `via` (`hash | pin | paused | concluded`), `bucket` and each arm's weight share at assignment (`shares`).
The bucket is `hash(router id, salt, lineage id)` mod 10,000 on the cumulative weights. A paused experiment
sends new lineages to its first arm, and a concluded one sends them to its winner.

**I4. A pin is allowed only before entry.** `mue experiment pin <thread> --arm <id>` inserts a `via=pin`
assignment only if the lineage has none, otherwise 409 `already_assigned`. Only a channel admin of the router
or an operator may pin, and authority is checked before any lookup that could reveal whether a private
experiment or lineage exists.

**I5. Segments have exactly two writers. Membership is causal, and outcomes are derived on read.**
- **The arm channel set** is every channel the arm's entry reaches over static same-lineage routes. It stops
  at the out label, at `out.to`, and at routers (experiments do not nest). Membership, escapes and report
  access all use this one set, from the current revision.
- `experiment_segments` has two writers, both under the I3 lock:
  - **entry:** a thread routed into an arm joins the lineage's open segment (its id is appended to
    `entry_thread_ids`) or opens a new one. There is at most one open segment per experiment and lineage.
  - **out:** an exit created a `closes`-tagged successor. The open segment is closed only if the exit's
    source thread is a member of it. This happens at most once per exit, and `out_thread_id` records the
    source. A source in a closed segment or in no segment (including a lineage that never entered) creates its
    successor and changes nothing.
- Retry, reopen and rework write nothing to segments. The read side sees them.
- **Membership:** walk up the `parent_id` chain (rework sets the parent) to the nearest entry thread of any
  segment of that experiment and lineage. The thread is a member of that segment if every thread on the way,
  including itself and the entry, has the lineage and is in the arm channel set. Creation times never decide
  membership. A sibling forked outside the router, a `new_lineage` child, and a thread that reached an arm's
  channel without the router are never members.
- Only an out mark closes a segment for good. Activity after `closed_at` is not counted: replies, questions
  and claims made later are left out, and claimed and waiting time is clipped. A run summary for a claim made
  inside the window counts even when it arrives later. A later entry opens a new segment.
- **The outcome of an open segment**, first match wins: `open` if any member is not terminal. `escaped` if a
  member has a same-lineage child outside the arm channel set; system children (`system_grant` set: the
  `on_error` fallback, the resolver) never count. `failed` or `cancelled` if a leaf member (one with no member
  child) failed or was cancelled. Otherwise `ended`. These outcomes are provisional: a retry, reopen or rework
  makes the segment `open` again.
- A closed segment counts only members created inside its window: a later rework of a member stays causal
  but adds no thread or loop.
- **The unit of analysis is the lineage.** n counts lineages, a lineage's metrics sum over its segments, and
  its outcome is its last segment's. Segments are ordered by `seq`, taken under the assignment lock: an entry
  whose transaction started before an earlier segment's out can have the older `opened_at`. Lead time compares
  only closed lineages; open ones are still listed and counted. A human root post counts only for an entry
  thread with no parent.
  A lineage counts as closed only when every one of its segments is closed (for the reader, see I6), so a
  segment with no lead time never adds a partial sum to the comparison.

**I6. Authorise before aggregating.** Reading the report needs read on the router (otherwise 404) and on every
channel in every arm's set (otherwise 403). The rule: **nothing in the report comes from a row the reader
cannot read.** It covers every surface that shows experiment state, not only the report: they all read it from
one reader-filtered source (`readableLineages`), after the same authorisation. The thread page lists a lineage's
experiment only to a reader of that experiment's report, and shows the outcome that report gives the lineage
(or `not entered` for a pinned lineage); a lineage the report leaves out is not listed. Every row that feeds a report must be in a channel the reader can read now. The check is on the
data's own channels, before aggregation, and it is made once: the report drops unreadable thread rows as it
loads them, and derives members, children, outcomes, titles, entry and out threads, segment times, lead time and
pending lineages from what is left. Segment times are not router data: a segment row's times come from threads.
- Hidden data is left out, not labelled: a child in a channel the reader cannot read does not exist for their
  report (so it is not an escape), and a label saying "hidden" would leak the same bit.
- A segment with no readable member contributes nothing (no times, out thread, lead time or outcome); a
  lineage with no such segment is not listed, so it is not in n. Members in channels no longer in an arm are
  not members, so a segment whose members all left the arm is left out the same way. A pinned lineage is
  pending only when the reader can read one of its threads. The out thread is shown only when readable.
- A segment is closed for a reader only when they can read the member whose exit closed it. Otherwise it
  reads as open or ended: it has no close time, no lead time and no `out`, so it is not in the lead time
  comparison, and it ends at its members' last readable activity. A segment opens, for a reader, no earlier
  than its earliest readable entry, so a hidden first entry does not give away its time.
- The sample-ratio check counts assignments (it shows counts only).
- Experiment events (`experiment.entered`, `.out`, `.pinned`) carry the thread's own channel and name the
  router in their payload, so the live feed sends a thread id only to a reader of that thread's channel. The
  flow view and thread detail give an exit's `closes` (the router's id) only to a reader of the router.

**The report** (`mue experiment <channel> [--json]`, the `/experiment/<path>` page) gives, per lineage: lead
time, pick-up wait, claimed time, agent run time, time waiting on a person, and counts of threads, claims,
loops, lost or retried claims, questions, human posts and human claims. Per arm it gives n, median, p90 and
mean, and a two-sided Mann-Whitney test against the first arm. It runs over lineages, never over segments. Only
`via=hash` lineages are compared; the rest are listed. A chi-square test of the hash assignments against
their stored shares warns of a sample-ratio mismatch at p < 0.01, so a reweight does not count old lineages
against new weights. No arm is named as lower on a metric below 10 samples of that metric per arm (lead time
has fewer samples than the lineage count: only closed lineages). Tokens show as n/a; agent
run time (`session_summaries.duration_s`) stands in. `mue runs --arm <channel>:<arm>` lists an arm's runs
under the same access rule. The report loads every assignment, segment and lineage thread of the router, with
no bound for now.

## Consequences

- An arm's last exit names the label `../<router>/out`. The successor is created directly in `out.to`, with no
  extra hop or nested hand-off.
- Changing the salt or weights affects new lineages only. Removing an arm stops its lineages at their next
  entry (`arm_retired`) until it is put back.
- Experiments do not nest: a route from one arm into another router lands outside the arm, which is an escape.
- To include threads posted by hand, post into the router. Posting directly into an arm channel bypasses the test.
- Authoring on the flow canvas: set up, edit and end a test, each as one configuration draft based
  on the revision its files were read at (`base_rev`), so an edit merged meanwhile to a file it touches is a
  `draft_conflict`, never overwritten. An arm ends at out only by an exit with no route yet or its route to
  `out.to`: an exit routing elsewhere would fork. The router is drawn as a diamond, and the arms' `closes` exits meet at a virtual out counter on the way to `out.to`.
  The flow view lists each router you can see with its arms, weights, status and `out.to`. Its live counts follow
  I6, as a gate and as a row filter. The gate: they are given only to a reader of the report, otherwise they are
  null. The row filter: they come from the report's reader-filtered lineages, never from raw rows. Per arm, the
  count is the lineages assigned in the last 30 days that the report lists or holds pending for that reader (a
  pinned lineage counts only when one of its threads is readable). Out is the segments closed in the last 30 days
  whose closing member the reader can read. A thread routed through a router counts on source → router → arm.
