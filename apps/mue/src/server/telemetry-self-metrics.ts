// Mue's own metrics (ADR 0018 "P2", plan telemetry-p2 "Metric series → Mue itself"): written in process straight to
// the telemetry pool for Mue's own project (`tp_mue`, D13), because Mue is the server and a gate hop would add nothing.
// Each process aggregates route RED (by Hono route template), and every 60 s flushes completed minutes plus its vitals
// (CPU %, RSS, event-loop lag p99, free disk under MUE_HOME); the leader adds pool counts (`pg_stat_activity` by the
// pools' `application_name`) and `pg_stat_statements` deltas. A failed flush (the telemetry pool exhausted, Postgres
// down) counts that minute as a `mue` drop and moves on: never retried in a loop, never on the work pool.
import { statfsSync } from "node:fs";
import type { MiddlewareHandler } from "hono";
import { MetricsAggregator, type MetricRow } from "../telemetry/metrics.ts";
import type { Ctx } from "./context.ts";
import { upsertMetrics, type CleanMetric } from "./telemetry-ingest-p2.ts";
import { KEEP } from "./telemetry-issues.ts";

export const MUE_PROJECT = "tp_mue";
const FLUSH_MS = 60_000;

const toClean = (r: MetricRow): CleanMetric => ({
  project_id: MUE_PROJECT, minute: new Date(r.minute), kind: r.kind, name: r.name, release: r.release, flag: r.flag, count: r.count, errors: r.errors,
  sum: r.sum, max: r.max, hist: r.hist,
});

/**
 * Write rows for Mue's own project, or count the minute as dropped (`metric`, `self_flush_failed`, source `mue`).
 * `rethrow`: after counting, throw the failure (a leader job's, so `leader_jobs` shows it failing); the flush timer
 * keeps the boolean.
 */
export async function writeSelfRows(ctx: Ctx, rows: MetricRow[], o: { rethrow?: boolean } = {}): Promise<boolean> {
  if (!rows.length) return true;
  try {
    await ctx.tsql.begin((t) => upsertMetrics(t, rows.map(toClean)));
    return true;
  } catch (e) {
    await ctx.tsql`
      insert into telemetry.ingest_drops (project_id, hour, category, reason, source, count) values (${MUE_PROJECT}, date_trunc('hour', now()), 'metric', 'self_flush_failed', 'mue', ${rows.length})
      on conflict (project_id, hour, category, reason, source) do update set count = ingest_drops.count + excluded.count`.catch(() => {});
    if (o.rethrow) throw e;
    return false;
  }
}

/** The event loop's lag: an interval that should fire every 100 ms, recording how late it fires (ms). */
function lagSampler(): { take(): number[]; stop(): void } {
  let samples: number[] = [];
  let last = performance.now();
  const timer = setInterval(() => {
    const t = performance.now();
    samples.push(Math.max(0, t - last - 100));
    last = t;
  }, 100);
  (timer as { unref?: () => void }).unref?.();
  return {
    take() {
      const s = samples;
      samples = [];
      return s;
    },
    stop: () => clearInterval(timer),
  };
}

export interface SelfMetrics {
  /** Hono middleware: one RED sample per request, by route template (`c.req.routePath`), 5xx counted as errors. */
  middleware: MiddlewareHandler;
  /** Flush completed minutes and vitals now (tests; the timer calls it every 60 s). */
  flush(now?: number): Promise<void>;
  stop(): void;
}

/**
 * The process's aggregator. `release`: Mue's version (its rows' release, so a slowed route shows by release). Off when
 * `MUE_METRICS=0` (B14 measures the middleware's overhead with it on and off).
 */
