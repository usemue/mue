# 0023 · Runs: adapters, run keys, overrides, reroutes

Status: accepted (Unified agent runners, steps 1 to 3). What is built is said as fact; what a later step adds is marked
**later**, and recorded here so that each step extends one design.

## Context

Every agent run went through T3 Code, so `process.run` said only `provider`, `model` and `effort`, and "T3 Code" was
implied. Other ways to run an agent are coming (Claude Code directly, Antigravity, Factory, Devin), and some of their
names are also T3 Code provider names (`antigravity`). The run key a thread stores and a wrapper advertises
(`provider:model:effort`) was built in four places, and a lead's model and effort were resolved in a fifth. What was
wanted is an explicit adapter with no default, options typed per adapter, and one place that resolves a run.

## Decision

**`process.run` stays flat and names its adapter.**

```yaml
run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-6, effort: high }
```

- `adapter` is `t3code`, `claude-code`, `antigravity`, `factory` or `devin`. It is required, with no default. `t3code`
  and, on a cloud account, `factory` and `devin` ([ADR 0028](0028-server-run-adapters.md)) are built; the others are refused ("antigravity is not available on this server yet (available: t3code, factory)").
- `provider` stays at the top level. `t3code` requires it. An adapter with a single provider leaves it out, and the
  compiler fills in `default`.
- `options` is a map decoded by the adapter's own schema, so an unknown option is refused. T3 Code's are its models' own
  ("Model options" below); Factory has none.
- `any` is refused as an adapter, provider, model or workspace: a run is always one named thing.

The adapters are one table (`src/domain/runs.ts`): whether each is built, whether it names a provider, and its options.

**Run keys.** T3 Code's key keeps its form, `provider:model:effort`. Any other adapter's is prefixed:
`factory/default:<model>:<effort>`. A provider may hold neither `/` nor `:`, so no key reads as another adapter's.
Provider holds match the part before the first `:`, so a hold on T3 Code's `antigravity` does not hold the adapter.

**Adverts.** `host.hello` answers with `adapters`, the ones this server starts runs on. A wrapper advertises another
adapter's runs (`runs[].adapter`) only to a server that listed it, and T3 Code's alone to a server that lists nothing.
Wrappers and servers can therefore be upgraded in either order. Today's wrapper advertises T3 Code only, and does not
change.

**One resolver.** `effectiveRun(run, layers)` turns a channel's run, under layers given strongest first, into the run
that is used, its key and the layer that chose it. Work and leads both go through it. A layer names a whole run, or (a
lead's `lead_model` and `lead_effort`, a template's `model` and `effort`) changes the one below it. A whole run hides
every layer beneath it. The channel's effort goes with the channel's model: another model with no effort of
its own takes `default`. Its `options` go the same way: another model starts with none. The order, once every layer exists:

1. the thread's override;
2. its lineage's override;
3. the own agent's choice ([ADR 0027](0027-own-agents.md)): what a person chose for their own agent, for all it leads;
4. the project's `lead_run`;
5. the lead template's `run`;
6. the channel's reroute;
7. the channel's `process.run`.

**Overrides.** `mue override <thread> --run <key> [--lineage]` puts another whole run (adapter, provider, model, effort)
on a thread. It never changes the workspace, environment, worktree, `runtime_mode` or budget. The channel's `options`
apply only on the channel's own model, unless the override has its own.

- *Stored* on the thread (`threads.run_override`), with who set it, when, and the session they set it from.
  `threads.run_key` stays the run in effect, so offers, holds, claims and the wrapper's conversation check read what
  they always read. `--lineage` stores it on the lineage too (`lineages.run_override`).
- *Who may* (`mayOverrideRun`): channel and installation admins, operators, an agent lead in its wake on a thread tagged
  with a project it leads, and the lineage's owner in an owner-run channel (ADR 0020), from their own session. A claim
  never overrides its own lineage, whatever its member may do.
- *What may be named* (`offeringAdverts`, `offeredKeys`): a run that a wrapper of an agent in `work` or `overflow` advertises for that
  workspace, under the same per-agent rules as an offer. A wrapper that is offline or draining still counts, since it
  comes back. Else `run_not_offered`, with the list.
