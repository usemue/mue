// Telemetry ingest (ADR 0018, D4): the gate's signed private routes. Everything here runs on the telemetry pool
// (`ctx.tsql`, D8) and never on the work pool, so a crash loop can exhaust only its own pool. One short transaction per
// batch: release rows first (sorted), then issue rows in (project, fingerprint) order, then project rows, then drop rows,
// so concurrent batches take every lock in one order and never deadlock (plan "The concurrency model"). Errors raised
// here are never reported to telemetry (D13: no feedback loop).
import { canonical, compile, type Files, type Snapshot } from "../domain/config.ts";
import { newId, sha256 } from "../domain/ids.ts";
import { invalid, Problem } from "../domain/problem.ts";
import type { TelemetryEvent } from "../telemetry/event.ts";
import { culprit, fingerprint, issueType } from "../telemetry/fingerprint.ts";
import { normalizeEvent, safeText, withCutRules } from "../telemetry/normalize.ts";
import { withSymbolicated } from "../telemetry/sourcemap.ts";
import { scrubber, withoutUserIds, type Scrubber } from "../telemetry/scrub.ts";
import {
  defaultPolicy, dropName, GATE_HEADER, GATE_VERSION_HEADER, MAX_BATCH_ANALYTICS, MAX_BATCH_EVENTS, MAX_BATCH_FEEDBACK, MAX_BATCH_METRICS, MAX_DROP_COUNT, MAX_DROP_ROWS, MAX_HINT_ROWS, type Directive, type DropRow, type GateConfig, type GateProject, type IngestAnswer,
  type IngestAnalytics, type IngestEvent, type IngestFeedback, type IngestMetrics, type KeyKind, type TelemetryPolicy,
} from "../telemetry/protocol.ts";
import type { FlagDef } from "../telemetry/flags.ts";
import { metricSplit, metricTokens } from "../telemetry/metrics.ts";
import type { Ctx } from "./context.ts";
import { tx, type Tx } from "./db.ts";
import {
  capMetricNames, capMetricReleases, cleanAnalytics, cleanFeedback, cleanMetrics, errorFlags, insertAnalytics, insertFeedback, text, upsertMetrics, uuidOf, type CleanAnalytics, type CleanFeedback,
  type CleanMetric,
} from "./telemetry-ingest-p2.ts";
import { verifySignature } from "./hooks.ts";
import { symbolicateBatch, type SymResult } from "./telemetry-sourcemaps.ts";

/** Distinct users counted per issue; past it `users` stays put. */
const USERS_CAP = 10_000;
/**
 * Mue answers a key's `retry_after.error` once its events this minute, across every gate, pass its gate limit times
 * this (and the project's once every live key could be at that rate). A gate's own bucket admits up to `gate_limits.key` a minute per process, and two processes at their limit
 * are ordinary (an on-host gate and a Worker, or a Worker's isolates); beyond twice that it is a flood every gate stops.
 */
const GLOBAL_FACTOR = 2;

/**
 * A `/v1/m` item's cost on its key's minute counter: the gate's `units` (signed: the tokens it took for every row it read,
 * the ones it trimmed included), never less than the rows that arrived cost, at most `MAX_METRIC_UNITS`.
 */
export const MAX_METRIC_UNITS = 100_000;
export const metricUnits = (units: unknown, rows: number): number =>
  Math.max(metricTokens(rows), typeof units === "number" && Number.isSafeInteger(units) ? Math.min(units, MAX_METRIC_UNITS) : 0);

/** "1 event", "2 events". */
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const unauthorized = (code: string, title: string) => new Problem(401, code, title);

/** A registered gate as ingest needs it: its secret and the projects it may write to (null: every project). */
export interface GateRow { id: string; signing_secret: string; project_ids: string[] | null; revoked: boolean }

/**
 * Registered gates, in memory for 30 s per server process (the public ingest and config routes must not cost a query
 * before a request is known to be a gate's). `gate-new` and `gate-revoke` drop it on this node; another node sees the
 * change within 30 s, as gates see key changes (D3).
 */
const GATES_TTL_MS = 30_000;
/** A failed lookup (the database down) is remembered this long: requests meanwhile answer 503 without a query each. */
const GATES_RETRY_MS = 1_000;
type GateCache = { at: number; gates: Map<string, GateRow> } | { failedAt: number };
const gateCaches = new WeakMap<Ctx, GateCache | Promise<GateCache>>();

export function forgetGates(ctx: Ctx): void {
  gateCaches.delete(ctx);
}

const gatesUnavailable = () => new Problem(503, "unavailable", "Mue cannot read its gates right now; retry shortly");

/** The registered gates; a failed read is a 503 (never "unknown gate" for a real one), memoised for GATES_RETRY_MS. */
async function gatesOf(ctx: Ctx): Promise<Map<string, GateRow>> {
  const held = gateCaches.get(ctx);
  const c = held instanceof Promise ? await held : held;
  if (c && "gates" in c && Date.now() - c.at < GATES_TTL_MS) return c.gates;
  if (c && "failedAt" in c && Date.now() - c.failedAt < GATES_RETRY_MS) throw gatesUnavailable();
  // A lookup already started by a concurrent request is shared, not repeated.
  const again = gateCaches.get(ctx);
  const load = again instanceof Promise && again !== held ? again : ctx.tsql<GateRow[]>`select id, signing_secret, project_ids, revoked_at is not null as revoked from telemetry.gates`.then(
    (rows): GateCache => ({ at: Date.now(), gates: new Map(rows.map((r) => [r.id, r])) }),
    (e: unknown): GateCache => {
      // Logged once per failed lookup: the memo below answers the requests meanwhile without one.
      console.error("telemetry gates lookup", e instanceof Error ? e.message : String(e));
      return { failedAt: Date.now() };
    },
  );
  gateCaches.set(ctx, load);
  const fresh = await load;
  if (gateCaches.get(ctx) === load) gateCaches.set(ctx, fresh);
  if ("failedAt" in fresh) throw gatesUnavailable();
  return fresh.gates;
}

/** Seconds a signed request's timestamp may be off from Mue's clock (Standard Webhooks' tolerance, as `verifySignature`). */
const SKEW_S = 300;

/**
 * The gate a request names, before its body is read: the signing headers are present, the timestamp is a number within
 * five minutes of now and the gate is registered and live (from memory). Only then is the body worth reading and the
 * HMAC worth computing (`verifyGate`).
 */
export async function gateFor(ctx: Ctx, headers: Headers): Promise<GateRow> {
  const id = headers.get(GATE_HEADER);
  if (!id) throw unauthorized("gate_required", `this route takes a registered gate's signed request (${GATE_HEADER})`);
  const ts = headers.get("webhook-timestamp") ?? "";
  if (!headers.get("webhook-id") || !headers.get("webhook-signature") || !/^\d{1,12}$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > SKEW_S) {
    throw unauthorized("bad_signature", "signature or timestamp invalid");
  }
  const g = (await gatesOf(ctx)).get(id);
  // An unknown and a revoked gate answer alike.
  if (!g || g.revoked) {
    if (g) noteGate(ctx, g.id, null, "a revoked gate is still calling");
    throw unauthorized("unknown_gate", "no such gate, or it is revoked");
  }
  return g;
}

