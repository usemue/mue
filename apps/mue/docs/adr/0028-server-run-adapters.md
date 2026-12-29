# 0028 · Server-run adapters: leads and work on Factory and Devin

Status: accepted (Unified agent runners, steps 9 to 11). What is said of a vendor in general was written for Factory; "Devin" below says
what differs there.

## Context

A lead (ADR 0009) wakes only while a wrapper of its agent's is on. Leads should also run with no machine of ours: on
Factory first, Devin next. [ADR 0023](0023-run-adapters.md) made the adapter part of a run. This one says what an
adapter is that `mue-server` drives itself, and how a lead on a computer we do not control acts in Mue.

A prototype proved it could work, with five defects: a claim's token in the vendor's conversation, presence written
whether or not the vendor answered, no ceiling on access, one loop for every session, and paid sessions lost in a crash.
Each is answered below.

## Measured on the live API (2026-12-26, `gemini-4-neon`, medium)

- **A session survives its computer's pause.** A computer made with `keepWhenIdle: false` paused itself about 6 minutes
  after its last turn. Its old session then took a message with no resume first, in 3.8 s, and still knew what it had been
  told. Reading a session does not wake its computer. So a session is kept, and a new one is the exception.
- A computer is ready in about 11 s.
- The first turn of a session cost 20,995 credits, most of it Factory's own context. Later turns cost 5,849 and 9,755. The lab
  measured 20,000 for a first turn (69,000 with Opus 5.5) and 1,000 to 6,000 for later ones. So a lead keeps one session.
- A bad key is `401`. A session or computer that does not exist is `404`. A session outlives its computer: it can be read,
  and a message to it is `503`.
- At autonomy `medium`, `curl … | sh` asks for approval. **Declining ends the turn without a word.**
- A model that does not exist is taken without an error.
- Not known: how Factory answers when credits run out (`402` is documented, with no meaning given), and its rate limits.
- **To check on the first live lead:** whether one message of an agent's can hold both text for people and a tool call. The
  adapter reads a message with a tool call as no reply, so such text would not be posted. And whether a session's credits
  grow during a turn or only at its end: a budget is held within a turn only as closely as they do. And whether a session leaves
  them out until its first are reported: Factory's reference says the field "appears on sessions that have reported
  usage".

## Decision

**A runner** is one account at a vendor, in `ops/runners.yaml` (installation admins): its adapter, the secret with its API key,
the agents it runs (an agent has at most one runner), what it offers (`runs`, `workspaces`), the vendor's
environments by Mue names, a `runtime_mode` ceiling, a `capacity` and a `max_budget`, where the last two also take `unlimited`. A
worker class cannot be listed, nor a person's own agent: those go to the runner `own_agents.hosted` names (ADR 0027, "Hosted
assistants"), which has a row only for each that runs there now. Unknown keys are refused.

**An adapter** (`src/server/runners/adapter.ts`) starts a session with a prompt, sends, polls, stops, finds a message by a mark
in it, and may keep computers. It holds no state and knows nothing of Mue; nothing of a vendor is outside its file.
`test/runner-contract.ts` is the suite each one passes. T3 Code stays behind the wrapper protocol.

**To the rest of Mue a runner is a wrapper.** It has a `hosts` row of its own per agent (`hosts.runner`), so admission, trust,
inputs, timers, the retry pause and continuations (ADR 0009) are the same code. An agent may have a machine too: the run says
which of the two takes a wake, and a cloud run only ever matches a runner, whatever a wrapper advertises. It
takes leads' wakes, and channel work when it has `work:` ("Work" below).

