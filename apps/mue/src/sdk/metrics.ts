// Provenance: `@mue/telemetry`'s `metrics()` for Bun/Node backends: Mue's own RED + vitals minute aggregates (plan P2
// "Metric series", `src/telemetry/metrics.ts`) posted as Mue-own JSON to the gate's `POST /v1/m` (`{release?,
// environment?, rows}`, the public key as a bearer token). The request wrapper fits the WHATWG `fetch(Request) →
// Response` handler shape that Bun.serve and Hono export; the event-loop lag is an interval-drift sampler, the common
// public technique. Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was
// consulted (A12). Web APIs only: host vitals (CPU, RSS) come from the caller.
import { parseDsn } from "../telemetry/envelope.ts";
import { MetricsAggregator, templateRoute } from "../telemetry/metrics.ts";
import { backoffFor, leanRequest, type Options } from "./core.ts";

/** Interval timers; the global ones by default (unref'd where the host has `unref`, so they never hold a process open). */
export interface MetricsTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface MetricsOptions extends Pick<Options, "dsn" | "transport"> {
  release?: string;
  environment?: string;
  /** `''` or `<key>=<variant>` of the project's one split flag, read at each sample. */
  flag?: () => string;
  /** A request's route name (default `routeTemplate`: method and path, ids as `:id`). */
  route?: (req: Request) => string;
  /** Host vitals the SDK cannot read without host APIs (e.g. `{cpu_pct, rss_mb}`), sampled at each send. */
  vitals?: () => Record<string, number>;
  /** ms between sends (default 60000). */
  interval?: number;
  /** ms between event-loop lag samples (default 100; 0 turns the sampler off). */
  lagInterval?: number;
  /** The clock (default `Date.now`). */
  now?: () => number;
  timers?: MetricsTimers;
}

export interface Metrics {
  /** Wraps a `fetch`-style handler: one RED sample per request; a throw or a 5xx counts as an error. */
  wrap<A extends unknown[]>(handler: (req: Request, ...rest: A) => Response | Promise<Response>): (req: Request, ...rest: A) => Promise<Response>;
  /** One sample by hand: a request (or job) on `route` that took `ms`. */
  record(route: string, ms: number, error?: boolean): void;
  /** One sample of a vital. */
  gauge(name: string, value: number): void;
  /** Sample the vitals, then post every completed minute (the timer does this each `interval`). */
  flush(): Promise<void>;
  /** Stop the timers and post everything, the current minute included. */
  stop(): Promise<void>;
}

/** `GET /users/42/files/9f86d081884c7d65` → `GET /users/:id/files/:id`: numeric, UUID and hex (8+, with a digit) segments. */
export function routeTemplate(req: Request): string {
  let path = "/";
  try {
    path = new URL(req.url).pathname;
  } catch {
    // a relative URL: the root
  }
  return templateRoute(`${req.method} ${path}`);
}

const defaultTimers: MetricsTimers = {
  setInterval(fn, ms) {
    const t = setInterval(fn, ms);
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

export function metrics(opts: MetricsOptions): Metrics {
  const dsn = parseDsn(opts.dsn);
  const send = opts.transport ?? ((u, i) => fetch(u, i));
  const now = opts.now ?? Date.now;
  const timers = opts.timers ?? defaultTimers;
  const route = opts.route ?? routeTemplate;
  const agg = new MetricsAggregator(now, { release: opts.release ?? "" });
  const at = (kind: "route" | "vital", name: string, ms: number, error: boolean) => {
    agg.flag = opts.flag?.() ?? "";
    agg.record(kind, name, ms, error);
  };

  // Event-loop lag: how late an interval fires; the p99 of a send's samples is one `event_loop_p99_ms` vital.
  let lags: number[] = [];
  const lagMs = opts.lagInterval ?? 100;
  let last = now();
  const lagTimer = lagMs > 0 ? timers.setInterval(() => {
    const t = now();
    lags.push(Math.max(0, t - last - lagMs));
    last = t;
  }, lagMs) : undefined;

  let backoffUntil = 0;
  async function post(everything: boolean): Promise<void> {
    const t = now();
    // Backing off: the rows stay in the aggregator and go with a later send.
    if (t < backoffUntil) return;
    const rows = agg.drain(everything ? Number.POSITIVE_INFINITY : t);
    if (!rows.length) return;
    const body = { release: agg.release, ...(opts.environment ? { environment: opts.environment } : {}), rows: rows.map(({ release: _r, ...r }) => r) };
    const { url, init } = leanRequest(dsn, "/v1/m", body);
    try {
      const res = await send(url, init);
      const s = backoffFor(res, "metrics");
      if (s > 0) backoffUntil = now() + s * 1000;
      await res.arrayBuffer().catch(() => undefined);
    } catch {
      // a network failure: these minutes are lost (no retry)
    }
  }

  function sample(): void {
    if (lags.length) {
      const s = lags.sort((a, b) => a - b);
      at("vital", "event_loop_p99_ms", Math.round(s[Math.min(s.length - 1, Math.floor(s.length * 0.99))]! * 10) / 10, false);
      lags = [];
    }
    let v: Record<string, number> = {};
    try {
      v = opts.vitals?.() ?? {};
    } catch {
      // the caller's vitals failed this time
    }
    for (const [name, value] of Object.entries(v)) if (Number.isFinite(value)) at("vital", name, value, false);
  }

  const sendTimer = timers.setInterval(() => void m.flush(), opts.interval ?? 60_000);

  const m: Metrics = {
    wrap(handler) {
      return async function (this: unknown, req, ...rest) {
        const t = performance.now();
        let failed = true;
        try {
          const res = await handler.call(this, req, ...rest);
          failed = res.status >= 500;
          return res;
        } finally {
          at("route", route(req), performance.now() - t, failed);
        }
      };
    },
    record: (name, ms, error = false) => at("route", name, ms, error),
    gauge: (name, value) => at("vital", name, value, false),
    async flush() {
      sample();
      await post(false);
    },
    async stop() {
      if (lagTimer !== undefined) timers.clearInterval(lagTimer);
      timers.clearInterval(sendTimer);
      sample();
      await post(true);
    },
  };
  return m;
}