/** The body as received was signed with the gate's secret (empty for a GET). */
export function verifyGate(ctx: Ctx, g: GateRow, headers: Headers, body: string): void {
  // Nothing is noted on a failed signature: anyone can name a gate, and only its own requests may write its last_error.
  if (!verifySignature(g.signing_secret, headers, body)) throw unauthorized("bad_signature", "signature or timestamp invalid");
  noteGate(ctx, g.id, headers.get(GATE_VERSION_HEADER), null);
}

/** When each gate's `last_seen_at` / `last_error` was last written, per process: at most once a minute each. */
const NOTE_EVERY_MS = 60_000;
const noted = new Map<string, number>();

/**
 * Record what Mue saw of a gate (`mue telemetry gates`): seen with its version, or an error. Written at most once a
 * minute per gate and kind, in the background: never on an ingest's path, never failing it.
 */
export function noteGate(ctx: Ctx, id: string, version: string | null, error: string | null): void {
  if (!/^tg_[0-9a-z]{1,40}$/.test(id)) return;
  const k = `${error === null ? "seen" : "error"}:${id}`;
  const t = Date.now();
  if (t - (noted.get(k) ?? -Infinity) < NOTE_EVERY_MS) return;
  noted.set(k, t);
  if (noted.size > 10_000) noted.clear();
  const write = error === null
    ? ctx.tsql`update telemetry.gates set last_seen_at = now(), version = ${version ? safeText(version, 40) : null} where id = ${id}`
    : ctx.tsql`update telemetry.gates set last_error = ${safeText(error, 300)}, last_error_at = now() where id = ${id}`;
  write.catch(() => {});
}

/** The gate whose secret signed this request (`body` exactly as received; empty for a GET). */
export async function gateOf(ctx: Ctx, headers: Headers, body: string): Promise<GateRow> {
  const g = await gateFor(ctx, headers);
  verifyGate(ctx, g, headers, body);
  return g;
}

const inScope = (g: GateRow, projectId: string) => g.project_ids === null || g.project_ids.includes(projectId);

/** The active configuration, read on the telemetry pool (the policies; ingest never touches the work pool). */
export async function telemetrySnapshot(ctx: Ctx): Promise<Snapshot> {
  const [a] = await ctx.tsql<{ revision_id: string }[]>`select revision_id from public.config_active`;
  if (!a) throw new Problem(503, "not_configured", "no active configuration");
  const hit = ctx.snapshots.get(a.revision_id);
  if (hit) return hit;
  const [row] = await ctx.tsql<{ files: Files }[]>`select files from public.config_revisions where id = ${a.revision_id}`;
  const snap = compile(a.revision_id, row!.files);
  ctx.snapshots.set(a.revision_id, snap);
  return snap;
}

export const policyOf = (snap: Snapshot, slug: string): TelemetryPolicy => snap.telemetry.get(slug) ?? defaultPolicy(slug);

/**
 * `GET /v1/telemetry/gate/config` for a verified gate: its live projects (its scope) with their unrevoked keys and policy; `version`
 * hashes the content. A gate is never told about a project it may not write to.
 */
export async function gateConfig(ctx: Ctx, gate: GateRow): Promise<GateConfig> {
  const snap = await telemetrySnapshot(ctx);
  const projects = (await ctx.tsql<{ id: string; num: number; slug: string; user_salt: string }[]>`
    select id, num, slug, user_salt from telemetry.projects where archived_at is null order by num`).filter((p) => inScope(gate, p.id));
  const keys = await ctx.tsql<{ project_id: string; public_key: string; allowed_origins: string[]; environment: string | null; kind: KeyKind }[]>`
    select project_id, public_key, allowed_origins, environment, kind from telemetry.keys where revoked_at is null order by created_at, public_key`;
  const flags = await ctx.tsql<(FlagDef & { project_id: string })[]>`
    select project_id, key, enabled, rollout, variants, targets, conditions, environments, payload, version
    from telemetry.feature_flags where archived_at is null order by project_id, key`;
  const out: GateProject[] = projects.map((p) => {
    const pol = policyOf(snap, p.slug);
    return {
      num: p.num, slug: p.slug, user_salt: p.user_salt,
      keys: keys.filter((k) => k.project_id === p.id).map((k) => ({ public_key: k.public_key, allowed_origins: k.allowed_origins, environment: k.environment, kind: k.kind })),
      allowed_origins: pol.allowed_origins, gate_limits: pol.gate_limits, scrub: pol.scrub, residency: pol.residency, forward: pol.forward,
      flags: flags.filter((f) => f.project_id === p.id).map(({ project_id: _, ...f }) => ({ ...f, rollout: Number(f.rollout) })),
      split_by_flag: pol.metrics.split_by_flag,
    };
  });
  return { version: sha256(canonical(out)).slice(0, 32), projects: out };
}

interface ProjectRow { id: string; num: number; slug: string }

interface IssueRow {
  id: string;
  status: "open" | "resolved" | "ignored" | "expected";
  resolved_in: { sha?: string; release?: string; next?: boolean; no_ancestry?: boolean } | null;
  resolved_at: Date | null;
  ignored_until: Date | null;
  ignored_events: string | null;
  events: string;
  users: number;
  minute_stored: number;
  unknown_release_events: string;
  thread_id: string | null;
  feedback: number;
  inserted: boolean;
}

interface Prepared {
  ev: IngestEvent;
  e: TelemetryEvent;
  project: ProjectRow;
  pol: TelemetryPolicy;
  hash: string;
  version: number;
  userHash: string | null;
  /** P3: the frames source maps resolved (scrubbed) and how it went; stored next to the raw payload. */
  sym: SymResult;
  /** The event as grouping and the thread see it: symbolicated frames in place of the raw ones. */
  view: TelemetryEvent;
}

/** The gate's pseudonymised user (an HMAC under the project's salt, computed before scrubbing): kept only in that shape. */
const USER_HASH = /^[0-9a-f]{64}$/;
/** The gate's grouping hash, which keys a `fingerprints` directive: a short hex string, else none. */
const HINT = /^[0-9a-f]{1,64}$/;

/** Why an event on a resolved issue reopens it, `unknown` when its release cannot say (never reopens), else null. */
async function regression(t: Tx, projectId: string, release: string | null, iss: IssueRow): Promise<string | "unknown" | null> {
  if (!release) return "unknown";
  const [r] = await t<{ registered: boolean; registered_at: Date | null; fixed: boolean }[]>`
    select registered, registered_at, exists (select 1 from telemetry.release_fixes f where f.project_id = r.project_id and f.version = r.version and f.issue_id = ${iss.id}) as fixed
    from telemetry.releases r where project_id = ${projectId} and version = ${release}`;
  if (!r?.registered || !r.registered_at) return "unknown";
  if (r.fixed) return `an event from ${release}, which contains the fix`;
  const ri = iss.resolved_in ?? {};
  // D2's fallbacks, where no checkout decided ancestry: a release registered after the resolve (or after the release named).
  if ((ri.no_ancestry || ri.next) && iss.resolved_at && r.registered_at > iss.resolved_at) return `an event from ${release}, registered after the resolve`;
  if (ri.release) {
    const [fixedIn] = await t<{ registered_at: Date | null }[]>`select registered_at from telemetry.releases where project_id = ${projectId} and version = ${ri.release}`;
    if (fixedIn?.registered_at && r.registered_at > fixedIn.registered_at) return `an event from ${release}, registered after ${ri.release}`;
  }
  return null;
}

