// Provenance: S6 user feedback in one shape, from the MIT-licensed SDKs' wire items: the `feedback` envelope item (an
// event whose `contexts.feedback` is `{message, name, contact_email, url, source, associated_event_id}`, as
// @sentry/core 10.78.0 `captureFeedback` builds it, with event-level `tags`, `release`, `environment`, `timestamp`)
// and the legacy `user_report` item (`{event_id, name, email, comments}`, sentry-python / sentry-javascript). Caps are
// plan P2's edge limits. Written for Mue; no FSL (Sentry server,
// Relay, sentry-cli) or PolyForm (Bugsink) source was consulted (A12). Web APIs only.
import { distinctHash, occurredAt, userKey } from "./analytics.ts";
import { HEX32, safeText } from "./normalize.ts";
import { scrubItem, type Scrubber } from "./scrub.ts";

export interface FeedbackDraft { event_id: string | null; message: string; name: string | null; email: string | null; url: string | null; tags: Record<string, string>; release: string | null; environment: string | null; occurred_at: number }
export interface Feedback { id?: string; event_id: string | null; message: string; name: string | null; contact_hash: string | null; url: string | null; tags: Record<string, string>; release: string | null; environment: string | null; occurred_at: number }

export const FEEDBACK_LIMITS = { message: 4 * 1024, name: 200, email: 200, url: 2 * 1024, tags: 20, tagKey: 64, tagValue: 200 } as const;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Cut to `max` and count the cut. */
function field(v: unknown, max: number, t: { n: number }): string | null {
  if (typeof v !== "string") return null;
  const s = safeText(v, max).trim();
  if (v.length > max) t.n++;
  return s || null;
}

const eventId = (v: unknown): string | null => {
  const s = typeof v === "string" ? v.toLowerCase().replace(/-/g, "") : "";
  return HEX32.test(s) ? s : null;
};

function tagsOf(v: unknown, t: { n: number }): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObj(v)) return out;
  let n = 0;
  for (const [k, x] of Object.entries(v)) {
    const val = typeof x === "string" ? x : typeof x === "number" || typeof x === "boolean" ? String(x) : null;
    if (n >= FEEDBACK_LIMITS.tags || !k || val === null) {
      t.n++;
      continue;
    }
    if (k.length > FEEDBACK_LIMITS.tagKey || val.length > FEEDBACK_LIMITS.tagValue) t.n++;
    out[safeText(k, FEEDBACK_LIMITS.tagKey)] = safeText(val, FEEDBACK_LIMITS.tagValue);
    n++;
  }
  return out;
}

function draft(f: { event_id: unknown; message: unknown; name: unknown; email: unknown; url: unknown; tags: unknown; release: unknown; environment: unknown; timestamp: unknown }, now: number): { draft: FeedbackDraft; trimmed: number } | null {
  const t = { n: 0 };
  const message = field(f.message, FEEDBACK_LIMITS.message, t);
  if (!message) return null;
  return {
    draft: {
      event_id: eventId(f.event_id),
      message,
      name: field(f.name, FEEDBACK_LIMITS.name, t),
      email: field(f.email, FEEDBACK_LIMITS.email, t),
      url: field(f.url, FEEDBACK_LIMITS.url, t),
      tags: tagsOf(f.tags, t),
      release: field(f.release, 200, { n: 0 }),
      environment: field(f.environment, 64, { n: 0 }),
      occurred_at: occurredAt(f.timestamp, now),
    },
    trimmed: t.n,
  };
}

/**
 * A `feedback` envelope item's payload (the event `captureFeedback` sends). `event_id` is the linked error's
 * (`associated_event_id`), not the feedback event's own. The user's name/email stand in when the form left them out.
 * Null when there is no message.
 */
export function feedbackFromItem(payload: unknown, now = Date.now()): { draft: FeedbackDraft; trimmed: number } | null {
  if (!isObj(payload)) return null;
  const ctx = isObj(payload["contexts"]) && isObj(payload["contexts"]["feedback"]) ? payload["contexts"]["feedback"] : {};
  const user = isObj(payload["user"]) ? payload["user"] : {};
  const req = isObj(payload["request"]) ? payload["request"] : {};
  return draft({
    event_id: ctx["associated_event_id"], message: ctx["message"], name: ctx["name"] ?? user["name"] ?? user["username"], email: ctx["contact_email"] ?? user["email"],
    url: ctx["url"] ?? req["url"], tags: payload["tags"], release: payload["release"], environment: payload["environment"], timestamp: payload["timestamp"],
  }, now);
}

/** A legacy `user_report` item: `{event_id, name, email, comments}`. Null when there are no comments. */
export function feedbackFromUserReport(payload: unknown, now = Date.now()): { draft: FeedbackDraft; trimmed: number } | null {
  if (!isObj(payload)) return null;
  return draft({ event_id: payload["event_id"], message: payload["comments"], name: payload["name"], email: payload["email"], url: undefined, tags: undefined, release: undefined, environment: undefined, timestamp: undefined }, now);
}

/**
 * The reporter's hash, taken before scrubbing: `distinctHash` of `userKey("email", …)` (trimmed, lower-cased), the
 * error `user_hash` of the same email. A placeholder a client's scrubber left (`[email]`) is no one: null.
 */
export async function contactHash(salt: string, d: FeedbackDraft): Promise<string | null> {
  const who = userKey("email", d.email);
  return who ? distinctHash(salt, who) : null;
}

/**
 * Phase two: the whole feedback scrubbed in one pass (`scrubItem`: message, name, url, tags, release, environment and
 * any field added later), only the event id and the contact hash exempt; the email is not kept (only its hash).
 */
export function finishFeedback(d: FeedbackDraft, contact: string | null, scrub: Scrubber | null): Feedback {
  const f: Feedback = {
    event_id: d.event_id,
    message: d.message,
    name: d.name,
    contact_hash: contact,
    url: d.url,
    tags: { ...d.tags },
    release: d.release,
    environment: d.environment,
    occurred_at: d.occurred_at,
  };
  return scrub ? scrubItem(scrub, f, ["event_id", "contact_hash"]) : f;
}