- *Each later step is judged again* (`takeLineageRun`): the same predicate, in the successor's channel, on the active
  configuration, with the setter's stored session facts, so never with wider rights than they had. A step it does not
  apply to runs its channel's run. That is recorded as an event with a code, and `mue why` words it. A new lineage
  starts without it.
- *A run that has started keeps its settings.* A claimed thread is refused, or with `--lineage` left as it is.
- *What ends one*: `--clear`, a `--lineage` that replaces the lineage's, a channel that turns to `deny`, and a hand-off in
  a `runs_on: owner` channel whose new owner it does not hold for (`rejudgeOwned`: the setter's rights and the agents
  that may take the thread both follow the owner). The setter losing their rights in another way ends nothing on a
  thread that already has it.
- *When it ends depends on the thread's state.* One that has not started (`blocked`, `ready`, `waiting`) loses it at
  once. A claimed thread keeps its run, its key and its agent's admission, and a finished one the record of what it ran
  on; only `ended` is noted in the stored override (a `deny` merge leaves finished threads alone altogether). It goes
  when the thread goes back to work: `setState` calls `backToWork` on every move from claimed or finished to an open
  state, which also gives a thread without an override its lineage's current one. An offer that was not activated has not
  started, so it lapses.
- *Each thread is judged in its own channel, also to take one off.* Where the actor of a `--lineage` has no rights, the
  thread keeps its override, now and when it goes back to work, and someone with rights there takes it off with
  `--clear`. The answer names only threads in channels the actor sees.

**Model options.** A model takes settings beside its effort (`fastMode`, `serviceTier`, `ultracode`), and which ones
differs by model and changes with T3 Code. So Mue lists none of them: `process.run.options` takes any name with a string,
number or boolean, and the wrapper's advert says what each model takes. `host.hello` leaves out what is no run or option
(`advertRuns`), since other agents' offers read it too.

- *Advertised* per run (`runs[].options`): `{ id, type: "boolean" }` or `{ id, type: "select", values }`, from T3's
  `optionDescriptors`. The effort stays `efforts`. An option T3 marks as an agent's own session mode (`role: "mode"`) is left
  out: it can skip approvals, and that is for `runtime_mode` and the wrapper's ceiling on it to decide. A wrapper from before
  options advertises none, so it takes no run that has any.
- *Matched strictly* (`optionProblem`): an offer, a lead's wake, an override and a reroute all need a wrapper whose model takes
  every option at that value. Nothing is dropped silently: a run would look faster, and not be. The run key does not
  change, so holds, claims and stored threads read as before; the offer query leaves out the threads whose options a
  wrapper does not take (`optionSkips`), as it does those above its `runtime_mode`.
- *Set for a while* by `mue reroute --option key=value`, without `--run` too: it is stored as changes to the options of the run
  beneath, so what it does not name stays the channel's; `key=` takes one off and `--clear-options` starts from none.
  Without `--run` it also stores the model they were judged for (`options_on`), the configured channel's, and they change
  only a run on that model: a thread pinned to another keeps its options, and the answer counts those. A merge that
  changes the model leaves the rest of the reroute on, or lifts it when nothing else is left of it (`spentOn`). So a reroute
  never makes a run ask for an option that nobody judged on its model.
  `mue override --option` stores the options the run then has. Without `--run` it keeps the thread's run, and is refused
  with `--lineage`: the later steps may run other models.
- *Refused* as `option_not_offered`, naming the model, the option and what the model does take. `mue why` says the same.
- *A conversation keeps the options it was created with*: a run whose options changed starts a fresh one.
- *A person's own agent* ([ADR 0027](0027-own-agents.md)) never gets its lead channel's options, as it never gets its run: they can
  cost more, on that person's subscription.

**`access.grants.overflow`**, beside `work`: agents that only an override reaches, and that a project lead may put on a reroute. Automatic
dispatch pulls from `work` alone. The grant gives no right of its own, and a manager does not inherit it. Offers,
activation and secrets admit an overflow agent only for a thread that has an override.

**`ops.run_override: deny`** keeps overrides and reroutes out of a channel. It is inherited; `allow` sets it back.

