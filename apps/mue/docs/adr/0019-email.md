# 0019 · Email in and out (SES)

Status: accepted (prototype P1 of the `email` series)

## Context

Mue should take mail and send it: a support address bound to a channel, replies drafted by people and agents, sent by a
person. Mail is the least trusted input Mue reads: anyone can send it, forge its headers and display names, hide text in
its HTML, and try to close the fences Mue wraps outside text in. Sending is outward-facing and cannot be taken back.
Twelve lines were settled on 2026-12-09 (E1–E12 in the plan); this ADR records what was built.

## Decision

**Shape (E1, E2).** A sibling module, not a chat connector: `src/server/email.ts` (pipeline, drafts, gate, events),
`src/server/email-send.ts` (the wall: the only caller of the transport), `src/server/email-ses.ts` (the SES adapter), and
`src/domain/email.ts` (pure: projection, loop guard, verdict policy, reply token, addresses). It reuses the intake
primitives of webhooks (an untrusted root, delivery-ID dedupe, `fenceUntrusted`), ADR 0011 files, server secrets and the
sweeper's tick, and nothing of ADR 0016's lead binding or outbox. SES in `ca-central-1` both ways: a receipt rule stores
the raw mail under `email-in/` in the uploads bucket and notifies an SNS topic; `SendRawEmail` with a configuration set
sends, and its delivery, bounce, complaint and reject events come back on a second topic. Both topics post to
`POST /email/ses`. Credentials: the instance role (the same IMDSv2 cache `files.ts` uses), or static keys from a secret.
The pipeline sees only `InboundEmail`, `ProviderEvent` and `EmailTransport`, so another provider is another adapter.
No SMTP listener (E3) and no system mail (E11) in v1.

