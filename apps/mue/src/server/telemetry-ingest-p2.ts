// Telemetry ingest, P2's lists (ADR 0018 "P2", plan telemetry-p2 "The concurrency model"): analytics events, user
// feedback and metric minutes in the same signed batch and transaction as errors, wire-agnostic. Mue cleans every item
// again whatever the gate did (one bad string must never fail a batch) and writes each list set-based: one statement
// per table per batch, groups in key order, so a hot event name or route is one upsert per batch, never one per event
// (H-P2-1). These helpers run inside `ingest`'s transaction at the places its lock order names.
import { occurredAt } from "../telemetry/analytics.ts";
import { cleanFlags } from "../telemetry/flags.ts";
import { safeText } from "../telemetry/normalize.ts";
import { clamp, HEX32 } from "../telemetry/normalize.ts";
import { BUCKETS, flagSplit, MAX_METRIC_NAMES, MAX_METRIC_RELEASES, MAX_METRIC_ROWS, mergeHist, metricMinuteOk } from "../telemetry/metrics.ts";
import type { IngestAnalytics, IngestFeedback, IngestMetrics } from "../telemetry/protocol.ts";
import { newId } from "../domain/ids.ts";
import type { Tx } from "./db.ts";

const UUID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const HASH = /^[0-9a-f]{64}$/;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const text = (v: unknown, max: number): string | null => (typeof v === "string" && v ? safeText(v, max) : null);
/** A 32-hex or dashed id as Postgres prints a uuid, or null when it is not one. */
export const uuidOf = (v: unknown): string | null => {
  if (typeof v !== "string" || !UUID.test(v)) return null;
  const h = v.replace(/-/g, "").toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
/**
 * A client's clock in the gate's window (`occurredAt`): at most 400 days back (older is clamped to that), a day ahead
 * (else Mue's time). A late event (an offline client's queue) keeps its time, so its actor is first seen on its release.
 * `keepDays` (the project's `analytics.retention_days`) clamps it further, to a day inside what the sweep keeps: an
 * event older than that would make an actor's first-seen row one the next sweep deletes (R4).
 */
const when = (v: unknown, now: Date, keepDays = 400): Date =>
  new Date(Math.max(occurredAt(typeof v === "number" ? v : NaN, now.getTime()), now.getTime() - (keepDays - 1) * 86_400_000));

/** `contexts.flags.values` (the MIT sentry-javascript feature-flags integration's shape) of an error event. */
export const errorFlags = (contexts: unknown): Record<string, boolean | string> | null =>
  isObj(contexts) && isObj(contexts["flags"]) ? cleanFlags(contexts["flags"]["values"]) : null;

export interface CleanAnalytics {
  project_id: string;
  num: number;
  key: string;
  uuid: string;
  occurred_at: Date;
  event: string;
  distinct_hash: string | null;
  session_id: string | null;
  release: string | null;
  environment: string | null;
  trace_id: string | null;
  flags: Record<string, boolean | string> | null;
  props: Record<string, unknown>;
  wire: string;
}

/** One analytics item cleaned, or null when Mue cannot read it (`malformed`). */
export function cleanAnalytics(item: IngestAnalytics, projectId: string, now: Date, keepDays?: number): CleanAnalytics | null {
  const e = item.event as unknown;
  if (!isObj(e)) return null;
  const event = text(e["event"], 200);
  if (!event) return null;
  const trace = typeof e["trace_id"] === "string" ? e["trace_id"].toLowerCase().replace(/-/g, "") : "";
  return {
    project_id: projectId, num: item.project, key: item.key, uuid: uuidOf(e["uuid"]) ?? crypto.randomUUID(), occurred_at: when(e["occurred_at"], now, keepDays), event,
    distinct_hash: typeof e["distinct_hash"] === "string" && HASH.test(e["distinct_hash"]) ? e["distinct_hash"] : null,
    session_id: text(e["session_id"], 200), release: text(e["release"], 200), environment: text(e["environment"], 64),
    trace_id: HEX32.test(trace) ? trace : null, flags: cleanFlags(e["flags"]),
    props: (isObj(e["props"]) ? (clamp(e["props"], 4) as Record<string, unknown>) : null) ?? {},
    wire: "posthog",
  };
}

export interface CleanFeedback {
  id: string;
  project_id: string;
  num: number;
  key: string;
  event_id: string | null;
  message: string;
  name: string | null;
  contact_hash: string | null;
  url: string | null;
  tags: Record<string, string>;
  release: string | null;
  environment: string | null;
  wire: string;
}

/** One feedback item cleaned, or null (no message: `malformed`). */
export function cleanFeedback(item: IngestFeedback, projectId: string): CleanFeedback | null {
  const f = item.feedback as unknown;
  if (!isObj(f)) return null;
  const message = text(f["message"], 4096);
  if (!message) return null;
  const tags: Record<string, string> = {};
  if (isObj(f["tags"])) for (const [k, v] of Object.entries(f["tags"]).slice(0, 20)) if (typeof v === "string") tags[safeText(k, 200)] = safeText(v, 200);
  return {
    id: newId("fb"), project_id: projectId, num: item.project, key: item.key, event_id: uuidOf(f["event_id"]), message, name: text(f["name"], 200),
    contact_hash: typeof f["contact_hash"] === "string" && HASH.test(f["contact_hash"]) ? f["contact_hash"] : null,
    url: text(f["url"], 2048), tags, release: text(f["release"], 200), environment: text(f["environment"], 64),
    wire: item.wire === "user_report" ? "user_report" : "feedback",
  };
}

const KINDS = new Set(["route", "pool", "db", "vital"]);
const MAX_COUNT = 1e7;
const MAX_MS = 1e7;

export interface CleanMetric {
  project_id: string;
  minute: Date;
  kind: string;
  name: string;
  release: string;
  flag: string;
  count: number;
  errors: number;
  sum: number;
  max: number;
  hist: number[];
}

/**
 * One metric row cleaned (counts and values clamped, `hist` exactly 24 non-negative integers), `"window"` for a minute
 * outside the window the gate keeps too (`metricMinuteOk`), or null for a shape Mue cannot read.
 */
export function cleanMetric(r: unknown, projectId: string, now: Date): CleanMetric | "window" | null {
  if (!isObj(r)) return null;
  const kind = typeof r["kind"] === "string" && KINDS.has(r["kind"]) ? r["kind"] : null;
  const name = text(r["name"], 200);
  const m = r["minute"];
  if (!kind || !name || typeof m !== "number" || !Number.isFinite(m)) return null;
  const minute = Math.floor(m / 60_000) * 60_000;
  const h = r["hist"];
  if (!Array.isArray(h) || h.length !== BUCKETS || h.some((x) => typeof x !== "number" || !Number.isFinite(x) || x < 0)) return null;
  if (!metricMinuteOk(minute, now.getTime())) return "window";
  const n = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(v, max) : 0);
  const count = Math.trunc(n(r["count"], MAX_COUNT));
  return {
    project_id: projectId, minute: new Date(minute), kind, name, release: text(r["release"], 200) ?? "", flag: text(r["flag"], 400) ?? "", count,
    errors: Math.min(count, Math.trunc(n(r["errors"], MAX_COUNT))), sum: n(r["sum"], MAX_COUNT * MAX_MS), max: n(r["max"], MAX_MS),
    hist: h.map((x) => Math.min(Math.trunc(x as number), MAX_COUNT)),
  };
}

