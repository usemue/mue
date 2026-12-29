# 0021 · Email routing: one table per domain

Status: accepted (Email P2b, successor to [ADR 0019](0019-email.md)'s addressing)

## Context

ADR 0019 bound one address to a channel with the channel's own `ops.email` key. An installation with about 25 inbound
addresses then had 25 channel files each holding one line. There was no wildcard and no catch-all, and nowhere to see
every address at once. What was wanted is one central place per domain, with exact addresses, wildcard patterns and a
catch-all, each mapped to a channel. Every ADR 0019 invariant stays: the wall, the untrusted fence, the human-only
`send` gate with its revision and 409, `allow_new_recipients`, suppressions, and loop and quarantine handling.

## Decision

**Where.** `ops/email.yaml` keeps the provider setup. The routes live in `ops/email/<domain>.yaml`, named after
`ops/email.yaml`'s `domain`, for mail to `*@<inbound>` (the domain itself when `inbound_subdomain` is `""`, else
`<inbound_subdomain>.<domain>`). Like every `ops/` path, it is an installation admin's to change. Unlike the other
`ops/` files, only admins read it. It names channels, restricted ones included, which `ops.email` kept in files only
those channels' readers saw. Members see the routes to channels they may read through `email.status`. Everything else
said about the table follows its read: its warnings go only to its readers (validate, merge); a refusal names a problem
in it, or in a channel file, only to someone who writes or may read that file, and counts the rest; the explainer names
no route, file or literal length the viewer may not see. A route's `channel` is any channel reference (a path, `#path`,
`/path` or a `ch_` ID), and a channel move rewrites the routes to it and its sub-channels, as it does
`ops/installation.yaml`. Any other file under `ops/email/` is refused: a second domain needs its own SES identity and
MX, which Mue does not set up yet.

```yaml
routes:
  - address: support           # an exact local part
    channel: support/triage
    display_name: Larkspur support
    senders: anyone            # or [acme.example]
  - pattern: "dev*"            # one '*': one or more of [a-z0-9._-]
    channel: dev/inbox
catch_all: ops/mail-intake     # or { channel, display_name, senders }
```

`display_name` and `senders` are per route, because they belong to an address. `send` stays a per-channel grant, with
no admin bypass: routing decides only where inbound mail lands. A channel may receive on many addresses.

**Patterns.** A pattern is a glob on the local part with exactly one `*`. Its literal prefix and suffix use
`[a-z0-9._-]`, never `+` (which carries reply tokens). A lone `*` is not a pattern: that is `catch_all`. The `*` stands
for one or more of `[a-z0-9._-]`. A pattern or the catch-all takes only a local part Mue would send from (the
`EMAIL_LOCAL` shape exact addresses use). Anything else goes unrouted. A pattern no such local part can match (`*-`,
`a..*`, longer than 64 characters) is refused: it would be dead and only make false overlaps.

**Precedence.** The exact address first, then the pattern with the longest literal part (prefix plus suffix), then the
catch-all. Mail to several routed addresses still posts once, to the first in envelope order (ADR 0019).

**Overlaps.** Compile checks the table.
- **Errors** (the configuration is invalid), naming the file and both routes:
  - two exact routes for one address;
  - two patterns of equal literal length that can match one local part, with an example address. Two patterns overlap
    exactly when one prefix starts the other and one suffix ends the other.
- **Warnings** (said by `config-validate` and at merge, never refused): a route that changes nothing. That means every
  address it takes would, without it, land in the same channel with the same name and senders. This covers a pattern
  that a less specific one to the same channel already covers, and a route to the catch-all's channel that covers
  nothing else. A channel's first exact route is never "nothing", because new threads are sent from it.
- **Not a warning:** the plan's "pattern wholly shadowed by a more specific one". It cannot happen, because a longer
  literal always leaves some addresses to the shorter pattern.

