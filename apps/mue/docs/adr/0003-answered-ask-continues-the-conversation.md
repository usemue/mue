# 0003 · An answered ask continues the conversation

Status: accepted

## Context

A run that takes a `question` exit ends its claim. An answered question needs to return with its question, options and answer, rather than just a summary. When the same agent takes it, continuing the same conversation preserves the run's working context.

## Decision

- **The prompt carries the ask.** An offer whose thread had asks closed since the last claim that
  ran to an exit (lapsed offers, failed launches and runs that ended without an exit do not count:
  they never acted on the answer) renders an *Asked and answered* section with each question, its
  options, the answer, who answered and how (member, deadline default, closed), plus that run's
  last message (its uploaded summary). A summary from a sensitive tree is included only when the
  offered agent is the one that wrote it, as the run views withhold it from everyone else. The
  section is clipped to its own 2.5 KB before the thread text is fitted into what is left of the
  8 KB total; on untrusted threads it is clipped first and then fenced, with a fence longer than any
  backtick run inside, so it always closes. It works on any agent.
- **Resume affinity lasts 24 hours** and is also set when `reply --resume` or an
  elapsed timed wait readies a thread. During it only the agent that ran the thread last is offered
  it. A person's `ready` or `retry` clears it (and a usage-limit pin): the thread is free for any agent
  at once.
- **The wrapper parks, then continues, the conversation.** When a claim ends by an exit and the
  thread is not over, the wrapper keeps its T3 conversation (and worktree) unsettled in
  `parked.json`. If its next offer for that thread has the same run settings (workspace, provider,
  model, effort, runtime mode, worktree, and the sorted names of the secrets offered), it sends the
  new claim's setup and prompt into that conversation instead of creating one. Otherwise, or if T3 no longer has it, it starts fresh and
  settles the parked one. A launch records the conversation it takes over in `state.json` before
  removing it from `parked.json`, so a restart before it is attached gives it back; a continued
  conversation whose launch fails after activation is parked again under the new claim.
- **A continued conversation gets only what is new**. The offer also carries
  `step`, a fingerprint of the step's channel path and title, process text, whole process spec (the
  exits as enforced, not their rendered help, and the prompt budget) and pinned skill, and, when
  the thread's last claim that ran to an exit was this agent's, a `continuation` for that claim's
  conversation: the Start line, a one-line Process note, the messages others posted since that
  claim was offered (less the `**Answer:** …` posts) and the ones they edited since, the root
  included, each marked as edited with its current body (an untrusted root fenced as in the full
  prompt), in the order they changed, the *Asked and answered* section without the asking run's
  summary, and a one-line Finish pointer. Beyond the last ten such messages it points at
  `mue thread`; the conversation's earlier turns are trusted to hold the rest, compaction included. The wrapper records the `step` it sent with
  the conversation, parked or not, and sends the continuation, behind a short preamble with the new
  token, only when it continues the conversation of claim `continuation.after` and the step is
  unchanged. Otherwise (another step, a re-pin that changed the text, a record parked before this
  field, a fresh conversation) the full prompt goes as before.
- **A fast answer waits for the asking run.** The answer can bring the thread back while the
  asking claim's run still winds down in T3 (the server counts only open claims against capacity,
  so with capacity 2 or more the offer arrives at once). Before choosing its conversation, a launch
  looks for another tracked claim on the same thread, confirms from the server (the per-claim
  heartbeat status) that it ended by an exit into a wait, and waits up to a minute, well inside
  the two-minute offer window, for T3 to report that run idle. It then finishes it (summary up,
  conversation parked) and continues it as above. The heartbeat and the launch share one finish
  per claim, so an entry is never finished, parked or settled twice. If the run is still going
  after that minute, the launch does not start fresh: it leaves the offer to lapse, affinity
  brings the thread back to this agent, and the next heartbeat interrupts the wind-down (rather
  than after its usual ten minutes), so at most one lapse is spent on it while T3 answers. A
  conversation T3 no longer has (404) is not waited for: the old claim is finished at once and the
  launch starts fresh, with no lapse. Only while T3 cannot be read at all may each re-offer wait
  its minute and lapse, for at most the ten minutes the heartbeat keeps tracking the old claim.
  An entry acts on its conversation only while it still owns it, so an old claim retired during a
  heartbeat's T3 read never interrupts the run its successor started there.
- **The prompt may lack the asking run's summary** when the answer lands before the wrapper
  uploaded it, since the server renders the prompt at offer time. A continued conversation does
  not need it (the run's own turns are there). A fresh fallback on that path (changed run
  settings, or T3 lost the conversation) gets the question, its options and the answer, without
  that summary; an offer that lapsed and came back is rendered after the upload and has it.
- **The server says when to let go.** Each heartbeat lists the parked claims; the reply's
  `release` names those nobody will continue: the thread is over, another agent or a person took it,
  or it is ready and the affinity lapsed. The wrapper then settles that T3 conversation, keeping
  the record (marked releasing) until T3 confirms or no longer has it, retried each heartbeat for
  up to a day. A thread still waiting for its answer keeps its conversation however long the answer
  takes.
- **Every conversation not parked is settled, however its claim ended**. It
  goes through the same releasing record: the run's capture (ADR 0006) is queued first, then the
  settle, each retried every heartbeat and after a restart. The capture is given up, unread, once
  its upload window closes (23 h after the run ends, inside the server's 24 h); the settle after a
  day. A conversation T3 no longer has, or was never asked to create, is dropped at once.

## Consequences

- A continued run's transcript (uploaded with its claim) includes the earlier claim's turns. Each
  claim records the secret names it was offered, and every claim write (upload, message, exit) is
  redacted with the names recorded on all claims of its conversation (same thread, same T3
  conversation), every stored version of each value, plus the thread's current pin. A repin, a
  rotation or a removed definition between delivery and upload therefore cannot unredact it.
- If the agent that asked is offline, draining or at capacity, an answered thread waits up to 24
  hours before another agent may take it.
- Server and wrapper changes are additive: an older wrapper sends no `parked` list and opens fresh
  conversations as before.
