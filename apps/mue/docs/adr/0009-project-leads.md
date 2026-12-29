# 0009 · Project leads

Status: accepted. ADR 0025 amends it: `parent:` is one slug or a list, and an instance may take other parents beside its
kind. Step 6 of the unified agent runners gives a kind an `instances:` block and I-5 its one exception, `kind-apply`.
ADR 0027 narrows I4, I12, I13 and who may lead for a person's own agent.

## Context

Workers taking several channels at once need an explicit order. Concurrent runs in a shared checkout can interfere; `capacity: 1` prevents collisions but requires deliberate sequencing.

A project starts from a goal and a lead, with a task list and destination channel optional. A long-running lead session orders, starts, stops and restarts work, talks to other leads and reports up, without counting as implementation work. A meta lead coordinates project leads.

## Decision

- **A project is a goal and a lead.** `project.yaml` takes `goal` (free text: what the project is for and when it
  is done), `lead: <handle>`, `lead_template: <name>` (default `default`), `parent: <slug>`, and `lead_prompt:` for an
  extra project-specific prompt. `tasks.yaml` and `channel` are **optional**: a project without them is valid. A
  project that has a plan keeps "start next task" and `from_task` exits, unchanged.
- **Creating a project.** `mue project-new <slug> --title … --goal @file --lead <handle> [--template <name>]
  [--owner <handle>] [--parent <slug>] [--lead-channel <path>]` (and `POST /v1/projects`) writes
  `projects/<slug>/project.yaml` in the workspace repo through the ordinary plan write. Its owner is the creator, or
  the enabled member `--owner` names (the creator or someone above them; an owner or admin anyone), and is held by the
  server, not the file (see "Ownership and lifecycle are server-held"). `--kind <slug>` with only the goal starts an
  instance of a kind. So whoever has `edit` on that
  file under the path rules may create it. When it is written, the server checks that the lead is a member, that the
  template exists, that there is a lead channel (the project's `lead_channel:` or the installation's `leads:`), and
  that `parent` is another project the writer can read (one they cannot is missing to them, unless the
  file already names it) and following parents never comes back to this one. Parents are followed as the write would
  leave them, so one batch can create a parent with its child but never commit a cycle. A workspace
  repo cannot see the configuration repo at compile time, so a template removed later shows as missing on the
  project and refuses the next edit of its `project.yaml` until fixed.
