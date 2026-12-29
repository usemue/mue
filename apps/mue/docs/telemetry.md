# Telemetry

Errors, analytics, feature flags and metrics of your own apps.

Apps report errors to Mue through a gate (ADR 0018, [wire formats](telemetry-wire.md)). An admin runs
`mue telemetry project-new web --channel eng/bugs --gate-url https://gate.example.com` (prints the DSN, with the gate
URL's scheme, and writes `telemetry/web.yaml`, the project's policy)
and `mue telemetry gate-new --project web` (prints the gate's environment once; a gate serves only the projects it is
registered for, `--all-projects` for every one; `mue telemetry gates` shows when each was last seen and its last
error). Run the gate with that environment:
`MUE_GATE_UPSTREAM=<mue url> MUE_GATE_ID=tg_… MUE_GATE_SECRET=whsec_… bun src/gate/gate-main.ts` (port
`MUE_GATE_PORT`, default 8787), or deploy `src/gate/worker.ts`. Bundles hold only the DSN
(`https://<public key>@<gate host>/<num>`); official Sentry SDKs work against it unchanged, and `src/sdk/telemetry.ts`
(`@mue/telemetry`: envelopes for errors and feedback, the PostHog wire for analytics) is Mue's own. `MUE_GATE_FORWARD='{"<slug>": "<sentry dsn>"}'`
also forwards the scrubbed events to a real Sentry (never for `residency: ca`).

## Issues

Errors group into issues; a new or
regressed issue opens one untrusted thread in the policy's channel. `mue errors` lists them; `mue errors resolve <id>
--in <sha>` and `mue telemetry release <slug> --version <v> --sha <sha>` (run in the app's checkout) decide regressions by
commit ancestry. Set `MUE_TELEMETRY_DSN` on the server and CLI to report Mue's own errors.

People and agents report what they find themselves (a slow query, an unused index) with `mue errors report --project
<slug> --fingerprint finding:<area>:<key> --title … --body @<file>`, or on the Errors page's Findings tab: an issue like
the others, one per fingerprint. `<area>` is a table, route, file or metric, never who reports; `mue errors list --kind
finding --status open` shows the fingerprints to reuse (ADR 0018 "Findings").

## Source maps

For a minified bundle, upload its source maps before each deploy with `mue telemetry sourcemaps upload <dir> --project
<slug> --release <v>` (ADR 0018 "P3", "P4"), then deploy without the `.map` files; events are symbolicated at ingest. A
bundle served under a prefix (`/static/main.js`) is uploaded from the served directory's parent, so its name carries
the directory, or ships Debug IDs.

## Signing out

When someone signs out of your app, call `reset()` on each `@mue/telemetry` client (`init()`'s and `analytics()`'s), so
nothing sent later is tied to them.

## Analytics, flags and metrics

The same gate takes product analytics, feature flags and metrics (ADR 0018 "P2"). Point unmodified PostHog SDKs at it
(`api_host` = the gate URL, the project's public key as the token), or use `@mue/telemetry`'s `analytics()` (`track`,
`identify`, `reset`, `flag`, `flags`) and `metrics()` (RED per route for Bun/Node backends). `mue analytics
events|dau [--wau]|adoption|funnel|list|series`, `mue flags list|new|set|history|eval` (rollout, variants, targets, conditions, a `--guard`
that proposes a rollback when new errors come from users who have it on: it never changes the flag, a member confirms
with the `mue flags set` it names: `--off`, and `--env <env>:off` for a canary environment override) and `mue metrics routes|db|vitals|series` read them; metric regressions, escalating issues
and guard proposals are issues with one thread each, like errors.

`mue analytics list --project <slug>` shows the raw events behind the counts (by `--event`, `--release`, `--environment`,
`--session`, `--trace`, `--actor <hash>`, `--since`), `mue analytics series <event> [--by release|environment|prop:<key>]` an
event's count over time, `mue metrics series --route|--pool|--vital <name>` one metric over time, and `mue errors list
--release <v> --since 24h` the issues seen in a release or since a time. The Analytics, Metrics and Errors pages show the same.

`mue telemetry key-new <slug> --kind flags_secret` makes the server-only key PostHog's local evaluation needs.
