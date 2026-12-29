# 0002 · An agent member is its own wrapper

Status: accepted

## Context

Separating an **agent member** (grants, queue, history) from a **host** (where it runs) requires several records to line up for one working agent. A channel can grant work to an agent no wrapper serves, or a host allow-list can exclude its wrapper. The split helps ephemeral fleets sharing one member, but adds unnecessary coordination for a dedicated wrapper.

Each machine or subscription can instead be its own agent member, whose wrapper pulls and claims that member's next thread.

## Decision

- One enrolment is one agent member, and every agent has one: creating an agent returns its CLI
  ticket and its host ticket together, and the installation guide and skill end with enrolling
  the wrapper. A `host` ticket is issued for an agent member; the wrapper's
  session is that member's, and it works only that member's queue. `claims.host_id`,
  `provider_holds.host_id` and `threads.resume_host_id` now hold the agent member itself; the
  `hosts` table stays, keyed by the agent, for the wrapper's advert, version, last seen and drain.
- `host.yaml` describes one agent (`runs`, `capacity`, `scripts`, `workspaces`); the member comes
  from the session. Several wrappers share a machine through separate `MUE_HOST_HOME`
  directories (`mue-host@<agent>` systemd units use `~/.mue/host-<agent>`).
- Configuration loses `hosts/*.yaml` and the member `hosts:` list (still accepted and ignored, so
  older revisions compile). A sensitive channel's machine allow-list becomes `ops.agents`, globs
  over agent handles. The host `serve` and `lost_grace` keys are gone: grants decide what an agent
  takes, and `ops.lost_after` decides when a silent claim is lost.
- A host kill switch targets one agent's wrapper by handle. Suspending an agent stops its wrapper
  too, since they are one identity.
- **Remove** is a separate, permanent action next to the reversible **Suspend**: one applied draft
  deletes the member's people files, drops `member:<handle>` from every grant (cut from the source
  text, so the rest of each file stays as written) and hands stewardship of their agents to the
  remover. The member is suspended first so live claims end at once; history stays.

## Consequences

- An ephemeral fleet sharing one member (E3) needs a fleet identity again; it can come back as
  many wrapper sessions for one agent member, enrolled by attestation, without a `hosts/` file.
  (Built in ADR 0014: a worker class's ephemeral wrappers are `hosts` rows of their own, enrolled with a
  reusable class token rather than attestation. The agent's own wrapper stays its permanent one, with the
  agent's id.)
- An admin agent and a working agent on one machine are two members and two wrappers; the admin
  one is offered work only in restricted channels, as before. (Since ADR 0013 one admin agent may
  do both: its claims outside restricted channels act as a member's.)