export function selfMetrics(ctx: Ctx, o: { release: string; home?: string; timer?: boolean }): SelfMetrics {
  const agg = new MetricsAggregator(() => Date.now(), { release: o.release, flag: "" });
  const lag = lagSampler();
  let cpu = process.cpuUsage();
  let cpuAt = performance.now();
  const middleware: MiddlewareHandler = async (c, next) => {
    const t = performance.now();
    let failed = false;
    try {
      await next();
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      // Telemetry's own routes are left out: a crash loop must not become Mue's latency alert (D13, no feedback loop).
      const route = c.req.routePath;
      if (!c.req.path.startsWith("/v1/telemetry/")) agg.record("route", `${c.req.method} ${route && route !== "/*" ? route : "(unmatched)"}`, performance.now() - t, failed || c.res.status >= 500);
    }
  };
  const flush = async (now = Date.now()) => {
    const wall = performance.now() - cpuAt;
    const used = process.cpuUsage(cpu);
    cpu = process.cpuUsage();
    cpuAt = performance.now();
    if (wall > 0) agg.gauge("vital", "cpu_pct", Math.round(((used.user + used.system) / 1000 / wall) * 1000) / 10);
    agg.gauge("vital", "rss_mb", Math.round(process.memoryUsage().rss / 1048576));
    const lags = lag.take().sort((a, b) => a - b);
    if (lags.length) agg.gauge("vital", "event_loop_p99_ms", Math.round(lags[Math.min(lags.length - 1, Math.floor(lags.length * 0.99))]! * 10) / 10);
    if (o.home) {
      try {
        const s = statfsSync(o.home);
        agg.gauge("vital", "disk_free_pct", Math.round((s.bavail / s.blocks) * 1000) / 10);
      } catch {
        // no such directory (tests): no disk vital
      }
    }
    // Vitals were gauged into the current minute: drain it too (minutes are merged in SQL, so a later write adds).
    await writeSelfRows(ctx, agg.drain(now + FLUSH_MS));
  };
  const timer = o.timer === false ? null : setInterval(() => void flush(), FLUSH_MS);
  (timer as { unref?: () => void } | null)?.unref?.();
  return {
    middleware,
    flush,
    stop() {
      if (timer) clearInterval(timer);
      lag.stop();
    },
  };
}

/** Pool counts (leader, every minute): connections by pool and state, and those waiting on a lock, as `pool` gauges. */
export async function poolRows(ctx: Ctx, release: string, now = Date.now()): Promise<MetricRow[]> {
  const rows = await ctx.tsql<{ app: string; state: string; n: number }[]>`
    select application_name as app, case when wait_event_type = 'Lock' then 'lock_wait' else coalesce(state, 'unknown') end as state, count(*)::int as n
    from pg_stat_activity where datname = current_database() and application_name in ('mue-work', 'mue-telemetry') group by 1, 2 order by 1, 2`;
  const agg = new MetricsAggregator(() => now, { release, flag: "" });
  for (const r of rows) agg.gauge("pool", `${r.app}:${r.state}`, r.n);
  return agg.drain(now + FLUSH_MS);
}

/** Contexts whose `pg_stat_statements` absence was reported (once, until it is seen again). */
const unavailable = new WeakSet<Ctx>();
const TOP_STATEMENTS = 50;
/** A stored snapshot older than this many minutes is a leader gap's: re-baselined, no deltas booked (P4-6). */
const SNAPSHOT_FRESH_MIN = 5;

/**
 * Statement text that may carry a credential: Postgres parameterises queries, not `CREATE`/`ALTER ROLE … PASSWORD '…'`
 * and other utility statements. Anything naming a password, a SCRAM verifier or a URL with a login is withheld whole.
 */
const CREDENTIAL_TEXT = "password|scram-sha-256\\$|://[^/\\s]*@";
/** Stored in its place; it must not match `CREDENTIAL_TEXT`, or its row would be rewritten every minute. */
const WITHHELD = "(text withheld: it carries a credential)";

/** The schema `pg_stat_statements` lives in; throws when the extension is not created in this database. */
async function statementsSchema(ctx: Ctx): Promise<string> {
  // The view lives in the extension's schema, which the telemetry pool's `search_path` (telemetry) does not include.
  const [ext] = await ctx.tsql<{ schema: string }[]>`
    select n.nspname as schema from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'pg_stat_statements'`;
  if (!ext) throw new Error("the extension is not created in this database");
  return ext.schema;
}

/** Whether `pg_stat_statements` can be read now (created and preloaded): what `mue metrics db` reports, live. */
export async function statementsReadable(ctx: Ctx): Promise<boolean> {
  try {
    await ctx.tsql`select 1 from ${ctx.tsql(await statementsSchema(ctx))}.pg_stat_statements limit 1`;
    return true;
  } catch {
    return false;
  }
}