**No route.** With a catch-all, unmatched mail goes to its channel. Without one, the mail is recorded as `rejected`
("no route for `<address>`"). It posts nothing, Mue never bounces, and it shows in Ops recent receipts.

**Reserved at the apex.** When mail arrives on the domain itself (`inbound_subdomain: ""`), `admin`, `administrator`,
`hostmaster`, `postmaster` and `webmaster` are never routed: a certificate authority may mail them to prove control of
the domain and every subdomain (CA/B Forum BR 3.2.2.4.4; ACM uses the same five). Mail to one, plus-addressed or not, is
`rejected` with that reason before any route is tried, even when another recipient routes. An exact route for one is
refused at compile; a pattern or the catch-all that would match one simply never takes it. The explainer says
"reserved", and `mue email status` lists the five and two CAA records: issuers restricted to validation methods other
than email (RFC 8657), and `issuemail ";"` so no CA issues S/MIME for an address at the domain (RFC 9495). Which CA
issues is the installation's choice: the concrete `issue` record is in its infrastructure, not in Mue. With a subdomain
nothing is reserved.

**Sending address.** A reply goes from the address the thread was mailed at: the latest `email_messages.address` on the
thread that still routes to its channel. That column has recorded the local part of every mail in and out since
`0047_email.sql`, and with one domain the local part is the address, so there is no migration. A thread with no such
address uses its channel's first exact route (its primary). A channel with only patterns or the catch-all cannot start
an outbound thread: 409 `no_email_address`. Send re-checks that the draft's address still routes to the thread's channel
(409 otherwise), and its display name comes from that route. The reply token stays an HMAC over the thread and the
address. A token or header match is accepted only while the thread is in the channel its address routes to now.

**Limits.** `per_address_minute` (and ADR 0019's read cap, 4× that) counts per concrete address. For a pattern or the
catch-all it also counts per route, with the same limit, so a route cannot be sprayed across endless addresses to dodge
it. Over either, the mail is deferred as in ADR 0019.

**Legacy `ops.email` and pinned revisions.** Threads pin configuration revisions, and `snapshotFor` compiles any stored
revision on demand. So `compile` still reads a revision with no `ops/email/` file the old way: each channel's
`ops.email` is an exact route, and the table is marked `legacy`. New configuration is compiled with `fresh`. That covers
drafts, validate and merge (`validateBundle`) and moves. With `fresh`, a channel's `ops.email` that the draft adds or
changes against the revision it replaces is refused, naming the new file and the move verb; one kept exactly as it was
(by channel ID, so a channel move keeps it) is not. No revision may hold both shapes, so once a table exists every
`ops.email` is refused. So no address is bound in two places, and a revision from before the move keeps compiling
(tested).

**The move.** `mue email move-routes` (`POST /v1/email/routes/move`, installation admins, also a button in Ops → Email)
builds one configuration draft for an admin to review and merge. It cuts each channel's `ops.email` lines out of its
file, leaving the rest as written, and writes the table with each route's display name and senders. Until that draft is
merged, other configuration changes go through (People, attention files, channel edits and moves); only new or changed
bindings wait for the table. Nothing freezes between a deploy and the move, so the move needs no human at deploy time.

**Explaining.** `mue email route <address>` (`GET /v1/email/route`) and Ops → Email's "test an address" box run the
same server code. They say which route matches and why, which routes it beat, and what becomes of the mail. Ops → Email
shows the table per domain, in precedence order. A route to a channel the viewer cannot read is left out of the table,
and the explainer shows it without its pattern or channel.

## Consequences

- No migration. `email.status` returns `domains[].routes` in place of `addresses`.
- `ops.email` stays in the channel schema only so that old revisions compile. A later clean-up can drop it once no
  installation has a revision with it pinned by a live thread.
- One domain until infra sets up a second (an SES identity, MX and receipt rule per domain).
- Rate-limit windows stay per node, in memory, keyed by route position. Reordering the file starts a route's window
  afresh.
