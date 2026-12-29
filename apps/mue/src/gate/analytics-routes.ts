// Provenance: the gate's P2 routes (plan P2 "Wire surface additions (gate)", "Edge limits", "Flags at the gate";
// docs/telemetry-wire.md). The PostHog side serves what the MIT/Apache-2.0 SDKs call, read from their published
// sources: posthog-js 1.458.1 (capture v0 `/e/` bodies, `/flags/?v=2` from @posthog/browser-common `feature-flags`,
// `/array/<token>/config` and `config.js` from `remote-config.js`, the `quota_limited` answer read by
// `rate-limiter.js` and the 4xx/5xx retry rule of `retry-queue.js`), posthog-node 6.8.4 / @posthog/core 1.72.0 (capture
// v1 `/i/v1/analytics/events` and its per-uuid `ok|drop|retry` results in `capture-v1/sender`, `/flags/?v=4`, the
// local-evaluation definitions GET with `Authorization: Bearer` and `?token=` in `feature-flags.mjs`, and the v0
// `fetchWithRetry` rule that retries 408/429/5xx). `/v1/m` is Mue's own JSON. Written for
// Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source, and nothing under PostHog's `ee/`, was
// consulted (A12). Web APIs only.
import { isoTime, posthogV0Batch, posthogV1Batch, type ForwardEvent } from "../telemetry/a-to-posthog.ts";
import { draftFromPosthog } from "../telemetry/analytics.ts";
import { WireError } from "../telemetry/envelope.ts";
import { flagsV2Error, flagsV2Response, LOCAL_EVAL_PATHS, posthogDefinitionsBody, type FlagResult } from "../telemetry/flags.ts";
import { metricSplit, parseMetricsBatch } from "../telemetry/metrics.ts";
import { cutText, hexId } from "../telemetry/normalize.ts";
import {
  CAPTURE_V0_PATHS, CAPTURE_V1_PATH, decodeV0, MAX_ANALYTICS_EVENTS, MAX_DECOMPRESSED_BYTES, parseCaptureV0, parseCaptureV1, remoteConfig, TooManyEvents, v1Result,
  type V1Code,
} from "../telemetry/posthog.ts";
import type { IngestAnalytics } from "../telemetry/protocol.ts";
import { allowedFor, isSecret, retryAfter, unconfigured, type GateCore, type KeyEntry, type Loaded, type Refusal, type WaitUntil } from "./gate.ts";
import { bearerOrQuery, bodyProblem, cors, json, MAX_BODY_BYTES, originAllowed, problem, readBody, type BodyError } from "./http.ts";

/** `/flags` person properties: at most this many keys, each value at most this long (plan P2 "Edge limits"); the rest ignored. */
export const MAX_PERSON_PROPERTIES = 50;
export const MAX_PERSON_VALUE = 1024;

const dec = new TextDecoder();
const enc = new TextEncoder();
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, max = 512): string | null => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);
const size = (v: unknown): number => enc.encode(JSON.stringify(v) ?? "").byteLength;

type Route =
  | { kind: "v0" | "v1" | "flags" | "defs" | "m" }
  | { kind: "config"; token: string; js: boolean };

const V0 = new Set(CAPTURE_V0_PATHS.flatMap((p) => [p, p.replace(/\/$/, "")]));
const DEFS = new Set(LOCAL_EVAL_PATHS.flatMap((p) => [p, `${p}/`]));

/** The P2 route a path names, or null (→ 404, counted `not_found`). */
export function matchRoute(path: string): Route | null {
  if (V0.has(path)) return { kind: "v0" };
  if (path === CAPTURE_V1_PATH || path === `${CAPTURE_V1_PATH}/`) return { kind: "v1" };
  if (DEFS.has(path)) return { kind: "defs" };
  if (path === "/flags" || path === "/flags/") return { kind: "flags" };
  if (path === "/v1/m") return { kind: "m" };
  const c = /^\/array\/([^/]{1,200})\/config(\.js)?$/.exec(path);
  if (c) {
    try {
      return { kind: "config", token: decodeURIComponent(c[1]!), js: !!c[2] };
    } catch {
      return null;
    }
  }
  return null;
}

const GET_ROUTES = new Set(["defs", "config"]);

