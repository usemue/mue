// Provenance: `@mue/telemetry` analytics and flags on the PostHog wire, read from the MIT-licensed SDKs' published
// sources. Events go as posthog-node 6.8.4 / @posthog/core 1.72.0 send capture v1 (`capture-v1/sender`: `POST
// /i/v1/analytics/events`, `Authorization: Bearer <public key>`, `{created_at, batch: [{event, uuid, distinct_id,
// timestamp, session_id, properties}]}`, answered `{results: {<uuid>: {result: ok|drop|retry}}}`), with posthog-js's
// `quota_limited` answer; flags are asked as posthog-js 1.458.1 asks `/flags?v=2` (`{token, distinct_id,
// person_properties?}` → `{flags: {<key>: {enabled, variant, ...}}, errorsWhileComputingFlags, requestId}`). The `$lib`,
// `$release`, `$environment`, `$feature/<key>`, `$identify` (with `$anon_distinct_id`) and `$feature_flag_called` (with
// `$feature_flag`, `$feature_flag_response`) properties and events are the public PostHog conventions they send, so
// the gate reads these events as any PostHog SDK's. Events thrown away in a back-off are counted as the MIT Sentry SDKs
// count theirs, in a `client_report` envelope item. Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or
// PolyForm (Bugsink) source was consulted (A12). Web APIs only: one source for browsers, Bun and the CLI.
import { formatDsn, parseDsn, serializeEnvelope } from "../telemetry/envelope.ts";
import { scrubber } from "../telemetry/scrub.ts";
import { backoffFor, clientReport, envelopeUrl, globalTimeouts, leanRequest, retryAfter, withTimeout, type Options, type Timeouts } from "./core.ts";

export type FlagValue = boolean | string;

/** `localStorage`'s shape: keeps the anonymous and identified ids across reloads. Any store will do. */
export interface KeyValueStorage {
  getItem(key: string): string | null | undefined;
  setItem(key: string, value: string): void;
}

export interface AnalyticsOptions extends Pick<Options, "dsn" | "release" | "environment" | "scrub" | "transport"> {
  /** Events per request; a queue this long is sent at once (default 50, at most 1000). */
  flushAt?: number;
  /** ms a shorter queue waits before it is sent (default 5000). */
  flushInterval?: number;
  /** Queue bounds; past either, new events are dropped (default 1000 events, 1 MiB of JSON). */
  maxQueueEvents?: number;
  maxQueueBytes?: number;
  /** ms a flags answer is reused (default 30000); a failed request is not repeated sooner (429/503: their `Retry-After`). */
  flagsTtl?: number;
  /** Where the ids live between runs; in memory for the client's lifetime without it. */
  storage?: KeyValueStorage;
  /** The clock back-offs and `flagsTtl` are measured on (default `Date.now`); events carry the real time. */
  now?: () => number;
  /** The timers behind `flushInterval`, the end of a back-off and `flush()`'s timeout (default: the global ones). */
  timers?: Timeouts;
}

export interface Analytics {
  /** Queue one event: props scrubbed (unless `scrub: false`), the flags known so far attached. */
  track(event: string, props?: Record<string, unknown>): void;
  /** Use `distinctId` from now on, sent as a `$identify` event; `personProperties` are `$set` and used for flags. */
  identify(distinctId: string, personProperties?: Record<string, unknown>): void;
  /**
   * Call it on logout: a new anonymous id and session, in `storage` too, with none of the last person's properties or
   * flags. Events already tracked are still sent, as theirs.
   */
  reset(): void;
  /** The id events carry: the identified one, else the anonymous one. */
  distinctId(): string;
  /** One flag's answer (`false` when unknown); its first read of each value is tracked as `$feature_flag_called`. */
  flag(key: string): Promise<FlagValue>;
  /** Every flag's answer for this user: cached for `flagsTtl`, the last answer (or `{}`) when the gate fails. Never throws. */
  flags(): Promise<Record<string, FlagValue>>;
  /**
   * Resolves true once every queued event is sent. False on timeout, and when the gate asked the client to back off: for
   * the events thrown away since the last flush (reported to the gate, which counts them), or while one is still kept.
   */
  flush(timeoutMs?: number): Promise<boolean>;
}

