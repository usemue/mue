# 0014 · Fleet wrappers: many ephemeral wrappers of one worker-class agent

Status: accepted

## Context

Identical worker containers (ECS tasks) should boot, work a queue and vanish when the service scales in. Each needs a
credential that is stable enough to live in a secret store, and that stays easy to change. Making each container its
own agent member (a delegate) would mean teaching every authority check that a delegate counts as its parent, and
would write a configuration revision on every boot. ADR 0002 kept the machine side of an agent (advert, drain,
capacity, claims, affinity, provider holds) in `hosts` and `claims.host_id`, apart from its authority (the member). So
the split can come back on the machine side only, where nothing about authority changes.

## Decision

- **A worker class is an ordinary agent member** with `fleet: { max, offline_after }` in its member file. `max` is the
  most live ephemeral wrappers at once. `offline_after` (default `2h`, at least `1m`) is how long one may go unheard. It
  has the member role (never owner or admin), explicit `work` grants and a `manager:`. It is never a project lead
  (`leadAssignment` refuses it). Creating one or raising `max` is a `people/` change, so admins only.
- **A wrapper is a `hosts` row of its own** (`hosts.id`). Every existing row became its agent's **permanent** wrapper
  with `id = member_id` (migration 0033), so every `claims.host_id`, `threads.resume_host_id` and
  `provider_holds.host_id` already written still names it. A host ticket still enrols that permanent wrapper. A host
  session names its wrapper (`sessions.host_id`).
- **Per wrapper:**
  - `host.hello` and `host.bye` touch only their own row;
  - `offer` reads that wrapper's advert and drain, and its class's provider holds (below), and counts its capacity as its own live claims; a
    channel's `ops.hard_concurrency` caps that wrapper too, *now* runs included, counting the ended runs it still
    winds down;
  - resume affinity pins a thread to the wrapper that ran it;
  - heartbeat, activate, started, report, secrets, transcripts and files check that the claim is this wrapper's.
  Channels, grants, `work_filter`, the ADR 0013 cap and suspension stay the member's, so every wrapper of a class has
  exactly the class's rights, and loses them with it.
- **Class token.** `mue fleet rotate <agent>` (`fleet.rotate`) mints a reusable token. It is shown once, and only its
  hash is kept (`fleet_tokens`). It replaces the live one at once: there is no grace period. `mue fleet revoke <agent>`
  (`fleet.revoke`) revokes it. With `--live`, it also prunes every live ephemeral wrapper of the class. Suspending or
  removing the member who made it revokes it too, and leaves the wrappers as a rotation does. Suspending or removing the
  class itself also revokes it, and prunes its ephemeral wrappers. A restore does not bring it back: rotate for a new one.
  `mue fleet kick <wrapper>` (`fleet.kick`) prunes one. All three are open to installation admins and to anyone above
  the class in People (ADR 0004, 0005), a lead session included, and never to a claim: one predicate,
  `mayManageClass`, which the verbs and the People view both use. Token management also needs `fleet:`; a kick does
  not, so the live wrappers of a class whose `fleet:` was taken off can still be ended. The members view gives the two
  facts apart: `fleet.manage` for the token, and `kick` on each ephemeral wrapper. The People page has the same
  controls on the class's card, and lists every live ephemeral wrapper of an agent, whatever its configuration now.
  `mayManageClass` also gates clearing a provider hold (`mue hold-clear`, ADR 0017), on any agent's wrappers, an
  ordinary agent's permanent one included.