- **Editing a project, and one rule for every surface.** Many members use only the UI, others
  only agents through the CLI; both are first-party, and the configuration files stay the shared source of truth.
  - *Edit.* `mue project-edit <slug> [--title] [--goal @file] [--lead|--no-lead]
    [--template|--no-template] [--lead-channel|--no-lead-channel] [--parent|--no-parent]
    [--lead-prompt @file|--no-lead-prompt] [--lead-model|--no-lead-model] [--lead-effort|--no-lead-effort]
    [--lead-run <run> [--lead-workspace <name>]|--no-lead-run]
    [--feed-every|--no-feed-every] [--base r<rev>]` (or `--kind|--no-kind` alone) and `PATCH /v1/projects/:slug`: a field given is set, `null`
    (`--no-<key>`) removes it, an absent one is unchanged. The server reads the file and sets or removes those keys
    only, keeping comments and the keys it does not know (`channel`, others), then writes it whole through the same
    plan write and checks, based on the revision the editor read (`--base`; else the one it just read). `project.yaml` is vouched, so a file changed since is a 409, never a
    merge. The project page's "Edit project" is a form over these fields, not the raw file. Since the edit writes the
    file whole, its writer becomes `project.yaml`'s last writer: a member who may edit the project but may not post in
    its agent lead's channel withholds the file's title, goal and `lead_prompt:` from the lead's wakes (I4, below)
    until someone who may post there saves it again, and the form says so (`withheld` in lead options).
  - *Lead options.* `mue lead-options [--lead-channel <path>] [--project <slug>] [--owner <handle>]` and
    `GET /v1/lead-options`: the channels where the viewer may create a lead (ordinary channels they may read and post
    in, when they may edit the project's `project.yaml`), the installation's `leads:` and whether they may use it, the members they may make the
    lead in the chosen channel, every other member with the reason, and owners: for a new project whom they may name
    with `--owner`, for an existing one whom they may transfer it to. It asks the write's own checks (`leadAssignment`
    against the stored owner, `ownerAssignment`, the declared lead channel's), so the New project and Edit project
    pickers offer what the write accepts.
  - *No file named to a member.* A refusal of `project.yaml` carries a stable `reason` and a `ui` wording, by role and
    naming no file; the CLI keeps the text that names the key to fix. On the project page a missing lead, lead channel
    or template, or a lead thread waiting for a channel, is a button that opens the form at that field, shown only to
    a viewer with `edit` on its `project.yaml` (`can.edit` on `projects.get`); anyone else reads who can, by role.
  - *A lead in the installation's `leads:` channel.* Whoever makes a lead there must read and
    post in it, as in a declared `lead_channel:`: checked when a write creates the project or changes its projected
    lead or lead channel while no `lead_channel:` is declared (refusal `leads_no_post`). Lead options offer the
    installation's channel only where the viewer may (`leads.allowed`).

- **Project tags.** A thread can carry several project tags (a `thread_projects` table). A child
  thread gets its parent's tags, except retired ones (as with the channel default). A channel can set a default with `project:` in `channel.yaml`. Members
  add and remove tags on the thread page or with `mue tag <thread> <project>` / `--remove`. The
  link from a task to its lineage (`lineages.project_id`) is unchanged; a task's thread is tagged with
  its project. sub-channels inherit `project:` and
  `project: none` clears it; a router's default is not carried into its arms by routing. A tag records who
  added it (none when inherited). Adding or removing one emits `thread.tagged` / `thread.untagged` with the
  project ID only. Tagging needs read on the thread and on the project, never from an untrusted claim. A
  retired project can be removed but not added. The project page lists the tagged threads the viewer can
  read (visibility applied before its limit of 200) and says when it shows only the latest. The migration tags every thread of a lineage that already
  has a `project_id`.
- **Lead.** `lead: <handle>` must be a member (a person or, most often, an agent). The project's owner, held by the
  server, stays the person who is accountable. `parent: <slug>` names the meta project, whose lead is this lead's meta lead.
- **Lead templates.** Known starting prompts replace a single `policies/lead.md`: files in the configuration repo,
  `policies/leads/<name>.md` (for example `technical`, `security`, `manager`, plus `default`). Front matter gives a
  `title` and a one-line `description`, and may set the lead's run settings, `model` and `effort`, which a project
  overrides with `lead_model` / `lead_effort`; or a whole `run`, as a project's `lead_run` does (ADR 0023). The body is the lead's standing prompt: its role, what it watches,
  when to escalate. Templates are configuration, so they are admin-approved and go through drafts. A project does not
  carry template text of its own: it adds to its template only through `lead_prompt:`.
  Admins manage them from the UI and the CLI alike: "Lead templates" on the Projects page and "New template" in the "New project" gallery, or
  `mue lead-template-new|edit|remove`. Each change is one applied draft on `policies/leads/<name>.md`, and the
  configuration's validation stays the rule, its message returned without the path. Each draft is based on the
  configuration it was worked out from, so a change committed meanwhile to the same file answers 409 instead of being
  overwritten (a create, `template_exists`). `mue lead-templates` lists, per
  template, the projects that use it (`default` counting those without `lead_template:`); removing one still in use
  is refused with that list (`template_in_use`) until confirmed (`--yes` in the CLI, a confirmation in the UI), and
  those projects then show their template as missing. The removal runs in the workspace's writer queue, with every
  project write: a project started meanwhile is either in that list or refused because its template is gone. Members who are not admins see no such actions and read that
  an administrator can add templates.
- **Pre-populated context.** The lead's first wake gets three things: its template, the project's goal and its
  `projects/<slug>/lead.md` notes if any. After that, the lead thread's conversation is how the owner keeps
  feeding it information.
- **Lead thread.** Every project with a lead has exactly one lead thread, for life. It is made the first time the
  project has a lead, opens with the goal and the template's title, and is kept when the lead changes or is removed.
  It lives in the project's lead channel: `lead_channel: <channel path>` in its `project.yaml`, else the channel the
  installation names, `leads: <channel>` in `ops/installation.yaml` (see *Department lead channels* below). Its access is its channel's, with no exceptions: reading it needs `read` on its *current* channel, and talking to the
  lead needs `post` there (`mue lead`, `mue reply`, editing a post, renaming the thread), never from an untrusted
  claim. To anyone without `read` it is missing, listings, search, inbox activity, live sync events and runs
  included. When `leads:` names another channel, activating that configuration
  moves the lead thread of every project without a `lead_channel:` that is in the old `leads:` channel (all of them
  when there was none) to it (one `lead.moved` event each), so the old channel can then be removed. Only an activation
  that changes the channel `leads:` resolves to moves anything; a channel that still holds lead threads can be neither removed (`channel_has_work`,
  the hint naming both fixes: point those projects' `lead_channel:` elsewhere, or change `leads:`) nor made an
  experiment router (`router_has_work`). A channel move rewrites `leads:` like `resolver:`. Admins set or clear
  `leads:` from the "Lead templates" panel (a picker of ordinary channels) or with `mue leads-channel <channel>|--none`:
  one applied draft on `ops/installation.yaml` that keeps the file's other keys and comments, activated as above. It rests in a thread state of its own, `lead`: it never settles, is never offered, claimed or worked
  (every verb, run, tag and `after` dependency refuses it), and every open-state filter (queues, My work, channel
  counts, flow, statistics) leaves it out. The project page becomes the lead thread's conversation beside a board of the project's tagged threads.
- **Department lead channels.** A department runs its projects' leads in a channel it
  controls, and several projects share that channel: `lead_channel: <channel path>` in `project.yaml`. Without it, the
  lead thread lives in the installation's `leads:` channel, as before; with it, a project may have a lead even when
  `leads:` is not set.
  - *Checked when `project.yaml` is written*, on every write that names it: the channel exists (one the writer cannot
    read does not, to them), is not an experiment router, and the writer may `post` in it. That is how a department
    keeps its lead channel to itself. *Plan reading:* every write, not only the one that changes it, so a writer who
    may not post there cannot edit that project's `project.yaml`.
  - *Who a lead acts for* is checked against the project's own lead channel (an owner or admin agent only from a
    `restricted` one; the lead may read and post there), and again when `lead_channel:` changes, not only `lead:`.
    *Plan reading:* whoever may post in the lead channel talks to the lead, so moving it is assigning the
    lead again, with the whole check.
  - *Moves.* The lead thread is created in the project's lead channel. When `lead_channel:` changes or is removed,
    projecting the commit moves the thread (one `lead.moved` event, `payload.from`). A live wake is not ended there:
    its trust record holds the channel, so its next heartbeat ends it (`lead_revoked`), as for a `leads:` move.
    Moving a lead conversation needs authority over the channel it is in as well as the one it goes to: a write that
    changes or removes `lead_channel:` of a project that has a lead thread is refused unless the writer may `read` and
    `post` in the thread's current channel, whatever it does to `lead:`. Removing
    `lead_channel:` moves the thread to the installation's `leads:`, which needs the same authority there, so a member
    without `post` in `leads:` cannot return a project to the default by deleting the line. Only a change of the
    `lead_channel:` text in the commit moves the thread (compared with the projection's `projects.lead_channel`): a
    sync or a restart that finds the same text never re-resolves the path, so a new channel made at a moved one's old
    path receives nothing.
  - *The checked move is the move made*. The check runs when the write is validated, outside the
    shared config guard; the move runs when the commit is projected, under it. An activation can land in between, so
    the check hands the sync what it authorised: the thread and the channel it was in (`from`), and a declared
    `lead_channel:` as the channel ID it resolved (`to`). The sync moves only that thread, only out of that channel,
    only into that channel. A thread an activation moved in the meantime (a default-following one to a new `leads:`)
    stays where it is: the commit stands, nothing is emitted, the server logs it, and the project then shows a
    `lead_channel:` that does not name its thread's channel, so its next edit is refused until it does. A path an
    activation rebinds in the meantime does not redirect the move (or the first lead thread). Without a declared
    channel the destination is `leads:` as the sync finds it, under the guard: that is the serial order "the write,
    then the activation", whose move of default-following threads would take the thread there anyway, so the writer
    places nothing where an admin's activation would not. A sync no write checked (a restart after a crash between
    commit and projection) moves nothing. Each outcome is then one serial order: write then activation, or activation
    then a write that keeps the thread where the activation put it, never a thread pulled out of a channel its writer
    was not checked against. Considered and not taken: holding the config guard from validation through projection.
    It closes the gap for any check-then-sync, but it holds a `for share` row lock across a Git commit, and an
    activation queued behind it would stall every other projection's own `for share` (row-lock waiters queue) until
    the write finishes; pinning is local and keeps the guard to one transaction.
  - *The move is authorised and made under one guarded snapshot*. Pinning IDs fixes *which*
    channels a move uses, not *who may* make it: an activation between check and sync can revoke the writer's `read` or
    `post` in the source or the destination without changing an ID. So the check also hands the sync its writer, and
    the sync, under the shared config guard and against the snapshot it projects with, checks again that the writer may
    `read` and `post` in the channel the thread is in and in the one it goes to (a declared one, or `leads:` as the sync
    finds it), immediately before the move. The checks at validation are an early refusal only. If either fails, the
    thread stays where it is, as in the case above: the commit stands, nothing is emitted, the server logs it, and a
    declared `lead_channel:` that no longer names the thread's channel refuses the next edit until it does. A revocation
    before the check refuses the write (`plan_invalid`); one before the sync lets it commit but moves nothing.
  - *No later activation completes a skipped move*. A skipped removal of `lead_channel:` still
    projects the text (`projects.lead_channel` is null, "follows `leads:`") while the thread stays in its old channel.
    An activation can be triggered by any member's `mue hide`, so it must not complete a move after the writer's authority is revoked. The sweep runs only when the channel `leads:`
    resolves to changes, and moves only the threads in the previous `leads:` channel (when there was none, every
    default-following one, as before). A skipped thread is in neither, so it stays until its project's next edit
    names its channel or an admin's `leads:` change takes it from the old `leads:` channel. Considered and not taken:
    keeping `projects.lead_channel` at the declaration the thread still follows. Every unchecked resync (a restart, an
    unrelated sync of the file) projects the text as it is, so it would reset the row and re-arm the sweep unless each
    of those paths learnt to keep it; limiting the sweep holds whatever the row says. The invariant: no thread is
    moved on authority its writer no longer holds, by the sync or by any later activation; only an actual `leads:`
    change, by its admin, moves default-following threads.
  - *A lead channel that no longer resolves.* `project.yaml` lives in the workspace repo, so a channel move cannot
    rewrite `lead_channel:`. The project then shows its lead channel as missing (`mue project`, the project page), the
    thread stays where it is (its access stays its current channel's), and the next edit of that `project.yaml` is
    refused until fixed, as with a missing template. The same holds when the path now names another channel than the
    one the thread is in (the old path reused). A reader who may not read the lead channel sees the text as written
    and `missing`, never its current path or whether it exists.
  - *Surfaces.* `mue project-new --lead-channel <path>`, `POST /v1/projects` `lead_channel`, a channel picker in
    "New project" (channels the member may post in, not routers, defaulting to `leads:`), and the lead channel on the
    project page and in `mue project`. The projection keeps the declared path in `projects.lead_channel`.
- **Event feed, throttled.** The server collects the events on tagged threads (created, state changes,
  claimed, staged, exited, asked, failed, run summaries). It posts at most one digest message to the
  lead thread every `feed_every` (default `5m`, set in `project.yaml`), and only when something
  happened. A digest lists thread IDs, states and exits, with no free text: event payloads have none
 , and the lead reads more with the CLI. A digest wakes the lead.
  - *Leads keep track of the leads below them.* A lead's feed also covers new posts in the lead
    threads of its child projects (projects that name it as `parent:`) and in lead threads it has messaged. The
    digest gives the thread and the post ID, not the text. The lead reads those threads with the CLI and answers by
    posting in them where its agent may post. This is how a lead of leads moves up and down the tree, including an
    admin lead of leads in a restricted channel above members' leads.
  - *How it is built.* The ops tick (every 15 s, on the leader) looks at each project that has a lead and a
    lead thread and is not retired. Its feed keeps an (xid, id) cursor in `lead_feeds`, bounded by the same watermark
    as the live tail, so an event that commits late is never skipped; the first time a project is seen the cursor
    starts at the head (nothing is backfilled). When a digest is due (`digest_at` older than `feed_every`), the events
    since the cursor are read: `thread.created`, `thread.state`, `thread.exit`, `thread.run` / `thread.unrun`,
    `claim.activated` and `run.summarized` on threads tagged with the project (tags as they are when read), and
    `message.posted` for a `post` in another lead thread that is a live child project's, or where a post was made under
    one of this lead thread's `lead` claims (*messaged*). A post is not news when this lead thread's own wakes made it
    (its `claim_id` is one of their `lead` claims), or its lead made it outside any wake: by author alone, one agent
    leading a parent and its child would never see the child's reports. The cursor always moves
    on; `digest_at` only when a digest is posted, so a quiet project reports its next event at once and never more
    than one digest per interval. `feed_every:` is checked as a duration (`5m`, `1h`, `1d`), at least `1m` (each
    digest can cost a model run), when `project.yaml` is written; one the server cannot read falls back to the
    default, and one below the floor waits the floor.
    What a lead hears of a budget (ADR 0028) is a digest of its own, outside this interval.
  - *Current lead, under lock.* The collector takes the shared config guard, the feed's row and then a share lock on
    the project row, and only then reads the lead, the lead thread and that thread's channel. A `project.yaml` write
    upserts the project row under the same guard, so a write that changes the lead or moves the thread either commits
    before the digest is authorised (which then uses the new lead) or waits until it is in. A digest is never
    authorised with the rights of a lead the project no longer has.
  - *No free text.* A digest is a message of its own kind, `digest`, from the server (no author). Per thread it gives
    the thread ID, then what happened in order: `created (ready)`, `claimed (cl_…)`, ``exit `pr_open` ``,
    `claimed → settled`, `staged --next`, `unstaged`, `run summary (cl_…)`; for lead threads, `new posts` and their
    IDs. No title, body, post text, handle or channel path. A value is rendered only when it looks like an ID or an
    enum. At most 40 threads and 12 events per thread are listed; the rest are counted.
  - *A person's own agent (ADR 0027)* is given less: only vouched tags, and projects of people who direct it.
  - *Whose feed.* The lead acts with its own agent's rights: a thread its lead may not `read` now (its current
    channel) is left out. Its ID would otherwise reach every reader of the lead channel.
  - *The wake has one path.* A digest is something unseen for `unseenByLead`, so the lead lane's offer, activation and
    heartbeat admit it with the one predicate (channel open, pause, kill switch, suspension, trust record); there is
    no parallel path. Digests carry nobody's text, so they enter a wake's prompt, its continuation and its follow-ups
    as from `@system`, and add no author to the trust record. A person who leads follows the lead thread, so digests
    reach their inbox; nothing runs.
  - *Every unseen digest, folded, apart from the posts.* A wake's prompt (fresh or continued) does not
    put digests in the members' posts' window: every digest no finished wake of this agent was given is folded into
    one `## Feed` block after the posts, per thread its latest six items, the threads last active first, at most 40
    threads, lead threads kept before tagged ones, with the
    rest counted. The count says only what is true: each digest in the lead thread lists up to 40 tagged and 40 lead
    threads and counts the rest, so a thread left out of the block may be only counted there too. So digests never crowd a member's post out, and a new lead after a
    `lead:` change gets the digests it never saw as that one block. The digests themselves stay in the thread as
    posted; a digest keeps its events (`lead_digests`) for the fold.
  - *Seen means given.* What a wake was given is recorded by message ID (`lead_inputs`): what its offer
    read first, in one statement (the root, the posts, including those of authors it does not trust, which it counts
    as left out, and the digests), and each follow-up its host acknowledges. A message is seen by a lead when a
    finished wake of its agent was given it; no `created_at` boundary decides it. A post or digest that commits after
    an offer read its inputs, however early its timestamp (a collector's transaction started before the offer), is a
    follow-up of that wake, and stays news until acknowledged. Members' posts keep their own window (20 in a fresh
    prompt, 10 in a continuation, 6144 bytes), with older ones counted and pointed to as before.
  - *A quiet thread is not read again (2026-12-22).* A lead thread only grows, and a check that finds nothing reads all
    of it. So when a full check finds nothing new, the server notes in memory, per lead thread, the reader (the agent, or
    its live wake), the thread's newest `message.posted` event and the members the lead trusts (`unlessQuiet`). While all
    three are the same, the next poll or heartbeat stops there. Only a new message or a newly trusted author can make
    something new, so nothing is missed: whoever posts in a lead thread locks its row and then emits that event, in the
    same transaction. *New code that posts there must do both.* A note is believed for 10 minutes, so a mistake here
    delays a message and does not lose it; a restart costs one full check per thread. *Considered and not taken:* a
    count kept by the database (a migration and a trigger), and a list of unread messages (a missing row is a message
    the lead never sees).
  - *A lead's own post.* A post never wakes the lead that made it: one is the lead's own when one of
    this lead thread's `lead` claims made it, or its agent made it outside any claim. By author alone, one agent
    leading a parent and its child would never hear the parent's wakes in the child's thread (the mirror of the feed's
    rule above), so a post its agent made under any other claim (a wake on another lead thread, a work claim) is news
    like anyone's: it wakes the lead and reaches its prompt, continuation and follow-ups. The lead prompt says that a
    post under its own handle that this thread's wakes did not write came from its wake on another lead thread.
  - *While a wake is not admitted (plan reading).* The feed keeps posting digests whatever admission says (posting one
    costs no run); admission only decides the wake. When the lead is admitted again (its channel unpaused, a kill
    lifted) it wakes once and is given every digest it has not seen, folded into one block as above. No digest is
    dropped across a pause; past 40 threads, the block counts the rest.
  - *Considered and not taken.* A collector that copies events into a per-project queue: a cursor per project reads
    the same events with less state. Digests as `event` messages: `event` also carries run notes on ordinary threads,
    and a kind of their own is what lets the wake count them and nothing else.
- **Lead messages.** Any member who may post in the lead thread's channel, including another project's
  lead, can message its lead at any time with `mue lead <project> "<text>"` or from the project page. A message
  is posted to the lead thread at once, outside the feed's throttle, and wakes the lead. The lead
  answers with a lead message of its own: to the sender's project when the sender is a lead, so the
  answer reaches that lead's thread; otherwise as a reply that lands in the sender's inbox. A meta lead
  works by asking its leads questions and reading their answers when they come back.
- **Lead lane.** An agent lead runs on its own wrapper in a lane separate from claims. The server
  offers the lead thread as a `lead` claim whenever there is something new. A lead claim takes no
  capacity, no channel slot and no checkout. It runs in the lead channel's workspace (settled below), never a
  worktree, and works only through the `mue` CLI. It may open documents (`mue doc`) and read threads and transcripts. Between wakes it parks,
  and the next wake continues the same conversation, the same way an answered ask does (ADR 0003).
  When the conversation gets too long, the lead writes its notes to `projects/<slug>/lead.md`, and the
  next wake starts a fresh conversation from them. A person who is a lead gets the same messages and
  digests in their inbox, and nothing runs for them.
- **Who a lead acts for.** A lead carries the will of the member who controls it.
  - *Assigning a lead.* Checked when a write creates the project or changes its projected lead or lead channel
    (`projectRow`, as the row will store them), with the writer and the owner the server holds. An owner or admin may
    name any agent. Anyone else may name an agent only when it is below them in People (`manager:` lines and team
    managers, at any depth; being its steward does not count), and the project's owner is then the writer or someone
    above them (`lead_owner_not_above`). Only an owner or admin may name an owner or admin agent (`lead_privileged`); in any lead
    channel, where its lead session acts as a member unless its wake is admitted in a restricted one (see the lead-session cap below).
    Until then, only while the lead's channel was `restricted`. A person lead needs no org-chart condition, since nothing runs for them. *Plan reading:* every
    lead, person or agent, must be able to `read` and `post` in the lead's channel, or the write is refused (a
    person would never see its inbox, an agent could never answer). With one installation `leads:` channel, a
    restricted one admits only owner and admin leads, and an unrestricted one admits admin-agent leads too, which act
    there as members; department lead channels let each project name its own. Existing projects are not migrated: the check runs on the next write.
  - *Leads talk through channels.* A lead messages another lead where its agent may post in that lead's channel.
