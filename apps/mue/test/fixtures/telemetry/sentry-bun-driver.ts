// The official @sentry/bun SDK reporting the seeded-secret corpus to a DSN, with or without `mueScrub` (B8's
// "unconfigured" vs "configured with mueScrub" JS server client). A subprocess so the SDK's global setup never touches
// the test runner. Usage: bun sentry-bun-driver.ts <dsn> <scrub|none>
import * as Sentry from "@sentry/bun";
import { mueScrub } from "../../../src/sdk/mue-scrub.ts";
import corpus from "./scrub-corpus.json";

const [dsn, mode] = process.argv.slice(2);
Sentry.init({ dsn: dsn!, release: "corpus@1", environment: "test", defaultIntegrations: false, ...(mode === "scrub" ? mueScrub() : {}) });
const { breadcrumbs, ...event } = structuredClone(corpus.event) as typeof corpus.event & Record<string, unknown>;
// The JS SDK keeps breadcrumbs on the scope (an array), not on the event: add them the SDK's way.
for (const b of breadcrumbs.values) Sentry.addBreadcrumb(b as Sentry.Breadcrumb);
Sentry.captureEvent(event as Parameters<typeof Sentry.captureEvent>[0]);
await Sentry.flush(5000);
await Sentry.close(1000);
