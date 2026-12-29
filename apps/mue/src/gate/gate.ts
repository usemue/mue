// Provenance: Mue's own edge handler (plan D3, D9, D12, "Wire surface (gate)", P2 "Wire surface additions (gate)";
// docs/telemetry-wire.md). The envelope endpoint, `X-Sentry-Auth` / `sentry_key` auth, the `tunnel` path,
// `Retry-After` and `X-Sentry-Rate-Limits` are the public behaviour the MIT-licensed sentry-javascript and
// sentry-python transports expect from an ingest host (their transport and rate-limit parsing code); the `feedback` /
// `user_report` items and the `contexts.flags = {values: [{flag, result}]}` shape the gate stamps on error events are
// those of the MIT-licensed @sentry/core 10.78.0 (`captureFeedback`; `utils/featureFlags.js`
// `_INTERNAL_copyFlagsFromScopeToEvent` / `_INTERNAL_insertToFlagBuffer`); CORS per the Fetch standard; Compression
// Streams per WHATWG; signing per Standard Webhooks. The PostHog routes are in analytics-routes.ts. Written for Mue; no
// FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was consulted (A12). Web APIs only: one `fetch`
// handler for Bun (gate-main.ts) and Workers (worker.ts).
import type { ForwardEvent } from "../telemetry/a-to-posthog.ts";
import { distinctHash, finishAnalytics, MAX_EVENT_BYTES, userKey, type AnalyticsDraft } from "../telemetry/analytics.ts";
import { categoryOf, eventsToEnvelope, parseDsn, parseEnvelope, parseSentryAuth, payloadJson, rateLimitHeader, serializeEnvelope, WireError, type Dsn, type Envelope } from "../telemetry/envelope.ts";
import type { TelemetryEvent } from "../telemetry/event.ts";
import { contactHash, feedbackFromItem, feedbackFromUserReport, finishFeedback, type FeedbackDraft } from "../telemetry/feedback.ts";
import { fingerprint } from "../telemetry/fingerprint.ts";
import { cleanFlags, evaluateAll, MAX_FLAGS_PER_PROJECT, type FlagDef, type FlagResult } from "../telemetry/flags.ts";
import { metricTokens, type MetricRow } from "../telemetry/metrics.ts";
import { hexId, normalizeEvent, safeText, withCutRules } from "../telemetry/normalize.ts";
import {
  dropName, GATE_CONFIG_PATH, GATE_HEADER, GATE_VERSION, GATE_VERSION_HEADER, INGEST_PATH, MAX_BATCH_ANALYTICS, MAX_BATCH_BYTES, MAX_BATCH_EVENTS, MAX_BATCH_FEEDBACK,
  MAX_BATCH_METRICS, MAX_CLIENT_QUANTITY, MAX_DROP_ROWS, MAX_HINT_ROWS,
  type AnalyticsWire, type DropRow, type GateConfig, type GateProject, type IngestAnalytics, type IngestAnswer, type IngestEvent, type IngestFeedback, type IngestMetrics,
} from "../telemetry/protocol.ts";
import { scrubber, scrubItem, withoutUserIds, type Scrubber } from "../telemetry/scrub.ts";
import { signedHeaders } from "../telemetry/sign.ts";
import { analyticsRoutes } from "./analytics-routes.ts";
import { bodyProblem, cors, CORS_ALLOW_HEADERS, json, MAX_ITEM_BYTES, originAllowed, problem, readBody } from "./http.ts";

export { MAX_BODY_BYTES, MAX_ITEM_BYTES, readBody } from "./http.ts";

/** The gate's environment. Everything secret lives here and only here: bundles hold a public key and the gate's host. */
export interface GateEnv {
  /** Mue's URL; never shown to an SDK. */
  MUE_GATE_UPSTREAM: string;
  /** `tg_…`, sent as `mue-gate-id`. */
  MUE_GATE_ID: string;
  /** `whsec_…`: signs every request to Mue. */
  MUE_GATE_SECRET: string;
  /**
   * Dual-forward (S2): JSON `{"<project slug>": "<upstream Sentry DSN>"}` (P1's form) or `{"<project slug>": {"sentry"?:
   * "<DSN>", "posthog"?: {"host": "<https://…>", "key": "<project api key>"}}}`; off when unset.
   */
  MUE_GATE_FORWARD?: string;
}

export type Fetch = (req: Request) => Promise<Response>;

export interface GateOptions {
  /** Test-only (B8's no-scrub and client-only arms). Never read from the environment: production always scrubs. */
  scrub?: boolean;
  now?: () => number;
  fetch?: Fetch;
  /** Called with the exact bytes dual-forwarded and their target (a Sentry DSN, or the PostHog URL posted to; B7, B16). */
  onForward?: (bytes: Uint8Array, target: string) => void;
  /** Bytes of items held while Mue is slow (default 32 MB; the Worker entry passes 16 MB, an isolate's memory is small). */
  maxQueueBytes?: number;
  /** Where operator warnings go, at most one a minute per kind (default `console.error`). */
  warn?: (line: string) => void;
  /** How long a request to Mue or a dual-forward upstream may take (default 10 s; tests shorten it). */
  fetchTimeoutMs?: number;
}

export interface WaitUntil {
  waitUntil(p: Promise<unknown>): void;
}

export interface Gate {
  /** `ip`: the connection's address, which the host knows and the request does not (an SDK's `{{auto}}` user IP). */
  fetch(req: Request, ctx?: WaitUntil, ip?: string | null): Promise<Response>;
  /** Post everything queued and every pending drop count, and wait for it (the Bun entry's 10 s tick and its stop). */
  flush(): Promise<void>;
}

const CONFIG_TTL_MS = 30_000;
/** With no config yet, a failing Mue is asked again at most this often. */
const CONFIG_RETRY_MS = 1_000;
const REPORT_EVERY_MS = 10_000;
/** Bytes of items held while Mue is slow; beyond it they are dropped and counted, so a stalled Mue cannot exhaust memory. */
const MAX_QUEUE_BYTES = 32 * 1024 * 1024;
const MAX_INFLIGHT = 4;
/** Dual-forward posts in flight; past it a forward is dropped and counted (`forward_backlog`). */
const MAX_FORWARDS = 8;
/** Every request to Mue or to a dual-forward upstream gives up after this: a hung upstream cannot hold the queue. */
const FETCH_TIMEOUT_MS = 10_000;
/** The longest `Retry-After` the gate waits before its one retry (a Worker's `waitUntil` lasts about 30 s). */
const MAX_RETRY_WAIT_MS = 5_000;
const WARN_EVERY_MS = 60_000;
const MAX_BUCKETS = 50_000;
/** Flag answers kept per config for stamping error events (by project, environment and user). */
const MAX_FLAG_CACHE = 10_000;
/** `contexts.flags.values` entries an error event keeps (plan P2 "Edge limits"). */
export const MAX_EVENT_FLAGS = 50;

const enc = new TextEncoder();

/** Frames from browser extensions: the app's users' add-ons, not the app. */
const EXTENSION_FRAME = /^(?:chrome|moz|safari|safari-web|ms-browser|edge)-extension:\/\//i;
/** Crawlers that run pages' scripts and report errors nobody can act on. Headless browsers are not here: B1 drives one. */
const CRAWLER_UA = /\b(?:googlebot|adsbot-google|mediapartners-google|bingbot|bingpreview|slurp|duckduckbot|baiduspider|yandex(?:bot|images|mobilebot)|sogou|exabot|facebot|facebookexternalhit|ia_archiver|ahrefsbot|semrushbot|mj12bot|petalbot|applebot|gptbot|ccbot|bytespider|dotbot|rogerbot|seznambot|qwantify)\b/i;