**One loop, one task per lead.** One node runs it, under a lease in the database (`runner_lease`) that each pass renews
for 90 s. It is a row and not a session lock, so no connection is held between passes, and losing one does not lose the
loop. After a restart the leads wait until the old lease has run out. A task that outlives the lease asks a vendor for
nothing new, and changes a session's row only as it read it, so two nodes post no reply twice. The loop passes every 3
s. A pass only touches the database: it renews leases, takes new wakes up to `capacity`, and starts at most one task per
lead thread. A free slot goes to the agent that was given one longest ago, and a new agent counts from when it came. This is
fair between wakes only: what is written during a wake joins it and starts its turn's time again, so who writes in every turn
keeps the slot. A lead that waits for one says so on its project, in `mue agent` and in `mue why`, as a wait and not a fault.
Vendor calls (30 s at most) happen in the tasks, so one that hangs holds up no other lead and no lease. A
turn may take 60 minutes. Time in which nothing looks after it, more than a minute at once, does not count: the runner is
blocked, or no server runs. For the same reason the sweep never takes a runner's wake for lost: the loop goes on with it.

**Saved before it is done.** What a session is to be told, and a computer's name, are stored before the vendor is called. Each
message holds its wake's or its own ID, so after a crash or a lost answer the loop asks the vendor whether it arrived, and
finds a computer by name. A reply is posted in the same transaction as the cursor past it, and a message sent during a
wake becomes one of its inputs in the same transaction that notes it as given. An approval prompt is noted before it is
declined: one that is not open any more the next time was declined, whatever became of the answer, and the lead is told.

**A computer per lead thread**, paused when idle, deleted when the project is concluded or gets a lead that this
runner does not run. The Mue
thread is the memory: when a session or computer is gone, or the run changed, the next one gets the whole lead prompt.

A computer that fails to start is deleted before another is made: when the vendor does not delete it, Mue keeps its row
and asks again a minute later. When that fails too, or two computers in a row did not start, the wake ends and says so,
and each later wake tries again.

**A wake can end while the vendor is asked**: a stop, or its channel turned sensitive. Just before a computer is made or
woken, and before anything is sent, the loop looks whether the wake still goes on. A text already on its way cannot be
called back: its session is put on record when the vendor answers, and stopped then. A session row is closed only once
that is done, so a stop that fails, or a start whose answer was lost, is followed up by a later pass or another node.
What a lead says after its wake ended is not posted: the next wake gets the same messages.

**One `reachability()`**: `online`, `resumable`, `provisioning`, `blocked`, `offline`, `failed`, `gone`, for a wrapper and a
runner alike.
A runner's row is heard from only when its vendor answered with the key (a free call each minute). A missing or refused key, or
an account without credits, blocks it: no wake is taken, one under way waits with its lease kept, administrators get
one notice, and it lifts by itself.

**Access.** Mue's runtime modes are Factory's autonomy: `approval-required` off, `auto-accept-edits` low, `auto` medium,
`full-access` high. A lead whose channel asks for more than its runner's ceiling does not start, and its page says so. One
whose channel asks for nothing gets the ceiling. An approval prompt is declined, since nobody sees it, and the lead is
told what was declined; the fourth in one wake ends it. Nothing of a sensitive channel goes to a vendor.

**The runner key and a wake's pass** (chosen 2026-12-25). Factory has no secret for one computer: every droid of an
organization reads all of its secrets. So what a person pastes there opens almost nothing:

- `mue runner-key <runner>` makes the runner's one key, shown once, to paste as `MUE_RUNNER_KEY`. It is no session.
- A message to the lead names its wake, and a one-time code that is nowhere else but in this server's record of that
  message until it is given (chosen 2026-12-27). `mue redeem <wake>.<code>` swaps the key, that ID and the code for the
  wake's **pass** (`claims.redeem`), if the wake runs on that runner now. A wake's pass is handed out once. A try
  without the code, and a second one, are refused and administrators are told; a wrong code spends nothing.
- Why the code: a wake's ID is on its thread's page, which everyone who reads the lead channel sees, and with hosted assistants
  any member can have a droid read the key out. The two together would have let them take somebody else's wake. The code opens
  nothing without the key, and nothing twice, so the vendor's conversation still holds no credential.
- The pass is the agent's lead session (capped, ADR 0013) bound to that wake: it needs no `Mue-Lead-Wake`, and refuses
  another's. It stops when the wake ends, when the runner is stopped, or one hour after the wake's lease lapsed.