- **Lead lane.**
  - *A wake.* The wrapper polls `host.offer` with `lane: "lead"` (only when `host.hello` says `lead_lane`), apart
    from work, so a wake never waits on capacity. The server offers the lead thread, as a claim of kind `lead`, to
    the agent its project names as `lead:`, when there is something it has not seen: the root (the wake trigger of
    a new project or a new lead, which carries no text) or a trusted post from someone else. One live wake per
    thread. The claim takes no capacity, channel slot or checkout, and the thread stays in state `lead`. Draining
    and provider holds apply at offer, as for work. A wake that did not finish (a lapsed offer, a failed or lost
    run) is offered again after five minutes, longer after several in a row.
  - *Where it runs.* The lead thread's current channel's `run:` gives the provider and a workspace the wrapper already has (so the
    lead sees the repository's agent guides), never a worktree. Model and effort are the project's `lead_model` /
    `lead_effort`, then the template's, then the channel's; a `lead_run`, or a template's `run`, names the whole run
    instead, and may name another workspace (ADR 0023). A claim records its run (`run_key`), and every hold,
    probe and capacity count reads the claim's run first; capacity counts only `agent` and `script` claims.
  - *Admission, one predicate.* Offer, activation and every heartbeat of a live or stale wake check the same rule
    on current state: the agent is still the project's lead, the project is not retired, the agent is not
    suspended, the thread's *current* channel is open (kill switches, pause, sensitive allow-lists, as for work),
    the agent may `read` and `post` there and may read its
    project, and the wake's trust record (below) still holds. A wake that fails it ends `lead_revoked`: the run is
    cancelled, nothing more is handed to it, it is never revived, and the next lead's wake is not held back. The
    kill switch picks lead claims by their thread's current channel. Kill and suspension end the wake and leave
    the thread a lead thread. A claim's own `channel_id` only records where the wake started: its runs, events and
    transcript sensitivity follow the thread's current channel (a transcript is sensitive under either the current
    channel or the one the wake started in).
  - *One trust rule, applied when a wake is built.* The trusted set is every member who may `post` in the lead's
    channel at that moment and is not suspended. `project.yaml` and `lead.md` keep their path rules for writing.
    A wake reads them at the project's last projected commit, and includes their text (title, goal, `lead_prompt:`,
    `lead.md`) only when the file's last writer, from that commit's author, is trusted; otherwise the prompt says
    which file was left out and why. Posts, follow-ups and files enter a prompt, or wake the lead, only from
    trusted authors, filtered before any limit; event messages never enter (feed digests, which carry no one's text, do). The root's body and every stored
    title never reach a prompt: the prompt renders a fixed header and the trusted title, else the slug.
    `lead.md` is included only when the agent may read it, and the prompt says when it may not read or edit it.
    *Plan readings:* old posts are filtered at every wake, not only new ones; a live wake ends when a recorded
    author loses `post` or is suspended (point 3 says "when a wake starts", and this is the conservative
    extension).
  - *Vouching (plan reading).* On `projects/*/project.yaml` and `projects/*/lead.md`, a write vouches for the file
    only when it replaces the whole file the writer saw: `mue doc-append` and `mue doc-patch` are refused
    (`whole_file_required`), and so is a stale-base write that would merge (`stale_base`). A byte-identical
    rewrite makes no commit, so it cannot vouch.
  - *How a wake ends.* When its run goes idle (a minute without a turn), the wrapper reports `idle`: the claim ends
    (`lead_idle`) and the conversation parks. The next wake continues it (ADR 0003) only while the last wake's
    trust record holds: the same agent, privilege, channel and restriction, and every author whose text it was
    given still trusted. Otherwise the wake is fresh and the parked conversation is released.
  - *Too long.* No hard limit. The harness (Claude Code, Codex) compacts a long conversation in place, so `too_long`
    is a last resort: the lead takes it only when its session can no longer work (the provider
    cannot compact it, or it is wedged). It first brings `lead.md` up to date with a whole-file write, then takes its
    one exit, `too_long` (`lead_fresh`); the next wake starts fresh from the template, the goal and `lead.md`. The lead
    keeps `lead.md` current on every wake that changes where the project stands, not only before `too_long`. `lead.md`
    is a workspace document, not configuration.
  - *The lead guide.* How Mue runs a lead is written once, Mue-wide, in `skills/mue/LEAD.md`: the
    wake, the parked conversation and what starts a fresh one, `too_long`, notes, timers, the feed, trust, rights and
    staging, and the lead's job and conversational discipline. It is not repeated in each template or in the prompt.
    A configuration without one gets the built-in (the seed's copy), as a project without a template gets the built-in
    `default`. Every lead wake is handed it in the skill bundle, and the wrapper points the lead at it *in place of*
    the worker skill (`SKILL.md`, whose first step is a claim a lead never takes). The prompt keeps only the facts of
    the wake: the thread, the project, notes path, template, goal, notes, what is new, and one line pointing at the
    guide. A template holds judgment and voice, not Mue mechanics. The guide is in the wake's fingerprint: editing it
    resends the full prompt once, in the same conversation. *Considered and not taken:* the guide inlined in the
    prompt (resent on every fingerprint change and counted against the prompt's size), and a line in the worker skill
    telling leads to skip its claim steps (a lead would still read a worker's guide first).
  - *Files and secrets.* A wake gets the files on its lead thread whose uploader is trusted, while its admission
    holds: only those no finished wake of its agent was given, on posts its prompt shows (ADR 0011); earlier ones are
    named on their posts, never sent again. It gets no secrets (*plan reading*: `claims/:id/secrets` refuses a lead claim).
  - *A person who leads* follows the lead thread when they become its lead (or when it is made), so its messages
    reach their inbox; nothing is offered to them.
  - *Outside the rule.* What the lead reads for itself during a wake with the CLI (documents, threads,
    transcripts, a left-out `lead.md` it may read) is read with its agent's own rights, as any agent reads the
    workspace. A lead that copies left-out text into its own write takes responsibility for it.
- **What a lead may do.** A lead stages and unstages runs (`run --now|--next|--last`), sets priority, cancels,
  kills, retries, reopens, posts and replies where its agent may, and creates threads, tagged with its project, in
  any channel where it can post. It never holds `work`. It acts with its own agent's rights and no others: a lead claim's token has exactly its agent's rights, and a project's workers do not report to its lead.
  - *A tag tracks, it grants nothing.* Tagging is a tracking device: it brings a thread, and the threads that
    inherit its tag, into the lead's feed, and is no permission to act on them. A lead is an agent with
    a set of rights, and it has exactly those: it stages and unstages runs, sets priority, cancels, fails, retries,
    reopens, posts and replies on a thread only where its agent may (a channel admin, an `operator`, a worker below it
    in People, its own `post` and `reply`), tagged or not. To schedule a department's work, its agent is given those
    rights by configuration. If its agent loses a thread's channel, even `read`, the tag stays on the thread but the
    lead is no longer told of it (the feed leaves out what its lead may not read); once it may read it again,
    the thread's next events reach its digest. *Considered and not taken:* rights from the tag (a member who may only
    read a thread could tag it and have a lead they talk to cancel it), and rights only from tags put by someone with a
    say over the thread (more rules, and a tagger to keep on inherited tags).
  - *An admin lead does what an admin does.* An owner or admin agent's lead, which leads only from
    a restricted channel, may merge the configuration drafts it prepares and do anything else an admin may;
    any other lead merges only what its agent's own rights allow. There is no lead-specific refusal.
  - *Only while admitted.* A lead claim's token authenticates only while `leadAdmits` admits its wake, not
    until the next heartbeat ends it (`claim_superseded`). So an admin agent's lead token holds admin rights only while
    it leads from a restricted channel, and a lead that loses its project stops at once. A request already in flight
    when a revocation commits is refused where it acts (`claim_superseded`, nothing written): every write a claim token
    can make re-checks the claim (`claimMayAct`) in the transaction that writes, with the snapshot its rights are judged
    against (`active(…, claimId)`, `stillActs`, `activeFor`). A configuration merge (drafts, approvals, show/hide, the
    People changes made as drafts) does it under the exclusive `config_active` lock, against the revision it replaces
    (member removal suspends the member and keeps an enabled owner there too, with the owner rows locked as suspension
    locks them: `config_active`, then `members` rows by id);
    everything else under the shared guard: closing a draft; posts, replies, renames, message edits, refs, releases,
    thread verbs, rework, answers, staging and unstaging, tags, arm pins; suspension, session revocation, tickets, webhooks, kill switches set and lifted, a
    project's next task; and workspace writes (documents, sync pushes, new projects), whose commit then follows as any
    member's write authorised when it starts. The guard orders the check with every activation; a revocation in the
    projection (lead changed, project retired, agent suspended) committed before it is read there. `mue claim` and
    exits act only on the wake's own claim, which they check in place (an offer activates only if `leadAdmits` admits
    it, else `offer_lapsed`); an active wake can only end itself there. Still checked only at
    authentication: reads (one in flight may answer), and the writes that use no right the agent's role adds: drafts
    made, edited or proposed (merging is what needs authority), uploads (attached only by a re-checked post or reply),
    the agent's own follows; passkeys and secret values refuse every claim token.
  - *Threads made tagged.* `mue post <channel> --project <slug>` (repeatable; `projects` on `POST
    /v1/channels/:id/threads`) tags the new thread as it is made, with `mue tag`'s checks (the poster reads the
    project, it is not retired, not an untrusted claim) and one `thread.tagged` event per project. Any member may use
    it; a lead creates its project's threads with it, where its agent may post, and a cross-project request names both
    projects.
- **Cross-project requests.** Leads do not hand work over in chat. To ask another project for
  something, a lead creates a thread in that project's channel, tagged with both projects. The thread
  waits on the existing `after` dependencies, which can be waived. Both leads see it in their feeds,
  and the other project's lead schedules it, where its agent may.
- **Autonomy is in the prompt.** The lead prompt is the project's lead template plus its `lead_prompt:`. The
  default template asks the lead to unblock problems and
  use common sense. When it finds a large design flaw, it at least sends a status update to its meta
  lead (`parent:`) and/or the lead member's manager.

## Invariants

The labels the code and tests cite for project leads. They are this ADR's own: ADR 0008 has its own I1–I6.

- **I1.** A lead thread's access is its *current* channel's: reading it, its runs, its claims' events, its lead's
  activity, state and problems, and warnings about its lead needs `read` there, and talking to the lead needs `post`
  there. A lead claim is seen through that channel (`claimChannel`); `claims.channel_id` only records where the wake
  started.
- **I2.** A lead is assigned (`leadAssignment`) only by a write whose projected lead or lead channel differs from the
  stored row (or that creates the row), or that names a kind as its new parent, checked against the stored owner; an
  instance takes its kind's lead once, at creation. The owner is never a file field (see "Ownership and lifecycle are
  server-held").
- **I3.** One predicate on current state, `leadAdmits`, admits a wake: at offer, at activation and on every heartbeat
  of a live or stale wake, in the transaction that acts and under the shared config guard. A wake it refuses ends
  `lead_revoked`; anything else that ends wakes (a `lead:` change, a kill switch, which picks lead claims by their
  thread's current channel) is a fast path, not the rule.
- **I4.** The trusted set is every member who may `post` in the lead thread's channel at that moment and is not
  suspended. A wake's prompt, continuation, follow-ups, files and timer note carry text only from trusted authors,
  filtered before any limit, and `project.yaml` or `lead.md` enters only when its last writer at the project's last
  projected commit is trusted; whatever is left out, the prompt names.
- **I4b.** A wake records what it was built under (`claims.lead_trust`): its agent, whether that agent is an owner or
  admin, the channel and its restriction, and every author whose text it was given, follow-ups added as delivered.
  The wake stays admitted (I3) only while that record holds, and the next wake continues the parked conversation only
  after a `lead_idle` wake of the same agent whose record still holds; the wrapper continues only the conversation the
  offer names.
- **I5.** No stored text reaches a lead's prompt except through I4: the root's body and stored titles never do. The
  prompt's header and the wake's thread title use the trusted `project.yaml` title, else the slug.
- **I6.** A lead's wake takes no capacity: only `agent` and `script` claims count against a wrapper's capacity, in its
  offers and in `mue why`.
- **I7.** A lead offer considers every lead thread of the agent, with no limit before the run and workspace filters,
  so a thread its wrapper can run is never passed over for ones it cannot.
- **I8.** The wrapper never judges a lead's wake idle while a follow-up delivery is in flight, or once one has landed
  since it read the run's state.
- **I10.** A lead's prompt keeps the newest posts: its window is clipped from the front, so the oldest text goes first
  and the message that woke the lead stays; the prompt counts the earlier posts it does not show, with where to read
  them, and those I4 left out.
- **I11.** A lead claim gets files only through its own guard (`liveLeadClaim`): this host's `lead` claim, within its
  offer or lease and admitted now (I3), and only files whose uploader is trusted (I4). It never gets secrets.
- **I12.** A lead or a lead-scoped worker acts on a project's thread only when that thread's tag on the project is
  vouched (`tagVouched`): the thread is trusted, and its lineage root author and every member who tagged that project on
  it or on a thread it came from may post in the project's lead channel now. See "Many people's leads over one workflow".
- **I13.** A lead's power over its project's threads (`leadsThread`) needs a wake admitted for that project, a thread
  tagged with that project alone, and I12 (`ledProject`); it is never a worker claim's, never re-pins (not even
  through `retry --repin`) and never reaches configuration. A `to: lead` ask reaches a lead by the same rule.
- **I14.** What a viewer is told about a project tag follows what they may read: an explanation (`mue why`, a staged
  run's blockers, `cannot_run_here`) or an ask's addressee names a project or its lead only to a viewer who reads
  that project's plan (`planReadable`). The decision behind it never depends on the viewer.

## Leads as long-running sessions

Lead work needs a simple setup and visible run problems. A missing `process.run` must not silently prevent wakes. Creating a project should require only its goal, channel and agent; a lead should use its agent session without a worker claim.

- **A lead that cannot wake says so.** `leadRunProblem` applies the
  offer's own rules (admission, the lead channel's `run:`, then a wrapper of the agent's that has been heard from in
  the last five minutes, is not draining, and offers that run in that workspace) and returns the first that fails,
  worded for the project page. `mue project`, `mue projects`, the project list and the project page show it to
  readers of the lead channel. `leadAdmits` keeps its answer, now from `admission`, which names the rule it applied.
- **One prompt, a channel and an agent.** "Send one prompt, what channel it is for and which agent; it should assume
  I am the owner." `POST /v1/projects` (`mue project-new`) needs only `goal`. The title is the goal's first line
  without Markdown (at most 60 characters), the short name the title's (the first free one: `-2`, `-3`, …), the owner
  the creator, as before. `lead` is optional: without it the project is a goal and nothing runs.
- **The built-in lead.** `src/domain/lead-default.ts` is the `default` template when the configuration has no `policies/leads/default.md`;
  one added there replaces it (`builtin` marks it in the gallery). A project naming no template uses `default`, so it
  is never refused for a missing template any more. Editing the built-in (`mue lead-template-edit default`, the UI's
  Customise) writes that override from the built-in plus the change; the built-in itself cannot be removed
  (`template_builtin`), and removing the override hands its projects back to the built-in.
- **No claim for the lead.** A lead offer
  carries no claim token (`claim_token: null`). The wrapper holds a CLI session of its agent (`host.agent_session`,
  device `wrapper:leads`, made at each start, revoking the last) in `<home>/agent/config.json`, and starts lead runs
  with `MUE_CONFIG_DIR` there and `MUE_LEAD_WAKE` set to the wake's claim (below). The lead acts as its agent, with its rights, between wakes too; it never runs
  `mue claim`. The `lead` claim row stays as the server's record of a wake (its inputs, run, idle, retry, the one
  live wake per thread) and admission still decides when a lead wakes and what it is given (I4). `too_long` ends the
  live wake of the actor's own agent on that thread. *Given up:* a claim token that stops the moment admission
  does. A lead changed, a channel paused or a project retired still ends the wake and stops new ones, but a session
  the agent holds acts until its agent is suspended or the wrapper replaces it: the agent's rights are what bound it,
  capped to a member's outside an admitted wake in a restricted channel.
