// Provenance: what both Mue SDKs share (plan Step 6, B3's "shared" column): `Error.stack` parsing for the V8, JavaScriptCore
// and SpiderMonkey text formats (as those engines print them; the frame fields and innermost-last order are the
// MIT-licensed sentry-javascript event's), the client options and API shape of the MIT SDKs (`init`, `captureException`,
// `beforeSend`, client reports' discard reasons), trace propagation from W3C Trace Context, and a bounded send queue.
// Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was consulted (A12). Web APIs
// only: one source for browsers, Bun and the CLI.
import { jsonPayload, parseDsn, type Dsn, type EnvelopeItem } from "../telemetry/envelope.ts";
import type { Breadcrumb, ExceptionValue, Frame, Level, TelemetryEvent } from "../telemetry/event.ts";
import { clamp, hexId } from "../telemetry/normalize.ts";
import { scrubber, type Scrubber } from "../telemetry/scrub.ts";
import { continueFrom, newSpanId, newTraceId, outgoingHeaders, sentryBaggage } from "../telemetry/trace.ts";
import { pageUrl } from "./url.ts";

export type Transport = (url: string, init: RequestInit) => Promise<Response>;

export interface Options {
  dsn: string;
  release: string;
  environment: string;
  /** Share of events sent, 0..1 (default 1). */
  sampleRate?: number;
  /** Scrub before sending (default true). Off only for B8's gate-only arm. */
  scrub?: boolean;
  /** Runs before scrubbing; null drops the event. */
  beforeSend?: (event: TelemetryEvent, hint: Hint) => TelemetryEvent | null;
  maxBreadcrumbs?: number;
  /** `fetch` by default. */
  transport?: Transport;
  /** Report uncaught errors and unhandled rejections (default true). */
  autoCapture?: boolean;
}

export interface Hint {
  level?: Level;
  /** False for what nobody caught (the global handlers). */
  handled?: boolean;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  fingerprint?: string[];
  /** The trace this event belongs to, when it is not the client's current one (a server serving many requests). */
  trace?: Trace;
}

export interface Trace {
  traceId: string;
  /** This side's span. */
  spanId: string;
  parentSpanId?: string;
  sampled: boolean | null;
  /** The dynamic sampling context sent as `sentry-` baggage: the trace head's, frozen once continued. */
  dsc: Record<string, string>;
}

export interface Client {
  captureException(err: unknown, hint?: Hint): string;
  captureMessage(message: string, level?: Level): string;
  addBreadcrumb(b: Breadcrumb): void;
  setUser(user: TelemetryEvent["user"] | null): void;
  setTag(key: string, value: string): void;
  /**
   * Call it on logout: forgets the user, tags, breadcrumbs and last event id, and starts a new trace, so nothing sent
   * later is tied to who was signed in. Events already captured are still sent, as theirs. Set app-wide tags again after it.
   */
  reset(): void;
  /** Resolves true once everything queued (and any pending drop report) is sent, false on timeout. */
  flush(timeoutMs?: number): Promise<boolean>;
  /** A new trace, made current. */
  startTrace(): Trace;
  /** Continue an incoming trace (`traceparent` preferred over `sentry-trace`), made current; a new one when none is valid. */
  continueTrace(getHeader: (name: string) => string | null | undefined): Trace;
  /** `traceparent`, `sentry-trace` and `baggage` for an outgoing request. */
  traceHeaders(trace?: Trace): Record<string, string>;
  /** `TRACEPARENT`, `SENTRY_TRACE`, `SENTRY_BAGGAGE` for a child process, which continues the trace at its `init`. */
  childEnv(trace?: Trace): Record<string, string>;
}

/** The errors client: P1's API plus S6's hooks. `_base` / `_send` are for the SDK's own wire modules (the feedback item). */
export interface CoreClient extends Client {
  /** The id of the last `captureException` / `captureMessage`, sent or not (sampled out, dropped). */
  lastEventId(): string | undefined;
  /** Called with each error (an exception, or a message at `error` / `fatal`) about to be sent, scrubbed. Returns an unsubscribe. */
  onErrorCaptured(cb: (eventId: string, event: TelemetryEvent) => void): () => void;
  /** @internal An event with the client's release, environment, trace, user, tags and crumbs. */
  _base(hint: Hint, level: Level): TelemetryEvent;
  /** @internal The client's scrubber; null with `scrub: false`. */
  _scrub: Scrubber | null;
  /** @internal Queue a built (and already scrubbed) event under its rate-limit category: never sampled, no `beforeSend`. */
  _send(event: TelemetryEvent, category: string): string;
}