/** `/flags` person properties within the edge limits, and how many were left out. */
export function capPersonProperties(v: unknown): { props: Record<string, unknown>; ignored: number } {
  const props: Record<string, unknown> = {};
  let ignored = 0;
  if (!isObj(v)) return { props, ignored };
  let n = 0;
  for (const [k, x] of Object.entries(v)) {
    const ok = typeof x === "string" ? x.length <= MAX_PERSON_VALUE : typeof x === "number" || typeof x === "boolean" || x === null || size(x) <= MAX_PERSON_VALUE;
    if (n >= MAX_PERSON_PROPERTIES || !ok || k.length > 200) {
      ignored++;
      continue;
    }
    props[k] = x;
    n++;
  }
  return { props, ignored };
}

export function analyticsRoutes(core: GateCore) {
  const badKey = core.badKey;

  /**
   * A PostHog capture's WireError → answer, counting `n` items of analytics against `num` (0: no project known yet).
   * Over a cap (`too_many_events`, `too_large`) it is 413, counted here on every path, and a resend counts again where
   * it lands: an over-count, never a hole in the ledger (H-P2-3). P3 step 0 probed the senders
   * (`scripts/telemetry-v0-probe.ts`): a raw sender and posthog-python (8.x sends on v1) never send a refused batch
   * again; posthog-js sends a refused > 1 MB body again unchanged (it reads the 413 as a network failure), refused and
   * counted each time, and its client rate limit (a burst of 100) keeps it from ever reaching 1001 events; only
   * @posthog/core's old v0 sender (posthog-node ≤ 5) halves and resends.
   */
  function wireRefusal(e: unknown, num: number, headers: Record<string, string>): Response {
    const code = e instanceof WireError ? e.code : "malformed";
    const overCap = code === "too_many_events" || code === "too_large";
    core.drop(num, "analytics", overCap || code === "unsupported_encoding" ? code : "malformed", e instanceof TooManyEvents ? e.count : 1);
    if (code === "too_many_events") return problem(413, "too_many_events", `at most ${MAX_ANALYTICS_EVENTS} events in one request`, headers);
    if (code === "too_large" || code === "unsupported_encoding") return bodyProblem(code as BodyError, headers, MAX_DECOMPRESSED_BYTES);
    return problem(400, "malformed", e instanceof WireError ? e.message : "malformed body", headers);
  }

  /** A capture body that could not be read: counted as `wireRefusal` counts, one unit (its events are unknowable). */
  function bodyRefusal(error: BodyError, num: number, headers: Record<string, string>): Response {
    core.drop(num, "analytics", error);
    return bodyProblem(error, headers);
  }

  /**
   * The answer to a PostHog capture whose events were taken, dropped or refused. Always 200: posthog-node's v0 sender
   * and posthog-python retry a 429 or 5xx (3 times, 3 s apart) and would replay events the gate already counted, while
   * posthog-js never retries a 4xx and stops sending events for 60 s on `quota_limited: ["events"]` in a 200 body. So
   * back-pressure is `quota_limited` with `Retry-After` on both captures (posthog-js and `@mue/telemetry` back off on
   * them), and on v1 also a per-event `drop`, which @posthog/core's sender never retries (`retry` is never answered:
   * the gate has already counted the event). `body` is the route's own answer (v0 `{status: 1}`, v1 its results).
   */
  function captureAnswer(refusals: Refusal[], headers: Record<string, string>, body: Record<string, unknown> = { status: 1 }): Response {
    if (!refusals.length) return json(200, body, headers);
    return json(200, { ...body, quota_limited: ["events"] }, { ...headers, "retry-after": retryAfter(refusals) });
  }

  // ---- capture v0: /e/, /i/v0/e/, /batch/, /capture/ ----
  async function captureV0(req: Request, url: URL, ctx: WaitUntil | undefined, ip: string | null): Promise<Response> {
    const s = await core.config();
    if (!s) return unconfigured();
    const origin = req.headers.get("origin");
    // gzip arrives as raw gzip (posthog-js sends no Content-Encoding; the magic says it): parseCaptureV0 inflates it
    // with its 4 MB bomb guard. Any other Content-Encoding is undone here under the same caps.
    const ce = (req.headers.get("content-encoding") ?? "").trim().toLowerCase();
    const raw = ce === "" || ce === "identity" || ce === "gzip" || ce === "x-gzip" ? await readBody(req, MAX_BODY_BYTES, { decode: false }) : await readBody(req, MAX_DECOMPRESSED_BYTES, { rawCap: MAX_BODY_BYTES });
    const qEntry = s.byKey.get(url.searchParams.get("token") ?? "");
    if ("error" in raw) return bodyRefusal(raw.error, qEntry?.project.num ?? 0, {});
    let batch: Awaited<ReturnType<typeof parseCaptureV0>>;
    try {
      batch = await parseCaptureV0(raw.bytes, req.headers.get("content-type"), url);
    } catch (e) {
      const t = e instanceof TooManyEvents && e.token ? s.byKey.get(e.token) : qEntry;
      return wireRefusal(e, t?.project.num ?? 0, t && originAllowed(origin, allowedFor(t)) ? cors(origin) : {});
    }
    if (!batch.token) return problem(401, "no_key", "no project key: the body's api_key or token, or ?token=");
    const entry = s.byKey.get(batch.token);
    if (!entry) return problem(401, "unknown_key", "unknown or revoked key");
    const p = entry.project;
    const n = batch.events.length + batch.invalid;
    if (isSecret(entry)) return badKey(p.num, "analytics", n);
    if (!originAllowed(origin, allowedFor(entry))) {
      core.drop(p.num, "analytics", "bad_origin", n);
      return problem(403, "bad_origin", "this origin may not send with this key");
    }
    const headers = cors(origin);
    core.drop(p.num, "analytics", "malformed", batch.invalid);
    // posthog-js's `?ip=1`: the connection's address may stand for a user without an id (hashed, never kept).
    const hashIp = url.searchParams.get("ip") === "1" ? ip : null;
    const accepted: IngestAnalytics[] = [];
    const kept: ForwardEvent[] = [];
    const refusals: Refusal[] = [];
    for (const e of batch.events) {
      const r = await core.admitAnalytics(entry, s, size(e), () => draftFromPosthog(e, core.now()), "posthog", hashIp);
      if (r.accepted) accepted.push(r.accepted);
      if (r.forward) kept.push(r.forward);
      if (r.refused) refusals.push(r.refused);
    }
    for (const a of accepted) core.enqueue("analytics", p.num, a);
    // S2: what was stored (normalised, capped, scrubbed), never the raw body.
    core.forwardPosthog(p, kept.length, url.pathname, (key) => posthogV0Batch(kept, key, isoTime(batch.sentAt)), ctx);
    core.kick(ctx);
    return captureAnswer(refusals, headers);
  }

  // ---- capture v1: /i/v1/analytics/events (posthog-node 6) ----
  async function captureV1(req: Request, url: URL, ctx: WaitUntil | undefined): Promise<Response> {
    const s = await core.config();
    if (!s) return unconfigured();
    const origin = req.headers.get("origin");
    // The key rides outside the body: checked before the body is read or inflated.
    const k = bearerOrQuery(req, url, "token");
    if (k.mismatch) return problem(401, "key_mismatch", "the keys this request names disagree");
    if (!k.key) return problem(401, "no_key", "no project key: Authorization: Bearer <token>");
    const entry = s.byKey.get(k.key);
    if (!entry) return problem(401, "unknown_key", "unknown or revoked key");
    const p = entry.project;
    if (isSecret(entry)) return badKey(p.num, "analytics");
    const allowed = originAllowed(origin, allowedFor(entry));
    const headers = allowed ? cors(origin) : {};
    const raw = await readBody(req, MAX_BODY_BYTES, { decode: false });
    if ("error" in raw) return bodyRefusal(raw.error, p.num, headers);
    let batch: Awaited<ReturnType<typeof parseCaptureV1>>;
    try {
      batch = await parseCaptureV1(raw.bytes, req.headers.get("content-encoding"), `Bearer ${k.key}`, url);
    } catch (e) {
      return wireRefusal(e, p.num, headers);
    }
    const n = batch.events.length + batch.invalid;
    if (!allowed) {
      core.drop(p.num, "analytics", "bad_origin", n);
      return problem(403, "bad_origin", "this origin may not send with this key");
    }
    core.drop(p.num, "analytics", "malformed", batch.invalid);
    const results: Record<string, V1Code> = {};
    const accepted: IngestAnalytics[] = [];
    const kept: ForwardEvent[] = [];
    const refusals: Refusal[] = [];
    for (const e of batch.events) {
      const r = await core.admitAnalytics(entry, s, size(e), () => draftFromPosthog(e, core.now()), "posthog", null);
      if (r.accepted) accepted.push(r.accepted);
      if (r.forward) kept.push(r.forward);
      if (r.refused) refusals.push(r.refused);
      if (typeof e.uuid === "string") results[e.uuid] = r.accepted ? "ok" : "drop";
    }
    for (const a of accepted) core.enqueue("analytics", p.num, a);
    core.forwardPosthog(p, kept.length, CAPTURE_V1_PATH, () => posthogV1Batch(kept, isoTime(batch.sentAt), batch.historicalMigration), ctx);
    core.kick(ctx);
    return captureAnswer(refusals, headers, v1Result(results));
  }

  /** Flags for one user at the edge: the config's definitions, the key's environment; never a request to Mue. */
  async function evaluate(s: Loaded, entry: KeyEntry, body: Record<string, unknown>): Promise<Record<string, FlagResult> | null> {
    const did = body["distinct_id"];
    const id = typeof did === "string" && did ? cutText(did, 200) : typeof did === "number" && Number.isFinite(did) ? String(did) : null;
    if (!id) return null;
    const { props, ignored } = capPersonProperties(body["person_properties"]);
    core.drop(entry.project.num, "analytics", "trimmed", ignored);
    let results = await core.evalFlags(s, entry.project, id, entry.key.environment, props);
    const only = Array.isArray(body["flag_keys_to_evaluate"]) ? body["flag_keys_to_evaluate"] : Array.isArray(body["flag_keys"]) ? body["flag_keys"] : null;
    if (only) {
      const want = new Set(only.filter((x): x is string => typeof x === "string"));
      results = Object.fromEntries(Object.entries(results).filter(([key]) => want.has(key)));
    }
    return results;
  }

  // ---- /flags/?v=2 (posthog-js) and ?v=4 (posthog-node): answered at the edge ----
  async function flags(req: Request, url: URL): Promise<Response> {
    const origin = req.headers.get("origin");
    const s = await core.config();
    // No config ever fetched: no flags and the error bit, so PostHog SDKs keep their defaults.
    if (!s) return json(200, flagsV2Error(), cors(origin));
    const raw = await readBody(req, MAX_BODY_BYTES);
    if ("error" in raw) return bodyProblem(raw.error, {});
    let body: unknown;
    try {
      body = await decodeV0(raw.bytes, req.headers.get("content-type"), url);
    } catch (e) {
      return problem(e instanceof WireError && e.code === "too_large" ? 413 : 400, "malformed", "the body is {token, distinct_id, person_properties?}");
    }
    if (!isObj(body)) return problem(400, "malformed", "the body is {token, distinct_id, person_properties?}");
    const token = str(body["token"]) ?? str(body["api_key"]) ?? str(url.searchParams.get("token"));
    if (!token) return problem(401, "no_key", "no project key: the body's token");
    const entry = s.byKey.get(token);
    if (!entry) return problem(401, "unknown_key", "unknown or revoked key");
    if (!originAllowed(origin, allowedFor(entry))) return problem(403, "bad_origin", "this origin may not ask with this key");
    const headers = cors(origin);
    if (body["disable_flags"] === true) return json(200, flagsV2Response({}, hexId()), headers);
    const results = await evaluate(s, entry, body);
    if (!results) return problem(400, "malformed", "distinct_id is required", headers);
    return json(200, flagsV2Response(results, hexId()), headers);
  }

  // ---- local-evaluation definitions (posthog-node's poller): a flags_secret key only ----
  async function definitions(req: Request, url: URL): Promise<Response> {
    const s = await core.config();
    if (!s) return unconfigured();
    const bearer = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!bearer) return problem(401, "no_key", "definitions need Authorization: Bearer <flags secret>");
    const entry = s.byKey.get(bearer);
    if (!entry) return problem(401, "unknown_key", "unknown or revoked key");
    if (!isSecret(entry)) {
      core.drop(entry.project.num, "other", "bad_key");
      return problem(401, "bad_key", "definitions are read with the project's flags secret, never its public key");
    }
    const token = url.searchParams.get("token");
    if (token && s.byKey.get(token)?.project.num !== entry.project.num) return problem(401, "wrong_project", "the token names another project");
    const p = entry.project;
    const env = entry.key.environment;
    const etag = `"${encodeURIComponent(s.config.version)}.${p.num}.${encodeURIComponent(env ?? "")}"`;
    // Server-side only: no CORS headers, so no browser page can read them.
    if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
    return json(200, posthogDefinitionsBody(core.flagsOf(p), env), { etag });
  }

  // ---- /array/<token>/config (JSON) and config.js (posthog-js with site apps) ----
  async function remote(req: Request, token: string, js: boolean): Promise<Response> {
    const s = await core.config();
    if (!s) return unconfigured();
    const entry = s.byKey.get(token);
    if (!entry) return problem(401, "unknown_key", "unknown or revoked key");
    if (isSecret(entry)) return badKey(entry.project.num, "other");
    const origin = req.headers.get("origin");
    if (!originAllowed(origin, allowedFor(entry))) return problem(403, "bad_origin", "this origin may not use this key");
    const cfg = remoteConfig(token);
    if (!js) return json(200, cfg, cors(origin));
    const body = `(function(){var w=window;w._POSTHOG_REMOTE_CONFIG=w._POSTHOG_REMOTE_CONFIG||{};w._POSTHOG_REMOTE_CONFIG[${JSON.stringify(token)}]={config:${JSON.stringify(cfg)},siteApps:[]};})();`;
    return new Response(body, { status: 200, headers: { "content-type": "application/javascript", ...cors(origin) } });
  }

  /** `/v1/m` keys: Bearer or `?key=`. */
  function leanKey(s: Loaded, req: Request, url: URL): KeyEntry | Response {
    const k = bearerOrQuery(req, url);
    if (k.mismatch) return problem(401, "key_mismatch", "the keys this request names disagree");
    if (!k.key) return problem(401, "no_key", "no public key: Authorization: Bearer <key> or ?key=");
    return s.byKey.get(k.key) ?? problem(401, "unknown_key", "unknown or revoked key");
  }

  async function jsonBody(req: Request, num: number, category: string, headers: Record<string, string>): Promise<unknown | Response> {
    const raw = await readBody(req, MAX_BODY_BYTES);
    if ("error" in raw) {
      core.drop(num, category, raw.error);
      return bodyProblem(raw.error, headers);
    }
    try {
      return JSON.parse(dec.decode(raw.bytes)) as unknown;
    } catch {
      core.drop(num, category, "malformed");
      return problem(400, "malformed", "the body is not JSON", headers);
    }
  }

  // ---- POST /v1/m (one body = one item) ----
  async function metrics(req: Request, url: URL, ctx: WaitUntil | undefined): Promise<Response> {
    const s = await core.config();
    if (!s) return unconfigured();
    const entry = leanKey(s, req, url);
    if (entry instanceof Response) return entry;
    const p = entry.project;
    if (isSecret(entry)) return badKey(p.num, "metric");
    const origin = req.headers.get("origin");
    if (!originAllowed(origin, allowedFor(entry))) {
      core.drop(p.num, "metric", "bad_origin");
      return problem(403, "bad_origin", "this origin may not send with this key");
    }
    const headers = cors(origin);
    const body = await jsonBody(req, p.num, "metric", headers);
    if (body instanceof Response) return body;
    if (!isObj(body) || !Array.isArray(body["rows"])) {
      core.drop(p.num, "metric", "malformed");
      return problem(400, "malformed", "the body is {release?, environment?, rows: [...]}", headers);
    }
    const parsed = core.cut(s, p.num, () => parseMetricsBatch(body, core.now(), metricSplit(p.split_by_flag, core.flagsOf(p))));
    if (!parsed.rows.length && (body["rows"] as unknown[]).length) {
      // Rows were sent and none could be read (each counted trimmed): the body itself is lost, and counted.
      core.drop(p.num, "metric", "trimmed", parsed.trimmed);
      core.drop(p.num, "metric", "malformed");
      return json(200, { accepted: 0, trimmed: parsed.trimmed }, headers);
    }
    const r = core.admitMetrics(entry, s, parsed);
    if (r.refused) return json(429, { accepted: 0, refused: 1 }, { ...headers, "retry-after": retryAfter([r.refused]) });
    if (r.accepted && r.accepted.rows.length) {
      core.enqueue("metrics", p.num, r.accepted);
      core.kick(ctx);
    }
    return json(200, { accepted: r.accepted?.rows.length ?? 0, trimmed: parsed.trimmed }, headers);
  }

  return {
    /** The response for a P2 path, or null when the path is not one (the caller answers 404). */
    async handle(req: Request, url: URL, ctx: WaitUntil | undefined, ip: string | null): Promise<Response | null> {
      const r = matchRoute(url.pathname);
      if (!r) return null;
      if (req.method === "OPTIONS") return core.preflight(req, url, null);
      const get = GET_ROUTES.has(r.kind);
      if (req.method !== (get ? "GET" : "POST")) return problem(405, "method_not_allowed", get ? "GET only" : "POST only", { allow: get ? "GET, OPTIONS" : "POST, OPTIONS" });
      switch (r.kind) {
        case "v0": return captureV0(req, url, ctx, ip);
        case "v1": return captureV1(req, url, ctx);
        case "flags": return flags(req, url);
        case "defs": return definitions(req, url);
        case "config": return remote(req, r.token, r.js);
        case "m": return metrics(req, url, ctx);
      }
    },
  };
}