- **Enrolment.** `host.enrol` with `class_token` (`mue host enrol --class-token …`, or `MUE_CLASS_TOKEN`) checks the
  token's hash and that the class is a worker class and not suspended. Under the agent's row lock, the lock rotate and
  revoke take, it reads the token again (`for update`, so the lock order is member, then token, on every path) and
  checks that fewer than `max` ephemeral wrappers are live. An enrolment queued behind a rotation or revocation so meets
  it committed, and is refused (401 `token_invalid`). It then creates an **ephemeral** row (`ephemeral`, `leads =
  false`, its `offline_after`) and a host session bound to it that lasts 7 days and never slides. `host.hello` tells the
  wrapper what is left of it (`session_expires_in_s`). Two hours before the end the wrapper takes no new offers, and
  once it owes the server nothing (its claims done, their uploads and releases acknowledged, and the capture of any
  parked conversation T3 refused, which it then releases and retries each heartbeat; 10 minutes before the end at the
  latest) it terminates as on SIGTERM and exits 0, so its `max` slot is free for its replacement. A goodbye that fails
  on the network, a timeout, a 5xx, 408 or 429 is retried each heartbeat until the session ends; a 401 `unauthenticated`
  ends it as lost, and any other 4xx ends it as recycled at once. A 401 `unauthenticated` from its offer poll or
  heartbeat (its session expired, or it was kicked, revoked or pruned) stops it, exiting 77; a permanent wrapper keeps
  retrying. Failed class-token enrolments are rate-limited per client (10 a minute, in memory, at most 10 000 clients
  kept). The client is the socket peer. When that peer is on loopback (Caddy in front of Mue), it is the last
  `X-Forwarded-For` hop, the one the proxy appended; what a client writes there itself never chooses the key.
- **Lead isolation.** Leads' wakes and the agent's lead session (ADR 0009) belong to a wrapper with `leads`. An ephemeral
  one is refused both (403 `ephemeral_wrapper`), and `host.hello` tells it `lead_lane: false`. Issuing it a lead session
  would revoke the permanent wrapper's.
- **A worker class never leads.** One predicate, `isWorkerClass`, is asked where a lead's state is used, not only
  where a lead is named: `leadAssignment` refuses naming one (`lead_fleet`); lead admission (`leadAdmits`, so offer
  selection, activation and every heartbeat of a wake) refuses one (`lead_fleet`); and `agentSession` issues it no lead
  session (`not_a_lead`). So `fleet:` added to an agent that already leads a project needs no compile rule. Its
  pending wakes are never offered, a live one ends at its next heartbeat (`lead_revoked`), and its permanent wrapper
  gets no lead session. The project page says why (`lead_fleet`) until someone else leads it.
