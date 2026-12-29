// Provenance: W3C Trace Context (`traceparent`, version 00) and W3C Baggage, and the `sentry-trace`
// (`<trace id>-<span id>[-<sampled>]`) and `sentry-` baggage keys as the MIT-licensed sentry-javascript and
// sentry-python propagate them (and sentry-conventions, MIT, names them). Written for Mue; no FSL (Sentry server, Relay,
// sentry-cli) or PolyForm (Bugsink) source was consulted (A12). Web APIs only.
import { hexId } from "./normalize.ts";

export interface TraceParent {
  traceId: string;
  /** The caller's span: the parent of whatever this side starts. */
  parentSpanId: string;
  sampled: boolean | null;
}

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.*)?$/;
const SENTRY_TRACE = /^\s*([0-9a-f]{32})-([0-9a-f]{16})(?:-([01]))?\s*$/;
const ZERO32 = "0".repeat(32);
const ZERO16 = "0".repeat(16);

export function parseTraceparent(v: string | null | undefined): TraceParent | null {
  const m = TRACEPARENT.exec((v ?? "").trim().toLowerCase());
  if (!m || m[1] === "ff" || m[2] === ZERO32 || m[3] === ZERO16) return null;
  // Version 00 has exactly four fields; a later version may append more (kept compatible).
  if (m[1] === "00" && (v ?? "").trim().split("-").length !== 4) return null;
  return { traceId: m[2]!, parentSpanId: m[3]!, sampled: (parseInt(m[4]!, 16) & 1) === 1 };
}

export function parseSentryTrace(v: string | null | undefined): TraceParent | null {
  const m = SENTRY_TRACE.exec((v ?? "").toLowerCase());
  if (!m || m[1] === ZERO32 || m[2] === ZERO16) return null;
  return { traceId: m[1]!, parentSpanId: m[2]!, sampled: m[3] === undefined ? null : m[3] === "1" };
}

export const formatTraceparent = (traceId: string, spanId: string, sampled: boolean | null) => `00-${traceId}-${spanId}-${sampled === false ? "00" : "01"}`;
export const formatSentryTrace = (traceId: string, spanId: string, sampled: boolean | null) => `${traceId}-${spanId}${sampled === null ? "" : sampled ? "-1" : "-0"}`;

/** W3C baggage: `k=v` list members, percent-encoded values, properties after `;` ignored. At most 64 members. */
export function parseBaggage(v: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const member of (v ?? "").split(",").slice(0, 64)) {
    const [kv] = member.split(";");
    const i = kv?.indexOf("=") ?? -1;
    if (!kv || i < 1) continue;
    const k = kv.slice(0, i).trim();
    if (!/^[A-Za-z0-9!#$%&'*+\-.^_`|~]{1,256}$/.test(k)) continue;
    try {
      out[k] = decodeURIComponent(kv.slice(i + 1).trim());
    } catch {
      continue;
    }
  }
  return out;
}

export function formatBaggage(entries: Record<string, string | undefined>): string {
  return Object.entries(entries).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${k}=${encodeURIComponent(v!)}`).join(",");
}

/** The Sentry dynamic sampling context (the `sentry-` baggage members), keys without the prefix. */
export function sentryBaggage(baggage: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(baggage).filter(([k]) => k.startsWith("sentry-")).map(([k, v]) => [k.slice(7), v]));
}

/**
 * The incoming trace from request headers. `traceparent` wins when both are present and valid (they normally agree;
 * when they do not, the W3C header is the one every tracer speaks).
 */
export function continueFrom(get: (name: string) => string | null | undefined): (TraceParent & { baggage: Record<string, string>; via: "traceparent" | "sentry-trace" }) | null {
  const baggage = parseBaggage(get("baggage"));
  const w3c = parseTraceparent(get("traceparent"));
  if (w3c) return { ...w3c, baggage, via: "traceparent" };
  const st = parseSentryTrace(get("sentry-trace"));
  if (st) return { ...st, baggage, via: "sentry-trace" };
  return null;
}

export const newTraceId = (): string => hexId(16);
export const newSpanId = (): string => hexId(8);

/** The headers that carry a trace onward: all three, so either kind of SDK on the other side continues it. */
export function outgoingHeaders(traceId: string, spanId: string, sampled: boolean | null, dsc: Record<string, string | undefined> = {}): Record<string, string> {
  const bag = formatBaggage(Object.fromEntries(Object.entries({ trace_id: traceId, ...dsc }).map(([k, v]) => [`sentry-${k}`, v])));
  return { traceparent: formatTraceparent(traceId, spanId, sampled), "sentry-trace": formatSentryTrace(traceId, spanId, sampled), ...(bag ? { baggage: bag } : {}) };
}
