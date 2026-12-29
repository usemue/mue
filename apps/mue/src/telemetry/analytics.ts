// Provenance: one normalised analytics event from the PostHog wire. It reads the event fields and `$`-properties the
// MIT/Apache-2.0 SDKs send (posthog-js 1.458.1, posthog-node 6.8.4 / @posthog/core 1.72.0: `distinct_id`, `uuid`,
// `timestamp`, `$session_id`, `$feature/<key>`, `$active_feature_flags`, `$set`); the caps (plan P2 "Edge limits") and
// the HMAC user hash (the gate's `userHash`, plan D-user) are Mue's own.
// Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was consulted (A12). Web APIs
// only.
import type { FlagDef } from "./flags.ts";
import { cutText, HEX32, safeText } from "./normalize.ts";
import type { PhEvent } from "./posthog.ts";
import { EMAIL, FILTERED, scrubItem, truncateIp, type Scrubber } from "./scrub.ts";

export interface AnalyticsEvent {
  uuid: string;
  event: string;
  distinct_hash: string | null;
  session_id: string | null;
  /** Milliseconds since the epoch. */
  occurred_at: number;
  release: string | null;
  environment: string | null;
  trace_id: string | null;
  flags: Record<string, boolean | string>;
  props: Record<string, unknown>;
}

/** Phase one: capped and cleaned, the raw `distinct_id` still in hand to hash. Never stored or forwarded as is. */
export interface AnalyticsDraft {
  uuid: string;
  event: string;
  distinct_id: string | null;
  /** posthog-js's `$anon_distinct_id` (an `$identify` names the id it merges): forwarded as its hash, never stored. */
  anon_distinct_id: string | null;
  session_id: string | null;
  occurred_at: number;
  release: string | null;
  environment: string | null;
  trace_id: string | null;
  flags: Record<string, boolean | string>;
  props: Record<string, unknown>;
}

/** One event's JSON after decode; the caller drops a bigger one as `too_large`. */
export const MAX_EVENT_BYTES = 32 * 1024;
export const ANALYTICS_LIMITS = {
  event: 200,
  distinctId: 200,
  propKeys: 200,
  depth: 4,
  string: 8 * 1024,
  /** The props' JSON, counted in UTF-16 units (a close bound for bytes; the caller still checks `MAX_EVENT_BYTES`). */
  propsTotal: 32 * 1024,
  arrayItems: 100,
  flags: 50,
  flagKey: 200,
} as const;

const DAY = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max: number, cut = safeText): string | null => (typeof v === "string" && v.length ? cut(v, max) || null : typeof v === "number" && Number.isFinite(v) ? String(v) : null);

/** A time in ms: ISO, epoch ms or epoch seconds; missing or unparsable → now; more than a day ahead → now; at most 400 days back. */
export function occurredAt(v: unknown, now: number): number {
  let t = NaN;
  const num = (n: number) => (n > 1e11 ? n : n * 1000);
  if (typeof v === "number" && Number.isFinite(v) && v > 0) t = num(v);
  else if (typeof v === "string") {
    const p = Date.parse(v);
    t = Number.isFinite(p) ? p : /^\d{1,16}(\.\d{1,9})?$/.test(v) ? num(Number(v)) : NaN;
  }
  if (!Number.isFinite(t) || t > now + DAY) return now;
  return Math.round(Math.max(t, now - 400 * DAY));
}

const traceId = (v: unknown): string | null => {
  const t = typeof v === "string" ? v.toLowerCase().replace(/-/g, "") : "";
  return HEX32.test(t) ? t : null;
};
const uuidOf = (v: unknown): string => (typeof v === "string" && UUID.test(v) ? v.toLowerCase() : crypto.randomUUID());

interface Budget { trimmed: number; used: number }

/** A JSON value within the caps, or `undefined` to drop it. Every drop and cut counts once in `trimmed`. */
function capValue(v: unknown, depth: number, b: Budget): unknown {
  if (v === null || typeof v === "boolean") {
    b.used += 5;
    return v;
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return undefined;
    b.used += String(v).length;
    return v;
  }
  if (typeof v === "string") {
    const s = safeText(v, ANALYTICS_LIMITS.string);
    if (s.length < v.length && v.length > ANALYTICS_LIMITS.string) b.trimmed++;
    b.used += s.length + 2;
    return s;
  }
  // A key path holds at most `depth` keys: an object at that depth would add a deeper one.
  if (typeof v !== "object" || depth >= ANALYTICS_LIMITS.depth) return undefined;
  b.used += 2;
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    for (let i = 0; i < v.length; i++) {
      if (i >= ANALYTICS_LIMITS.arrayItems) {
        b.trimmed += v.length - i;
        break;
      }
      const c = capEntry(v[i], depth + 1, b);
      if (c !== undefined) out.push(c);
    }
    return out;
  }
  return isObj(v) ? capObject(v, depth, b) : undefined;
}