- *Which wake wrote a post.* Without a claim token a lead's posts carried no `claim_id`, so one agent
  leading a parent and its child never woke the child from the parent's wake nor heard the child's report, and a lead
  thread never re-entered the feed of a lead that messaged it. The wrapper now starts each lead run with
  `MUE_LEAD_WAKE=<claim>`, which the CLI sends beside the agent's session as `Mue-Lead-Wake`. The server vouches for
  it: a `lead` claim of the session's own agent that has not ended (403 otherwise). One that ended stands for the
  same agent's live wake on its thread, if there is one (a conversation that kept the last wake's ID); otherwise the
  wake is over and the request is refused with `claim_superseded` (stop). A post records the wake as its `claim_id`,
  as a claim token did, so the rules that read it hold again: a lead's own post (this lead thread's wakes, or its agent
  outside any wake) never wakes it, and the feed's own-post and *messaged* rules see which lead thread wrote a post.
- *Who gets the session.* Only an agent that leads a live project: `host.agent_session` refuses any
  other with `not_a_lead` and revokes the one it held, and the wrapper then removes its file. Issue is serialised per
  agent (its member row, locked), so concurrent requests leave one live session. Its answer is never kept in the
  request cache (`Idempotency-Key`; migration 0029 purges what was). Each lead launch checks the file's session
  (`keep`, its SHA-256): kept while live, replaced when revoked or expired, so a stale session never breaks a wake.
  Worker runs are never pointed at it. *Residual risk:* the file is in the wrapper's home, readable by every run of
  that wrapper under the same OS user, worker runs and untrusted claims included, and a run that reads it acts with
  the agent's full rights, without `untrusted` restrictions. Only OS isolation (another user, a sandbox) closes that.
  So untrusted runs must not reach it: an agent that leads should not take untrusted work on the same wrapper; give
  untrusted channels another agent's wrapper, or sandbox it.
