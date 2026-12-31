// Provenance: `@mue/telemetry`, arm A: Sentry envelopes (one `event` item each, SDK drops as a `client_report` item) to
// `/api/<num>/envelope/` with `X-Sentry-Auth`, and the `429` / `Retry-After` / `X-Sentry-Rate-Limits` back-pressure, as
// the MIT-licensed sentry-javascript and sentry-python send and honour them, and as docs/telemetry-wire.md states them
// in our words. S6 feedback is a `feedback` item: an event of `type: "feedback"` whose `contexts.feedback` is
// `{message, name, contact_email, url, source, associated_event_id}`, the shape @sentry/core 10.78.0 `captureFeedback`
// sends (MIT). The PostHog-wire analytics/flags (`./analytics.ts`) and the backend `metrics()` helper (`./metrics.ts`) are
// re-exported here. Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was consulted
// (A12). Web APIs only: one source for browsers, Bun and the CLI.
import { formatDsn, jsonPayload, serializeEnvelope, type Dsn, type EnvelopeItem } from "../telemetry/envelope.ts";
import type { TelemetryEvent } from "../telemetry/event.ts";
import { clientReport, createClient, envelopeUrl, parseRateLimits, retryAfter, type Client, type Drop, type Options, type Wire } from "./core.ts";
import { pageUrl } from "./url.ts";

export type { Client, Hint, Options, Timeouts, Trace, Transport } from "./core.ts";
export { parseRateLimits } from "./core.ts";
export { analytics, type Analytics, type AnalyticsOptions, type FlagValue, type KeyValueStorage } from "./analytics.ts";
export { metrics, routeTemplate, type Metrics, type MetricsOptions, type MetricsTimers } from "./metrics.ts";

const SDK = { name: "mue.telemetry", version: "1" };

/** S6: what the user wrote, and the error it is about (`eventId`, e.g. `lastEventId()`). */
export interface FeedbackInput {
  message: string;
  eventId?: string;
  name?: string;
  email?: string;
  /** The page it was given on (default: `location.href` where there is one). */
  url?: string;
  tags?: Record<string, string>;
}

export interface TelemetryClient extends Client {
  /** The id of the last `captureException` / `captureMessage`, sent or not. */
  lastEventId(): string | undefined;
  /** Called with each error (an exception, or a message at `error` / `fatal`) about to be sent, scrubbed. Returns an unsubscribe. */
  onErrorCaptured(cb: (eventId: string, event: TelemetryEvent) => void): () => void;
  /** Sends a `feedback` envelope item (scrubbed like every payload, the email included: S3, client scrubbing first, so the gate's `contact_hash` is null for it); returns the feedback's own event id. Headless: no UI. */
  captureFeedback(feedback: FeedbackInput): string;
}

function envelope(dsn: Dsn, events: TelemetryEvent[], drops: Drop[]): Uint8Array {
  const items: EnvelopeItem[] = events.map((e) => ({ header: { type: (e as { type?: string }).type === "feedback" ? "feedback" : "event" }, payload: jsonPayload(e) }));
  if (drops.length) items.push(clientReport(drops));
  const first = events[0];
  const header: Record<string, unknown> = { sent_at: new Date().toISOString(), dsn: formatDsn(dsn), sdk: SDK };
  if (first) {
    header["event_id"] = first.event_id;
    header["trace"] = { trace_id: first.contexts?.trace?.trace_id, public_key: dsn.publicKey, release: first.release, environment: first.environment };
  }
  return serializeEnvelope({ header, items });
}

const wire: Wire = {
  sdk: SDK,
  batch: 1,
  request(dsn, events, drops) {
    return {
      url: envelopeUrl(dsn),
      init: {
        method: "POST",
        headers: { "Content-Type": "application/x-sentry-envelope", "X-Sentry-Auth": `Sentry sentry_version=7, sentry_key=${dsn.publicKey}, sentry_client=${SDK.name}/${SDK.version}` },
        body: envelope(dsn, events, drops) as Uint8Array<ArrayBuffer>,
      },
    };
  },
  limits(res) {
    // The per-category header wins, on a 200 as on a 429; a bare 429 limits everything for `Retry-After`.
    const h = res.headers.get("x-sentry-rate-limits");
    if (h) return parseRateLimits(h);
    return res.status === 429 ? { "": retryAfter(res.headers.get("retry-after")) } : {};
  },
};

export function init(options: Options): TelemetryClient {
  const c = createClient(options, wire);
  const location = (globalThis as { location?: { href?: string } }).location;
  return Object.assign(c, {
    captureFeedback(f: FeedbackInput): string {
      const ev = c._base({ ...(f.tags ? { tags: f.tags } : {}) }, "info");
      delete ev.breadcrumbs;
      const page = f.url ?? location?.href;
      const url = page === undefined ? undefined : pageUrl(page);
      // Built loosely: absent fields are undefined here and vanish in JSON.
      const feedback = { message: f.message, name: f.name, contact_email: f.email, url, source: "api", associated_event_id: f.eventId };
      let event: TelemetryEvent = Object.assign(ev, { type: "feedback", contexts: { ...ev.contexts, feedback } });
      if (c._scrub) {
        event = c._scrub.event(event);
        // The linked id is random hex, kept as it is (a digit run in one can look like a card to the scrubber).
        if (f.eventId !== undefined) event.contexts!["feedback"]!["associated_event_id"] = f.eventId;
      }
      return c._send(event, "feedback");
    },
  });
}