const emptyAnswer = (): IngestAnswer => ({ accepted: 0, stored: 0, counted: 0, dropped: 0, directives: {} });

/**
 * Batches ingested at once per process, their reads and transaction together: the telemetry pool's 4 ingest
 * connections (`connectTelemetry`), whatever else the pool holds. The pool has a fifth for the leader's lease; ingest
 * must not widen into it when no run holds it: a fifth batch at once on the same hot project and key rows took lock
 * waits from 0.3 to 1.2 backends (B12a; P3 step 0 bisected it to the pool's fifth connection, P2 council round 3).
 * Held around the transaction only, other batches' reads still took the fifth (0.5–0.6); around the whole batch, 0.1.
 * A batch past the width waits here, before any read.
 */
export const INGEST_WIDTH = 4;
const ingestSlots = new WeakMap<Ctx, { running: number; waiting: (() => void)[] }>();
export async function ingestSlot<T>(ctx: Ctx, body: () => Promise<T>): Promise<T> {
  const s = ingestSlots.get(ctx) ?? (ingestSlots.set(ctx, { running: 0, waiting: [] }), ingestSlots.get(ctx)!);
  if (s.running < INGEST_WIDTH) s.running++;
  else await new Promise<void>((go) => s.waiting.push(go));
  try {
    return await body();
  } finally {
    // The slot passes straight to the next batch waiting, or is freed.
    const next = s.waiting.shift();
    if (next) next();
    else s.running--;
  }
}

/**
 * `POST /v1/telemetry/ingest`. `emit` says the commit wrote a `new` or `regressed` transition, so the caller wakes the
 * emitter. A replayed `webhook-id` gets the stored answer and changes nothing.
 */
export function ingest(ctx: Ctx, headers: Headers, body: string, verified?: GateRow): Promise<{ answer: IngestAnswer; emit: boolean }> {
  return ingestSlot(ctx, () => ingestBatch(ctx, headers, body, verified));
}