/**
 * The rows of one `/v1/m` body cleaned, under the gate's limits (one set, `metrics.ts`): `bad` counts rows Mue cannot
 * read (an item without a `rows` list counts one), `trimmed` rows past `MAX_METRIC_ROWS` or outside the minute window
 * (neither is stored), `folded` the rows kept whose flag was not the project's split flag (`split`), merged unflagged.
 */
export function cleanMetrics(item: IngestMetrics, projectId: string, now: Date, split: ReadonlySet<string> = new Set()): { rows: CleanMetric[]; bad: number; trimmed: number; folded: number } {
  if (!Array.isArray(item.rows)) return { rows: [], bad: 1, trimmed: 0, folded: 0 };
  const rows: CleanMetric[] = [];
  const flags = flagSplit(split);
  let bad = 0;
  let trimmed = Math.max(0, item.rows.length - MAX_METRIC_ROWS);
  for (const r of item.rows.slice(0, MAX_METRIC_ROWS)) {
    const c = cleanMetric(r, projectId, now);
    if (c === "window") trimmed++;
    else if (!c) bad++;
    else rows.push({ ...c, flag: flags.keep(c.flag) });
  }
  return { rows, bad, trimmed, folded: flags.cut };
}

const cmp = (a: readonly (string | number)[], b: readonly (string | number)[]) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return 0;
};