export interface Drop {
  reason: string;
  category: string;
  quantity: number;
}

/** What differs between the two wires. */
export interface Wire {
  sdk: { name: string; version: string };
  /** Events per request. */
  batch: number;
  request(dsn: Dsn, events: TelemetryEvent[], drops: Drop[]): { url: string; init: RequestInit };
  /** Rate limits a response sets: category ("" for all) → seconds. */
  limits(res: Response): Record<string, number>;
}

/** Events waiting to be sent; beyond it new ones are dropped (`queue_overflow`). */
export const QUEUE_MAX = 30;

/** The host process when there is one (Bun, Node), read as a property: never the free `process` identifier. */
interface HostProcess {
  env?: Record<string, string | undefined>;
  versions?: Record<string, string | undefined>;
  on?(event: string, fn: (arg: unknown) => void): unknown;
  listenerCount?(event: string): number;
  exit?(code: number): void;
}
const hostProcess = (): HostProcess | undefined => (globalThis as { process?: HostProcess }).process;

// ---------------------------------------------------------------------------------------------------- stack parsing

const V8_LINE = /^\s*at (?:(.*?) ?\((.*)\)|(.*))\s*$/;
const GECKO_LINE = /^\s*(.*?)@(.*?):(\d+)(?::(\d+))?\s*$/;
const LOCATION = /^(.*?):(\d+)(?::(\d+))?$/;

/** Engine internals and dependencies are not the app's code. */
const inApp = (file: string | undefined): boolean =>
  !!file && !/[\\/]node_modules[\\/]/.test(file) && !/^(node:|internal[\\/]|bun:|native$|<anonymous>$|\[native code\])/.test(file);

function frameOf(fn: string | undefined, file: string | undefined, line?: string, col?: string): Frame {
  const f: Frame = {};
  const name = fn?.replace(/^async /, "").trim();
  if (name && name !== "?") f.function = name;
  // An inline script's file is the page's own URL.
  if (file) f.filename = pageUrl(file);
  if (line) f.lineno = Number(line);
  if (col) f.colno = Number(col);
  f.in_app = inApp(file);
  return f;
}

/** Frames from `Error.stack` text (V8 and Bun's `at …` lines, or JSC/SpiderMonkey `fn@file:line:col`), innermost last. */
export function parseStack(stack: string | undefined): Frame[] {
  if (!stack) return [];
  // Lines and text capped: the frame patterns backtrack, so a hostile 200k-character line would cost seconds.
  const lines = stack.slice(0, 50_000).split("\n").slice(0, 300).map((l) => l.slice(0, 1_000));
  const v8 = lines.some((l) => /^\s*at /.test(l));
  const frames: Frame[] = [];
  for (const l of lines) {
    if (v8) {
      const m = V8_LINE.exec(l);
      if (!m) continue;
      const loc = (m[2] ?? m[3] ?? "").trim();
      const at = LOCATION.exec(loc);
      frames.push(at ? frameOf(m[1], at[1], at[2], at[3]) : frameOf(m[1], loc || undefined));
    } else {
      const m = GECKO_LINE.exec(l);
      if (m) frames.push(frameOf(m[1], m[2], m[3], m[4]));
    }
  }
  return frames.slice(0, 250).reverse();
}

function one(err: unknown): ExceptionValue {
  if (err instanceof Error || (err && typeof err === "object" && "message" in err)) {
    const e = err as Error;
    const frames = parseStack(typeof e.stack === "string" ? e.stack : undefined);
    return { type: e.name || e.constructor?.name || "Error", value: String(e.message ?? ""), ...(frames.length ? { stacktrace: { frames } } : {}) };
  }
  let value: string;
  try {
    value = typeof err === "string" ? err : JSON.stringify(err) ?? String(err);
  } catch {
    value = String(err);
  }
  return { type: "Error", value };
}

/** The error and up to four `cause`s, the primary last (the wire's order), the mechanism on the primary. */
export function exceptionValues(err: unknown, handled: boolean, mechanism: string): ExceptionValue[] {
  const out: ExceptionValue[] = [];
  let e: unknown = err;
  for (let i = 0; i < 5 && e !== undefined && e !== null; i++) {
    out.unshift(one(e));
    e = e instanceof Error ? e.cause : undefined;
  }
  out[out.length - 1]!.mechanism = { type: mechanism, handled };
  return out;
}

