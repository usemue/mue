// Provenance: the PostHog capture wire as the MIT/Apache-2.0 SDKs send it, read from their published sources:
// posthog-js 1.458.1 (lib/src/request.js: JSON, `gzip-js` bodies sent without a query flag since the gzip magic says
// it, the `data=<base64>` form with `?compression=base64`, and the bare base64 `text/plain` beacon body; `{api_key,
// batch, sent_at}` from `addSentAtToCaptureBody`; `/e/` by default), posthog-node 6.8.4 / @posthog/core 1.72.0
// (src/capture-v1: `POST /i/v1/analytics/events`, `Authorization: Bearer <project token>`, `Content-Encoding:
// gzip|deflate|zstd`, body `{created_at, historical_migration?, batch: [{event, uuid, distinct_id, timestamp,
// session_id?, window_id?, options, properties}]}`, answered `{results: {<uuid>: {result: ok|warning|drop|retry}}}`),
// the v0 `/batch/` body of posthog-node ≤ 5 (`{api_key, batch, sent_at}`, gzip), and posthog-js's `RemoteConfig` type
// (@posthog/browser-common) for `/array/<token>/config`. posthog-js's `?ip=` is accepted and ignored here (1.458 says
// the option has no effect). Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source,
// and nothing under PostHog's `ee/`, was consulted (A12). Web APIs only.
import { WireError } from "./envelope.ts";
import { boundedInflate } from "./inflate.ts";

/** One PostHog event as an SDK sends it. Only `event` is checked here; the analytics normaliser reads the rest. */
export interface PhEvent {
  event: string;
  distinct_id?: unknown;
  properties?: Record<string, unknown>;
  timestamp?: unknown;
  uuid?: unknown;
  $set?: unknown;
  $set_once?: unknown;
  [k: string]: unknown;
}

export interface CaptureBatch {
  /** The project's public key from the body (or `?token=`); null when the body names none. */
  token: string | null;
  events: PhEvent[];
  /** Items that were not an object with a string `event` name (counted `malformed` by the caller). */
  invalid: number;
  sentAt?: string;
}

/** At most this many events in one request (v0 `batch`, v1); more is `too_many_events`. */
export const MAX_ANALYTICS_EVENTS = 1000;
/** A compressed body may grow to this much and no more (the bomb guard); more is `too_large`. */
export const MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024;
/** The capture v0 paths the gate serves. */
export const CAPTURE_V0_PATHS: readonly string[] = ["/e/", "/i/v0/e/", "/batch/", "/capture/"];
export const CAPTURE_V1_PATH = "/i/v1/analytics/events";

const dec = new TextDecoder("utf-8", { fatal: false });
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isEvent = (v: unknown): v is PhEvent => isObj(v) && typeof v["event"] === "string" && v["event"].length > 0;

/** Inflate `gzip` or zlib `deflate` (`boundedInflate`), throwing `too_large` past `cap` and `malformed` on a corrupt body. */
export async function inflate(bytes: Uint8Array, format: "gzip" | "deflate", cap = MAX_DECOMPRESSED_BYTES): Promise<Uint8Array> {
  const r = await boundedInflate(new Blob([new Uint8Array(bytes)]).stream(), [format], cap, Infinity);
  if ("error" in r) throw new WireError(r.error, r.error === "too_large" ? `the body inflates past ${cap} bytes` : `the body is not valid ${format}`);
  return r.bytes;
}

const gzipMagic = (b: Uint8Array) => b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b;

/** Standard or URL-safe base64, whitespace and missing padding tolerated; anything else is `malformed`. */
function base64Bytes(s: string): Uint8Array {
  let t = s.replace(/[\s]/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(t) || t.length % 4 === 1) throw new WireError("malformed", "the body is not base64");
  t = t.replace(/=+$/, "");
  t += "=".repeat((4 - (t.length % 4)) % 4);
  let bin: string;
  try {
    bin = atob(t);
  } catch {
    throw new WireError("malformed", "the body is not base64");
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new WireError("malformed", "the body is not JSON");
  }
}