export interface KeyEntry {
  project: GateProject;
  key: GateProject["keys"][number];
}

export interface Loaded {
  config: GateConfig;
  etag: string | null;
  byKey: Map<string, KeyEntry>;
  scrubbers: Map<number, Scrubber>;
  /** Flag answers for error stamping, by project, environment and user: dropped with the config they were computed from. */
  flagCache: Map<string, Promise<Record<string, FlagResult>>>;
}

interface Bucket {
  tokens: number;
  at: number;
}

interface DirectiveState {
  retryUntil: Map<string, number>;
  /** Per public key (D3 per key): category → until. Only keys Mue named; dropped when they expire. */
  keyRetryUntil: Map<string, Map<string, number>>;
  fpUntil: Map<string, number>;
}

/** What rides the queue to Mue: one item of a batch list, JSON-encoded once. */
export type ItemKind = "event" | "analytics" | "feedback" | "metrics";
/** The drop category an item counts under when it is lost on the way to Mue. */
const KIND_CATEGORY: Record<ItemKind, string> = { event: "error", analytics: "analytics", feedback: "feedback", metrics: "metric" };
const KIND_LIST: Record<ItemKind, string> = { event: "events", analytics: "analytics", feedback: "feedback", metrics: "metrics" };
const KIND_LIMIT: Record<ItemKind, number> = { event: MAX_BATCH_EVENTS, analytics: MAX_BATCH_ANALYTICS, feedback: MAX_BATCH_FEEDBACK, metrics: MAX_BATCH_METRICS };

interface Queued {
  kind: ItemKind;
  project: number;
  json: string;
  bytes: number;
}

/** A back-pressure refusal: the SDK is told to wait. */
export interface Refusal {
  seconds: number;
  reason: string;
  category: string;
}

/** One item through the gate's checks: taken, refused for back-pressure, or dropped (counted) for `dropped`. */
export interface Admitted<T> {
  accepted?: T;
  refused?: Refusal;
  dropped?: string;
}

/** What the PostHog / metrics routes (analytics-routes.ts) use of the gate's state. */
export interface GateCore {
  now(): number;
  config(): Promise<Loaded | null>;
  drop(project: number, category: string, reason: string, count?: number): void;
  /** `forward`: what the dual-forward sends for an accepted event (the stored event, its ids scrubbed). */
  admitAnalytics(entry: KeyEntry, s: Loaded, bytes: number, build: () => { draft: AnalyticsDraft; trimmed: number }, wire: AnalyticsWire, ip: string | null): Promise<Admitted<IngestAnalytics> & { forward?: ForwardEvent }>;
  admitFeedback(entry: KeyEntry, s: Loaded, parsed: { draft: FeedbackDraft; trimmed: number } | null, wire: IngestFeedback["wire"]): Promise<Admitted<IngestFeedback>>;
  admitMetrics(entry: KeyEntry, s: Loaded, parsed: { rows: MetricRow[]; trimmed: number; read: number }): Admitted<IngestMetrics>;
  enqueue(kind: ItemKind, project: number, item: unknown): void;
  kick(ctx: WaitUntil | undefined): void;
  flagsOf(project: GateProject): FlagDef[];
  /** `fn` (a synchronous parse) with project `num`'s scrubber as the rules its cuts scrub with (`withCutRules`). */
  cut<T>(s: Loaded, num: number, fn: () => T): T;
  evalFlags(s: Loaded, project: GateProject, distinctId: string, environment: string | null, props?: Record<string, unknown>): Promise<Record<string, FlagResult>>;
  /** A flags secret on a capture route: `n` items of `category` counted `bad_key`, 401. */
  badKey(num: number, category: string, n?: number): Response;
  /** Forward a PostHog body built for the upstream's key (`build(key)`), counting `n` analytics events if it cannot go. */
  forwardPosthog(project: GateProject, n: number, path: string, build: (key: string) => string, ctx: WaitUntil | undefined): void;
  preflight(req: Request, url: URL, pathNum: number | null): Promise<Response>;
}

/** No key config fetched yet. */
export const unconfigured = () => problem(503, "gate_unconfigured", "the gate has no key configuration yet; retry shortly", { "retry-after": "5" });
/** The longest wait among back-pressure refusals, and its `Retry-After` (whole seconds, at least 1). */
const worst = (refusals: Refusal[]): Refusal => refusals.reduce((a, b) => (b.seconds > a.seconds ? b : a));
export const retryAfter = (refusals: Refusal[]): string => String(Math.max(1, Math.ceil(worst(refusals).seconds)));

export const allowedFor = (e: KeyEntry): string[] => [...e.project.allowed_origins, ...e.key.allowed_origins];
/** A `flags_secret` key only reads flag definitions and answers flags; it is refused (`bad_key`) on every capture route. */
export const isSecret = (e: KeyEntry): boolean => e.key.kind === "flags_secret";

function fromExtension(ev: TelemetryEvent): boolean {
  for (const ex of ev.exception?.values ?? []) {
    for (const f of ex.stacktrace?.frames ?? []) if (EXTENSION_FRAME.test(f.filename ?? "") || EXTENSION_FRAME.test(f.abs_path ?? "")) return true;
  }
  return false;
}

function eventUserAgent(ev: TelemetryEvent): string {
  for (const [k, v] of Object.entries(ev.request?.headers ?? {})) if (k.toLowerCase() === "user-agent") return v;
  return "";
}

/**
 * The connection's address for an SDK's `{{auto}}` user IP: the socket peer, or, when that peer is a proxy on this
 * machine, the address the proxy appended last to `X-Forwarded-For` (the entries before it are the client's own words).
 * Mue's own per-client key (`clientOf`) reads it the same way.
 */
