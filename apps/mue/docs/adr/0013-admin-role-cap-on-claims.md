# 0013 · Admin agents act as members outside restricted channels (role cap)

Status: accepted

## Context

Privileged agents must not execute admin verbs on prompt injections from ordinary channels. Restricted channels admit only admin authors, but limiting admin agents to those channels prevents one agent from doing both admin and ordinary work. A role change during a live claim must also respect the claim's channel. Capping the acting role provides that boundary without excluding privileged agents from ordinary work.

## Decision

- **A claim's role is capped.** A claim token acts with its member's owner or admin role only while its
  thread's channel is restricted. Anywhere else it acts as a member. This is judged against the
  configuration each check reads, not fixed when the token was issued: a channel that loses
  `restricted` mid-claim caps the claim's next request, and an agent promoted mid-claim gets no admin
  rights on its ordinary claim. The actor records its claim's channel (`Actor.claimChannel`, set at
  authentication), and `capped(snap, actor)` reads `restricted` from the snapshot in hand. Writes that
  read their snapshot under the claim's admission (`activeFor`, `active(…, claimId)`, a merge's locked
  revision) judge the cap with it.
- **One actor-side admin check.** `adminActor(snap, actor)` and `ownerActor(snap, actor)` in
  `domain/access.ts` are false when the actor is `untrusted` or `capped`. Every check about the acting
  member's own rights goes through them: `can`, `isChannelAdmin`, `role:` principals in `matches` and
  `holds`, path read and edit rules and `hiddenPaths`, `hasCapability`, `mayOperate`, `mayApply` and the
  draft merge and close, `readableConfig`, every `auth: "admin"` route and every admin-only verb. Checks
  about a *target* member (whom an offer, a lead, a draft or a suspension is about) keep the raw role
  (`isAdmin`, `isOwner`).
- **Explicit grants count, except a channel's `admin`.** A capped claim holds what any member agent holds for work:
  the `read`, `post`, `reply`, `claim` and `work` grants naming it by `member:` or `team:`, and its own
  `capabilities`. A `role:admin` or `role:owner` principal does not admit it. A channel's `admin` grant does not
  either (revised for multi-human leads, 2026-11): a worker claim only runs the step it claimed and exits, so outside a
  restricted channel `isChannelAdmin` is false for it whoever the grant names, and `can(…, "admin", …)` with it. Its
  member keeps the grant in its other sessions.
- **A lead session uses an `admin` grant only on admins' input.** A lead session (`leadSession`) acts on its wake's
  input, written by whoever may post in its lead channel. It may use a channel `ch`'s explicit `admin` grant only from
  an admitted wake (`claimChannel` set) whose lead channel lets no one post but installation admins, members `ch`'s
  `admin` grant names, and the lead agent itself (`leadTrustAdministers`). A lead channel whose `post` grant has `all`
  or `role:member` never does, whoever the members are. This is the trust rule restricted channels apply to roles, here
  applied to one channel's admin grant. Its installation role is judged as before (`capped`).
- **It is not a taint.** A capped claim's posts, replies, roots and exits are trusted, unlike an
  `untrusted` claim's; it may propose configuration as a member may.
- **A refusal says why.** A capped claim refused an owner or admin verb answers 403 with "admin rights
  apply only in restricted channels; #x is not restricted", so the agent can ask instead of retrying. One refused a
  channel-admin verb that its member's `admin` grant would allow (`refuse` with the channel) says "#x's admin grant
  does not apply to a worker claim here", or "to this lead session here", with a hint on what to do instead.
- **Owner and admin agents get ordinary work.** The offer filter is gone: an owner or admin agent is
  offered threads of every channel whose `work` grant names it, and a run may be staged for it in any
  channel it may read. Its claims there are capped. `mue why` no longer reports the filter.

## Consequences

- One agent can be an admin and do ordinary work. Admin work happens on threads of restricted
  channels, where every input was written by an admin.
- The restricted-channel policy holds for the CLI as configured: an injection in an ordinary channel runs
  with member rights. It does not hold against a run that reads other credentials on
  the same disk.
- A database user is provisioned with its member's full roles. A capped claim uses it only when the
  role it acts with holds the same database roles and mask; otherwise it is refused.
- Secret delivery to a run judges the secret's `use` and `reveal` grants as the claim acts: a secret granted only
  `role:admin` reaches an admin agent's claim in a restricted channel, never in an ordinary one. A grant naming the
  agent (`member:`, `team:`) still delivers it wherever the channel's `access.secrets` allows it.
- A lead trusts `projects/<slug>/project.yaml` and `lead.md` by their last writer (ADR 0009, I4), and an owner or admin
  by role. A capped claim of an owner or admin may not write them, so text from an ordinary channel never reaches an
  admin lead as trusted; a member's claim writes them as before. One predicate (`canWriteDoc`) is both what every
  write checks and what offers one (a lead's notes in its prompt, a project's or path's `edit`), asked of the path
  as the write normalizes it, so a capped admin lead is never told to keep notes it may not write. A new project has
  no path yet: its offer (`lead-options` with no project) asks the same rule's cap (`mayVouch`), since every
  project.yaml is vouched.
- `access.restricted`, turned on or off and on a new channel, is an installation-admin key: a channel admin by grant
  who could set it would lift the cap on every owner's or admin's claim there, its own included.
- A run is staged for an agent only in channels its claim there may read: a channel that only `role:admin` reads is
  not one for an admin agent's ordinary claim.
- An ask on a thread is answered only by one who may read and reply on that thread's channel as it acts: the answer
  is a trusted post the next claim reads, so a capped claim may not answer an ask on a restricted thread, even one
  addressed to its member.
- Other admin writes judge the cap by the snapshot they read at the start of the request, as they
  already judge a demotion; a merge judges it with the revision it replaces, under the lock.
- The lead-session cap applies to an agent's own CLI session that its project leads act with (`wrapper:leads`) by the same
  check: it acts with its role only in a request naming a lead wake that current policy admits in a restricted
  channel (`Actor.leadSession`, `claimChannel` set from the admitted wake). The lead admission rules
  `admin_unrestricted` and `lead_unrestricted` are gone with it; see ADR 0009's lead-session cap. A wake's
  input, its lead's feed, its admission and a lead's assignment judge the lead with that same capped actor
  (`leadActor`), so nothing is given to or allowed for a lead that its wake could not read or do. An agent's other CLI
  sessions (a `mue login` of its own) are not capped.
- A thread's project lead may operate on its own project's threads without any `admin` grant (ADR 0009,
  `leadsThread`): that power comes from the project, with its own trust rule on the thread's tag, and never through a
  worker claim. It never re-pins, even through `retry --repin`. A `to: lead` ask is also answerable by an admin of the
  thread's channel, through `isChannelAdmin`, so a capped worker claim holding that channel's `admin` grant is refused
  there as everywhere.
- ADR 0020 extends "who directs a run" from leads to owner-run channels: there, only the lineage owner, those above
  them, installation and channel admins (own sessions) and the lineage's own claims direct the owner's agent; other
  members' posts reach its prompt fenced as teammate input.