/**
 * A v0 body as JSON: raw gzip (magic `1f 8b`, or `compression=gzip-js|gzip`), a `data=<base64 | JSON>` form, a bare
 * base64 body (`compression=base64`, the beacon), or plain JSON. `lz64` (lz-string, dropped from posthog-js) is
 * `unsupported_encoding`.
 */
export async function decodeV0(bytes: Uint8Array, contentType: string | null, url: URL): Promise<unknown> {
  const comp = (url.searchParams.get("compression") ?? "").toLowerCase();
  if (comp === "lz64" || comp === "lz-string") throw new WireError("unsupported_encoding", "lz64 is not supported; send gzip or base64");
  if (gzipMagic(bytes) || comp === "gzip-js" || comp === "gzip") bytes = await inflate(bytes, "gzip");
  else if (bytes.byteLength > MAX_DECOMPRESSED_BYTES) throw new WireError("too_large", "the body is too large");
  const text = dec.decode(bytes);
  const trimmed = text.trimStart();
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("application/x-www-form-urlencoded") || /^data=/.test(trimmed)) {
    const form = new URLSearchParams(trimmed);
    const data = form.get("data");
    if (data === null) throw new WireError("malformed", "the form has no data field");
    const fcomp = (form.get("compression") ?? comp).toLowerCase();
    if (fcomp === "lz64" || fcomp === "lz-string") throw new WireError("unsupported_encoding", "lz64 is not supported; send gzip or base64");
    const d = data.trimStart();
    // A raw `+` in a form value reads as a space; base64 has no spaces, so it was a `+`.
    return json(fcomp === "base64" || !(d.startsWith("{") || d.startsWith("[")) ? dec.decode(base64Bytes(data.replace(/ /g, "+"))) : data);
  }
  if (comp === "base64" || !(trimmed.startsWith("{") || trimmed.startsWith("["))) {
    if (!trimmed) throw new WireError("malformed", "the body is empty");
    return json(dec.decode(base64Bytes(trimmed)));
  }
  return json(text);
}

/** A `too_many_events` refusal carries how many events the request held, so the gate counts each one. */
export class TooManyEvents extends WireError {
  constructor(readonly count: number, public token: string | null = null) {
    super("too_many_events", `at most ${MAX_ANALYTICS_EVENTS} events in one request`);
  }
}

function eventsOf(list: unknown[]): { events: PhEvent[]; invalid: number } {
  if (list.length > MAX_ANALYTICS_EVENTS) throw new TooManyEvents(list.length);
  const events: PhEvent[] = [];
  let invalid = 0;
  for (const e of list) {
    if (isEvent(e)) events.push(e);
    else invalid++;
  }
  return { events, invalid };
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 && v.length <= 512 ? v : null);

/**
 * Parse a capture v0 request (`/e/`, `/i/v0/e/`, `/batch/`, `/capture/`): one event, an array of events, or
 * `{batch, api_key?, sent_at?}`. The token is the body's `api_key`/`token`, else the first event's `properties.token`
 * (posthog-js) or `api_key`/`token`, else `?token=`. Throws `WireError` (`malformed`, `too_large`,
 * `unsupported_encoding`, `too_many_events`) and nothing else.
 */
export async function parseCaptureV0(bytes: Uint8Array, contentType: string | null, url: URL): Promise<CaptureBatch> {
  const body = await decodeV0(bytes, contentType, url);
  let list: unknown[];
  let token: string | null = null;
  let sentAt: string | undefined;
  if (Array.isArray(body)) list = body;
  else if (isObj(body) && Array.isArray(body["batch"])) {
    list = body["batch"];
    token = str(body["api_key"]) ?? str(body["token"]);
    if (typeof body["sent_at"] === "string") sentAt = body["sent_at"].slice(0, 64);
  } else if (isObj(body) && typeof body["event"] === "string") list = [body];
  else throw new WireError("malformed", "the body is an event, a list of events or {batch: [...]}");
  let parsed: { events: PhEvent[]; invalid: number };
  try {
    parsed = eventsOf(list);
  } catch (e) {
    // Name the request's key on the refusal too, so the gate can count it against its project.
    if (e instanceof TooManyEvents) e.token = token ?? (isEvent(list[0]) && isObj(list[0].properties) ? str(list[0].properties["token"]) : null) ?? str(url.searchParams.get("token"));
    throw e;
  }
  const { events, invalid } = parsed;
  if (!token) {
    for (const e of events) {
      token = (isObj(e.properties) ? str(e.properties["token"]) : null) ?? str(e["api_key"]) ?? str(e["token"]);
      if (token) break;
    }
  }
  token ??= str(url.searchParams.get("token")) ?? str(url.searchParams.get("api_key"));
  if (sentAt === undefined) {
    const q = url.searchParams.get("sent_at");
    if (q && /^\d{10,16}$/.test(q)) sentAt = new Date(Number(q)).toISOString();
  }
  return { token, events, invalid, ...(sentAt !== undefined ? { sentAt } : {}) };
}