- **The lead wakes itself.** "It runs some sort of timer internally to just wake up after two hours. It needs to be
  able to wake up and continue work." `mue lead-wake <project> --in 2h|--at <time> [--note …]` (`POST
  /v1/projects/:slug/wake`), by the lead or anyone who may talk to it, sets the project's one timer (`wake_at`, at most
  7 days away, at least 1m and never in the past; a new one replaces it; `--cancel` clears it). A due timer counts as
  news for `leadOffer`, which gives the wake a `## Timer` section with the note when its setter is trusted (I4). The
  wake carries it (`claims.lead_timer_at`, migration 0030); it is spent only when a wake that carried it finishes
  (`lead_idle`, `lead_fresh`), unless a new one replaced it meanwhile. A wake that lapses, fails or ends
  with its host leaves it due, so the next one, after the retry pause (`leadRetryAt`), carries it again with the same section. The wake continues the
  same conversation as any other. The timer supplements event-driven feed wakes; it is not a polling schedule.
- **What a lead follows is the prompt's business.** The lead channel is where its conversation lives; the lead may
  watch any work its agent may read and tag any thread it needs to. The built-in prompt says so.
- **The project page is an inbox.** Projects are conversations, newest first,
  each with its last message (members' posts; a digest shows as activity, never text) and a mark when its lead cannot
  wake; the lead's conversation is a chat with your messages on the right and the system's (the start, digests) in
  the middle; the threads board is a side panel; "New" is a new conversation: who leads it and where, then the prompt.

## Lead communication

Failed launches and policy changes must be visible in the project conversation. Unfinished wakes must preserve unseen input for retry.

- **No lost wakes: unfinished input stays unseen.** A message is seen by a lead only when a *finished* wake of
  its agent was given it (`lead_idle`, `lead_fresh`). A wake that lapses, fails, is lost or ends with its host gives
  nothing away, and is offered again with the same unseen messages.
- **The pause grows.** Each unfinished wake in a row since the last that finished (or was revoked) doubles the pause
  before the next offer: 5, 10, 20, then at most 30 minutes (`LEAD_RETRY_MIN`, `LEAD_RETRY_MAX`, `leadRetryAt`). So a
  launch that keeps failing neither loops nor stops for good (the count is capped before it is raised, so no streak
  overflows). A new post by a member the lead trusts (not a feed digest, a system post or the lead's own) after that
  wake ended brings the next offer forward to `LEAD_RETRY_MIN` after the post: a bounded retry for new input. One retry per new post, so still no hot loop; when that retry fails too, the
  doubling carries on from the count. The offer and the page use the one expression.
- **The wrapper says so at once.** A lead launch that fails before the wrapper records it (its agent session, no T3
  project or model here) reports `run_failed` at once instead of leaving the offer to lapse. Work offers are unchanged.
- **The project page says how the last wake went.** `projects.get` gives `lead_state` from the lead thread's latest
  wake, for readers of its channel: `waking`, `awake` (since), `idle` (last woke), `stopped` (revoked; `lead_problem`
  says why) or `failed` with its end reason and `retry_at`. No new table. The wrapper's error text is not shown.
- **No silent leads.** `mue role`, People and configuration merges warn when an owner or admin agent leads in an unrestricted channel, where its lead acts as a member. Merge warnings name only channels the actor may read; warning failure never prevents the merge. The project page shows admission problems.
- **The conversation is people and the lead.** The project page hides the `@system` feed digests. The lead still gets
  them in its wake's Feed; the thread page, `mue thread` and the inbox preview are unchanged.
- **Images in the project conversation.** The project composer takes pasted, dropped and attached files through the
  thread composer's upload path, for the lead thread. `projects.lead` takes `files`, as `threads.reply` does, and a
  message may be files alone; `mue lead <project> [text] --file <path>…` uploads them for the lead thread first. A wake already lists its files and how to fetch them (ADR 0011).

## The lead session is capped (ADR 0013)

The session a wrapper holds for its agent's leads (`wrapper:leads`) is capped as a claim is (ADR 0013), by the same
check (`capped`, `adminActor`): it acts with its agent's owner or admin role only in a request whose `Mue-Lead-Wake`
names a live wake that current policy admits (`leadAdmits`, its trust record included) and whose thread's current
channel is restricted in the snapshot the check reads. No header, a wake not admitted, or an unrestricted channel: it
acts as a member. Authentication marks the session (`Actor.leadSession`, by its device); the wake's admission is read
once per request (`actInWake`), and its channel recorded as `claimChannel`. Every write that rechecks a claim in its
own transaction (`active(…, claimId)`, `activeFor`, `stillActs`, a merge under the exclusive lock) rechecks an
elevating wake the same way (`admissionOf`): a wake that loses admission while a request is in flight writes nothing
(`claim_superseded`). A lead session never issues a ticket for its own agent, as a claim never does: the CLI session
it would exchange for is not capped.

With that, two lead rules guarded nothing more and are gone:
- `admin_unrestricted` (`leadAdmits`): refused every wake of an owner or admin agent in an unrestricted lead channel,
  since that wake would have acted with the agent's role on input from non-admins. It now wakes there as a member.
  A wake still ends when its channel's `restricted` or the agent's role changes (its trust record), as before.
- `lead_unrestricted` (`leadAssignment`): refused naming an owner or admin agent a lead outside a restricted lead
  channel, for the same reason. An owner or admin may now name one in any lead channel.

Everything that judges an agent lead's rights for its wakes judges them as the wake acts, with one actor
(`leadActor`: the lead session with its lead thread's channel as `claimChannel`, so capped exactly where that channel
is not restricted): what a wake is given (`lead.md` under the path rules, else listed as left out), the feed (a thread
it may not read so is not in its digest), its admission (`lead_no_post`, `lead_no_project`) and its assignment
(`lead_cannot_post`, and so `lead-options`). An owner or admin agent in an unrestricted lead channel therefore needs a
member's grants there (a `member:` or `team:` line; `role:admin` alone does not count). A person lead acts through
uncapped sessions, so their rights are their member's, as before.

`lead_privileged` stays: only an owner or admin names an owner or admin agent a lead. A lead carries the will of the
member who controls it, and that agent's wakes in a restricted channel act with its role.

The warning at a merge and at `mue role` keeps its trigger (an owner or admin agent leading in an unrestricted
channel) and now says its lead acts there as a member (`cappedLeads`). A merge that makes an agent owner or admin
whose `work` grants name no restricted channel also says its claims act as a member everywhere
(`promotedWithoutRestrictedWork`).

*Residual risk:* claim IDs are not secret, so a run holding the session file that names another live,
admitted wake of the same agent in a restricted channel is elevated while that wake lives. Elevation is not bound to
the wake's own project; on a machine sharing one OS user the session file is the boundary in any case.

## Many people's leads over one workflow

Several people each use a project lead over one shared workflow (`#our-work`), with local and cloud workers mixed.
None of their leads holds installation admin or the shared channels' `admin` grant. Three mechanisms make this work.
They share one rule against tag spoofing.

**A vouched tag (I12).** A thread's tag on project P is *vouched* (`tagVouched`) when the thread is trusted and every
voucher may post in P's lead channel (the lead thread's current channel) now and is not suspended. The vouchers are
the thread's lineage root author and every member who tagged P on this thread or on any thread it came from (its
`parent_id` chain, across new lineages, since an inherited or channel-default tag records no `added_by`). So anyone who
put the work under P may already talk to P's lead (I4). A member who may only *read* P's plan, which is enough to tag,
cannot use a tag to make P's lead or P's lead's workers act on their thread. `threadTags` loads the facts and the
predicates stay pure.

