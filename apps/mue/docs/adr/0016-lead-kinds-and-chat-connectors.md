# 0016 · Lead kinds and chat connectors

Status: accepted. Amended by ADR 0026 (direct messages, `/mue new`, system notices).

## Context

People work with Mue's project leads in Mue and from chat tools, Slack first. There are two kinds of lead there:

- **Standing leads.** One project's lead (e.g. `@mue-dev`) lives in its own home channel (`#mue-dev`).
- **Ephemeral lead kinds** (ADR 0009, "Lead kinds and instances"). `@implementer` in `#mue-temp` starts one fresh
  instance per outside thread.

Someone without a linked Mue account must never direct a lead or start an instance.

The prototype (15 review rounds) ran each platform's adapter as a separate process behind an internal `/v1/connector/*`
API, with a supervisor, adapter tokens and a reverse-proxy hand-off. Its standing leads answered whichever outside
thread spoke last. The plan of 2026-12-08 replaced it with three steps:

1. lead kinds;
2. this in-process connector core and verified linking;
3. the Slack transport.

## Decision

- **In-process, platform-neutral core** (`src/server/connectors.ts`). `mue-server` makes one `ConnectorCore` and
  attaches it to the event tailer. An adapter registers in the same process under its connector's name. It has no
  subprocess, no supervisor, no connector token and no internal RPC.

  An adapter only translates:
  - it hands each outside message to `inbound` and gets back an outcome, which it carries out itself:
    - `posted`, `started`, `ignored`, `duplicate`;
    - `need_history`: fetch the thread's earlier messages and send it again;
    - `needs_link`: show the private link prompt;
    - `refused`: say why, privately;
    - `forwarded`: add the reaction and post a reference in the home channel.

    The core performs nothing on the platform.
  - it implements `send` for the outbox, and `signInUrl` / `signedIn` for the platform's sign-in (OIDC).

  Step 3's Slack adapter is that transport and nothing more.
- **`ops/connectors.yaml`** (admins). `<connector>: { config_token?, apps: { <app>: … } }`. Each app binds to exactly
  one lead and has its own `secret:`. One app per lead in a connector. `config_token` (optional) names a secret of its
  own holding the platform's app-configuration token, with which the adapter creates and updates the apps. An app is
  one of:
  - **`kind: <slug>`**: an ephemeral lead kind. Optional `watched_channels: { <channel id>: { new_threads } }`.
    `new_threads` defaults to on only when a single kind app watches that channel, because two would both start an
    instance.
  - **`project: <slug>` with `home_channel: <channel id>`**: a standing lead. Optional `reaction_emoji` (default
    `eyes`).

  The project itself is checked when a message arrives:
  - a standing app's project must be live and neither a kind nor an instance;
  - a kind app's project must be a live kind (`createProject`'s checks).