/**
 * Parse a capture v1 request (`POST /i/v1/analytics/events`): token from `Authorization: Bearer`, else `?token=`;
 * body `{created_at, historical_migration?, batch}` under `Content-Encoding` gzip, deflate (zlib) or none. zstd and
 * others are `unsupported_encoding`. Each event's top-level `session_id` / `window_id` go back into `properties` as
 * `$session_id` / `$window_id`, so the normaliser reads one shape for both wires.
 */
export async function parseCaptureV1(bytes: Uint8Array, contentEncoding: string | null, authorization: string | null, url: URL): Promise<CaptureBatch & { historicalMigration: boolean }> {
  const ce = (contentEncoding ?? "").trim().toLowerCase();
  if (ce === "gzip" || ce === "x-gzip" || (!ce && gzipMagic(bytes))) bytes = await inflate(bytes, "gzip");
  else if (ce === "deflate") bytes = await inflate(bytes, "deflate");
  else if (ce && ce !== "identity") throw new WireError("unsupported_encoding", `Content-Encoding ${ce.slice(0, 32)} is not supported; send gzip or deflate`);
  else if (bytes.byteLength > MAX_DECOMPRESSED_BYTES) throw new WireError("too_large", "the body is too large");
  const body = json(dec.decode(bytes));
  if (!isObj(body) || !Array.isArray(body["batch"])) throw new WireError("malformed", "the body is {created_at, batch: [...]}");
  const { events, invalid } = eventsOf(body["batch"]);
  for (const e of events) {
    const props: Record<string, unknown> = isObj(e.properties) ? e.properties : {};
    if (typeof e["session_id"] === "string" && props["$session_id"] === undefined) props["$session_id"] = e["session_id"];
    if (typeof e["window_id"] === "string" && props["$window_id"] === undefined) props["$window_id"] = e["window_id"];
    e.properties = props;
  }
  const bearer = /^\s*Bearer\s+(\S{1,512})\s*$/i.exec(authorization ?? "");
  const token = bearer?.[1] ?? str(url.searchParams.get("token"));
  return {
    token, events, invalid,
    historicalMigration: body["historical_migration"] === true,
    ...(typeof body["created_at"] === "string" ? { sentAt: body["created_at"].slice(0, 64) } : {}),
  };
}

export type V1Code = "ok" | "drop" | "retry";

/** A v1 answer: `{"results": {"<uuid>": {"result": "ok|drop|retry"}}}` (the shape @posthog/core's sender reads). */
export function v1Result(map: Record<string, V1Code>): { results: Record<string, { result: V1Code }> } {
  const results: Record<string, { result: V1Code }> = {};
  for (const [uuid, result] of Object.entries(map)) results[uuid] = { result };
  return { results };
}

/**
 * `GET /array/<token>/config`: the least posthog-js needs to start quietly. Compression it may use, flags on (the gate
 * answers `/flags`), and every remote-enabled product off: no session recording, surveys, heatmaps, product tours,
 * conversations, dead clicks, site apps. Autocapture and exception autocapture are left out so the page's own
 * settings stand.
 */
export function remoteConfig(token: string): Record<string, unknown> {
  return {
    token,
    supportedCompression: ["gzip-js", "base64"],
    hasFeatureFlags: true,
    sessionRecording: false,
    surveys: false,
    heatmaps: false,
    productTours: false,
    conversations: false,
    captureDeadClicks: false,
    capturePerformance: false,
    siteApps: [],
    toolbarParams: {},
    isAuthenticated: false,
    defaultIdentifiedOnly: true,
  };
}
