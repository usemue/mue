// Provenance: Mue's own RED / vitals minute aggregates (plan P2 "Metric series"): fixed log-scale histograms so minutes
// and processes merge exactly, the `POST /v1/m` body and its clamps (plan P2 "Edge limits"). The bucket-histogram idea
// is the common public one (Prometheus / OpenMetrics histograms, HdrHistogram); no code was taken. Written for Mue; no
// FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was consulted (A12). Web APIs only.
import { MAX_VARIANTS, type FlagDef } from "./flags.ts";
import { safeText } from "./normalize.ts";

/**
 * Upper bounds (ms, inclusive) of buckets 0–22: about ×1.65 apart, 1 ms to 60 s, rounded to two significant digits.
 * Bucket 23 is everything above 60 s. Literal, never computed, so every engine (gate, Bun, browser) buckets alike.
 */
export const BUCKET_BOUNDS_MS: readonly number[] = [1, 1.6, 2.7, 4.5, 7.4, 12, 20, 33, 55, 90, 150, 240, 400, 670, 1100, 1800, 3000, 4900, 8100, 13000, 22000, 36000, 60000];
export const BUCKETS = 24;
/** Counts, values (ms) and hist buckets are clamped to this. */
export const MAX_METRIC_VALUE = 1e7;
/** Distinct names per kind per minute (aggregator) or per body (`parseMetricsBatch`); the rest fold into `other`. */
export const MAX_METRIC_NAMES = 200;
/** Distinct `release` values Mue keeps per (project, minute) in `metrics_minute`; the rest are stored as `other`. */
export const MAX_METRIC_RELEASES = 20;
/** Rows of one `/v1/m` body (gate) and of one metrics item (Mue): one limit for both; the rest are cut (`trimmed`). */
export const MAX_METRIC_ROWS = 1000;
/** A row's minute is kept from 2 h back (Mue assumes no partition older) to 5 min ahead (clock skew); else cut (`trimmed`). */
export const METRIC_MAX_AGE_MS = 2 * 3_600_000;
export const METRIC_MAX_AHEAD_MS = 300_000;
/** Distinct values of the split flag: its variants plus `true` / `false`. */
export const MAX_METRIC_FLAG_VALUES = MAX_VARIANTS + 2;
/**
 * Rows one token of the key's analytics bucket pays for (gate), and one unit of the key's minute counter (Mue): a
 * `/v1/m` body costs `metricTokens(rows)`, so 1000 rows cost what 100 analytics events do.
 */
export const METRIC_ROWS_PER_TOKEN = 10;
export const metricTokens = (rows: number): number => Math.max(1, Math.ceil(rows / METRIC_ROWS_PER_TOKEN));
export const METRIC_KINDS: readonly MetricRow["kind"][] = ["route", "pool", "db", "vital"];

export interface MetricRow {
  /** ms, the minute's start. */
  minute: number;
  kind: "route" | "pool" | "db" | "vital";
  name: string;
  release: string;
  /** `''` or `<key>=<variant>` of the project's one split flag. */
  flag: string;
  count: number;
  errors: number;
  sum: number;
  max: number;
  hist: number[];
}

/** The bucket of a value in ms; negative or NaN counts as 0 ms. */
export function bucketOf(ms: number): number {
  if (!(ms > 1)) return 0;
  for (let i = 1; i < BUCKET_BOUNDS_MS.length; i++) if (ms <= BUCKET_BOUNDS_MS[i]!) return i;
  return BUCKETS - 1;
}

export const emptyHist = (): number[] => new Array<number>(BUCKETS).fill(0);

/** Element-wise sum of two histograms (Mue stores buckets as int8, so a sum never overflows). */
export function mergeHist(a: readonly number[], b: readonly number[]): number[] {
  const out = emptyHist();
  for (let i = 0; i < BUCKETS; i++) out[i] = (a[i] ?? 0) + (b[i] ?? 0);
  return out;
}

/**
 * The q-quantile (0–1) of a histogram, interpolated linearly inside the bucket that holds rank `q × total` (bucket 0
 * from 0 ms). The open last bucket has no upper bound: it answers `max` when given, else its lower bound (60 s). A
 * known `max` also caps the answer. 0 for an empty histogram.
 */
export function percentile(hist: readonly number[], q: number, max?: number): number {
  let total = 0;
  for (let i = 0; i < BUCKETS; i++) total += hist[i] ?? 0;
  if (total <= 0) return 0;
  const rank = Math.min(Math.max(q, 0), 1) * total;
  let cum = 0;
  for (let i = 0; i < BUCKETS; i++) {
    const c = hist[i] ?? 0;
    if (c <= 0) continue;
    if (cum + c >= rank) {
      const lo = i === 0 ? 0 : BUCKET_BOUNDS_MS[i - 1]!;
      if (i === BUCKETS - 1) return max !== undefined && max > lo ? max : lo;
      const v = lo + (BUCKET_BOUNDS_MS[i]! - lo) * ((rank - cum) / c);
      return max !== undefined ? Math.min(v, max) : v;
    }
    cum += c;
  }
  return max ?? BUCKET_BOUNDS_MS[BUCKET_BOUNDS_MS.length - 1]!;
}