What is left: whoever can read another lead's session at the vendor before its lead ran the command could take that wake with
the key. Whether a droid can read other sessions of its organization was not checked. Keep one Factory organization, so one
runner, per trust level.

**A stop switch per runner.** `mue runner-stop`, or Stop on Operations: its leads' runs end, their passes stop at once, and
messages wait until it is started again.

**Budgets.** `max_budget` is what a runner's leads spend together in a calendar month (UTC), and a lead channel's
`process.run.budget` (`max`, and `warn_at` below it) what each lead there spends in one, on any runner. For
work the same key counts per claim ("Work").

- *Counted by Mue.* Each poll says what a session spent so far. The difference to what is on record is added to the month it is
  read in (`runner_spend`), in the transaction that records it, so a restart or a second node counts nothing twice. A stopped
  session is read when it is stopped and at each pass for a minute after (`runner_sessions.reread_until`), since a vendor may say
  only then what its last turn spent. The first answer after that minute is the last; without one it is asked for a day. What
  stays uncounted: what a vendor says later than that or never, which blocks nothing, and what it had not said yet of a session
  whose thread is deleted, whose runner is taken out, or that a lead lost with its computer. Factory
  stops none for us, so a limit is passed by what is spent between two looks: some seconds, or up to 90 after a server restarts,
  until the old lease has run out.
- *Whole numbers*, in what the vendor counts. So a vendor that takes a limit of its own (Devin's `max_acu_limit`) is given one, by a
  parameter of `start` ("Devin").
- *Judged at each pass*, on what is stored and the configuration as it is then. A new month or a raised limit lifts everything
  by itself, notices included. Past a limit a session is given nothing more: a turn that is over ends as any other, else it is stopped.
- *`warn_at` tells the lead itself*, in a digest of its own that does not wait for `feed_every`: in the wake under way, or in a
  new one. *`max` does not wake it*, since that spends more: its project's owner gets a notice (administrators, without an
  owner or when the owner is suspended or may not post in the lead channel; it follows such a change) and the leads
  above it a digest, under the rules of a feed. `lead_budgets` holds what was told last, so each is told once.
  A new wake's prompt repeats of these digests only what still holds, with the numbers of then.
- *A runner over `max_budget` is blocked*, and administrators get its notice. Its wakes end, where every other block leaves
  them waiting: its account still answers and would go on spending.
- *A spend that is not shown* blocks a runner that any budget applies to. One poll without it in a running turn proves nothing: it
  may only not be reported yet. It counts as hidden when a turn is over and a minute later it is still missing
  (`runner_sessions.unshown_at`), or when a session that showed it stops doing so. The block lifts once the session it was missed on
  shows it, or no budget is left. A lead stopped because it went away is not stopped for that again until a wake of it finishes, and
  a work thread not until a claim of it takes an exit. So a
  vendor that shows it only between turns would still have every second wake of a lead stopped, and with it the runner's other
  wakes under way, each going on in a new session. Factory's reference suggests that a spend once shown stays. What is
  spent in a turn that shows nothing is seen only after it.
- A channel's budget goes with its adapter, as `options` do: the same number is another amount elsewhere. Where nothing counts
  (T3 Code) it is refused, so nobody relies on a limit that is not there.

**Work** (step 10; chosen on 2026-12-27). A runner with `work: { capacity, budget: { max } }` takes its agents' work claims
through the same `offer` as a wrapper, so grants, priorities, slots, affinity, overrides and reroutes are the same code. Without it
a runner takes none, so nothing changes for one that is there already. `capacity` (1) is beside the leads', so that hours of work
never keep a lead waiting, and `budget.max` must be written, as a number or as `unlimited`.

- *A computer per thread*, as a lead has one, made from the channel's `run.environment` (a name in `environments`) or else the
  runner's. It is kept while the thread waits, so an answered question goes on in the same session with its files there, and deleted
  when the thread is finished or nobody worked it for 7 days. One computer per environment, shared by claims, was the plan. But a
  claim's token is in a file there, Factory documents nothing that keeps one session from another's files, and `mue` keeps one
  login per computer. A new computer for each claim would pay for a first turn after each question.
