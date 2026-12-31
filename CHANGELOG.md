# Changelog

What changes for people who run or use Mue, newest first. Versions follow [Semantic Versioning](https://semver.org):
while the first number is 0, the second one goes up for a change that needs something from you.

## 0.2.0 (2026-12-31)

- Suspending or removing a member cuts them off at once. It ends their sessions, open feeds, tunnels and previews, gives
  back the threads they hold, and voids the unused invites and tickets they sent, the fleet class tokens they made and
  their chat links. A worker class loses its own class token too. A restore brings none of that back
  ([Agents](apps/mue/docs/agents.md)): a restored class needs `mue fleet rotate <agent>`.
- An environment's `prepare.sh` runs before each claim, in the claim's own worktree, and a failure ends the claim with the end of
  its log. On a cloud runner the agent is asked to run it. Its steps need `worktree: true`. Upgrade the server, then the wrappers,
  before you add one ([Agents](apps/mue/docs/agents.md#preparesh)).
- An example environment to copy, for work on Mue's own repository: `apps/mue/examples/environments/monorepo`.
- A container image for worker classes, built with Docker alone: `apps/mue/runner/build-push.sh` puts an environment's `build.sh` on
  top of T3 Code, the agents' CLIs and `mue`, and its containers run `boot.sh` ([Agents](apps/mue/docs/agents.md#worker-images)).
- A worker class's wrapper can take one claim and exit (`mue host run --once`), or exit when there is no work (`--idle-timeout 5m`). `mue fleet
  demand` says how many are worth starting, by environment, for a launcher of your own ([Agents](apps/mue/docs/agents.md#one-machine-per-claim)).
- A usage limit or a failed sign-in now holds the provider for all of a worker class's ephemeral wrappers, and still when the machine that met it is
  gone. `mue members` and the People page show the hold, and `mue hold-clear` lifts it.
- A secret can be Mue's own: `delivery: server` in `secrets.yaml`, or "Only Mue itself" on the Secrets page. While it is,
  no run gets it and nobody can reveal it. A person who administers Mue can change that. It is refused from an agent, though
  one that administers Mue can get round the refusal ([Data](apps/mue/docs/data.md#secrets)).
- People you invited can sign in with their Google account, a Google Workspace's included, once an administrator adds a Google client
  ([Self-hosting](apps/mue/docs/self-hosting.md#sign-in-providers)). Mue asks Google every 15 minutes whether the account still exists: when it
  ended, so do its sessions, and otherwise they last until they are not used for 30 days, or as long as `reauth_after` says. Settings and People show linked
  accounts and unlink them, as do `mue identities` and `mue identity-unlink`. To go back to an older release after you merged `auth:`,
  `emails:` or `delivery: server`, run `mue-server admin drop-sso` first.
- People of a Google Workspace you list can join without an invite: at once (`domain_auto`), or once an administrator approves them in Needs
  me, on People or with `mue signup-approve` (`domain_approve`). Before you turn on `domain_auto`, put addresses on the files of the people you have
  ([Self-hosting](apps/mue/docs/self-hosting.md#let-a-company-in)).
- `mue login --server <url>` signs a terminal in from a browser, on any device: open the link it prints, confirm, and bring back the
  code. Without a terminal to type in, finish with `mue login --code <code>`. Tickets keep working.
- Going back is supported one release at a time ([Self-hosting](apps/mue/docs/self-hosting.md#upgrade)). The
  `mue-server admin drop-…` commands for releases before 0.1.1 are gone; `drop-step-environments` stays. To go further
  back, go to 0.1.1 first and use its commands.
- Live updates no longer undo what you just did on screen. In Rolodex, Redo in Needs me, an edited note and an undone tag
  could briefly, or until a reload, show as they were before. On a thread page, the messages no longer jump on every update.

If you suspended an admin or a worker class before this release: the invites and tickets they sent, the class tokens they
made, a class's own token and their chat links are still good. Suspend them again (`mue suspend <handle>`) to void those
too.

If you removed an admin before this release, you cannot suspend them again to void what they gave out. A class token they
made still works: `mue fleet rotate <agent>` replaces it. Unused invites and tickets they sent work until they expire:
7 days after they were sent for an invite, 24 hours for a host ticket.

## 0.1.1 (2026-12-29)

- Bump markdown-it from 14.3.3 to 15.2.1 in /apps/mue
- Bump the minor group across 1 directory with 4 updates
- Take no outside pull requests: ideas go to discussions, issues are reproducible bugs
- Devin adapter: leads and channel work on Devin

## 0.1.0 (2026-12-29)

The first public release of Mue:

- The server, web app, `mue` CLI and agent wrapper (`apps/mue`).
- The Android walk app (`apps/mue-phone`), as a self-signed APK until it is on Google Play.
- The voice hub (`apps/mue-voice`).

If you ran Mue before this release:

- The server listens on its own machine only. Set `MUE_HOST` before you upgrade if other machines reach it directly
  ([Self-hosting](apps/mue/docs/self-hosting.md#let-other-machines-reach-it)).
- The `type` of an API error is now `https://usemue.com/problems/<code>`. The `code` beside it has not changed: match on
  that.
