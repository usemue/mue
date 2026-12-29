# Telemetry wire formats (as Mue implements them)

Our own words for what `src/telemetry/`, `src/gate/` and `src/sdk/` read and write. Sources (A12, clean room): the
MIT-licensed SDKs (`sentry-javascript`, `sentry-python`, `sentry-java`, `sentry-go`, the `sentry` Rust crate), the
`sentry-data-schemas` and `sentry-conventions` repositories, GlitchTip (MIT), the W3C Trace Context and Baggage
recommendations, and the Standard Webhooks specification.
Nobody writing this code read Sentry's server, Relay, `sentry-docs`/develop-docs, `sentry-cli` or Bugsink source.

## DSN

`<scheme>://<public key>@<gate host>[/<prefix>]/<project number>`. The project number is an integer (sentry-python
parses it as one). A `key:secret@` form is accepted; the secret is ignored and never required. A bundle holds only the
public key and the gate's host: the Mue URL and every secret live in the gate's environment. Mue prints DSNs from the
project's stored gate URL (`--gate-url <scheme://host[:port]>` on `project-new` or `key-new`; `--gate-host <host>` is
`https://`, or `http://` for a loopback host), so a plain-HTTP Bun gate gets an `http://` DSN.

## Envelopes

`POST /api/<num>/envelope/` with `Content-Type: application/x-sentry-envelope` (or `text/plain`, which browsers send to
avoid a CORS preflight), optionally `Content-Encoding: gzip | deflate | br | zstd`.

Authentication: the public key from `X-Sentry-Auth: Sentry sentry_key=<key>, sentry_version=7, …`, the
`?sentry_key=` query parameter, or the envelope header's `dsn`. Every one present must name the same key; the DSN's
project number must match the path.

Framing (`envelope.ts`):

```
<envelope header: one line of JSON>\n
<item header: one line of JSON, with "type" and optionally "length">\n
<payload>\n
… more items …
```

- With `length`, the payload is exactly that many **bytes** (it may contain newlines); the newline after it is optional.
- Without `length`, the payload runs to the next `\n` or the end of the body.
- `\r` is never stripped from a payload (a CRLF body keeps its `\r`); header lines are JSON and tolerate it.
- Trailing blank lines end the envelope. At most 1000 items.
- When we serialise (dual-forward, `@mue/telemetry`), every item header carries `length` in bytes.

Item types we take in P1: `event` (an error) and `client_report` (`{discarded_events: [{reason, category,
quantity}]}`, SDK-side drops, never rate-limited). `transaction` items are skipped; a trace's context reaches us
through the error events' `contexts.trace`. `session`, `sessions`, `check_in`, `attachment`, `log`, `span`, replay and
profile items, and any unknown type, are skipped and counted (`skipped_item`), never rejected. P2 takes `feedback` and
`user_report` items too (§ P2: feedback items).

Answers: `200 {"id": "<event id>"}`. Back-pressure is `429` with `Retry-After: <seconds>` and
`X-Sentry-Rate-Limits: <seconds>:<categories ;-separated>:<scope>:<reason>` (several quotas comma-separated, an empty
category list meaning all). We name categories as the SDKs do: `error` (never `event`), `transaction`, `session`,
`attachment`, … The header may also ride on a `200` to slow an SDK down before it is refused. Limits: an event item
over 256 KB, or an envelope over 1 MB (after decompression), is `413`. An encoding the runtime cannot decompress is
`415`, counted as `unsupported_encoding`: the gate asks `DecompressionStream` at runtime (Bun has brotli and zstd;
local workerd under wrangler 4.166 has brotli but not zstd).

`POST /tunnel` takes the same envelope from a first-party tunnel: the project and key come from line 1's `dsn`, whose
host must be the gate's.

For dual-forwarding, `eventsToEnvelope` (`envelope.ts`) wraps the normalised, scrubbed events in an envelope (one
`event` item each); its fields keep the `sentry-data-schemas` types: 32-hex `event_id`, numeric `timestamp` in
seconds, `level` in `fatal | error | warning | info | debug`, string `release` and `environment`,
`exception.values[].stacktrace.frames[]` objects.

## Removed in P4

P1's lite JSON (`POST /v1/e`, `@mue/telemetry-lite`) and P2's `@mue/telemetry` JSON (`POST /v1/a`, `POST /v1/f`) are
gone: each path answers `404 not_found`, counted like any unknown path. Their senders lost to the Sentry envelope and
the PostHog wire (the P1 and P2 verdicts). `@mue/telemetry` sends errors and feedback as envelopes, analytics as
PostHog capture v1, and asks `/flags?v=2`, so one route serves it and the third-party SDKs alike. Analytics past the
per-minute budget are refused and counted (`retry_after.analytics`), no longer sampled: the `sample` directive, the
`sampled` drop are gone, and the stored `sample_rate` is unused (its column goes in a later migration).