/**
 * At most `MAX_METRIC_NAMES` names per (project, minute, kind) in `metrics_minute`, whichever keys and batches send them:
 * a row with a name its minute has not seen yet, past that, is kept under `other` (the gate folds per body only, so
 * many bodies could add 200 names each). Concurrent batches may each add a few past the cap; never unbounded. Returns
 * the rows (copies) and, per project, how many were folded.
 */
export async function capMetricNames(t: Tx, rows: CleanMetric[]): Promise<{ rows: CleanMetric[]; folded: Map<string, number> }> {
  const folded = new Map<string, number>();
  if (!rows.length) return { rows, folded };
  const k = (p: string, minute: number, kind: string) => `${p}\n${minute}\n${kind}`;
  const groups = [...new Map(rows.map((r) => [k(r.project_id, r.minute.getTime(), r.kind), r])).values()];
  const seen = new Map<string, Set<string>>();
  for (const g of await t<{ project_id: string; mi: number; kind: string; names: string[] }[]>`
    select project_id, (extract(epoch from minute) * 1000)::float8 as mi, kind, array_agg(distinct name) as names from telemetry.metrics_minute
    where (project_id, minute, kind) in (select p, to_timestamp(mi / 1000.0), kd from unnest(${groups.map((r) => r.project_id)}::text[], ${groups.map((r) => r.minute.getTime())}::float8[], ${groups.map((r) => r.kind)}::text[]) as x(p, mi, kd))
    group by 1, 2, 3`) seen.set(k(g.project_id, g.mi, g.kind), new Set(g.names.filter((n) => n !== "other")));
  const out = rows.map((r) => {
    const id = k(r.project_id, r.minute.getTime(), r.kind);
    let names = seen.get(id);
    if (!names) seen.set(id, (names = new Set()));
    if (r.name === "other" || names.has(r.name)) return r;
    if (names.size < MAX_METRIC_NAMES) {
      names.add(r.name);
      return r;
    }
    folded.set(r.project_id, (folded.get(r.project_id) ?? 0) + 1);
    return { ...r, name: "other" };
  });
  return { rows: out, folded };
}

/**
 * At most `MAX_METRIC_RELEASES` releases per (project, minute) in `metrics_minute`, as `capMetricNames` caps names: a
 * row whose release its minute has not seen yet, past that, is kept under release `other` (a client can name any
 * release; each one is a row per name and kind). Concurrent batches may each add a few past the cap. Returns the rows
 * (copies) and, per project, how many were folded.
 */
export async function capMetricReleases(t: Tx, rows: CleanMetric[]): Promise<{ rows: CleanMetric[]; folded: Map<string, number> }> {
  const folded = new Map<string, number>();
  if (!rows.length) return { rows, folded };
  const k = (p: string, minute: number) => `${p}\n${minute}`;
  const groups = [...new Map(rows.map((r) => [k(r.project_id, r.minute.getTime()), r])).values()];
  const seen = new Map<string, Set<string>>();
  for (const g of await t<{ project_id: string; mi: number; releases: string[] }[]>`
    select project_id, (extract(epoch from minute) * 1000)::float8 as mi, array_agg(distinct release) as releases from telemetry.metrics_minute
    where (project_id, minute) in (select p, to_timestamp(mi / 1000.0) from unnest(${groups.map((r) => r.project_id)}::text[], ${groups.map((r) => r.minute.getTime())}::float8[]) as x(p, mi))
    group by 1, 2`) seen.set(k(g.project_id, g.mi), new Set(g.releases.filter((r) => r !== "other")));
  const out = rows.map((r) => {
    const id = k(r.project_id, r.minute.getTime());
    let releases = seen.get(id);
    if (!releases) seen.set(id, (releases = new Set()));
    if (r.release === "other" || releases.has(r.release)) return r;
    if (releases.size < MAX_METRIC_RELEASES) {
      releases.add(r.release);
      return r;
    }
    folded.set(r.project_id, (folded.get(r.project_id) ?? 0) + 1);
    return { ...r, release: "other" };
  });
  return { rows: out, folded };
}