const MINUTE = 60_000;
const clampValue = (v: number) => Math.min(Math.max(v, 0), MAX_METRIC_VALUE);

function add(row: MetricRow, ms: number, error: boolean): void {
  row.count++;
  if (error) row.errors++;
  row.sum += ms;
  if (ms > row.max) row.max = ms;
  row.hist[bucketOf(ms)]!++;
}

function fold(into: MetricRow, r: MetricRow): void {
  into.count += r.count;
  into.errors += r.errors;
  into.sum += r.sum;
  if (r.max > into.max) into.max = r.max;
  into.hist = mergeHist(into.hist, r.hist);
}

/**
 * One process's minute aggregates. Pure: the clock is injected, nothing is sent. Names are cut to 200 characters and
 * cleaned; past `MAX_METRIC_NAMES` distinct names of one kind in a minute, the rest count under `other`.
 */
export class MetricsAggregator {
  release: string;
  flag: string;
  /** Values folded into `other` past the name cap (for the drop reconcile). */
  folded = 0;
  private rows = new Map<string, MetricRow>();
  private names = new Map<string, number>();

  constructor(private readonly now: () => number, opts: { release?: string; flag?: string } = {}) {
    this.release = safeText(opts.release ?? "", 200);
    this.flag = safeText(opts.flag ?? "", 400);
  }

  private row(kind: MetricRow["kind"], rawName: string): MetricRow {
    const minute = Math.floor(this.now() / MINUTE) * MINUTE;
    let name = safeText(String(rawName), 200) || "other";
    const nk = `${minute}\u0000${kind}`;
    const key = (n: string) => `${nk}\u0000${n}\u0000${this.release}\u0000${this.flag}`;
    if (!this.rows.has(key(name))) {
      const n = this.names.get(nk) ?? 0;
      if (n >= MAX_METRIC_NAMES && name !== "other") {
        name = "other";
        this.folded++;
      } else this.names.set(nk, n + 1);
    }
    let r = this.rows.get(key(name));
    if (!r) this.rows.set(key(name), (r = { minute, kind, name, release: this.release, flag: this.flag, count: 0, errors: 0, sum: 0, max: 0, hist: emptyHist() }));
    return r;
  }

  /** One request / query / checkout taking `ms`; `error` for a 5xx or failure. */
  record(kind: MetricRow["kind"], name: string, ms: number, error = false): void {
    if (!Number.isFinite(ms)) return;
    add(this.row(kind, name), clampValue(ms), error);
  }

  /** One sample of a gauge (a vital: CPU %, RSS MB, loop lag ms, free disk %): count 1, sum = value, max, hist of value. */
  gauge(kind: MetricRow["kind"], name: string, value: number): void {
    this.record(kind, name, value, false);
  }

  /** Rows of every minute that has ended by `nowMs`; the current minute stays. */
  drain(nowMs: number): MetricRow[] {
    const current = Math.floor(nowMs / MINUTE) * MINUTE;
    const out: MetricRow[] = [];
    for (const [k, r] of this.rows) {
      if (r.minute >= current) continue;
      out.push(r);
      this.rows.delete(k);
    }
    for (const k of this.names.keys()) if (Number(k.slice(0, k.indexOf("\u0000"))) < current) this.names.delete(k);
    return out.sort((a, b) => a.minute - b.minute || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  }
}

/**
 * The `flag` values rows may keep: `<split>=<variant>` for each variant of the project's split flag (`metrics.
 * split_by_flag`), `<split>=true` / `<split>=false` for a boolean one; none when the split flag is unset or not a flag
 * the project defines. At most `MAX_METRIC_FLAG_VALUES`, so cardinality is the flag's, never a client's.
 */
export function metricSplit(split: string | null | undefined, flags: readonly Pick<FlagDef, "key" | "variants">[]): ReadonlySet<string> {
  const def = split ? flags.find((f) => f.key === split) : undefined;
  if (!def) return new Set();
  const values = def.variants.length ? def.variants.map((v) => v.key) : ["true", "false"];
  return new Set(values.slice(0, MAX_METRIC_FLAG_VALUES).map((v) => `${def.key}=${v}`));
}

/**
 * The split (`metricSplit`) applied to rows' `flag` (plan P2 "one flag per project (cardinality)"): a value it holds is
 * kept; any other flag becomes `''`, its row merged into the unflagged one, and counts in `cut`.
 */
export function flagSplit(allowed: ReadonlySet<string>): { keep(flag: string): string; cut: number } {
  const out = {
    cut: 0,
    keep(flag: string): string {
      if (!flag || allowed.has(flag)) return flag;
      out.cut++;
      return "";
    },
  };
  return out;
}

const ID_SEGMENT = /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=[a-f]*\d)[0-9a-f]{8,})$/i;