// ---------------------------------------------------------------------------------------------------- the client

/** `X-Sentry-Rate-Limits` (`<secs>:<categories ;-separated, empty for all>:<scope>:<reason>`, comma-separated) → category ("" for all) → seconds. */
export function parseRateLimits(header: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const quota of header.split(",")) {
    const [secs = "", cats = ""] = quota.trim().split(":");
    const s = Number(secs);
    if (!secs || !Number.isFinite(s) || s < 0) continue;
    for (const c of cats ? cats.split(";") : [""]) out[c.trim()] = Math.max(out[c.trim()] ?? 0, s);
  }
  return out;
}

/** Seconds `category` must wait after an answer: its `X-Sentry-Rate-Limits` entry (or the one for all), else a 429's `Retry-After`; 0 for none. */
export function backoffFor(res: Response, category: string, now?: number): number {
  const h = res.headers.get("x-sentry-rate-limits");
  if (h) {
    const l = parseRateLimits(h);
    return Math.max(l[category] ?? 0, l[""] ?? 0);
  }
  return res.status === 429 ? retryAfter(res.headers.get("retry-after"), now) : 0;
}

/** Where a project's envelopes go. */
export const envelopeUrl = (dsn: Dsn): string => `${dsn.protocol}://${dsn.host}${dsn.path}/api/${dsn.projectNum}/envelope/`;

/** The envelope item that tells the gate what a client threw away; the gate never rate-limits it. */
export const clientReport = (drops: Drop[]): EnvelopeItem => ({ header: { type: "client_report" }, payload: jsonPayload({ timestamp: Date.now() / 1000, discarded_events: drops }) });

