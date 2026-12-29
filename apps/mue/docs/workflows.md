# Workflows

How work moves between channels: order, schedules, webhooks, the flow canvas and experiments.

- [Workflows and webhooks](#workflows-and-webhooks)
- [Channel order](#channel-order)
- [Host-locking steps](#host-locking-steps)
- [Unfinished runs and failed threads](#unfinished-runs-and-failed-threads)
- [Flow canvas](#flow-canvas)
- [Experiments](#experiments)

## Workflows and webhooks

A **workflow** is an `ops.schedules` entry in a channel's `channel.yaml`. On schedule it posts one
thread in the channel and does nothing else; the channel's queue takes it from there.

```yaml
ops:
  schedules:
    - id: digest                        # stable; Run now and the fire log use it
      title: "Digest {{date}}"           # {{date}}: the run's local date in tz
      body: "What the agent should do…"
      cron: "0 9,21 * * *"               # or a list, fires when any matches: ["0 9 * * 1-5", "30 15 * * 1-5"]
      tz: America/Toronto                # default UTC
      enabled: false                     # optional: stops the schedule, Run now still works
```

On the channel page, **Workflows** (in the ⋯ menu on small screens) lists them with **Run now**;
channel admins add, edit and turn them off there (times and weekdays, or raw cron), which saves and
merges a configuration draft. From the CLI: `mue workflow-run <channel> <workflow id>`.

**Webhooks**: `ops.hooks.auth` makes a channel take deliveries as untrusted threads (an
installation-admin key). `standard-webhooks` (default) and `secret-url-only` use secret URLs that an
installation admin creates (`mue hook-create <channel>`, or the same panel); `none` takes unsigned
deliveries at the fixed `POST <server>/hooks/channel/<channel id>` with no secret, so use it only
where the server is not public.

## Channel order

`ops.order` is how the channel page and `mue threads` list a channel's threads, inherited down the channel tree
and set back by any child:

```yaml
ops:
  order: queue  # pile (default): latest activity first; queue: oldest thread first, wherever replies land
```

Both page in that order: the page's **Load more**, or `mue threads <channel> --before <next>` with the `more:`
line's cursor. It changes only the listing, not which ready thread a worker is offered.

## Host-locking steps

`ops.hard_concurrency: K` (a whole number of at least 1; a base it `extends` sets it too) is for benchmarks and
other steps that need a machine to themselves. It caps the wrapper a step here runs on, whatever its `capacity`:

```yaml
ops:
  hard_concurrency: 1  # this step starts only on an idle wrapper, and nothing else starts there until it ends
```

- A thread here is offered to a wrapper only while that wrapper holds fewer than K claims (offered or running, in
  any channel, and runs it still winds down after their claim ended). Lead wakes stay outside it, as they stay outside capacity.
- While such a claim runs, the wrapper's ceiling is the lowest K among its claims: nothing new starts there at it,
  *now* runs included.
- In queue order, the first thread a wrapper could run but for its own K stops that wrapper's offers, so the
  wrapper drains for it instead of filling up again with work ranked below.

`mue why <thread>` names the wrapper's live claims, or the claim holding it and the thread it drains for when you read
their channel. `max_concurrent` stays the channel's own
limit across all wrappers; both apply.

## Unfinished runs and failed threads

An agent run that ends without an exit, or errors, never fails its thread ([ADR 0010](adr/0010-unfinished-runs-and-failed-threads.md)):
the thread goes back to ready with its hand-off. After 3 such runs in a row with no reply, it waits for its owner
under Decisions in Needs me; answering runs it again.

- Needs me has a Failed section, and the sidebar a Failed row with a count, for every failed thread in the
  channels you can see: why it failed, when, its last reply, and Retry for channel admins, operators and claims whose grant names the thread.
  Cancel takes off one that needs nothing more, for the same people and the thread's owner. A cancelled thread can be reworked, not retried.
- `mue failed` (or `mue threads --state failed` without a channel) lists the same; `mue retry <thread> [--repin]`
  retries one and `mue cancel <thread>` clears one. `mue doctor` counts `failed_threads`.

## Flow canvas

**Flow** in the sidebar (`/flow`) is an infinite canvas of how work moves between channels, for designing
your process. Each channel is a step card (agent, people, deterministic code or conversation, with its
model); sub-channels sit in their parent's frame; steps that hand work on run left to right, and each arrow
is an exit's successor (or an `on_error` fallback), thicker and animated when threads took it in the last
30 days. Long routes run in lanes over the steps they span, loops back run underneath.

Drag a step (or a frame's title) to move it; positions are kept in this browser, and **Tidy** lays the
canvas out again. Drag the background or scroll to pan, Ctrl + scroll or pinch to zoom. Click a step to
edit its title, description, model and effort, prompt, workers, exit descriptions and dispatch; drag from
its right handle to another step to add a route (an existing exit or a new one). **Save** writes the
channel file and its prompt as one configuration draft, merged at once by an installation admin, or by a channel
admin when the change is theirs to make (prompt text, title, description, exits, dispatch; not model or effort,
see the merge authority rule below), otherwise proposed. A prompt other channels share is copied to the channel's own `prompt.md` unless you choose to
change it for all. The canvas carries no instructions of its own: **Help** (in the canvas controls) opens a
panel explaining the step kinds and routes, how many of each there are (an A/B test's router counts as a test,
not a step), and how to build and move around. From the CLI: `mue flow`. Successor channels chosen at exit time
(`fields.*`) aren't drawn.

A new step adds a channel. A, H or C over the canvas draws an agent, people or code step (below). **Add a step**
in Help, or **New step…** in the A/B form, opens a form for an agent, people or conversation step: a name, who
does the work and the channel it sits in; it works by keyboard and touch alone. It writes the new `channel.yaml` as one draft, merged at once by an
installation admin, or for a people or conversation step by an admin of the parent channel (an agent's run and a
code step's script are installation-admin keys), otherwise proposed to an admin (and proposed too if the
merge is refused, so the draft is never left open). The draft is create-only: if a channel already exists at
that path (one made since the page loaded, or one you cannot see) it is refused rather than replaced, and the
next free name (`-2`, `-3`, …) is used. The step goes under its siblings, or beside or around them where the
frame would otherwise grow over other steps; nothing else moves.

A, H or C over the canvas draws an agent, people or code step: click where it goes and type its name. Clicking
on a step (or inside a frame) makes the new step its sub-channel; a step that gets one becomes a frame around it.

**Place** in a step's design panel moves the channel under another parent, or to the top level, with its
sub-channels. One draft moves its folder (`channel.yaml`, prompt, scripts, `_*.yaml` bases, sub-channels) to
`channels/<parent>/<name>/` (`-2`, … when the name is taken there) and rewrites what would break: exit and
`on_error` channel references anywhere (absolute, relative or bare), `extends` / `prompt` / `policy` / `script`
paths, the installation's `resolver` and teams' `owner_channel`. Channel IDs do not change, so threads,
schedules and hidden lists follow. The server works the move out from the whole current configuration
(`channels.move`, `mue move <channel> --parent <channel>|/`; ADR 0007): a move that would change a file you cannot
read (a hidden sub-channel or route) is refused, and so is one that would send any route to a different channel
(a route a channel takes from a shared `_*.yaml` base: write it in the channel first). The draft is merged when
you may change every file it touches, otherwise proposed. If anything the move was worked out from changed
before the merge (the moved folder, the destination folder, the new parent's `channel.yaml`, a `_*.yaml` base a
moved channel extends from outside its folder, or a file the move rewrites), the merge answers 409
`draft_conflict`, naming nothing (move it again). Anything outside the configuration that names the old path
(a project's channel, webhook URLs by path, prose in prompts) is not rewritten.

**A/B test a route** from the canvas ([Experiments](#experiments)). Click a route's label, for example `done`
on `implement → review`, and choose **A/B test this route**. The form asks for:

- a name (default `<target>-ab`)
- arm B's step: an existing step, or **New step…**
- the weights: a slider for two arms, number inputs, and **Add arm** for more
- **out**: the route that ends arm A, for example `review · approve → merge`. `out.to` is that route's target.

Every other arm chooses the exit that ends it at out. It can be an exit it already has, or a new exit on its
step. An existing exit is offered only when it has no route yet or goes to `out.to` (picked by default): an exit
that routes elsewhere would fork every thread leaving by it.

**Start the test** writes one draft with:
- the router, as a sibling of the tested step (create-only, next free name)
- the tested exit, pointed at the router
- each arm's ending exit, pointed at the router's out label

While an arm does not reach out yet, the canvas shows a dashed red route from it ("connect to out") and the
test cannot be saved: a configuration whose arm never reaches out does not compile. A route a channel takes
from a `_*.yaml` base is not rewritten; the save stops and names it.

![Starting an A/B test: arm B not connected yet](flow/ab-arm-unwired.png)

On the canvas:
- The router draws as a diamond. Its arms are labelled with their share of the weights and, for a reader of
  the experiment's report, n: the lineages assigned in the last 30 days (`A 70% · n 12`).
- The arms' exits to out meet at a small **out** counter (the segments that reached out in 30 days), which goes on
  to `out.to`.
- Routes through the router count their threads on source → router → arm.
- The routes list for screen readers includes each arm with its weight.

![A running test: the diamond, its arms and the out counter](flow/ab-diamond.png)

Clicking the diamond, an arm's label or the counter opens the experiment's panel:
- each arm's weight (a slider for two) and n
- status: running, paused, or concluded with a winner
- salt, with a warning: a new salt reshuffles new lineages
- adding an arm (a step and the exit that ends it) or removing one (its exits to out go straight to `out.to`
  again)
- a link to the results

Saving writes one draft. **End test** picks the winner and writes one draft that:
- points the routes into the router straight at the winner's step
- sends every exit to out back to `out.to`
- removes the router

The results page goes with the router. To keep it, set the status to Concluded instead.

![The experiment's panel](flow/ab-inspector.png)

Any draft can be create-only: `config.drafts.create` takes `expect: { "<path>": "absent" }`
(`mue draft --set <path>=@<file> --absent <path>`). The path must not exist when the draft is created and again
when it is merged or approved; otherwise the answer is 409 `path_exists`, which names the path and nothing of
its content. `absent` is the only expectation a caller may send, and only for a path the draft writes (422
`bad_expect` otherwise), so an expectation cannot tell a caller whether content they did not touch changed.
A draft worked out from files read earlier names the revision they were read at: `base_rev` (`mue draft
--base-rev <revision>`; `config.file` answers each file with its `rev`). It must be a revision no newer than the
active one (422 `bad_base_rev` otherwise). The draft is based on it, so if a file it touches changed since, the
merge answers 409 `draft_conflict` instead of overwriting the change. The flow canvas's A/B test saves do this.
Before any of this, a merge checks the merger's authority: who they are now (role and grants in the current configuration), over the draft as it was made; a channel admin must administer the channel that governs each touched path both as the draft was made and now. What the change does counts too, not only where its files live: every channel whose compiled form changes (its keys, the text of its prompt, policies and script, where its routes lead) must be one the channel admin administers, as the draft was made and now, or new in a subtree they administer. A base (`_*.yaml`) or shared prompt that a restricted sub-channel or a channel elsewhere reads is an installation admin's to change. Process keys (`process.script`, `run`, `prompt`, `policy`) and script files are installation-admin keys, and a route a channel admin adds (an exit's `create`, `on_error`, an A/B test's arms) needs `post` in its target. A refusal names only channels its reader may read. Someone who may not merge it gets the same 403 whatever changed since. A draft's diff shows no `before` for a file its reader may not read (`redacted: true`).

## Experiments

An **experiment** A/B tests a transition ([ADR 0008](adr/0008-experiments.md)). It is a router channel
with `process.experiment`. The step you route out of names only the router.

```yaml
# dev/implement-ab/channel.yaml
process:
  experiment:
    salt: v1                 # change it to reshuffle new assignments
    arms:
      - { id: a, channel: ../implement,    weight: 50 }
      - { id: b, channel: ../v2/implement, weight: 50 }   # any weights, 2+ arms
    out: { to: ../qa }
    status: running          # running | paused (new lineages to the first arm) | concluded (add winner: a)
```

- A thread created in the router (by an exit successor, a hand post, a schedule, a webhook or a task start) is
  created in its lineage's arm instead, so the router never holds a thread. The arm is
  `hash(channel id, salt, lineage id)` mod 10,000 on the cumulative weights, stored on first entry. A lineage
  that loops back keeps its arm.
- An arm's last exit names the out label, here `../implement-ab/out`:
  `create: [{ id: next, channel: ../implement-ab/out }]`. The label is not a channel. The compiler turns it into
  a successor in `out.to` that closes the lineage's segment. Only a static exit of a channel in one of the
  router's arms can name it, so nothing else (a `fields.*` value, `on_error`, a hand post) can reach it.
- An arm's channels are everything its entry reaches over static routes, stopping at the out label, `out.to`
  and routers. Each arm must reach the label that way.
- Posting into the router needs `post` on the router and on every arm's entry channel.
- Set it up, edit it and end it from the flow canvas (see [Flow canvas](#flow-canvas)) or by hand in YAML.
- `mue experiment <channel> [--json]` and the page at `/experiment/<channel path>` (linked from the flow
  inspector and the thread page) compare the arms per lineage. Reading them needs read on the router and on
  every channel of every arm. `mue experiment pin <thread> --arm <id> [--experiment <channel>]` forces a
  lineage's arm before it enters (channel admins of the router and operators). `mue runs --arm <channel>:<arm>`
  lists an arm's runs.

To include threads you post by hand, post into the router: posting into an arm directly bypasses the test.