- **Pruning** (`pruneWrapper`) ends a wrapper for good and keeps its row (`pruned_at`) for history:
  - it revokes the wrapper's sessions;
  - it handles the wrapper's live claims by who pruned it. After a person's prune of the wrapper (kick, revoke
    `--live`), they end, and their threads go back to the queue, or fail where the channel's `on_lost` is `fail`.
    Suspending or removing the class (`endMemberWork`) ends every live claim of the agent first, and its threads go
    back to the queue whatever `on_lost` says, as for any suspended or removed agent; its wrappers are then pruned with
    nothing left to end. Removal does this in configuration activation, so a People remove and an ordinary draft that
    deletes the member file end the same way. An automatic
    prune (the sweeper's, or a terminate bye) is the lost-run case that `on_lost` governs:
    - `hold`, the default, keeps a run that started as its thread's claim, stale, for a person, as the stale-claim
      sweep holds a lost claim (`claim.held`; a release puts it back);
    - `requeue` sends it back to the queue;
    - `fail` fails it.

    An offer that never started goes back to the queue, or fails under `fail`. An automatic prune of a started run
    counts as an unfinished run (ADR 0010): after three in a row the thread is held for a person, so a run that takes
    its own container down is not relaunched forever. A permanent wrapper's `host_terminating` report stays a host
    shutdown, which breaks that count;
  - it clears resume affinity pointing at the wrapper. Its class's provider holds stay (below). Nothing gives the affinity back: an answer,
    a resuming reply or an elapsed wait gives no affinity to a pruned last wrapper (the thread is free for any other at
    once), and a late `limit_hold` report from one records no hold or affinity. A person's `ready` or `retry` clears
    resume affinity on any wrapper, pruned or not;
  - it emits `wrapper.pruned`.

  Pruning happens:

  | When | End reason |
  |---|---|
  | The sweeper finds a wrapper unheard for `offline_after` (or never heard since it enrolled) | `wrapper_pruned` |
  | An ephemeral wrapper's own `host.bye` with `reason: "terminate"`, which its wrapper sends on SIGTERM or SIGINT (ECS scale-in), or on its own before its session ends | `host_terminating` |
  | Revoke `--live` | `fleet_revoked` |
  | Kick | `wrapper_revoked` |
  | Suspending the class | `suspended` |
  | Removing the class (People remove, or any draft that deletes its member file) | `removed` |

  A permanent wrapper is never pruned. Its `terminate` only drains.

- **A wrapper may stay for less than its session.** `mue host run --once` takes one claim, and `--idle-timeout` ends a wrapper with nothing
  to do for that long. Both end as a recycle does: no new offers, everything owed delivered, `host.bye terminate`, exit 0. So a machine per claim
  needs no protocol of its own, on any backend.
  - *No offer is lost:* idleness is judged between two polls, and an offer whose answer never arrived goes back to the queue with the goodbye.
  - *An offer it cannot launch is reported* as `run_failed`, with either option. A wrapper that stays lets it lapse, and lapses are counted; one that leaves first
    would put the thread back uncounted, and start a machine after another. An offer refused because its thread's last run here still winds
    down did not fail: it lapses, or goes back with the goodbye.
  - *A permanent wrapper refuses both.* It keeps conversations for their answers.
- **Mue says how many machines are worth starting, and starts none.** `fleet.demand` (`mue fleet demand`, the People page) gives each class's live and busy
  wrappers and the ready threads a new one would be offered, by environment (ADR 0029). A launcher outside reads it, so no cloud's SDK or credential
  is in the server.
  - *It is offer()'s own selection* (`offerScope`, `offerCandidates`, `offerSkip`), asked for a wrapper with no advert, up to each channel's free
    slots. A second rule would drift from the first.
  - *Without an advert* the server cannot know the providers and workspaces of a machine that does not exist, so it counts them all and names them
    (`needs`). The last wrapper's advert was the alternative. But a class that never ran has none, and after an image gained a provider the old one
    would say no demand for ever.
  - *Its holds are the class's* (next point), so a provider that is held counts nothing, and one that is probing counts one run.
  - *No new right.* Any member reads it, for threads in channels they can read, as `mue queue --member`. A launcher is an ordinary member with
    `read` on the class's channels.

- **A provider hold is the class's, not one machine's.** A class's ephemeral wrappers start from one image with one set of keys, so a usage limit or
  a failed sign-in (`limit_hold`, `auth_hold`) that one meets, the next would meet too. `provider_holds.host_id` names the holder (`holderOf`): a
  permanent wrapper by its ID, and all of a class's ephemeral ones as `class:<member ID>`. Everything that reads, renews, lifts or clears a hold asks
  for the holder: the offer, `fleet.demand`, `mue why`, a stale claim's revival, the growing wait after repeated limits, and `hold-clear`.
  - *It outlives its machines*, however they end, and so does its sign-in notice. A run that gets through, or a person, lifts it. When the class is
    suspended, removed or no longer one, and has no live wrapper, the sweeper drops it.
  - *One run probes for the whole class.* Its wrappers take turns on the hold's row when they ask for work, so two never probe together.
  - *A permanent wrapper of the same agent keeps its own holds*: it may be signed in to another account.
  - `members` gives them as `class_holds`, there with no wrapper live too. `hold-clear --wrapper class` names them, and so does the ID of any
    ephemeral wrapper of the class, a gone one's included.
  - *Containers that each have their own login* are held together too. Give each account a class of its own.

## Consequences

- A leaked class token gives at most `max` wrappers with the class's own rights, for at most a week each. Rotating it
  stops new ones at once, and revoking it with `--live` ends the live ones.
- A host kill switch (`--scope host`) covers every wrapper of the agent. There is no scope for one wrapper yet: kick it.
- Not built yet:
  - `mue why` per wrapper (it judges the agent's most able wrapper);
  - provider holds per account (a class whose containers each have their own login is the case they fit);
  - purging old pruned rows;
  - attestation.
- An ephemeral wrapper never upgrades itself in place: a new version is a new image.