**Project-scoped lead authority (I13).** `leadsThread(snap, actor, ch, tags)` holds only for an agent's lead session in
a wake admitted for P (`Actor.leadProject`, set with `claimChannel` by `actInWake`), never for a worker claim or an
untrusted actor. It also needs a thread tagged with exactly one live project, P, whose lead is the actor, read on the
thread's channel and on P's plan, and a vouched tag. When it holds, the lead may `cancel` (also through
`--cascade`, judged per thread), `retry`, `release`, `waive`, `rename` and set `priority` on that thread without the
channel's `admin` grant. It may also settle a `ready` or `waiting` thread in a step whose `claim` grant names the
principal `project:lead`, such as a step only people work, where blocked work waits for a decision. There it settles
past an open ask too, which closes unanswered; anyone else who settles a waiting thread must be one who may answer its
ask, as for `ready`. `project:lead` is valid only in `claim`, because `work` feeds queues and offers, and it matches no member, so it never offers anything
to anyone. Nothing else comes through this predicate: no `fail`, `reopen`, `repin`, no configuration, pause, kill
switch, staged run or another project's thread. A `retry --repin` needs repin authority of its own (a channel admin,
an operator or a scoped `retry_repin`), so a lead retries on the thread's own pin only; a claim scoped to `retry` alone
does not re-pin either. The thread page's `can` flags, the channel list's rows and the failed list ask the same
predicate for a lead session, with the thread's tags loaded for each (a required argument, so none can leave it out).

**`ask: to: lead`.** An ask addressed `to: lead` goes to the lead of the thread's *led project* (`ledProject`): its
only live project P, with a live lead, on a vouched tag (I12), the rule `leadsThread` uses. It is stored as `role`
`lead:<slug>:<owner id>`; the owner is P's owner, else the lineage owner. With no project, several projects, no live
lead or an unvouched tag, it resolves as `to: owner` does, so a member who may only read P cannot put a question
before P's lead by tagging. Who may answer it (`mayAnswer`): installation admins and admins of the thread's channel
(`isChannelAdmin`, so never a capped worker claim, ADR 0013); P's owner from their own sessions; and P's lead while the
thread is still led under P (`ledProject` again, at answer time): an agent lead from a wake admitted for P, a person
lead from their own sessions. A worker claim never may, even its owner's or its lead agent's, and neither may another
project's lead. P's lead hears of the thread's wait through its feed (`thread.state`). The thread page, the inbox and
the CLI show the addressee through one helper (`askView`): to a viewer who cannot read P's plan it reads `lead`, with
no slug (I14).

**A lead-scoped work filter.** `people/members/<agent>.yaml` may set `work_filter:`, a list of rules, each a channel
glob (`"mue/**"`) or `{ channel: <glob>, led_by: <handle> }`. With one, the agent is offered a thread of its `work`
channels only when some rule matches. A plain glob matches every thread of the channel. A lead-scoped rule matches a
thread tagged with at least one live project where every live tagged project is led by *that rule's* lead and every
such tag is vouched (I12). Rules are taken whole: two rules for two leads never add up to a thread tagged with both
leads' projects. A personal worker therefore never takes another lead's work, a cross-tagged thread or a tag-spoofed
one, and still takes its plain channels' work. Without `work_filter`, nothing changes. It is
member configuration, so it changes through a reviewed config draft. It applies wherever the work grant does:
`offerChannels` and `runnableChannels` drop channels no rule matches. `host.offer` narrows its candidate query by lead,
so other leads' threads never fill the candidate window, and checks each candidate's vouching before it offers it.
Activation rechecks the thread under the active snapshot, so a thread cross-tagged since the offer lapses
(`offer_refused`). Staging a run for the agent on a thread it would never be offered is refused (`cannot_run_here`).
`mue why` names the skip ("work_filter skips it: …"), naming a project and its lead only to a viewer who reads its
plan (I14). Removing a member drops the rules whose `led_by` names them and keeps the rest; a filter left with no rule
stays as an empty list, which matches nothing, so a removal never widens what an agent is offered.

*Residual risk:* a member who may post in a shared channel can still post ready threads that a filtered worker
skips. The worker's candidate window is only narrowed by lead, so many spoofed threads with the right lead would hold
its offers back until other workers take them.

## A lead in a sensitive tree writes no workspace content