export function connectionIp(req: Request, peer: string | null): string | null {
  if (peer && !/^(127\.|::1$|::ffff:127\.)/.test(peer)) return peer;
  return req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || peer;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The event with `contexts.flags` set (a copy: the caller's event is never changed). */
function withFlags(ev: TelemetryEvent, flags: Record<string, unknown>): TelemetryEvent {
  const contexts = { ...(ev.contexts ?? {}) } as NonNullable<TelemetryEvent["contexts"]>;
  contexts["flags"] = flags;
  return { ...ev, contexts };
}

export function createGate(env: GateEnv, opts: GateOptions = {}): Gate {
  const now = opts.now ?? (() => Date.now());
  const doFetch: Fetch = opts.fetch ?? ((r) => fetch(r));
  const maxQueueBytes = opts.maxQueueBytes ?? MAX_QUEUE_BYTES;
  const timeout = () => AbortSignal.timeout(opts.fetchTimeoutMs ?? FETCH_TIMEOUT_MS);
  const warned = new Map<string, number>();
  /** One stderr line a minute per kind: an operator sees a revoked secret or a down Mue without a flood. */
  function warn(kind: string, line: string) {
    const t = now();
    if (t - (warned.get(kind) ?? -Infinity) < WARN_EVERY_MS) return;
    warned.set(kind, t);
    (opts.warn ?? ((l: string) => console.error(l)))(`mue-gate: ${line}`);
  }
  const upstreamHeaders = (): Record<string, string> => ({ [GATE_HEADER]: env.MUE_GATE_ID, [GATE_VERSION_HEADER]: GATE_VERSION });
  const scrubOn = opts.scrub !== false;
  const upstream = env.MUE_GATE_UPSTREAM.replace(/\/+$/, "");
  if (!upstream || !env.MUE_GATE_ID || !env.MUE_GATE_SECRET) throw new Error("mue-gate needs MUE_GATE_UPSTREAM, MUE_GATE_ID and MUE_GATE_SECRET");
  const forwards = parseForwards(env.MUE_GATE_FORWARD);

  // ---- key config (D3): cached 30 s with its ETag; the last good one is kept while Mue is unreachable ----
  let loaded: Loaded | null = null;
  let checkedAt = -Infinity;
  let loading: Promise<void> | null = null;

  async function load(): Promise<void> {
    try {
      const headers: Record<string, string> = { ...upstreamHeaders(), ...(await signedHeaders(env.MUE_GATE_SECRET, "")) };
      if (loaded?.etag) headers["if-none-match"] = loaded.etag;
      const res = await doFetch(new Request(upstream + GATE_CONFIG_PATH, { headers, signal: timeout() }));
      if (res.status === 200) {
        const c = (await res.json()) as GateConfig;
        if (c && Array.isArray(c.projects)) loaded = index(c, res.headers.get("etag"));
      } else {
        if (res.status !== 304) warn("config", `config fetch answered ${res.status} ${await problemCode(res)}${loaded ? " (keeping the last good config)" : ""}`);
        else await res.body?.cancel();
      }
    } catch (e) {
      // unreachable or unreadable: keep the last good config (or none → 503)
      warn("config", `config fetch failed: ${e instanceof Error ? e.name : "error"}${loaded ? " (keeping the last good config)" : ""}`);
    }
    checkedAt = now();
  }

  function index(config: GateConfig, etag: string | null): Loaded {
    const byKey = new Map<string, KeyEntry>();
    const scrubbers = new Map<number, Scrubber>();
    for (const project of config.projects) {
      for (const key of project.keys ?? []) byKey.set(key.public_key, { project, key });
      scrubbers.set(project.num, scrubber(project.scrub ?? {}));
    }
    return { config, etag: etag ?? `"${config.version}"`, byKey, scrubbers, flagCache: new Map() };
  }

  /**
   * The event's user, pseudonymised before scrubbing (the scrubber blanks emails and truncates IPs, which would make
   * every email-only user one): `distinctHash` of its `userKey`, so every gate, wire and domain hashes a user alike. A
   * value the client's own scrubber replaced is skipped.
   */
  async function userHash(project: GateProject, ev: TelemetryEvent, ip: string | null | undefined): Promise<string | undefined> {
    const u = ev.user;
    const rawIp = u?.ip_address === "{{auto}}" ? ip ?? undefined : u?.ip_address;
    const who = userKey("id", u?.id) ?? userKey("email", u?.email) ?? userKey("ip", rawIp);
    if (!who || !project.user_salt) return undefined;
    return distinctHash(project.user_salt, who);
  }

  /**
   * The config is also the negative key cache: a key absent from a config fetched less than 30 s ago is refused
   * without asking Mue, so unknown or revoked keys never cost Mue more than one (conditional) fetch per 30 s.
   */
  async function config(): Promise<Loaded | null> {
    if (now() - checkedAt < (loaded ? CONFIG_TTL_MS : CONFIG_RETRY_MS)) return loaded;
    loading ??= load().finally(() => {
      loading = null;
    });
    await loading;
    return loaded;
  }

  // ---- drop counters, reported on the next ingest POST ----
  // Rows are named from fixed lists (`dropName`): a client report's own names become `other`, and past
  // MAX_DROP_ROWS rows new ones fold into one `overflow` row (project 0: Mue counts it as unknown), so drops never
  // crowd events out of a batch.
  const drops = new Map<string, DropRow>();
  /** Rows of `drops` with a `hint`: at most MAX_HINT_ROWS, the rest count in the row without one. */
  let hinted = 0;
  function drop(project: number, category: string, reason: string, count = 1, source: DropRow["source"] = "gate", hint?: string, hintV1?: string) {
    if (!(count > 0)) return;
    let n = dropName(source, category, reason);
    let k = `${project}\u0000${n.category}\u0000${n.reason}\u0000${source}`;
    if (hint !== undefined) {
      const hk = `${k}\u0000${hint}\u0000${hintV1 ?? ""}`;
      if (drops.has(hk) || hinted < MAX_HINT_ROWS) k = hk;
      else hint = undefined;
    }
    // Two rows are kept for the folds (one per source), so a report is never more than MAX_DROP_ROWS rows.
    if (!drops.has(k) && drops.size >= MAX_DROP_ROWS - 2) {
      project = 0;
      n = { category: "other", reason: "overflow" };
      k = `0\u0000other\u0000overflow\u0000${source}`;
      hint = undefined;
    }
    const row = drops.get(k);
    if (row) row.count += count;
    else {
      drops.set(k, { project, ...n, source, count, ...(hint !== undefined ? { hint, ...(hintV1 !== undefined ? { hint_v1: hintV1 } : {}) } : {}) });
      if (hint !== undefined) hinted++;
    }
  }

  // ---- buckets (per process / isolate, approximate; Mue's directives make the caps global) ----
  const keyBuckets = new Map<string, Bucket>();
  const fpBuckets = new Map<string, Bucket>();
  /** Analytics events (and `/v1/m` bodies) per key: `gate_limits.analytics`, apart from the errors' `gate_limits.key`. */
  const analyticsBuckets = new Map<string, Bucket>();

  /** Take one token; 0 when taken, else the seconds until one is there. */
  /** Take `cost` tokens (at most a minute's worth) from `id`'s bucket: 0, or the seconds until they are there. */
  function take(map: Map<string, Bucket>, id: string, perMinute: number, cost = 1): number {
    if (!(perMinute > 0)) return 0;
    const need = Math.min(cost, perMinute);
    const t = now();
    const rate = perMinute / 60_000;
    let b = map.get(id);
    if (b) {
      b.tokens = Math.min(perMinute, b.tokens + (t - b.at) * rate);
      b.at = t;
    } else {
      if (map.size >= MAX_BUCKETS) for (const [k, x] of map) if (t - x.at > 60_000) map.delete(k);
      if (map.size >= MAX_BUCKETS) map.clear();
      b = { tokens: perMinute, at: t };
      map.set(id, b);
    }
    if (b.tokens >= need) {
      b.tokens -= need;
      return 0;
    }
    return (need - b.tokens) / rate / 1000;
  }

  // ---- Mue's directives (D3), from every ingest answer ----
  const directives = new Map<number, DirectiveState>();
  function directiveOf(num: number): DirectiveState {
    let d = directives.get(num);
    if (!d) directives.set(num, (d = { retryUntil: new Map(), keyRetryUntil: new Map(), fpUntil: new Map() }));
    return d;
  }

  function applyAnswer(a: IngestAnswer) {
    if (!a || typeof a !== "object" || !a.directives || typeof a.directives !== "object") return;
    const t = now();
    for (const [num, d] of Object.entries(a.directives)) {
      if (!/^\d+$/.test(num) || !d || typeof d !== "object") continue;
      const s = directiveOf(Number(num));
      for (const [cat, secs] of Object.entries(d.retry_after ?? {})) if (typeof secs === "number" && secs > 0) s.retryUntil.set(cat, t + secs * 1000);
      for (const [key, kd] of Object.entries(d.keys && typeof d.keys === "object" ? d.keys : {})) {
        if (!kd || typeof kd !== "object" || key.length > 64) continue;
        for (const [cat, secs] of Object.entries(kd.retry_after ?? {})) {
          if (typeof secs !== "number" || !(secs > 0)) continue;
          let m = s.keyRetryUntil.get(key);
          if (!m) s.keyRetryUntil.set(key, (m = new Map()));
          m.set(cat, t + secs * 1000);
        }
      }
      if (s.keyRetryUntil.size > MAX_BUCKETS) s.keyRetryUntil.clear();
      for (const [hash, secs] of Object.entries(d.fingerprints ?? {})) if (typeof secs === "number" && secs > 0) s.fpUntil.set(hash, t + secs * 1000);
      if (s.fpUntil.size > MAX_BUCKETS) for (const [h, until] of s.fpUntil) if (until <= t) s.fpUntil.delete(h);
    }
  }

  /** Mue's active `retry_after` quotas for a project and the key used, as `X-Sentry-Rate-Limits` entries. */
  function activeLimits(num: number, key: string | null = null): { seconds: number; categories: string[]; reason: string }[] {
    const d = directives.get(num);
    if (!d) return [];
    const t = now();
    const out = new Map<string, number>();
    for (const [cat, until] of d.retryUntil) {
      if (until > t) out.set(cat, until);
      else d.retryUntil.delete(cat);
    }
    const mine = key ? d.keyRetryUntil.get(key) : undefined;
    if (mine) {
      for (const [cat, until] of mine) {
        if (until > t) out.set(cat, Math.max(until, out.get(cat) ?? 0));
        else mine.delete(cat);
      }
      if (!mine.size) d.keyRetryUntil.delete(key!);
    }
    return [...out].map(([cat, until]) => ({ seconds: (until - t) / 1000, categories: [cat], reason: "directive" }));
  }

  /** Until when Mue refuses this category for this key (its own directive or the project's), else 0. */
  function refusedUntil(d: DirectiveState, key: string, category: string): number {
    const t = now();
    const until = Math.max(d.retryUntil.get(category) ?? 0, d.keyRetryUntil.get(key)?.get(category) ?? 0);
    return until > t ? until : 0;
  }

  // ---- forwarding to Mue: batched, signed, retried once with the same webhook-id ----
  // One byte-bounded FIFO for every kind (errors, analytics, feedback, metric bodies), read from `head` so a deep
  // queue of small analytics items never costs a shift per item.
  let queue: Queued[] = [];
  let head = 0;
  let queuedBytes = 0;
  const running = new Set<Promise<void>>();
  let lastReport = -Infinity;
  const pending = () => queue.length - head;

  function enqueue(kind: ItemKind, project: number, item: unknown) {
    const s = JSON.stringify(item);
    const bytes = enc.encode(s).byteLength;
    if (queuedBytes + bytes > maxQueueBytes) {
      drop(project, KIND_CATEGORY[kind], "upstream_backlog");
      return;
    }
    queue.push({ kind, project, json: s, bytes });
    queuedBytes += bytes;
  }

  interface Batch { items: Queued[]; drops: DropRow[] }
  /** P1's `{events, drops}`, plus P2's lists when the batch holds any. */
  function batchBody(b: Batch): string {
    const lists: Record<ItemKind, string[]> = { event: [], analytics: [], feedback: [], metrics: [] };
    for (const q of b.items) lists[q.kind].push(q.json);
    let out = `{"events":[${lists.event.join(",")}],"drops":${JSON.stringify(b.drops)}`;
    for (const k of ["analytics", "feedback", "metrics"] as const) if (lists[k].length) out += `,"${KIND_LIST[k]}":[${lists[k].join(",")}]`;
    return `${out}}`;
  }

  /**
   * The drops first (at most MAX_DROP_ROWS small rows), then items in arrival order while they fit what is left of
   * MAX_BATCH_BYTES and their list's cap (100 events, 1000 analytics, 100 feedback, 100 metric bodies).
   */
  function nextBatch(): Batch {
    const rows = [...drops.values()];
    drops.clear();
    hinted = 0;
    const items: Queued[] = [];
    const counts: Record<ItemKind, number> = { event: 0, analytics: 0, feedback: 0, metrics: 0 };
    let bytes = enc.encode(batchBody({ items, drops: rows })).byteLength;
    while (head < queue.length) {
      const q = queue[head]!;
      if (counts[q.kind] >= KIND_LIMIT[q.kind]) break;
      // A new list adds `,"<name>":[]`.
      const extra = q.bytes + 1 + (q.kind !== "event" && counts[q.kind] === 0 ? KIND_LIST[q.kind].length + 6 : 0);
      // One item over the cap still goes alone (Mue refuses it and it is counted upstream_failed).
      if (items.length && bytes + extra > MAX_BATCH_BYTES) break;
      items.push(q);
      head++;
      counts[q.kind]++;
      queuedBytes -= q.bytes;
      bytes += extra;
    }
    if (head > 1024 && head * 2 > queue.length) {
      queue = queue.slice(head);
      head = 0;
    }
    return { items, drops: rows };
  }

  /**
   * One signed POST: `ok`, `retry` (a network failure, a timeout, a 409 or a 5xx: the same bytes may pass later, after
   * `wait` ms when the answer said `Retry-After`) or `refused` (any other answer: sending it again cannot help).
   */
  async function send(body: string, id: string): Promise<{ outcome: "ok" | "retry" | "refused"; wait: number }> {
    try {
      // Signed with the wall clock, not `opts.now`: Mue checks the timestamp against its own.
      const headers = { "content-type": "application/json", ...upstreamHeaders(), ...(await signedHeaders(env.MUE_GATE_SECRET, body, { id })) };
      const res = await doFetch(new Request(upstream + INGEST_PATH, { method: "POST", headers, body, signal: timeout() }));
      if (res.ok) {
        applyAnswer((await res.json().catch(() => null)) as IngestAnswer);
        return { outcome: "ok", wait: 0 };
      }
      const retry = res.status === 409 || res.status >= 500;
      const after = Number(res.headers.get("retry-after"));
      if (res.status === 409) await res.body?.cancel();
      else warn("ingest", `ingest answered ${res.status} ${await problemCode(res)}`);
      return { outcome: retry ? "retry" : "refused", wait: retry && after > 0 ? Math.min(after * 1000, MAX_RETRY_WAIT_MS) : 0 };
    } catch (e) {
      warn("ingest", `ingest failed: ${e instanceof Error ? e.name : "error"}`);
      return { outcome: "retry", wait: 0 };
    }
  }

  /**
   * Post a batch. A network failure, a timeout, a 409 or a 5xx is retried once with the same webhook-id (after the
   * answer's `Retry-After`, at most 5 s), then each item is counted `upstream_failed` in its own category. A failed
   * batch is never split and posted again in parts: against a failing Mue that multiplies the posts (2n − 1 for n
   * items) just when Mue is short of locks or connections. Mue refuses an item it cannot read on its own, never the
   * batch for it.
   */
  async function post(b: Batch): Promise<void> {
    if (b.drops.length) lastReport = now();
    const body = batchBody(b);
    const id = `msg_${hexId(12)}`;
    let r = await send(body, id);
    if (r.outcome === "retry") {
      if (r.wait) await new Promise((ok) => setTimeout(ok, r.wait));
      r = await send(body, id);
    }
    if (r.outcome === "ok") return;
    for (const d of b.drops) drop(d.project, d.category, d.reason, d.count, d.source, d.hint, d.hint_v1);
    for (const q of b.items) drop(q.project, KIND_CATEGORY[q.kind], "upstream_failed");
  }

  function start(forceReport: boolean) {
    while (running.size < MAX_INFLIGHT) {
      const reportDue = drops.size > 0 && (forceReport || now() - lastReport >= REPORT_EVERY_MS);
      if (!pending() && !reportDue) return;
      forceReport = false;
      const p: Promise<void> = post(nextBatch()).finally(() => {
        running.delete(p);
        start(false);
      });
      running.add(p);
    }
  }

  async function settle(): Promise<void> {
    while (running.size) await Promise.all([...running]);
  }

  /**
   * Start posting what is queued. On a Worker the posts ride `ctx.waitUntil`, so the SDK's answer never waits on Mue.
   * On Bun (no ctx) they run in the background too, rather than being awaited: a slow or failing Mue must not hold an
   * SDK's connection (a crash loop would pile up sockets), the process outlives the request, nothing the gate holds is
   * authoritative, and the Bun entry calls `flush()` before it stops.
   */
  function kick(ctx: WaitUntil | undefined) {
    start(false);
    if (ctx && running.size) ctx.waitUntil(settle());
  }

  // ---- dual-forward (S2): the scrubbed events, never for residency ca or forward blocked ----
  let forwarding = 0;
  /** One upstream POST, counted in `category` (`forward_failed`) when it fails; the caller checked the backlog. */
  function forwardPost(num: number, category: string, n: number, req: Request, ctx: WaitUntil | undefined) {
    forwarding++;
    const p = doFetch(req)
      .then(async (r) => {
        await r.body?.cancel();
        if (!r.ok) drop(num, category, "forward_failed", n);
      })
      .catch(() => drop(num, category, "forward_failed", n))
      .finally(() => forwarding--);
    if (ctx) ctx.waitUntil(p);
  }

  function forward(s: Loaded, project: GateProject, events: TelemetryEvent[], sdk: unknown, ctx: WaitUntil | undefined) {
    const f = forwards.get(project.slug)?.sentry;
    if (!f || !events.length) return;
    if (project.residency === "ca" || project.forward === "blocked") {
      drop(project.num, "error", "forward_blocked", events.length);
      return;
    }
    const e: Envelope = eventsToEnvelope(events, f.raw, new Date(now()));
    if (sdk && typeof sdk === "object") {
      // The envelope header's own `sdk` is client text outside every event: scrubbed here, like the event's.
      const h = sdk as Record<string, unknown>;
      const sc = scrubOn ? (s.scrubbers.get(project.num) ?? scrubber()) : null;
      const text = (v: unknown, max: number): string | null => {
        if (typeof v !== "string") return null;
        const cut = projectCut(s, project.num, () => safeText(v, max));
        return sc ? sc.text(cut) : cut;
      };
      const name = text(h["name"], 128);
      const version = text(h["version"], 64);
      if (name) e.header["sdk"] = { name, ...(version ? { version } : {}) };
    }
    const bytes = serializeEnvelope(e);
    const n = events.length;
    if (forwarding >= MAX_FORWARDS) {
      drop(project.num, "error", "forward_backlog", n);
      return;
    }
    opts.onForward?.(bytes, f.raw);
    const d = f.dsn;
    forwardPost(project.num, "error", n, new Request(`${d.protocol}://${d.host}${d.path}/api/${d.projectNum}/envelope/`, {
      method: "POST",
      headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${d.publicKey}, sentry_client=mue-gate/1` },
      body: bytes as BodyInit,
      signal: timeout(),
    }), ctx);
  }

  /**
   * PostHog dual-forward (A5, S2): the body `build` makes for the upstream's key (the admitted events as stored, by
   * `posthogV0Batch` / `posthogV1Batch` for the path they came in on), posted as JSON. Capture v1 carries the key as
   * `Authorization: Bearer`. Off unless configured; never for residency ca or forward blocked.
   */
  function forwardPosthog(project: GateProject, n: number, path: string, build: (key: string) => string, ctx: WaitUntil | undefined) {
    const f = forwards.get(project.slug)?.posthog;
    if (!f || !(n > 0)) return;
    if (project.residency === "ca" || project.forward === "blocked") {
      drop(project.num, "analytics", "forward_blocked", n);
      return;
    }
    if (forwarding >= MAX_FORWARDS) {
      drop(project.num, "analytics", "forward_backlog", n);
      return;
    }
    const bytes = enc.encode(build(f.key));
    const target = f.host + path;
    opts.onForward?.(bytes, target);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (path === "/i/v1/analytics/events") headers["authorization"] = `Bearer ${f.key}`;
    forwardPost(project.num, "analytics", n, new Request(target, { method: "POST", headers, body: bytes as BodyInit, signal: timeout() }), ctx);
  }

  /** A parse whose cuts scrub with the project's own rules too (shape B), never only the built-in ones. */
  const projectCut = <T>(s: Loaded, num: number, fn: () => T): T => withCutRules(scrubOn ? (s.scrubbers.get(num) ?? null) : null, fn);

  // ---- flags at the edge (A9): the config's definitions, evaluated here, never forwarded ----
  const flagsOf = (project: GateProject): FlagDef[] => (Array.isArray(project.flags) ? project.flags.slice(0, MAX_FLAGS_PER_PROJECT) : []);

  /** Every flag of the project for one user. Without person properties the answer is cached with the config. */
  function evalFlags(s: Loaded, project: GateProject, distinctId: string, environment: string | null, props?: Record<string, unknown>): Promise<Record<string, FlagResult>> {
    const defs = flagsOf(project);
    if (!defs.length) return Promise.resolve({});
    if (props && Object.keys(props).length) return evaluateAll(defs, { distinct_id: distinctId, person_properties: props, environment });
    const k = `${project.num}\u0000${environment ?? ""}\u0000${distinctId}`;
    let r = s.flagCache.get(k);
    if (!r) {
      if (s.flagCache.size >= MAX_FLAG_CACHE) s.flagCache.clear();
      s.flagCache.set(k, (r = evaluateAll(defs, { distinct_id: distinctId, environment })));
    }
    return r;
  }

  /**
   * `contexts.flags` on an error event (@sentry/core's feature-flags shape, `{values: [{flag, result}]}`). The gate's
   * word on the project's own flags, never the client's: the client's entries are read as Mue reads them (`cleanFlags`,
   * the array or the `{flag: value}` object shape), an entry naming a flag the project defines is removed whatever the
   * shape and whether or not there is a user, and for a user with an id the project's flags are evaluated at the edge
   * and written first (on before off), the event marked `stamped` (the canary guard counts only those). Entries for
   * other flags (another provider's) are kept, well-formed ones only; at most 50 in all, the rest counted `trimmed`.
   * Sentry's SDK records booleans only; a multivariate flag is stamped with its variant (a string), which Mue's ingest
   * also reads.
   */
  async function stampFlags(s: Loaded, entry: KeyEntry, ev: TelemetryEvent): Promise<{ ev: TelemetryEvent; stamped: boolean }> {
    const num = entry.project.num;
    const defs = flagsOf(entry.project);
    const defined = new Set(defs.map((d) => d.key));
    const have = ev.contexts?.["flags"];
    const values = isObj(have) ? have["values"] : undefined;
    const sent = Array.isArray(values) ? values.length : isObj(values) ? Object.keys(values).length : 0;
    const read = projectCut(s, num, () => cleanFlags(values)) ?? {};
    const theirs: { flag: string; result: unknown }[] = [];
    let claimed = 0;
    for (const [flag, result] of Object.entries(read)) {
      if (defined.has(flag)) claimed++;
      else theirs.push({ flag, result });
    }
    // Entries `cleanFlags` cannot read (or past its 50), and duplicates: gone either way, counted.
    let cut = Math.max(0, sent - Object.keys(read).length);
    // The id as every hash takes it (`userKey`: cut to 200, a placeholder a client's scrubber left is no one).
    const who = userKey("id", ev.user?.id);
    const ours = who && defs.length ? Object.values(await evalFlags(s, entry.project, who.slice("id:".length), ev.environment ?? null)) : [];
    if (!ours.length && !cut && !claimed && theirs.length <= MAX_EVENT_FLAGS) return { ev, stamped: false };
    ours.sort((a, b) => Number(b.value !== false) - Number(a.value !== false) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const all = [...ours.map((r) => ({ flag: r.key, result: r.value as unknown })), ...theirs];
    cut += Math.max(0, all.length - MAX_EVENT_FLAGS);
    if (cut) drop(num, "error", "trimmed", cut);
    return { ev: withFlags(ev, { ...(isObj(have) ? have : {}), values: all.slice(0, MAX_EVENT_FLAGS) }), stamped: ours.length > 0 };
  }

  // ---- one error event through filters, directives, buckets, flag stamping, scrub and grouping ----
  async function admit(entry: KeyEntry, raw: TelemetryEvent, ua: string, s: Loaded, ip: string | null | undefined): Promise<{ accepted?: IngestEvent; refused?: Refusal }> {
    const num = entry.project.num;
    if (fromExtension(raw) || CRAWLER_UA.test(ua) || CRAWLER_UA.test(eventUserAgent(raw))) {
      drop(num, "error", "filtered");
      return {};
    }
    const d = directiveOf(num);
    const t = now();
    const retry = refusedUntil(d, entry.key.public_key, "error");
    if (retry) {
      drop(num, "error", "directive");
      return { refused: { seconds: (retry - t) / 1000, reason: "directive", category: "error" } };
    }
    const limits = entry.project.gate_limits;
    const keyWait = take(keyBuckets, entry.key.public_key, limits?.key ?? 0);
    if (keyWait > 0) {
      drop(num, "error", "rate_limited");
      return { refused: { seconds: keyWait, reason: "rate_limited", category: "error" } };
    }
    const withEnv = entry.key.environment ? { ...raw, environment: entry.key.environment } : raw;
    const { ev, stamped } = await stampFlags(s, entry, withEnv);
    const user_hash = await userHash(entry.project, ev, ip);
    // Hashed above: the user's identifiers go, so only the hash leaves the gate.
    const clean = withoutUserIds(scrubOn ? (s.scrubbers.get(num) ?? scrubber()).event(ev) : ev);
    // Both versions: Mue keeps finding v1 issues (pre-P3, or a project pinned to v1), and names either in a directive.
    const { hash } = await fingerprint(clean);
    const { hash: v1 } = await fingerprint(clean, 1);
    const fpUntil = Math.max(d.fpUntil.get(hash) ?? 0, d.fpUntil.get(v1) ?? 0);
    if (fpUntil > t) {
      // Mue's store cap for this group: drop quietly, the SDK cannot be told about one group. Reported per group, so
      // Mue still counts it on the issue.
      drop(num, "error", "directive", 1, "gate", hash, v1);
      return {};
    }
    const fpWait = take(fpBuckets, `${num}:${hash}`, limits?.fingerprint ?? 0);
    if (fpWait > 0) {
      drop(num, "error", "fingerprint_limited", 1, "gate", hash, v1);
      return { refused: { seconds: fpWait, reason: "fingerprint_limited", category: "error" } };
    }
    return { accepted: { project: num, key: entry.key.public_key, wire: "envelope", fingerprint_hint: hash, fingerprint_hint_v1: v1, ...(user_hash ? { user_hash } : {}), ...(stamped ? { flags_stamped: true as const } : {}), event: clean } };
  }

  /**
   * One analytics event (either wire): its size, Mue's `retry_after.analytics` (the project's, past its
   * `analytics.events_per_minute` across gates, or this key's), the key's analytics bucket; then capped (`trimmed` counted), the key's environment,
   * the distinct id hashed before scrubbing (`id:<distinct_id>`, the error `user_hash` construction, so a user hashes
   * alike in errors and analytics; with no id and posthog-js's `?ip=1`, `ip:<address>`), scrubbed once: the stored
   * event is also what the dual-forward sends, its user as the hash (posthog-js's anonymous id hashed alike; S2).
   */
  async function admitAnalytics(entry: KeyEntry, s: Loaded, bytes: number, build: () => { draft: AnalyticsDraft; trimmed: number }, wire: AnalyticsWire, ip: string | null): Promise<Admitted<IngestAnalytics> & { forward?: ForwardEvent }> {
    const num = entry.project.num;
    const key = entry.key.public_key;
    if (bytes > MAX_EVENT_BYTES) {
      drop(num, "analytics", "too_large");
      return { dropped: "too_large" };
    }
    const d = directiveOf(num);
    const retry = refusedUntil(d, key, "analytics");
    if (retry) {
      drop(num, "analytics", "directive");
      return { refused: { seconds: (retry - now()) / 1000, reason: "directive", category: "analytics" } };
    }
    const wait = take(analyticsBuckets, key, entry.project.gate_limits?.analytics ?? 0);
    if (wait > 0) {
      drop(num, "analytics", "rate_limited");
      return { refused: { seconds: wait, reason: "rate_limited", category: "analytics" } };
    }
    const { draft, trimmed } = projectCut(s, num, build);
    if (trimmed) drop(num, "analytics", "trimmed", trimmed);
    if (entry.key.environment) draft.environment = entry.key.environment;
    const salt = entry.project.user_salt;
    const hashOf = async (k: string | null) => (k && salt ? distinctHash(salt, k) : null);
    const hash = await hashOf(userKey("id", draft.distinct_id) ?? userKey("ip", ip));
    const sc = scrubOn ? (s.scrubbers.get(num) ?? scrubber()) : null;
    const event = finishAnalytics(draft, hash, sc, flagsOf(entry.project));
    return { accepted: { project: num, key, wire, event }, forward: { event, anon_hash: await hashOf(userKey("id", draft.anon_distinct_id)) } };
  }

  /** One feedback item: Mue's `retry_after.feedback`, the key's (errors') bucket, caps, contact hashed before scrubbing. */
  async function admitFeedback(entry: KeyEntry, s: Loaded, parsed: { draft: FeedbackDraft; trimmed: number } | null, wire: IngestFeedback["wire"]): Promise<Admitted<IngestFeedback>> {
    const num = entry.project.num;
    const key = entry.key.public_key;
    if (!parsed) {
      drop(num, "feedback", "malformed");
      return { dropped: "malformed" };
    }
    const retry = refusedUntil(directiveOf(num), key, "feedback");
    if (retry) {
      drop(num, "feedback", "directive");
      return { refused: { seconds: (retry - now()) / 1000, reason: "directive", category: "feedback" } };
    }
    const wait = take(keyBuckets, key, entry.project.gate_limits?.key ?? 0);
    if (wait > 0) {
      drop(num, "feedback", "rate_limited");
      return { refused: { seconds: wait, reason: "rate_limited", category: "feedback" } };
    }
    if (parsed.trimmed) drop(num, "feedback", "trimmed", parsed.trimmed);
    const draft = entry.key.environment ? { ...parsed.draft, environment: entry.key.environment } : parsed.draft;
    const contact = entry.project.user_salt ? await contactHash(entry.project.user_salt, draft) : null;
    const feedback = finishFeedback(draft, contact, scrubOn ? (s.scrubbers.get(num) ?? scrubber()) : null);
    return { accepted: { project: num, key, wire, feedback } };
  }

  /**
   * One `/v1/m` body (one item): Mue's `retry_after.metric`, `metricTokens(rows)` tokens of the key's analytics bucket
   * (cost scales with rows, never one token for 1000), rows scrubbed.
   */
  function admitMetrics(entry: KeyEntry, s: Loaded, parsed: { rows: MetricRow[]; trimmed: number; read: number }): Admitted<IngestMetrics> {
    const num = entry.project.num;
    const key = entry.key.public_key;
    const retry = refusedUntil(directiveOf(num), key, "metric");
    if (retry) {
      drop(num, "metric", "directive");
      return { refused: { seconds: (retry - now()) / 1000, reason: "directive", category: "metric" } };
    }
    const wait = take(analyticsBuckets, key, entry.project.gate_limits?.analytics ?? 0, metricTokens(parsed.read));
    if (wait > 0) {
      drop(num, "metric", "rate_limited");
      return { refused: { seconds: wait, reason: "rate_limited", category: "metric" } };
    }
    if (parsed.trimmed) drop(num, "metric", "trimmed", parsed.trimmed);
    // A route name holding an id is a leak like any other: ids are templated (`parseMetricsBatch`), then each whole row
    // scrubbed (name, release, flag: every string it holds).
    const sc = scrubOn ? (s.scrubbers.get(num) ?? scrubber()) : null;
    const rows = sc ? parsed.rows.map((r) => scrubItem(sc, r)) : parsed.rows;
    return { accepted: { project: num, key, rows, units: metricTokens(parsed.read) } };
  }

  /** The answer after admitting envelope items: 429 when any was refused for back-pressure, else 200 (directives may ride). */
  function finish(num: number, key: string, refusals: Refusal[], body: unknown, headers: Record<string, string>, sentryHeader: boolean): Response {
    // Sentry SDKs are told about the categories they send; analytics and metric directives are answered on their own routes.
    const limits = activeLimits(num, key).filter((l) => l.categories[0] !== "analytics" && l.categories[0] !== "metric");
    if (refusals.length) {
      const w = worst(refusals);
      const h: Record<string, string> = { ...headers, "retry-after": retryAfter(refusals) };
      if (sentryHeader) h["x-sentry-rate-limits"] = rateLimitHeader([{ seconds: w.seconds, categories: [w.category], reason: w.reason }, ...limits.filter((l) => l.reason !== w.reason || l.categories[0] !== w.category)]);
      return json(429, body, h);
    }
    if (sentryHeader && limits.length) headers = { ...headers, "x-sentry-rate-limits": rateLimitHeader(limits) };
    return json(200, body, headers);
  }

  const badKey = (num: number, category: string, n = 1) => {
    drop(num, category, "bad_key", n);
    return problem(401, "bad_key", "this key only reads flags: send with the project's public key");
  };

  // ---- arm A: envelopes ----
  async function envelope(req: Request, url: URL, pathNum: number | null, ctx: WaitUntil | undefined, ip: string | null | undefined): Promise<Response> {
    const s = await config();
    if (!s) return unconfigured();
    const origin = req.headers.get("origin");
    const claimed = [parseSentryAuth(req.headers.get("x-sentry-auth"))["sentry_key"], url.searchParams.get("sentry_key")].filter((k): k is string => !!k);
    if (new Set(claimed).size > 1) return problem(401, "key_mismatch", "the keys this request names disagree");
    // A key named outside the body is checked before the body is read: strangers cannot make the gate inflate bodies.
    let entry = claimed[0] ? s.byKey.get(claimed[0]) : undefined;
    if (claimed[0] && !entry) return problem(401, "unknown_key", "unknown or revoked key");
    if (entry && pathNum !== null && entry.project.num !== pathNum) return problem(401, "wrong_project", "this key is not for that project");
    if (entry && isSecret(entry)) return badKey(entry.project.num, "error");
    const early = entry && originAllowed(origin, allowedFor(entry)) ? cors(origin) : {};

    const body = await readBody(req);
    if ("error" in body) {
      if (entry) drop(entry.project.num, "error", body.error);
      return bodyProblem(body.error, early);
    }
    let env: Envelope;
    try {
      env = parseEnvelope(body.bytes);
    } catch (e) {
      if (entry) drop(entry.project.num, "error", "malformed");
      return problem(400, "malformed", e instanceof WireError ? e.message : "malformed envelope", early);
    }

    let dsn: Dsn | null = null;
    if (typeof env.header["dsn"] === "string") {
      try {
        dsn = parseDsn(env.header["dsn"]);
      } catch {
        return problem(401, "bad_dsn", "the envelope's dsn is not a DSN");
      }
    }
    let num = pathNum;
    if (pathNum === null) {
      // tunnel: line 1's dsn names the project, and its host must be this gate.
      if (!dsn) return problem(401, "no_key", "a tunnelled envelope carries its dsn");
      if (dsn.host !== url.host) return problem(403, "dsn_host", "the envelope's dsn names another host");
      num = dsn.projectNum;
    }
    if (dsn && claimed[0] && dsn.publicKey !== claimed[0]) return problem(401, "key_mismatch", "the keys this request names disagree");
    if (dsn && dsn.projectNum !== num) return problem(401, "wrong_project", "the envelope's dsn names another project");
    const key = claimed[0] ?? dsn?.publicKey;
    if (!key) return problem(401, "no_key", "no public key: X-Sentry-Auth, ?sentry_key= or the envelope's dsn");
    entry ??= s.byKey.get(key);
    if (!entry) return problem(401, "unknown_key", "unknown or revoked key");
    if (entry.project.num !== num) return problem(401, "wrong_project", "this key is not for that project");
    const p = entry.project;

    const eventItems = env.items.filter((i) => i.header.type === "event");
    const feedbackItems = env.items.filter((i) => i.header.type === "feedback" || i.header.type === "user_report");
    if (isSecret(entry)) return badKey(p.num, "error", Math.max(1, eventItems.length));
    if (!originAllowed(origin, allowedFor(entry))) {
      if (eventItems.length || !feedbackItems.length) drop(p.num, "error", "bad_origin", Math.max(1, eventItems.length));
      drop(p.num, "feedback", "bad_origin", feedbackItems.length);
      return problem(403, "bad_origin", "this origin may not send with this key");
    }
    const headers = cors(origin);
    if (eventItems.some((i) => i.payload.byteLength > MAX_ITEM_BYTES)) {
      drop(p.num, "error", "too_large", eventItems.length);
      return problem(413, "too_large", `an event item is at most ${MAX_ITEM_BYTES} bytes`, headers);
    }

    const ua = req.headers.get("user-agent") ?? "";
    const accepted: IngestEvent[] = [];
    const feedback: IngestFeedback[] = [];
    const refusals: Refusal[] = [];
    let firstId: string | null = null;
    for (const item of env.items) {
      const type = item.header.type;
      if (type === "client_report") {
        // SDK-side drops: never rate-limited, whatever the buckets say.
        try {
          const r = payloadJson(item.payload);
          for (const d of Array.isArray(r["discarded_events"]) ? (r["discarded_events"] as unknown[]) : []) {
            if (!d || typeof d !== "object") continue;
            const x = d as Record<string, unknown>;
            const q = Number(x["quantity"]);
            // Named from the known lists only (`dropName`): anything else is `other`; a count is clamped, never refused.
            if (Number.isSafeInteger(q) && q > 0) drop(p.num, String(x["category"]), String(x["reason"]), Math.min(q, MAX_CLIENT_QUANTITY), "client_report");
          }
        } catch {
          drop(p.num, "default", "malformed");
        }
        continue;
      }
      if (type === "feedback" || type === "user_report") {
        // S6: `captureFeedback`'s item, or the legacy user report.
        if (item.payload.byteLength > MAX_ITEM_BYTES) {
          drop(p.num, "feedback", "too_large");
          continue;
        }
        let payload: Record<string, unknown>;
        try {
          payload = payloadJson(item.payload);
        } catch {
          drop(p.num, "feedback", "malformed");
          continue;
        }
        const parsed = projectCut(s, p.num, () => (type === "feedback" ? feedbackFromItem(payload, now()) : feedbackFromUserReport(payload, now())));
        const r = await admitFeedback(entry, s, parsed, type);
        if (r.accepted) feedback.push(r.accepted);
        if (r.refused) refusals.push(r.refused);
        continue;
      }
      if (type !== "event") {
        drop(p.num, categoryOf(type) ?? "default", "skipped_item");
        continue;
      }
      let raw: Record<string, unknown>;
      try {
        raw = payloadJson(item.payload);
      } catch {
        drop(p.num, "error", "malformed");
        continue;
      }
      const ev = projectCut(s, p.num, () => normalizeEvent(raw, now()));
      firstId ??= ev.event_id;
      const r = await admit(entry, ev, ua, s, ip);
      if (r.accepted) accepted.push(r.accepted);
      if (r.refused) refusals.push(r.refused);
    }
    for (const a of accepted) enqueue("event", a.project, a);
    for (const f of feedback) enqueue("feedback", f.project, f);
    forward(s, p, accepted.map((a) => a.event), env.header["sdk"], ctx);
    kick(ctx);
    const id = typeof env.header["event_id"] === "string" ? env.header["event_id"] : firstId ?? hexId();
    return finish(p.num, entry.key.public_key, refusals, { id }, headers, true);
  }

  async function preflight(req: Request, url: URL, pathNum: number | null): Promise<Response> {
    const s = await config();
    if (!s) return unconfigured();
    const origin = req.headers.get("origin");
    // A preflight carries no credentials: judge by the key in the query when there is one, else by every public key
    // that could send here. The real request is checked against its own key.
    const k = url.searchParams.get("sentry_key") ?? url.searchParams.get("key") ?? url.searchParams.get("token");
    const candidates = k ? [s.byKey.get(k)].filter((e): e is KeyEntry => !!e) : [...s.byKey.values()].filter((e) => !isSecret(e) && (pathNum === null || e.project.num === pathNum));
    if (!origin || !candidates.some((e) => originAllowed(origin, allowedFor(e)))) return problem(403, "bad_origin", "this origin may not send here");
    return new Response(null, {
      status: 204,
      headers: { "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": CORS_ALLOW_HEADERS, "access-control-max-age": "86400", vary: "origin" },
    });
  }

  const core: GateCore = {
    now, config, drop: (p, c, r, n) => drop(p, c, r, n), admitAnalytics, admitFeedback, admitMetrics, enqueue, kick, flagsOf, cut: projectCut, evalFlags, badKey, forwardPosthog,
    preflight,
  };
  const p2 = analyticsRoutes(core);

  return {
    async fetch(req, ctx, ip) {
      try {
        const url = new URL(req.url);
        const m = /^\/api\/(\d{1,9})\/envelope\/?$/.exec(url.pathname);
        const route = m ? "envelope" : url.pathname === "/tunnel" ? "tunnel" : null;
        if (!route) {
          const r = await p2.handle(req, url, ctx, ip ?? null);
          if (r) return r;
          // An unknown path (a capture path this gate does not serve, a scanner): counted once, against no project.
          drop(0, "other", "not_found");
          return problem(404, "not_found", "not found");
        }
        const pathNum = m ? Number(m[1]) : null;
        if (req.method === "OPTIONS") return await preflight(req, url, pathNum);
        if (req.method !== "POST") return problem(405, "method_not_allowed", "POST only", { allow: "POST, OPTIONS" });
        return await envelope(req, url, pathNum, ctx, ip);
      } catch {
        // Never echo an internal error: it could name the upstream.
        return problem(500, "internal", "internal error");
      }
    },
    async flush() {
      // In-flight posts drain the queue as they finish; then one forced report of the drops left (a failed one waits
      // for the next flush rather than looping while Mue is down).
      start(false);
      await settle();
      start(true);
      await settle();
    },
  };
}

/** A refusal's problem code for the operator's log line (never the body itself). */
async function problemCode(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
  return typeof body?.code === "string" && /^[a-z_]{1,40}$/.test(body.code) ? body.code : "";
}

interface Forward {
  sentry?: { raw: string; dsn: Dsn };
  posthog?: { host: string; key: string };
}

/** `MUE_GATE_FORWARD`: a bad value stops the gate at start rather than forwarding somewhere unexpected. */
function parseForwards(raw: string | undefined): Map<string, Forward> {
  const out = new Map<string, Forward>();
  if (!raw || !raw.trim()) return out;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new Error("MUE_GATE_FORWARD is not JSON");
  }
  if (!isObj(v)) throw new Error('MUE_GATE_FORWARD is {"<project slug>": "<upstream DSN>" | {"sentry"?: "<DSN>", "posthog"?: {"host", "key"}}}');
  const sentry = (slug: string, dsn: unknown): { raw: string; dsn: Dsn } => {
    if (typeof dsn !== "string") throw new Error(`MUE_GATE_FORWARD: ${slug}'s DSN is not a string`);
    try {
      return { raw: dsn, dsn: parseDsn(dsn) };
    } catch {
      throw new Error(`MUE_GATE_FORWARD: ${slug}'s DSN is not a DSN`);
    }
  };
  for (const [slug, x] of Object.entries(v)) {
    if (typeof x === "string") {
      out.set(slug, { sentry: sentry(slug, x) });
      continue;
    }
    if (!isObj(x)) throw new Error(`MUE_GATE_FORWARD: ${slug} is a DSN or {"sentry"?, "posthog"?}`);
    const f: Forward = {};
    if (x["sentry"] !== undefined) f.sentry = sentry(slug, x["sentry"]);
    const ph = x["posthog"];
    if (ph !== undefined) {
      if (!isObj(ph) || typeof ph["host"] !== "string" || typeof ph["key"] !== "string" || !ph["key"]) throw new Error(`MUE_GATE_FORWARD: ${slug}'s posthog is {"host", "key"}`);
      let host: URL;
      try {
        host = new URL(ph["host"]);
      } catch {
        throw new Error(`MUE_GATE_FORWARD: ${slug}'s posthog host is not a URL`);
      }
      if (host.protocol !== "https:" && host.protocol !== "http:") throw new Error(`MUE_GATE_FORWARD: ${slug}'s posthog host is not http(s)`);
      f.posthog = { host: `${host.origin}${host.pathname.replace(/\/+$/, "")}`, key: ph["key"] };
    }
    out.set(slug, f);
  }
  return out;
}