/**
 * A route name with its ids as `:id`: numeric, UUID and hex (8+, with a digit) path segments (`GET /users/42/files/
 * 9f86d081884c7d65` → `GET /users/:id/files/:id`). The SDK names routes so; the gate applies it again to every route
 * row, whoever sent it (an id in a route name is a leak, and one row per id).
 */
export function templateRoute(name: string): string {
  const q = name.indexOf("?");
  const path = q < 0 ? name : name.slice(0, q);
  return path.split("/").map((s) => (ID_SEGMENT.test(s) ? ":id" : s)).join("/") + (q < 0 ? "" : name.slice(q));
}

/** Whether a row's minute is inside the window both the gate and Mue keep. */
export const metricMinuteOk = (minute: number, now: number): boolean => minute >= now - METRIC_MAX_AGE_MS && minute <= now + METRIC_MAX_AHEAD_MS;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isKind = (v: unknown): v is MetricRow["kind"] => typeof v === "string" && (METRIC_KINDS as readonly string[]).includes(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * The gate's `POST /v1/m` body, `{release?, environment?, rows: [{minute, kind, name, flag?, count, errors, sum, max,
 * hist}]}`. A row with a wrong type, an unknown kind, a minute outside the window or a `hist` that is not exactly 24
 * non-negative numbers is dropped; out-of-range numbers are clamped; ids in route names become `:id` (`templateRoute`,
 * whoever named the route); names past `MAX_METRIC_NAMES` per kind fold into
 * `other`; a flag value the split (`metricSplit`) does not hold folds into `''`; same-key rows merge. Each drop, clamp
 * and fold counts once in `trimmed`. Never throws.
 */
export function parseMetricsBatch(json: unknown, now?: number, split: ReadonlySet<string> = new Set()): { rows: MetricRow[]; trimmed: number; read: number; release: string; environment: string | null } {
  let trimmed = 0;
  const body = isObj(json) ? json : {};
  const release = typeof body["release"] === "string" ? safeText(body["release"], 200) : "";
  const environment = typeof body["environment"] === "string" ? safeText(body["environment"], 64) || null : null;
  const list = Array.isArray(body["rows"]) ? (body["rows"] as unknown[]) : [];
  if (list.length > MAX_METRIC_ROWS) trimmed += list.length - MAX_METRIC_ROWS;
  const out = new Map<string, MetricRow>();
  const names = new Map<string, Set<string>>();
  const flags = flagSplit(split);
  for (const raw of list.slice(0, MAX_METRIC_ROWS)) {
    if (!isObj(raw)) {
      trimmed++;
      continue;
    }
    const kind = raw["kind"];
    const name = raw["name"];
    const minute = num(raw["minute"]);
    const count = num(raw["count"]);
    const hist = Array.isArray(raw["hist"]) && raw["hist"].length === BUCKETS ? (raw["hist"] as unknown[]).map(num) : null;
    if (!isKind(kind) || typeof name !== "string" || minute === null || count === null || !hist || hist.includes(null)
      || (now !== undefined && !metricMinuteOk(minute, now))) {
      trimmed++;
      continue;
    }
    let clamped = false;
    const c = (v: number, hi: number) => {
      if (v > hi) clamped = true;
      return Math.min(v, hi);
    };
    const cnt = Math.trunc(c(count, MAX_METRIC_VALUE));
    const row: MetricRow = {
      minute: Math.floor(minute / MINUTE) * MINUTE,
      kind,
      name: (kind === "route" ? templateRoute(safeText(name, 200)) : safeText(name, 200)) || "other",
      release,
      flag: flags.keep(typeof raw["flag"] === "string" ? safeText(raw["flag"], 400) : ""),
      count: cnt,
      errors: Math.trunc(c(num(raw["errors"]) ?? 0, cnt)),
      sum: c(num(raw["sum"]) ?? 0, cnt * MAX_METRIC_VALUE),
      max: c(num(raw["max"]) ?? 0, MAX_METRIC_VALUE),
      hist: hist.map((h) => Math.trunc(c(h ?? 0, MAX_METRIC_VALUE))),
    };
    if (clamped || name.length > 200) trimmed++;
    const seen = names.get(row.kind) ?? new Set<string>();
    names.set(row.kind, seen);
    if (!seen.has(row.name)) {
      if (seen.size >= MAX_METRIC_NAMES && row.name !== "other") {
        row.name = "other";
        trimmed++;
      } else seen.add(row.name);
    }
    const key = `${row.minute}\u0000${row.kind}\u0000${row.name}\u0000${row.flag}`;
    const prev = out.get(key);
    if (prev) fold(prev, row);
    else out.set(key, row);
  }
  // `read`: the rows looked at (at most MAX_METRIC_ROWS), what the body costs, however many merged.
  return { rows: [...out.values()], trimmed: trimmed + flags.cut, read: Math.min(list.length, MAX_METRIC_ROWS), release, environment };
}