/**
 * `pg_stat_statements` deltas (leader, every minute): the top 50 statements by execution time this minute as `db` rows
 * (name = queryid; count = calls, sum = ms; the mean call lands in one bucket). One statement computes them in SQL
 * (P4 C4): it reads the view (summed per queryid over users and nesting levels), joins the snapshot stored in
 * `db_statements` (each statement's text, kept once and already parameterised by Postgres, ≤ 8 KB, and its last
 * `calls` / `ms`), returns the deltas and stores the new snapshot: only the rows whose counts changed, and an unchanged
 * one once a day so its `seen_at` says the view still holds it (rewriting every row every minute was gigabytes of WAL a
 * day). Whichever node leads reads the same snapshot, so a minute is never lost or counted twice when the lead moves.
 * A statement reset (`pg_stat_statements_reset`) makes counts go down: its whole count is this minute's. The first
 * snapshot ever (none stored), or one whose newest `seen_at` is older than `SNAPSHOT_FRESH_MIN` (a leader gap: no node
 * ran the minute's jobs; a led minute always changes some row, this statement's own at least), only sets the baseline,
 * so a gap's calls never land in one minute.
 * Rows the view no longer holds are pruned once their `seen_at` (`first_seen` for a row from before 0058, which has
 * none) is older than the metrics' retention (the digests their text names are gone by then).
 * Text that may carry a credential (`CREDENTIAL_TEXT`) is never stored; rows an earlier release stored with it are
 * cleared first, every minute, also without the extension (a node still on that release may write one more).
 * Without the extension it answers no rows and is reported unavailable once (stderr and a `db` drop row) until it is
 * seen again; it is looked for every minute, so an extension created after Mue started is picked up without a
 * restart. The rest of A10 runs either way. `schema`: where the view is read (default: the extension's; a test points
 * it at a table of its own, since the test cluster cannot preload the library).
 */
export async function statementRows(ctx: Ctx, release: string, o: { now?: number; schema?: string } = {}): Promise<MetricRow[]> {
  const now = o.now ?? Date.now();
  await ctx.tsql`update telemetry.db_statements set query = ${WITHHELD} where query ~* ${CREDENTIAL_TEXT}`;
  let top: { queryid: string; calls: number; ms: number }[];
  try {
    const schema = o.schema ?? (await statementsSchema(ctx));
    // Every CTE reads the statement's snapshot: the join below sees `db_statements` as it was before the upsert.
    top = await ctx.tsql`
      with cur as (
        select queryid::text as queryid, case when bool_or(query ~* ${CREDENTIAL_TEXT}) then ${WITHHELD} else min(left(query, 8192)) end as query, sum(calls)::bigint as calls, sum(total_exec_time)::float8 as ms
        from ${ctx.tsql(schema)}.pg_stat_statements
        where dbid = (select oid from pg_database where datname = current_database()) and queryid is not null group by 1
      ), snap as (
        -- Filtered here, not by a \`where\` on the update: that one still locks (and logs) every row it skips.
        insert into telemetry.db_statements (queryid, query, calls, ms, seen_at)
        select c.queryid, c.query, c.calls, c.ms, now() from cur c left join telemetry.db_statements p on p.queryid = c.queryid
        where (p.calls, p.ms) is distinct from (c.calls, c.ms) or p.seen_at < now() - interval '1 day'
        on conflict (queryid) do update set calls = excluded.calls, ms = excluded.ms, seen_at = excluded.seen_at
      ), d as (
        -- A statement new since the snapshot, or whose counters went back (a reset), counts its whole count.
        select c.queryid, case when r.whole then c.calls else c.calls - p.calls end as calls, case when r.whole then c.ms else c.ms - p.ms end as ms
        from cur c left join telemetry.db_statements p on p.queryid = c.queryid
        cross join lateral (select coalesce(p.calls > c.calls or p.ms > c.ms, true) as whole) r
      )
      select queryid, calls::float8 as calls, ms from d
      where calls > 0 and (select max(seen_at) from telemetry.db_statements) > now() - make_interval(mins => ${SNAPSHOT_FRESH_MIN})
      order by ms desc limit ${TOP_STATEMENTS}`;
  } catch (e) {
    if (unavailable.has(ctx)) return [];
    unavailable.add(ctx);
    console.error(`telemetry: pg_stat_statements unavailable (${e instanceof Error ? e.message.slice(0, 120) : "error"}); statement digests are off`);
    await ctx.tsql`
      insert into telemetry.ingest_drops (project_id, hour, category, reason, source, count) values (${MUE_PROJECT}, date_trunc('hour', now()), 'metric', 'statements_unavailable', 'mue', 1)
      on conflict do nothing`.catch(() => {});
    return [];
  }
  unavailable.delete(ctx);
  await ctx.tsql`delete from telemetry.db_statements where coalesce(seen_at, first_seen) < now() - make_interval(days => ${KEEP.metrics_minute})`;
  const agg = new MetricsAggregator(() => now, { release, flag: "" });
  for (const d of top) for (let i = 0; i < Math.min(d.calls, 1000); i++) agg.record("db", d.queryid, d.ms / d.calls);
  const out = agg.drain(now + FLUSH_MS);
  // Calls past 1000 add to the count and sum without one sample each.
  for (const r of out) {
    const d = top.find((x) => x.queryid === r.name)!;
    if (d.calls > 1000) Object.assign(r, { count: d.calls, sum: d.ms });
  }
  return out;
}