**Reroutes.** `mue reroute <channel>` sends one channel's work somewhere else until it is lifted. Three tools, one
target each: a thread (`mue override`), a project's lead (`lead_run` and `lead`), a channel (`mue reroute`). A reroute
never matches by model or provider, never covers the installation or a channel's sub-channels (decided 2026-12-22).

- *What it changes*: the run (whole, as an override names one), its options, `workspace`, `worktree`, `runtime_mode`; the **agents** in
  `work` (people in `work` stay); the prompt, replaced or with a note ahead of it; `ops.max_concurrent`; `ops.runs_on`.
  What it leaves out stays the channel's. It never changes exits, schedules, `process.policy`, secrets, the script, `max_loops`
  or any other grant: policies are still added after a replaced prompt. A script channel changes only its agents and
  `max_concurrent`. A channel on a sensitive tree admits a stand-in only if `ops.agents` does.
- *Who may* (`mayReroute`): channel admins, so installation admins too, and, where the channel says `ops.reroute: lead`,
  a project's lead in its wake: that project's where the channel names one (`project:`), else any project's lead who
  reads the channel. A lead picks agents from `work` and `overflow` only, and does not raise `runtime_mode` above the
  channel's. A claim or a wake never reroutes the channel it works in. `ops.reroute` is not inherited, unlike the keys
  beside it: each channel is opened by itself. This gives channel admins a right they do not have in configuration,
  where `process.run`, `prompt` and `policy` are an installation admin's: decided so because a reroute is temporary,
  visible and logged.
- *How it is built*: a layer over a compiled snapshot (`overlay`), kept in `channel_reroutes`. `active` answers the active
  revision under its reroutes, and `pinnedFor` a thread's pinned revision under the same ones, so everything that reads a
  channel reads it rerouted, whatever revision a thread is on. A stored revision is never changed, and `configOf` takes the
  layer off wherever configuration is written or compared: a draft, a merge or a move never contains a reroute.
  `config_active.reroutes` names the set in force and is null without one, so nothing more is read then.
- *What moves*: everything not started (`blocked`, `ready`, `waiting`). Offers match on the run key and workspace a thread
  stores, so a set and a lift write those again (`restamp`), and let go of a wrapper the thread was kept for if it no longer
  works there. A claim records the reroute it was offered under (`claims.reroute_id`) and keeps it until it ends, for its
  secrets and files too. An offer that was not activated has not started, so it lapses; a lead's wake already offered does
  not, and starts on the run it was offered. A run that ends reads the configuration under the shared guard, as an exit does,
  so one that ends while a reroute is set or lifted goes back to work on the channel's run as it then is.
- *One per channel.* A new one replaces it whole and says so. It ends when lifted, when its `--until` has passed (the
  sweeper, within a minute), or when a merge leaves nothing of it standing.
- *A merge judges it again* (`settleReroutes`), by the rules it was set under, so access taken away in configuration does not
  live on in a reroute. An agent that may no longer stand in (it cannot read the channel, is off its allow-list, or its work
  filter skips it) drops off: `reroute.narrowed`. It does not come back by itself, and its run under way gets no more secrets
  or files. The reroute is lifted when none of its agents is left, or when the channel is gone, denies reroutes or no longer
  runs what it changed (for options alone: the model they are for). One a lead set (`channel_reroutes.lead_project`) keeps a lead's limits: its agents must still
  be in `work` or `overflow`, and it is lifted when the channel no longer opens to that project's lead or gives less
  `runtime_mode` than it took. Whoever set it is not judged again. Any other merge leaves it on.
- *Refused*: a run that none of the resulting agents offers in the resulting workspace (`run_not_offered`, with what each
  offers). An offline wrapper counts, and is named as offline. Where no agent works, as on a lead channel, the leads that
  follow the channel's run are asked instead, by the wrapper that takes their wakes. As with agents, one that offers it is
  enough, and the answer names each lead that could not wake, also where other agents work. With `runs_on: owner` it names
  the threads whose owner has none of the agents.
- *Shown*: a banner on the channel and a list on Operations, each with Lift; `mue why`, the thread and its claims say
  that a reroute applied, and who set it. `reroute.set`, `reroute.narrowed` and `reroute.lifted` are events.

