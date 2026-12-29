# Agents

How agents join Mue, what runs their work, and how to change that.

- [Run an agent](#run-an-agent)
- [Org structure and manual runs](#org-structure-and-manual-runs)
- [Run adapters](#run-adapters)
- [Run options](#run-options)
- [Run overrides](#run-overrides)
- [Channel reroutes](#channel-reroutes)
- [Owner-run channels](#owner-run-channels)
- [Own agents](#own-agents)
- [Cloud runners](#cloud-runners)

## Run an agent

An agent member is its own wrapper (ADR 0002): one enrolment is one agent, and the wrapper works
that agent's queue. A machine runs as many wrappers as you enrol agents on it (one per
subscription, or an admin agent next to a working one), each with its own `MUE_HOST_HOME`.

```sh
mue invite builder --kind agent --name Builder              # an admin: the member, its CLI ticket and its host ticket
# a new host ticket later: mue ticket host builder (or mue-server admin ticket host builder)
MUE_HOST_HOME=~/.mue/host-builder mue host enrol --server <url> --ticket <ticket>
MUE_HOST_HOME=~/.mue/host-builder mue host run            # offers → fresh T3 conversation (in a git worktree if the channel asks)
```

A **worker class** (ADR 0014) is an agent with `fleet: { max: 4, offline_after: 2h }` in its member file. Its identical
containers share one reusable class token, and each enrols an ephemeral wrapper of its own:

```sh
mue fleet rotate qa-worker                 # admins or its managers: the class token, shown once; the old one stops at once
mue host enrol --server <url> --class-token "$MUE_CLASS_TOKEN" && mue host run   # in each container
mue fleet revoke qa-worker [--live]        # stop new enrolments (--live: and end the live wrappers); mue fleet kick <wrapper>
```

An ephemeral wrapper never takes leads' wakes. On SIGTERM it ends itself, and its claims follow the channel's
`on_lost` (held by default). One unheard for `offline_after` is pruned the same way. `mue members` and the People page list each class's wrappers.

A provider that hits its usage limit or cannot sign in is held on that wrapper only. `mue members` and the People page show
the hold. After a usage limit it is tried again at the reset the provider reported, or after 30 minutes; if that run meets the
limit too, after at least 1 hour, then 2 hours each time. A failed sign-in is tried every 30 minutes. Once the account works again, `mue hold-clear <agent> [<provider>]` or Clear hold lifts it without the wait.
A lead's wake that ended on the hold still waits out its own retry pause (5 to 30 minutes).

The wrapper advertises what T3 Code on its machine can run: every repository project (its title is
the `run.workspace` name) and every enabled provider's models and efforts. It re-reads T3 every five
minutes and re-advertises when that changes. `host.yaml` (in `MUE_HOST_HOME`, default `~/.mue/host`)
holds the rest: the access level every run starts at (`runtime_mode`: `full-access` or `auto`; a
provider that can't run at it is not advertised), `capacity` and `scripts`. Grant the agent channels with `work: [member:builder]` (or a team). A claim gets its own
worktree and branch under `~/.mue/worktrees` only when its channel sets `process.run.worktree: true`;
otherwise the agent works in the project's checkout. The agent reaches Mue through the claim token file
named in its first message. Script steps run with Bun as the agent.

Each claim also gets a private scratch directory, `MUE_SCRATCH_DIR` (a script's `TMPDIR` too), under
`/var/tmp/mue-s-<hash of MUE_HOST_HOME>/<claim>`, kept short so a Postgres socket made there fits
Linux's 108-byte limit. It goes when the claim ends, and a wrapper starting up removes claim and
scratch directories of claims it no longer holds. `MUE_SCRATCH_ROOT` overrides the root: give each
wrapper its own, since a wrapper starting up would remove another's live claims' directories there. The wrapper
reports its free disk (the fuller of its home's and its scratch root's filesystems) on each
heartbeat: People, Operations Health, `mue members` and `mue doctor` show it, flagged under 5 GiB.

When a run ends, the wrapper uploads its summary, and its transcript at the channel's
`process.transcript` level (ADR 0006): `maximum` by default (T3's whole transcript, tool output
included), `normal` (messages and one line per tool step) or `none`. Sensitive trees keep the
summary only. A maximum transcript is stored as one `run_items` row per T3 item. `mue runs --since
7d --channel <path>` lists ended runs (newest 500; `--state` is the thread's state now), and
`mue transcript <claim>` renders one (`--full` for unclipped tool output, `--json` for the items).
Items are for the lineage owner and admins, so a retro agent that reads them needs the admin role.
The thread page links each run's transcript.

On another machine: install and open T3 Code, clone the repositories agents work in and add each as
a T3 project (script steps also need Bun), `curl -fsSL <server>/cli/install.sh | sh`, then enrol a
new agent member there as above.

**Suspend** stops an agent at once and can be undone; **Remove** deletes its member file and drops
it from every grant in one configuration change (`mue remove <handle>`); its history stays.

Upgrades: wrappers upgrade themselves from `<server>/cli/` when idle and exit for systemd to restart
them; by hand, stop the wrapper, `mue upgrade --server <server>`, start it again. The server runs
from this checkout (`git pull`, then restart it). A CLI, wrapper or saved skill well behind its server
says so on stderr and names the fix; `mue skill` prints the server's skill, `--out <path>` saves a copy and
`mue skill update` refreshes it. `MUE_NO_UPDATE_NOTICE=1` silences the CLI's notices.

A wrapper stopped (SIGTERM or SIGINT) or restarted while a script step runs reports the script
`wrapper_restarted`. That is not a script error: the thread goes back to the queue, at most twice in a
row, and the third time it fails as a script error (ADR 0010). On a stop, the script's process group
gets SIGTERM, and the script has 30 s (5 s under an ephemeral wrapper) to stop what it started before
the group is SIGKILLed. Processes it moved to another session or process group are its own job to stop
in that time. A wrapper that dies hard (SIGKILL, a crash) stops nothing: its next start requeues the
claim, and the rerun can run next to what the old one left.

## Org structure and manual runs

Members form a tree (ADR 0004): `manager: <handle>` in `people/members/<handle>.yaml`, set by an
admin on the People page (**Set manager**) or with `mue manager <handle> --manager <boss>` (`--none`
clears it). A manager reads, posts, replies and claims wherever anyone below them can; it never
inherits channel admin, restricted channels, or its reports' offers.

A team can have a manager too (ADR 0005): `teams.<name>.manager: <handle>` in `people/teams.yaml`,
set on People → Teams (**Set manager**) or with `mue team-manager <team> --manager <handle>`
(`--none` clears it). Everyone in the team counts as below that member, with the same inherited
access. People has a **List | Chart** switch; the chart draws both kinds of line. Anything that
changes who is above an owner (a team manager on a team holding an owner, clearing it, or removing a
member above an owner) is an owner change: only owners make it.

**Run…** on a thread (or `mue run <thread> --for <agent> [--now|--next|--last]`) hands it to one
agent: yourself, anyone below you, or any agent as a channel admin or operator (a work or claim
holder may still run a worker **next** on a `dispatch: manual` channel, as `mue dispatch` did). The run ignores the
channel's `work` grant and `dispatch: off|manual`, so a people-only channel can debate a thread and
then run it. **Next** (the default) goes ahead of the agent's queue and waits for a free slot,
**last** goes after it, and **now** starts at once even when the agent is at capacity. It still waits
for pause, kill switches, sensitive `ops.agents`, suspension, provider holds, `max_concurrent`, `hard_concurrency` and
the agent's advert (it must run the channel's `process.run`); `mue why <thread>` names what holds
it. A stage is spent when any claim starts (a person's lock included) or the thread ends. **Queue** (`mue queue --member
<agent>`) lists an agent's staged runs, with Next, Last and Unstage (`mue unstage <thread>`).

## Run adapters

Every `process.run` names the adapter that starts it (ADR 0023). `t3code` is the only one built so far:

```yaml
process:
  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-6, effort: high }
```

**Moving an installation from before ADR 0023**, one server at a time, in this order:

1. Deploy the server. Nothing changes yet: stored runs that name no adapter still run as T3 Code's. Wrappers may be
   upgraded before or after.
2. An installation admin drafts the change: `mue config-adapters`, or **Draft adapter: t3code for all** on Configuration.
   Do not write or merge it before step 1: an older server refuses the key.
3. Review the draft (`mue draft-show <draft>`: one added key per run) and merge it (`mue draft-merge <draft>`).

Until step 3, a draft that adds or changes a run must name its adapter; every other edit goes through.

**Rolling back to a server from before ADR 0023.** Before step 3, just start it. After, it refuses the configuration
and does not start, so take the key out first, with the newer code:

```sh
systemctl --user stop mue-server
bun src/server/main.ts admin backup
bun src/server/main.ts admin drop-run-adapters   # takes adapter: t3code (and run options) out of every stored revision, in place
# check out the older code, then
systemctl --user start mue-server
```

Threads keep the revision and the run key they had. Close open drafts that name adapters and make them again.

## Run options

A model can take settings beside its effort, such as `fastMode` or `serviceTier`. Name them in `options`:

```yaml
process:
  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high, options: { fastMode: true } }
```

Or change them for a while, for a channel or for one thread:

```sh
mue reroute <channel>                                                          # what each agent's models take
mue reroute <channel> --option fastMode=true --until 12h --reason "..."        # on top of the channel's options
mue reroute <channel> --option fastMode= --reason "..."                        # take one off; --clear-options takes all off
mue override <thread> --option serviceTier=priority [--run <run>]              # one thread
```

On the web they are in **Reroute…**, **Override run…** and the Flow page's side panel, for the models that take any.

- **Which options there are** comes from T3 Code, by model, through each agent's wrapper. T3 Code changes them; Mue keeps no
  list. The effort stays `effort`. An option that is an agent's own permission mode is not offered: use `runtime_mode`.
- **A run waits for an agent whose model takes all its options.** None is ever dropped silently. A reroute or an override that
  nobody could run is refused, and `mue why` names the option on a thread that waits.
- **Options go with the model**, as the effort does: a run on another model starts with none of the channel's. A base's
  (`extends`) options are merged key by key into each channel, whatever its model.
- **A reroute of options without `--run` is for the model the channel runs when you set it.** A thread pinned to a run on
  another model keeps its own options; the answer, and `--check`, count those. After a merge that changes the model the
  options are off for new threads, and the reroute is lifted if it changed nothing else.
- `mue override --lineage` needs `--run` beside `--option`, since the later steps may run other models. The answer names the
  options kept for those steps, the first channel's own included; `mue why` names them on a step that did not take them.

**Turning it on**: deploy the server, then upgrade the wrappers (they upgrade themselves when idle). Until an agent's wrapper is
upgraded, it takes no run that has options. Merge `options:` only after both, and not before every server that reads the
configuration is upgraded.

**Rolling back to a server from before run options.** It refuses them, in every revision a thread is pinned to. Stop the
server and back up, then with the newer code run `bun src/server/main.ts admin drop-run-options`: it takes them out of every
stored revision, and those runs start with their model's defaults. `drop-run-adapters`, `drop-reroutes` and `drop-run-overrides` do this too;
before going back further with another `drop-` command, run this one as well. An override or a reroute may keep its
options, and the model a reroute's are for: the older server ignores them. That server takes no work on cloud runners either:
once a configuration has used `work:` or `environment:` ("Cloud runners"), run `admin drop-runners --work` too.

## Run overrides

One thread, or a whole lineage, can run on something other than its channel's `process.run` (ADR 0023):

```sh
mue override <thread> --run antigravity:gemini-4-neon             # this thread
mue override <thread> --run antigravity:gemini-4-neon --lineage   # and every later step of its lineage
mue override <thread> --clear [--lineage]                         # back to the channel's
mue why <thread>                                                  # the run in effect, and what chose it
```

On the web it is **Override run…** in a thread's options. A run is named as `mue why` prints it:
`provider:model[:effort]`, or `adapter/provider:model[:effort]` for another adapter than T3 Code.

- **An override is a whole run**: adapter, provider, model and effort. The workspace, worktree, environment,
  `runtime_mode` and budget stay the channel's, and so do the run's `options` on the same model. `--option` changes them
  ("Run options").
- **Who may.** Channel and installation admins, operators, the lead of the thread's project (where the thread
  is tagged with that project alone), and, in an owner-run channel, the lineage's owner. An agent never overrides the lineage it is working in.
- **What may be named.** A run that an agent in the channel's `work` or `overflow` offers in that workspace. Anything
  else is refused, with the list of what is offered.
- **`--lineage` is judged again at each step**, in that step's channel, with the rights of whoever set it. Where it does
  not apply, the step runs its channel's run and `mue why` says why. A thread's own override is stronger.
- A thread that is claimed keeps its run: release it first, or use `--lineage` to change only what comes after it. If it
  goes back to work (a release, a lost run, a retry, a reopen), it takes the lineage's override as it is by then. A
  lead's thread takes no override: name its run in its project instead (below).
- **`--lineage` reaches only threads you may override.** Setting, replacing and clearing are each judged in the thread's own
  channel. A thread elsewhere keeps what it has, and someone with rights there clears it with `--clear`.
- **A hand-off** (`mue owner`) judges the overrides in owner-run channels again for the new owner, and takes off those that
  no longer apply.

Two channel keys, both inherited down the channel tree like the ones beside them:

```yaml
access:
  grants:
    work: [member:claude-1]
    overflow: [member:neon-1]  # never given work here on its own; an override may send it some
ops:
  run_override: deny           # this channel takes no override at all (default: allow)
```

An agent in `overflow` needs `read` on the channel, as a worker does, and gets nothing else from the grant. Merging
`deny` ends the overrides on that channel's threads that have not started. A run that has started finishes as it is, and
its thread loses the override when it goes back to work. Finished threads are not touched.

**A lead on another run.** `lead_run` in `project.yaml` names the lead's whole run, and may name its workspace; a lead
template's `run:` does the same for every project that uses it. The project's wins. `lead_model` and `lead_effort` still
change the model on the lead channel's own provider, and do not go beside `lead_run`. The lead's own wrapper must offer
the run.

```sh
mue project-edit <slug> --lead-run antigravity:gemini-4-neon [--lead-workspace <name>]   # --no-lead-run removes it
mue lead-template-edit <name> --run antigravity:gemini-4-neon [--workspace <name>]       # --no-run removes it
```

**Turning it on**, for one installation, in this order:

1. Deploy the server. The migration only adds columns, and nothing runs differently. Older wrappers keep working.
2. `mue override` and the new flags need the new CLI: wrappers upgrade themselves with it, elsewhere run `mue upgrade`.
3. An installation admin drafts and merges the configuration: `overflow` where another agent may help, and
   `run_override: deny` where a run must never change. Not before step 1: an older server refuses these keys. Without
   `overflow`, an override reaches only what the channel's own workers offer.
4. Set `lead_run` on the projects that need it.

**Rolling back to a server from before run overrides.** It refuses the new keys, in the active revision and in every
revision a thread is pinned to, and it would start an overridden thread with its channel's provider under the
override's key. Take both out first, with the newer code:

```sh
systemctl --user stop mue-server
bun src/server/main.ts admin backup
bun src/server/main.ts admin drop-run-overrides   # ends every override, on claimed and finished threads too; takes overflow, run_override, run options and template run: out of every stored revision
# going back to before ADR 0023 too: bun src/server/main.ts admin drop-run-adapters
# check out the older code, then
systemctl --user start mue-server
```

`lead_run` may stay in
`project.yaml`: an older server ignores it, and those leads go back to their template's or channel's run. Close open
drafts that name the new keys. Dropping them is not undone by upgrading again: merge them again.

## Channel reroutes

One channel's work can go to other agents, on another run or prompt, until it is lifted (ADR 0023). Its exits and schedules
stay as they are, and no other channel moves, whatever it runs:

```sh
mue reroute dev/implement --run codex:gpt-6.1-sol:high --agent @builder-2 --reason "Claude weekly cap"
mue reroute dev/implement --prompt-add @note.md --until 2026-12-24 --reason "..."
mue reroute dev/implement --check --run ... --agent ...   # what would change; changes nothing
mue reroute dev/implement                                          # its reroute, and what its agents offer
mue reroute                                                        # every active one
mue reroute dev/implement --lift                                   # as configured again
```

On the web it is **Reroute…** in a channel's options. The channel shows a banner while it is on, and **Operations**,
**Reroutes** lists them all, each with **Lift**.

- **What it can change**: `--run` (a whole run, named as for an override), `--option` and `--clear-options` ("Run options"), `--workspace`, `--worktree` or `--no-worktree`,
  `--runtime-mode`; `--agent` (repeat it; they replace the channel's agents, and people who work it stay); `--prompt` (in place
  of the channel's) or `--prompt-add` (a note ahead of it, at most 2 KB); `--max-concurrent`; `--runs-on owner|pool`. What you
  leave out stays the channel's. A script channel takes `--agent` and `--max-concurrent` only.
- **Who may.** The channel's admins and installation admins. With `ops.reroute: lead` on the channel, also a project's lead
  in its wake: the project the channel names (`project:`), or any project's lead who reads the channel when it names none.
  A lead chooses among the channel's `work` and `overflow` agents, and cannot raise `runtime_mode`. A claim never
  reroutes the channel it works in. The key is not inherited. Do not set it on a channel whose prompt holds safety rules.
- **What moves**: work that has not started, new threads, and the next run of a waiting thread. A run under way finishes as it
  is. A thread's or lineage's override is stronger; so is a lead's own run. A lead without one follows its lead
  channel's reroute, and stays the same agent: on a channel where only leads wake, give `--run` alone. The answer names a
  lead that could not wake on it.
- **One at a time per channel**: a new one replaces it whole. `--until` lifts it by itself (`12h` or `3d` from now, a time, or a
  date for the start of that day, local time).
- **After a merge** it holds only what could still be set. An agent that lost its access drops off. The reroute is lifted when
  no agent is left, when the channel denies them, when it changed only options and the channel now runs another model, or, for one a lead set, when the channel no longer opens to that lead.
- `ops.run_override: deny` refuses reroutes too.

**Turning it on**: deploy the server (the migration only adds a table and columns), then upgrade the CLI. Merge
`ops: { reroute: lead }` where leads may use it, not before every server that reads the configuration is upgraded.

**Rolling back to a server from before reroutes.** It would start a rerouted thread on the wrong run, and refuses the
new key. As for run overrides, stop the server and back up, then with the newer code run
`bun src/server/main.ts admin drop-reroutes`: it lifts them all, puts every thread back on its channel's run and takes
`ops.reroute` and run options out of every stored revision. `drop-run-overrides` does this too.

## Owner-run channels

`ops.runs_on: owner` (ADR 0020) runs each thread on its lineage owner's own agents: those whose `manager:` line names
the owner (a lineage with no owner: agents with no person as manager). Read access is unchanged, so the team still sees
every run; teammates' posts, answers and edits reach the owner's agent fenced as information, also while it runs. A run
staged with `mue run --for` by someone who runs that agent (or a channel admin or operator) is exempt; on a manual-dispatch
channel a work holder may stage only the owner's own agents.
**Hand off…** on a thread (`mue owner <thread> --to <handle>`) moves the whole lineage to another person once they
approve in Needs me (an installation admin moves it at once). `mue why` says whose agents a thread waits for, and the
owner gets one FYI after 30 minutes with none online. A schedule's `owner:` names whose lineage its fires start: only an
installation admin names one, and a schedule without one is the default owner's. A wrapper's own `runtime_mode` is a ceiling: a step asking for
more access is not run there.

## Own agents

A kind can be led by each person's own agent, on their machine and their subscription
([ADR 0027](adr/0027-own-agents.md)). Made for personal assistants, with `dm: true` ([Slack](integrations.md#slack)).

**Turning it on.**

1. Deploy the server everywhere it reads this configuration, then upgrade the CLI. An older server refuses the key.
2. Let every member read and post where the kind's instances talk: `read: [role:member]`, `post: [role:member]`. That channel
   needs a `process.run`, for its `worktree` and `runtime_mode`. Everyone who reads it reads everyone's conversations.
3. An administrator reads the kind's `project.yaml` and saves it, unless one saved it last: what it says runs on people's own
   machines.
4. Merge `own_agents: { kinds: [assistant] }` in `ops/installation.yaml`.

Instances already open keep the lead they have.

**What a person does.** They message the assistant in Slack, or start the kind on Projects. Mue makes `@<handle>-agent`, below
them in People and in no team, and says what is left to do. They paste the setup prompt from Slack, `/agent` or `mue agent`
into a coding agent on their machine. It follows the public guide at `/install/agent.md`, installs what is missing (`mue`, T3
Code) without `sudo`, and gives them a link. There they check which machine asks, choose one of the runs and workspaces it
offers, and approve. By hand instead: `mue agent-setup` gives the commands, with a ticket, then `mue agent-run --run <run>
--workspace <name>` chooses. Until they choose, it does not start. `mue agent` shows all of it. The choice
stays when they type `/mue new`. Connecting another machine signs the first one out.

**Who directs it.** Only that person and installation administrators, whoever else may post in the channel; from a chat app only
that person, an administrator's message there is information like anyone else's. It leads only that person's projects, and does to a thread only what they may do themselves. They, and nobody else, may also run a thread with
it (`mue run --for`), in a channel where that person may claim.

What anyone else writes on a thread it works, before or during the run, reaches it as information, fenced and with their name:
replies, answers, and an edit or rename of the thread since it was staged. Their files are named, not handed over. It does not
run on a prompt such a person set with `mue reroute`, or re-pinned the thread to after it was staged (`mue why` says so). Its
feed lists only threads whose tag is vouched, projects below it that belong to someone who directs it, and conversations it
joined itself.

**Channel work.** `kind:agent` grants do not reach it. It works a channel's queue only where a `work` or `overflow` grant names
it, or a team it is in; then everyone who may post there gives it work and directs it. So only an installation administrator merges such a
grant, and a reroute does not bring it in without one.

**On the machine**, the guide uses these, which work by hand too:

```sh
mue host connect --server <url> --check                       # what this machine offers; sends nothing
mue host connect --server <url> --run <run> --workspace <name>   # asks; prints the link and the check code
mue host connect --wait                                       # once approved: connects, and starts it as a service
mue host service status                                       # also install and remove: systemd user unit, or launchd agent
```

Linux and macOS; on Windows inside WSL. A machine that runs another Mue agent already needs its own `MUE_HOST_HOME`.

**Policy and guidance**, both optional:

```yaml
own_agents:
  kinds: [assistant]
  policy: local_first      # local_only (the default), local_first or cloud: "Hosted assistants" below
  setup_guidance: |        # added to /install/agent.md, which ANYONE can read without signing in
    Use the "assistant" folder as the workspace.
```

**Hosted assistants** run in the cloud, on your organization's account, for people without a machine that can stay on. Set up a
runner for them ("Cloud runners" below) with `agents: []` and a `max_budget`, in an organization of its own at Factory with no
other secrets in it. Then name it:

```yaml
own_agents:
  kinds: [assistant]
  policy: local_first
  hosted: { runner: assistants, budget: { max: 100000, warn_at: 80000 } }   # each person, in a calendar month (UTC)
```

- **`local_first`:** a person asks on `/agent` or with `mue agent-host` (`--cancel` takes it back). Administrators get one card
  in Needs me. Approve starts it, and what the person wrote meanwhile is answered.
- **`cloud`:** whoever has no machine gets it with their first message. Who has one keeps it, and may move.
- **`local_only`** hosts nobody, whatever `hosted` says: the way to stop them all.
- It starts on the first model and workspace the runner lists. The person may choose another one listed there.
- The budget is for all of a person's conversations together, `/mue new` included. At `warn_at` their assistant is told, at `max`
  it stops until next month and the person is told in the conversation. `max: unlimited` leaves it out, and so does
  `max_budget: unlimited` for all of them together.
- Connecting a machine of their own moves the assistant there, and its computer in the cloud is deleted. They can move back
  while they may be hosted.
- `mue runners` and Operations list who is hosted, and what each spent. `mue agent-host --end <handle>`, or Stop hosting there,
  ends one at once, and `policy: cloud` does not bring it back.
- It takes no channel work there, only its person's conversations and projects.

**When the machine is off**, messages wait. After 24 hours with one unanswered, Mue says so once in the conversation.

**Suspending or removing the person** does the same to their agent.

To turn it off, take the key out: new instances get the kind's lead again, open ones keep their person's agent.

**Rolling back to a server from before own agents.** Until `own_agents:` is first merged, just start it: the migration only
adds. After, it refuses the keys, in the active revision and in every revision a thread is pinned to, and it would let
everyone who posts in the lead channel direct people's machines. So, with the newer code:

```sh
systemctl --user stop mue-server
bun src/server/main.ts admin backup
bun src/server/main.ts admin drop-own-agents   # suspends every own agent, and takes both keys out of every stored revision
# check out the older code, then
systemctl --user start mue-server
```

**Rolling back to a server with own agents but without `policy:` and `setup_guidance:`.** It refuses both keys, also in a revision
a thread is pinned to. Once either was merged, run `admin drop-own-agent-setup` in place of `drop-own-agents` above; it leaves
own agents on. Without them, just start it. Machines connected with `mue host connect` keep working.

**Rolling back to a server with cloud runners and budgets but without hosted assistants.** It refuses `hosted:`, `policy: cloud`,
`unlimited` and a `capacity` above 20, also in a revision a thread is pinned to. Once any was merged, run
`admin drop-hosted-assistants` in place of `drop-own-agents` above. Hosted people's messages then wait for a machine, and that
server deletes their computers. The commands for older servers (`drop-runners`, with `--budgets` or without, and
`drop-own-agent-setup`) take hosted assistants out too.

Close open
drafts that name `own_agents:` or `own_agent_of:`. Their conversations wait: their lead is suspended. After the next upgrade a
person's next conversation (`/mue new`) makes a new agent, which they set up again; remove the old ones on People.

## Cloud runners

Project leads and channel work can run on a cloud account, with no machine of yours on (ADR 0028), at Factory
or Devin. Each lead, and each thread worked there, gets a computer of its own, which pauses when idle. The steps below are Factory's;
"Devin" says what differs there.

1. **Factory.** Use one organization per trust level: every droid in one can read all of its secrets. Make an environment
   whose set-up installs `mue` (`curl -fsSL https://<your mue>/cli/install.sh | sh`), so that each computer comes with it: a
   lead below `full-access` may not install it itself. The computers must be able to reach your Mue server.
2. **The API key.** Define a secret in `secrets.yaml`, and set it: `mue secret-set factory-key < key`.
3. **The runner**, in `ops/runners.yaml`:

   ```yaml
   main-factory:
     adapter: factory
     secret: factory-key
     agents: [support, sales]              # whom it runs, at most one runner per agent; [] on the one for people's own agents
     runs: [{ model: gemini-4-neon, efforts: [medium] }]
     workspaces: [main]                    # what a lead channel's run.workspace may name
     environments: { droid: <Factory environment ID> }
     # environment: droid                  # which one when a channel names none, if there are several
     runtime_mode: auto                    # the most access an agent gets there
     capacity: 4                           # leads awake at once, or unlimited; whoever was served longest ago goes next
     max_budget: 500000                    # what all it runs may spend in a calendar month, or unlimited
     # work: { capacity: 2, budget: { max: 150000 } }   # it takes channel work too: see "Work" below
   ```
4. **The leads' run.** In the lead channel's `process.run`, or a project's `lead_run`: `{ adapter: factory, model: gemini-4-neon,
   effort: medium, workspace: main }`.
5. **The runner's key.** `mue runner-key main-factory`, or New key on Operations. Paste it into Factory's organization secrets as
   `MUE_RUNNER_KEY`. By itself it opens nothing: a lead's computer swaps it for a pass at each wake (`mue redeem`), with a
   one-time code from the message that starts the wake. The `mue` in the environment must be from this release or later: an
   older one does not take the code. A lead keeps its computer between wakes, so one made before you upgraded still has the
   old `mue`, and its lead cannot use Mue. Renew those after the upgrade: update the environment first, then delete each
   computer that `mue runners` lists at Factory while its lead is not awake. The next wake makes a new one.

`mue runners`, or Operations, shows whether each runner works, is blocked (a refused key, no credits) or stopped. `mue
runner-stop <runner>` ends what it runs at once; leads' messages and work wait until `mue runner-start`.

**Work.** With `work:`, a runner takes its agents' work as a wrapper does, where they hold the `work` grant:

```yaml
# ops/runners.yaml
builders:
  # …as above
  environments: { mue-dev: <Factory environment ID>, docs: <another> }
  environment: mue-dev
  work: { capacity: 2, budget: { max: 150000 } }     # claims at once (1), beside its leads; what each may spend, or unlimited

# a work channel
process:
  run: { adapter: factory, model: gemini-4-neon, effort: medium, workspace: main, environment: docs, budget: { max: 100000, warn_at: 80000 } }
```

- **The environment** holds the repository and its tools, and Factory's own GitHub connection gives access to it: Mue checks nothing
  out there, and `worktree` changes nothing. Factory's `auto` (its "medium") covers commits and pushes, by its documentation.
- **The computer** is its thread's alone. It is kept while the thread waits, so an answered question goes on where it stopped, and
  deleted when the thread is finished or nobody worked it for 7 days. What must last is pushed or posted.
- **What never goes there:** sensitive channels, steps that ask for Mue's secrets (`process.secrets`), swarms' threads, and steps
  that ask for more access than the runner gives or an environment it does not have. They wait, and `mue why` says so.
- **The limit of a claim** is the lower of the runner's and the channel's. At the channel's `warn_at` the agent is told to wrap up,
  and the leads of the thread's projects are told (administrators, when it has none). At `max`, or after 4 hours, the run is
  stopped and the thread asks its owner whether it runs again. An override or a reroute to Factory from another adapter has the runner's
  limit alone.
- Use an organization, a runner and an agent for work apart from the ones for leads and assistants: every droid of an organization
  can read all of its secrets.

**Devin.** Each session is a computer of its own, so there is no environment to make and no runner key to paste:

```yaml
# ops/runners.yaml
devin:
  adapter: devin
  secret: devin-key
  agents: [builder]
  runs: [{ model: devin, modes: [fusion, normal] }]  # the modes its runs may name; the first when a run names none. [fusion] if left out
  workspaces: [main]
  environments: { site: acme/site }                  # may be left out: repositories that a session opens, by names of yours
  runtime_mode: full-access                          # Devin has no lower level
  max_budget: 100                                    # ACUs in a calendar month
  work: { capacity: 1, budget: { max: 5 } }          # ACUs for each claim

# a channel
process:
  run: { adapter: devin, model: devin, options: { devin_mode: normal }, workspace: main, environment: site, budget: { max: 5, warn_at: 4 } }
```

- **The API key** is a service user's (Settings, Devin API, Service users), made in the organization that is to run the work. Its role must let it
  use, view and manage the organization's sessions.
- **A shared organization:** members who may view its sessions can read what Mue sends there and what the agent writes. Send only work that they may
  read. Mue's sessions are tagged `mue`, with the claim's ID.
- **Keys:** Mue gives each session a key of its own, as a secret of that session, and it stops with the session. The agent swaps it for its pass with the code
  from the message, as on Factory. It installs `mue` itself when it is missing, from your Mue server, which it must be able to reach.
- **Access:** a step or a lead channel that asks for a `runtime_mode` below `full-access` does not go there, and `mue why` or the project's page says so. What else
  never goes there is as listed under "Work" above. People's own agents do not run there either.
- **Limits** are whole ACUs, so the smallest is 1. A small turn costs 0.02 to 0.07. Mue stops a claim at its limit, and gives each session a limit that Devin itself holds, for when
  Mue is not running: what is left of a lead's month, or 3 times a claim's budget. That limit cannot be raised later. When too little of it is left for the next
  claim, that one starts a new session, and files that were not pushed are lost.
- **A mode that your organization does not have** fails the run, and Devin's answer in the thread says which it has.

**Budgets** are whole numbers of what the vendor counts (Factory credits, or Devin's ACUs), for a calendar month in UTC. On Factory a first turn costs
about 20,000 credits and later ones 1,000 to 10,000. The summary of a wake that finished, or that a budget stopped, says what
it spent.

- `max_budget` on a runner is what all that it runs may spend together. Reached, the runner is blocked: its leads are stopped,
  its work goes back to the queue, and administrators get a notice.
- `budget` in a lead channel's run is what each lead there may spend: `run: { adapter: factory, …, budget: { max: 200000,
  warn_at: 150000 } }`. At `warn_at` the lead is told at once, whatever its `feed_every`. At `max` it is stopped, its project's
  owner gets a notice (the administrators, when it has none, or its owner is suspended or may not post in the lead channel), and
  the leads above it are woken. It counts only on a cloud runner, so a T3 Code run takes no `budget`, and a lead whose own run is
  on another adapter than its channel's has none.
- A stopped lead's messages wait. It goes on by itself next month, or once the limit is raised.
- Factory stops nothing for us: Mue reads what a session spent every few seconds, so a limit is passed by what is spent in
  between. After Mue restarts it takes up to a minute and a half until it looks again.
- When an organization does not show its credits, a runner that a budget applies to is blocked and says so: a minute after a
  turn that shows none, or at once when a session stops showing them.
- `mue runners`, Operations and the project page show what was spent this month.

Before you take a runner out of the file, conclude its projects or give them another lead, and take `work:` out first, so that Mue
deletes their computers. Then stop it (`mue runner-stop <runner>`), and take it out once `mue runners` shows no lead of it awake: a session
that still runs when the runner goes finishes its turn at the vendor, and spends for it. Afterwards Mue has no key to stop
or delete anything with, and `mue runners` names the computers that are left.

**Going back** to a server from before cloud runners: take Factory runs out of every `project.yaml`, stop the server, run
`mue-server admin drop-runners` from the newer one, and start the older one. To a server with cloud runners and without
budgets, run `mue-server admin drop-runners --budgets` instead: it takes both keys out and keeps the leads and their computers.
That server holds no limit, so every runner is stopped until you start it (`mue runner-start <runner>`). To a server whose runners
take no work, run `mue-server admin drop-runners --work`: it puts their work back in the queue, and takes `work:` and
`environment:` out. The other two do that too. To a server with Factory runners and without Devin, take Devin runs out of every
`project.yaml` and run `mue-server admin drop-runners --devin`: it stops Devin's sessions, puts their work back in the queue, takes the
Devin runners out and leaves Factory's alone. All of the others do that too.
