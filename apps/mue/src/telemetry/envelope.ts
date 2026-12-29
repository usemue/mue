// Provenance: the envelope framing (a JSON header line, then items each made of a JSON item header line and a payload
// whose `length`, when given, counts bytes), the DSN and `X-Sentry-Auth` shapes, as the MIT-licensed sentry-javascript
// (packages/core envelope and DSN utilities) and sentry-python (envelope.py, MIT) produce them.
// Our own words in docs/telemetry-wire.md. Written for Mue; no FSL
// (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was consulted (A12). Web APIs only.
import type { TelemetryEvent } from "./event.ts";

export class WireError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

export interface EnvelopeItem {
  header: Record<string, unknown> & { type: string };
  payload: Uint8Array;
}

export interface Envelope {
  header: Record<string, unknown>;
  items: EnvelopeItem[];
}

const NL = 0x0a;
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: false });

/** At most this many items in one envelope: a hostile one cannot make the gate loop on empty items. */
export const MAX_ITEMS = 1000;

function jsonObject(bytes: Uint8Array, what: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(dec.decode(bytes));
  } catch {
    throw new WireError("malformed", `${what} is not JSON`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new WireError("malformed", `${what} is not a JSON object`);
  return v as Record<string, unknown>;
}

const blank = (b: Uint8Array, from: number) => {
  for (let i = from; i < b.length; i++) if (b[i] !== NL && b[i] !== 0x0d && b[i] !== 0x20 && b[i] !== 0x09) return false;
  return true;
};

/**
 * Parse an envelope. A payload with `length` is exactly that many bytes (a newline after it is optional); one without
 * runs to the next newline or the end. `\r` is never stripped from a payload. Item types are not judged here: the
 * caller skips the ones it does not take.
 */
export function parseEnvelope(bytes: Uint8Array): Envelope {
  let at = bytes.indexOf(NL);
  const headerEnd = at < 0 ? bytes.length : at;
  const header = jsonObject(bytes.subarray(0, headerEnd), "the envelope header");
  const items: EnvelopeItem[] = [];
  at = headerEnd + 1;
  while (at < bytes.length && !blank(bytes, at)) {
    if (items.length >= MAX_ITEMS) throw new WireError("too_many_items", `more than ${MAX_ITEMS} items`);
    const lineEnd = bytes.indexOf(NL, at);
    const hEnd = lineEnd < 0 ? bytes.length : lineEnd;
    const h = jsonObject(bytes.subarray(at, hEnd), "an item header");
    if (typeof h["type"] !== "string" || !h["type"]) throw new WireError("malformed", "an item header has no type");
    at = hEnd + 1;
    let payload: Uint8Array;
    const len = h["length"];
    if (len !== undefined && len !== null) {
      if (typeof len !== "number" || !Number.isSafeInteger(len) || len < 0) throw new WireError("malformed", "an item length is not a whole byte count");
      if (at + len > bytes.length) throw new WireError("malformed", "an item is shorter than its length");
      payload = bytes.subarray(at, at + len);
      at += len;
      if (at < bytes.length && bytes[at] === NL) at++;
    } else {
      const pEnd = at > bytes.length ? -1 : bytes.indexOf(NL, at);
      payload = at > bytes.length ? new Uint8Array(0) : bytes.subarray(at, pEnd < 0 ? bytes.length : pEnd);
      at = pEnd < 0 ? bytes.length : pEnd + 1;
    }
    items.push({ header: h as EnvelopeItem["header"], payload });
  }
  return { header, items };
}

/** Serialise an envelope: every item header carries its payload's byte `length`. */
export function serializeEnvelope(env: Envelope): Uint8Array {
  const parts: Uint8Array[] = [enc.encode(`${JSON.stringify(env.header)}\n`)];
  for (const it of env.items) {
    parts.push(enc.encode(`${JSON.stringify({ ...it.header, length: it.payload.byteLength })}\n`), it.payload, enc.encode("\n"));
  }
  let n = 0;
  for (const p of parts) n += p.byteLength;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

export const jsonPayload = (v: unknown): Uint8Array => enc.encode(JSON.stringify(v));
export const payloadJson = (p: Uint8Array, what = "an item payload"): Record<string, unknown> => jsonObject(p, what);

export interface Dsn {
  protocol: string;
  publicKey: string;
  host: string;
  /** Any path before the project number (a DSN may sit under a prefix). */
  path: string;
  projectNum: number;
}

/** `https://<public key>@<host>[/<path>]/<num>`. A secret part (`key:secret@`) is accepted and ignored. */
export function parseDsn(dsn: string): Dsn {
  let u: URL;
  try {
    u = new URL(dsn);
  } catch {
    throw new WireError("bad_dsn", "the DSN is not a URL");
  }
  const segs = u.pathname.split("/").filter(Boolean);
  const last = segs.pop() ?? "";
  if (!u.username || !/^\d{1,9}$/.test(last)) throw new WireError("bad_dsn", "a DSN is https://<public key>@<host>/<project number>");
  return { protocol: u.protocol.replace(/:$/, ""), publicKey: decodeURIComponent(u.username), host: u.host, path: segs.length ? `/${segs.join("/")}` : "", projectNum: Number(last) };
}

export function formatDsn(d: Pick<Dsn, "protocol" | "publicKey" | "host" | "projectNum"> & { path?: string }): string {
  return `${d.protocol}://${d.publicKey}@${d.host}${d.path ?? ""}/${d.projectNum}`;
}

/** The fields of `X-Sentry-Auth: Sentry sentry_key=…, sentry_version=7, …`. */
export function parseSentryAuth(header: string | null | undefined): Record<string, string> {
  if (!header) return {};
  const body = header.replace(/^\s*Sentry\s+/i, "");
  const out: Record<string, string> = {};
  for (const part of body.split(",")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    if (/^[a-z_]{1,40}$/.test(k)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

/** The category an item type counts under in rate limits and client reports; null for types with none. */
export function categoryOf(itemType: string): string | null {
  switch (itemType) {
    case "event": return "error";
    case "transaction": return "transaction";
    case "attachment": return "attachment";
    case "session": case "sessions": return "session";
    case "profile": case "profile_chunk": return "profile";
    case "replay_event": case "replay_recording": case "replay_video": return "replay";
    case "check_in": return "monitor";
    case "span": case "otel_span": return "span";
    case "log": case "otel_log": return "log_item";
    case "feedback": case "user_report": return "feedback";
    case "client_report": return null;
    default: return "default";
  }
}

/**
 * `X-Sentry-Rate-Limits`: `<retry after seconds>:<categories ;-separated, empty for all>:<scope>:<reason>`, several
 * quotas comma-separated. We send category names SDKs know (`error`, never `event`).
 */
export function rateLimitHeader(limits: { seconds: number; categories: string[]; reason: string }[]): string {
  return limits.map((l) => `${Math.max(1, Math.ceil(l.seconds))}:${l.categories.join(";")}:key:${l.reason}`).join(", ");
}

/** One envelope carrying the (already scrubbed) events, addressed to an upstream DSN (the gate's dual-forward, S2). */
export function eventsToEnvelope(events: TelemetryEvent[], dsn: string, sentAt = new Date()): Envelope {
  return {
    header: { ...(events.length === 1 ? { event_id: events[0]!.event_id } : {}), dsn, sent_at: sentAt.toISOString(), sdk: { name: "mue.gate", version: "1" } },
    items: events.map((e) => ({ header: { type: "event", content_type: "application/json" }, payload: jsonPayload(e) })),
  };
}