- *The claim's token comes by the same swap*: the message names the claim and a one-time code, and `claims.redeem` gives an ordinary
  claim token, which also stops an hour after the lease lapsed. The computer gets the skill the thread is pinned to with it.
- *What the agent says in the session goes nowhere*: it posts and exits with `mue`. A turn that ends with the claim open is
  reminded once, then the claim ends without an exit, as on a wrapper (ADR 0010). After an exit the turn has 2 minutes to end, so
  that what it spent is known; then the session is stopped, or kept while its thread may come back. One that still does not show
  it a minute after the stop blocks a runner that any budget applies to.
- *What never goes there*: a sensitive channel, a step that asks for Mue's secrets (`process.secrets`: a vendor's own secrets are
  for all of its organization, and Mue hands none over), a step above the ceiling or in an environment the runner has not, and a
  swarm's thread, whose limits count tokens (ADR 0017), which a vendor does not tell. The offer leaves them out before it ranks, and
  `mue why` and `claims.redeem` ask the same functions, so a channel that turns sensitive in between gets no token.
- *A budget per claim*: the lower of the runner's `work.budget.max` and the channel's `budget.max`, both as they are now and not as
  the thread is pinned, so that raising one helps work under way. Work that an override or a reroute brings from another adapter
  has the runner's alone, which is why that one is required. At `warn_at` the run itself is told to wrap up, and the leads of its
  thread's projects, or administrators when none may hear it. At `max` the session stops and the thread waits for its owner: in
  the queue again, it would begin again at nothing. A claim that took 4 hours waits in the same way.
- *Its runner's `max_budget`, a stop, and `work:` taken out* put the thread back in the queue instead: nothing is wrong with it.

**Devin** (step 11; decided 2026-12-28). The same loop, tables, budgets, swap and refusals. What differs:

- *A session is a computer.* Each has one of its own, so `machines` is left out, and "a computer per thread" is a session per
  thread, kept and ended by the same rules: until the thread is finished or nobody worked it for 7 days, a lead's until its
  project is concluded. `environments` may be left out, and else names repositories (`owner/name`), sent as `repos`.
- *No models, no efforts.* A run says `model: devin`, and `options.devin_mode` which mode. A runner's `modes` are what its runs may
  name, the first being the default (`[fusion]`). A project's own `lead_run` takes no options, so it gets that default.
- *No access levels* in its API, so a runner says `full-access` and nothing else. A step or lead that asks for less stays away, as
  one that asks for more than a ceiling does: running it would give more than was asked. Where its safe mode waits for an
  approval, nothing in the API answers it. Mue's next message says that it was declined.
- *Each session has a key of its own.* Mue makes it, stores its hash (`runner_sessions.key_hash`) and gives it to the session as
  a `session_secrets` entry named `MUE_RUNNER_KEY`. It swaps, with the code in the message, for what that session's wake or claim
  gets now, and opens nothing for another session or after its own. The organization may be shared with people who have nothing to do with
  Mue, and there one organization secret is in reach of all of their sessions, while the message with the code is there for
  whoever may view sessions. Its reference does not say whether others see a session's secrets. If they do, this is as good as a shared key and no better.
- *Devin's own limit is a backstop.* It covers all of a session, and no call to change it was found. A lead's session is started with what is left of the lead's
  month, or of the runner's when that is less; a work session with 3 times its claim's budget, since a thread comes back to its session after a question. Mue
  stops each claim at its budget as elsewhere; Devin's limit is for when Mue does not look. Before a session is gone on with, what is left of that limit is compared with what the next
  wake or claim may spend: too little, and a new session gets the whole prompt. Files that work did not push are lost then.
- *It installs `mue` itself*, told to by its first message: its set-up is its organization's, and not for Mue to change.
- *People's own agents* do not run there for now.

