# Integrations

Slack, email and the contact book.

- [Slack](#slack)
- [Email](#email)
- [Rolodex](#rolodex)

## Slack

People talk to project leads from Slack ([ADR 0016](adr/0016-lead-kinds-and-chat-connectors.md)). The adapter
runs inside `mue-server`; one Slack app per lead, in `ops/connectors.yaml` under `slack:` (see
`examples/connectors/`).

- **A standing lead** (`project:` and `home_channel:`): every message in its home channel (say `#mue-dev`) reaches
  its lead, and its replies go there. A linked person who mentions it anywhere else gets a reaction (`reaction_emoji`,
  default `eyes`) on their message, a one-line link to it in the home channel, and the answer there.
- **A lead kind** (`kind:`): a mention in a Slack thread starts one instance of the kind for that thread (or any new
  thread in a `watched_channels` channel); the thread and the instance's conversation mirror each other until it is
  concluded.
- **A DM assistant** (a kind with `dm: true`, [ADR 0026](adr/0026-slack-dm-assistants-and-system-notices.md)): each
  linked person's direct messages to the app go to their own instance of the kind. The first DM starts it, later DMs and
  replies in DM threads go to it, and its lead answers at the DM's top level. `/mue new` in the DM ends it, and the next
  DM starts a new one. Who may: whoever may post in the instances' lead channel: the one the kind's `instances:` names,
  else the kind's own (`post: [role:member]` for everyone).
  Everyone who may read that channel reads these conversations too, since each instance's lead thread is in it: choose
  its `read` grant before you turn `dm` on.
- **System notices**: Mue's own words to the people in a lead's conversation go where the lead's answers go, as `Mue:`.
- Only people who linked their Slack account direct a lead or start an instance: `/mue link` (or a mention) answers
  them privately with a link; they open it signed in to Mue, then "Sign in with Slack" in the same browser.
  `/mue unlink` undoes it, and `/mue help` lists the commands. Anyone else's words reach the lead as context only.

Setup, from Ops → Connectors (`mue connectors` shows the same checklist):

1. **Create.** Put the workspace's app-configuration refresh token in a secret named by `config_token:`
   (`mue secret-set slack-config`). Mue creates each app from its manifest, stores its credentials in the app's
   `secret:`, rotates the token, and updates the app when its manifest changes. Without a token, create the app by
   hand from the manifest (`mue connectors --json`) and store its credentials as JSON in its secret.
2. **Install.** Follow the app's install link (one click in Slack; it comes back to
   `<public URL>/connectors/slack/oauth/<app>`). Until it is installed, or once Slack refuses its bot token, the
   lead's posts to it are recorded as failed, and this step shows why with a new install link.
3. **Events.** HTTP Mode (the default) needs Mue's public URL reachable from Slack: events and `/mue` go to
   `<public URL>/connectors/slack/events/<app>`, signed with the app's signing secret. Behind NAT, use Socket Mode:
   in the app's settings make an app-level token (`connections:write`), add it to the secret as `app_token`
   (`mue secret-reveal`, add the field, `mue secret-set`); Mue switches the app to Socket Mode and connects out.
4. **Test.** Mention the app in Slack, or `/mue link`, and follow the link.

**Turning on direct messages** for a kind's app:

1. Deploy the server everywhere it reads this configuration, then upgrade the CLI. An older server refuses the key.
2. Merge `dm: true` on the app in `ops/connectors.yaml`. With a `config_token` Mue updates the Slack app itself;
   otherwise update it by hand from the manifest (`mue connectors --json`).
3. Install the app again from its install link (Ops → Connectors, or `mue connectors`): direct messages need the
   `im:history` permission, which Slack grants only on an install. The app keeps working in channels until then.
4. Send it a DM.

To turn it off, take `dm:` out again: DMs are no longer taken, nor answered, and running instances go on in Mue.

**Rolling back to a server from before DM assistants.** Until `dm:` is first merged, just start it: the migration only adds a
column and a message kind. After, it refuses the key, in the active revision and in every revision a thread is pinned to.
Take the key out first, with the newer code:

```sh
systemctl --user stop mue-server
bun src/server/main.ts admin backup
bun src/server/main.ts admin drop-dms   # takes dm: out of every stored revision, in place, and unlinks every DM
# check out the older code, then
systemctl --user start mue-server
```

Going back
further, run those releases' commands too. Close open drafts that name `dm:`. The older server puts the Slack app's
manifest back; the extra permission stays until the app is installed again, and does no harm. Instances people started in
a DM keep running in Mue, but nothing they say goes to Slack any more: the older server does not check whose DM it is, so
`drop-dms` removes the links. They do not come back: after the next upgrade, a person's next DM starts a new instance.

`MUE_SLACK_API`, `MUE_SLACK_AUTHORIZE` and `MUE_SLACK_SIGN_IN` point the adapter at another Slack (the tests'
`test/slack-mock.ts`).

## Email

A channel can have email addresses ([ADR 0019](adr/0019-email.md), [0021](adr/0021-email-routing.md)): mail to them lands on a thread, and replies
are drafted on the thread and sent by a person. SES in `ca-central-1` carries it both ways.

- **Setup** (admins): `ops/email.yaml` holds the domain, the S3 bucket and prefix SES stores mail under, the two SNS topic
  ARNs and the configuration set. You create those in AWS first.
  `ops/email/<domain>.yaml` routes mail to channels: exact addresses (`address: support`), patterns (`pattern: "dev*"`,
  the longest literal part wins) and a `catch_all`, each with its `display_name` and `senders`; mail nothing routes is
  rejected, never bounced. `mue email status` (Ops → Email) shows the table and the DNS records the domain needs (Mue
  itself writes no DNS); `mue email route <address>` says which route an address takes and why. An installation still on
  per-channel `ops.email` keys moves them with `mue email move-routes` (a draft to review and merge).
- **In:** every mail is untrusted contact text, never a member: a new thread (or a reply on its thread, by the signed
  `Reply-To` address or its `In-Reply-To` within the same address), its `.eml` and attachments as files, the text fenced.
  Auto-replies, list mail and bounces start nothing; spam, viruses, oversized mail and your own domain without DMARC pass
  are quarantined, never bounced. Mail on a trusted thread makes it untrusted.
- **Out:** `mue email draft <thread> --body @reply.md` (anyone who may reply; agents too), `mue email request-send <draft>
  [@person]` (shows in their Needs me; a reply goes from the address the thread was mailed at, a new thread from the
  channel's first exact address), `mue email show <draft>` then `mue email send <draft> --revision N` (a person in
  their own session holding the channel's `send` grant, which names nobody by default; the revision you read, refused if
  the draft changed since; `--allow-new-recipients` when it adds someone the thread never mailed with),
  `mue email edit|discard|list`. A person holding send may also `mue email reject <draft> --reason …` a request: it
  is a draft again, the reason on its thread. Mail, drafts and sent mail sit in the thread's own timeline, in time
  order, among the posts; Reply by email opens the full composer there (a dock reply never emails).
- **Follow-up:** `mue email send … --follow-up 1d|3d|1w|<date> [--reply-does-not-end]` (or the composer's Follow up)
  makes the thread wait, Mue's own waiting state, out of Needs me. A correspondent's reply ends it; no reply by the date
  and it is **Follow-up due** in the sender's Needs me: `mue email follow-up chase|wait|clear <draft>`.
- **Reopen:** mail on a completed (settled) thread reopens it and tells its owner (Reopened by email in Needs me;
  `mue email dismiss <receipt>`). Loop and quarantined mail never reopen anything.
- **Contacts** are in [Rolodex](#rolodex), which fills To, Cc and Bcc. Mail adds senders and recipients to it. A contact is
  never a member, and picking one a thread never mailed still needs `--allow-new-recipients`.
- **Bounces and complaints** suppress the address (`mue email suppressions`; an admin's `mue email unsuppress <address>`).

`test/ses-mock.ts` stands in for AWS in tests and demos; `scripts/email-smoke.ts` sends and receives one real mail when
AWS credentials are present.

## Rolodex

People outside Mue ([ADR 0024](adr/0024-rolodex.md)): ask who to contact about something and get a short list, each
with why they match (`/rolodex`, `mue contacts --q sso --why`). Each carries `group:value` tags, a one-line
summary and the team's notes. Any group works, without configuration (`technical:yes`).
Their page has the notes first, then a timeline of their mail and of what the team changed.

- **Find:** `mue contacts [--view people|all|ignored] [--tag concern:sso]… [--q …] [--why]`, `mue contacts show <address>`,
  `mue contacts timeline <address> [--kind email|changes]`. Tags filter as in Docs (AND across groups, OR within one). `mue rolodex …` is the same.
- **Write** (people, in their own session; agents read, propose, and may be let to add, below): `mue contacts add <address> --name … --tag company:Acme
  --summary …`, `edit`, `tag`, `untag`, `ignore`, `unignore`, and `rm` (administrators). `mue contacts tags --q company:`
  lists the tags in use, `mue contacts why <address> <tag>` says who added one and when.
- **Notes** (the same people): `mue contacts note add <address> --body … [--thread th_…]`, `note edit|rm|restore <note-id>`,
  `mue contacts why <note-id>`. Markdown. Everyone who may use Rolodex reads a note; one linked to a thread, only those who
  can read that thread's channel. Authors edit and delete their own; administrators delete any.
- **Proposals:** a run on an email thread proposes tags and a note for someone who mailed or was mailed on it:
  `mue contacts propose <address> --tag concern:sso --note @file --thread th_…`. Nothing is written: it shows in the Needs me of
  everyone who may use Rolodex and read that thread, one card per person, where each tag and note is ticked, changed or left
  out. A person may suggest too, with or without a thread (⋯ → Suggest an update… on someone's page). From a terminal: `mue inbox`,
  `mue contacts accept <address> [--tag …]… [--note <cp_… or your text>]` (neither: all of it), `dismiss <address>`, and `undo`
  and `redo <change>` for what either did. A run is never told what became of a proposal, and a tag turned down, undone or
  taken off is not proposed again from the same thread. Nor is a note with the same text; one worded otherwise is.
  An agent proposes only if its channel's prompt says so.
- **Agents that write directly:** `contacts: agents: [<handle>]` in `taxonomy/tags.yaml`; nobody by default. A run of a listed
  agent that may use Rolodex (see "Who sees whom") adds a tag or a note from its own thread, with why: `mue contacts tag <address> concern:sso --evidence "…"`,
  `mue contacts note add <address> --body … --evidence "…"`. A run on a thread with outside mail only proposes, listed or not.
  What an agent wrote carries a robot, with who, when, the evidence and the thread (these two only for who can read it).
- **What's new** (⋯ on `/rolodex`) and `mue contacts changes [--by agents] [--since 14d]`: what agents changed, and what people
  accepted from them. Anyone who may use Rolodex takes a change back, there, on the tag or in the timeline: `mue contacts undo
  <change, tag or note ID>`, `redo` puts it back (of a change, what its last undo took off). An undone one is not added again from the same thread.
- **In an email thread,** a sender's name opens their card: the line, summary, tags, the last three notes, and a note linked to
  the thread (`mue contacts show <address>`, `mue contacts note add <address> --thread th_… --body …`).
- **Who sees whom:** who may reply on a channel with an email address. Someone seen only in a channel you cannot read is
  not shown to you; someone added by hand, or with a note you may read, is.
- **Configuration:** `contacts:` in `taxonomy/tags.yaml` declares the groups (`tags:`, each with an optional `label`, `values`
  in order, and `labels` naming values) and the addresses to leave out (`ignore: ["no-reply@*"]`), and
  `agents:`. Merge it once every server that reads the configuration is upgraded.

**Rolling back to Rolodex's first release:** just start it. It shows no team notes, and keeps them. Any earlier release
of Rolodex keeps the proposals too, and does not show them. If `contacts: agents:` was ever merged, take it out first, with the
newer code: `mue-server admin drop-contact-agents` (as `drop-contacts` below; the rest of `contacts:` stays).

**Rolling back to a server from before Rolodex.** It reads two columns that are gone. With the server stopped and the database
backed up, put them back, filled from the tags:

```sql
alter table email_contacts add column organisation text not null default '', add column role text not null default '';
update email_contacts c set
  organisation = coalesce((select coalesce(nullif(spelling, ''), split_part(tag, ':', 2)) from email_contact_tags
    where contact_id = c.id and undone_at is null and tag like 'company:%' order by place limit 1), ''),
  role = coalesce((select coalesce(nullif(spelling, ''), split_part(tag, ':', 2)) from email_contact_tags
    where contact_id = c.id and undone_at is null and tag like 'role:%' order by place limit 1), '');
```

Until `contacts:` is merged, that is all; a newer server ignores the columns. After, the older one refuses the key, in the active revision and in every revision a thread is pinned to: it would not
start, or would answer 500 for those threads and their channels' lists. Take the key out first, with the newer code:

```sh
systemctl --user stop mue-server
bun src/server/main.ts admin backup
bun src/server/main.ts admin drop-contacts   # takes contacts: out of every stored revision, in place
# check out the older code, then
systemctl --user start mue-server
```

Going back
further, run those releases' commands too. Close open drafts that name `contacts:`. Upgrading again does not bring the key back: merge it again.