/** `POST <gate><path>` of a JSON body with the public key as a bearer token (`/v1/m`, capture v1, `/flags?v=2`). */
export function leanRequest(dsn: Dsn, path: string, body: unknown): { url: string; init: RequestInit } {
  return {
    url: `${dsn.protocol}://${dsn.host}${dsn.path}${path}`,
    init: { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${dsn.publicKey}` }, body: JSON.stringify(body) },
  };
}

/** One-shot timers, as the global ones. */
export interface Timeouts {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const globalTimeouts: Timeouts = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** `p`, or false once `ms` pass. */
export async function withTimeout(p: Promise<boolean>, ms: number, timers = globalTimeouts): Promise<boolean> {
  let timer: unknown;
  const timeout = new Promise<boolean>((r) => (timer = timers.setTimeout(() => r(false), ms)));
  try {
    return await Promise.race([p, timeout]);
  } finally {
    timers.clearTimeout(timer);
  }
}

/** A Sentry `feedback` item rides the errors queue under its own rate-limit category. */
const categoryOf = (e: TelemetryEvent): string => ((e as { type?: string }).type === "feedback" ? "feedback" : "error");

/** Seconds from a `Retry-After` (seconds or an HTTP date); 60 when absent or unreadable. */
export function retryAfter(v: string | null, now = Date.now()): number {
  if (!v) return 60;
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return n;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, (t - now) / 1000) : 60;
}

/**
 * A caller's value as the SDK stores it: clamped as it enters (a BigInt, a cycle or a throwing getter becomes a
 * placeholder), so a bad breadcrumb, tag or user can never poison the events that later copy it.
 */
const keep = <T>(v: T): T => clamp(v) as T;

export function createClient(opts: Options, wire: Wire): CoreClient {
  const dsn = parseDsn(opts.dsn);
  const send: Transport = opts.transport ?? ((u, i) => fetch(u, i));
  const scrub = opts.scrub === false ? null : scrubber();
  const maxCrumbs = opts.maxBreadcrumbs ?? 100;
  const host = hostProcess();
  const platform = host?.versions ? "node" : "javascript";
  const location = (globalThis as { location?: { href?: string } }).location;
  const ownDsc = (): Record<string, string> => ({ public_key: dsn.publicKey, release: opts.release, environment: opts.environment });

  const crumbs: Breadcrumb[] = [];
  let tags: Record<string, string> = {};
  let user: TelemetryEvent["user"] | null = null;
  let lastId: string | undefined;
  const onError = new Set<(eventId: string, event: TelemetryEvent) => void>();

  const queue: TelemetryEvent[] = [];
  let inflight: Promise<void> | null = null;
  const drops = new Map<string, number>();
  const limited = new Map<string, number>();

  const drop = (reason: string, n = 1, category = "error") => {
    if (n > 0) drops.set(`${reason}\n${category}`, (drops.get(`${reason}\n${category}`) ?? 0) + n);
  };
  const takeDrops = (): Drop[] => {
    const out = [...drops].map(([k, quantity]) => {
      const [reason, category] = k.split("\n") as [string, string];
      return { reason, category, quantity };
    });
    drops.clear();
    return out;
  };
  const isLimited = (category: string) => {
    const now = Date.now();
    return (limited.get(category) ?? 0) > now || (limited.get("") ?? 0) > now;
  };

  let current: Trace;
  const startTrace = (): Trace => (current = { traceId: newTraceId(), spanId: newSpanId(), sampled: null, dsc: ownDsc() });
  const continueTrace = (get: (name: string) => string | null | undefined): Trace => {
    const t = continueFrom(get);
    if (!t) return startTrace();
    const dsc = sentryBaggage(t.baggage);
    current = { traceId: t.traceId, spanId: newSpanId(), parentSpanId: t.parentSpanId, sampled: t.sampled, dsc: Object.keys(dsc).length ? dsc : ownDsc() };
    return current;
  };
  // A CLI child continues its parent's trace from the environment; anything else starts its own.
  const env = host?.env;
  const fromEnv: Record<string, string> = { traceparent: "TRACEPARENT", "sentry-trace": "SENTRY_TRACE", baggage: "SENTRY_BAGGAGE" };
  current = env ? continueTrace((n) => env[fromEnv[n] ?? ""]) : startTrace();

  async function post(events: TelemetryEvent[]): Promise<void> {
    const report = takeDrops();
    let req: { url: string; init: RequestInit };
    try {
      req = wire.request(dsn, events, report);
    } catch {
      // Last resort, not normal flow: every value is clamped as it enters (`keep`), so serialising cannot fail. Should it,
      // the batch is counted, never thrown: a rejected `drain()` would end the host through our unhandledRejection handler.
      for (const d of report) drop(d.reason, d.quantity, d.category);
      drop("internal_sdk_error", events.length);
      return;
    }
    const { url, init } = req;
    try {
      const res = await send(url, init);
      for (const [category, s] of Object.entries(wire.limits(res))) limited.set(category, Date.now() + s * 1000);
      await res.arrayBuffer().catch(() => undefined);
      // A 429's events are the gate's to count; its drop report was taken (client reports are never rate-limited).
    } catch {
      for (const e of events) drop("network_error", 1, categoryOf(e));
      for (const d of report) drop(d.reason, d.quantity, d.category);
    }
  }

  async function drain(): Promise<void> {
    while (queue.length) {
      const batch: TelemetryEvent[] = [];
      while (batch.length < wire.batch && queue.length) {
        const e = queue.shift()!;
        if (isLimited(categoryOf(e))) drop("ratelimit_backoff", 1, categoryOf(e));
        else batch.push(e);
      }
      if (batch.length) await post(batch);
    }
  }

  const pump = () => {
    if (inflight) return;
    inflight = drain().finally(() => {
      inflight = null;
      if (queue.length) pump();
    });
  };

  function enqueue(out: TelemetryEvent, category: string): void {
    if (isLimited(category)) drop("ratelimit_backoff", 1, category);
    else if (queue.length >= QUEUE_MAX) drop("queue_overflow", 1, category);
    else {
      queue.push(out);
      pump();
    }
  }

  function capture(ev: TelemetryEvent, hint: Hint): string {
    lastId = ev.event_id;
    if (opts.sampleRate !== undefined && Math.random() >= opts.sampleRate) {
      drop("sample_rate");
      return ev.event_id;
    }
    let out: TelemetryEvent | null = ev;
    if (opts.beforeSend) out = opts.beforeSend(ev, hint);
    if (!out) {
      drop("before_send");
      return ev.event_id;
    }
    if (scrub) out = scrub.event(out);
    if (out.exception || out.level === "error" || out.level === "fatal") {
      for (const cb of onError) {
        try {
          cb(out.event_id, out);
        } catch {
          // a listener's failure is its own
        }
      }
    }
    enqueue(out, "error");
    return ev.event_id;
  }

  function base(hint: Hint, level: Level): TelemetryEvent {
    const t = hint.trace ?? current;
    const ev: TelemetryEvent = {
      event_id: hexId(),
      timestamp: Date.now() / 1000,
      platform,
      level,
      release: opts.release,
      environment: opts.environment,
      contexts: { trace: { trace_id: t.traceId, span_id: t.spanId, ...(t.parentSpanId ? { parent_span_id: t.parentSpanId } : {}) } },
      sdk: wire.sdk,
    };
    if (crumbs.length) ev.breadcrumbs = { values: crumbs.slice() };
    const allTags = { ...tags, ...(hint.tags && keep(hint.tags)) };
    if (Object.keys(allTags).length) ev.tags = allTags;
    if (user) ev.user = { ...user };
    if (hint.extra) ev.extra = keep(hint.extra);
    if (hint.fingerprint) ev.fingerprint = keep(hint.fingerprint);
    if (typeof location?.href === "string") ev.request = { url: pageUrl(location.href) };
    return ev;
  }

  const client: CoreClient = {
    captureException(err, hint = {}) {
      const ev = base(hint, hint.level ?? "error");
      ev.exception = { values: exceptionValues(err, hint.handled ?? true, hint.handled === false ? "onerror" : "generic") };
      return capture(ev, hint);
    },
    captureMessage(message, level = "info") {
      const ev = base({}, level);
      ev.message = message;
      return capture(ev, {});
    },
    addBreadcrumb(b) {
      crumbs.push(keep({ timestamp: Date.now() / 1000, ...b }));
      if (crumbs.length > maxCrumbs) crumbs.splice(0, crumbs.length - maxCrumbs);
    },
    setUser(u) {
      user = u && keep(u);
    },
    setTag(k, v) {
      tags[k] = keep(v);
    },
    reset() {
      user = null;
      tags = {};
      crumbs.length = 0;
      lastId = undefined;
      startTrace();
    },
    flush(timeoutMs = 2000) {
      return withTimeout((async () => {
        while (inflight || queue.length) {
          pump();
          await inflight;
        }
        if (drops.size) await post([]);
        return true;
      })(), timeoutMs);
    },
    lastEventId: () => lastId,
    onErrorCaptured(cb) {
      onError.add(cb);
      return () => void onError.delete(cb);
    },
    _base: base,
    _scrub: scrub,
    _send(ev, category) {
      enqueue(ev, category);
      return ev.event_id;
    },
    startTrace,
    continueTrace,
    traceHeaders(trace = current) {
      return outgoingHeaders(trace.traceId, trace.spanId, trace.sampled, trace.dsc);
    },
    childEnv(trace = current) {
      const h = client.traceHeaders(trace);
      return { TRACEPARENT: h["traceparent"]!, SENTRY_TRACE: h["sentry-trace"]!, ...(h["baggage"] ? { SENTRY_BAGGAGE: h["baggage"] } : {}) };
    },
  };

  if (opts.autoCapture !== false) installHandlers(client, host);
  return client;
}

/**
 * Uncaught errors and unhandled rejections. On Bun/Node both stay fatal, as without us: report, flush, exit 1 (unless
 * another listener has taken over the process's fate). In a browser or Worker, the `error` and `unhandledrejection`
 * events.
 */
function installHandlers(client: Client, host: HostProcess | undefined): void {
  const fatal = (event: string) => (err: unknown) => {
    client.captureException(err, { handled: false, level: "fatal" });
    void client.flush(2000).then(() => {
      if ((host?.listenerCount?.(event) ?? 1) <= 1) host?.exit?.(1);
    });
  };
  if (typeof host?.on === "function") {
    host.on("uncaughtException", fatal("uncaughtException"));
    host.on("unhandledRejection", fatal("unhandledRejection"));
    return;
  }
  const target = globalThis as { addEventListener?: (type: string, fn: (e: unknown) => void) => void };
  if (typeof target.addEventListener !== "function") return;
  target.addEventListener("error", (e) => {
    const ev = e as { error?: unknown; message?: string };
    client.captureException(ev.error ?? ev.message, { handled: false });
  });
  target.addEventListener("unhandledrejection", (e) => client.captureException((e as { reason?: unknown }).reason, { handled: false }));
}