Measured on the live API on 2026-12-22, in a shared enterprise organization with a service user's key:

- A first turn answered in about 6 s for 0.02 ACU (`fusion`) to 0.07 (`normal`), a later one in about 20 s for 0.06. So a new session is
  cheap, unlike Factory's. Three wakes of a lead, a sleep included, cost 0.61 ACU.
- An idle session sleeps after about 5 minutes (`suspended`, `inactivity`). A message alone wakes it, in about 12 s for 0.06 ACU, with its
  context and its session secrets. Once the count rose by 0.17 as it fell asleep: that is counted for the next wake.
- Messages come oldest first, and **the last page has no cursor**. So the last message read is kept beside the cursor, or each reply
  would be told again at each poll.
- **A session that is gone is `403`, like a bad key.** So the key is asked about (`/v3/self`, free), then the session. A key that may read
  sessions and not write to them is told from both.
- A session that was ended is `exit`, and answers a message or a stop with `400`: a stop has nothing to do then, and a message goes to a new session.
- It writes lines on its way to an answer. In a lead's thread each is posted, once. A message in the middle of a turn interrupts it, in about 9 s.
- The list of sessions is some seconds behind. A start whose answer was lost is looked for by its tag three times, 5 s apart, before another is made.

Not checked live: `repos`, what `max_acu_limit` does when it is reached (`usage_limit_exceeded` is taken for that), the words for an account without credits, rate limits, and who sees a
session's secrets.

**Seen.** `claims.runtime_ref` gives "Open in Factory" on the project page, and a link on a thread's. Operations lists each runner with its state, the
vendor's own words for administrators, its computers and its key. The summary of a wake that finished, or that a
budget stopped, says what it spent.

## Alternatives

- *An agent's own token pasted at the vendor*, used directly or swapped: one paste per agent, and all of them readable by every
  droid of the organization. Used directly it is that agent for 90 days.
- *The claim's token in the message*: a credential in a third party's transcript.
- *Talk only*: a second way to act in Mue, for good.
- *On Devin, one runner key as an organization secret*, as on Factory: in a shared organization every member's session can use it.
- *On Devin, the claim's token itself as a session secret*: a token of Mue's kept at the vendor, and since a session's secrets are set only as it
  starts, each claim would begin again at nothing.
- *A bridge process per vendor*: another thing to run. The contract keeps it possible, as it does `transport: push`.

## Going back

An older server refuses `ops/runners.yaml` and `adapter: factory`, would take a runner's row for a wrapper and a pass for a
claim's token. `mue-server admin drop-runners`, from the newer server, ends all of it and rewrites every stored revision: a
Factory run becomes one of a T3 provider `factory`, which nobody offers, so what ran there waits. It refuses while a
`project.yaml` names a Factory run, and names the computers it could not delete. See [Cloud runners](../agents.md#cloud-runners).

A server with runners and without budgets refuses only `max_budget` and `budget`. `drop-runners --budgets` takes those out of
every stored revision and stops each runner, since that server would run them without a limit: a person starts them again. What they
spend there is not counted when the newer server comes back.

A server with budgets and without hosted assistants: `drop-hosted-assistants` (ADR 0027). Every command above takes those out too.

A server that runs leads there and no work refuses `work:` and `run.environment`, and would leave a work claim held for ever.
`drop-runners --work` ends those claims, their threads back in the queue, and takes both keys out of every stored revision. The
others above do that too. A server from before run options (ADR 0023) is one of those: it needs `drop-run-options` as well.

A server whose only cloud adapter is Factory refuses `adapter: devin`. `drop-runners --devin` ends what runs there, stops its sessions, and takes
its runners out of every stored revision; a Devin run becomes one of Factory's of a model `devin`, which nobody offers, so what ran there waits. Factory's budgets
and environments, which a shared base may hold, stay. The others above do that too.

The migration only adds, but for `hosts_one_permanent`, which now leaves runners' rows out.

## Later

- People's own agents on Devin.