/** The gate's per-request cap (`MAX_ANALYTICS_EVENTS`). */
const MAX_BATCH = 1000;
/** The gate's `CAPTURE_V1_PATH`. */
const CAPTURE_V1 = "/i/v1/analytics/events";
const LIB = "mue-telemetry";
/** ms a flags request may take, as posthog-js's default: past it the last answer stands. */
const FLAGS_TIMEOUT = 3000;
const ANON_KEY = "mue_anon_id";
const ID_KEY = "mue_distinct_id";

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** One capture v1 event. */
interface V1Event { event: string; uuid: string; distinct_id: string; timestamp: string; session_id: string; properties: Record<string, unknown> }

/**
 * An event waiting to be sent. One with `lost` is tracked once per client (a flag exposure, an `$identify`), so a back-off
 * keeps it where it throws the others away; `lost` runs when it will not arrive (the queue is full, the gate refused it,
 * its request failed), so the next `flag()` or `identify()` tracks a new one.
 */
interface Queued { ev: V1Event; bytes: number; lost?: () => unknown }

export function analytics(opts: AnalyticsOptions): Analytics {
  const dsn = parseDsn(opts.dsn);
  const send = opts.transport ?? ((u, i) => fetch(u, i));
  const scrub = opts.scrub === false ? null : scrubber();
  const flushAt = Math.min(Math.max(1, opts.flushAt ?? 50), MAX_BATCH);
  const flushInterval = opts.flushInterval ?? 5000;
  const maxEvents = opts.maxQueueEvents ?? 1000;
  const maxBytes = opts.maxQueueBytes ?? 1 << 20;
  const ttl = opts.flagsTtl ?? 30_000;
  const now = opts.now ?? Date.now;
  const timers = opts.timers ?? globalTimeouts;

  const read = (k: string): string | null => {
    try {
      return opts.storage?.getItem(k) || null;
    } catch {
      return null;
    }
  };
  const write = (k: string, v: string) => {
    try {
      opts.storage?.setItem(k, v);
    } catch {
      // a full or refusing store: the id lives in memory
    }
  };
  let anonId = read(ANON_KEY) ?? crypto.randomUUID();
  write(ANON_KEY, anonId);
  let id = read(ID_KEY) ?? anonId;
  /** What `identify` was given for the current id. */
  let person: Record<string, unknown> | undefined;
  let sessionId = crypto.randomUUID();

  const queue: Queued[] = [];
  let queuedBytes = 0;
  let backoffUntil = 0;
  const backingOff = () => now() < backoffUntil;
  /** Events thrown away while backing off: all of them, those a flush has answered for, and those the gate was not told of yet. */
  let thrown = 0;
  let flushed = 0;
  let unreported = 0;
  const throwAway = (n: number) => {
    thrown += n;
    unreported += n;
  };
  let inflight: Promise<void> | null = null;
  let timer: unknown;

  async function post(batch: Queued[]): Promise<void> {
    const { url, init } = leanRequest(dsn, CAPTURE_V1, { created_at: new Date().toISOString(), batch: batch.map((b) => b.ev) });
    let refused = (_: V1Event): boolean => true;
    try {
      const res = await send(url, init);
      let s = backoffFor(res, "analytics", now());
      const body: unknown = await res.json().catch(() => undefined);
      // `quota_limited: ["events"]`: nothing more until its `Retry-After` (60 s without one).
      if (isObj(body) && Array.isArray(body["quota_limited"]) && body["quota_limited"].includes("events")) s = Math.max(s, retryAfter(res.headers.get("retry-after"), now()));
      if (s > 0) backoffUntil = now() + s * 1000;
      // No event is sent twice: a `drop` result never is, and neither is a `retry` or a 429's batch (the gate counts
      // what it answered for, as on the errors wire).
      const results = isObj(body) && isObj(body["results"]) ? body["results"] : {};
      if (res.ok) refused = (ev) => isObj(results[ev.uuid]) && (results[ev.uuid] as Record<string, unknown>)["result"] !== "ok";
    } catch {
      // a network failure: the batch is lost (no retry, as on the errors wire)
    }
    for (const b of batch) if (refused(b.ev)) b.lost?.();
  }

  /** Tells the gate how many events were thrown away (`mue telemetry drops`): a `client_report`, which it never rate-limits. */
  async function report(): Promise<void> {
    const quantity = unreported;
    unreported = 0;
    const body = serializeEnvelope({ header: { dsn: formatDsn(dsn), sent_at: new Date().toISOString() }, items: [clientReport([{ reason: "ratelimit_backoff", category: "analytics", quantity }])] });
    try {
      const res = await send(envelopeUrl(dsn), { method: "POST", headers: { "Content-Type": "text/plain" }, body: body as Uint8Array<ArrayBuffer> });
      if (!res.ok) unreported += quantity;
      await res.arrayBuffer().catch(() => undefined);
    } catch {
      unreported += quantity;
    }
  }

  /** Full batches only, or everything (`all`: the timer, `flush()`). */
  async function drain(all: boolean): Promise<void> {
    while (queue.length >= (all ? 1 : flushAt)) {
      const back = backingOff();
      const batch = queue.splice(0, back ? queue.length - (all ? 0 : queue.length % flushAt) : flushAt);
      for (const b of batch) queuedBytes -= b.bytes;
      if (back) {
        // What waited is thrown away, as new events are, but for what is kept.
        const kept = batch.filter((b) => b.lost);
        throwAway(batch.length - kept.length);
        for (const b of kept) queuedBytes += b.bytes;
        queue.unshift(...kept);
        break;
      }
      await post(batch);
    }
    if (all && unreported && !backingOff()) await report();
  }

  const pump = (all: boolean) => {
    if (inflight) return;
    if (all) {
      timers.clearTimeout(timer);
      timer = undefined;
    }
    inflight = drain(all).finally(() => {
      inflight = null;
      if (queue.length >= flushAt && !backingOff()) pump(false);
      else schedule();
    });
  };

  /** In a back-off the timer waits for its end. A report that failed then goes with the next event's, never on its own. */
  function schedule(): void {
    if (timer !== undefined || !(queue.length || (unreported && backingOff()))) return;
    timer = timers.setTimeout(() => {
      timer = undefined;
      pump(true);
    }, Math.min(Math.max(flushInterval, backoffUntil - now()), 2 ** 31 - 1));
    (timer as { unref?: () => void }).unref?.();
  }

  // Flags: one answer per distinct id, reused for `ttl`; one request in flight per id.
  let cache: { id: string; at: number; flags: Record<string, FlagValue> } | null = null;
  let pending: { id: string; p: Promise<boolean> } | null = null;
  let flagsBackoffUntil = 0;
  const exposed = new Set<string>();
  /** The gate was told who the current id is; false once a `$identify` of it was lost. */
  let linked = true;

  /** Fetch (or reuse) the current id's answer; true when one is in the cache for that id. */
  function load(): Promise<boolean> {
    const forId = id;
    if (cache?.id === forId && now() - cache.at < ttl) return Promise.resolve(true);
    if (pending?.id === forId) return pending.p;
    if (now() < flagsBackoffUntil) return Promise.resolve(cache?.id === forId);
    const p = (async () => {
      // A gate that never answers: the request is aborted, and the wait ends even if the transport ignores the signal.
      const signal = AbortSignal.timeout(FLAGS_TIMEOUT);
      const timedOut = new Promise<never>((_, no) => signal.addEventListener("abort", () => no(signal.reason), { once: true }));
      timedOut.catch(() => undefined);
      let wait = ttl;
      try {
        const { url, init } = leanRequest(dsn, "/flags?v=2", { token: dsn.publicKey, distinct_id: forId, ...(person ? { person_properties: person } : {}) });
        const res = await Promise.race([send(url, { ...init, signal }), timedOut]);
        if (res.status === 429 || res.status === 503) wait = retryAfter(res.headers.get("retry-after"), now()) * 1000;
        if (!res.ok) throw new Error(`flags: ${res.status}`);
        const body: unknown = await Promise.race([res.json(), timedOut]);
        // `errorsWhileComputingFlags` (a gate without its config) is no answer.
        const raw = isObj(body) && isObj(body["flags"]) && body["errorsWhileComputingFlags"] !== true ? body["flags"] : null;
        if (!raw) throw new Error("flags: no answer");
        const flags: Record<string, FlagValue> = {};
        for (const [k, d] of Object.entries(raw)) {
          // Each flag's variant, else whether it is on.
          const v = isObj(d) ? (d["variant"] ?? d["enabled"]) : undefined;
          if (typeof v === "boolean" || typeof v === "string") flags[k] = v;
        }
        cache = { id: forId, at: now(), flags };
      } catch {
        // the last answer stands (stale is better than none); without one, every flag reads false. Not asked again
        // for `ttl`, or a 429/503's `Retry-After`.
        flagsBackoffUntil = now() + wait;
      }
      return cache?.id === forId;
    })();
    pending = { id: forId, p };
    void p.then(() => {
      if (pending?.p === p) pending = null;
    });
    return p;
  }

  const known = (): Record<string, FlagValue> => (cache?.id === id ? cache.flags : {});

  /** Queue one event; `lost`: see `Queued`; `ids`: random ids of the SDK's own, sent as they are (the card rule takes some). */
  function add(event: string, props?: Record<string, unknown>, lost?: () => unknown, ids?: Record<string, string>): void {
    if (backingOff() && !lost) {
      throwAway(1);
      return schedule();
    }
    // The client's release / environment and the flags known so far ride as properties; the caller's own win.
    const properties: Record<string, unknown> = {
      $lib: LIB, ...(opts.release ? { $release: opts.release } : {}), ...(opts.environment ? { $environment: opts.environment } : {}),
      ...Object.fromEntries(Object.entries(known()).map(([k, v]) => [`$feature/${k}`, v])),
      ...(props ? (scrub ? (scrub.value(props) as Record<string, unknown>) : props) : {}),
      ...ids,
    };
    const ev: V1Event = { event, uuid: crypto.randomUUID(), distinct_id: id, timestamp: new Date().toISOString(), session_id: sessionId, properties };
    const bytes = JSON.stringify(ev).length;
    if (queue.length >= maxEvents || queuedBytes + bytes > maxBytes) return void lost?.();
    queue.push({ ev, bytes, ...(lost ? { lost } : {}) });
    queuedBytes += bytes;
    if (queue.length >= flushAt) pump(false);
    else schedule();
  }

  const api: Analytics = {
    track: (event, props) => add(event, props),
    identify(distinctId, personProperties) {
      if (!distinctId || (distinctId === id && linked && !personProperties)) return;
      if (distinctId !== id) {
        // Another person: none of the last one's properties, nor its lost `$identify`.
        person = undefined;
        linked = true;
      }
      id = distinctId;
      write(ID_KEY, distinctId);
      if (personProperties) person = { ...person, ...personProperties };
      // After a lost one, everything this id was given: what the lost one carried is set nowhere yet.
      const set = linked ? personProperties : person;
      linked = true;
      add("$identify", set ? { $set: set } : {}, () => {
        if (id === distinctId) linked = false;
      }, { $anon_distinct_id: anonId });
    },
    reset() {
      id = anonId = crypto.randomUUID();
      sessionId = crypto.randomUUID();
      write(ANON_KEY, anonId);
      write(ID_KEY, ""); // the store has no remove; an empty id reads as none
      person = undefined;
      linked = true;
      cache = null;
      exposed.clear();
    },
    distinctId: () => id,
    async flag(key) {
      const forId = id;
      const answered = await load();
      const flags = cache?.id === forId ? cache.flags : {};
      const value = flags[key] ?? false;
      const k = `${forId}\u0000${key}\u0000${String(value)}`;
      // Not once somebody else is current (`reset`, `identify` while it was asked): it was not their answer.
      if (answered && id === forId && !exposed.has(k)) {
        exposed.add(k);
        add("$feature_flag_called", { $feature_flag: key, $feature_flag_response: value }, () => exposed.delete(k));
      }
      return value;
    },
    async flags() {
      const forId = id;
      await load();
      return cache?.id === forId ? { ...cache.flags } : {};
    },
    flush(timeoutMs = 2000) {
      return withTimeout((async () => {
        const from = flushed;
        do {
          pump(true);
          await inflight;
        } while (inflight || (queue.length && !backingOff()));
        // Now, back-off or not: a process may end after its flush.
        if (unreported) await report();
        flushed = thrown;
        return thrown === from && !queue.length;
      })(), timeoutMs, timers);
    },
  };
  return api;
}
