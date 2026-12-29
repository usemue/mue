// Provenance: an admitted analytics event (either wire, normalised and scrubbed as Mue stores it) as PostHog capture
// events for the dual-forward (plan P2 A5, S2). The target shapes are the `/batch/` body the MIT-licensed SDKs send
// (posthog-node ≤ 5 `sendBatch`, posthog-js `addSentAtToCaptureBody`: `{api_key, batch: [{event, distinct_id,
// properties, timestamp, uuid}]}`), the capture v1 event of @posthog/core 1.72.0 (`capture-v1/transform`
// `buildV1Event`: `session_id` / `window_id` top level, `options` from their legacy properties) and the `$lib` /
// `$feature/<key>` / `$session_id` / `$process_person_profile` property conventions of posthog-js 1.458.1. Written for
// Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was consulted (A12). Web APIs only.
import { EVENT_OPTION_PROPERTIES, type AnalyticsEvent } from "./analytics.ts";
import { MAX_ANALYTICS_EVENTS } from "./posthog.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * One admitted event as the dual-forward sends it: the stored event (already scrubbed), which carries its user as the
 * pseudonymous `distinct_hash`, and the hash of posthog-js's `$anon_distinct_id` (the same HMAC, so an `$identify`
 * still merges the anonymous person's events upstream). No raw id is ever forwarded (S2/S3, Fable P2-3).
 */
export interface ForwardEvent { event: AnalyticsEvent; anon_hash: string | null }

export interface PosthogEvent { event: string; distinct_id: string; properties: Record<string, unknown>; timestamp: string; uuid: string }

/**
 * One event in PostHog's v0 shape. Its flags go back as `$feature/<key>` and `$active_feature_flags`, its session as
 * `$session_id` (the props' own win). Its `distinct_id` is the stored `distinct_hash`; an event without one goes as its own
 * uuid with `$process_person_profile: false` (PostHog needs an id; that makes no person).
 */
export function posthogEvent(f: ForwardEvent): PosthogEvent {
  const e = f.event;
  const properties: Record<string, unknown> = { ...e.props };
  if (e.session_id !== null && properties["$session_id"] === undefined) properties["$session_id"] = e.session_id;
  if (f.anon_hash !== null) properties["$anon_distinct_id"] = f.anon_hash;
  const active: string[] = [];
  for (const [k, v] of Object.entries(e.flags)) {
    properties[`$feature/${k}`] = v;
    if (v !== false) active.push(k);
  }
  if (active.length) properties["$active_feature_flags"] = active;
  if (!e.distinct_hash) properties["$process_person_profile"] = false;
  return { event: e.event, distinct_id: e.distinct_hash || e.uuid, properties, timestamp: new Date(e.occurred_at).toISOString(), uuid: e.uuid };
}

/** A capture v0 `/batch/` body (the v0 paths' forward). */
export function posthogV0Batch(events: ForwardEvent[], apiKey: string, sentAt?: string): string {
  return JSON.stringify({ api_key: apiKey, batch: events.map((f) => posthogEvent(f)), ...(sentAt ? { sent_at: sentAt } : {}) });
}

/** A capture v1 body: each event as @posthog/core's `buildV1Event` makes it from the v0 shape. */
export function posthogV1Batch(events: ForwardEvent[], createdAt?: string, historicalMigration = false): string {
  const batch = events.map((f) => {
    const { properties, ...rest } = posthogEvent(f);
    const top: Record<string, string> = {};
    for (const [prop, field] of [["$session_id", "session_id"], ["$window_id", "window_id"]] as const) {
      if (!(prop in properties)) continue;
      if (typeof properties[prop] === "string") top[field] = properties[prop];
      delete properties[prop];
    }
    const options: Record<string, unknown> = {};
    for (const [o, prop] of Object.entries(EVENT_OPTION_PROPERTIES)) {
      if (!(prop in properties)) continue;
      options[o] = properties[prop];
      delete properties[prop];
    }
    return { ...rest, ...top, options, properties };
  });
  return JSON.stringify({ ...(createdAt ? { created_at: createdAt } : {}), ...(historicalMigration ? { historical_migration: true } : {}), batch });
}

/** A client's `sent_at` / `created_at` as an ISO time, or undefined: never its text. */
export function isoTime(v: string | undefined): string | undefined {
  const t = v === undefined ? NaN : Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
}

/**
 * Whether a JSON value is a v0 batch PostHog would take: a non-empty `api_key`, 1–1000 events each with a non-empty
 * `event` and `distinct_id`, an object `properties`, and when present a parsable `timestamp` and a UUID `uuid`.
 */
export function validV0Batch(json: unknown): boolean {
  if (!isObj(json) || typeof json["api_key"] !== "string" || !json["api_key"] || !Array.isArray(json["batch"])) return false;
  const list = json["batch"] as unknown[];
  if (!list.length || list.length > MAX_ANALYTICS_EVENTS) return false;
  return list.every((e) => isObj(e)
    && typeof e["event"] === "string" && e["event"].length > 0
    && typeof e["distinct_id"] === "string" && e["distinct_id"].length > 0
    && isObj(e["properties"])
    && (e["timestamp"] === undefined || (typeof e["timestamp"] === "string" && Number.isFinite(Date.parse(e["timestamp"]))))
    && (e["uuid"] === undefined || (typeof e["uuid"] === "string" && UUID.test(e["uuid"]))));
}