/** One entry: kept whole, or dropped and counted once (its own inner cuts uncounted) when it breaks the total. */
function capEntry(v: unknown, depth: number, b: Budget, extra = 0): unknown {
  const before = { ...b };
  const c = capValue(v, depth, b);
  b.used += extra;
  if (c === undefined || b.used > ANALYTICS_LIMITS.propsTotal) {
    b.used = before.used;
    b.trimmed = before.trimmed + 1;
    return undefined;
  }
  return c;
}

function capObject(o: Record<string, unknown>, depth: number, b: Budget): Record<string, unknown> {
  // No prototype: a `__proto__` key is a key, never the object's prototype.
  const out: Record<string, unknown> = Object.create(null);
  let n = 0;
  for (const [k, x] of Object.entries(o)) {
    if (x === undefined) continue;
    if (n >= ANALYTICS_LIMITS.propKeys) {
      b.trimmed++;
      continue;
    }
    const key = safeText(k, 200);
    const c = capEntry(x, depth + 1, b, key.length + 4);
    if (c === undefined) continue;
    out[key] = c;
    n++;
  }
  return out;
}

/** Flags from `$feature/<key>` and `$active_feature_flags` (taken out of the props). */
function flagsFrom(props: Record<string, unknown>, b: Budget): Record<string, boolean | string> {
  const flags: Record<string, boolean | string> = {};
  let n = 0;
  const add = (k: string, v: unknown) => {
    if (Object.hasOwn(flags, k)) return;
    if (n >= ANALYTICS_LIMITS.flags || !k || k.length > ANALYTICS_LIMITS.flagKey || (typeof v !== "boolean" && typeof v !== "string")) {
      b.trimmed++;
      return;
    }
    flags[safeText(k, ANALYTICS_LIMITS.flagKey)] = typeof v === "string" ? safeText(v, 200) : v;
    n++;
  };
  for (const k of Object.keys(props)) {
    if (!k.startsWith("$feature/")) continue;
    add(k.slice(9), props[k]);
    delete props[k];
  }
  const active = props["$active_feature_flags"];
  if (active !== undefined) {
    if (Array.isArray(active)) for (const k of active) typeof k === "string" ? add(k, true) : b.trimmed++;
    delete props["$active_feature_flags"];
  }
  return flags;
}

/** posthog-node's v1 `options` and the v0 properties that carry them (@posthog/core `EVENT_OPTION_LEGACY_PROPERTIES`). */
export const EVENT_OPTION_PROPERTIES: Readonly<Record<string, string>> = { process_person_profile: "$process_person_profile", cookieless_mode: "$cookieless_mode", disable_skew_correction: "$ignore_sent_at", product_tour_id: "$product_tour_id" };

function draftOf(e: { event: unknown; distinct_id: unknown; uuid: unknown; timestamp: unknown; props: unknown; set: unknown; setOnce: unknown; options: unknown }, now: number): { draft: AnalyticsDraft; trimmed: number } {
  const b: Budget = { trimmed: 0, used: 0 };
  // A shallow copy: the caller's object (and its raw body, which arm A forwards) is never changed here.
  const raw: Record<string, unknown> = isObj(e.props) ? { ...e.props } : {};
  const flags = flagsFrom(raw, b);
  // The public key rides in posthog-js's properties; it is the request's, not the event's.
  delete raw["token"];
  if (typeof raw["$ip"] === "string") raw["$ip"] = truncateIp(raw["$ip"]);
  if (e.set !== undefined && raw["$set"] === undefined) raw["$set"] = e.set;
  if (e.setOnce !== undefined && raw["$set_once"] === undefined) raw["$set_once"] = e.setOnce;
  // v1 options ride as their v0 properties, so they are capped, kept and forwarded with the rest.
  if (isObj(e.options)) for (const [o, prop] of Object.entries(EVENT_OPTION_PROPERTIES)) if (e.options[o] != null && raw[prop] === undefined) raw[prop] = e.options[o];
  const name = typeof e.event === "string" ? e.event : "";
  const event = safeText(name, ANALYTICS_LIMITS.event);
  if (name.length > ANALYTICS_LIMITS.event) b.trimmed++;
  const did = e.distinct_id ?? raw["distinct_id"];
  const anon = raw["$anon_distinct_id"];
  // The raw ids (posthog-js repeats them in the properties) are hashed, never stored.
  delete raw["distinct_id"];
  delete raw["$anon_distinct_id"];
  // Cut before hashing, so every wire and every gate hashes the same 200 characters.
  const distinct_id = text(did, ANALYTICS_LIMITS.distinctId, cutText);
  if (typeof did === "string" && did.length > ANALYTICS_LIMITS.distinctId) b.trimmed++;
  const draft: AnalyticsDraft = {
    uuid: uuidOf(e.uuid),
    event,
    distinct_id,
    anon_distinct_id: text(anon, ANALYTICS_LIMITS.distinctId, cutText),
    session_id: text(raw["$session_id"], 200),
    occurred_at: occurredAt(e.timestamp, now),
    release: text(raw["$release"] ?? raw["release"] ?? raw["$app_version"], 200),
    // S4: every event has an environment; none named is `production`, as the error normaliser has it.
    environment: text(raw["$environment"] ?? raw["environment"], 64) ?? "production",
    trace_id: traceId(raw["$trace_id"] ?? raw["trace_id"]),
    flags,
    props: capObject(raw, 0, b),
  };
  return { draft, trimmed: b.trimmed };
}

