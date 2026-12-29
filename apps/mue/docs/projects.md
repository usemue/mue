# Projects

Project tags, the agents that lead projects, and swarms.

- [Project tags](#project-tags)
- [Project leads](#project-leads)
- [Swarms](#swarms)

## Project tags

A thread can carry several **project tags** ([ADR 0009](adr/0009-project-leads.md)). A project is
`projects/<slug>/` in the workspace repo.

- A new thread takes its parent's tags and its channel's default. Set the default with `project: <slug>` in
  `channel.yaml` (or a `_*.yaml` base). Sub-channels inherit it; `project: none` clears it for a subtree. An
  unknown or retired project tags nothing.
- Starting a task tags its thread with the project; the task link itself is unchanged.
- `mue tag <thread> <project>` adds a tag, `mue tag <thread> <project> --remove` (or `mue untag`) takes it off;
  the thread page does both. You need read on the thread and on the project's plan files; an untrusted claim
  cannot tag. A retired project can be removed, not added. Changes emit `thread.tagged` / `thread.untagged`.
- `mue project <slug>` and the project page list the project's tagged threads you can read, open ones first.

## Project leads

A project starts from a **goal and a lead** ([ADR 0009](adr/0009-project-leads.md)); `tasks.yaml` and
`channel` are optional, for projects that also keep a plan.

- **Lead templates** are configuration: `policies/leads/<name>.md` with front matter `title`, a one-line
  `description` and optional `model` / `effort`, or a whole `run:` ([Run overrides](agents.md#run-overrides)); the body is the lead's standing prompt. A project picks one with
  `lead_template:` (default `default`, built in unless `policies/leads/default.md` replaces it) and adds to it with
  `lead_prompt:`.
- `project.yaml` keys: `title`, `owner`, `goal`, `lead`, `lead_template`, `lead_prompt`, `lead_model`, `lead_effort`, `lead_run`,
  `parent`, `lead_channel`, `feed_every` (plus `channel` for a plan). On write, the lead must be a member, the template must exist, a leads channel
  must be set and each `parent` must be another project, with no cycle through any of them.
- **Several parents** ([ADR 0025](adr/0025-several-parents-and-follows.md)): `parent:` is one slug or a list
  (`parent: [pa, support]`), stored as one ordered list. No write adds a second kind, and an instance keeps its kind
  among its parents. Every parent's lead gets the child's lead thread in its feed; `mue project` shows `parents`.
- **Following departments**: a kind may list `departments: [<slug>, ...]` (its own, never copied into an instance).
  `mue follow <instance> <department>` and `mue unfollow …` add or remove one in the instance's parents (its own lead
  in a wake of it, its owner or an admin, who may also edit its `project.yaml`); `mue follows <instance>` lists them.
  Nothing new is followed when the instance or the department is concluded. The department's next digest gives the new
  follower's lead thread ID, never its name: the digest's readers may not read that project.
- **A kind's instances with their own settings** ([ADR 0009](adr/0009-project-leads.md), I-5): a kind's
  `project.yaml` may have `instances:`, a map of any of `lead`, `lead_template`, `lead_channel`, `lead_prompt`,
  `lead_model`, `lead_effort`, `lead_run` and `feed_every`. New instances take those; what it leaves out is the kind's own
  top-level key (the model, effort and run count as one). The kind's own lead keeps the top-level keys. Whoever may post in
  the instances' channel may start one. Changing what instances take, by writing the block or by taking it out, needs the
  authority to assign that lead in that channel.

  ```yaml
  lead: assistant
  lead_channel: ops/assistants        # where the kind's own lead talks
  instances:
    lead_channel: assistants          # where each instance's lead talks
    lead_run: { adapter: t3code, provider: antigravity, model: gemini-4-neon, effort: high }
  ```

  An instance keeps what it started with. `mue kind-apply <kind> --fields lead_channel,lead_run [--instance <slug>]`
  (installation admins) previews giving its open instances those settings again, and prints the command, with the
  preview's `--plan`, that does it. Naming any of `lead_model`, `lead_effort` and `lead_run` applies all three. A changed
  `lead_channel` moves their conversations: whoever reads the new channel reads all of them. Going back to an older server needs nothing first: it passes over `instances:`, and new instances take the
  top-level keys.
- `mue project-new --goal @file [--lead-channel <path>] [--lead <agent>] [<slug>] [--title …] [--template <name>]
  [--owner <handle>] [--parent <slug>]…` writes it; the goal's first line names it and you own it. You need `edit`
  on `projects/<slug>/project.yaml`.
- A project with a lead has one **lead thread**, in the channel named by `leads:` in `ops/installation.yaml`. It is
  in state `lead`: never settled, offered, claimed or counted as work. Whoever can read the project reads it and
  posts to it, whatever the leads channel's grants: `mue lead <project> "<text>"` (or `mue reply`). An agent
  lead is one long-running conversation, woken on its host's lead lane when something new reaches the thread or the
  timer it set fires (`mue lead-wake <project> --in 2h`). It holds no claim: it acts with its agent's own session,
  which its wrapper keeps (only while its agent leads a project), and its wrapper names the wake its run is in
  (`MUE_LEAD_WAKE`), so the server knows which lead thread's wake wrote each post. A lead that cannot wake (no `process.run` on its lead channel, no wrapper of its agent
  online offering that run) says why on its project. The server posts a feed digest
  there at most once per `feed_every` (default `5m`, at least `1m`): IDs, states and exits of the project's tagged
  threads, new posts in the lead threads below it, and the instances that follow it or stop.
- `mue project <slug>` shows the goal, lead, template, run settings, parents and lead thread.
- **Projects page: an inbox.** Each project is a conversation, the newest first, with its last message and a mark
  when its lead cannot wake. A project opens as a chat with its lead (yours on the right, the system's in the middle,
  Enter sends), with its tagged threads (Working, Open, Done) in a side panel and its plan, when it keeps one, a click
  away. **New** is a new conversation: the lead channel, the agent that leads, and the prompt; name, template, owner and
  parent are under "More options". The CLI does the same: `mue projects`, `mue project`, `mue thread <lead thread>`,
  `mue lead`, `mue lead-wake`, `mue lead-templates`, `mue members`, `mue project-new`.

### Several parents: deploying, and going back

**Deploying.** Migration `0060_project_parents.sql` replaces the column `projects.parent_slug` with the list
`parent_slugs`, so a server from before it cannot run on that database: project pages, project edits and digests fail,
while threads and leads' wakes go on.

1. Back up the database.
2. Stop the older server. Never leave one running beside the new one.
3. Start the new server, which migrates. Check that `mue project <slug>` answers.
4. Upgrade the CLI (`mue upgrade`; wrappers do it themselves). Only then name several parents, or `departments:` on a kind.

If your deployment puts the previous release back by itself when the new one fails its health check, that release
answers, but on a database it cannot fully use: deploy a fixed build, or do steps 2 and 3 below and start it again.

**Going back** to a server from before it. Nothing is lost: the lists stay in the database and in each `project.yaml`.

1. While the new server still runs, find the projects whose file has a list, on the server's machine as its user. An
   older server cannot read one, not even a list of one written by hand (`parent: [support]`), which the database does
   not tell from plain text: it refuses to edit that project, and wakes its lead without its goal.

   ```sh
   git -C "${MUE_HOME:-$HOME/.mue}/repos/workspace" grep -nE "\bparent[\"']?[[:space:]]*:[[:space:]]*([^[:space:]a-z0-9\"']|\$)" HEAD -- 'projects/*/project.yaml'
   ```

   Give each one parent, for an instance its kind: `mue project-edit <slug> --parent <slug>`, which writes it as plain
   text. Note what you took out. Run the command again: it should list no `parent:` key (text in a goal may match).
2. Stop the server and back up the database.
3. Run this against the database:

```sql
begin;
alter table projects add column parent_slug text;
update projects set parent_slug = parent_slugs[1];
delete from schema_migrations where name = '0060_project_parents.sql';
commit;
```

4. Start the older server.

Starting the new server again migrates again. A project whose first parent did not change meanwhile keeps its list.

## Swarms

Any open thread becomes a swarm with `mue swarm start <thread> --goal …` (or **Start a swarm** in its options
menu): a person owns it, invites people and agents with briefs (`mue swarm invite <thread> @agent --brief @file`,
roles lead, worker or verifier), and the board beside the conversation holds its items ([ADR 0017](adr/0017-swarms.md)).
Swarms are flat: one per thread, no swarm under another. Each agent seat is a child thread staged for its agent, so it
runs on the ordinary wrappers; a swarm runs at most `--max-running` (6) of them at once and queues the rest. Seats hunt
their own brief first, post into the huddle with `mue swarm post` (the lead's digest with `--digest`), wait for new
direction with `mue swarm wait`, and are woken by the next brief. A schedule whose entry carries an
installation-admin `swarm: { owner, limit, max_running? }` block lets its own run start a swarm for that person: the
run's claim may `mue swarm start` its thread and leads it from the huddle (`mue swarm wait <huddle>` parks it until a
board event or the owner's post). Give a hunter's brief a floor in its `done_when`
(for example "at least 15 minutes, or 5 findings"): a hunter told only to cover its target declares it covered in minutes.
After its first wait (or `mue board` read), each turn a worker or verifier starts carries the board items others changed
since its last turn that touch its target's paths, its brief's `--keywords` or its own items (at most 8). A verifier,
a fork, or a seat invited with `--context-slice` starts with the relevant items already on the board (at most 10).

- **Board:** fixed statuses (open, investigating, confirmed, dead end); items with links, evidence and history (thread
  events); the verification gate (the mover is neither the item's adder nor any evidence author, counted by seat); a
  confirmed item leaves it only through Dispute. Only the person owner changes `max_running` and the stop rule; ADR
  0017 has the full authority table (who may do what, by role).
- **Forks:** `mue board fork <item>` runs an item in its own thread, one level, as one more seat (its limit, queued
  like a seat); its brief and the item quoted are its whole prompt, and its exit writes back to the item one step short
  of confirmed (another seat verifies).
- **Limits:** weighted tokens (uncached input + cache writes + output + a tenth of cache reads), counted live from
  each wrapper's heartbeat (`usage_delta`, read from the provider's session log and reconciled with T3 when a turn
  ends). The swarm and each seat take a limit or none (caps, not reservations); a seat over its own or the swarm's
  limit is interrupted and parked until it is raised (`mue swarm budget <thread> [--seat <seat>] --limit N`). Digests
  carry the spend by role (hunting, verification, triage, forks). The stop rule (spend past P% of the limit) pauses
  the swarm and asks its owner; a raise or the owner's resume clears it.
- **Stop** (`mue swarm stop`) releases every seat but a fork's (forks run on) and freezes the board; the thread stays with its holder, who takes an exit.
