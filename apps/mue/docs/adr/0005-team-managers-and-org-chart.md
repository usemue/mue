# 0005 · Team managers and the org chart

Status: accepted

## Context

ADR 0004 gives members a `manager:` line, so a manager acts where the members below it act. Teams need the same relationship in one step, and People needs a diagram of both kinds of relationship. Everyone in a team counts as one of its manager's reports.

## Decision

- **Team managers.** `people/teams.yaml` takes `teams.<name>.manager: <handle>`. Everyone in the team
  counts as below that member, with the same inherited access as a `manager:` line (ADR 0004): read,
  post, reply and claim, never `admin` or `work`, and restricted channels stay admin-only. A team
  manager in its own team is not above itself.
- **One tree, two kinds of line.** The compiler builds `reports` by walking up from every member
  through its own `manager:` and the managers of its teams. It rejects an unknown handle, and a
  cycle through either kind of line, such as a team manager who sits below someone in that team.
- **Setting it.** Admins set it on People (Teams → *Set manager*) or with
  `mue team-manager <team> --manager <handle>|--none`. Like `mue manager`, it is one applied draft.
  When a member is removed, the teams it led move to its manager, or lose their manager.
- **Moving an owner is an owner change.** A change that alters who is above an owner, in the
  compiled `reports`, needs an owner, whichever file draws the line: a team manager on a team that
  holds an owner, clearing one, or removing a member who sits above an owner (the handover would
  move the owner). An admin's attempt is refused with "owner changes need an owner", and a refused
  removal is refused before the member is suspended. Changes that leave every owner's superiors as
  they were still apply for admins.
- **Who you report to.** The queue's "Reports to" shows a member's `manager:`, or failing that, the
  manager of its first team that has one.
- **Org chart.** People has a List | Chart switch (`/settings?view=chart`). The chart uses the same
  pan and zoom canvas as /flow; that code now lives in `src/web/canvas.tsx`. Members are laid out
  top-down: each sits under its `manager:`, otherwise under the first team it is in that has a
  manager. A team that has a manager appears as a card under that manager, with the members it brings
  below it. Two kinds of line sit outside the tree: another team with a manager that the member is
  in (shown when either end is hovered), and an agent's steward when the steward is not already the
  one above it. A screen reader gets the same relations as a list. The layout is in
  `src/web/org-layout.ts`.

## Consequences

- Joining a team that has a manager widens what that manager can reach, with no change to the
  member's own file. People and the chart show which teams have managers.
- The member list on People still nests by `manager:` lines only. The chart is the full picture.