## Normalisation (`normalize.ts`)

Every event becomes a `TelemetryEvent` (`event.ts`): the Sentry event fields we keep, coerced and bounded. `message`
may come as a string, `{formatted}`/`{message}` or `logentry`; `exception` and `breadcrumbs` as `{values: […]}` or a
bare list; `tags` as an object or a list of pairs; `timestamp` as seconds, milliseconds or an ISO date. Unknown fields
are dropped. A missing or malformed event ID is replaced. `release` is always present (possibly null) and
`environment` defaults to `production` (S4). Limits: 250 frames (the innermost kept), 10 chained exceptions, 100
breadcrumbs (the newest), 50 tags, 16 KB strings, nesting depth 6, 100 list items, 200 keys.

## Grouping v1 (`fingerprint.ts`)

The group is SHA-256 over `v1` and the grouping components, as 32 hex characters, computed the same way at the gate
(its per-fingerprint bucket) and in Mue (the issue key):

1. a client `fingerprint`, each entry a component, `{{ default }}` expanding to the default components;
2. else the primary (last) exception's type plus its frames: in-app frames when any is marked in-app (else every frame
   not marked out of app), each as `module` or normalised file name + normalised function, **no line numbers**;
   normalised file names drop scheme, host, query, fragment, machine-specific prefixes up to `src/`, `lib/`, `app/`,
   `dist/`, `build/`, `assets/` or `static/`, and content hashes in bundle names (`main.3f9a2c1b.js` → `main.<hash>.js`):
   8 or more letters and digits, one of each at least. Only a file with a URL's host (`https://cdn.example/…`, not a
   server path, `app:///…`, `file://…`, `webpack://…` or a source map's name) also has one with no digit, or with a `-` or
   `_`, taken out (`main.cqkjcepy.js`, `main.B2_x-9Qa.js`), unless it reads as a word (`user-findById.js`). So a server
   bundle with such hashes and no maps can split an issue between builds, and an app served unbundled to a browser can
   have an ordinary name masked (`api-parseIDs.js`);
3. when every such frame sits in a hashed bundle with no `debug_id` (minified, nothing to resolve it to until P3's
   symbolication), the frames are skipped: type + normalised value;
4. else the normalised message. Normalised text replaces UUIDs, ISO timestamps, hex, quoted strings and numbers.

`grouping_version = 1` is stored on each issue for a later migration.

## Grouping v2 (P3, `fingerprint.ts`)

