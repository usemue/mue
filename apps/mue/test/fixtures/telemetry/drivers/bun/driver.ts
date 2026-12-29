// B1/B5/B8 driver: the official @sentry/bun (MIT, 10.78.0 in package.json) in its own process. Contract in
// test/telemetry-mock.ts. `MODE=loop` is B5's crash loop: RATE events a minute for SECONDS, one fingerprint with 1% noise
// across 5 others (every 100th event, round robin), and prints how many it asked the SDK to send.
import * as Sentry from "@sentry/bun";
import { readFileSync } from "node:fs";
import { mueScrub } from "../../../../../src/sdk/mue-scrub.ts";

const env = process.env;
Sentry.init({
  dsn: env["DSN"]!, release: env["RELEASE"]!, environment: env["ENVIRONMENT"]!, defaultIntegrations: false, sendClientReports: true,
  ...(env["SCRUB"] === "1" ? mueScrub() : {}),
});
// continueTrace takes `sentry-trace` (and baggage) only: handed `traceparent` alone, the SDK starts its own trace.
const trace = env["TRACE_ID"] && env["PARENT_SPAN_ID"] && env["TRACE_HEADER"] !== "traceparent" ? `${env["TRACE_ID"]}-${env["PARENT_SPAN_ID"]}-1` : undefined;
const out: Record<string, unknown> = { ok: true, sdk: "sentry.javascript.bun" };

await Sentry.continueTrace({ sentryTrace: trace, baggage: undefined }, async () => {
  if (env["MODE"] === "corpus") {
    const corpus = JSON.parse(readFileSync(env["CORPUS"]!, "utf8")) as { event: Record<string, unknown> & { breadcrumbs: { values: Sentry.Breadcrumb[] } } };
    const { breadcrumbs, event_id: _, ...event } = corpus.event;
    // The JS SDK keeps breadcrumbs on the scope, not on the event: add them the SDK's way.
    for (const b of breadcrumbs.values) Sentry.addBreadcrumb(b);
    Sentry.captureEvent(event as Sentry.Event);
  } else if (env["MODE"] === "loop") {
    const rate = Number(env["RATE"] ?? 10_000);
    const total = Math.round((rate * Number(env["SECONDS"] ?? 600)) / 60);
    const start = performance.now();
    const noise: Record<string, number> = {};
    // Every capture after an await: the first one would otherwise carry the synchronous callers' frames and group apart.
    await Bun.sleep(0);
    for (let i = 0; i < total; i++) {
      const due = start + (i * 60_000) / rate;
      const wait = due - performance.now();
      if (wait > 1) await Bun.sleep(wait);
      if (i % 100 === 99) {
        const kind = `Noise${((i - 99) / 100) % 5}Error`;
        noise[kind] = (noise[kind] ?? 0) + 1;
        const e = new Error(`noise ${kind}`);
        e.name = kind;
        Sentry.captureException(e);
      } else Sentry.captureException(new TypeError("crash loop: cannot read properties of undefined"));
    }
    Object.assign(out, { sent: total, noise });
  } else {
    try {
      throw new Error(env["MESSAGE"] ?? "mue driver known error");
    } catch (e) {
      Sentry.captureException(e);
    }
  }
});
await Sentry.flush(10_000);
await Sentry.close(2_000);
console.log(JSON.stringify(out));