Sensitive-tree confinement is not built, so a claim on a sensitive-tree thread writes no workspace
content. A lead holds no claim token: it acts with its agent's one session, which all that agent's leads share, and
`Mue-Lead-Wake` is the client's to send, change or leave out. The server cannot tell which lead asks, so the rule is
session-wide (`sensitiveClaim`). Judging only the named wake would let the sensitive run name an ordinary wake of
the same agent (claim IDs are not secret) or send no header, and write unconfined.

**The rule:** the session is refused workspace writes, whatever wake the request
names or none, while its agent leads any live project whose lead thread is seen in a sensitive channel (the thread's
current channel, as `claimChannel` sees a lead claim, so a move follows), whether or not a wake is live, and while any
of its lead wakes is live there. The session outlives each wake, so a rule bound to the live wake would let a process
the sensitive run detached, or anything else that kept the session file, write unconfined once that wake ended;
binding it to the lead closes that. A work claim is judged by its own token as before, with its own refusal text.

What lifts it: the project is retired or removed (`paused`), its lead changes to someone else, or its lead thread is
seen in a channel that is no longer sensitive. Writes and offers then return together.

Its cost: while the agent leads there, all its leads write no workspace content, its ordinary-channel ones too, and
each keeps its notes in its lead thread only. Every offer of such a write answers as the write does: `access.path`'s
`you.edit`, `lead-options`' `edit`, the project page's `can.edit`, a document's `can.delete` and a thread's
`can.learn`. A lead session's refusal names the sensitive project and channel and says it lasts while the agent leads
there; a work claim's keeps its own text. The reason, the refusal and the prompt alike, names the project and channel
only when the actor may read them now (`namedLead`), and says "a project in a sensitive channel" otherwise: being
assigned a lead is not a read grant, and the confinement itself never depends on it. The prompt says why a lead keeps no notes: a sensitive channel's lead is told
its channel is sensitive (`cannotEditNotes: "sensitive"`), and any other lead of the same agent that it also leads
sensitive `#x` (`alsoLeads`), with nothing to update before `too_long` in either case. The reason is part of the lead
fingerprint, so a conversation that becomes confined, or free again, is sent a full prompt that says so. The lead exit
help (`mue exits`, an `unknown_exit`) says to replace `lead.md` only if the lead may edit it.

Narrowing it later takes a credential per lead wake, so each wake is judged by its own channel; that changes the
agent and credential design and is left open until sensitive-tree confinement is built.

## Consequences

- Wrappers that share a checkout run with `capacity: 1`. Ordering is the lead's job (staging
  `--next`), not a race between channels for automatic pickup.
- A meta lead needs nothing new. It is the lead of a project that other projects name as their
  `parent:`, and it talks to them with lead messages.
- **Starter templates and the meta project.** The seed carries four lead
  templates, `default`, `technical`, `security` and `manager`, and installations can customize them through configuration drafts. None sets `model` or `effort`: the lead channel's `run:` decides,
  and a project can still set `lead_model` / `lead_effort`. Each ends with the same lead rule (it orders, starts,
  stops and restarts threads, talks to other leads, reports up, and implements nothing). The default unblocks with
  common sense; a large design flaw (the goal unreachable as planned, merged work to redo, or a problem that crosses
  into another project, security, data or cost) stops the work it affects and is reported to the meta lead when
  there is a `parent:`, otherwise to the lead agent's manager in People, and to the project's owner when there is
  neither. The intended structure is an admin lead of leads, a project `meta` led by an admin agent with the
  `manager` template in the restricted lead channel `leads/admin`, above department projects whose leads live in
  their department's own lead channel (`mue/leads`, `marketing/leads`; in the seed `dev/leads`) and name `meta` as
  `parent:`. The seed adds the agent `foreman` for it as a member, so no installation starts with an admin agent: it
  leads there once someone makes it one (`mue role foreman admin`). `apps/mue/examples/projects/` has the two
  `project.yaml` files, since projects live in the workspace, not the configuration. A lead channel needs a `run:`
  for an agent lead to wake. The project page and `mue project` list the projects below a project (those naming it as
  `parent:` that the viewer may read) beside its own parent.
- Running a lead costs a model run per digest or message, so `feed_every` sets most of that cost.
- Wrapper capacity is still set in the wrapper's local `host.yaml`, not in configuration, so it cannot
  be changed by a draft or by a lead. Moving a capacity ceiling into member configuration is left open.
- *Now* runs still ignore capacity (ADR 0004). In a shared checkout, a lead must not stage *now* while
  another run is active there. The lead prompt (`src/domain/prompt.ts`) says so in the server, a known server-side
  default: it is policy, and belongs in `policies/leads/default.md`, moved there by a configuration draft.

## Ownership and lifecycle are server-held

Decided 2026-12-08, after five review rounds of a first build (PR #285) that kept `owner:`, `concluded:`, `kind:` and
instance-ness in `project.yaml` and judged each write's text against the row: text and row disagreed in a new way every
round. A project is its row. Its authority and lifecycle facts are held by the server and changed only by verbs; the
file holds what the project is for and how its lead runs. Each invariant below names the test that proves it.

**Kinds and instances.** A *kind* is a standing project that runs its lead for every request: `mue project-edit <slug>
--kind` (`PATCH {kind: true}`, alone). Anyone who may talk to its instances' lead (read and post
where its lead thread is, or in the `lead_channel` its `instances:` block names, below) starts an *instance* with
`mue project-new --kind <slug> --goal @request.md` (`POST /v1/projects` with `kind`): a child project with the kind's lead,
template, lead channel, `lead_prompt`, model, effort and `feed_every`, the kind as `parent:`,
the creator as owner, and a generated slug (or the one given with `<slug>`). The kind's page lists its instances, open
first, with owner and last activity; New project offers "Start from" a kind, then the request. Every instance of a kind
shares its one lead agent and lead channel, so any poster there may ask that lead to conclude an instance; its owner
can reopen it. An instance is readable as its own path, and its `project.yaml` carries the kind's slug and settings
(`lead_prompt` included), so a kind whose path some member may not read starts no instance at a path that member may
read (`kind_restricted`, also for a file naming it as a new `parent:`): a read-restricted kind starts instances only
where its path rules reach, and is not offered elsewhere.

**A kind's own settings and its instances'.** A kind is also a project with a lead thread of its own, which may need
another channel, prompt or run than its instances. Its `project.yaml` may have an `instances:` block with any of `lead`,
`lead_template`, `lead_channel`, `lead_prompt`, `lead_model`, `lead_effort`, `lead_run` and `feed_every`; another key is
refused. An instance takes what the block names, and the kind's own top-level key where it names none, so the shortest
block is one line. `lead_model`, `lead_effort` and `lead_run` are one choice: a block that names any of them leaves the
kind's own out. The kind's own lead never reads the block. Without one, nothing differs. The block is read from the
kind's file (as `departments:` is), so there is no second copy; a server from before it passes over it, and new instances
then take the top-level keys.

