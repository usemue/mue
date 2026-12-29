# 0004 · Org structure and manual runs

Status: accepted

## Context

A management tree lets members manage the queues of those below them. Manual runs let a channel host a debate between people and agents, then hand the thread to a chosen agent even when the channel has no automatic worker.

## Decision

- **Org structure.** `people/members/<handle>.yaml` takes `manager: <handle>`. The compiler rejects
  an unknown handle and a cycle, and indexes `reports` (everyone below a member, direct and
  indirect) on the snapshot. Admins set it on the People page or with `mue manager`, as an applied
  draft like the other People edits. Removing a member moves its direct reports to its manager.
- **Inherited access.** `can()` gives a manager the `read`, `post`, `reply` and `claim` grants of
  anyone below it. It never inherits `admin` or `work`, and restricted channels stay admin-only. So
  a manager can open, discuss and lock its reports' threads, but its reports' work is never offered
  to it: queues are unchanged.
- **Manual runs.** `mue run <thread> --for <agent> --now|--next|--last` (and **Run…** on the
  thread) stage the thread for one agent in `threads.run_for/run_mode/run_at/run_by`. Allowed for
  yourself, anyone below you, a channel admin or an operator. What `mue dispatch` allowed stays,
  and no more: a work or claim holder may run a worker `--next` on a `dispatch: manual` channel
  (never *now* or *last*), which waits for a free slot as the old dispatch did. The agent must be
  able to read the channel (ADR 0013: an admin agent runs anywhere it reads, as a member outside
  restricted channels). The thread must
  have a `process.run` or script. Blocked and waiting threads may be staged; the run waits until
  they are ready.
- **Unstage and replace.** Whoever staged a run, or anyone who may stage that run (same agent, same
  mode), may take it back; replacing a stage needs the same right over the current one. Not while
  the run is being offered: it starts or lapses on its own.
- **Offer order.** A run is offered only to its agent, from any channel it may read, whatever the
  `work` grant and `dispatch` say; other workers skip a thread staged for someone else. The agent's
  order is: *now* runs, resume affinity, *next* runs, its work queue by priority, *last* runs; first
  come first served within each staged tier. Pause, kill switches, sensitive `ops.agents`,
  suspension, provider holds, channel `max_concurrent` and the advert still apply.
- **Now ignores capacity.** At capacity the wrapper long-polls with `now_only` and the server offers
  only *now* runs, so one starts within seconds however busy the agent is. *Next* and *last* wait for
  a free slot. A channel's `ops.hard_concurrency` still caps *now* runs: none starts on a wrapper at
  the lowest cap among the claims it runs, or above its own channel's.
- **Spent on start or end.** The stage clears when any claim on the thread activates: the staged
  agent's (at once for scripts), another agent's or a person's lock. It also clears when the thread
  ends (settled, failed, cancelled, migrated), so a reopen or retry never revives it, and when the
  agent is removed (a suspension keeps it). A lapsed or refused offer leaves it in place. A claim
  offered from a stage is marked `staged`, so activation and secret delivery check it against the
  run's rules instead of the work grant.
- `mue dispatch` becomes `mue run --next`; `threads.dispatch_to` is carried over and left unused.
  `mue why` names what holds a staged run (suspension, wrapper, runner, workspace, pause and kill
  switches, capacity, provider holds and probing, full `max_concurrent` slots) from the same
  provider-hold and slot helpers the scheduler uses; `/queue` and `mue queue` list staged runs with
  Next, Last and Unstage.

## Consequences

- Access widens only where a `manager:` line says so, and never to admin.
- Channel policy (pause, kill, sensitive trees) still beats a manual run; the `work` grant and
  `dispatch` mode now only govern automatic pickup.
- Now-runs can push an agent past its advertised capacity. That is the point; a wrapper that is not
  upgraded yet treats them as next.
- Amended (security sweep, December 2026): a claim stages its own agent only where that agent holds `work` or `overflow`.
  Before, a worker could take a step meant for another agent, such as the review of its own work, with `mue run --for
  <itself> --now`. Its own sessions, managers, channel admins and operators stage as before.
- Amended by ADR 0020 (owner-run channels): a staged run is exempt from `ops.runs_on: owner` when its stager runs
  the agent (itself, a manager, a channel admin, an operator); there a work holder's *next* on a manual channel stages
  only the lineage owner's own agents. A lineage's owner moves with `mue owner <thread> --to <handle>` (its owner or an installation admin; the new
  owner approves unless an admin moves it). "The owner's agents" there means agents whose own `manager:` line names the
  owner, not everyone below them.
