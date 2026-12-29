# 0025 · Several parents, and following departments

Status: accepted (Unified agent runners, step 4). Taken from the remote leads prototype, which was never merged. Amends
ADR 0009.

## Context

A project had one `parent:`, whose lead is told what its lead posts. Personal assistants need more: each is an instance
of one kind (ADR 0009), and the departments it works with (support, sales, tech) should hear from it too. An instance's
parent was fixed when it was created.

## Decision

### Several parents

- `project.yaml` takes `parent: support` or `parent: [pa, support, tech]`. One slug is a list of one. The projection
  holds one ordered list, `projects.parent_slugs`, which replaces `parent_slug`: no second copy can disagree with it.
- Every parent is checked as the one was: another project, which the writer may read (or which the project already
  names). It is named once (`parent_twice`). Following parents from any of them never comes back to the project
  (`parent_cycle`). No write adds a second kind (`parent_kinds`). A parent the project already names is not refused for
  what became of it since: a department made a kind, or deleted, never blocks an edit or an unfollow.
- An instance keeps its kind among its parents (`kind_parent`). Its other parents may change; everything else it took
  from its kind stays fixed (`kind_field`).
- Every parent's lead gets the child's lead thread in its feed, under the feed's rules: only what that lead may read.
  The lead templates report a large problem to every parent.
- `--parent` repeats, and the ones given to `project-edit` replace them all; `--no-parent` clears. The API takes a slug
  or a list. The project view keeps `parent` (the first the viewer may read) and adds `parents`. The project page shows
  every parent; its form changes one parent, and names the command where there are several.

### Following departments

- A kind may list `departments: [<slug>, ...]` in its `project.yaml`: what its instances may follow. It is read when a
  follow is asked, and never copied into an instance.
- `mue follow <instance> <department>` and `mue unfollow <instance> <department>` (`POST` and `DELETE
  /v1/projects/:slug/follows/:department`) add or remove it among the instance's parents, through the `project-edit`
  writer, so every check above holds. `mue follows <instance>` (`GET /v1/projects/:slug/follows`) lists what it follows
  and what its kind offers. The project page has the same. With one argument, `mue follow` still follows a thread.
- Who may: whoever may conclude the instance (ADR 0009, I-4). That is its own lead in an admitted wake of it, its owner,
  or an admin, and they may edit its `project.yaml`, which the change writes. Only a department the kind lists now
  (`department_not_offered`), never the kind itself (`follow_kind`). Nothing new is followed when the instance or the
  department is concluded (`project_concluded`). What is followed can always be unfollowed. `offered` lists only live
  projects that are not kinds.
- `departments:` limits `follow`, not `parent:`. Someone who may edit an instance's `project.yaml` may name any other
  project they can read as a parent, as for every project.
- Each change posts `project.followed` or `project.unfollowed` on the instance's lead thread, once, whichever write made
  it (`follow`, `project-edit --parent`, the file itself): the project's sync compares the parents and posts in the
  transaction that stores them. The department's next digest gives that thread's ID, if its lead may read it, so the lead
  can greet a new follower. It never gives the instance's slug: the digest's other readers may not read that project.

## Consequences

- The migration drops `parent_slug`, so an older server cannot run after it. [Several parents](../projects.md#several-parents-deploying-and-going-back) has the deploy
  order and the way back, which loses nothing: it puts the column back from the first parent and leaves the list in place.
- One department's lead can hear from many instances. It still gets at most one digest per `feed_every`, of at most 40
  lead threads and 40 follower changes.
