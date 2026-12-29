// B1/B6/B8 browser driver, bundled for the browser by `Bun.build` and loaded by Chromium through playwright-core
// (`runDriver("browser-sentry" | "browser-mue")` in test/telemetry-mock.ts). The page sets
// `window.DRIVER` (the contract's variables, and the corpus event in corpus mode); the result lands in `window.DRIVER_DONE`.
import * as Sentry from "@sentry/browser";
import { init as initMue } from "../../../../../src/sdk/telemetry.ts";
import { mueScrub } from "../../../../../src/sdk/mue-scrub.ts";
import type { TelemetryEvent } from "../../../../../src/telemetry/event.ts";

interface DriverConfig {
  sdk: "sentry" | "mue";
  dsn: string;
  release: string;
  environment: string;
  trace?: string;
  parent?: string;
  traceHeader?: "sentry-trace" | "traceparent" | "both";
  message: string;
  mode: "error" | "corpus";
  scrub: boolean;
  corpus?: TelemetryEvent & { breadcrumbs: { values: Sentry.Breadcrumb[] } };
  /** B6: after reporting, call this URL with the client's trace headers (the page calling its API). */
  callUrl?: string;
}

const w = window as unknown as { DRIVER: DriverConfig; DRIVER_DONE?: unknown };
const c = w.DRIVER;
const headers: Record<string, string> = {};
if (c.trace && c.parent) {
  const which = c.traceHeader ?? "sentry-trace";
  if (which !== "traceparent") headers["sentry-trace"] = `${c.trace}-${c.parent}-1`;
  if (which !== "sentry-trace") headers["traceparent"] = `00-${c.trace}-${c.parent}-01`;
}

async function sentry(): Promise<Record<string, unknown>> {
  Sentry.init({ dsn: c.dsn, release: c.release, environment: c.environment, defaultIntegrations: false, ...(c.scrub ? mueScrub() : {}) });
  await Sentry.continueTrace({ sentryTrace: headers["sentry-trace"], baggage: undefined }, async () => {
    if (c.mode === "corpus") {
      const { breadcrumbs, event_id: _, ...event } = c.corpus!;
      for (const b of breadcrumbs.values) Sentry.addBreadcrumb(b);
      Sentry.captureEvent(event as Sentry.Event);
    } else {
      try {
        throw new Error(c.message);
      } catch (e) {
        Sentry.captureException(e);
      }
    }
  });
  return { ok: await Sentry.flush(10_000), sdk: "sentry.javascript.browser" };
}

async function mue(): Promise<Record<string, unknown>> {
  // Corpus mode hands the SDK the whole corpus event through beforeSend (it runs before the client's scrubber).
  const corpus = c.mode === "corpus" ? (({ event_id: _, ...e }) => e)(c.corpus!) : null;
  const client = initMue({
    dsn: c.dsn, release: c.release, environment: c.environment, scrub: c.scrub, autoCapture: false,
    ...(corpus ? { beforeSend: (ev: TelemetryEvent) => ({ ...corpus, event_id: ev.event_id, release: ev.release, environment: ev.environment }) as TelemetryEvent } : {}),
  });
  client.continueTrace((n) => headers[n]);
  try {
    throw new Error(c.message);
  } catch (e) {
    client.captureException(e);
  }
  const flushed = await client.flush(10_000);
  const called = c.callUrl ? await fetch(c.callUrl, { method: "POST", headers: client.traceHeaders() }).then((r) => r.json()) : undefined;
  return { ok: flushed, sdk: "mue.telemetry", ...(called ? { called } : {}) };
}

(c.sdk === "sentry" ? sentry() : mue()).then(
  (r) => (w.DRIVER_DONE = r),
  (e) => (w.DRIVER_DONE = { ok: false, error: String(e) }),
);
