# 0026 · Slack DM assistants and system notices

Status: accepted (Unified agent runners, step 5). Taken from the remote leads prototype, which was never merged. Amends
ADR 0016.

## Context

ADR 0016 brings project leads into Slack channels, never direct messages. A personal assistant is one lead per person,
and people expect to write to it as they write to anyone: in a DM. Mue itself also has things to tell those people that
its lead did not say (step 7's "your machine has been offline"), and the outbox sent only members' posts.

## Decision

### A DM is one conversation with one instance

- A kind app in `ops/connectors.yaml` may set `dm: true`; a standing project's app may not. Its manifest then asks for
  `im:history` and the `message.im` event, and turns on the App Home messages tab.
- A DM to it from a linked member who may talk to the lead of the kind's instances (ADR 0016, "Who speaks") goes to
  **their** instance of the kind. That is asked in the instances' lead channel: the one the kind's `instances:` block names
  as `lead_channel` (ADR 0009, I-5), else the kind's own. The first DM starts it, with no history to take in;
  later DMs, and replies in threads inside the DM, post to it; its lead answers at the DM's top level. An instance that has ended takes nothing more, and the next DM starts a new
  one. The limit of 10 instances an hour holds.
- `connector_threads.dm_user` marks a DM's link and says whose DM it is. The DM's newest link, live or not, is its
  conversation, in and out; older ones are kept. An older instance reopened in Mue does not take the DM back: what is
  written in it after the newer link was made does not go out. What was written before still does, however late the
  outbox reads it (ADR 0016).
- **The DM hears an instance only while it is its owner's.** A post goes out to a DM only while that chat account is
  linked to the instance's owner, a member who is not suspended, and the app still has `dm`. After an unlink or a
  transfer nothing more goes there. This asks what is allowed now, so it is read when the post is sent.
- **Others in Mue can read it.** An instance's lead thread is in the instances' lead channel: the `lead_channel` of
  the kind's `instances:` block when it names one, not the kind's own. Everyone who may read that channel reads the DM
  conversation. Whoever sets `dm: true` chooses that channel's readers, and so does whoever changes the block (and, for
  running instances, applies it with `mue kind-apply`); Slack does not tell the person who writes.
- An unlinked person gets the link prompt as an ordinary message in the DM. It is private already, and Slack drops an
  ephemeral message when the person is not active at that moment.

### `/mue new` and `/mue help`

- `/mue new` in the DM concludes the sender's own live instance there. ADR 0016 says a chat message never concludes a
  project, and that holds: this is a command Slack signed, not a message. It takes the DM's lock, so it never
  crosses a message being taken in, and gives up after 2 s, since Slack wants its answer in 3.
- It concludes through a system session of the member, `via` the connector, with `ownerOnly`: ownership is judged on the
  locked project row in the same transaction. The session has the member's role, and without `ownerOnly` an admin's
  `/mue new` could end an instance handed to someone else a moment before.
- Slack hands `/mue` to the app installed last, not to the one whose DM it is typed in. So the DM's link decides which
  conversation it is, and `/mue help` names every app that takes DMs.
- A new scope needs a new install. The install step compares the scopes the last install granted with those the app
  needs, and until then shows "Install it again" with its link. The app goes on working in channels meanwhile.

### System notices

- `messages.kind = 'notice'`: Mue's own words in a lead thread, written only by the server (`systemNotice`, in the
  caller's transaction). There is no verb for it.
- The outbox sends it where the lead's posts go: the instance's thread or DM, or the standing lead's home channel, under
  the same rules (never while the project was concluded or retired). Slack shows it as `Mue:`, never as the lead.
- It wakes no lead, no wake's prompt shows it, and it is not in a parent's feed. In Mue it reads as a message from Mue.
- The first is the notice that a person's own agent is offline (ADR 0027).

## Consequences

- The migration only adds: a nullable column and one more message kind. The previous server runs on it.
- The previous server refuses `dm:`, in the active revision and in every revision a thread is pinned to. [Slack](../integrations.md#slack)
  has the deploy order and the way back (`admin drop-dms`).
- The previous server would post to a DM's link without asking whose DM it is, also after an unlink or a transfer. So
  `drop-dms` deletes every DM's link too: that server posts to no DM, and the instances go on in Mue only. After the
  next upgrade a person's next DM starts a new instance.
- An app a person made by hand has to be updated by hand from the manifest before it takes DMs.