async function ingestBatch(ctx: Ctx, headers: Headers, body: string, verified?: GateRow): Promise<{ answer: IngestAnswer; emit: boolean }> {
  const g = verified ?? (await gateOf(ctx, headers, body));
  const gate = g.id;
  const webhookId = headers.get("webhook-id")!.slice(0, 200);
  let batch: { events?: unknown; drops?: unknown; analytics?: unknown; feedback?: unknown; metrics?: unknown };
  try {
    batch = JSON.parse(body) as typeof batch;
  } catch {
    throw invalid("bad_batch", "the body is not JSON");
  }
  if (!batch || typeof batch !== "object" || !Array.isArray(batch.events) || (batch.drops !== undefined && !Array.isArray(batch.drops))) {
    throw invalid("bad_batch", "the body is {events: [...], drops: [...]}");
  }
  if (batch.events.length > MAX_BATCH_EVENTS) throw new Problem(413, "too_many_events", `at most ${MAX_BATCH_EVENTS} events a batch`);
  for (const [k, max] of [["analytics", MAX_BATCH_ANALYTICS], ["feedback", MAX_BATCH_FEEDBACK], ["metrics", MAX_BATCH_METRICS]] as const) {
    const list = batch[k];
    if (list !== undefined && !Array.isArray(list)) throw invalid("bad_batch", `${k} is a list`);
    if (Array.isArray(list) && list.length > max) throw new Problem(413, "too_many_events", `at most ${max} ${k} items a batch`);
  }
  const asItems = <T>(v: unknown): (T | null)[] => (Array.isArray(v) ? v.map((x) => (x && typeof x === "object" ? (x as T) : null)) : []);
  const analyticsIn = asItems<IngestAnalytics>(batch.analytics);
  const feedbackIn = asItems<IngestFeedback>(batch.feedback);
  const metricsIn = asItems<IngestMetrics>(batch.metrics);

  const snap = await telemetrySnapshot(ctx);
  // The gate's projects only: one outside its scope is unknown to it, as it is absent from its config.
  const projects = (await ctx.tsql<ProjectRow[]>`select id, num, slug from telemetry.projects where archived_at is null`).filter((p) => inScope(g, p.id));
  const byNum = new Map(projects.map((p) => [p.num, p]));
  const events = (batch.events as unknown[]).map((raw) => (raw && typeof raw === "object" ? (raw as IngestEvent) : null));
  // Each event's key must be a live key of its project: a gate cannot write with a made-up or revoked key.
  const named = [...new Set([...events, ...analyticsIn, ...feedbackIn, ...metricsIn].flatMap((r) => (typeof r?.key === "string" && r.key.length <= 64 ? [r.key] : [])))];
  const keyProject = new Map(
    named.length ? (await ctx.tsql<{ public_key: string; project_id: string }[]>`
      select public_key, project_id from telemetry.keys where public_key = any(${named}) and revoked_at is null and kind = 'public'`).map((k) => [k.public_key, k.project_id]) : [],
  );
  // Live keys per project named in the batch: the project-wide ceiling is that many keys at their limit.
  const liveKeys = new Map(
    keyProject.size ? (await ctx.tsql<{ project_id: string; n: number }[]>`
      select project_id, count(*)::int as n from telemetry.keys where project_id = any(${[...new Set(keyProject.values())]}) and revoked_at is null and kind = 'public' group by 1`).map((r) => [r.project_id, r.n]) : [],
  );
  /** An item's clean-up with its project's scrubber as the cut's rules (shape B: a project token straddling a cut). */
  const cutRules = new Map<string, Scrubber>();
  const projectCut = <T>(project: ProjectRow, fn: () => T): T => {
    let sc = cutRules.get(project.slug);
    if (!sc) cutRules.set(project.slug, (sc = scrubber(policyOf(snap, project.slug).scrub)));
    return withCutRules(sc, fn);
  };
  const prepared: Prepared[] = [];
  /** Refused before the transaction: an unknown project, a wrong key, or an event Mue cannot read. */
  const refused: { project: string; reason: string }[] = [];
  /** Events Mue could read, in batch order, before symbolication and grouping. */
  const readable: { raw: IngestEvent; e: TelemetryEvent; project: ProjectRow; pol: TelemetryPolicy }[] = [];
  for (const raw of events) {
    const project = raw && Number.isSafeInteger(raw.project) ? byNum.get(raw.project) : undefined;
    if (!project) {
      refused.push({ project: "unknown", reason: "unknown_project" });
      continue;
    }
    if (typeof raw!.key !== "string" || keyProject.get(raw!.key) !== project.id) {
      refused.push({ project: project.id, reason: "bad_key" });
      continue;
    }
    let e: TelemetryEvent;
    try {
      if (!raw!.event || typeof raw!.event !== "object") throw new Error("no event");
      // Normalised again here, whatever the gate did: every string Postgres keeps is made safe (no NUL, no lone
      // surrogate), so one bad event can never fail the batch's transaction for the others.
      // Mue keeps only the gate's user hash, whatever the gate sent.
      e = withoutUserIds(projectCut(project, () => normalizeEvent(raw!.event)));
    } catch {
      refused.push({ project: project.id, reason: "malformed" });
      continue;
    }
    readable.push({ raw: raw!, e, project, pol: policyOf(snap, project.slug) });
  }
  // P3: symbolicated before the fingerprint and outside any transaction (plan "Concurrency"): one lookup per batch,
  // blobs and cold parses within each project's budget. Only projects that uploaded maps look anything up.
  const syms = await symbolicateBatch(ctx, readable.map((r) => ({ projectId: r.project.id, pol: r.pol, e: r.e })));
  const fps: { v1: string; v2: string | null; view: TelemetryEvent }[] = [];
  for (const [i, r] of readable.entries()) {
    try {
      // Mue groups by its own computation, never by the gate's hint. A hint only keys the gate's per-group drop rows
      // (`hinted`): they count toward the issue whose fingerprint equals it, and one matching none is `unmatched_hint`.
      // v2 (new issues) over the symbolicated view; v1 over the raw frames, as P1/P2 computed it, so v1 issues are found.
      const view = withSymbolicated(r.e, syms[i]!.frames);
      const v1 = (await fingerprint(r.e, 1)).hash;
      fps.push({ v1, v2: r.pol.grouping.version === 2 ? (await fingerprint(view, 2)).hash : null, view });
    } catch {
      fps.push({ v1: "", v2: null, view: r.e });
    }
  }
  // Error drops a gate reported per group (`hint`, and `hint_v1` from a P3 gate: Mue's store-cap directive, its
  // fingerprint bucket), read before the dual lookup so it resolves their v1 hashes too.
  const hintRows: { project: string; v2: string; v1: string | null; pinned: boolean; count: number }[] = [];
  for (const raw of (batch.drops ?? []) as DropRow[]) {
    if (!raw || typeof raw !== "object" || raw.source !== "gate" || raw.category !== "error" || (raw.reason !== "directive" && raw.reason !== "fingerprint_limited")) continue;
    const project = byNum.get(raw.project);
    const count = Math.min(Number(raw.count), MAX_DROP_COUNT);
    if (!project || typeof raw.hint !== "string" || !HINT.test(raw.hint) || !Number.isSafeInteger(count) || count < 1) continue;
    // A v1-pinned project's events group by v1 even before their issue exists (a new group's first batch).
    const pinned = policyOf(snap, project.slug).grouping.version === 1;
    hintRows.push({ project: project.id, v2: raw.hint, v1: typeof raw.hint_v1 === "string" && HINT.test(raw.hint_v1) ? raw.hint_v1 : null, pinned, count });
  }
  // The v1 + v2 dual lookup (plan "Grouping v2"): one read for the batch finds the events (and hinted drops) whose v1
  // hash names an existing v1 issue, which they keep joining; every other event groups by v2 (or v1 where the project
  // pins it).
  const v1s = [...new Set([
    ...readable.flatMap((r, i) => (fps[i]!.v1 && fps[i]!.v2 ? [`${r.project.id}\n${fps[i]!.v1}`] : [])),
    ...hintRows.flatMap((h) => (h.v1 ? [`${h.project}\n${h.v1}`] : [])),
  ])];
  const v1Issues = new Set(v1s.length ? (await ctx.tsql<{ k: string }[]>`
    select i.project_id || E'\n' || i.fingerprint_hash as k from telemetry.error_issues i
    join unnest(${v1s.map((k) => k.split("\n")[0]!)}::text[], ${v1s.map((k) => k.split("\n")[1]!)}::text[]) as w(p, h) on i.project_id = w.p and i.fingerprint_hash = w.h
    where i.grouping_version = 1`).map((x) => x.k) : []);
  for (const [i, r] of readable.entries()) {
    const f = fps[i]!;
    if (!f.v1) {
      refused.push({ project: r.project.id, reason: "malformed" });
      continue;
    }
    const v1 = !f.v2 || v1Issues.has(`${r.project.id}\n${f.v1}`);
    const userHash = typeof r.raw.user_hash === "string" && USER_HASH.test(r.raw.user_hash) ? r.raw.user_hash : null;
    prepared.push({ ev: r.raw, e: r.e, project: r.project, pol: r.pol, hash: v1 ? f.v1 : f.v2!, version: v1 ? 1 : 2, userHash, sym: syms[i]!, view: f.view });
  }
  prepared.sort((a, b) => (a.project.id < b.project.id ? -1 : a.project.id > b.project.id ? 1 : a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
  // Each hinted group's drops are added to its issue's events in the issue pass (so its count, and a flag guard reading
  // it, sees every event): the v1 issue when the v1 hash names one or the project pins v1, else the v2 hash. At most
  // MAX_HINT_ROWS groups.
  const hinted = new Map<string, { project: string; hash: string; count: number }>();
  for (const h of hintRows) {
    const hash = h.v1 && (h.pinned || v1Issues.has(`${h.project}\n${h.v1}`)) ? h.v1 : h.v2;
    const k = `${h.project}\n${hash}`;
    const x = hinted.get(k);
    if (x) x.count += h.count;
    else if (hinted.size < MAX_HINT_ROWS) hinted.set(k, { project: h.project, hash, count: h.count });
  }

  // P2's lists, refused like events before the transaction (unknown project, wrong key, unreadable), with Mue's clock for
  // their times taken from the database below. Refusals count in the list's own category.
  const refusedP2: { project: string; category: string; reason: string; count: number }[] = [];
  const owner = (raw: { project?: unknown; key?: unknown } | null, category: string, count = 1): ProjectRow | null => {
    const project = raw && Number.isSafeInteger(raw.project) ? byNum.get(raw.project as number) : undefined;
    if (!project) refusedP2.push({ project: "unknown", category, reason: "unknown_project", count });
    else if (typeof raw!.key !== "string" || keyProject.get(raw!.key) !== project.id) refusedP2.push({ project: project.id, category, reason: "bad_key", count });
    else return project;
    return null;
  };
  const preNow = (await ctx.tsql<{ now: Date }[]>`select now()`)[0]!.now;
  const analytics: CleanAnalytics[] = [];
  const uuids = new Set<string>();
  for (const raw of analyticsIn) {
    const project = owner(raw, "analytics");
    if (!project) continue;
    const a = projectCut(project, () => cleanAnalytics(raw!, project.id, preNow, policyOf(snap, project.slug).analytics.retention_days));
    if (!a) refusedP2.push({ project: project.id, category: "analytics", reason: "malformed", count: 1 });
    // Dedup is per uuid within a batch (across batches it is the gate's webhook-id).
    else if (uuids.has(`${project.id}\n${a.uuid}`)) refusedP2.push({ project: project.id, category: "analytics", reason: "duplicate", count: 1 });
    else {
      uuids.add(`${project.id}\n${a.uuid}`);
      analytics.push(a);
    }
  }
  const feedback: CleanFeedback[] = [];
  for (const raw of feedbackIn) {
    const project = owner(raw, "feedback");
    if (!project) continue;
    const f = projectCut(project, () => cleanFeedback(raw!, project.id));
    if (f) feedback.push(f);
    else refusedP2.push({ project: project.id, category: "feedback", reason: "malformed", count: 1 });
  }
  const metrics: CleanMetric[] = [];
  const folded: { project: string; count: number }[] = [];
  let metricRows = 0;
  // The split flag's values as the project defines them (`metricSplit`): a client's flag text never makes a row. Only the
  // batch's projects' split flags are read.
  const splits = [...new Map(metricsIn.flatMap((raw) => {
    const project = raw && Number.isSafeInteger(raw.project) ? byNum.get(raw.project) : undefined;
    const split = project ? policyOf(snap, project.slug).metrics.split_by_flag : null;
    return project && split ? [[`${project.id}\n${split}`, { project: project.id, key: split }] as const] : [];
  })).values()];
  const metricFlags = splits.length ? await ctx.tsql<{ project_id: string; key: string; variants: FlagDef["variants"] }[]>`
    select f.project_id, f.key, f.variants from telemetry.feature_flags f
    join unnest(${splits.map((x) => x.project)}::text[], ${splits.map((x) => x.key)}::text[]) as s(p, k) on f.project_id = s.p and f.key = s.k
    where f.archived_at is null` : [];
  /** Metric units per key, for its minute counter: what the gate charged its analytics bucket (`units`), else `metricTokens`. */
  const mKey = new Map<string, { n: number; num: number; pol: TelemetryPolicy }>();
  for (const raw of metricsIn) {
    const n = raw && Array.isArray(raw.rows) ? raw.rows.length : 1;
    metricRows += n;
    const project = owner(raw, "metric", n);
    if (!project) continue;
    const pol = policyOf(snap, project.slug);
    const m = projectCut(project, () => cleanMetrics(raw!, project.id, preNow, metricSplit(pol.metrics.split_by_flag, metricFlags.filter((f) => f.project_id === project.id))));
    const units = metricUnits(raw!.units, n);
    const mk = mKey.get(raw!.key);
    if (mk) mk.n += units;
    else mKey.set(raw!.key, { n: units, num: project.num, pol });
    metrics.push(...m.rows);
    if (m.bad) refusedP2.push({ project: project.id, category: "metric", reason: "malformed", count: m.bad });
    if (m.trimmed) refusedP2.push({ project: project.id, category: "metric", reason: "trimmed", count: m.trimmed });
    // Rows kept under the unflagged key: counted `trimmed` (the flag was cut), stored all the same.
    if (m.folded) folded.push({ project: project.id, count: m.folded });
  }
  // Feedback naming an error event: its issue, when that event is stored (else in this batch, found below). Read here,
  // before any lock; the issue's (project, fingerprint) places its `feedback + n` in the issue pass's order.
  const fbEvents = [...new Set(feedback.flatMap((f) => (f.event_id ? [f.event_id] : [])))];
  const fbIssues = new Map<string, { issue_id: string; project_id: string; hash: string }>(
    fbEvents.length ? (await ctx.tsql<{ event_id: string; issue_id: string; project_id: string; hash: string }[]>`
      select e.event_id::text as event_id, e.issue_id, i.project_id, i.fingerprint_hash as hash from telemetry.error_events e join telemetry.error_issues i on i.id = e.issue_id
      where e.event_id = any(${fbEvents}::uuid[])`).map((r) => [`${r.project_id}\n${r.event_id}`, r]) : [],
  );
  const batchEventIds = new Map<string, Prepared>();
  for (const p of prepared) {
    const id = uuidOf(p.e.event_id);
    if (id) batchEventIds.set(`${p.project.id}\n${id}`, p);
  }
  // Every release the batch names, inserted first and in one order: release rows are the first locks a batch takes.
  const releaseRows = [...new Map(prepared.flatMap((p) => {
    const r = text(p.e.release, 200);
    return r ? [[`${p.project.id}\n${r}`, { project: p.project.id, version: r }] as const] : [];
  })).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);

  return tx(ctx.tsql, async (t) => {
    const [clock] = await t<{ now: Date; minute: Date; hour: Date; part: boolean }[]>`
      select now() as now, date_trunc('minute', now()) as minute, date_trunc('hour', now()) as hour,
             exists (select 1 from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = 'telemetry.error_events'::regclass
                     and c.relname = 'error_events_' || to_char(now() at time zone 'UTC', 'YYYYMMDD')) as part`;
    const now = clock!.now;
    const fresh = await t`insert into telemetry.ingest_batches (gate_id, webhook_id) values (${gate}, ${webhookId}) on conflict do nothing returning 1`;
    if (!fresh.length) {
      const [b] = await t<{ answer: IngestAnswer | null }[]>`select answer from telemetry.ingest_batches where gate_id = ${gate} and webhook_id = ${webhookId}`;
      return { answer: { ...(b?.answer ?? emptyAnswer()), duplicate: true }, emit: false };
    }
    const answer = emptyAnswer();
    const directive = (num: number): Directive => (answer.directives[String(num)] ??= {});
    const secondsLeft = Math.max(1, 60 - Math.floor((now.getTime() - clock!.minute.getTime()) / 1000));
    const drops = new Map<string, { project: string; category: string; reason: string; source: string; count: number }>();
    const drop = (project: string, category: string, reason: string, source: string, count = 1) => {
      const k = JSON.stringify([project, category, reason, source]);
      const d = drops.get(k);
      if (d) d.count += count;
      else drops.set(k, { project, category, reason, source, count });
    };
    for (const r of refused) drop(r.project, "error", r.reason, "mue");
    // P3: each accepted event a map did not fully resolve, by status (`telemetry drops`, `sourcemaps list`): counted, not dropped.
    for (const p of prepared) if (p.sym.status && p.sym.status !== "ok") drop(p.project.id, "symbolicate", p.sym.status, "mue");
    answer.dropped += refused.length;
    const p2 = { analytics: { accepted: 0, stored: 0, dropped: 0 }, feedback: { accepted: 0, stored: 0, dropped: 0 }, metrics: { accepted: 0, stored: 0, dropped: 0 } };
    const p2Key = (c: string) => (c === "analytics" ? "analytics" : c === "feedback" ? "feedback" : "metrics");
    for (const r of refusedP2) {
      drop(r.project, r.category, r.reason, "mue", r.count);
      p2[p2Key(r.category)].dropped += r.count;
    }
    for (const f of folded) drop(f.project, "metric", "trimmed", "mue", f.count);
    p2.analytics.accepted = analytics.length;
    p2.feedback.accepted = feedback.length;
    p2.metrics.accepted = metricRows - refusedP2.filter((r) => r.category === "metric").reduce((n, r) => n + r.count, 0);
    // Partitions for the analytics rows (today) and the metric minutes' days: a list without one is counted, not stored.
    const dayName = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");
    const wanted = [`analytics_events_${dayName(now)}`, ...new Set(metrics.map((m) => `metrics_minute_${dayName(m.minute)}`))];
    const parts = new Set((await t<{ name: string }[]>`
      select c.relname as name from pg_class c where c.relnamespace = 'telemetry'::regnamespace and c.relname = any(${wanted})`).map((r) => r.name));
    const analyticsKept = parts.has(wanted[0]!) ? analytics : [];
    if (!analyticsKept.length && analytics.length) {
      for (const a of analytics) drop(a.project_id, "analytics", "no_partition", "mue");
      p2.analytics.dropped += analytics.length;
    }
    const metricsKept = metrics.filter((m) => parts.has(`metrics_minute_${dayName(m.minute)}`));
    for (const m of metrics) if (!parts.has(`metrics_minute_${dayName(m.minute)}`)) drop(m.project_id, "metric", "no_partition", "mue");
    p2.metrics.dropped += metrics.length - metricsKept.length;
    // Feedback by the issue it lands on, keyed (project, fingerprint) for the issue pass: a stored event's issue, or an
    // event of this batch (its group's issue). Feedback naming neither is stored unlinked, its event_id kept: its event
    // may be in another batch committing at the same time (a gate posts several at once), which this transaction
    // cannot see. The leader links it once the event is stored (`linkFeedback`); ingest never updates feedback rows.
    const fbTouch = new Map<string, { project: string; hash: string; issueId: string | null; items: CleanFeedback[] }>();
    const linked = new Map<string, string>();
    for (const f of feedback) {
      if (!f.event_id) continue;
      const k = `${f.project_id}\n${f.event_id}`;
      const at = fbIssues.get(k);
      const inBatch = batchEventIds.get(k);
      const hash = at?.hash ?? inBatch?.hash;
      if (!hash) continue;
      const tk = `${f.project_id}\n${hash}`;
      const tch = fbTouch.get(tk);
      if (tch) tch.items.push(f);
      else fbTouch.set(tk, { project: f.project_id, hash, issueId: at?.issue_id ?? null, items: [f] });
    }

    let emit = false;
    const perProject = new Map<string, { n: number; p: Prepared }>();
    const perKey = new Map<string, { n: number; p: Prepared }>();
    for (const r of releaseRows) await t`insert into telemetry.releases (project_id, version) values (${r.project}, ${r.version}) on conflict do nothing`;
    // Taken by issue (`prepared` is sorted by project and fingerprint): a crash loop is one hot row, so a batch holds it
    // for one upsert of `events + n` and a few set-based statements, not a round of statements per event (measured in
    // the council's round 1: per-event upserts kept 3 of the 4 telemetry connections waiting on that row's lock).
    const groups: Prepared[][] = [];
    for (const p of prepared) {
      const g = groups.at(-1);
      if (g && g[0]!.project.id === p.project.id && g[0]!.hash === p.hash) g.push(p);
      else groups.push([p]);
    }
    // The issue pass: error groups, feedback-only issues and issues with only gate drops together, in (project,
    // fingerprint) order.
    const touches: { project: string; hash: string; g: Prepared[] | null }[] = groups.map((g) => ({ project: g[0]!.project.id, hash: g[0]!.hash, g }));
    const touched = new Set(touches.map((x) => `${x.project}\n${x.hash}`));
    for (const [k, v] of [...[...fbTouch].filter(([, f]) => f.issueId), ...hinted]) {
      if (touched.has(k)) continue;
      touched.add(k);
      touches.push({ project: v.project, hash: v.hash, g: null });
    }
    touches.sort((a, b) => (a.project < b.project ? -1 : a.project > b.project ? 1 : a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
    for (const touch of touches) {
      const fb = fbTouch.get(`${touch.project}\n${touch.hash}`);
      const gateDropped = hinted.get(`${touch.project}\n${touch.hash}`)?.count ?? 0;
      if (!touch.g) {
        if (fb?.issueId) {
          await t`update telemetry.error_issues set feedback = feedback + ${fb.items.length} where id = ${fb.issueId}`;
          for (const f of fb.items) linked.set(f.id, fb.issueId);
        }
        if (gateDropped) {
          const [i] = await t<{ id: string }[]>`
            update telemetry.error_issues set events = events + ${gateDropped}, last_seen = ${now} where project_id = ${touch.project} and fingerprint_hash = ${touch.hash} returning id`;
          if (i) await t`insert into telemetry.error_issue_hourly (issue_id, hour, events, users) values (${i.id}, ${clock!.hour}, ${gateDropped}, 0)
                         on conflict (issue_id, hour) do update set events = error_issue_hourly.events + excluded.events`;
          // A hint naming no issue of the project (another grouping version, a forged hint) counts nowhere else: shown.
          else drop(touch.project, "error", "unmatched_hint", "mue", gateDropped);
        }
        continue;
      }
      const g = touch.g;
      const { project, pol, hash, version } = g[0]!;
      const n = g.length;
      /** This batch's events and the ones gates dropped for this group: what the issue counts. */
      const counted = n + gateDropped;
      const e = g.at(-1)!.e;
      const releaseOf = (p: Prepared) => text(p.e.release, 200);
      const firstRelease = g.map(releaseOf).find((r) => r) ?? null;
      const lastRelease = g.map(releaseOf).findLast((r) => r) ?? null;
      answer.accepted += n;
      const pp = perProject.get(project.id);
      if (pp) pp.n += n;
      else perProject.set(project.id, { n, p: g[0]! });
      for (const x of g) {
        const pk = perKey.get(x.ev.key);
        if (pk) pk.n++;
        else perKey.set(x.ev.key, { n: 1, p: x });
      }
      const [iss] = await t<IssueRow[]>`
        insert into telemetry.error_issues as i (id, project_id, fingerprint_hash, grouping_version, type, culprit, level, platform, first_seen, last_seen,
                                                 first_release, last_release, events, minute_at, minute_stored)
        values (${newId("ei")}, ${project.id}, ${hash}, ${version}, ${projectCut(project, () => issueType(g[0]!.e))}, ${projectCut(project, () => culprit(g[0]!.view))}, ${text(e.level, 16) ?? "error"}, ${text(e.platform, 64) ?? "other"},
                ${now}, ${now}, ${firstRelease}, ${lastRelease}, ${counted}, ${clock!.minute}, 0)
        on conflict (project_id, fingerprint_hash) do update set
          events = i.events + ${counted}, last_seen = excluded.last_seen, last_release = coalesce(excluded.last_release, i.last_release), level = excluded.level,
          minute_stored = case when i.minute_at = excluded.minute_at then i.minute_stored else 0 end, minute_at = excluded.minute_at
        returning i.id, i.status, i.resolved_in, i.resolved_at, i.ignored_until, i.ignored_events, i.events, i.users, i.minute_stored, i.feedback,
                  i.unknown_release_events, i.thread_id, (i.xmax = 0) as inserted`;
      const issue = iss!;
      const events = Number(issue.events);
      const changes: Record<string, unknown> = {};
      if (fb) {
        changes["feedback"] = issue.feedback + fb.items.length;
        for (const f of fb.items) linked.set(f.id, issue.id);
      }
      const transitions: { kind: string; from: string | null; to: string; reason: string; release: string | null; emitted: boolean }[] = [];
      let status = issue.status;
      if (status === "ignored" && ((issue.ignored_until && issue.ignored_until <= now) || (issue.ignored_events !== null && events >= Number(issue.ignored_events)))) {
        status = "open";
        Object.assign(changes, { status, ignored_until: null, ignored_events: null });
        transitions.push({ kind: "reopened", from: "ignored", to: "open", reason: issue.ignored_until && issue.ignored_until <= now ? "the ignore period ended" : "the ignore's event count was reached", release: lastRelease, emitted: true });
      }
      if (status === "resolved") {
        // Each release the group names is judged once; the first that contains the fix reopens the issue.
        const judged = new Map<string | null, string | null>();
        for (const r of new Set(g.map(releaseOf))) judged.set(r, await regression(t, project.id, r, issue));
        const hit = [...judged].find(([, why]) => why && why !== "unknown");
        if (hit) {
          status = "open";
          Object.assign(changes, { status, regressed_at: now, resolved_in: null, resolved_at: null });
          // The resolve's fix rows go with it: the next resolve names its own.
          await t`delete from telemetry.release_fixes where issue_id = ${issue.id}`;
          transitions.push({ kind: "regressed", from: "resolved", to: "open", reason: hit[1]!, release: hit[0], emitted: false });
        } else {
          const unknown = g.filter((p) => judged.get(releaseOf(p)) === "unknown").length;
          if (unknown) changes["unknown_release_events"] = Number(issue.unknown_release_events) + unknown;
        }
      }
      let newUsers = 0;
      const hashes = [...new Set(g.flatMap((p) => (p.userHash ? [p.userHash] : [])))];
      if (hashes.length && issue.users < USERS_CAP) {
        // A returning user refreshes `at` at most daily, so the sweep keeps hashes seen within the retention.
        const r = await t<{ inserted: boolean }[]>`
          insert into telemetry.error_issue_users as u (issue_id, user_hash) select ${issue.id}, h from unnest(${hashes}::text[]) as h
          on conflict (issue_id, user_hash) do update set at = now() where u.at < now() - interval '1 day' returning (u.xmax = 0) as inserted`;
        newUsers = r.filter((x) => x.inserted).length;
        if (newUsers) changes["users"] = issue.users + newUsers;
      }
      // min_users 1 (the default) is met by any event: one without user data still has someone behind it.
      const users = issue.users + newUsers;
      if (status === "open" && !issue.thread_id && events >= pol.min_events && (users >= pol.min_users || pol.min_users <= 1)) {
        const seen = issue.inserted ? [] : await t`select 1 from telemetry.error_issue_transitions where issue_id = ${issue.id} and kind = 'new' limit 1`;
        if (!seen.length) transitions.push({ kind: "new", from: null, to: "open", reason: `${plural(events, "event")}, ${plural(users, "user")}`, release: lastRelease, emitted: false });
      }
      // Stored up to the issue's per-minute cap; the rest counted (store_cap), or dropped when today has no partition.
      let store = 0;
      if (status === "expected") answer.counted += n;
      else {
        const room = Math.min(n, Math.max(0, pol.store_per_minute - issue.minute_stored));
        if (n > room) {
          answer.counted += n - room;
          drop(project.id, "error", "store_cap", "mue", n - room);
        }
        if (room && !clock!.part) {
          answer.dropped += room;
          drop(project.id, "error", "no_partition", "mue", room);
        } else store = room;
        if (store) changes["minute_stored"] = issue.minute_stored + store;
        // At its cap for this minute: every gate drops the hash until the minute ends (D3). A v1 issue is named by the
        // events' v1 hint (a gate older than P3 sends none: its v2 hint, as before).
        if (issue.minute_stored + store >= pol.store_per_minute) {
          for (const p of g) {
            const hint = version === 1 && typeof p.ev.fingerprint_hint_v1 === "string" ? p.ev.fingerprint_hint_v1 : p.ev.fingerprint_hint;
            if (typeof hint === "string" && HINT.test(hint)) (directive(project.num).fingerprints ??= {})[hint] = secondsLeft;
          }
        }
      }
      if (Object.keys(changes).length) await t`update telemetry.error_issues set ${t(changes)} where id = ${issue.id}`;
      await t`insert into telemetry.error_issue_hourly (issue_id, hour, events, users) values (${issue.id}, ${clock!.hour}, ${counted}, ${newUsers})
              on conflict (issue_id, hour) do update set events = error_issue_hourly.events + excluded.events, users = error_issue_hourly.users + excluded.users`;
      if (store) {
        answer.stored += store;
        // The columns cut the event's text again, shorter than its parse did: the same rules at these cuts (shape B).
        const rows = projectCut(project, () => g.slice(0, store).map(({ ev, e: x, userHash, sym }) => {
          const trace = x.contexts?.trace;
          return {
            project_id: project.id, received_at: now, event_id: uuidOf(x.event_id) ?? crypto.randomUUID(), issue_id: issue.id,
            occurred_at: typeof x.timestamp === "number" && x.timestamp > 0 && x.timestamp < 1e11 ? new Date(x.timestamp * 1000) : now, release: text(x.release, 200),
            environment: text(x.environment, 64), platform: text(x.platform, 64), trace_id: text(trace?.trace_id, 64)?.toLowerCase() ?? null, span_id: text(trace?.span_id, 32),
            parent_span_id: text(trace?.parent_span_id, 32), session_id: text(x.tags?.["session_id"], 64), user_hash: userHash,
            sdk: x.sdk ? `${text(x.sdk.name, 100) ?? "?"}/${text(x.sdk.version, 40) ?? "?"}` : null, payload: t.json(x as never),
            flags: ((f) => (f ? t.json(f as never) : null))(errorFlags(x.contexts)), flags_stamped: ev.flags_stamped === true,
            frames_sym: sym.frames ? t.json(sym.frames as never) : null, sym_status: sym.status,
          };
        }));
        await t`insert into telemetry.error_events ${t(rows as never)} on conflict do nothing`;
      }
      for (const tr of transitions) {
        if (!tr.emitted) emit = true;
        await t`insert into telemetry.error_issue_transitions (issue_id, from_status, to_status, kind, reason, release, emitted_at)
                values (${issue.id}, ${tr.from}, ${tr.to}, ${tr.kind}, ${tr.reason}, ${tr.release}, ${tr.emitted ? now : null})`;
      }
    }

    // Lock order 6: metric minutes, one set-based statement in key order. Analytics rollups (steps 4–5) are not written
    // here: H-P2-1 measured the per-batch upsert of a hot event name's row at 2.6 lock-waiting backends, so ingest only
    // inserts raw rows and the leader recomputes the rollups every minute (`rollupAnalytics`). Then the raw analytics and
    // feedback rows: one multi-row insert each, no lock beyond the insert.
    p2.metrics.stored = metricsKept.length;
    const capped = await capMetricNames(t, metricsKept);
    const released = await capMetricReleases(t, capped.rows);
    // Kept under `other`: counted `trimmed` (the name or the release was cut), stored all the same.
    for (const [id, n] of [...capped.folded, ...released.folded]) drop(id, "metric", "trimmed", "mue", n);
    await upsertMetrics(t, released.rows);
    const newRows = await insertAnalytics(t, analyticsKept, now);
    p2.analytics.stored = newRows.length;
    if (newRows.length < analyticsKept.length) {
      // A uuid already stored this very instant (another batch with the same received_at): counted, never twice, on the
      // project whose event it was.
      const dup = new Map<string, number>();
      for (const a of analyticsKept) dup.set(a.project_id, (dup.get(a.project_id) ?? 0) + 1);
      for (const id of newRows) dup.set(id, dup.get(id)! - 1);
      for (const [id, n] of dup) if (n > 0) drop(id, "analytics", "duplicate", "mue", n);
      p2.analytics.dropped += analyticsKept.length - newRows.length;
    }
    await insertFeedback(t, feedback.map((f) => ({ ...f, issue_id: linked.get(f.id) ?? null })), now);
    p2.feedback.stored = feedback.length;

    // Lock order 7: project rows, then key rows. Each project's volume this minute across every gate (errors, and
    // analytics), after every issue lock (issue → project, as the emitter takes them), then each key's. A key past its
    // limit × GLOBAL_FACTOR is refused alone (D3 per key); the project-wide ceiling is every live key at that rate, so
    // one leaked key never silences its siblings. Analytics past `analytics.events_per_minute` are refused for the rest
    // of the minute (`retry_after.analytics`, as errors are), every refusal counted at the gate, never thinned (P4 C3).
    const aProject = new Map<string, { n: number; num: number; pol: TelemetryPolicy }>();
    const aKey = new Map<string, { n: number; num: number; pol: TelemetryPolicy }>();
    for (const a of analyticsKept) {
      const pol = policyOf(snap, projects.find((p) => p.id === a.project_id)!.slug);
      const ap = aProject.get(a.project_id);
      if (ap) ap.n++;
      else aProject.set(a.project_id, { n: 1, num: a.num, pol });
      const ak = aKey.get(a.key);
      if (ak) ak.n++;
      else aKey.set(a.key, { n: 1, num: a.num, pol });
    }
    // `/v1/m` bodies take the key's analytics bucket at the gate (`metricTokens`): they count on the same minute counter,
    // and a key past it is told `retry_after` for each category it sent (D3 per key).
    for (const [key, m] of mKey) {
      const ak = aKey.get(key);
      if (ak) ak.n += m.n;
      else aKey.set(key, { n: m.n, num: m.num, pol: m.pol });
    }
    for (const id of [...new Set([...perProject.keys(), ...aProject.keys()])].sort()) {
      const n = perProject.get(id)?.n ?? 0;
      const an = aProject.get(id)?.n ?? 0;
      const [v] = await t<{ minute_events: number; analytics_minute_events: number }[]>`
        update telemetry.projects set
          minute_events = case when minute_at = ${clock!.minute} then minute_events + ${n} else ${n} end, minute_at = ${clock!.minute},
          analytics_minute_events = case when analytics_minute_at = ${clock!.minute} then analytics_minute_events + ${an} else ${an} end,
          analytics_minute_at = case when ${an} > 0 then ${clock!.minute} else analytics_minute_at end
        where id = ${id} returning minute_events, case when analytics_minute_at = ${clock!.minute} then analytics_minute_events else 0 end as analytics_minute_events`;
      const pp = perProject.get(id);
      if (v && pp && v.minute_events > pp.p.pol.gate_limits.key * GLOBAL_FACTOR * Math.max(1, liveKeys.get(id) ?? 1)) (directive(pp.p.project.num).retry_after ??= {})["error"] = secondsLeft;
      const ap = aProject.get(id);
      if (v && ap && v.analytics_minute_events > ap.pol.analytics.events_per_minute) (directive(ap.num).retry_after ??= {})["analytics"] = secondsLeft;
    }
    // Feedback items take a token of the key's error bucket at the gate: they count on its error minute counter, and a
    // key past it is told `retry_after.feedback` (and `error` when it sent errors).
    const fKey = new Map<string, { n: number; num: number; pol: TelemetryPolicy }>();
    for (const f of feedback) {
      const fk = fKey.get(f.key);
      if (fk) fk.n++;
      else fKey.set(f.key, { n: 1, num: f.num, pol: policyOf(snap, projects.find((p) => p.id === f.project_id)!.slug) });
    }
    for (const key of [...new Set([...perKey.keys(), ...aKey.keys(), ...fKey.keys()])].sort()) {
      const n = (perKey.get(key)?.n ?? 0) + (fKey.get(key)?.n ?? 0);
      const an = aKey.get(key)?.n ?? 0;
      const [v] = await t<{ minute_events: number; analytics_minute_events: number }[]>`
        update telemetry.keys set
          minute_events = case when minute_at = ${clock!.minute} then minute_events + ${n} else ${n} end, minute_at = ${clock!.minute},
          analytics_minute_events = case when analytics_minute_at = ${clock!.minute} then analytics_minute_events + ${an} else ${an} end, analytics_minute_at = ${clock!.minute}
        where public_key = ${key} returning minute_events, analytics_minute_events`;
      const pk = perKey.get(key);
      if (v && pk && v.minute_events > pk.p.pol.gate_limits.key * GLOBAL_FACTOR) (((directive(pk.p.project.num).keys ??= {})[key] ??= {}).retry_after ??= {})["error"] = secondsLeft;
      const fk = fKey.get(key);
      if (v && fk && v.minute_events > fk.pol.gate_limits.key * GLOBAL_FACTOR) (((directive(fk.num).keys ??= {})[key] ??= {}).retry_after ??= {})["feedback"] = secondsLeft;
      const ak = aKey.get(key);
      if (v && ak && v.analytics_minute_events > ak.pol.gate_limits.analytics * GLOBAL_FACTOR) {
        const ra = (((directive(ak.num).keys ??= {})[key] ??= {}).retry_after ??= {});
        if (ak.n > (mKey.get(key)?.n ?? 0)) ra["analytics"] = secondsLeft;
        if (mKey.has(key)) ra["metric"] = secondsLeft;
      }
    }

    // The gate's drop report: names from the known lists only (anything else is `other`), a project outside the gate's
    // scope is `unknown`, and past MAX_DROP_ROWS distinct rows the rest fold into one `unknown` `overflow` row.
    for (const raw of (batch.drops ?? []) as DropRow[]) {
      if (!raw || typeof raw !== "object" || (raw.source !== "gate" && raw.source !== "client_report")) continue;
      // A count past MAX_DROP_COUNT is clamped, not skipped: the row may carry real drops merged with an inflated one.
      const count = Math.min(Number(raw.count), MAX_DROP_COUNT);
      if (!Number.isSafeInteger(count) || count < 1) continue;
      const project = byNum.get(raw.project)?.id ?? "unknown";
      const n = dropName(raw.source, raw.category, raw.reason);
      if (drops.size >= MAX_DROP_ROWS && !drops.has(JSON.stringify([project, n.category, n.reason, raw.source]))) drop("unknown", "other", "overflow", raw.source, count);
      else drop(project, n.category, n.reason, raw.source, count);
    }
    for (const d of [...drops.values()].sort((a, b) => (JSON.stringify([a.project, a.category, a.reason, a.source]) < JSON.stringify([b.project, b.category, b.reason, b.source]) ? -1 : 1))) {
      await t`insert into telemetry.ingest_drops (project_id, hour, category, reason, source, count) values (${d.project}, ${clock!.hour}, ${d.category}, ${d.reason}, ${d.source}, ${d.count})
              on conflict (project_id, hour, category, reason, source) do update set count = ingest_drops.count + excluded.count`;
    }
    if (analyticsIn.length) answer.analytics = p2.analytics;
    if (feedbackIn.length) answer.feedback = p2.feedback;
    if (metricsIn.length) answer.metrics = p2.metrics;
    await t`update telemetry.ingest_batches set answer = ${t.json(answer as never)} where gate_id = ${gate} and webhook_id = ${webhookId}`;
    return { answer, emit };
  });
}