The same components as v1, with two changes: only the **innermost 5** in-app frames that are not minified count (so
callers past them do not split a throw site, and a frame left minified by a partial symbolication is skipped on its
own), and a frame symbolicated at ingest counts with its original file and function (it is no longer minified). The
hash input starts with `v2`. Mue computes v1 over the raw frames too and an event whose v1 hash names an existing v1
issue keeps joining it; new issues are v2 (a project's policy may pin `grouping: {version: 1}`). The gate sends both
hints over the raw frames: `fingerprint_hint` (v2) and `fingerprint_hint_v1`.

## Source maps (P3)

**Upload before you deploy:** an event that arrives before its map stays minified (`sym_status = no_map`, counted) and
groups by type + value; the next event after the upload is symbolicated. **Then deploy without the `.map` files:** a
runtime that finds a map beside the bundle (Bun) applies it itself, and Mue receives original paths with minified
names, no context, and opens a second issue for the bug.

`mue telemetry sourcemaps upload <dir> --project <slug> --release <version>` walks `<dir>` for `*.js`, `*.mjs` and
`*.cjs` with a map (`//# sourceMappingURL=<relative path>` at the end, else `<file>.map`) and uploads each pair as one
request to `POST /v1/telemetry/projects/<slug>/sourcemaps` (Mue's authenticated API, never the gate), with
`content-type: application/json` and `content-encoding: gzip`:

```json
{"project": "web", "release": "web@1.4.0", "name": "assets/index-CHENAvC-.js",
 "debug_id": "8eb12ee1-c531-2695-6475-6e2164756e21", "min_sha256": "<64 hex>", "map": "<the map file's text>"}
```

- `name` is the minified file's path relative to `<dir>`: `^[A-Za-z0-9._~/@+-]{1,300}$`, no `..`, `.` or empty segment,
  not absolute. It is lookup text, never a path.
- `debug_id` is the file's `//# debugId=` (Bun writes 32 hex, rolldown a dashed UUID; either case), else the map's
  `debugId`, else a UUID from the SHA-256 of the minified file. A map whose `debugId` differs is `debug_id_mismatch`.
- The map: version 3, `mappings` a string, at most 5000 `sources` and 200,000 `names`; index maps (`sections`) are
  refused. `sources` and `sourcesContent` are display text only.

| Refusal | Status | When |
|---|---|---|
| `too_large` | 413 | over 8 MB gzipped, or over 16 MB inflated, or its parse estimate is over half the 96 MB map cache (named in the title) |
| `bad_map` | 422 | not gzip, not JSON, not a v3 map, past the counts above |
| `bad_name`, `bad_debug_id` | 422 | the name or the ID is not one |
| `debug_id_mismatch` | 422 | the map's `debugId` is not the file's |
| `debug_id_conflict` | 409 | the ID is stored for the project with other bytes (the first upload wins; the same bytes answer `same`, and the stored map takes this upload's release and name) |
| `release_cap` | 422 | past 200 artifacts or 100 MB of maps per (project, release) (`sourcemaps.max_artifacts`, `max_release_bytes`) |
| `storage_cap` | 422 | past 2 GB of maps stored for the project, all releases (`sourcemaps.max_total_bytes`): delete old releases' maps |
| `rate_limited` | 429 | past 600 uploads per (project, minute) on one node; `retry_after: 60` |

Every refusal is counted in `ingest_drops` (category `sourcemap`, source `mue`). `mue telemetry sourcemaps list` shows
the artifacts, bytes per release, last use, and the last 24 h's `symbolicate` and `sourcemap` counts; `sourcemaps
delete --release <v>` deletes a release's maps. Maps neither used nor re-uploaded (a `same` answer counts) are deleted
after `sourcemaps.retention_days` (90).

**Resolving a frame** (Mue-side, at ingest; the gate never symbolicates): by the Debug ID the event's
`debug_meta.images[]` (`type: "sourcemap"`, `code_file`, `debug_id`) names for the frame's file, as `@sentry/core` sends
when the page sets `_debugIds` or `_sentryDebugIds`; else by the frame's URL path against the uploaded names. Only the
event's own project's maps are looked up. **The one name rule** (P4): only a frame whose file is an `http`, `https`,
`file` or `app` URL, or a bare path, is matched (`chrome-extension:`, `webpack:` and other schemes never are). Its path
is taken without origin, query or fragment, and an uploaded name matches when its segments equal the path's trailing
segments; a name with no directory (`main.js`, `chunk-ab12cd.js`, hashed or not) matches only a file served at the
site's root, where the whole path is that name. The longest matching name wins; within it, the row of the event's
release, else the only row stored under that name, else `no_map`. So a bundle served under a prefix (Bun's default
entries and chunks behind `/static/`) needs the upload run from the served directory's parent, so the names carry the
directory, or Debug IDs at runtime. A frame a map resolves to no source, or to a negative or impossible line, is `bad_source`
(counted apart from `no_map`). Symbolicated frames carry the original file, line, column and enclosing
function, and source context (5 lines before and after, 300 characters a line) for the innermost 10 in-app frames, all
scrubbed with the project's rules; they are never forwarded (dual-forwarding happens at the gate, before).

## Scrubbing (`scrub.ts`)

One module, run by `@mue/telemetry` before sending, plugged into third-party SDKs as
`mueScrub` (`beforeSend`/`beforeBreadcrumb`, Python `before_send`/`before_breadcrumb`), and always by the gate.

- Keys, matched as whole words of the key (`userPassword`, `X-API-KEY`, `session_id`): password, passwd, pwd, secret,
  token, api_key, apikey, auth, authorization, credentials, private_key, bearer, cookie(s), session, sid, jwt, csrf,
  xsrf, set_cookie, access_token, refresh_token, client_secret, signature; plus a project's `scrub.keys`. Values become
  `[Filtered]`.
- Values, anywhere in a string (object keys included): PEM private keys, JWTs, AWS access key IDs, GitHub tokens, Slack tokens, `whsec_`
  secrets, flags secrets (`fs_`), paired phones' tokens (`mvd_`), `Bearer`/`Basic`/`Token`/`Claim`/`Host` credentials,
  query-string parameters whose name is a denied key, Mue's 43-character tokens, Luhn-valid card numbers → `[Filtered]`; e-mail addresses → `[email]`; plus a project's
  `scrub.patterns`.
- `request.cookies` and the `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-Sentry-Auth`,
  `X-Api-Key`, CSRF and signature headers are removed. IP addresses (`user.ip_address`, `REMOTE_ADDR`,
  `X-Forwarded-For` and kin) are cut to their /24 (IPv4) or /48 (IPv6), after any port and RFC 7239 quoting come off
  (`203.0.113.77:51234`, `[2001:db8::1]:443`, `for="…"`).

Page URLs (`request.url`, a feedback's `url`, an inline script's frames): `@mue/telemetry` takes the parameters `code`,
`t` and any whose name is a denied key (`access_token`, `id_token`) out of the query and the hash before anything else
sees the URL, `beforeSend` and `scrub: false` included. Third-party SDKs do not: with them, `code` and `t` reach the
gate, which filters only the denied keys.

Mue stores what the gate sends and does not scrub again; it only removes any user `id`, `username` or `email` a gate
left in (see `user_hash`).

## Trace propagation (`trace.ts`)

- `traceparent: 00-<trace id 32 hex>-<parent span 16 hex>-<flags>`; version `ff` and all-zero IDs are invalid;
  version `00` has exactly four fields.
- `sentry-trace: <trace id>-<span id>[-<0|1>]`.
- `baggage`: W3C list members `k=v`, values percent-decoded, properties after `;` ignored, at most 64 members; the
  `sentry-` members are the dynamic sampling context (`sentry-trace_id`, `sentry-public_key`, `sentry-release`,
  `sentry-environment`, `sentry-sampled`, …).
- Incoming: `traceparent` wins when both it and `sentry-trace` are valid. Outgoing: all three headers, so either kind
  of SDK downstream continues the trace. The CLI exports `TRACEPARENT`, `SENTRY_TRACE` and `SENTRY_BAGGAGE` to child
  processes.

## P2 at the gate: analytics, flags, metrics, feedback

Every route below is served by the same `fetch` handler (`src/gate/gate.ts`, the P2 routes in
`src/gate/analytics-routes.ts`) on Bun and Workers. An unknown path is `404 not_found`, counted once against project 0
(category `other`). A project key has a **kind** in the gate config: `public` (absent in a P1 config) or
`flags_secret`. A `flags_secret` is refused on every capture route (`/api/<n>/envelope/`, `/tunnel`, the
PostHog capture paths, `/v1/m`) with `401 bad_key`, counted; it may ask `/flags`, and it alone
reads the local-evaluation definitions. CORS for the key's allowed origins is on every route, preflight included,
except the definitions route (server-side only: no `Access-Control-Allow-Origin`, so no page can read it).

### The PostHog wire

Third-party PostHog SDKs and `@mue/telemetry`'s `analytics()` (capture v1, `/flags?v=2`) all speak it.

- **Capture v0** `POST /e/`, `/i/v0/e/`, `/batch/`, `/capture/` (each with or without its trailing slash). The body is
  one event, a list, or `{api_key, batch, sent_at?}`, as JSON, raw gzip (magic `1f 8b`, no `Content-Encoding`: what
  posthog-js sends), a `data=<base64 | JSON>` form, or a bare base64 body (the beacon); another `Content-Encoding` is
  undone under the same caps. The key is the body's `api_key`/`token`, else the first event's `properties.token`, else
  `?token=`. posthog-js's `?ip=1` lets the connection's address stand for a user with no `distinct_id`, hashed as
  `ip:<address>` and never kept.
- **Capture v1** `POST /i/v1/analytics/events` (posthog-node 6): `Authorization: Bearer <key>` (and `?token=`, which must
  agree), checked before the body is read; `Content-Encoding: gzip | deflate` or none. Answered `{"results": {"<uuid>":
  {"result": "ok" | "drop"}}}`.
- **`POST /flags/`** (`?v=2` from posthog-js, `?v=4` from posthog-node; any `v`): `{token | api_key, distinct_id,
  person_properties?, flag_keys? | flag_keys_to_evaluate?, disable_flags?}` in any v0 encoding. Answered at the edge from
  the config's flags (`flagsV2Response`: per flag `{key, enabled, variant, reason, metadata: {version, payload?}}`,
  `errorsWhileComputingFlags: false`); never a request to Mue. Definitions ride the gate config (30 s, ETag): with the
  config stale and Mue unreachable the last definitions keep answering (fail-static); a gate that never had a config
  answers `200 {"flags": {}, "errorsWhileComputingFlags": true}`, so PostHog SDKs keep their defaults.
- **`GET /array/<token>/config`** → `remoteConfig(token)`: flags on, every remote product off (no recordings, surveys,
  heatmaps, site apps), so posthog-js starts quietly. `GET /array/<token>/config.js` (asked only with
  `opt_in_site_apps`) sets `window._POSTHOG_REMOTE_CONFIG[token] = {config, siteApps: []}`.
- **Local-evaluation definitions** `GET /flags/definitions` (posthog-node 5–6) and `GET
  /api/feature_flag/local_evaluation` (4.x), with or without a trailing slash: `Authorization: Bearer <flags_secret>`
  only (a public key is `401 bad_key`); `?token=`, when given, must name a key of the same project. Answered
  `posthogDefinitionsBody` for the secret's environment, with an `ETag` (`If-None-Match` → `304`).

**Back-pressure answers to PostHog SDKs.** A capture refused by Mue's `retry_after.analytics` (the project's or the
key's) or the key's analytics bucket is **always answered 200**, never 429 or 5xx:

- posthog-node's v0 sender and posthog-python retry `408`/`429`/`5xx` (posthog-node 3 times, 3 s apart) and would
  replay events the gate has already counted; posthog-node's v1 sender retries `429`/`5xx` and per-event `retry`;
- posthog-js never retries a `4xx` but also never backs off on one, and it stops sending events for 60 s when a `200`
  body says `quota_limited: ["events"]`.

So v0 answers `{"status": 1, "quota_limited": ["events"]}` with `Retry-After`, and v1 answers `drop` for each refused
event (never `retry`) and, beside its `results`, the same `quota_limited: ["events"]` and `Retry-After`: posthog-js stops for 60 s,
`@mue/telemetry` until `Retry-After` ends, and @posthog/core's v1 sender reads only `results`. Every refused event is
counted once at the gate; no SDK resends it. While it backs off, `@mue/telemetry` throws away what is tracked or queued,
and says how many in a `client_report` (`analytics`, `ratelimit_backoff`: `mue telemetry drops`), sent by `flush()`, which
then resolves false, or by its timer once the back-off ends. A `$feature_flag_called` and an `$identify` are tracked once
per client, so it keeps those and sends them when the back-off ends; when the gate refuses one, or its request fails, the
next `flag()` or `identify()` tracks a new one. Body problems stay 4xx: `413 too_many_events` (past 1000 events),
`413 too_large`, `415 unsupported_encoding`, `400 malformed`, `401`, `403 bad_origin`. Each is counted, on every
path, every time it is answered: a sender that sends a refused body again is counted again (an over-count, never a hole
in the ledger). P3 step 0 probed the senders (`scripts/telemetry-v0-probe.ts`): a raw sender and posthog-python (8.x
sends on v1) never send a refused batch again, and posthog-node 6's v1 lane reports it undelivered; posthog-js sends a
refused `> 1 MB` body again unchanged (without CORS headers on that `413` it sees a network failure), refused and
counted each time, and its client-side rate limit (a burst of 100 events) keeps it under 1000 events a request; only
@posthog/core's old v0 sender (posthog-node ≤ 5) halves a refused batch and sends it again, whose halves are then
counted where they land as well. `@mue/telemetry` never sends more than 1000 events a request.

### Shared

- **`POST /v1/m`** (public key in `Authorization: Bearer <key>` or `?key=`, which must agree): `{release?, environment?, rows: [{minute, kind: route | pool | db | vital,
  name, flag?, count, errors, sum, max, hist: [24 counts]}]}` (`parseMetricsBatch`). Route names and the split flag are
  templated (numeric, UUID and long hex path segments → `:id`, whoever named the route) and scrubbed with the
  project's scrubber (each whole row, release included): an id in a path is a leak. `flag` is kept only as `<split>=<variant>` of the project's
  `metrics.split_by_flag`, a flag the project defines (`<split>=true` / `=false` for a boolean one): any other value
  folds into the unflagged row, counted `trimmed`. A body costs one token of the key's analytics bucket per 10 rows read
  (`metricTokens`). Mue keeps at most 200 names per project, minute and kind, across bodies and gates: a new name past
  that is stored as `other` (counted `trimmed`). One body is one item (its drop unit); a body whose rows all fail is
  counted `malformed`. Answered `{accepted: <rows>, trimmed}`, or `429` + `Retry-After`.
- **Feedback items.** An envelope's `feedback` item (@sentry/core `captureFeedback`: `contexts.feedback {message, name,
  contact_email, url, source, associated_event_id}`) and the legacy `user_report` item (`{event_id, name, email,
  comments}`) become `IngestFeedback` (`wire: feedback | user_report`). The contact is hashed before
  the gate scrubs (`contact_hash`, see "Identifiers before scrubbing"; the email itself never kept). `@mue/telemetry`
  scrubs first (S3), so its email arrives as `[email]` and its feedback has no `contact_hash` (null: no contact, never
  one hash for every reporter); a contact is hashed only from an SDK that does not scrub it. Message, name, url and tags
  are scrubbed. A feedback item takes a token of the key's error bucket and obeys `retry_after.feedback`, which Mue
  answers for a key whose items this minute (errors and feedback, the same counter its gate bucket mirrors) pass
  `gate_limits.key` × 2 across gates.
- **Flags on error events.** The gate's word on the project's own flags, never the client's: an entry of the event's
  `contexts.flags` naming a flag the project defines is removed, and an event from a user with an id gets `contexts.flags =
  {values: [{flag, result}]}`, the project's flags evaluated at the edge for `user.id` (cached per config), flags that
  are on first, then the event's own entries for other flags (another provider's), at most 50 in all. The client's
  entries are read as Mue reads them (`cleanFlags`: the array of `{flag, result}` or a `{flag: value}` object), and
  those naming a defined flag are removed whatever the shape, with or without a user. The stamping id is the event's
  `user.id`, so it must be the id the app's flags SDK evaluates with (PostHog's `distinct_id`, `@mue/telemetry`'s
  `identify`); an error without `user.id` carries no value for any defined flag. Such an event is sent
  `flags_stamped: true` (stored as `error_events.flags_stamped`); the canary guard counts only stamped events, from at
  least 3 distinct users (`GUARD_MIN_USERS`). A client cannot set a flag value on an event; it can choose the user
  (the bucket is the public `sha1("<key>.<id>")`), so the guard only proposes a rollback (a message naming
  `mue flags set <key> --project <slug>` with `--off` for a canary base and `--env <env>:off` for a canary override)
  and never changes the flag. This is the shape the MIT @sentry/core 10.78.0 feature-flags code writes
  (`utils/featureFlags.js`: `_INTERNAL_copyFlagsFromScopeToEvent` sets `event.contexts.flags = {values: [...buffer]}`,
  `_INTERNAL_insertToFlagBuffer` pushes `{flag: name, result: value}`); Sentry records booleans only, the gate writes a
  multivariate flag's variant string, which Mue's ingest reads too.
- **Identifiers before scrubbing.** Every user and contact hash (an analytics `distinct_hash`, an error `user_hash`, a
  feedback `contact_hash`) is HMAC-SHA-256 under the project's `user_salt` of one key (`userKey`): `id:<id>`,
  `email:<email trimmed, lower-cased>` or `ip:<address>`, the value's first 200 characters, so one user hashes alike in
  errors, analytics and feedback. A placeholder a client's scrubber left (`[email]`, `[Filtered]`) is no one: no hash.
  posthog-js's `properties.distinct_id` / `$anon_distinct_id` and the public key (`properties.token`) are taken out of
  the stored props; the dual-forward sends the ids scrubbed. The ids are cut bare, as hashed; every other string a
  wire carries is scrubbed before it is cut to its limit (`safeText`: cut to twice the limit, the rules, cut to the
  limit; a token the twice-the-limit cut split, which the rules never saw whole, is dropped whatever its shape, so are
  the digits of a card written with spaces or dashes when digits go on past that cut, and the text is `[Filtered]`
  when nothing but that, or whitespace and it, was left). The rules at a cut are the
  built-in ones plus the project's own `scrub.patterns`: the gate and Mue's ingest each parse an item inside its
  project's scope (`withCutRules`), the flags the gate stamps and the columns Mue cuts again (issue type, session, SDK, flags) included. So no built-in or project secret straddling a
  cut at the gate or at Mue leaves its prefix (a client's SDK cuts with the built-in rules only: it does not know the
  project's patterns), with one limit: when a `scrub.patterns` entry matches text holding whitespace
  (`Account \d{4} \d{4}`) and the twice-the-limit cut splits a match, only its last word is dropped, and the words
  before it are kept if redactions earlier in the text shrank it enough for them to fit the limit. A token the
  rules saw whole keeps its plain cut (a long `@scope/pkg@1.2.3` release, URL or path). A project's `scrub.keys` are
  judged later, on the whole item, as before.
- **Defined flags keep their values.** An analytics event's flag the project defines, with a value it can have (a
  boolean or one of its variants), is kept as it is (`new-auth-flow: variant-b`); any other flag entry is scrubbed
  like the rest of the event, its key judged against the deny words.
- **Buckets and directives.** Analytics events (exposures included: `$feature_flag_called` and `flag()` are ordinary
  analytics events, never limited apart) take a token from the key's analytics bucket (`gate_limits.analytics`, default
  6000/min per key per process); a `/v1/m` body takes one per 10 rows it read (`IngestMetrics.units`, signed, so Mue
  counts what the gate charged, rows it trimmed included) on the key's minute counter at Mue (past it:
  `retry_after.metric` for that key). Mue keeps at most 200 metric names per (project, minute, kind) and 20 releases
  per (project, minute) in `metrics_minute`; the rest are stored under `other`, counted `trimmed`. Mue's `retry_after.<category>` and
  `keys.<key>.retry_after.<category>` apply per category (`error`, `analytics`, `feedback`, `metric`). Past
  `analytics.events_per_minute` across gates Mue answers the project's `retry_after.analytics` for the rest of the
  minute, and every event a gate refuses for it is counted (`directive`, category analytics): refused, never sampled
  (P4).

### Edge limits (each counted)

| Thing | Cap | Past it |
|---|---|---|
| Analytics events per request (v0 batch, v1) | 1000 | `413 too_many_events`, every event counted |
| One analytics event's JSON | 32 KB | dropped, `too_large` |
| Request / decompressed body | 1 MB / 4 MB | `413 too_large` |
| `event` name, `distinct_id` | 200 characters | cut (`trimmed`); the id before hashing |
| props | 200 keys, depth 4, 8 KB strings, 32 KB total | cut (`trimmed`) |
| `$active_feature_flags` / `$feature/*` / SDK `flags` / `contexts.flags` | 50 entries, keys 200 characters | rest dropped (`trimmed`) |
| `/flags` `person_properties` | 50 keys, values 1 KB | ignored (`trimmed`, category analytics) |
| Flags evaluated per request | the project's first 200 | — |
| Feedback message / name / email / url / tags | 4 KB / 200 / 200 / 2 KB / 20 | cut (`trimmed`) |
| `/v1/m` route names per body | 200 per kind | folded into `other` (`trimmed`) |
| Metric values | count, ms ≤ 1e7; `hist` exactly 24 | clamped / row dropped (`trimmed`) |

`trimmed` counts properties, tags or rows cut from a kept item: it is not an event, and reconciling (sent − forwarded
to Mue = Σ drop rows) leaves it out.

### PostHog dual-forward (A5, S2)

`MUE_GATE_FORWARD` keeps P1's `{"<slug>": "<Sentry DSN>"}` and adds `{"<slug>": {"sentry"?: "<DSN>", "posthog"?:
{"host": "https://…", "key": "<upstream project key>"}}}`. Off by default; never for `residency: ca` or `forward:
blocked` (counted `forward_blocked`, category analytics); flags, feedback and metrics are never forwarded.

- The taken events, scrubbed (properties, `$set`, `$set_once`, `distinct_id`; `$ip` cut to its network;
  `properties.token` removed), re-serialised as JSON to `<host><the path they came in on>`: v0 as `{api_key: <upstream
  key>, batch, sent_at?}`, v1 as `{created_at, historical_migration?, batch}` with `Authorization: Bearer <upstream
  key>`.
- `onForward` (tests, B16) sees the exact bytes posted. Failures count `forward_failed`, more than 8 in flight
  `forward_backlog`.

## Gate protocol (`protocol.ts`, `sign.ts`)

The gate talks to Mue's private routes, signed with Standard Webhooks: `webhook-id`, `webhook-timestamp` (seconds,
±5 minutes), `webhook-signature: v1,<base64 HMAC-SHA256 of "{id}.{timestamp}.{body}">`, keyed by the gate's
`whsec_` secret, plus `mue-gate-id: tg_…` naming the gate and `mue-gate-version` (its build, shown to operators).
Mue refuses anything unsigned or signed by a revoked gate (`401`). These routes are public, so Mue refuses cheaply
first: the signing headers present, a numeric timestamp within the window, `Content-Length` at most 1 MB and a
registered gate (from memory, reloaded every 30 s and at once on `gate-new` / `gate-revoke` on that node), all before
the body is read. There is no per-address lockout (it refused good gates sharing an address with a failing client).
While Mue cannot read its gates it answers `503 unavailable` with `Retry-After: 1`, never `401 unknown_gate`. Only a
request whose signature verified writes the gate's `last_error` (`mue telemetry gates`); a refused signature, or a
`413` before it, records nothing.

A gate is registered for **its projects** (`mue telemetry gate-new --project <slug>…`, or `--all-projects` as an
explicit choice). It is told about and may write to those only: a leaked gate secret reaches them, not the
installation.

- `GET /v1/telemetry/gate/config` (body signed as empty): the gate's live projects with their non-revoked keys,
  allowed origins, gate limits, scrub rules, residency, forward policy and `user_salt`, plus a `version` (also the
  `ETag`). The gate keeps it 30 s (`If-None-Match` → `304`).
- `POST /v1/telemetry/ingest`: `{events: [{project, key, wire, fingerprint_hint, fingerprint_hint_v1?, user_hash?,
  event}], drops: [{project, category, reason, source, count, hint?, hint_v1?}], analytics?: [{project, key, wire, event}], feedback?: [{project, key, wire,
  feedback}], metrics?: [{project, key, rows}]}`, at most 100 events, 1000 analytics, 100 feedback, 100 metric bodies
  and 1 MB, drops included. Every kind rides the same byte-bounded queue and batches; a lost item is counted
  (`upstream_backlog`, `upstream_failed`) in its own category (`error`, `analytics`, `feedback`, `metric`). Mue checks each event's `key` is a
  live key of its project (else `bad_key`) and that the project is in the gate's scope (else `unknown_project`), and
  normalises every event again (no NUL, no lone surrogate reaches Postgres: one bad event never fails the batch).
  `webhook-id` deduplicates a retried batch for 24 h: the same ID gets the stored answer. The answer: `{accepted,
  stored, counted, dropped, directives}`, where `directives[<project number>]` is `{retry_after: {<category>:
  seconds}, keys: {<public key>: {retry_after: {<category>: seconds}}}, fingerprints:
  {<hash>: seconds}}`.
  An error drop row for one group (`directive` from `fingerprints`, `fingerprint_limited`) carries `hint` and `hint_v1`,
  the group's `fingerprint_hint` and `fingerprint_hint_v1` (at most 100 such rows a report, the rest without): Mue adds
  its count to that issue's events (the v1 issue when `hint_v1` names one, else the v2 hint's), so the issue's count,
  and a flag guard reading it, sees every event past the store cap. A hint that is no issue's fingerprint is counted as
  Mue's own drop, `unmatched_hint`. A store-cap `fingerprints` directive names a v1 issue by its events' v1 hint; a gate
  drops an event when either of its hashes is named.
  `keys` refuses one key (past its `gate_limits.key` × 2 a minute across gates); the project-wide `retry_after` is the
  ceiling of every live key at that rate, so a leaked key never silences its siblings. Every gate caches directives and applies them, which makes
  Mue's caps global across gates and Worker isolates.
- **`user_hash`**: the gate pseudonymises the event's user **before** scrubbing (the scrubber blanks emails and
  truncates IPs): HMAC-SHA-256 (hex) under the project's `user_salt` of `id:<user.id>`, else `email:<user.email>`,
  else `ip:<address>` (the connection's address when the SDK sent `{{auto}}`: the socket peer, or when that peer is a
  proxy on the gate's machine, its last `X-Forwarded-For` hop). A value the client's own scrubber already replaced
  (`[Filtered]`, `[email]`) is skipped and the next field counts the user.
  Mue keeps only this hash: after hashing, the gate removes the user's `id`, `username` and `email` (scrubbing or not),
  and Mue removes them again before storing. Client-side scrubbers (the SDKs, `mueScrub`, the Python port) keep them,
  or the gate would have nothing to hash.
- **Drop rows are never named by a client.** `category` is one of the SDK data categories (`default`, `error`,
  `transaction`, `replay`, `security`, `attachment`, `session`, `internal`, `profile`, `profile_chunk`, `monitor`,
  `feedback`, `metric_bucket`, `span`, `log_item`, `log_byte`), `reason` one of the SDK discard reasons
  (`queue_overflow`, `ratelimit_backoff`, `network_error`, `sample_rate`, `before_send`, `event_processor`,
  `send_error`, `buffer_overflow`, `backpressure`, `internal_sdk_error`, `insufficient_data`) for `client_report`, or
  the gate's own reasons for `gate`; anything else is `other`. A gate holds at most 500 rows between reports (the rest
  fold into one `overflow` row for project 0, which Mue counts as unknown) and sends them first in a batch, inside the
  1 MB; Mue applies the same names and cap. A client-reported quantity is clamped to 1e6 at the gate and a row's
  `count` to 1e9 at Mue, never refused, so the real drops merged into a row survive.
- **Retries.** A network failure, a timeout (10 s on every request to Mue and to a dual-forward upstream), a `409` or a
  `5xx` is retried once with the same `webhook-id`, after the answer's `Retry-After` when it has one (at most 5 s);
  if that fails too, the batch's events are counted `upstream_failed`. A batch is never split and posted again in
  parts: at most 2 posts per batch, whatever Mue answers. The queue
  waiting for Mue is capped by bytes (32 MB on Bun, 16 MB on a Worker; past it `upstream_backlog`), dual-forwards in
  flight at 8 (past it `forward_backlog`). A config fetch or ingest that fails prints one `mue-gate:` line on stderr
  a minute per kind (a `401` after revocation, a timeout).