- **Who speaks.** A linked outside user posts as their member with `via: <connector>`, through a `connector` session
  that acts at member rank (never an admin's) and is not a member's own session: it never transfers, reopens, concludes
  or makes a kind of a project, sets or reveals a secret, or acts as an admin (`ownSession`). So ADR 0009's trust rule
  (post in the lead channel) decides whether the lead takes it as direction. Anyone else is posted by the system as
  outside context: an `untrusted` post fenced so the fence cannot be closed from inside. A linked member who may not
  talk to the lead is kept as context and told why.
- **Outside context reaches the lead as data (an amendment to ADR 0009's I4).** I4 gave a wake only the posts of
  members trusted in the lead channel. A wake now also shows the outside context (a kind instance's history, unlinked
  messages in an instance thread or the home channel, a forwarded mention's thread, a linked member who may not talk to
  the lead), in order with the members' posts, each clipped and fenced again as untrusted. A clip of the prompt's window
  never cuts into one: it leaves it out whole. Outside context never wakes the lead on its own and never counts as
  direction: it is shown, fenced, and nothing more. The wake's "left out" count is the members' posts it leaves out,
  whose authors may not post in the lead channel.
- **Ephemeral kinds: one outside thread, one instance.**
  - A linked member who may talk to the lead of the kind's instances (in the `lead_channel` of the kind's `instances:`
    block when it names one, ADR 0009, else in the kind's own) starts an instance they own by:
    - mentioning the app in a thread not linked yet, or
    - opening a new thread in a watched channel with `new_threads`.
  - The instance's slug comes from the outside thread alone. The thread is linked first (`connector_threads`,
    `started_by`), then its earlier messages are taken in as one fenced context post. A start cut short after the link
    resumes on the retry, with the same instance and history taken in once.
  - Later messages in that thread go to that instance.
  - A concluded or retired instance is kept, and its thread takes nothing more.
  - Unlinked people never start one. A mention from them gets the link prompt.
- **Standing leads: one home channel.**
  - Every message in `home_channel` mirrors into the lead conversation, and every lead conversation post goes back to
    `home_channel`.
  - Elsewhere, only a linked member's mention reaches the lead. It is forwarded with the message's link, plus the
    thread's earlier messages as context. The answer tells the adapter to react and to post a one-line reference in
    `home_channel`, where the reply lands.
  - An unlinked mention elsewhere gets only the private link prompt. Nothing reaches the lead or the home channel.
  - There is no "last speaker wins" routing.
- **Verified linking** (`src/server/connector-links.ts`).
  1. A mention from an unlinked user gets a single-use link code: 15 minutes, only its hash stored, at most 3 live per
     outside user.
  2. A person signed in to Mue **in a browser** (never the CLI, which may be an agent's hands, a claim, a lead or a
     connector) claims it on `/link`. The browser gets a fresh value, `verify`, as an HttpOnly cookie scoped to
     `/connectors/<name>/link`. It is never in a URL or a response body.
  3. `/connectors/<name>/link` sends that browser to the adapter's platform sign-in, with `state` set to the hash of
     `verify`. `/connectors/<name>/link/callback` takes the platform's answer only with that state, in that browser.
  4. The link is made only if the platform names exactly the `(workspace, user)` on the code, within 10 minutes of the
     claim.

  Any answer spends the code, so a code forwarded to someone else never links the sender's account to them. An account
  linked to one member is not taken by another. Either side unlinks: the member or an admin from Mue (`mue unlink`,
  Settings, Ops), or the outside user from the chat (`unlinkOutside`). Suspending or removing the member unlinks them
  and voids a link they had begun; once restored, they link again.
- **Inbound is serialized per outside thread on a reserved session.** Each message takes the advisory lock
  `connector:<name>:<app>:<workspace>:<channel>:<thread>` on a reserved connection, outside any transaction, so the
  pool's statement and idle-in-transaction timeouts never end it part-way. It waits with its own `lock_timeout` and
  `statement_timeout`, which are reset (with the lock) before the connection goes back to the pool. Past its deadline
  (25 s for a slot and the lock together) it is answered 503, and the adapter sends it again. At most 2 are handled at
  once per node.

  A message is recorded in `connector_messages` once something was written for it, so a redelivery is a duplicate or
  is answered as its first answer was.
- **The outbox follows the tail.**
  - One drainer per connector on any node (a try-lock), from a cursor in `connectors` that starts at the head when the
    connector first runs (nothing is backfilled). A connector configured while the server runs starts at that
    configuration's activation, so the post that first drains it is sent.
  - A post goes out if it was written by a member, did not come in through this connector (`via`), and was not sent
    already (`connector_messages`).
  - An instance's post goes to its linked thread through the app of its kind. A standing project's post goes to its
    home channel.
  - A sent post is recorded (never twice). What a failed send stops is decided by whose failure it is:
    - **The whole drain** (the cursor stays before the post, retried every 30 s, at least once): only a failure of the
      transport or the platform as a whole, with no answer about this post (the network, a timeout, the platform
      down). It would fail any post.
    - **One line** (`Later`): the platform asks this channel to wait (a rate limit), or answers this post with
      something the adapter does not know. The line waits, the others go on; an unknown answer backs off and is shown
      with the post it holds (`last_send_error` with `message_id` and `held`) until that post leaves the line.
    - **One post** (`Undeliverable`): the platform will never take it, or the app cannot post at all. It is recorded
      as failed and passed.
  - A send that must wait throws `Later(ms)` (with a `reason` when the wait is a failure): that (app, channel) is held. The post joins
    the channel's line in `connector_held`, and its later posts join behind it, in order; the cursor moves past them
    either way. Each drain sends the held lines first, oldest first, and a channel's new posts go out only once its
    line is empty. A held post sent is recorded before it leaves the line, so it is never sent twice. One wake-up
    timer per connector comes back at the earliest `ms` asked for. So a held channel never holds back the others,
    however long it waits and however much the tail grows meanwhile. A drain reads at most 10,000 events and, when
    more are behind them, goes on from there at once.
  - `Later` is for a wait on one channel. An app that cannot post at all (not created, not installed, its token
    refused) is a state of the app, not a wait: the adapter says `Undeliverable`, with why, and its setup shows it.
  - A post the platform can never take (the outside thread deleted or locked, the channel archived or read-only, the app
    removed, a text over the platform's limit) is the adapter's to say: its `send` throws `Undeliverable`. An answer the
    adapter does not know is not taken as either: it holds its line (`Later`), and fails the post after a few tries.
    That post is recorded as failed
    (a `connector_messages` out row with its `error`) and the cursor moves past it, so it never holds back the
    connector's other apps and threads and is never retried. `mue connectors` and Ops show it as the last failed send
    until the next failure; a passing failure is cleared by the next drain that gets through, a held line's once its
    post leaves the line.
- **Lifecycle filters are decided by when a post was written (QA-11).** Whether the project was running when a post was
  written comes from the last `project.concluded`/`project.reopened` and `project.retired`/`project.restored` events
  before the post's `created_at`, never from the project's state when the outbox reads it. Retire and restore emit
  their events in the same transaction as the flip. So a post written while concluded or retired never goes out, and
  one written after the reopen or restore does, whenever a poll happens to run.
- **Load guards.**
  - 10 instances an hour per member, across a connector's kinds.
  - 3 live link codes per outside user.
  - 30 context posts an hour per outside person per conversation (history excluded: one post).
  - 30-day retention of `connector_messages` and pruning of spent link codes, in the ops tick.
  - Bounded inbound concurrency with a deadline, and a 30 s deadline on each send.
  - Per-channel platform backoff and the display-name cache are the adapter's (step 3).
- **Operating.** `mue connectors` and the Ops "Connectors" section are for admins in their own session. They show each
  connector, whether its adapter runs in this server, what each app is bound to, link and thread counts, the last
  failed send, and every linked account with Unlink. `mue links` and Settings show your own links. People shows each
  member's links to admins.

- **Slack (step 3, `src/connectors/slack/`).** One `SlackAdapter` object in `mue-server` holds all its state (apps,
  sockets, the display-name cache, paused channels); `slack.ts` is pure (event to `InboundMessage`, mrkdwn, the v0
  signature, the manifest, the install state).
  - **HTTP Mode, primary.** Each app's events and `/mue` come to `POST /connectors/slack/events/<app>`, verified with
    that app's signing secret and a 5-minute timestamp window; `url_verification` is answered. An app with no signing
    secret yet (Slack checks the request URL while `apps.manifest.create` runs, before Mue holds the secret it hands
    back) answers an unsigned `url_verification` with its challenge, and nothing else. A body is capped at 1 MB as it
    streams. Events are answered 200 once taken in, else Slack sends them again (deduped); what the core answered is
    carried out after, and a start sent again does not say "On it" twice.
  - **Socket Mode, fallback.** An app whose secret has an `app_token` connects out (`apps.connections.open`), opens a
    new connection before an old one closes, backs off to 30 s, and hands its frames to the same handler.
  - **Apps from manifests.** With `config_token`, an app with no credentials is created (`apps.manifest.create`) and
    one whose manifest changed (its public URL, Socket Mode) is updated (`apps.manifest.update`). The token is
    rotated as Slack requires, the new refresh token stored first. Both run under one database lock that re-reads
    the secrets, so two nodes never create an app twice or spend one refresh token twice. What Slack hands over is
    merged into the app's secret (JSON) by the server itself (`setServerSecret`, no member: `via: slack`). A
    configuration token value set after the config starts the apps still waiting for one. A failure here is the
    configuration token's, never the bot's: an app not created yet waits (`needs_app`, "Slack refused the
    configuration token": a new token value retries it); an app Slack already has goes on posting with its bot token,
    the failed update shown in Ops and tried again (with a new token value, when Slack refused the token).
  - **Install** is one link (Ops, `mue connectors`), signed with the app's client secret and good for an hour. It
    comes back to `GET /connectors/slack/oauth/<app>`. An app installed in one workspace stays there.
  - **Linking** uses the core's `/connectors/slack/link` and its callback for "Sign in with Slack" (OIDC). `/mue link`
    and `/mue unlink` answer privately.
  - **The manifest's scopes:** `app_mentions:read`, `channels:history`, `groups:history`, `chat:write`,
    `reactions:write`, `users:read`, `commands`; the user scope `openid` for sign-in. Its events: `app_mention`,
    `message.channels`, `message.groups`.
  - **Our own posts never come back in:** an event from a bot (`bot_id`, or our bot's user) is dropped before the core
    sees it. A message Slack sends twice (`message` and `app_mention`, or a retry) shares the first copy's outcome.
  - **Load.** At most 4 Slack calls at once per node, each within 10 s; a 429 pauses that (app, channel) for its
    `Retry-After` (`Later`); names come from a `users.info` cache.
  - **Posting.** The adapter registers with the core once its first sync has started every app, and the server does
    not wait for it to listen. An app not created or not installed, or whose bot token Slack refuses (`invalid_auth`,
    `token_revoked`, `token_expired`, on `auth.test` at start or on a post), has its posts recorded as failed with why;
    Ops shows it under the install step with a new install link. An app starting, or retrying after Slack or the
    network failed, holds its posts (`Later`) until its retry. On a post, Slack's answers that no retry changes (the
    channel or thread gone, archived, locked or read-only: `restricted_action_*`, `posting_to_channel_denied`) fail
    that post. Any other answer of Slack's holds that channel's line, waiting 30 s and doubling, and fails the post
    at the fifth try. No answer (the network, an HTTP error page) or Slack saying it is down (`internal_error`,
    `fatal_error`, `service_unavailable`, `request_timeout`) stops the drain.
  - **Setup checklist** (`Adapter.setup`): create, install, Socket Mode (optional), test a link. Ops and
    `mue connectors` show the same.

## Consequences

- Adding a platform means writing one in-process adapter. No platform knowledge is in the core, and nothing to run
  beside the server.
- A connector configured without an adapter shows "no adapter" in Ops. Its outbox does not run, and its link sign-in
  answers `failed`.
- The outbox delivers at least once. A crash between a send and its record can repeat a post, and nothing is lost.
- Concluded and retired instances keep their links (restore brings the thread back). A new outside thread starts a
  new instance.