/**
 * Lock order step 6: `metrics_minute`, rows with the same key merged in JS first (two processes' minutes), then one
 * upsert in key order merging `hist` element-wise in SQL.
 */
export async function upsertMetrics(t: Tx, rows: CleanMetric[]): Promise<number> {
  const groups = new Map<string, CleanMetric>();
  for (const r of rows) {
    const id = JSON.stringify([r.project_id, r.minute.getTime(), r.kind, r.name, r.release, r.flag]);
    const g = groups.get(id);
    if (!g) groups.set(id, { ...r, hist: [...r.hist] });
    else Object.assign(g, { count: g.count + r.count, errors: g.errors + r.errors, sum: g.sum + r.sum, max: Math.max(g.max, r.max), hist: mergeHist(g.hist, r.hist) });
  }
  if (!groups.size) return 0;
  const sorted = [...groups.values()].sort((a, b) => cmp([a.project_id, a.minute.getTime(), a.kind, a.name, a.release, a.flag], [b.project_id, b.minute.getTime(), b.kind, b.name, b.release, b.flag]));
  const col = <K extends keyof CleanMetric>(k: K) => sorted.map((r) => r[k]);
  // `hist` travels as one flat array (Postgres arrays of arrays must be rectangular; slices rebuild each row's 24). Buckets
  // are int8 like `count`: a hot key's sums never overflow (one row is clamped at 1e7, a sum is not).
  await t`
    insert into telemetry.metrics_minute as m (project_id, minute, kind, name, release, flag, count, errors, sum, max, hist)
    select p, to_timestamp(mi / 1000.0), k, n, r, f, c, e, s, mx, (${sorted.flatMap((r) => r.hist)}::int8[])[(i - 1) * ${BUCKETS} + 1 : i * ${BUCKETS}]
    from unnest(${col("project_id")}::text[], ${sorted.map((r) => r.minute.getTime())}::float8[], ${col("kind")}::text[], ${col("name")}::text[], ${col("release")}::text[],
                ${col("flag")}::text[], ${col("count")}::int8[], ${col("errors")}::int8[], ${col("sum")}::float8[], ${col("max")}::float8[]) with ordinality as x(p, mi, k, n, r, f, c, e, s, mx, i)
    order by i
    on conflict (project_id, minute, kind, name, release, flag) do update set
      count = m.count + excluded.count, errors = m.errors + excluded.errors, sum = m.sum + excluded.sum, max = greatest(m.max, excluded.max),
      hist = (select array_agg(a + b order by o) from unnest(m.hist, excluded.hist) with ordinality as h(a, b, o))`;
  return sorted.length;
}

/** The raw analytics rows: one multi-row insert, no lock beyond the insert. Returns the project of each new row. */
export async function insertAnalytics(t: Tx, rows: CleanAnalytics[], receivedAt: Date): Promise<string[]> {
  if (!rows.length) return [];
  const r = await t<{ project_id: string }[]>`
    insert into telemetry.analytics_events ${t(rows.map((x) => ({
      project_id: x.project_id, received_at: receivedAt, uuid: x.uuid, occurred_at: x.occurred_at, event: x.event, distinct_hash: x.distinct_hash, session_id: x.session_id,
      release: x.release, environment: x.environment, trace_id: x.trace_id, flags: x.flags ? t.json(x.flags as never) : null, props: t.json(x.props as never), wire: x.wire,
    })) as never)} on conflict do nothing returning project_id`;
  return r.map((x) => x.project_id);
}

/** The feedback rows (their issue linked when known): one multi-row insert. */
export async function insertFeedback(t: Tx, rows: (CleanFeedback & { issue_id: string | null })[], receivedAt: Date): Promise<void> {
  if (!rows.length) return;
  await t`
    insert into telemetry.feedback ${t(rows.map((f) => ({
      id: f.id, project_id: f.project_id, received_at: receivedAt, event_id: f.event_id, issue_id: f.issue_id, message: f.message, name: f.name, contact_hash: f.contact_hash,
      url: f.url, tags: t.json(f.tags as never), release: f.release, environment: f.environment, payload: t.json({ wire: f.wire } as never),
    })) as never)}`;
}
