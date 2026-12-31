# ADR 0017: Swarms (a flat swarm in a thread)

Status: accepted (2026-12-08; the plan's lines T1–T7 were set by the target, N1–N9 by the maintainers). This is the lean
cut of an earlier swarm mode that was never merged: flat swarms, a swarm limit and seat limits, one-level forks, no
rounds.

## Context

A swarm lets an owner run a group of people and agents inside one ordinary thread (its **huddle**): members get
briefs, post into the huddle, and work from a shared board beside the conversation. A board item may fork to an
ordinary thread. Spend is counted live in weighted tokens against limits the owner can adjust. Mue had no swarm, seat,
board or spend concept; `claims.usage` was never written and heartbeats carried no usage.

## Decision

### Runtime rows on the huddle

A swarm is runtime state keyed by its huddle thread, never configuration: any open thread in any channel becomes one
with `mue swarm start`. One swarm per thread, and no swarm under another (T1). Tables (migration `0039_swarms.sql`):

- `swarms` (pk `thread_id`): owner (always a person), goal, direction, state `active|paused|stopped|ended`,
  `paused_reason` (`owner|stop_rule`) and `paused_by`, `max_running` (default 6), `seat_channel` (where seat threads
  are made, default the huddle's), `spend_pct` (the stop rule) and `stop_fired_at`, `limit_tokens`, and `seq` (the
  swarm's own event counter).
- `swarm_seats`: a member's place in a swarm. Role `owner|lead|worker|verifier`; state
  `invited|queued|working|idle|waiting|paused|released`; the brief (`target`, `objective`, `deliverable`,
  `out_of_bounds`, `done_when`) and `briefed_by_member`; `cap_seat` (the lead seat whose limit also caps this one, set at
  insert on a seat a lead makes for its own member, never rewritten); `thread_id` (an agent seat's own thread);
  `limit_tokens` and `spent`; `paused_by`; `nudged_at` (when its lead was last woken for it).
- `swarm_threads`: every thread the engine made: its swarm, kind `seat|fork`, seat, the item a fork came from, and
  `paused` (`budget|swarm|seat|null`).
- `board_items` (fixed statuses, `fork_thread`, `fork_mapping`, `fork_done`) and `item_links` (evidence by seat).
- `spend`: the ledger, one row per counted delta, by claim and seat.
- `messages.swarm_seat`, `messages.swarm_digest`: a huddle post's seat, and the lead's digest flag.

Rounds come later as seats and threads of new kinds (the role and kind checks widen; an attempt is a seat with a
limit), with no change to the rows above (T4).

The thread's exit ends its swarm (`ended`); the board stays readable. **Stop** (L11) ends the swarm only: every seat
but a fork's is released and its thread cancelled (with the reason `swarm_stopped` on the thread's state event), the
board turns read-only, and the huddle stays with its holder. Forks run on: a fork's seat stays its worker's until the
fork ends, so a fork queued past `max_running` or held by the swarm's pause is readied, and its exit still writes back
to its item. A fork held by its own or the swarm's limit stays held until the owner raises that limit (the owner keeps
`budget` and `pause|resume --seat` on a stopped swarm's forks) or cancels the fork.

### Seats run as threads (L3, L6)

An agent seat is its own child thread of the huddle, in the seat channel (or a channel the inviter names, which it
may post in), staged for its agent (`run_for`, ADR 0004), so it runs on the ordinary wrappers. The inviter passes the
checks `mue run --for` makes (`checkStage`): a channel with no `process.run` is refused (`nothing_to_run`). A claim
spends a stage, so the thread is staged for that agent again each time it is readied (after a wait, a pause, a limit or
the queue), and no other agent is offered it, even one that works its channel. A swarm runs at most
`max_running` engine threads (seats and forks, ready or claimed) at once; past it a new seat waits `queued`, and each
one that ends readies the next (`pump`). A person's seat has no thread.

A seat's root (`seatRoot`) holds the goal, the direction, its brief and how to work, and no board: a worker hunts its
own target first and reads the board only before it adds an item (hunt blind first); a verifier verifies items asked
of it; the lead triages. When its brief is done a seat's run calls `mue swarm wait`: its claim ends, its thread waits,
and the next direction (a brief, a wake) continues the conversation. That is a seat prompt's one ending: its Finish
names `mue swarm wait`, not the channel's exits (`renderPrompt`). A direction that came while it finished wakes it
again at once. A worker or verifier that adds no item and posts nothing for `SEAT_QUIET_MINUTES` (15) wakes the lead
once to re-brief it or stop it (N5). Board changes by any other seat or the owner wake an agent lead too (a new item, every
move, `ask-verify`, a dispute, a fork's write-back): one engine line naming the item, the move and the seat, member
text quoted, so a waiting lead reacts instead of polling. The lead's own acts never wake it (`wakeLead`).

### Trust (N4)

A person roots every swarm: only a person in their own session starts one, and only the owner names the lead. Every
writer of a seat thread (`invite`, `fork`, `brief`) manages the swarm: the person owner, or the lead the owner named
acting through a trusted claim (an untrusted claim is refused management, not fenced). So a brief is trusted when it
is written, seat and fork threads are trusted, and no chain is walked later: there is no fenced-seat mode. A lead
briefs only a seat whose channel it may post in (a brief is a trusted post in that thread; the owner may seat or fork
into a channel the lead cannot reach). The defence on member text is the quote: member-written text (item titles and
summaries, dispute reasons, a seat's target, posts) reaches a prompt only through one builder, `engineText`: engine
lines as they are, member text quoted under one `FENCE` line. The CLI an agent reads its board through quotes it
alike: `mue swarm show` posts, `mue board` titles, and in `mue board item` every title, summary, link and history
text (only the engine's history keys stay on the event's line, an allowlist; any other key's value is quoted under
it, so a new payload key fails safe). Both quote through one splitter (`lines` in `domain/swarm.ts`) that breaks on
every line terminator a reader may break on (CRLF, LF, CR, VT, FF, FS, GS, RS, NEL, LS, PS), so none leaves a line unquoted.

### Schedule-started swarms (N4 for schedules, 2026-12-14)

Addendum: a schedule's run may start a swarm with no person at the keyboard, and the swarm is still rooted in a person.
A schedule entry may carry a `swarm:` block, `ops.schedules[].swarm: { owner, limit, max_running? }`. `owner` is a
person (never an agent), `limit` is a positive whole number of weighted tokens, and `max_running` runs from 1 to 100.
Adding or changing the block is an installation-admin key, as `process.run` is (`mayApply`). A channel admin may edit
the rest of the schedule or remove the block, but never add one, change one, or copy one to another schedule id. So the
person, the limit and the cap are an installation admin's decision, merged in plain sight in a draft.

- **Provenance:** the server records the threads a schedule makes (`schedule_threads`, migration 0043): every fire, and
  a Run now of a schedule with a block (who ran it). No post or member can write it.
- **Start:** `swarm-start` by a claim is allowed only to the thread's own trusted claim, on a thread a schedule made,
  while the active configuration still gives that schedule a block. A Run now counts only when the block's owner or an
  installation admin ran it. The owner named in the block must not be suspended. The swarm's owner is that person.
  The limit defaults to the block's `limit` and may not exceed it. `max_running` may not exceed the block's. Every
  other claim is refused as before ("a person starts a swarm"). The huddle gets one engine line naming the schedule,
  the owner and the limit, and the `swarm.started` event carries `schedule`.
- **The lead on the huddle:** the run that starts it holds the swarm's lead seat, and that seat's thread is the huddle
  itself (`thread_id = swarm_thread`). It manages as any lead does, through its trusted claim, with a lead's rights in
  the authority table: it invites and briefs agent seats, sets goal and direction, and stops the swarm. It never names a
  lead, invites a person, or lifts a person's pause. Its `mue swarm wait` ends its claim and the huddle waits. The
  huddle has a `swarm_threads` row of its own kind (`huddle`), so the seat hooks treat it as any seat thread: every
  ready, whoever readies it (a wake, Reply+Resume, `mue ready`, an answer), goes through `onState`, which stages it for
  the lead's member (only that agent is offered it), marks the seat working, and holds it while the swarm or the seat is
  paused; a swarm pause also pauses a working lead on its next beat, as any seat's. Board events, and posts that are not
  a worker's or verifier's (a wake, the owner's swarm post, brief or reply), ready it again. The seats' own huddle posts
  are the swarm's talk and do not wake it. It runs outside `max_running`. If the swarm is stopped while the lead waits
  or is held, the huddle is readied so its run can wrap up. Its exit ends the swarm as any huddle's does. Its tokens are
  not counted against the swarm (a deliberate choice), so no limit holds it: the limit bounds the seats and forks.
- **The owner** keeps every owner power over it (pause, resume, budget, stop, invite people, name no other lead while
  this one holds the seat) from their own session.

### Who may do what (the authority table)

| Verb | Owner (person) | Lead (agent or person) | Seat | Non-member |
|---|---|---|---|---|
| `start` | yes | no | no | a person who may post in the thread |
| `set` goal, direction | yes | yes | no | no |
| `set` `max_running`, `spend_pct` | yes | no | no | no |
| `invite` a person | yes | no | no | no |
| `invite` an agent (worker, verifier) | yes, if it may run it (ADR 0004) | an agent it may run; a seat it makes for its own member has no limit of its own and is capped by the lead seat's (`cap_seat`) | no | no |
| name the lead | yes | no | no | no |
| `brief` | any seat but its own | agent seats, not itself, where it may post | no | no |
| `pause`/`resume` the swarm | yes | yes; not a person's pause, not the stop rule | no | no |
| `pause`/`resume --seat` | yes | yes; a person's pause stays the person's | no | no |
| `wait` | no | its own run | its own run | no |
| `stop` | yes | yes | no | no |
| `budget` (Adjust) | the swarm and any seat; of a released seat, only one a live seat's `cap_seat` names | any seat but its own member's (a released one only if a live seat's `cap_seat` names it), within the swarm limit | no | no |
| `post`, `add`, `link`, `ask-verify`, `dispute` | yes | yes | yes | no |
| `move` | yes (L8 gate) | yes (gate) | yes (gate) | no |
| leave `confirmed` | Dispute only | Dispute only | Dispute only | no |
| `edit` an item | yes | yes | yes, unless confirmed | no |
| `post --digest` | yes | yes | no | no |
| `fork` | yes (agents it may run) | yes (agents it may run); a fork running as its own member is capped by the lead seat's, as an invite is; so is an unstaged fork (no agent named), whoever claims it | no | no |
| `cancel` a seat or fork thread | yes, as a lineage owner may | as `cancel` allows | no | as `cancel` allows |
| read huddle and board | yes | yes | yes | as the channel allows |

`test/swarm-authority.test.ts` checks every cell, each refusal by name. A lead is a seat of role `lead`; it manages
while it acts through a trusted claim. A lead never mints itself a budget, however many seats it makes: a seat it
makes for its own member (an invite, or a fork naming no agent or its own) has no limit of its own (`--limit` refused)
and points at the lead's seat: `cap_seat`, set at insert and never rewritten. Which limit holds a seat (`overOf`): its
own; else its cap seat's, over the spend of the cap seat and every seat naming it summed (still a cap, T2); else the
swarm's. The lead changes no limit on its own member's seats. A seat the owner made for the lead's member, or a seat
the lead made for another agent, names no cap seat and keeps its own limit. A seat held by a cap seat's limit names
that seat as the one to raise. The pointer outlives the lead: neither the lead's exit (its seat released) nor a
successor lead (another member, or the same one named again, whose new seat caps only the seats made under it) lifts
it, since an exit must not lift what seating could not mint. Adjust therefore takes a released seat while a live seat's
`cap_seat` names it (the one released seat it takes), so the remedy a held seat names is runnable. A held seat's view
and refusal name that lead seat ("(released)" when it is) with the limit, the spend it binds and the seats naming it
(`SeatOver.shared`).

The swarm's owner may cancel the swarm's seat and fork threads as a lineage owner may (`mayCancel`: while no one holds
them). The `cancel` verb and every view that offers Cancel read that owner from one query (`swarmOwners`), so the
thread page, the channel list and the verb agree. A refusal or a wake names seats, the swarm and verbs, never member text or a
seat's or fork's thread (a running fork is named by its seat), and a view leaves out a seat's or fork's thread ID and
the seat channel's path where the viewer may not read that channel.

### Posts and the board (N1, N3)

Seats post plain messages into the huddle with `mue swarm post` (`messages.swarm_seat` keeps the seat; a seat posts
from its own thread). The owner's or lead's digest carries `digest = true` and the engine's spend-by-role line, and
"Digests only" is the one filter. There are no update kinds.

Statuses are fixed: `open`, `investigating`, `confirmed` (the confirming one), `dead_end`. Items have links (some
marked evidence, each credited to the seat that wrote the message), a verifier seat and a fork. **The L8 gate:** a
move to `confirmed` needs evidence and a mover's seat that neither added the item nor wrote any of its evidence,
counted by seat (one agent may hold several seats), and never the seat of the item's fork; evidence is demoted only by
whoever linked it or a manager. `board add --from <post>` links the adder's own post as evidence (so a hunter's item
reaches a verifier with evidence; the adder is barred from confirming it anyway) and anyone else's as a plain link. A
link's author seat is resolved in one query for all of a board's links. A confirmed
item leaves `confirmed` only through Dispute (back to `open`, verifier cleared, its evidence demoted to plain links, so
confirming it again needs evidence linked anew), and only the owner or the lead edits it. An item's history is its thread events
(`swarm.item.added|moved|linked|edited|ask_verify|disputed|forked|written_back`, before and after in the payload);
events are never pruned, and no payload names a seat's or fork's thread.

### Forks (T3, N2)

`mue board fork <item> --channel … --brief …` makes one more seat whose thread runs in that channel: its own limit,
counted by `max_running`, queued like any seat, staged for `--agent` (one the forker may run) or, without one, the
forker's own seat. It runs no swarm. Its root is its brief, the item quoted and a cold-start slice (see the addendum; N2 had no board in it); the
server does not limit what it reads. Its exit starts no successor and commits no learning: it writes back to the
item: the mapped status (exit → status, prefilled where names match; a mapping's keys are the fork channel's exits,
else `bad_field` listing them), and the exit message its own run wrote linked
as evidence by the fork's seat. A fork cancelled or failed without such an exit links nothing (never a post someone
left in its thread). Forking an item again first writes back an ended fork whose write-back the sweep has not done
yet. A mapping onto `confirmed` stops one step short, at `investigating`, and asks to verify (another seat
confirms through the gate); a confirmed item keeps its status and only gains the evidence. The fork's answer, the item
view, the CLI and the web show the write-back as it takes effect (`writeBacks`).

### Spend and limits (L4, L5, N6)

- **Unit (L4):** weighted tokens = uncached input + cache writes + output + ⌊cache reads / 10⌋.
- **Live count (L5):** the wrapper adds `usage_delta` per claim to each heartbeat, read from the provider's session log
  while the turn runs (Claude Code's JSONL with its subagent logs, Codex's rollout) and reconciled with T3's turn usage
  (with `otherUsage`) when a turn ends (`src/host/usage.ts`). Each delta is numbered per claim (`usage_seq`) and counted
  once; a delta counts at most `USAGE_DELTA_MAX` per beat, a number past `USAGE_SEQ_WINDOW` is not counted, and a claim
  ended over `USAGE_AFTER_END_MS` ago counts nothing more. Hosts are trusted: the cap bounds a beat, not a rate.
- **Limits (T2, N6):** the swarm and each seat take a limit or none; a seat limit is a cap, not a reservation (seat
  limits need not add up to the swarm's). A beat appends a `spend` row and adds the delta to its seat's `spent`. The
  swarm's spend is its seats' sum (read, never written by a beat: see Concurrency).
- **Soft cap:** a seat whose own or swarm's spend reaches the limit pauses: the heartbeat answers `pause`, the claim
  ends `budget_paused`, the wrapper interrupts the run and parks the conversation, and the thread waits. Adjust
  (`mue swarm budget <huddle> [--seat <seat>] --limit N`, one `swarm.budget` thread event: old → new, who) readies
  what no limit holds any more, back to the wrapper that parked it. Overshoot is one beat's spend.
- **Pauses** record who made them; a person's pause is lifted only by a person. A pause ends a running claim as what
  holds it: `budget_paused`, `swarm_paused` or `seat_paused`; the wrapper parks on each. A seat's own pause outlasts a
  swarm resume and a raise. `resume --seat` refuses (`over_budget`) while a limit holds it, naming the seat by ID and
  the caller's remedy from the budget verb's own predicate (`mayAdjust`): raise it, or ask whom.
- **The stop rule (N5):** swarm spend past `spend_pct` % of its limit pauses the swarm once and asks the owner (an FYI
  question). Checked on beats and by the sweep. A raise that brings spend back under it, or the owner's resume (refused
  while still past), clears it.
- **Provider holds:** after a usage limit, a host probes with one claim; its first heartbeat with counted usage lifts
  the hold. A hold also comes from `auth_hold` (the provider could not sign in on that wrapper: `provider_holds.reason`
  is `auth`), held and probed the same way. That one needs a person, so it posts one FYI per hold to the wrapper
  agent's own manager, else the admins, naming the wrapper and provider and asking them to sign in again; renewals
  while it is open post none, it closes when the hold lifts (a worker class's hold is shared by its ephemeral wrappers, ADR 0014), and a later hold tells them again. `mue hold-clear <agent>
  [<provider>]` (`holds.clear`, and Clear hold on the People page) lifts either kind at once, for admins and anyone above
  the agent in People: whoever clears it vouches that the account works, so no probe comes first.
- **Views:** spend going up emits `swarm.spend` at most every 2 seconds per swarm (`SPEND_PUSH_MS`); live sync names
  such a huddle under `spend`, not `threads`, so an open huddle refetches its swarm card and not its board. `swarm.show`
  gives the swarm's and each seat's spend and limit (the limits read once for every held seat), and `spend_by_role`
  (hunting: workers; verification: verifiers; triage: the lead; forks). Its `can.forks` offers a fork seat's Adjust,
  pause and resume: to the owner on a stopped swarm's forks too.

### Concurrency (L14)

- **Verbs** take the swarm row `for no key update` first, then threads, claims and seats, and write their thread event
  with the swarm's next `seq` in the same short transaction.
- **Hooks** (a thread's state change or end, a heartbeat) take the swarm row only `skip locked`. What they skip, the
  **sweep** (`sweepSwarms`, on the leader) does: end a swarm whose huddle is over, write back a finished fork, the stop
  rule, wake idle seats a hook could not queue, release held threads, pump the queue, wake the lead for silent seats.
- **Heartbeats** hold their claim row, so they never wait on the swarm row (a stop takes the swarm row, then claims).
  A beat writes only its seat row and the ledger; the limit check reads the swarm's sum unlocked. No verb takes a seat
  row and then a claim, so the seat row closes no cycle. A beat's second update of its seat row re-checks the seat's
  foreign key (a `key share` on the swarm row), which a verb's `for no key update` does not block.
- Thread rows are locked `for no key update` everywhere. The race tests take `40P01` out of the retryable set, so a
  deadlock fails them instead of being retried away.
- There is one swarm per huddle and no tree: no cross-swarm lock order.

### Names (L13)

The feature is a **swarm**: `mue swarm …`, `mue board …`.

## API

Every row is in `src/schema/routes.ts` with a CLI verb (`mue swarm <sub>` is `mue swarm-<sub>`, `mue board <sub>` is
`mue board-<sub>`). `:id` is the huddle thread; a seat's claim may pass its own seat thread.

| Route | Verb | Body |
|---|---|---|
| `GET /v1/threads/:id/swarm` | `swarm-show` | `?digests=1`: digests only |
| `POST /v1/threads/:id/swarm` | `swarm-start` | `goal`, `direction?`, `max_running?`, `limit?`, `spend_pct?`, `seat_channel?` |
| `PATCH /v1/threads/:id/swarm` | `swarm-set` | `goal?`, `direction?`, `max_running?`, `spend_pct?` |
| `POST /v1/threads/:id/swarm/seats` | `swarm-invite` | `member`, `role?`, `brief?` (`target`, `objective`, `deliverable`, `out_of_bounds`, `done_when`, `keywords`), `limit?`, `channel?`, `context_slice?` |
| `POST /v1/swarm-seats/:seat/brief` | `swarm-brief` | `brief`, `message?` |
| `POST /v1/threads/:id/swarm/pause` | `swarm-pause` | `seat?` |
| `POST /v1/threads/:id/swarm/resume` | `swarm-resume` | `seat?` |
| `POST /v1/threads/:id/swarm/stop` | `swarm-stop` | — |
| `POST /v1/threads/:id/swarm/posts` | `swarm-post` | `body`, `digest?` |
| `POST /v1/threads/:id/swarm/wait` | `swarm-wait` | `summary?` (a seat's claim only) |
| `POST /v1/threads/:id/swarm/budget` | `swarm-budget` | `seat?`, `limit` (null or 0: none) |
| `GET /v1/threads/:id/board` | `board` | — |
| `POST /v1/threads/:id/board/items` | `board-add` | `title`, `summary?`, `status?`, `from_message?` |
| `GET /v1/board-items/:item` | `board-item` | — |
| `PATCH /v1/board-items/:item` | `board-edit` | `title?`, `summary?`, `version` |
| `POST /v1/board-items/:item/move` | `board-move` | `status` |
| `POST /v1/board-items/:item/links` | `board-link` | `message`, `evidence?` |
| `POST /v1/board-items/:item/ask-verify` | `board-ask-verify` | — |
| `POST /v1/board-items/:item/dispute` | `board-dispute` | `reason` |
| `POST /v1/board-items/:item/fork` | `board-fork` | `channel`, `brief`, `agent?`, `limit?`, `mapping?` |

`host.heartbeat` claims take `usage_delta` with `usage_seq`; each claim in the answer carries `pause: true` when a
limit or a pause holds it, and each follow-up its `trust`.

## Consequences

- Seats are threads: 100 seats are 100 threads. Concurrency is bounded per swarm; real parallelism past the live
  wrappers is ADR 0014's fleet.
- Spend accuracy depends on provider log formats that are not ours; the reader is tested against
  `test/provider-log-mock.ts` and reconciled with T3 when a turn ends.
- A claim on the huddle itself (not a seat) spends nothing against the swarm: only seats and forks are counted.
- Left for later, each without a schema change to what is here: rounds (try several ways, a ranking), sub-swarms,
  owner-defined statuses, structured update kinds.
- A swarm lead acts through its seat thread's claim, not ADR 0009's project lead lane.

## Addendum: targeted board delivery (2026-12-14)

This follow-up (approved 2026-12-11) cuts the time seats spend rediscovering what others found, without weakening hunt
blind first, and it never adds to a prompt in the middle of a turn. Matching is deterministic, with no model involved
(`relevant` in `domain/swarm.ts`). Migration `0045_swarm_board_delta.sql`.

- **Seat rows.** `swarm_seats.last_seen_seq` is the swarm `seq` up to which the seat has been given the board. It is
  set at invite and moved forward by each delta and by the seat's own `mue board` read. `blind_done` records that a
  worker has hunted blind: it is set on its first `mue swarm wait` or `mue board` read through its claim.
- **Relevant.** An item is relevant to a seat when one of these holds:
  - a path in the seat's target overlaps a path the item's text names (same path, one a folder of the other, a glob,
    or the same file name); a one-word target is a module name, matched against path segments and file-name stems
    (`billing`: `src/billing.ts`); when the item's text names no path, or only bare file names (no folder), the
    adder's target counts too;
  - the item is one of the seat's own (it added it, linked to it, wrote its evidence, verified it, or it is its fork's
    item), or names one of those by ID;
  - the item says one of the brief's `keywords` (a new optional brief field, comma-separated).
- **What a path is.** A word of the text, cut where a URL starts (`scheme://…`, `//host/…`), split into tokens of word
  characters, `.`, `-`, `/` and `*`. A token is a path when it has a slash or a file extension, and is not prose: a
  dotted abbreviation (`e.g`, `i.e`), or a slash pair of single letters (`N/A`, `I/O`) or of prose words (`and/or`,
  `yes/no`). Only a target, which the swarm's managers set, names globs (`*` within a segment, `**` across); a star in
  member text makes no path. Globs are matched by the one matcher the configuration's channel and handle globs use
  (`domain/glob.ts`), without backtracking, with one difference: in a target, `**/` matches zero or more folders
  (`src/**/*.ts` matches `src/x.ts`, `**/*.ts` matches `x.ts`); in the configuration it still needs at least one.
- **What bounds matching** (`PATH_MAX` in `domain/swarm.ts` names them all). Member text: a token over 256 characters is
  not a path, and an item stands for at most 32 paths. A brief: `target` and `keywords` are at most 500 characters each
  (`bad_field` above that); a focus (a target, or a fork's item) names at most 8 paths, a glob over 64 characters is not
  one, and only the first 8 keywords count. An item names a seat's own item by an ID it holds, a lookup. In total, one
  item's match spends at most 65,536 glob steps (glob length × path length, summed), and a glob pair past that is not
  tried. Only a pair that can match is charged: a path that does not start with the glob's literal prefix (before its
  first star) or end with its literal suffix (after its last star) is rejected free, and an item's paths are tried in
  the order it names them, each against every glob. So the budget can drop a real match only when globs that start
  with a star (`**/*.ts`: no prefix to check) meet many long paths that pass both checks; a target's usual globs
  (`apps/mue/src/server/**/*.ts`) find a hit named last among 32 repo paths. A board holds at most 500 items
  (`SWARM_CAPS`). So a slice or a delta costs at most a small constant per item, and no board text or brief can make
  matching costly: 100 worst-case items on both sides take well under 200 ms.
- **Who may see the items.** A slice or a delta quotes items only into a thread in the huddle's channel, or in a channel
  whose readers may all read the board (`boardReader`: the huddle's channel, or the swarm's owner or a seat holder).
  `readable` decides the same per session (the owner in a person's own session, a seat holder through its seat), so
  every member `boardReader` admits reads the board through one of its sessions. Otherwise, as for
  a fork or seat in a wider `--channel`, it says only how many relevant items there are and to read them with
  `mue board`, which the seat may do through its claim.
- **Delta at the turn boundary.** When a worker seat thread is claimed (with `blind_done`), or a verifier's, the swarm's
  state hook posts one engine message into the thread before the offer's prompt is built: "Relevant board updates
  since your last turn". It lists the relevant `swarm.item.*` events with seq above `last_seen_seq` that the seat did
  not make, grouped by item with the most recent first (at most `DELTA_CAP`, 8). Each title and summary is cut short
  and quoted under the FENCE. The post shares the claim's timestamp, so a heartbeat never hands it over as a follow-up.
  Every wake (a brief, a resume, a raise, the queue) goes through a claim, so all of them carry it. A worker still
  hunting blind gets nothing. The lead gets nothing either, since every move wakes it already. Mue has no separate
  wake verb, and an @mention does not wake a seat.
- **Cold-start slice.** `invite` takes `context_slice` (CLI `--context-slice` / `--no-context-slice`, a checkbox on the
  web invite form). It defaults to on for a verifier and off for any other role, and every fork gets one. The seat's
  root then ends with "Relevant prior board items": the relevant items already on the board, most recently changed
  first, at most `SLICE_CAP` (10), quoted. Such a seat starts with `blind_done` set. A fork's focus is its item: the
  paths in its text (or its adder's target), and the item's own ID.