**Probe back-off.** A provider held for a usage limit is tried again at the reset it reported, or after 30 minutes. Each
run that then meets the limit again makes the wait longer: at least 1 hour, then 2 hours each time, until one gets through
or `mue hold-clear` ends it. A sign-in hold (`auth`) stays at 30 minutes: a person ends it.

**A lead's run.** `lead_run` in `project.yaml` and `run:` in a lead template name a whole run for the lead, optionally
with its workspace. A lead thread itself takes no override: no verb moves one (ADR 0009), and the project already has
the setting. Changing the whole run, by `lead_run` or by a template with a `run:`, takes the right to make that agent the lead. The agent's own wrapper must offer the run.

**Not decided away.** An adapter whose runs start by a push from Mue instead of a wrapper's poll (`transport: push`)
stays possible: it would be one more column of the adapter table. Nothing here builds it.

**Stored revisions.** Threads pin configuration revisions, and any stored one is compiled on demand. As with
[ADR 0021](0021-email-routing.md)'s `ops.email`, a stored run with no `adapter` reads as `t3code`, exactly as it always
ran. New configuration (`fresh`: drafts, validate, merge, moves) must name it on every run it adds or changes. A run kept
exactly as the revision it replaces has it is not refused, so nothing freezes between a deploy and the move, and other
edits go through.

**The move.** `mue config-adapters` (`POST /v1/config/adapters`, installation admins, also a button on Configuration)
builds one draft that adds `adapter: t3code` to every run that names none, in channel files and the `_*.yaml` bases they
extend, and leaves the rest of each file as written. An admin reviews and merges it. Until then `mue config` and the
Configuration page tell admins how many channels are left.

**No hash changes.** A process ID and a step's fingerprint are computed without `adapter: t3code`, so merging the move
changes neither, and a conversation continues across it.

**Rolling back.** An older server refuses the key as an excess property, in the active revision and in every revision
a thread is pinned to; it does not start. Merging a reverse draft is not enough, because threads posted meanwhile stay
pinned to the revision that has the key. `mue-server admin drop-run-adapters`, from the newer server, takes
`adapter: t3code`, and `options`, out of every stored revision in place, in one transaction. This is the one place that rewrites stored
revisions. It is safe because a revision reads the same with and without the key. It keeps revision IDs, so pins stay.
Open drafts are not changed: one that names adapters is closed and made again. The steps are in [Run adapters](../agents.md#run-adapters).

A run's options, which every server before them refuses, come out with `mue-server admin drop-run-options`;
`drop-run-adapters`, `drop-reroutes` and `drop-run-overrides` take them out too. An override or a reroute may keep its own:
that server does not read them. They mean something, so an upgrade after it needs them merged again. It is also from before
work on cloud runners, so where `work:` or `environment:` was used, `drop-runners --work` goes with it (ADR 0028).

Run overrides have the same problem twice over: the older server refuses `overflow`, `run_override` and a template's
`run`, and it would start an overridden thread with its channel's provider under the override's key. `mue-server admin
drop-run-overrides` ends every override, on claimed and finished threads too since that server could start them again, and takes those keys out of every stored revision ([Run overrides](../agents.md#run-overrides)). Unlike the
adapter's name, those keys mean something, so an upgrade after it needs them merged again.

Reroutes have it as well: the older server refuses `ops.reroute`, and would start a rerouted thread with its channel's
provider under the reroute's key. `mue-server admin drop-reroutes` lifts them all, writes every thread's run key as
configured, and takes the key out of every stored revision; `drop-run-overrides` does the same first.

## Consequences

- Adapters need no database migration: a thread's `run_key` is what it was. Overrides add three nullable columns; reroutes a table and
  three columns with a default or null.
- `mue queue` lists an agent's `work` channels, so a thread an override sent to an overflow agent is on its queue only
  once it is held or staged. `mue why` on the thread names the agent.
- A configuration file written for an older server (a script, a saved export) needs `adapter` before a new server takes
  it. An export imported with `config-import` over runs that are unchanged goes through.
- A base (`extends`) and the channel's own run merge key by key. A channel that changes the adapter of its base's run
  also inherits its `provider` and `options`, which the new adapter may refuse: such a channel needs another base. So does
  one that changes only the model of a base with options that model does not take.
- `process.run.adapter` stays optional in the channel schema only so that old revisions compile.