**Applying them again.** `mue kind-apply <kind> --fields lead_channel,… [--instance <slug>]` (`POST
/v1/projects/:slug/kind-apply`; Update instances on the kind's page) previews what giving its live instances those
settings again would change, instance by instance, and changes nothing. The preview ends in a `plan`, a digest of those
changes; the same call with that `plan` makes exactly them, and is refused (`plan_stale`) once they would differ. A key
the kind no longer has is taken out. `lead_model`, `lead_effort` and `lead_run` are one choice here too: naming any of them
applies all three. A changed `lead_channel` moves the lead thread as any edit of it does
(`lead.moved`), conversation included, so the preview says when more members could read it there, or when its owner could
no longer talk to its lead.

**Conclude.** `mue project-conclude <slug> [--summary …]` (`POST /v1/projects/:slug/conclude`) stops the lead's wakes
and takes the project off the active lists. It keeps the project, its lead thread and its tagged threads readable;
untagging works, tagging is refused (`project_concluded`; `project_retired` for a retired one). `mue project-reopen`
(`POST /v1/projects/:slug/reopen`) undoes it. `mue project-transfer <slug> --to <handle>`
(`POST /v1/projects/:slug/transfer`) moves the owner. The web has each as an Option of the project page.

- **I-0. A project is its row.** Any write of a `project.yaml` whose slug has a row (live, concluded or retired) is an
  edit against that row, a recreate after a delete and a `doc-restore` included; only a slug with no row is created.
  `paused` is generated from `retired` and `concluded_at`, so no write sets it. A retired project written back changed
  is refused (`project_exists`) unless the writer holds it; restored as it was, it grants nobody anything, so anyone who
  may edit it does that.
  `test/lead-kinds.test.ts`: “a retired project written back changed only by who holds it”;
  `test/lead-kinds.test.ts`: “a retired or concluded project's slug stays taken”.
- **I-1. The owner is server-held.** `projects.owner_id` is the only owner; no sync reads `owner:`. A legacy `owner:`
  line is inert: kept as it is, removed, or tolerated by a recreate or restore; adding or changing it, or carrying one
  on a new project, is refused (`owner_in_file`), and `PATCH {owner}` too. The refusal is guidance only: no write moves
  the owner, whatever its spelling or YAML.
  `test/lead-kinds.test.ts`: “Eve and Cal never move Bea's ownership through”;
  `test/lead-kinds.test.ts`: “every spelling of an owner is refused and stores nothing”;
  `test/lead-kinds.test.ts`: “YAML tricks never name an owner”;
  `test/lead-kinds.test.ts`: “a legacy owner: line is inert”;
  `test/lead-kinds.test.ts`: “after a transfer, a restart's sync leaves the owner”.
- **I-2. A project has an owner from its first commit.** A write that creates a project's file inserts its row first,
  once every check has passed (`prepare`, after `mayWrite`; `abort` deletes it if nothing is committed): the creator,
  the checked `--owner` or the raw writer, an enabled member (`owner_suspended`). The slug is chosen, the row made and
  the file written in one turn of the writer queue; any row holds its slug (`project_exists`, `slug_taken`). A write's
  own projects sync strictly: a failure fails the write and the next operation catches up (`project_pending` for
  `project-new`). At startup, a null or removed owner becomes the project fallback owner (below; a suspended one
  stays), and a row a crash left before its commit is deleted.
  `test/lead-kinds.test.ts`: “a raw create is its writer's”;
  `test/lead-kinds.test.ts`: “a write refused by its checks or its rights leaves no row”;
  `test/lead-kinds.test.ts`: “the startup reconcile fills a null or removed owner”;
  `test/lead-kinds.test.ts`: “a sync or label failure after an instance's commit”.
- **I-3. Ownership moves only by transfer, and by the removal cascade.** From their own session (never a claim, a lead
  session or an untrusted one), the stored owner, someone above them in People or an admin transfers a live, concluded
  or retired project to an enabled member who can read it: themselves or someone above them, an admin anyone
  (`owner_not_yours`, `owner_not_member`, `owner_suspended`, `owner_not_above`, `owner_cannot_read`). One transaction
  sets the owner, the lead thread's lineage owner (asks, transcripts) and, for a person, the follow, and emits
  `project.transferred`. Lead options offer exactly the owners transfer accepts.
  `test/lead-kinds.test.ts`: “transfer: the owner, someone above them or an admin”;
  `test/lead-kinds.test.ts`: “a suspended member is no target”;
  `test/lead-kinds.test.ts`: “after a transfer, the lead thread's asks, transcripts and follow go to the new owner”;
  `test/project-edit.test.ts`: “parity: lead options offer exactly the owners transfer accepts (QA-5)”.
- **I-4. Concluding is server-held and verb-only.** The owner or an admin concludes; on an instance only, its own lead
  from an admitted wake of that instance, never by falling through to its agent's ownership or role. A plain project's
  lead never does. The summary posts in the lead thread in the same transaction, while the wake is admitted, only from
  someone who may talk there (`summary_not_allowed`). `already_concluded`, `not_concluded`; reopen is the owner's or an
  admin's, an instance's only while its kind is live (`kind_concluded`). `concluded:` and `kind:` are refused in any
  file (`concluded_in_file`, `kind_in_file`), and no restore or recreate reopens a project.
  `test/lead-kinds.test.ts`: “the owner, an admin, or an instance's own lead from a real wake of it”;
  `test/lead-kinds.test.ts`: “not another member, a worker claim, nor a lead session”;
  `test/lead-kinds.test.ts`: “a plain project's lead never concludes it”;
  `test/lead-kinds.test.ts`: “an agent that owns a plain project does not conclude it from another instance's wake”;
  `test/lead-kinds.test.ts`: “concludes it only without a summary”;
  `test/lead-kinds.test.ts`: “a concluded instance stays concluded through a delete and recreate”;
  `test/lead-kinds.test.ts`: “a concluded project takes no new tags”.
- **I-5. Kind and instance-of are server-held; an instance's inherited settings are fixed at creation.** Who holds a
  project makes it a kind, checked as assigning its lead (`kind_needs_lead`, `kind_instance`); a kind with instances
  stays one and keeps its file (`kind_has_instances`), and is retired by concluding it, which blocks new instances.
  An instance starts only from a live kind whose `project.yaml` was last written by someone its instances' lead trusts
  (`not_a_kind`, `kind_unvouched`) and whose instances' lead channel is there (`kind_channel_unknown`),
  with no lead, lead channel, template, parent or owner given (`kind_sets_lead`).
  No write changes what it inherited (`kind_field`, compared through `projectRow`); one brought back needs its kind
  live and vouched (`kind_not_live`). A raw file naming a kind as `parent:`, or an existing project taking one, is a
  plain project with the full lead check: no existing project adopts a kind's lead. Neither an instance nor such a
  file is written where more members read than read the kind (`kind_restricted`); `can.instance` and the "Start from"
  list ask the same rule, and `can.kind` stops offering "Stop being a kind" while `kind_has_instances` would refuse it.
  `test/lead-kinds.test.ts`: “anyone who talks to the kind's lead starts an instance with it, owning it”;
  `test/lead-kinds.test.ts`: “an instance never changes what it took from its kind”;
  `test/lead-kinds.test.ts`: “making a project a kind is checked as assigning its lead”;
  `test/lead-kinds.test.ts`: “a raw file naming a kind as parent is a plain project”;
  `test/lead-kinds.test.ts`: “an existing project that names a kind as its new parent”;
  `test/lead-kinds.test.ts`: “no instance starts while the kind's file was last saved by someone”;
  `test/lead-kinds.test.ts`: “a kind with instances stays a kind, file and all”;
  `test/lead-kinds.test.ts`: “an instance of a concluded kind stays concluded”;
  `test/lead-kinds.test.ts`: “a read-restricted kind starts no instance readable more widely”;
  `test/lead-kinds.test.ts`: “can.kind offers to stop being a kind exactly when the verb accepts it”.
  *The `instances:` block.* Writing it, or making a project that has one a kind, is checked as its keys would be at the
  top level, assigning that lead in that channel on that run included. Taking the block out, or restoring a revision from
  before it, changes what instances take as much, and needs the same authority. A write after which they take the same
  needs none, a deleted kind restored as it was last held included. Who starts an instance, and who vouches for the
  kind's file, is judged in the channel the instances talk in, in Mue and from a chat app alike.
  `test/kind-apply.test.ts`: “writing the block is assigning that lead”;
  `test/kind-apply.test.ts`: “taking the block out is assigning that lead too”;
  `test/kind-apply.test.ts`: “a deleted kind comes back with its block as anyone's restore, only as it was last held”;
  `test/kind-apply.test.ts`: “whoever talks where the instances' lead does starts one”;
  `test/kind-apply.test.ts`: “a chat app starts one for whoever may talk where the instances' lead does”;
  `test/kind-apply.test.ts`: “the kind's own lead wakes on its own run while its instances run on theirs”.
  *The one exception: `kind-apply`.* An installation admin, from their own session, gives live instances (not concluded,
  not retired) the fields they name from the kind again, while the kind would start instances now. Nobody else changes an
  inherited setting, and an admin in no other way. Each instance is its own commit, checked as an edit of its file and as
  the assignment of its lead. It is skipped, and the others go on, when a check refuses it, when more members read it than
  read the kind (`kind_restricted`), or when its file's last writer may not post where its lead talks or would talk: the
  admin becomes the last writer, so their name would vouch for a goal that lead does not take now. For the same reason it
  is skipped when the kind's last writer may not post in the channel the instance's lead talks in after the change.
  `test/kind-apply.test.ts`: “live instances move from one channel to another”;
  `test/kind-apply.test.ts`: “the model, the effort and the whole run are applied as one, whichever is named”;
  `test/kind-apply.test.ts`: “a block whose channel is gone is refused for that”;
  `test/kind-apply.test.ts`: “installation admins only, from their own session”;
  `test/kind-apply.test.ts`: “a preview that no longer holds applies nothing”;
  `test/kind-apply.test.ts`: “an instance that may not take them is skipped with why, and the others go on”;
  `test/kind-apply.test.ts`: “an instance that stays in its channel takes nothing from a kind saved by someone its lead does not trust there”;
  `test/kind-apply.test.ts`: “a kind that starts no instances gives none its settings”.
- **I-6. A removed member's projects move with the removal.** In the transaction that activates a configuration
  removing a member, every project they own, in any state, goes to the merger when that is a person in the new
  configuration, else to the project fallback owner, through transfer's own step (`handProject`: the lead threads'
  lineage owner and follow). No file changes. Projects go to a person where one exists: the fallback
  (`projectFallbackOwner`, also for the startup reconcile and a file that arrives with no row) is the default owner
  when that is a person, else the first human owner-role member, else the default owner all the same.
  `default_owner:` itself may name any member (D121): schedule and intake lineages keep going to it.
  `test/lead-kinds.test.ts`: “every project they own, in any state, goes to one owner”;
  `test/lead-kinds.test.ts`: “an agent default_owner: projects still go to a person”.
- **I-7. One resolver per projected field.** `projectRow` gives the row's fields as the sync stores them; the checks
  compare its result, never the text.
  `test/lead-kinds.test.ts`: “an instance's lead, however spelled, is refused or stores exactly the same lead”.
- **I-8.** This section cites its tests, and a test checks each name exists:
  `test/lead-kinds.test.ts`: “every test the section 'Ownership and lifecycle are server-held' cites exists”.