**Configuration (E8).** (Addresses moved to one routing table per domain, with patterns and a catch-all, in
[ADR 0021](0021-email-routing.md); what follows is P1's per-channel key, which old revisions still hold.) `ops/email.yaml` (admins): `domain`, `inbound_subdomain` (default `in`; `""`
routes mail on the apex domain itself, for a domain with no MX of its own), `region`, `bucket`,
`prefix`, the two topic ARNs, `configuration_set`, optional `secret`, `limits` (per address a minute, per sender an
hour, `max_bytes` ≤ 25 MB). A channel's `ops.email: { address, display_name, senders }` binds one local part to it:
`<address>@in.<domain>`. It is an installation-admin key (a channel admin's draft that sets it is refused), never
inherited, unique, and has no `+` (which carries reply tokens). A mail to several channels' addresses at once is posted
to the first one in the envelope's order only (one thread per mail; no fan-out in v1). Mail is sent from that same
address; MX exists only for the inbound domain (`in.<domain>` by default, the domain itself when `inbound_subdomain: ""`).

**Inbound is untrusted contact text (E4).** Every delivery is verified (SNS signature version 2, the certificate fetched
only from `https://sns.<region>.amazonaws.com/…pem` and cached, a configured topic), deduplicated on the provider message
ID (`email_inbound`, unique), checked before parsing (the object's size against the cap, then the bytes; the parser's
nesting and header size bounded; its 10 s time limit cannot preempt postal-mime, which runs on the event loop, so the
25 MB cap is what bounds a parse), classified (RFC 3834: `Auto-Submitted`, `Precedence`, `List-*`, auto-reply
headers, reports and a null return path are `loop`: no thread, no wake, no notification), and judged on SES's verdicts
(virus not PASS, spam FAIL, DMARC FAIL with `p=reject|quarantine`, or the installation's own domain without DMARC pass
are `quarantined`; Mue never bounces). The virus and spam verdicts come with the notification, so that junk is
quarantined first, before the per-address checks, unread and taking no slot (FR), its receipt naming the return path
(FT); a spam-FAIL DSN or auto-reply is so `quarantined spam`, not `loop`. DMARC needs the parsed From. A quarantined mail's bytes are copied (S3 CopyObject) to `email-quarantine/` and
kept 30 days, like its facts. The per-address limit (a minute) is checked before any download: a mail over it is
`deferred`, neither recorded nor counted; it stays staged and the sweep retries it from what was read the first time
once the window has room, never downloading it while it waits (an in-memory "not before" per provider ID, at most
10,000: past that the oldest entry goes, left to the sweep's listing, never all of them). Mail read for an address counts
too: past 4× the per-address limit in a minute (`over N mails read a minute for X`), more mail to it is deferred the
same way, so mail that never posts (loops, the sender list) is bounded per address as well. Unauthenticated junk SES
does not mark as spam shares the address's read window with real mail, and new arrivals beat deferred retries to it. One still over either
after 6 hours is quarantined, bytes kept, so S3's one-day expiry of `email-in/` never drops mail Mue has not
seen. A mail over the per-sender limit (an hour) is quarantined `over N mails an hour from X`, bytes kept, and takes no
per-address slot (a slot is taken only once both checks pass), so one sender's flood never starves others. A mail whose
ingest fails three times on this node for a reason that is its own (Postgres refused a value, SQLSTATE class 22 or 23,
or Mue its content) is quarantined `ingest failed: …`, bytes kept, rather than retried forever; a blip (a restart, a
deadlock, S3, the pool) is retried and never counted, and gives back the per-sender and per-address slots it took (the
read it cost still counts), so retries never fill a sender's hour. A posted mail's message is `author_kind contact`, `author_id null`,
`via email`, `trust untrusted`; the correspondent lives on `email_messages`, never as a member. Its body is one
projection: a header block and the text (the plain part; the HTML, cut at 256 KB, through a small tag scanner that drops
hidden elements, scripts and tracking pixels and says where a link really goes, and does O(1) stack work per tag, stopping
with a note past 512 open elements; both when they disagree), quoted history
folded, zero-width, bidi, control and tag characters (but the England, Scotland and Wales flags'; any other tag run
loses its tags), interlinear annotation, musical and shorthand formatting and the unassigned default-ignorables around
the tags (U+E0080–E00FF, U+E01F0–E0FFF) removed, U+2028 and U+2029 made line ends, clipped to 32 KB, then fenced. The raw `.eml` and at most 20
attachments are files on that message (the rest listed by name), each named as the projection names it, the same
characters removed (FN: `mue thread` and the web print file names outside the fence), stored for nobody (`files.uploader_id` may now be
null, so a lead's wake never counts them as a trusted member's) and served as downloads (ADR 0011). Mail on a trusted
thread makes it untrusted, one way (`thread.tainted`).

**Threading (E6).** Mail Mue sends reads as a person's: it has no `Reply-To` (an answer goes to the `From` address,
which is the channel's own address) and an opaque `Message-ID` (`<uuid@<domain>>`, never a thread or draft ID). Inbound,
a signed `<address>+<token>@in.<domain>` recipient first, for answers to mail sent before this (2026-12, when outbound
mail still carried that `Reply-To`): the token is the thread ID, a key ID and
an HMAC-SHA256 tag (8 bytes) over the thread **and** the address, keyed by HKDF of the installation key (`derivedKey`,
info `mue-email-reply-v1`), compared in constant time. Then `In-Reply-To`/`References` looked up in `email_messages`
within the same address only (Message-IDs stored as received, control characters removed, compared case-insensitively
through an index on `lower()`; outbound `In-Reply-To`/`References` quote them exactly), which is how answers to mail
sent now come back. Else a new root. A thread is
reached only while it is in that address's channel. A match (a valid token or a quoted Message-ID) from someone the thread never mailed with attaches and
is flagged "not on this thread" (`not_participant` on the receipt and on `email_messages`); it never adds them to the
recipients: a flagged sender is not a correspondent, never a draft's default To, and mailing them needs
`allow_new_recipients`, until a person has mailed them on purpose.

**The wall and the send gate (E5).** Outbound mail is a row of `email_outbound` (`draft → send_requested → approved →
sending → sent | failed | discarded`), every change a compare-and-set. Anyone who may reply on the thread drafts and asks
(`request-send`, a Needs me item for whoever may send). A run's draft text is scrubbed of the secrets its claim was given
(`scrubForClaim`, as its posts are; a recipient holding such a secret is refused, 422), and a draft an untrusted run
wrote or changed says so ("drafted by an untrusted
run") on its card, in `mue email` lines and in Needs me. Sending needs a person (`kind: human`) in their own session (never
a claim, lead session, chat connector, untrusted actor or the system) holding the channel's new `send` grant (default:
nobody; a restricted channel caps it to admins like every grant; no admin bypass), checked in the transaction that
approves. Approval names the revision the sender read (`mue email show <draft>`, then `mue email send <draft> --revision
N`; the web's Send names the revision on the card the person read, and on a 409 reads that draft again and says it
changed): without it 422, changed since 409. A draft's subject and body hold nothing a reader would not see: controls
(C0 but tab and newline, DEL, C1), bidi embeddings, overrides and isolates, and hidden characters, tag characters,
interlinear annotation (U+FFF9–FFFB) and musical formatting (U+1D173–1D17A) included, are refused (422 `bad_body`,
naming the code point), and so are the names of the files a draft attaches (422 `bad_files`, FO); joiners, variation
selectors (ideographic ones too) and the implicit bidi marks that plain text and emoji need stay (Fable P2-14), as do the
three RGI subdivision flags (England, Scotland, Wales: U+1F3F4, `gbeng`/`gbsct`/`gbwls` in tag letters, U+E007F). Any
other tag run is refused at its first tag, other subdivision flags included: ten chained CLDR-shaped flags carry 70
hidden letters, an instruction channel per message (Fable P4-2, revising P3-9's 2–7 tag shape); in the projection they
degrade to a bare 🏴. A body's CRLF, U+2028 and U+2029 become `\n`; in a subject they are refused
(`bad_subject`). It refuses
suppressed recipients with why and asks again (`allow_new_recipients`) when the mail adds anyone the thread never mailed
with, then fixes the headers the transport composes from (`From` and the opaque `Message-ID`; no `Reply-To`, E6) and the trust the
`external` record carries: the thread's at that moment, untrusted when an untrusted run wrote the draft (its author is
the approver; an untrusted record is fenced like the mail it answers). The drain (`email-send.ts`, in the sweeper's tick and right after a send) reads only those rows, the files
they name, suppressions and the thread's channel; it never reads `messages` and its only statement there inserts the
`external` record of a sent mail ("Emailed to …"). `approved → sending` commits before `SendRawEmail` and
`sending → sent` after, so two drains never send one mail twice; `sent` and the provider ID are written alone first,
so a failing `external` record never leaves a mail that went in `sending` (a false "not sent"). Only what certainly sent nothing retries with backoff (an
explicit throttle or 429, a failure before the request was written); a 4xx refusal fails; anything ambiguous (a 5xx, a
connection broken or timed out after the request, a 200 without a MessageId) fails as unknown, like a row stuck in
`sending` for 10 minutes, and is never re-sent (SES has no idempotency key). Each failed row tells its thread once (a
system event and `email.failed`, written outside the wall, the remote's words cut to one short line), with no retry
action. The composer writes
every header (addresses are validated dot-atoms, so nothing can be injected) and no `Auto-Submitted` (a person sent it).
`test/email-wall.test.ts` pins this statically.

**Bounces and suppressions (E10).** Configuration-set events are recorded once (`email_events`, by SNS message ID) and
linked to their draft; a permanent bounce or a complaint suppresses the address (`email_suppressions`, kept until an
admin removes it from their own session, which is an event), and the thread gets a system event. Non-posted receipts
are pruned after 30 days; S3 staging objects are deleted once their receipt commits, and the sweep deletes any left
behind or ingests one whose notification never came (verdicts from the headers SES wrote at the top). The sweep reads
recipients from the mail's own headers, so one it cannot bind (Bcc, a list, an alias, a forwarder) is quarantined
"notification lost, recipient unknown", and one too large to read "too large", bytes kept: the sweep never deletes what
it cannot bind (FS). The email tick runs
under the sweeper's lock, so it is bounded: every AWS call has a 15 s timeout, the sweep stops taking objects after half
of the tick's 60 s budget, and each step (sweep, prune, stuck rows, drain, failure notices) runs on its own, so a failing
one (S3 down) never keeps the drain from running.

**Infrastructure (E9).** The installation's own infrastructure creates the SES identity, configuration set, receipt rule
set, topics and IAM, and the DNS records the domain needs (or they are made by hand at the domain's DNS host). Mue
itself writes no DNS. SES production access is requested from AWS by hand. The topics have fixed names
(`mue-email-inbound`, `mue-email-events`), so `ops/email.yaml` is merged before they are created: SNS asks once, when it
creates a subscription, and Mue confirms only topics it is configured for. `mue email status` (and Ops → Email) shows
each topic's confirmation, the last notification recorded, and how many mails wait staged.

**Interfaces (E7).** `mue email draft|edit|show|request-send|send|discard|list|status|suppressions|unsuppress` and the web's
composer, draft cards, badges, Needs me row and Ops email section reach the same routes (`test/web-parity.test.ts`).

## Amendment: P2a, the thread's timeline (2026-12-16)

This follows the second round of a design proposal, with no UI change. What it adds, beyond the P1 decisions above
(every one of which stands):

**Email in the timeline.** The thread page weaves inbound mail (an untrusted envelope card), drafts (where they were
started, "internal only"), sent mail (its `external` record at its send time) and follow-up rows among the posts, in
time order; All · Email only hides every member and agent post and says how many. A dock reply never emails: Reply by
email opens the composer, which picks To, Cc and Bcc from the contact book.

**Follow-up on send.** A draft carries a proposed follow-up (`email_outbound.follow_up`: `1d`, `3d`, `1w` or a moment,
and `follow_up_reply_ends`; a relative one or a moment alike must fall after now and within 366 days, or the draft,
edit, send or wait is a 422 `bad_follow_up`); the send may change it, and fixes its date (`follow_up_at`, `follow_up_by` the sender,
`follow_up_state pending`). The drain is unchanged: it only marks the mail `sent` and writes its `external` record.
After that commits, a step outside the wall (`startFollowUps`, run after each drain and by the email tick) moves the
thread to `waiting` through Mue's own system wait (a `wait` question with the deadline and no default exit; its action
names the draft), never a new thread state and never a field on `messages`. The thread waits when it is ready, or held
by the sender's own person claim (that claim ends; they take it again when it is back); anyone else's claim (an
agent's run, another person) keeps it claimed, and a thread waiting on something else, blocked or done keeps its state.
The follow-up is recorded either way and still comes due. Mail from a correspondent (never a sender flagged
`not_participant`) ends each follow-up that "a reply ends" (`replied`) and readies a thread waiting on one; with "a
reply ends it" unticked, the reply wakes the thread and the date stays. At the date the deadline sweep readies the
thread and the email tick marks the follow-up `due`: a Follow-up due card in the sender's Needs me, with Chase by
email (a nudge draft to the same recipients with a new 3-day follow-up, still sent through the gate, refused with a
409 `suppressed` when every recipient is suppressed; the old one is `chased`), Wait (a new date; the thread waits again) and Clear (`cleared`; a thread waiting on it is ready). A person in
their own session who may reply on the thread acts on a follow-up.

**Reject.** A new compare-and-set `send_requested → draft` (`POST /v1/email/drafts/:id/reject`, `mue email reject`),
open only to a person who could have sent it, at the revision they read; their reason is posted on the thread. There
is no `rejected` state.

**Reopen on mail.** Mail matched to a settled thread (token or headers, while it is in the address's channel) reopens
it to ready (`reopenForMail`: `reopen`'s own rules, the system its actor, reason `email`) and posts a trusted "Reopened
by email" event that names no sender. When `reopen` would refuse (started successors or dependents, a router channel),
the mail still posts, the thread stays settled and the event says why. Either way the lineage's owner (a person) gets
a card in Needs me (`email_inbound.notice_to`), with the mail's fenced text, until they dismiss it. Mail from a sender
flagged `not_participant` never reopens a thread, as it never ends a follow-up (anyone holding the Reply-To token can
send it): it posts, the thread stays settled, the event says the sender is not on the thread, and no owner gets a card.
Loop and quarantined mail are never posted, so they never reopen anything.

**The contact book.** Rolodex, [ADR 0024](0024-rolodex.md), which replaces what this section said about its fields and
who writes in it. What stays: `email_contacts`, one per installation, holds an address (normalised, unique), a name and how
it was added (`hand`, or `thread` when mail added it: a posted mail's sender, a sent mail's recipients). The book never
weakens the wall: a contact is never a member or an author, the send gate's new-recipient check still reads only the
thread's own mail, so picking a contact a thread never mailed still needs `allow_new_recipients`, and a suppressed contact
is refused like any suppressed address.

**Needs me, channel rows, Ops.** Needs me's Email section holds Send email (Approve & send at the revision shown, with
the yes ticked; Reject…; Open draft), Follow-up due and Reopened by email; a thread waiting on a follow-up is not
there, and "Waiting on email" says when the next one is due. Channel rows carry email chips (unsent drafts, the
follow-up, reopened by mail). Ops → Email adds the queues (deferred inbound mail, outbound by state), recent
receipts with their reasons, and on each route of the routing table (ADR 0021) how many of its channel's threads have
mail and the latest few. CLI: `mue contacts` (ADR 0024), `mue email send --follow-up`, `mue email
follow-up chase|wait|clear`, `mue email reject`, `mue email dismiss` (`test/web-parity.test.ts`).

Migration `0048_email_timeline.sql`: the follow-up and `discarded_by` columns on `email_outbound`, the reopen and
notice columns on `email_inbound`, and `email_contacts`.

## Consequences

- One migration (`0047_email.sql`): five tables, `external` among message kinds, a nullable file uploader, and a partial
  index on subscription-confirmed events.
- Rate limits, ingest failure counts and the drain's "one at a time" are per node (in memory, like webhooks): Mue runs
  one server node.
- The receipt rule takes all of `in.<domain>`; mail to an address no channel holds is recorded as `rejected` and posts
  nothing.
- Quarantined mail keeps its facts and its bytes for 30 days; v1 has no release verb yet (the bytes are there for one).
- Out of scope (v2): an SMTP listener, other providers, agent send under limits, system mail, DMARC/TLS reports,
  unsubscribe and bulk mail, linking a verified sender to a member.
