# 0010 · Unfinished runs are held, not failed; failed threads are listed everywhere

Status: accepted
## Context

Repeated unfinished runs can leave work stopped without telling its owner. Counting failures over a thread's whole lifetime also penalizes unrelated runs. The system needs a consecutive-run guard and visible recovery actions.

## Decision

- **An unfinished run never fails a thread.** `run_ended_without_exit` (the run stopped without an
  exit) and `run_failed` (the run itself errored) are treated the same: the claim ends, the thread
  keeps its resume hand-off and goes back to `ready`.
- **The guard is a hold for a person, not a failure.** After 3 unfinished runs in a row
  (`UNFINISHED_HOLD`), the thread goes to `waiting` with a blocking question to the lineage owner
  (the usual `addressee` fallback: the `owner` role when there is none). It sits under Decisions in
  their Needs me. Answering puts it back to `ready` on the same agent, and the answer reaches the
  agent with the hand-off (ADR 0003). The person can also cancel it or mark it failed from the
  thread.
- **"In a row" is counted back from the latest claim**, since a person last moved the thread to
  `ready` (a `thread.state` event to `ready` with an actor: an answer, `ready`, `retry`, `reopen`,
  a release, a resume):
  - an unfinished run that posted no reply counts, and so does a started run whose ephemeral wrapper
    was pruned without a person (the sweeper, a terminate bye: ADR 0014);
  - a run that posted a reply made progress, and any other end (an exit, a limit, a permanent
    wrapper's host shutdown, a kill, a release) breaks the count;
  - a lapsed offer never ran, so it is skipped, as is an offer pruned with its wrapper;
  - a run whose wrapper's provider could not sign in (`auth_failed`, from an `auth_hold` report) is
    skipped too: neither counted nor a break, since it says nothing about the thread;
  - a run whose `prepare.sh` was cut short because its wrapper stopped or restarted (`prepare_interrupted`) is
    skipped as well. Three of those in a row hold the thread the same way (ADR 0029).
  The limit stays 3 and stays in the server, as before. It is a guard against a relaunch loop, not
  a workflow rule, so it is not channel configuration.
- **The other failures are kept as they are**, because each is either a channel's policy or not a
  run that might finish next time:
  - `launch_failed` (5 lapsed offers in a row: no wrapper starts the run; a claim that starts, or a retry, resets the count);
  - `lost` and `killed`, when the channel says `ops.on_lost: fail`;
  - `script_error` (a script step failed; the channel's `on_error` fallback still opens). A script
    cut short by its wrapper stopping (SIGTERM or SIGINT: its process group is stopped and reported)
    or restarting (a script claim left in `state.json`) is reported `wrapper_restarted` instead, and
    is not the script's failure: the claim ends `wrapper_restarted` and the thread goes back to
    `ready` with `resume.restarts`. Two in a row at most (`WRAPPER_RESTART_REQUEUES`, a relaunch
    guard like `UNFINISHED_HOLD`, so not channel configuration); the third is a `script_error`, in
    case the script takes its own wrapper down. A channel with `ops.on_lost: fail` fails it at once
    (`fail_reason: wrapper_restarted`, no `on_error` fallback, as for `lost`). On a stop, a script
    gets 30 s after SIGTERM to stop what it started before its process group is SIGKILLed (more than
    the shipped step scripts' own 20 s and 10 s, within systemd's 90 s stop timeout; 5 s under an
    ephemeral wrapper, for ECS's 30 s). Processes it moved to another session or process group are its
    own job. A wrapper that dies hard (SIGKILL, an OOM kill) stops nothing: its next start requeues
    the claim, and the rerun can run next to the orphaned group;
  - a `fail` exit, and an operator's Mark failed.
- **Every failed thread is listed in one place.** `GET /v1/failed` (`threads.failed`) returns the
  failed threads of every channel the viewer can see, newest failure first (at most 100, with the
  total, counted apart from the page; `limit` is a whole number from 1 to 100, anything else is a
  422). A thread already followed up by a successor (reworked) is left out, as `retry` refuses
  it. Each row has its channel, title, `exit` and `fail_reason`, when it failed (its `thread.state`
  event to `failed`), its last post, whether the viewer may retry it, whether the retry re-pins,
  and why not when they may not.
- **One retry verdict.** `retryVerdict` (in `work.ts`) answers whether this viewer may retry a
  failed thread, and why not, with the checks `retry` makes: authority (an operator, a channel
  admin, or a claim scoped to the thread with `retry` or `retry_repin`), an experiment-router
  channel, and successors or started (not `blocked`) dependents (`followUps`). The failed listing
  and the thread page (`can.retry`, `retry_why_not`) both show it; `retry` checks again in its
  transaction. A thread with started dependents stays listed, with "rework it instead". A scoped
  claim also sees the failed threads its grant names.
- **Whether the retry re-pins is per viewer.** `retry --repin` needs repin authority of its own
  (a channel admin or an operator) or a claim scoped with `retry_repin` (`mayRetryRepin`); a project
  lead's retry, or a scoped `retry`, never re-pins. `retryRepins` (in `work.ts`, the verb's rule)
  answers whether this viewer's retry re-pins: the configuration moved on since the thread was
  pinned, and the viewer may re-pin it. The failed list's `repin` and the thread page's
  `can.retry_repin` are that fact. The web sends `repin: true` only when it is true (`retryRequest`),
  says "Goes back to ready." otherwise, and the batch picker offers its --repin box only when some
  selected thread's retry may re-pin (and re-pins only those). `mue failed` marks those rows
  `[--repin]`.
  - **Web:** a Failed section in Needs me, with a jump link and Retry on each card, and a Failed row
    with a count in the sidebar while there are any. A failed thread's page says why it failed and
    offers Retry, not only in its options menu.
  - **CLI:** `mue failed`, or `mue threads --state failed` without a channel. `mue doctor` counts
    `failed_threads`.

## Consequences

- A thread whose agent keeps ending its turn early now waits for its owner instead of failing.
  Work that stops is in someone's inbox.
- Failed threads stay listed until they are retried, reworked or cancelled.
  - **Cancelling clears a failed thread**, for threads that failed for good and need nothing more. `cancel` accepts a `failed` thread
    (`failed` → `cancelled`), with the usual cancel authority: an operator, a channel admin, a claim
    scoped with `cancel`, or the lineage owner. `--cascade` also cancels its open successors and
    dependents. This is a state change, not a dismissed flag, so there is no new column. The thread
    keeps its `fail_reason` and its `failed` event. Cancelled is final: `retry` refuses it, but
    `rework` still works. Each row of the failed listing says `can_cancel`. The Needs me card offers
    Cancel next to Retry, and also when Retry is refused. The thread page offers it too. A plain
    cancel does not close an open system follow-up (Blocked on failed, a `script_error` fallback):
    cancel that the same way. `--cascade` does close it along with the rest, because it is a child
    of the failed thread.
- Threads failed under the old rule (three unfinished runs over their lifetime) are listed with
  the rest. A retry clears their count, because it is a person moving the thread to `ready`.

## Residual risk

- Any reply resets the count, as asked ("a run that makes progress or posts a reply doesn't
  count"). An agent that posts a reply on every run and never takes an exit is relaunched for
  ever. A possible ceiling: hold after N unfinished
  runs since the last person action, replies or not.
