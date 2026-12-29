// Provenance: Mue's own HTTP helpers for the gate (plan D9, "Wire surface (gate)"): JSON and problem+json answers, CORS
// per the Fetch standard, and bounded body reading with Compression Streams per WHATWG. Written for Mue; no FSL (Sentry
// server, Relay, sentry-cli) or PolyForm (Bugsink) source was consulted (A12). Web APIs only.
import { boundedInflate } from "../telemetry/inflate.ts";

/** Per item and per (decompressed) body. */
export const MAX_ITEM_BYTES = 256 * 1024;
export const MAX_BODY_BYTES = 1024 * 1024;

export const CORS_ALLOW_HEADERS = "content-type, content-encoding, x-sentry-auth, authorization, sentry-trace, baggage, traceparent";
export const CORS_EXPOSE_HEADERS = "x-sentry-rate-limits, retry-after";

export type BodyError = "too_large" | "unsupported_encoding" | "malformed";
export type BodyResult = { bytes: Uint8Array } | { error: BodyError };

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** Same body shape as Mue's problem+json (`src/domain/problem.ts`), which the Web-only rule keeps us from importing. */
export function problem(status: number, code: string, title: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ type: `https://usemue.com/problems/${code}`, title, status, code }), { status, headers: { "content-type": "application/problem+json", ...headers } });
}

function formatSupported(f: string): boolean {
  try {
    new DecompressionStream(f as CompressionFormat);
    return true;
  } catch {
    return false;
  }
}

/** `Content-Encoding` → a `DecompressionStream` format this runtime has, or null (→ 415). Feature-detected: Bun has brotli and zstd, Workers do not. */
function decoderFormat(coding: string): string | null {
  switch (coding) {
    case "gzip": case "x-gzip": return "gzip";
    case "deflate": return "deflate";
    case "br": return formatSupported("brotli") ? "brotli" : formatSupported("br") ? "br" : null;
    case "zstd": return formatSupported("zstd") ? "zstd" : null;
    default: return null;
  }
}

export interface ReadOptions {
  /** Bytes the request itself may carry (default `cap`). With no `Content-Encoding` the smaller of the two applies. */
  rawCap?: number;
  /** false: ignore `Content-Encoding` and return the raw bytes (a parser that decodes them itself, capture v1). */
  decode?: boolean;
}

/** The request body, decompressed, at most `cap` bytes (`boundedInflate`: 1 KB slices in, a zip bomb stops at the cap). */
export async function readBody(req: Request, cap = MAX_BODY_BYTES, o: ReadOptions = {}): Promise<BodyResult> {
  const rawCap = o.rawCap ?? cap;
  const codings = o.decode === false ? [] : (req.headers.get("content-encoding") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter((s) => s && s !== "identity");
  const formats: string[] = [];
  for (const c of codings) {
    const f = decoderFormat(c);
    if (!f) return { error: "unsupported_encoding" };
    formats.push(f);
  }
  if (!req.body) return { bytes: new Uint8Array(0) };
  return boundedInflate(req.body as ReadableStream<Uint8Array>, formats, cap, rawCap);
}

/** An absent origin (server SDKs, CLIs) passes; an empty list means any origin. */
export function originAllowed(origin: string | null, allowed: readonly string[]): boolean {
  if (!origin || !allowed.length || allowed.includes("*")) return true;
  return allowed.includes(origin);
}

export function cors(origin: string | null): Record<string, string> {
  return origin ? { "access-control-allow-origin": origin, "access-control-expose-headers": CORS_EXPOSE_HEADERS, vary: "origin" } : {};
}

/** Refusal codes for a body that could not be read. */
export function bodyProblem(error: BodyError, headers: Record<string, string>, cap = MAX_BODY_BYTES): Response {
  if (error === "too_large") return problem(413, "too_large", `a body is at most ${cap} bytes after decompression`, headers);
  if (error === "unsupported_encoding") return problem(415, "unsupported_encoding", "this gate cannot decompress that Content-Encoding", headers);
  return problem(400, "malformed", "the body could not be decompressed", headers);
}

/** `Authorization: Bearer <key>` and `?key=`: both may be present and must agree. */
export function bearerOrQuery(req: Request, url: URL, param = "key"): { key: string | null; mismatch: boolean } {
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  const claimed = [bearer, url.searchParams.get(param)].filter((k): k is string => !!k);
  return { key: claimed[0] ?? null, mismatch: new Set(claimed).size > 1 };
}