/** A PostHog event (v0 or v1, as `parseCaptureV0/V1` return it), capped and cleaned, its raw id kept for hashing. */
export function draftFromPosthog(e: PhEvent, now = Date.now()): { draft: AnalyticsDraft; trimmed: number } {
  const v: Record<string, unknown> = isObj(e) ? e : {};
  return draftOf({ event: v["event"], distinct_id: v["distinct_id"], uuid: v["uuid"], timestamp: v["timestamp"], props: v["properties"], set: v["$set"], setOnce: v["$set_once"], options: v["options"] }, now);
}

const keys = new Map<string, Promise<CryptoKey>>();
const enc = new TextEncoder();

/**
 * What every user and contact hash is taken of (docs/telemetry-wire.md "Identifiers before scrubbing"): `<kind>:<value>`,
 * the value's first 200 characters, an email trimmed and lower-cased. Null for nothing, or for a placeholder a client's
 * scrubber left (`[email]`, `[Filtered]`): that says nothing about who it is.
 */
export function userKey(kind: "id" | "email" | "ip", v: string | null | undefined): string | null {
  if (typeof v !== "string") return null;
  const t = kind === "email" ? v.trim().toLowerCase() : v;
  if (!t || t === EMAIL || t === FILTERED.toLowerCase() || t === FILTERED) return null;
  return `${kind}:${cutText(t, ANALYTICS_LIMITS.distinctId)}`;
}

/**
 * Hex HMAC-SHA-256 of `id` (a `userKey`) under the project's `user_salt`: the one user hash of errors, analytics and
 * feedback, so one salt pseudonymises users alike across them. Keys are imported once per salt.
 */
export async function distinctHash(salt: string, id: string): Promise<string> {
  let key = keys.get(salt);
  if (!key) {
    if (keys.size >= 256) keys.clear();
    keys.set(salt, (key = crypto.subtle.importKey("raw", enc.encode(salt), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])));
  }
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await key, enc.encode(id)));
  return Array.from(mac, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** A flag the project defines with a value it can have (a boolean, or one of its variants): the project's words, not a client's. */
function ownFlag(defs: readonly Pick<FlagDef, "key" | "variants">[], key: string, value: boolean | string): boolean {
  const def = defs.find((d) => d.key === key);
  return !!def && (typeof value === "boolean" || def.variants.some((v) => v.key === value));
}

/**
 * Phase two: the whole event scrubbed in one pass (`scrubItem`: every client string, flag keys and values and props
 * included), only the uuid, the hash and the trace id exempt; the raw ids gone. What Mue stores and what the dual-forward sends. A flag the project defines (`defs`) keeps a value it can
 * have as it is (`new-auth-flow: variant-b` is no auth secret: PE's and `metricSplit`'s rule); any other flag entry is
 * scrubbed with the rest.
 */
export function finishAnalytics(draft: AnalyticsDraft, distinctHash: string | null, scrub: Scrubber | null, defs: readonly Pick<FlagDef, "key" | "variants">[] = []): AnalyticsEvent {
  const flags: Record<string, boolean | string> = Object.create(null);
  const own: Record<string, boolean | string> = Object.create(null);
  for (const [k, v] of Object.entries(draft.flags)) (ownFlag(defs, k, v) ? own : flags)[k] = v;
  const event: AnalyticsEvent = {
    uuid: draft.uuid,
    event: draft.event,
    distinct_hash: distinctHash,
    session_id: draft.session_id,
    occurred_at: draft.occurred_at,
    release: draft.release,
    environment: draft.environment,
    trace_id: draft.trace_id,
    flags,
    props: draft.props,
  };
  const out = scrub ? scrubItem(scrub, event, ["uuid", "distinct_hash", "trace_id"]) : event;
  out.flags = Object.assign(Object.create(null), own, out.flags);
  return out;
}
