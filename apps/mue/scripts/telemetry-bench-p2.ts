// P2's shared benchmark sections (plan telemetry-p2 "Shared benchmark": B11–B17, and B3's P2 split), run by
// scripts/telemetry-bench.ts with its own helpers handed in (`Kit`), so B1–B10's code stays as it was. Smoke and full
// scales as the plan defines them; full scale runs the time-based parts (B12b, B13 propagation and guard, B14) in real
// time, smoke ages rows or uses the gate's injectable clock instead and says so in each section's `method`.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gzipSync } from "node:zlib";
import { createGate } from "../src/gate/gate.ts";
import type { Ctx } from "../src/server/context.ts";
import { connect, type Sql } from "../src/server/db.ts";
import { Hono } from "hono";
import { evaluateAlerts, evaluateGuards, linkFeedback, rollupAnalytics } from "../src/server/telemetry-leader.ts";
import { MUE_PROJECT, selfMetrics } from "../src/server/telemetry-self-metrics.ts";
import { analytics as mueAnalytics, init as mueInit, metrics as mueMetrics } from "../src/sdk/telemetry.ts";
import { MAX_EVENT_BYTES } from "../src/telemetry/analytics.ts";
import { jsonPayload, serializeEnvelope } from "../src/telemetry/envelope.ts";
import { evaluateAll, validateFlag, type FlagDef } from "../src/telemetry/flags.ts";
import { BUCKETS } from "../src/telemetry/metrics.ts";
import { hexId } from "../src/telemetry/normalize.ts";
import { MAX_ANALYTICS_EVENTS } from "../src/telemetry/posthog.ts";
import { GATE_CONFIG_PATH, INGEST_PATH, type GateConfig } from "../src/telemetry/protocol.ts";
import { newSecret } from "../src/telemetry/sign.ts";
import { posthogSinkMock } from "../test/sentry-sink-mock.ts";
import {
  analyticsCorpus, browserCheck, gateClock, hourDayClock, issuesChannelFiles, mueEventOf, phEventOf, POSTHOG_DRIVERS, posthogParity, routeInjector, runPosthogDriver,
  runProcess, SCRUB_CORPUS, type CorpusEvent, type RouteFaults,
} from "../test/telemetry-mock.ts";

const APP = join(import.meta.dir, "..");
type Rec = Record<string, unknown>;

// ---- what the bench hands in ---------------------------------------------------------------------------------------------

export interface MueH {
  url: string;
  token: string;
  sql: Sql;
  pid: number;
  api(method: string, path: string, body?: unknown, token?: string): Promise<any>;
  apply(files: Record<string, string | null>): Promise<void>;
  gateNew(): Promise<{ id: string; secret: string }>;
  project(slug: string, o?: { channel?: string; policy?: string; gateHost?: string }): Promise<{ num: number; key: string; id: string }>;
  stop(): Promise<void>;
}
export interface GateH { url: string; host: string; pid: number; pinned: number | null; cpu(): number | null; stop(): Promise<void> }
export interface LoadR { seconds: number; requests: number; ok: number; events_per_s: number; p50_ms: number | null; p99_ms: number | null; statuses: Record<string, number> }

export interface Kit {
  scaleName: "smoke" | "full";
  RUN: string;
  CACHE: string;
  TMP: string;
  CORE: number;
  log(...a: unknown[]): void;
  atExit(f: () => unknown): void;
  freePort(): Promise<number>;
  waitFor<T>(what: string, f: () => Promise<T | null | undefined | false>, timeoutMs?: number, everyMs?: number): Promise<T>;
  quantile(xs: number[], q: number): number | null;
  round(n: number, d?: number): number;
  cpuSeconds(pid: number): number | null;
  readLog(path: string, re: RegExp, timeoutMs: number, proc: { exitCode: number | null }): Promise<RegExpExecArray>;
  startMue(extraEnv?: Record<string, string>, o?: { preload?: string[] }): Promise<MueH>;
  startGate(upstream: string, creds: { id: string; secret: string }, o?: { pin?: boolean; forward?: string }): Promise<GateH>;
  startMueMock(creds: { id: string; secret: string }, config: GateConfig): Promise<{ url: string; stop(): Promise<void> }>;
  load(target: (i: number) => { url: string; init: RequestInit }, conns: number, seconds: number): Promise<LoadR>;
  probe<T>(mue: MueH, during: Promise<T>): Promise<{ result: T; p50_ms: number | null; p99_ms: number | null; samples: number }>;
  threadsFor(sql: Sql, issueId: string): Promise<string[]>;
  micro(n: number, f: () => unknown): number;
  viteBuild(root: string, outDir: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  webBytes(dir: string): { js: number; css: number; js_gzip: number; css_gzip: number };
}

const SCALES_P2 = {
  smoke: { b11Seconds: 5, conns: 32, b12aSeconds: 5, b12bRate: 6_000, b12bSeconds: 10, b12cEvents: 200_000, b12cActors: 5_000, queryReps: 5, parityIds: 10_000, latencySeconds: 3, microN: 200 },
  full: { b11Seconds: 60, conns: 32, b12aSeconds: 20, b12bRate: 10_000, b12bSeconds: 600, b12cEvents: 10_000_000, b12cActors: 200_000, queryReps: 20, parityIds: 100_000, latencySeconds: 10, microN: 2_000 },
} as const;

/** Policies: P2 limits out of the way (throughput and scale sections measure the pipe, not the limits). */
const HUGE_P2 = "gate_limits: { key: 1000000000, fingerprint: 1000000000, analytics: 1000000000 }\nanalytics: { events_per_minute: 1000000000 }\n";

const enc = new TextEncoder();
const dec = new TextDecoder();
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

// ---- request builders (the wires as the SDKs send them) ------------------------------------------------------------------

type V0Enc = "json" | "gzip" | "base64";
function reqV0(base: string, path: string, key: string, events: unknown[], how: V0Enc): Request {
  const json = JSON.stringify({ api_key: key, batch: events, sent_at: new Date().toISOString() });
  if (how === "gzip") return new Request(`${base}${path}?compression=gzip-js`, { method: "POST", headers: { "content-type": "text/plain" }, body: gzipSync(json) as BodyInit });
  if (how === "base64") return new Request(`${base}${path}?compression=base64`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `data=${encodeURIComponent(Buffer.from(json).toString("base64"))}` });
  return new Request(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: json });
}
function reqV1(base: string, key: string, events: unknown[], gzip = true): Request {
  const json = JSON.stringify({ created_at: new Date().toISOString(), batch: events });
  return new Request(`${base}/i/v1/analytics/events`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...(gzip ? { "content-encoding": "gzip" } : {}) }, body: (gzip ? gzipSync(json) : json) as BodyInit,
  });
}
function reqLean(base: string, path: "/v1/m", key: string, body: unknown): Request {
  return new Request(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: typeof body === "string" ? body : JSON.stringify(body) });
}
function reqEnvelope(base: string, num: number, key: string, items: { type: string; payload: unknown }[]): Request {
  const body = serializeEnvelope({ header: { sent_at: new Date().toISOString() }, items: items.map((x) => ({ header: { type: x.type }, payload: typeof x.payload === "string" ? enc.encode(x.payload) : jsonPayload(x.payload) })) });
  return new Request(`${base}/api/${num}/envelope/`, { method: "POST", headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${key}` }, body: body as BodyInit });
}
const flagsReq = (base: string, key: string, id: string) =>
  new Request(`${base}/flags/?v=2`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: key, distinct_id: id }) });

const errorEvent = (o: { type?: string; value?: string; user?: string; release?: string; contexts?: Record<string, unknown> } = {}) => ({
  event_id: hexId(), timestamp: Date.now() / 1000, platform: "javascript", level: "error", release: o.release ?? "bench@1", environment: "bench",
  exception: { values: [{ type: o.type ?? "TypeError", value: o.value ?? "x is undefined", stacktrace: { frames: [{ filename: "src/app.ts", function: "boot", in_app: true, lineno: 7 }] } }] },
  ...(o.user ? { user: { id: o.user } } : {}), ...(o.contexts ? { contexts: o.contexts } : {}),
});

/** A flags answer value from `/flags?v=2`'s detail: the variant, else the boolean. */
const v2Value = (d: { enabled?: boolean; variant?: string | null } | undefined) => (d ? (d.variant ?? d.enabled ?? false) : undefined);

const metricRow = (name: string, over: Rec = {}) => {
  const hist = new Array<number>(BUCKETS).fill(0);
  hist[5] = 3;
  return { minute: Math.floor(Date.now() / 60_000) * 60_000 - 60_000, kind: "route", name, count: 3, errors: 1, sum: 21, max: 9, hist, ...over };
};

/** Deterministic distinct ids (a fixed LCG; mixed shapes, as the flags parity test uses). */
function parityIds(n: number): string[] {
  let s = 0x2545f491;
  const r = () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const x = r().toString(16).padStart(8, "0") + r().toString(16).padStart(8, "0");
    out.push(i % 5 === 0 ? `user${i}@example.com` : i % 7 === 0 ? `ÜSER-${x}` : i % 11 === 0 ? `${x.slice(0, 8)}-${x.slice(8, 12)}-4${x.slice(13, 16)}` : `u_${x}_${i}`);
  }
  return out;
}

/** In parallel with at most `n` in flight. */
async function pool<T, R>(items: readonly T[], n: number, f: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await f(items[i]!, i);
    }
  }));
  return out;
}

const secretsOf = () => (JSON.parse(readFileSync(SCRUB_CORPUS, "utf8")) as { secrets: { id: string; value: string; place: string }[] }).secrets;

export function p2Sections(k: Kit) {
  const scale = SCALES_P2[k.scaleName];
  const full = k.scaleName === "full";
  const { log, round, quantile, waitFor } = k;
  const sleep = (ms: number) => Bun.sleep(ms);
  /** Numbers B11 hands to B12's H-P2-2 verdict when both run in one invocation. */
  const shared: { b11?: Rec; b12b?: Rec } = {};

  /** A gate in its own process from a bench-only script: `createGate` with the test-only `scrub` option, pinned like B4's. */
  async function startGateScript(upstream: string, creds: { id: string; secret: string }, o: { scrub: boolean; pin: boolean }): Promise<GateH> {
    const port = await k.freePort();
    const script = join(k.RUN, `gate-script-${port}.ts`);
    writeFileSync(script, `import { createGate } from ${JSON.stringify(join(APP, "src/gate/gate.ts"))};
const g = createGate({ MUE_GATE_UPSTREAM: ${JSON.stringify(upstream)}, MUE_GATE_ID: ${JSON.stringify(creds.id)}, MUE_GATE_SECRET: ${JSON.stringify(creds.secret)} }, { scrub: ${o.scrub}, warn: () => {} });
Bun.serve({ port: ${port}, hostname: "127.0.0.1", maxRequestBodySize: 2 * 1024 * 1024, fetch: (req, srv) => g.fetch(req, undefined, srv.requestIP(req)?.address ?? null) });
setInterval(() => void g.flush(), 10_000);
process.on("SIGTERM", () => void g.flush().finally(() => process.exit(0)));
console.log("gate script ready");
`);
    const out = join(k.RUN, `gate-script-${port}.log`);
    const pin = o.pin && Bun.which("taskset") ? k.CORE : null;
    const proc = Bun.spawn([...(pin !== null ? ["taskset", "-c", String(pin)] : []), process.execPath, script], { cwd: APP, stdout: Bun.file(out), stderr: Bun.file(`${out}.err`), env: { PATH: process.env["PATH"] ?? "" } });
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      proc.kill("SIGTERM");
      await Promise.race([proc.exited, sleep(10_000)]);
      if (proc.exitCode === null) proc.kill("SIGKILL");
    };
    k.atExit(stop);
    await k.readLog(out, /gate script ready/, 20_000, proc);
    return { url: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}`, pid: proc.pid, pinned: pin, cpu: () => k.cpuSeconds(proc.pid), stop };
  }

  /** CPU seconds of a Mue server and every Postgres backend it has now (the telemetry and work pools' connections). */
  async function mueCpu(mue: MueH): Promise<{ server: number; postgres: number }> {
    const pids = (await mue.sql<{ pid: number }[]>`select pid from pg_stat_activity where datname = current_database() or backend_type <> 'client backend'`).map((r) => r.pid);
    return { server: k.cpuSeconds(mue.pid) ?? 0, postgres: sum(pids.map((p) => k.cpuSeconds(p) ?? 0)) };
  }

  /** Drop rows of a project: everything but `trimmed` (which counts properties or rows, not items), and trimmed apart. */
  async function dropsOf(sql: Sql, projectId: string, category: string) {
    const rows = await sql<{ source: string; reason: string; n: string }[]>`
      select source, reason, sum(count) n from telemetry.ingest_drops where project_id = ${projectId} and category = ${category} group by 1, 2 order by 1, 2`;
    const items = rows.filter((r) => r.reason !== "trimmed");
    return {
      total: sum(items.map((r) => Number(r.n))), trimmed: sum(rows.filter((r) => r.reason === "trimmed").map((r) => Number(r.n))),
      by_reason: Object.fromEntries(items.map((r) => [`${r.source}/${r.reason}`, Number(r.n)])),
    };
  }

  const corpus = analyticsCorpus();
  const chunks = <T>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

  // ==== B11 analytics wire + reconcile (H-P2-3 first, then H-P2-2) =========================================================

  /** PostHog-shaped over-limit items (each counted by the gate) plus kept-but-trimmed ones, for one analytics path. */
  const seededPh = () => ({
    batch: [
      phEventOf(corpus.events[0]!, { event: "too_large" }), // replaced below with a > 32 KB event
      phEventOf(corpus.events[1]!, { event: "n".repeat(300) }),
      { ...phEventOf(corpus.events[2]!), properties: Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`p${i}`, i])) },
      { ...phEventOf(corpus.events[3]!), distinct_id: "d".repeat(300) },
      phEventOf(corpus.events[4]!, { event: "nul\u0000name\ud800" }),
      { nope: 1 },
      5,
    ].map((e, i) => (i === 0 ? { ...(e as Rec), properties: { blob: "x".repeat(MAX_EVENT_BYTES) } } : e)),
    // 1 too large + 2 not events; 4 kept with trimmed fields (name, props, distinct id) or cleaned (NUL, lone surrogate).
    expect: { dropped: 3, kept: 4 },
  });
  async function b11Reconcile(mue: MueH, gc: { id: string; secret: string }) {
    const paths = ["v0_json", "v0_gzip", "v0_base64", "v1", "feedback", "v1_m"] as const;
    const proj: Record<string, { num: number; key: string; id: string }> = {};
    for (const p of paths) proj[p] = await mue.project(`b11-${p.replace(/_/g, "-")}`);
    const g = createGate({ MUE_GATE_UPSTREAM: mue.url, MUE_GATE_ID: gc.id, MUE_GATE_SECRET: gc.secret }, { warn: () => {} });
    const B = "http://gate.bench";
    const out: Rec = {};
    const statuses: Record<string, Record<string, number>> = {};
    const send = async (path: string, req: Request) => {
      const res = await g.fetch(req, undefined, "203.0.113.9");
      await res.arrayBuffer();
      (statuses[path] ??= {})[res.status] = (statuses[path]![res.status] ?? 0) + 1;
      return res.status;
    };
    /** Oversized requests refused before their body was read: one unit each, and those with no key outside the body. */
    const unread: Record<string, { requests: number; unattributed: number }> = {};
    const unknownTooLarge = async () => Number((await mue.sql<{ n: string }[]>`
      select coalesce(sum(count), 0)::text n from telemetry.ingest_drops where project_id = 'unknown' and category = 'analytics' and reason = 'too_large'`)[0]!.n);
    const unknownBefore = await unknownTooLarge();
    // Analytics: the corpus (40 events, flag exposures among them) in batches of 10, the seeded items, and one batch of 1001.
    for (const path of ["v0_json", "v0_gzip", "v0_base64", "v1"] as const) {
      const { key } = proj[path]!;
      const ev = (e: CorpusEvent) => phEventOf(e);
      const req = (events: unknown[]) =>
        path === "v0_json" ? reqV0(B, "/batch/", key, events, "json")
        : path === "v0_gzip" ? reqV0(B, "/e/", key, events, "gzip")
        : path === "v0_base64" ? reqV0(B, "/capture/", key, events, "base64")
        : reqV1(B, key, events);
      let sent = 0;
      for (const c of chunks(corpus.events.map(ev), 10)) {
        sent += c.length;
        await send(path, req(c));
      }
      const seeded = seededPh();
      sent += seeded.batch.length;
      await send(path, req(seeded.batch));
      // The count cap: 1001 small events (well under the 1 MB body cap), refused and counted as 1001 `too_many_events`.
      const many = Array.from({ length: MAX_ANALYTICS_EVENTS + 1 }, (_, i) => ({ event: `e${i % 7}`, distinct_id: `d${i}`, properties: {} }));
      sent += many.length;
      await send(path, req(many));
      // The byte cap: 400 corpus events (> 1 MB of JSON). An uncompressed wire is refused unread (413 `too_large`, one
      // request: the events inside are unknowable), counted against the project when the key rides outside the body
      // (v1: Authorization) and against `unknown` when it is only inside it (v0 api_key); a gzip wire stays
      // under 1 MB on the wire and under the 4 MB decompressed guard, so its 400 events are taken.
      const big = Array.from({ length: 400 }, (_, i) => ev(corpus.events[i % 40]!));
      const bigStatus = await send(path, req(big));
      const refusedUnread = bigStatus === 413;
      sent += refusedUnread ? 1 : big.length;
      if (refusedUnread) unread[path] = { requests: 1, unattributed: path.startsWith("v0_") ? 1 : 0 };
      out[path] = {
        unit: refusedUnread ? "analytics events, + 1 request refused unread (> 1 MB)" : "analytics events", sent,
        seeded: { over_limit: seeded.expect.dropped + many.length + (refusedUnread ? 1 : 0), kept_trimmed: seeded.expect.kept },
      };
    }
    // Feedback: envelope `feedback` items (@sentry/core's shape) and legacy `user_report`s.
    {
      const { num, key } = proj["feedback"]!;
      const fb = (over: Rec = {}) => ({
        event_id: hexId(), timestamp: Date.now() / 1000, type: "feedback", level: "info", release: "b11@1", environment: "bench", tags: { page: "checkout" },
        contexts: { feedback: { message: "the button does nothing", name: "Ann", contact_email: "ann@example.com", url: "https://app.example/checkout", source: "api", associated_event_id: hexId(), ...over } },
      });
      const items = [
        ...Array.from({ length: 6 }, () => ({ type: "feedback", payload: fb() })),
        { type: "feedback", payload: fb({ message: "" }) },
        { type: "feedback", payload: "{not json" },
        { type: "feedback", payload: fb({ message: "m".repeat(300 * 1024) }) },
        { type: "user_report", payload: { event_id: hexId(), name: "Bo", email: "bo@example.com", comments: "crashed on save" } },
        { type: "user_report", payload: { event_id: hexId() } },
      ];
      await send("feedback", reqEnvelope(B, num, key, items));
      out["feedback"] = { unit: "feedback items", sent: items.length };
    }
    // Metrics: one body = one item. Each body's marker is its release (`b11@1-body<letter>`), which every stored row
    // keeps: the name caps (200 a body at the gate, 200 a minute in Mue) fold route names into `other`, never releases
    // (11 here, under the 20 a minute Mue keeps), so stored bodies are countable.
    {
      const { key } = proj["v1_m"]!;
      const L = "abcdefghijklmnopqrstuvwxyz";
      const body = (i: number, rows: Rec[]) => ({ release: `b11@1-body${L[i]}`, environment: "bench", rows: rows.map((r) => ({ ...r, name: String(r["name"]).replace("{b}", `body${L[i]}`) })) });
      const bodies: unknown[] = [
        ...Array.from({ length: 7 }, (_, i) => body(i, [metricRow("GET /{b}/one"), metricRow("GET /{b}/two")])),
        "not json", { rows: 5 }, { nope: 1 },
        body(10, [metricRow("GET /{b}/old", { minute: Date.now() - 3 * 86_400_000 })]),
        body(11, Array.from({ length: 250 }, (_, j) => metricRow(`GET /{b}/r${L[j % 26]}${L[Math.floor(j / 26)]}`))),
        body(12, [metricRow("GET /{b}/clamped", { count: 2e7 })]),
        body(13, [metricRow("GET /{b}/fine"), metricRow("GET /{b}/badhist", { hist: [1, 2, 3] })]),
      ];
      for (const b of bodies) await send("v1_m", reqLean(B, "/v1/m", key, b));
      out["v1_m"] = { unit: "/v1/m bodies (one body = one item; rows are trimmed within a body)", sent: bodies.length, sent_rows: 7 * 2 + 1 + 250 + 1 + 2 };
    }
    await g.flush();
    await sleep(300);
    let gapsTotal = 0;
    for (const path of paths) {
      const p = proj[path]!;
      const o = out[path] as Rec & { sent: number };
      let stored: number;
      let category: string;
      if (path === "feedback") {
        category = "feedback";
        stored = Number((await mue.sql<{ n: string }[]>`select count(*) n from telemetry.feedback where project_id = ${p.id}`)[0]!.n);
      } else if (path === "v1_m") {
        category = "metric";
        const releases = (await mue.sql<{ release: string }[]>`select release from telemetry.metrics_minute where project_id = ${p.id}`).map((r) => r.release);
        stored = new Set(releases.map((n) => /-body([a-z])$/.exec(n)?.[1]).filter(Boolean)).size;
        o["stored_rows"] = releases.length;
      } else {
        category = "analytics";
        stored = Number((await mue.sql<{ n: string }[]>`select count(*) n from telemetry.analytics_events where project_id = ${p.id}`)[0]!.n);
      }
      const d = await dropsOf(mue.sql, p.id, category);
      const elsewhere = unread[path]?.unattributed ?? 0;
      const gaps = o.sent - stored - d.total - elsewhere;
      if (elsewhere) o["counted_against_unknown"] = elsewhere;
      gapsTotal += Math.abs(gaps);
      Object.assign(o, { stored, drops: d.total, drops_by_reason: d.by_reason, trimmed_not_counted: d.trimmed, gaps, pass: gaps === 0 && d.total > 0, statuses: statuses[path] });
    }
    // The unattributed refusals are all there: `unknown`'s too_large grew by exactly the v0 requests refused unread.
    const unknownGrew = (await unknownTooLarge()) - unknownBefore;
    const unattributed = sum(Object.values(unread).map((u) => u.unattributed));
    return {
      pass: gapsTotal === 0 && unknownGrew === unattributed && paths.every((p) => (out[p] as Rec)["pass"]), paths: out,
      unattributed: { expected: unattributed, counted_against_unknown: unknownGrew, why: "a v0 body over 1 MB is refused before its api_key can be read" },
    };
  }

  /** Request bodies per arm: the corpus in requests of 10 events, a fresh uuid per event per request. */
  function armBodies(arm: "A_batch" | "A_v1", key: string, base: string) {
    const groups = chunks(corpus.events, 10);
    const tmpl = groups.map((g) => {
      const events = g.map((e, i) => ({ ...phEventOf(e, { release: "b11@1", environment: "bench" }), uuid: `__U${i}__` }));
      return arm === "A_batch" ? JSON.stringify({ api_key: key, batch: events, sent_at: "2026-12-09T00:00:00.000Z" })
        : JSON.stringify({ created_at: "2026-12-09T00:00:00.000Z", batch: events });
    });
    const fill = (t: string) => t.replace(/__U\d+__/g, () => crypto.randomUUID());
    const bytes = { raw: 0, wire: 0, n: 0 };
    const target = (i: number) => {
      const body = fill(tmpl[i % tmpl.length]!);
      if (arm === "A_batch") return { url: `${base}/batch/`, init: { method: "POST", headers: { "content-type": "application/json" }, body } as RequestInit, raw: body.length, wire: body.length };
      const gz = gzipSync(body);
      return { url: `${base}/i/v1/analytics/events`, init: { method: "POST", headers: { "content-type": "application/json", "content-encoding": "gzip", authorization: `Bearer ${key}` }, body: gz as BodyInit } as RequestInit, raw: body.length, wire: gz.byteLength };
    };
    return {
      eventsPerRequest: 10,
      target: (i: number) => {
        const t = target(i);
        bytes.raw += t.raw;
        bytes.wire += t.wire;
        bytes.n += 10;
        return { url: t.url, init: t.init };
      },
      bytes,
    };
  }
  const ARMS = ["A_batch", "A_v1"] as const;

  async function b11(): Promise<Rec> {
    const mue = await k.startMue();
    const gc = await mue.gateNew();
    log("B11 reconcile (H-P2-3)");
    const reconcile = await b11Reconcile(mue, gc);
    // ---- throughput, gate alone against the fake Mue (its own process), scrub on and off, pinned like B4 ----
    const creds = { id: "tg_b11", secret: newSecret() };
    const K = "b11".repeat(10) + "ab";
    const cfg: GateConfig = { version: "b11", projects: [{ num: 1, slug: "b11", user_salt: "5a17".repeat(16), keys: [{ public_key: K, allowed_origins: [], environment: null }], allowed_origins: [], gate_limits: { key: 1e9, fingerprint: 1e9, analytics: 1e9 }, scrub: { keys: [], patterns: [] }, residency: "any", forward: "allowed", flags: [] }] };
    const mock = await k.startMueMock(creds, cfg);
    const alone: Rec = {};
    for (const arm of ARMS) {
      for (const scrub of [true, false]) {
        const gate = await startGateScript(mock.url, creds, { scrub, pin: true });
        const b = armBodies(arm, K, gate.url);
        log(`B11 gate alone ${arm} scrub ${scrub ? "on" : "off"}`);
        const c0 = gate.cpu() ?? 0;
        const l = await k.load(b.target, scale.conns, scale.b11Seconds);
        const cpu = (gate.cpu() ?? 0) - c0;
        const events = l.ok * b.eventsPerRequest;
        alone[`${arm}_scrub_${scrub ? "on" : "off"}`] = {
          events_per_s: round(events / l.seconds, 0), requests: l.requests, ok: l.ok, p50_ms: l.p50_ms, p99_ms: l.p99_ms, statuses: l.statuses,
          gate_cpu_s: round(cpu), gate_cpu_util: round(cpu / l.seconds), events_per_cpu_s: round(events / cpu, 0), gate_us_per_event: round((cpu * 1e6) / events, 1), pinned_core: gate.pinned,
        };
        await gate.stop();
      }
    }
    await mock.stop();
    // ---- gate µs/event in this process (createGate with a fake Mue), scrub on vs off: the gate's own handling only ----
    const answer = JSON.stringify({ accepted: 0, stored: 0, counted: 0, dropped: 0, directives: {}, analytics: { accepted: 10, stored: 10, dropped: 0 } });
    const fakeMue = async (req: Request) => {
      const path = new URL(req.url).pathname;
      if (path === GATE_CONFIG_PATH) return Response.json(cfg);
      if (path === INGEST_PATH) return new Response(answer, { headers: { "content-type": "application/json" } });
      return new Response(null, { status: 404 });
    };
    const inProcess: Rec = {};
    for (const arm of ARMS) {
      for (const scrub of [true, false]) {
        const g = createGate({ MUE_GATE_UPSTREAM: "http://mue.bench", MUE_GATE_ID: "tg_m", MUE_GATE_SECRET: newSecret() }, { scrub, fetch: fakeMue, warn: () => {} });
        const b = armBodies(arm, K, "http://gate.bench");
        const reqs = Array.from({ length: Math.min(scale.microN, 500) + 20 }, (_, i) => b.target(i));
        for (const t of reqs.slice(0, 20)) await (await g.fetch(new Request(t.url, t.init))).arrayBuffer();
        const t0 = performance.now();
        for (const t of reqs.slice(20)) await (await g.fetch(new Request(t.url, t.init))).arrayBuffer();
        inProcess[`${arm}_scrub_${scrub ? "on" : "off"}`] = round(((performance.now() - t0) * 1000) / ((reqs.length - 20) * 10), 1);
        await g.flush();
      }
    }
    // ---- end to end: the production gate (gate-main.ts, scrub on) pinned, into a real Mue ----
    const e2e: Rec = {};
    for (const arm of ARMS) {
      const p = await mue.project(`b11e2e-${arm.toLowerCase().replace(/_/g, "-")}`, { policy: HUGE_P2 });
      const gate = await k.startGate(mue.url, gc, { pin: true });
      const b = armBodies(arm, p.key, gate.url);
      log(`B11 end to end ${arm}`);
      const c0 = gate.cpu() ?? 0;
      const m0 = await mueCpu(mue);
      const l = await k.load(b.target, scale.conns, scale.b11Seconds);
      const gcpu = (gate.cpu() ?? 0) - c0;
      await gate.stop();
      const stored = await waitFor("stored to settle", async () => {
        const n = Number((await mue.sql<{ n: string }[]>`select count(*) n from telemetry.analytics_events where project_id = ${p.id}`)[0]!.n);
        await sleep(1000);
        const n2 = Number((await mue.sql<{ n: string }[]>`select count(*) n from telemetry.analytics_events where project_id = ${p.id}`)[0]!.n);
        return n === n2 ? n : null;
      }, 120_000);
      const m1 = await mueCpu(mue);
      const [col] = await mue.sql<{ avg: number; rows: string }[]>`select avg(pg_column_size(t.*))::float8 avg, count(*) rows from telemetry.analytics_events t where project_id = ${p.id}`;
      const d = await dropsOf(mue.sql, p.id, "analytics");
      const mueCpuS = m1.server - m0.server + (m1.postgres - m0.postgres);
      const sentEvents = l.requests * b.eventsPerRequest;
      e2e[arm] = {
        events_per_s: round((l.ok * b.eventsPerRequest) / l.seconds, 0), p50_ms: l.p50_ms, p99_ms: l.p99_ms, statuses: l.statuses, gate_cpu_s: round(gcpu), gate_events_per_cpu_s: round((l.ok * b.eventsPerRequest) / gcpu, 0),
        stored, sent_events: sentEvents, drops: d.total, drops_by_reason: d.by_reason, gaps: sentEvents - stored - d.total,
        mue_cpu_s: { server: round(m1.server - m0.server), postgres: round(m1.postgres - m0.postgres) }, mue_events_per_cpu_s: round(stored / mueCpuS, 0),
        bytes_per_event: { gate_in_wire: round(b.bytes.wire / b.bytes.n, 0), gate_in_json: round(b.bytes.raw / b.bytes.n, 0), stored_pg_column_size: round(col!.avg ?? 0, 0) },
      };
    }
    await mue.stop();
    const best = (m: Rec, suffix: string) => Math.max(...ARMS.map((a) => Number((m[`${a}_${suffix}`] as Rec)?.["events_per_cpu_s"] ?? 0)));
    shared.b11 = {
      gate_events_per_cpu_s_scrub_on: Object.fromEntries(ARMS.map((a) => [a, (alone[`${a}_scrub_on`] as Rec)["events_per_cpu_s"]])),
      gate_events_per_cpu_s_scrub_off: Object.fromEntries(ARMS.map((a) => [a, (alone[`${a}_scrub_off`] as Rec)["events_per_cpu_s"]])),
      mue_events_per_cpu_s_e2e: Object.fromEntries(ARMS.map((a) => [a, (e2e[a] as Rec)["mue_events_per_cpu_s"]])),
      best_on: best(alone, "scrub_on"), best_off: best(alone, "scrub_off"),
    };
    const throughputOk = Object.values(alone).every((r) => Number((r as Rec)["events_per_s"]) > 0) && Object.values(e2e).every((r) => Number((r as Rec)["stored"]) > 0);
    return {
      status: reconcile.pass && throughputOk ? "pass" : "fail",
      pass_criterion: "H-P2-3: sent − stored = Σ drops (every source, `trimmed` excluded: it counts properties or rows, not items) with 0 gaps on every path; throughput recorded",
      h_p2_3: reconcile,
      throughput: { conns: scale.conns, seconds_each: scale.b11Seconds, events_per_request: 10, corpus: "40 events, 2–4 KB each, seeded secrets in 10 places", gate_alone: alone, gate_alone_method: "a bench-only script runs createGate (test-only `scrub` option) on Bun.serve, pinned with taskset, against test/mue-ingest-mock.ts in its own process", end_to_end: e2e, end_to_end_method: "gate-main.ts (production, scrub on) pinned, into a throwaway Mue; Mue CPU = the server process + its Postgres backends; drops/gaps reconcile the run" },
      gate_us_per_event_in_process: { ...inProcess, method: "createGate in this process with a fake Mue fetch: wall µs per event of gate.fetch (10 events a request), after 20 warm-up requests" },
      external_baseline: { posthog_foss: "not run: self-hosted PostHog needs ClickHouse, Kafka and Redis (cost on one machine; its ingest is not comparable to a Postgres prototype). posthog-node and posthog-python are B13's hash oracle instead." },
    };
  }


  // ==== B12 analytics scale (H-P2-1, and H-P2-2's verdict) =================================================================

  /** v0 `/batch/` bodies of 50 corpus events at `rate` a minute for `seconds`, 90 % one hot name; returns events sent. */
  async function analyticsLoop(gateUrl: string, key: string, rate: number, seconds: number): Promise<{ sent: number; statuses: Record<string, number> }> {
    const per = 50;
    const total = Math.round((rate * seconds) / 60 / per);
    const every = (per * 60_000) / rate;
    const start = performance.now();
    const statuses: Record<string, number> = {};
    const inflight = new Set<Promise<void>>();
    let sent = 0;
    for (let i = 0; i < total; i++) {
      const wait = start + i * every - performance.now();
      if (wait > 1) await sleep(wait);
      while (inflight.size >= 32) await Promise.race(inflight);
      const events = Array.from({ length: per }, (_, j) => phEventOf(corpus.events[(i * per + j) % 40]!, { event: (i * per + j) % 10 === 9 ? corpus.events[(i + j) % 40]!.event : "$pageview", release: "b12@1", environment: "bench" }));
      sent += per;
      const p = fetch(reqV0(gateUrl, "/batch/", key, events, "json")).then(async (r) => {
        await r.arrayBuffer();
        statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      }, () => void (statuses["error"] = (statuses["error"] ?? 0) + 1)).finally(() => void inflight.delete(p));
      inflight.add(p);
    }
    await Promise.all(inflight);
    return { sent, statuses };
  }

  async function b12a(): Promise<Rec> {
    const r = await runProcess([process.execPath, "scripts/telemetry-hotrow.ts", "--analytics", "--seconds", String(scale.b12aSeconds), "--gates", "8"], {
      cwd: APP, env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", TMPDIR: k.TMP, USER: process.env["USER"] ?? "" }, timeoutMs: 600_000,
    });
    const line = r.stdout.trim().split("\n").at(-1) ?? "";
    let out: Rec;
    try {
      out = JSON.parse(line) as Rec;
    } catch {
      return { status: "fail", reason: `hotrow exited ${r.code}: ${r.stderr.slice(-400)}` };
    }
    const a = out["analytics"] as Rec;
    const pass = Number(a["lock_waiting_backends_avg"]) < 1 && Number(a["upstream_failed"]) === 0;
    return { status: pass ? "pass" : "fail", pass_criterion: "average lock-waiting telemetry backends < 1, upstream_failed 0", method: "scripts/telemetry-hotrow.ts --analytics: 8 gates × 4 posts in flight of 500 events, one hot event name, into the real ingest (H-P2-1's insert-only fallback)", seconds: scale.b12aSeconds, ...a };
  }

  /**
   * B12b's reading rule (P4 plan "Shared benchmark"; the bar stays 3 ms): a 30 s idle probe on the same server, and a run
   * is `unjudgeable` (and re-run, up to 3 tries) when that idle p99 is over 3 ms or the host's 1-minute load is over 1
   * at its start. Full scale runs 3 times and judges the median p99; smoke runs once, recorded, not gating.
   */
  async function b12b(): Promise<Rec> {
    const runs: Rec[] = [];
    const want = full ? 3 : 1;
    // Smoke runs once whatever it reads (it never gates); full re-runs an unjudgeable run, up to 3 tries per judged run.
    for (let tries = 0; runs.filter((r) => r["judgeable"]).length < want && tries < (full ? want * 3 : 1); tries++) {
      const r = await b12bRun();
      runs.push(r);
      if (!r["judgeable"]) log(`B12b run unjudgeable (load ${r["load_1m"]}, idle p99 ${(r["work_pool_probe"] as Rec)["idle_p99_ms"]} ms)${full ? ": re-running" : ""}`);
    }
    const judged = runs.filter((r) => r["judgeable"]);
    const p99s = judged.map((r) => Number((r["work_pool_probe"] as Rec)["load_p99_ms"])).sort((x, y) => x - y);
    const median = p99s.length ? p99s[Math.floor(p99s.length / 2)]! : null;
    const gapsOk = runs.every((r) => r["gaps"] === 0);
    const status = !gapsOk ? "fail" : !full ? "pass" : judged.length < want ? "unjudgeable" : median! <= 3 ? "pass" : "fail";
    const last = runs.at(-1)!;
    shared.b12b = { mue_events_per_cpu_s: last["mue_events_per_cpu_s"] };
    return {
      status, pass_criterion: `median of ${want} judgeable work-pool probe p99s ≤ 3 ms${full ? "" : " (recorded, not gating, at smoke scale)"}; sent − stored = Σ drops with 0 gaps in every run`,
      median_p99_ms: median, p99s_ms: judged.map((r) => (r["work_pool_probe"] as Rec)["load_p99_ms"]), judged: judged.length, unjudgeable: runs.length - judged.length,
      reading_rule: "at full scale up to 5 min for the 1-minute load to settle, then a 30 s idle probe; unjudgeable when its p99 > 3 ms or the 1-minute load > 1 at the start", ...last, runs,
    };
  }

  async function b12bRun(): Promise<Rec> {
    const mue = await k.startMue();
    const p = await mue.project("b12b", { policy: HUGE_P2 });
    const gate = await k.startGate(mue.url, await mue.gateNew());
    // The 1-minute load still carries the previous run (or section) when a run starts: at full scale wait up to 5 minutes
    // for it to settle, so the rule judges the host and not the bench's own last minute.
    for (const end = Date.now() + (full ? 300_000 : 0); loadavg()[0]! > 1 && Date.now() < end; ) await sleep(5_000);
    const load1 = loadavg()[0]!;
    const idle = await k.probe(mue, sleep(30_000));
    const judgeable = load1 <= 1 && (idle.p99_ms ?? Infinity) <= 3;
    log(`B12b analytics ${scale.b12bRate}/min for ${scale.b12bSeconds} s`);
    const m0 = await mueCpu(mue);
    const t0 = performance.now();
    const run = await k.probe(mue, analyticsLoop(gate.url, p.key, scale.b12bRate, scale.b12bSeconds));
    const wall = (performance.now() - t0) / 1000;
    await gate.stop();
    const count = async () => Number((await mue.sql<{ n: string }[]>`select count(*) n from telemetry.analytics_events where project_id = ${p.id}`)[0]!.n);
    let last = -1;
    const stored = await waitFor("stored to settle", async () => {
      const n = await count();
      const same = n === last;
      last = n;
      return same ? n : null;
    }, 120_000, 1000);
    const m1 = await mueCpu(mue);
    const d = await dropsOf(mue.sql, p.id, "analytics");
    await mue.stop();
    const cpu = m1.server - m0.server + (m1.postgres - m0.postgres);
    const gaps = run.result.sent - stored - d.total;
    return {
      judgeable, load_1m: round(load1, 2), rate_per_min: scale.b12bRate, seconds: scale.b12bSeconds, wall_s: round(wall),
      sent: run.result.sent, stored, drops: d.total, drops_by_reason: d.by_reason, gaps, gate_statuses: run.result.statuses,
      work_pool_probe: { idle_p99_ms: idle.p99_ms, load_p50_ms: run.p50_ms, load_p99_ms: run.p99_ms, samples: run.samples, method: "GET /v1/me every 200 ms" },
      mue_cpu_s: { server: round(m1.server - m0.server), postgres: round(m1.postgres - m0.postgres) }, mue_events_per_cpu_s: round(stored / cpu, 0),
      method: "v0 /batch/ bodies of 50 corpus events (90 % `$pageview`) on a fixed schedule, through the Bun gate (gate-main.ts) into a throwaway Mue with P2 limits raised",
    };
  }

  async function b12c(): Promise<Rec> {
    const mue = await k.startMue();
    const p = await mue.project("b12c");
    // The bench's own connection, reserved without the 5 s statement timeout every Mue pool has: a 10 M-row COPY, its
    // analyze and the 30-day recompute run longer than that. Mue's API answers with its own pools and timeouts.
    const db = await mue.sql.reserve();
    await db`set statement_timeout = 0`;
    const clock = hourDayClock(db);
    const DAYS = 30;
    await clock.ensureDays("analytics_events", DAYS + 1);
    const N = scale.b12cEvents;
    let s = 0x12c0ffee;
    const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32);
    const hex64 = () => Array.from({ length: 8 }, () => Math.floor(rnd() * 2 ** 32).toString(16).padStart(8, "0")).join("");
    const actors = Array.from({ length: scale.b12cActors }, hex64);
    const names: [string, number][] = [["$pageview", 0.5], ["$pageleave", 0.15], ["$autocapture", 0.1], ["search", 0.08], ["signup_started", 0.06], ["signup_completed", 0.04], ["checkout_started", 0.03], ["checkout_completed", 0.02], ["$feature_flag_called", 0.02]];
    const pickName = () => {
      let x = rnd();
      for (const [n, w] of names) if ((x -= w) < 0) return n;
      return "$pageview";
    };
    const props = `"{""$browser"":""Chrome"",""$pathname"":""/pricing""}"`;
    const now = Date.now() - 60_000;
    function* rows() {
      let buf = "";
      for (let i = 0; i < N; i++) {
        const t = clock.spread(i, N, DAYS, now);
        const ts = new Date(t).toISOString();
        const frac = i / N;
        const rel = `shop@1.${Math.min(4, Math.floor(frac * 5 + rnd() * 0.8))}`;
        buf += `${p.id},${ts},${crypto.randomUUID()},${ts},${pickName()},${actors[Math.floor(rnd() * actors.length)]},,${rel},production,,,${props},posthog\n`;
        if (buf.length > 1 << 20) {
          yield buf;
          buf = "";
        }
      }
      if (buf) yield buf;
    }
    log(`B12c COPY ${N} events over ${DAYS} days`);
    const t0 = performance.now();
    const w = await db`copy telemetry.analytics_events (project_id, received_at, uuid, occurred_at, event, distinct_hash, session_id, release, environment, trace_id, flags, props, wire) from stdin with (format csv)`.writable();
    await pipeline(Readable.from(rows()), w);
    const copyS = (performance.now() - t0) / 1000;
    await db`analyze telemetry.analytics_events`;
    log("B12c rollups");
    // rollupAnalytics opens transactions (`leaderTx` → `sql.begin`), which a reserved connection lacks: it gets a client
    // of its own with one connection (so the session's `statement_timeout = 0` holds for every statement it runs).
    const one = connect({ host: mue.sql.options.host[0]!, port: mue.sql.options.port[0]!, database: mue.sql.options.database, max: 1 });
    await one`set statement_timeout = 0`;
    const t1 = performance.now();
    const rolled = await rollupAnalytics({ tsql: one } as unknown as Ctx, { since: new Date(now - (DAYS + 1) * 86_400_000) });
    const rollupS = (performance.now() - t1) / 1000;
    await one.end({ timeout: 5 });
    const [check] = await db<{ rolled: number; raw: string }[]>`
      select (select coalesce(sum(events), 0) from telemetry.analytics_hourly where project_id = ${p.id})::float8 rolled, (select count(*) from telemetry.analytics_events where project_id = ${p.id}) raw`;
    /** p50/p99 over `queryReps` after a warm-up; a query that fails (e.g. Mue's 5 s statement timeout) is recorded as such. */
    const time = async (f: () => Promise<unknown>): Promise<{ p50_ms: number | null; p99_ms: number | null; reps: number; error?: string }> => {
      const xs: number[] = [];
      try {
        await f();
        for (let i = 0; i < scale.queryReps; i++) {
          const t = performance.now();
          await f();
          xs.push(performance.now() - t);
        }
      } catch (e) {
        return { p50_ms: quantile(xs, 0.5), p99_ms: null, reps: xs.length, error: (e as Error).message.slice(0, 200) };
      }
      return { p50_ms: quantile(xs, 0.5), p99_ms: quantile(xs, 0.99), reps: xs.length };
    };
    const q = (path: string) => () => mue.api("GET", `/v1/telemetry/analytics/${path}`);
    const since = new Date(now - DAYS * 86_400_000);
    log("B12c queries");
    const rollup = {
      events: await time(q(`events?project=b12c&days=${DAYS}`)),
      dau: await time(q(`dau?project=b12c&days=${DAYS}`)),
      adoption_by_release: await time(q(`adoption?project=b12c&event=%24pageview&by=release&days=${DAYS}`)),
    };
    // `analytics wau` through the API, its own row (P4 C7: out of the `dau` answer), recorded and not gating.
    const wauApi = await time(q(`wau?project=b12c`));
    // DAU's day counts (`analytics_dau`) and WAU's count(distinct) over the actors, each read alone in SQL.
    const dauParts = {
      day_counts: await time(() => db`select day, sum(actors) from telemetry.analytics_dau where project_id = ${p.id} and day > (now() at time zone 'UTC')::date - ${DAYS}::int group by 1`),
      wau: await time(() => db`select count(distinct distinct_hash) from telemetry.analytics_actors_daily where project_id = ${p.id} and day > (now() at time zone 'UTC')::date - 7`),
    };
    const raw = {
      events: await time(() => db`select event, count(*) from telemetry.analytics_events where project_id = ${p.id} and received_at >= ${since} group by 1 order by 2 desc`),
      dau: await time(() => db`select (received_at at time zone 'UTC')::date, count(distinct distinct_hash) from telemetry.analytics_events where project_id = ${p.id} and received_at >= ${since} group by 1`),
      adoption_by_release: await time(() => db`select release, count(*), count(distinct distinct_hash) from telemetry.analytics_events where project_id = ${p.id} and event = '$pageview' and received_at >= ${since} group by 1`),
      funnel_3_step: await time(q(`funnel?project=b12c&steps=signup_started,signup_completed,checkout_completed&days=${DAYS}`)),
    };
    const funnel = await mue.api("GET", `/v1/telemetry/analytics/funnel?project=b12c&steps=signup_started,signup_completed,checkout_completed&days=${DAYS}`).catch((e: Error) => ({ steps: { error: e.message.slice(0, 200) } }));
    // DAU's answer, day by day, against the raw count(distinct) over the same UTC days (the API's `days` window).
    const dauApi = await mue.api("GET", `/v1/telemetry/analytics/dau?project=b12c&days=${DAYS}`) as { dau: { day: string; dau: number }[] };
    const dauRaw = await db<{ day: string; dau: number }[]>`
      select (received_at at time zone 'UTC')::date::text as day, count(distinct distinct_hash)::int as dau from telemetry.analytics_events
      where project_id = ${p.id} and received_at >= ((now() at time zone 'UTC')::date - ${DAYS - 1}::int)::timestamp at time zone 'UTC' and distinct_hash is not null group by 1 order by 1`;
    const dauEqual = dauRaw.length > 0 && JSON.stringify(dauApi.dau.map((d) => [d.day, d.dau])) === JSON.stringify(dauRaw.map((d) => [d.day, d.dau]));
    const [size] = await db<{ b: string }[]>`select sum(pg_total_relation_size(c.oid))::text b from pg_class c where c.relname like 'analytics_events_%' and c.relkind = 'r'`;
    db.release();
    await mue.stop();
    const pass = Object.values(rollup).every((r) => (r.p99_ms ?? Infinity) < 500) && dauEqual;
    return {
      status: pass ? "pass" : "fail", pass_criterion: "rollup queries (events, DAU, adoption by release, through Mue's API) p99 < 500 ms, and DAU equal to the raw count(distinct) on every day; raw-event times recorded (the funnel reads raw events by design)",
      dau_equals_raw: { equal: dauEqual, days: dauRaw.length, api_days: dauApi.dau.length, ...(dauEqual ? {} : { api: dauApi.dau.slice(-3), raw: dauRaw.slice(-3) }) },
      events: N, actors: scale.b12cActors, days: DAYS, copy_s: round(copyS, 1), copy_events_per_s: round(N / copyS, 0), rollup_s: round(rollupS, 1), rollup_rows: rolled,
      rollup_total_equals_raw: Math.round(check!.rolled) === Number(check!.raw), raw_table_bytes: Number(size!.b),
      rollup_queries: rollup, wau_query: wauApi, dau_parts: dauParts, raw_queries: raw, funnel_result: funnel.steps,
      method: `COPY into one project's daily partitions (received_at spread evenly over ${DAYS} days), rollupAnalytics({since}) once over the whole range (an additive option; the leader recomputes the last two hours), then each query ${scale.queryReps}× after a warm-up`,
    };
  }

  async function b12(): Promise<Rec> {
    const parts: Rec = {};
    for (const [name, f] of [["a_hotrow", b12a], ["b_scale", b12b], ["c_rollups", b12c]] as const) {
      log(`B12 ${name}`);
      try {
        parts[name] = await f();
      } catch (e) {
        parts[name] = { status: "fail", reason: (e as Error).stack?.slice(0, 1200) ?? String(e) };
      }
    }
    // H-P2-2: does the gate's scrub saturate the gate before Mue saturates? Compare events per CPU-second.
    const b11 = shared.b11;
    const hot = parts["a_hotrow"] as Rec;
    const mueSat = b11 ? Math.max(...Object.values(b11["mue_events_per_cpu_s_e2e"] as Record<string, number>)) : null;
    const gateOn = b11 ? Number(b11["best_on"]) : null;
    const gateOff = b11 ? Number(b11["best_off"]) : null;
    const verdict = !b11 ? { status: "unjudged", reason: "B11 did not run in this invocation (its gate numbers feed the verdict)" }
      : {
        holds: gateOn! < mueSat!, gate_events_per_cpu_s_scrub_on: gateOn, gate_events_per_cpu_s_scrub_off: gateOff, scrub_share_of_gate_cpu: gateOff ? round(1 - gateOn! / gateOff, 2) : null,
        mue_events_per_cpu_s_saturated_b11_e2e: mueSat, mue_events_per_cpu_s_b12b: shared.b12b?.["mue_events_per_cpu_s"] ?? null, mue_events_per_cpu_s_hotrow_in_process: hot?.["ev_per_cpu_s"] ?? null,
        reading: "holds when one gate CPU-second carries fewer events (scrub on) than one Mue CPU-second (server + Postgres backends) at saturation: the gate would saturate first",
      };
    const statuses = Object.values(parts).map((x) => (x as Rec)["status"]);
    return { status: statuses.includes("fail") ? "fail" : statuses.every((x) => x === "pass") ? "pass" : "skip", ...parts, h_p2_2: verdict };
  }

  // ==== B13 flags ========================================================================================================

  const PARITY_FLAGS = [
    { key: "f0", rollout: 0 },
    { key: "f1", rollout: 1 },
    { key: "f33", rollout: 33, variants: [{ key: "control", rollout: 34 }, { key: "test", rollout: 33 }, { key: "alt", rollout: 33 }] },
    { key: "f50", rollout: 50 },
    { key: "f99", rollout: 99, variants: [{ key: "a", rollout: 20 }, { key: "b", rollout: 30 }, { key: "c", rollout: 50 }] },
    { key: "f100", rollout: 100 },
  ];

  /** Values of the parity flags for every id, from one source; mismatches against the reference counted per flag. */
  function compare(ref: Record<string, (boolean | string)[]>, got: Record<string, (boolean | string | null | undefined)[]>) {
    const per: Record<string, number> = {};
    const samples: string[] = [];
    for (const f of Object.keys(ref)) {
      let n = 0;
      ref[f]!.forEach((v, i) => {
        if (got[f]?.[i] !== v) {
          n++;
          if (samples.length < 5) samples.push(`${f}[${i}]: ref ${String(v)}, got ${String(got[f]?.[i])}`);
        }
      });
      per[f] = n;
    }
    return { mismatches: sum(Object.values(per)), per_flag: per, ...(samples.length ? { samples } : {}) };
  }

  async function b13(): Promise<Rec> {
    const mue = await k.startMue();
    await mue.apply(issuesChannelFiles("eng/bugs", "triage", "ch_telengbugs", "bench"));
    const p = await mue.project("b13", { channel: "eng/bugs" });
    const defs: FlagDef[] = PARITY_FLAGS.map((f) => validateFlag(f));
    for (const f of [...PARITY_FLAGS, { key: "prop", rollout: 100 }]) await mue.api("POST", "/v1/telemetry/projects/b13/flags", f);
    const secret = (await mue.api("POST", "/v1/telemetry/projects/b13/keys", { kind: "flags_secret" })).key.public_key as string;
    const gc = await mue.gateNew();
    const gate = await k.startGate(mue.url, gc);
    const dsn = `http://${p.key}@${gate.host}/${p.num}`;
    const ids = parityIds(scale.parityIds);
    const keys = defs.map((d) => d.key);
    // ---- hash parity: the reference is src/telemetry/flags.ts in this process; every other source is compared to it ----
    log(`B13 parity: ${ids.length} ids × ${keys.length} flags`);
    const ref: Record<string, (boolean | string)[]> = Object.fromEntries(keys.map((f) => [f, [] as (boolean | string)[]]));
    for (const id of ids) {
      const r = await evaluateAll(defs, { distinct_id: id });
      for (const f of keys) ref[f]!.push(r[f]!.value);
    }
    const sources: Rec = {};
    const timed = async (name: string, f: () => Promise<Record<string, (boolean | string | null | undefined)[]> | { status: string; reason: string }>) => {
      const t = performance.now();
      try {
        const got = await f();
        if ("status" in got && typeof got.status === "string" && !Array.isArray((got as Rec)[keys[0]!])) sources[name] = got;
        else sources[name] = { ...compare(ref, got as Record<string, (boolean | string | null)[]>), seconds: round((performance.now() - t) / 1000, 1) };
      } catch (e) {
        sources[name] = { status: "fail", reason: (e as Error).message.slice(0, 400) };
      }
    };
    const byId = (vals: Record<string, boolean | string | null | undefined>[]) => Object.fromEntries(keys.map((f) => [f, vals.map((v) => v[f])]));
    for (const name of ["posthog-node", "posthog-python"] as const) {
      await timed(name, async () => {
        const r = await posthogParity(name, { host: gate.url, key: p.key, flagsSecret: secret, ids, flags: keys, tmp: k.CACHE, timeoutMs: 1_800_000 });
        return r.status === "ok" ? r.values : { status: r.status, reason: r.reason };
      });
    }
    await timed("gate_flags_v2", async () => byId(await pool(ids, 32, async (id) => {
      const res = await fetch(flagsReq(gate.url, p.key, id));
      const j = (await res.json()) as { flags: Record<string, { enabled: boolean; variant: string | null }> };
      return Object.fromEntries(keys.map((f) => [f, v2Value(j.flags[f])]));
    })));
    await timed("mue_flags_eval", async () => byId(await pool(ids, 16, async (id) => {
      const j = await mue.api("POST", "/v1/telemetry/projects/b13/flags-eval", { distinct_id: id });
      return Object.fromEntries(keys.map((f) => [f, j.flags[f]?.value]));
    })));
    await timed("mue_telemetry_flags", async () => {
      // @mue/telemetry's `flags()` over `/flags?v=2` at the gate, one identified id after another (its `$identify` events are
      // swallowed by the transport: only the flags path is measured here).
      const workers = 16;
      const out: Record<string, boolean | string | null | undefined>[] = new Array(ids.length);
      await Promise.all(Array.from({ length: workers }, async (_, w) => {
        const a = mueAnalytics({ dsn, release: "b13@1", environment: "bench", flushAt: 1000, transport: (url, init) => (url.endsWith("/i/v1/analytics/events") ? Promise.resolve(new Response("{}")) : fetch(url, init)) });
        for (let i = w; i < ids.length; i += workers) {
          a.identify(ids[i]!);
          const f = await a.flags();
          out[i] = Object.fromEntries(keys.map((x) => [x, f[x] ?? false]));
        }
      }));
      return byId(out);
    });
    // ---- latency: at the gate (answered from its cached definitions) vs Mue-evaluated ----
    log("B13 latency");
    const pick = (i: number) => ids[(i * 7919) % ids.length]!;
    const lat: Rec = {};
    lat["gate_flags_v2"] = await k.load((i) => ({ url: `${gate.url}/flags/?v=2`, init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: p.key, distinct_id: pick(i) }) } }), 8, scale.latencySeconds);
    lat["mue_flags_eval"] = await k.load((i) => ({ url: `${mue.url}/v1/telemetry/projects/b13/flags-eval`, init: { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${mue.token}` }, body: JSON.stringify({ distinct_id: pick(i) }) } }), 8, scale.latencySeconds);
    const latency = Object.fromEntries(Object.entries(lat).map(([n, l]) => [n, { p50_ms: (l as LoadR).p50_ms, p99_ms: (l as LoadR).p99_ms, requests: (l as LoadR).requests, statuses: (l as LoadR).statuses }]));
    // ---- propagation of a `flags set` to a gate answer ----
    log("B13 propagation");
    const env = { MUE_GATE_UPSTREAM: mue.url, MUE_GATE_ID: gc.id, MUE_GATE_SECRET: gc.secret };
    const probeIds = ids.slice(0, 5);
    const gateSays = async (fetcher: (r: Request) => Promise<Response>, flag: string) => Promise.all(probeIds.map(async (id) => v2Value(((await (await fetcher(flagsReq("http://gate.bench", p.key, id))).json()) as { flags: Record<string, { enabled: boolean; variant: string | null }> }).flags[flag])));
    let propagation: Rec;
    if (full) {
      const childFetch = (r: Request) => fetch(new Request(gate.url + new URL(r.url).pathname + new URL(r.url).search, r));
      await waitFor("prop on at the gate", async () => (await gateSays(childFetch, "prop")).every((v) => v === true), 40_000, 500);
      await mue.api("POST", "/v1/telemetry/projects/b13/flags/prop", { rollout: 0 });
      const t0 = performance.now();
      await waitFor("prop off at the gate", async () => (await gateSays(childFetch, "prop")).every((v) => v === false), 60_000, 250).catch(() => null);
      const s = round((performance.now() - t0) / 1000, 1);
      propagation = { seconds: s, pass: s <= 35, method: "the Bun gate (gate-main.ts) polled every 250 ms after `flags set prop --rollout 0` answered; the gate's config cache is 30 s" };
    } else {
      const c = gateClock();
      const g = createGate(env, { now: c.now, warn: () => {} });
      const gf = (r: Request) => g.fetch(r);
      const before = await gateSays(gf, "prop");
      await mue.api("POST", "/v1/telemetry/projects/b13/flags/prop", { rollout: 0 });
      const cached = await gateSays(gf, "prop");
      c.advance(30_001);
      const t0 = performance.now();
      const after = await gateSays(gf, "prop");
      propagation = {
        clocked: true, before, within_ttl: cached, after_ttl: after, refetch_ms: round(performance.now() - t0, 1), seconds_at_most: 30, pass: after.every((v) => v === false),
        method: "smoke: an in-process gate with the injectable clock, advanced past the 30 s config cache; full scale measures the real Bun gate in real time",
      };
    }
    // ---- flags on error events and analytics events: coverage ----
    log("B13 flags on events");
    const coverage: Rec = {};
    const bc = await browserCheck({ mode: "flags", sdk: "sentry", dsn, release: "b13-sentry-flags@1", environment: "bench", message: "b13 sentry flags", flags: { "ui-a": true, "ui-b": false }, distinctId: "flag-user-1", tmp: k.CACHE });
    await fetch(reqEnvelope(gate.url, p.num, p.key, [{ type: "event", payload: errorEvent({ type: "StampError", user: ids[0]!, release: "b13-stamp@1" }) }]));
    for (const c of chunks(corpus.events.map((e) => phEventOf(e, { release: "b13-analytics@1" })), 10)) await fetch(reqV0(gate.url, "/batch/", p.key, c, "json"));
    const a = mueAnalytics({ dsn, release: "b13-armb@1", environment: "bench" });
    a.identify(ids[1]!);
    await a.flags();
    for (let i = 0; i < 5; i++) a.track("b13_after_flags", { i });
    await a.flush(10_000);
    const flagRows = async (table: "error_events" | "analytics_events", release: string) => {
      const [r] = table === "error_events"
        ? await mue.sql<{ n: string; f: string; sample: unknown }[]>`select count(*) n, count(*) filter (where flags is not null and flags <> '{}'::jsonb) f, (array_agg(flags))[1] sample from telemetry.error_events where project_id = ${p.id} and release = ${release}`
        : await mue.sql<{ n: string; f: string; sample: unknown }[]>`select count(*) n, count(*) filter (where flags is not null and flags <> '{}'::jsonb) f, (array_agg(flags))[1] sample from telemetry.analytics_events where project_id = ${p.id} and release = ${release} and event <> '$identify'`;
      return { events: Number(r!.n), with_flags: Number(r!.f), sample: r!.sample };
    };
    await waitFor("events with flags", async () => (await flagRows("analytics_events", "b13-armb@1")).events >= 5, 30_000).catch(() => null);
    coverage["sentry_browser_feature_flags_integration"] = bc.status === "ok" ? await waitFor("the sentry event", async () => {
      const r = await flagRows("error_events", "b13-sentry-flags@1");
      return r.events ? r : null;
    }, 20_000).catch(() => ({ events: 0, with_flags: 0 })) : { status: bc.status, reason: bc.reason };
    coverage["gate_stamped"] = await waitFor("the stamped event", async () => {
      const r = await flagRows("error_events", "b13-stamp@1");
      return r.events ? r : null;
    }, 20_000).catch(() => ({ events: 0, with_flags: 0 }));
    coverage["analytics_posthog_props"] = await flagRows("analytics_events", "b13-analytics@1");
    coverage["analytics_mue_telemetry_track"] = await flagRows("analytics_events", "b13-armb@1");
    // `$identify` (@mue/telemetry's identify) goes out before any flag is known, so it is left out of the analytics counts above.
    const coverageOk = Object.values(coverage).every((c) => Number((c as Rec)["events"]) > 0 && Number((c as Rec)["with_flags"]) === Number((c as Rec)["events"]))
      // posthog-js puts `$feature/*` / `$active_feature_flags` on its events; the corpus has them on every event.
      ;
    // ---- the canary guard: it proposes (Fable P2-10); a member confirms with `flags set --off` ----
    log("B13 canary guard");
    const G = full ? 20 : 10;
    const W = 5;
    await mue.api("POST", "/v1/telemetry/projects/b13/flags", { key: "canary", rollout: 50, guard: { issue_events: G, window_minutes: W } });
    const canaryDef = validateFlag({ key: "canary", rollout: 50 });
    const onIds: string[] = [];
    for (const id of ids) {
      if ((await evaluateAll([canaryDef], { distinct_id: id }))["canary"]!.value === true) onIds.push(id);
      if (onIds.length >= 50) break;
    }
    const rolloutNow = async () => Number(((await mue.api("GET", "/v1/telemetry/flags?project=b13")).flags as { key: string; rollout: number }[]).find((f) => f.key === "canary")!.rollout);
    const proposals = async () => Number((await mue.sql<{ n: string }[]>`select count(*) n from telemetry.error_issue_transitions t join telemetry.error_issues i on i.id = t.issue_id where i.project_id = ${p.id} and t.kind = 'guard'`)[0]!.n);
    const confirm = () => mue.api("POST", "/v1/telemetry/projects/b13/flags/canary", { enabled: false, reason: "B13: confirming the guard's proposal" });
    let killed: Rec;
    const errReq = (base: string, i: number) => reqEnvelope(base, p.num, p.key, [{ type: "event", payload: errorEvent({ type: "CanaryError", value: "checkout v2 broke", user: onIds[i % onIds.length]!, release: "b13-canary@1" }) }]);
    if (full) {
      const childFetch = (r: Request) => fetch(new Request(gate.url + new URL(r.url).pathname, r));
      await waitFor("canary at the gate", async () => (await Promise.all(onIds.slice(0, 3).map(async (id) => v2Value(((await (await fetch(flagsReq(gate.url, p.key, id))).json()) as any).flags["canary"])))).every((v) => v === true), 45_000, 500);
      const t0 = performance.now();
      let proposedAt: number | null = null;
      let sent = 0;
      while (performance.now() - t0 < (W + 2) * 60_000 && proposedAt === null) {
        await (await childFetch(errReq("http://gate.bench", sent++))).arrayBuffer();
        if (sent % 2 === 0 && (await proposals()) > 0) proposedAt = performance.now();
        await sleep(1000);
      }
      const rolloutKept = (await rolloutNow()) === 50;
      const gate0 = performance.now();
      if (proposedAt !== null) await confirm();
      const gateOff = proposedAt === null ? null : await waitFor("canary off at the gate", async () => (await Promise.all(onIds.slice(0, 5).map(async (id) => v2Value(((await (await fetch(flagsReq(gate.url, p.key, id))).json()) as any).flags["canary"])))).every((v) => v === false), 60_000, 250).then(() => (performance.now() - gate0) / 1000).catch(() => null);
      killed = { errors_sent: sent, proposed_after_s: proposedAt === null ? null : round((proposedAt - t0) / 1000, 1), rollout_kept: rolloutKept, gate_off_after_confirm_s: gateOff === null ? null : round(gateOff, 1), method: "real time: 1 error a second from flag-on users through the Bun gate (stamped there); the server's own leader (every minute) proposes; then the bench confirms with flags set --off and polls the gate every 250 ms" };
    } else {
      const c = gateClock();
      const g = createGate(env, { now: c.now, warn: () => {} });
      const t0 = performance.now();
      for (let i = 0; i < G + 2; i++) await (await g.fetch(errReq("http://gate.bench", i))).arrayBuffer();
      await g.flush();
      const fired = await evaluateGuards({ tsql: mue.sql } as unknown as Ctx);
      const proposed = (await proposals()) > 0;
      const rolloutKept = (await rolloutNow()) === 50;
      if (proposed) await confirm();
      c.advance(30_001);
      const after = await Promise.all(onIds.slice(0, 5).map(async (id) => v2Value(((await (await g.fetch(flagsReq("http://gate.bench", p.key, id))).json()) as any).flags["canary"])));
      killed = { errors_sent: G + 2, guard_fired: fired, proposed_after_s: proposed ? round((performance.now() - t0) / 1000, 1) : null, rollout_kept: rolloutKept, gate_off_after_confirm_s: after.every((v) => v === false) ? 30 : null, clocked: true, method: "smoke: errors through an in-process gate (stamped there), evaluateGuards called once (the leader's job), confirmed with flags set --off, the gate's clock advanced past its 30 s cache; full scale runs it all in real time" };
    }
    const guardRows = await mue.sql<{ issue_id: string; emitted: boolean }[]>`select t.issue_id, t.emitted_at is not null emitted from telemetry.error_issue_transitions t join telemetry.error_issues i on i.id = t.issue_id where i.project_id = ${p.id} and t.kind = 'guard'`;
    const issueId = guardRows[0]?.issue_id;
    let threads: string[] = [];
    let messages = 0;
    if (issueId) {
      await waitFor("the guard emitted", async () => (await mue.sql<{ n: string }[]>`select count(*) n from telemetry.error_issue_transitions where issue_id = ${issueId} and emitted_at is null`)[0]!.n === "0", 60_000, 500).catch(() => null);
      threads = await k.threadsFor(mue.sql, issueId);
      if (threads.length) messages = Number((await mue.sql<{ n: string }[]>`select count(*) n from messages where thread_id = any(${threads}) and body like '%Rollback proposed%' and body like '%mue flags set canary%'`)[0]!.n);
    }
    const history = (await mue.api("GET", "/v1/telemetry/projects/b13/flags/canary/history")) as Rec;
    const ks = {
      ...killed, guard_transitions: guardRows.length, threads_on_issue: threads.length, proposal_messages: messages, guard: { issue_events: G, window_minutes: W },
      history_actors: ((history["changes"] ?? history["history"] ?? []) as { actor: string }[]).map((h) => h.actor),
      pass: killed["proposed_after_s"] !== null && Number(killed["proposed_after_s"]) <= (W + 1) * 60 && killed["rollout_kept"] === true && guardRows.length === 1 && (messages === 1 || threads.length === 1)
        && killed["gate_off_after_confirm_s"] !== null && Number(killed["gate_off_after_confirm_s"]) <= 35,
    };
    await gate.stop();
    await mue.stop();
    const parityOk = Object.values(sources).every((x) => (x as Rec)["mismatches"] === 0);
    const ranAll = Object.values(sources).every((x) => (x as Rec)["mismatches"] !== undefined);
    const pass = parityOk && ranAll && propagation["pass"] === true && ks.pass && coverageOk;
    return {
      status: pass ? "pass" : parityOk && !ranAll ? "skip" : "fail",
      pass_criterion: "0 hash mismatches across every source; propagation ≤ 35 s; flags on every error/analytics event that should carry them; canary guard: a proposal within window + 1 min with the rollout unchanged, one guard transition, one message or thread naming the command; after the confirm, the gate off within 35 s",
      parity: { ids: ids.length, flags: keys, reference: "src/telemetry/flags.ts evaluateAll in this process", sources },
      latency, propagation, flags_on_events: coverage, canary_guard: ks,
    };
  }
  // ==== B14 metrics + alerts ===============================================================================================

  /** Metric issues of a project: fingerprint, status, and the threads that carry them. */
  async function metricIssues(mue: MueH, projectId: string) {
    const rows = await mue.sql<{ id: string; fingerprint_hash: string; status: string }[]>`
      select id, fingerprint_hash, status from telemetry.error_issues where project_id = ${projectId} and kind = 'metric' order by fingerprint_hash`;
    return Promise.all(rows.map(async (r) => {
      const threads = await k.threadsFor(mue.sql, r.id);
      const messages = threads.length ? Number((await mue.sql<{ n: string }[]>`select count(*) n from messages where thread_id = any(${threads})`)[0]!.n) : 0;
      return { fingerprint: r.fingerprint_hash, status: r.status, threads: threads.length, messages };
    }));
  }
  const unemitted = async (mue: MueH) => Number((await mue.sql<{ n: string }[]>`select count(*) n from telemetry.error_issue_transitions where emitted_at is null`)[0]!.n);
  const EXPECTED_ALERTS = ["metric:route_errors:GET /v1/bench/flaky", "metric:route_latency:GET /v1/bench/slow"];

  /**
   * B14's two paths, one timeline: Mue itself (an in-process Hono app with Mue's own `selfMetrics` middleware and the
   * bench-only slow/5xx routes after it, writing to the throwaway Mue's `tp_mue`, exactly as the server's own middleware
   * does) and a client app (the same routes wrapped by `@mue/telemetry`'s `metrics()`, posting `/v1/m` through the Bun
   * gate). Release v1 steady → v2 (slow route 3×, flaky route 5 % 5xx) → v3 fixed.
   */
  async function b14(): Promise<Rec> {
    const mue = await k.startMue({ MUE_RELEASE: "b14-server@1" }, { preload: ["pg_stat_statements"] });
    const ctx = { tsql: mue.sql, sql: mue.sql, snapshots: new Map() } as unknown as Ctx;
    await mue.sql`create extension if not exists pg_stat_statements`.catch(() => {});
    await mue.apply({ ...issuesChannelFiles("eng/bugs", "triage", "ch_telengbugs", "bench"), "telemetry/mue.yaml": "issues_channel: eng/bugs\n" });
    const client = await mue.project("b14client", { channel: "eng/bugs" });
    const gate = await k.startGate(mue.url, await mue.gateNew());
    const dsn = `http://${client.key}@${gate.host}/${client.num}`;
    const clock = hourDayClock(mue.sql);
    const T0 = Date.now();

    // ---- the self path: Mue's own middleware, the release swapped per phase ----
    const faults = { slowMs: 20, okMs: 5, failEvery: 0 };
    const inj = routeInjector(faults);
    let selfM = selfMetrics(ctx, { release: "b14@1", timer: full });
    const app = new Hono();
    app.use((c, next) => selfM.middleware(c, next));
    inj.hono(app);
    // ---- the client path: the same routes wrapped by @mue/telemetry metrics() (real clock at full scale) ----
    const cinj = routeInjector({ ...faults });
    let t = Math.floor(Date.now() / 60_000) * 60_000 - 35 * 60_000;
    const fake = { setInterval: () => 0, clearInterval: () => {} };
    const newClient = (release: string) => mueMetrics({ dsn, release, environment: "bench", ...(full ? {} : { now: () => t, lagInterval: 0, timers: fake }) });
    let cm = newClient("b14@1");
    let wrapped = cm.wrap((r: Request) => cinj.handler(r));

    /** `n` requests on each route through both paths, 16 at a time (or for `seconds` at `rps` per route, full scale). */
    const drive = async (o: { n?: number; seconds?: number; rps?: number }) => {
      const one = async (p: string) => {
        await (await app.fetch(new Request(`http://mue.bench${p}`))).arrayBuffer();
        if (full) await (await wrapped(new Request(`http://client.bench${p}`))).arrayBuffer();
      };
      if (o.n !== undefined) {
        await pool(Array.from({ length: o.n * 2 }, (_, i) => inj.paths[i % 2]!), 16, one);
        return;
      }
      const end = performance.now() + o.seconds! * 1000;
      const gap = 1000 / o.rps!;
      const inflight = new Set<Promise<void>>();
      for (let i = 0; performance.now() < end; i++) {
        for (const p of inj.paths) {
          const x: Promise<void> = one(p).catch(() => {}).finally(() => void inflight.delete(x));
          inflight.add(x);
        }
        await sleep(gap);
      }
      await Promise.all(inflight);
    };
    /** Client minutes by hand at smoke scale (scenario 16's injected clock): `minutes` of 150 requests per route. */
    const clientMinutes = (minutes: number, slowMs: number, failEvery: number) => {
      for (let m = 0; m < minutes; m++) {
        for (let i = 0; i < 150; i++) {
          cm.record("GET /v1/bench/slow", slowMs + (i % 5));
          cm.record("GET /v1/bench/flaky", 5 + (i % 3), failEvery > 0 && i % failEvery === 0);
        }
        t += 60_000;
      }
    };
    const setRelease = async (release: string, f: Partial<RouteFaults>) => {
      await selfM.flush();
      selfM.stop();
      selfM = selfMetrics(ctx, { release, timer: full });
      await cm.stop();
      cm = newClient(release);
      wrapped = cm.wrap((r: Request) => cinj.handler(r));
      inj.set(f);
      cinj.set(f);
    };
    const settle = async () => {
      await gate.stop().catch(() => {});
    };
    const phases: Rec = {};
    const snapshot = async (name: string) => {
      await waitFor("the emitter", async () => (await unemitted(mue)) === 0, 60_000, 500).catch(() => null);
      phases[name] = { at_s: round((Date.now() - T0) / 1000, 0), self: await metricIssues(mue, MUE_PROJECT), client: await metricIssues(mue, client.id) };
    };

    if (full) {
      // Real time: the server's own leader evaluates every minute; selfMetrics and metrics() flush every 60 s.
      const RPS = 5;
      log("B14 v1 steady (8 min)");
      await drive({ seconds: 8 * 60, rps: RPS });
      await snapshot("v1");
      log("B14 v2: slow route 3×, flaky route 5 % 5xx (7 min)");
      await setRelease("b14@2", { slowMs: 60, failEvery: 20 });
      await drive({ seconds: 7 * 60, rps: RPS });
      await snapshot("v2");
      log("B14 v3 fixed: until both resolve quietly (≤ 26 min)");
      await setRelease("b14@3", { slowMs: 20, failEvery: 0 });
      const v3End = performance.now() + 26 * 60_000;
      const resolved = async () => {
        const all = [...(await metricIssues(mue, MUE_PROJECT)), ...(await metricIssues(mue, client.id))];
        return all.length > 0 && all.every((i) => i.status === "resolved");
      };
      while (performance.now() < v3End && !(await resolved())) await drive({ seconds: 60, rps: RPS });
      await snapshot("v3");
    } else {
      // Smoke: real requests through the self middleware, minutes aged in SQL (the hour/day clock); the client's minutes
      // come from an injected clock (scenario 16). evaluateAlerts is the leader's job, called here; the server's own
      // leader may also run it in between, which only moves the same transitions earlier.
      log("B14 smoke v1");
      await drive({ n: 150 });
      clientMinutes(30, 10, 0);
      await selfM.flush();
      await cm.flush();
      await clock.ageMetrics(MUE_PROJECT, 30, "b14@1");
      await drive({ n: 150 });
      await selfM.flush();
      await clock.ageMetrics(MUE_PROJECT, 2, "b14@1");
      await gateFlushWait();
      await evaluateAlerts(ctx);
      await snapshot("v1");
      await clock.ageMetrics(MUE_PROJECT, 10, "b14@1");
      log("B14 smoke v2");
      await setRelease("b14@2", { slowMs: 60, failEvery: 20 });
      await drive({ n: 200 });
      clientMinutes(5, 40, 20);
      await selfM.flush();
      await cm.flush();
      await clock.ageMetrics(MUE_PROJECT, 1, "b14@2");
      await gateFlushWait();
      await evaluateAlerts(ctx);
      await snapshot("v2");
      log("B14 smoke v3");
      await setRelease("b14@3", { slowMs: 20, failEvery: 0 });
      for (const id of [MUE_PROJECT, client.id]) {
        await clock.ageMetrics(id, 20);
        await clock.ageMetricIssues(id, 20);
      }
      await drive({ n: 150 });
      t = Math.floor(Date.now() / 60_000) * 60_000 - 3 * 60_000;
      clientMinutes(3, 10, 0);
      await selfM.flush();
      await cm.flush();
      await clock.ageMetrics(MUE_PROJECT, 1, "b14@3");
      await gateFlushWait();
      await evaluateAlerts(ctx);
      await snapshot("v3");
    }
    async function gateFlushWait() {
      // the Bun gate posts to Mue on its own short timer; wait until the client's rows stop changing
      let last = "";
      await waitFor("client rows", async () => {
        const [r] = await mue.sql<{ n: string; s: string }[]>`select count(*)::text n, coalesce(sum(count), 0)::text s from telemetry.metrics_minute where project_id = ${client.id}`;
        const now = `${r!.n}/${r!.s}`;
        const same = now === last && r!.n !== "0";
        last = now;
        return same;
      }, 30_000, 1000).catch(() => null);
    }
    selfM.stop();
    await cm.stop().catch(() => {});
    await settle();

    // ---- vitals rows every 60 s (the server's own process), and statement digests (the leader's) ----
    const [vit] = await mue.sql<{ minutes: string; first: Date | null; last: Date | null; names: string[] | null }[]>`
      select count(distinct minute)::text minutes, min(minute) first, max(minute) last, array_agg(distinct name) names
      from telemetry.metrics_minute where project_id = ${MUE_PROJECT} and kind = 'vital' and release = 'b14-server@1'`;
    const spanMin = vit!.first && vit!.last ? Math.round((vit!.last.getTime() - vit!.first.getTime()) / 60_000) + 1 : 0;
    const vitals = full
      ? { minutes_with_vitals: Number(vit!.minutes), span_minutes: spanMin, names: vit!.names, pass: Number(vit!.minutes) >= spanMin - 1 && spanMin >= 10, method: "the throwaway server's own selfMetrics (release b14-server@1): one vital row set per minute it ran" }
      : { minutes_with_vitals: Number(vit!.minutes), names: vit!.names, pass: true, method: "smoke: recorded only (the server's 60 s timer may not have fired yet); full scale checks one per minute" };
    const ext = (await mue.sql`select 1 from pg_extension where extname = 'pg_stat_statements'`).length > 0;
    const [dig] = await mue.sql<{ rows: string; statements: string }[]>`
      select (select count(*) from telemetry.metrics_minute where project_id = ${MUE_PROJECT} and kind = 'db')::text rows, (select count(*) from telemetry.db_statements)::text statements`;
    const digests = ext
      ? { status: Number(dig!.rows) > 0 && Number(dig!.statements) > 0 ? "pass" : full ? "fail" : "recorded", db_rows: Number(dig!.rows), statements: Number(dig!.statements), method: "the bench's Postgres preloads pg_stat_statements (initdb before start, shared_preload_libraries); the server's leader writes deltas each minute" }
      : { status: "skip", reason: "pg_stat_statements could not be created in the bench's Postgres" };
    await mue.stop();

    // ---- the middleware's overhead: Mue route p99 with MUE_METRICS on vs off, alternating rounds ----
    log("B14 middleware overhead");
    const on = await k.startMue();
    const off = await k.startMue({ MUE_METRICS: "0" });
    const me = (m: MueH) => (_: number) => ({ url: `${m.url}/v1/me`, init: { headers: { authorization: `Bearer ${m.token}` } } as RequestInit });
    const rounds: { on: number[]; off: number[] } = { on: [], off: [] };
    for (let r = 0; r < 3; r++) {
      for (const [name, m] of [["on", on], ["off", off]] as const) rounds[name].push((await k.load(me(m), 8, scale.latencySeconds)).p99_ms ?? NaN);
    }
    await on.stop();
    await off.stop();
    const med = (xs: number[]) => quantile(xs, 0.5) ?? NaN;
    const overhead = { p99_on_ms: rounds.on, p99_off_ms: rounds.off, median_on_ms: med(rounds.on), median_off_ms: med(rounds.off) } as Rec & { median_on_ms: number; median_off_ms: number };
    const d = overhead.median_on_ms - overhead.median_off_ms;
    Object.assign(overhead, { delta_ms: round(d, 3), delta_pct: round((d / overhead.median_off_ms) * 100, 1), pass: d < 0.5 || d / overhead.median_off_ms < 0.05, method: `GET /v1/me, 8 connections, ${scale.latencySeconds} s a round, 3 rounds alternating two throwaway servers (MUE_METRICS default vs 0); median of the rounds' p99` });

    // ---- verdicts ----
    const judgePath = (key: "self" | "client") => {
      const at = (p: string) => ((phases[p] as Rec)?.[key] ?? []) as { fingerprint: string; status: string; threads: number; messages: number }[];
      const v1 = at("v1");
      const v2 = at("v2");
      const v3 = at("v3");
      const fps = v2.map((i) => i.fingerprint).sort();
      const msgs = (xs: typeof v2) => Object.fromEntries(xs.map((i) => [i.fingerprint, i.messages]));
      const m2 = msgs(v2);
      return {
        none_in_v1: v1.length === 0,
        exactly_two_in_v2: v2.length === 2 && JSON.stringify(fps) === JSON.stringify(EXPECTED_ALERTS),
        two_threads: v2.length === 2 && v2.every((i) => i.threads === 1),
        resolved_after_v3: v3.length === 2 && v3.every((i) => i.status === "resolved"),
        no_new_thread_or_message: v3.every((i) => i.threads === 1 && i.messages === m2[i.fingerprint]),
      };
    };
    const self = judgePath("self");
    const clientJ = judgePath("client");
    const pass = Object.values(self).every(Boolean) && Object.values(clientJ).every(Boolean) && vitals.pass && overhead["pass"] === true && digests.status !== "fail";
    return {
      status: pass ? "pass" : "fail",
      pass_criterion: "per path (Mue itself, a client app via /v1/m): no metric issue in v1, exactly 2 (route latency on the slowed route, route errors on the flaky one) with one thread each in v2, both resolved after v3 with no new thread or message; vitals each minute (full); statement digests present (else a recorded skip); middleware p99 overhead < 5 % or < 0.5 ms",
      expected: EXPECTED_ALERTS, self: self, client: clientJ, phases, vitals, statement_digests: digests, middleware_overhead: overhead,
      method: full
        ? "real time: v1 8 min, v2 7 min, v3 until both resolve (≤ 26 min) at 5 requests/s per route per path; the server's own leader judges every minute"
        : "smoke: self requests are real (the middleware measures them), their minutes aged in SQL; client minutes from metrics()'s injected clock (scenario 16's method); evaluateAlerts called once per phase",
    };
  }

  // ==== B15 feedback (S6) ==================================================================================================

  async function b15(): Promise<Rec> {
    const mue = await k.startMue();
    await mue.apply(issuesChannelFiles("eng/bugs", "triage", "ch_telengbugs", "bench"));
    const p = await mue.project("b15", { channel: "eng/bugs" });
    const gate = await k.startGate(mue.url, await mue.gateNew());
    const dsn = `http://${p.key}@${gate.host}/${p.num}`;
    const sec = secretsOf();
    const s = (i: number) => sec[i % sec.length]!.value;
    // Seeded secrets in every field; the email is itself an address (the default rules filter it).
    const fb = (tag: string) => ({ message: `the save button failed for me, token ${s(0)} (${tag})`, name: `Ann ${s(1)}`, email: "ann.reporter@example.com", url: `https://app.example/checkout?api_key=${s(2)}`, tags: { plan: "pro", note: s(3) } });
    const sources: Rec = {};
    const dom: Rec = {};
    // @mue/telemetry and @sentry/browser in Chromium: S6's zero-DOM check rides the same page.
    for (const sdk of ["mue", "sentry"] as const) {
      const r = await browserCheck({ mode: "feedback", sdk, dsn, release: `b15-${sdk}-browser@1`, environment: "bench", message: `b15 ${sdk} browser`, feedback: fb(`${sdk}-browser`), tmp: k.CACHE });
      sources[`${sdk}-browser`] = r.status === "ok" ? { eventId: r.out["eventId"], feedbackId: r.out["feedbackId"] } : r;
      if (r.status === "ok") dom[`${sdk}-browser`] = { mutations: r.out["mutations"], mutation_summary: r.out["mutation_summary"], styles_added: Number(r.out["styles_after"]) - Number(r.out["styles_before"]), stylesheets_added: Number(r.out["stylesheets_after"]) - Number(r.out["stylesheets_before"]) };
    }
    // @mue/telemetry in Bun.
    {
      const c = mueInit({ dsn, release: "b15-mue-bun@1", environment: "bench", autoCapture: false });
      const eventId = c.captureException(new Error("b15 mue bun"));
      const feedbackId = c.captureFeedback({ eventId, ...fb("mue-bun") });
      await c.flush(10_000);
      sources["mue-bun"] = { eventId, feedbackId };
    }
    // A legacy `user_report` for a stored event (its own envelope after the event's).
    {
      const ev = errorEvent({ type: "UserReportError", release: "b15-user-report@1" });
      await fetch(reqEnvelope(gate.url, p.num, p.key, [{ type: "event", payload: ev }]));
      const f = fb("user-report");
      await fetch(reqEnvelope(gate.url, p.num, p.key, [{ type: "user_report", payload: { event_id: ev.event_id, name: f.name, email: f.email, comments: f.message } }]));
      sources["user_report"] = { eventId: ev.event_id };
    }
    await gate.stop();
    const want = Object.values(sources).filter((x) => isObj(x) && typeof x["eventId"] === "string").length;
    await waitFor("the feedback rows", async () => Number((await mue.sql<{ n: string }[]>`select count(*) n from telemetry.feedback where project_id = ${p.id}`)[0]!.n) >= want, 30_000, 500).catch(() => null);
    await linkFeedback({ tsql: mue.sql } as unknown as Ctx);
    const rows = await mue.sql<{ event_id: string | null; issue_id: string | null; ev_issue: string | null; row: unknown }[]>`
      select f.event_id, f.issue_id, (select e.issue_id from telemetry.error_events e where e.project_id = f.project_id and e.event_id = f.event_id limit 1) ev_issue, to_jsonb(f.*) row
      from telemetry.feedback f where f.project_id = ${p.id}`;
    const linked: Rec = {};
    for (const [name, x] of Object.entries(sources)) {
      if (!isObj(x) || typeof x["eventId"] !== "string") continue;
      const r = rows.find((y) => y.event_id?.replace(/-/g, "") === String(x["eventId"]).replace(/-/g, ""));
      linked[name] = { stored: !!r, linked: !!r?.issue_id && r.issue_id === r.ev_issue };
    }
    const listed = JSON.stringify(await mue.api("GET", "/v1/telemetry/feedback?project=b15"));
    const shown = await Promise.all([...new Set(rows.map((r) => r.issue_id).filter(Boolean))].map((id) => mue.api("GET", `/v1/telemetry/issues/${id}`)));
    const texts = { db: JSON.stringify(rows.map((r) => r.row)), api_feedback: listed, api_issue_show: JSON.stringify(shown) };
    const leaks = Object.fromEntries(Object.entries(texts).map(([k2, t]) => [k2, [...sec.filter((x) => t.includes(x.value)).map((x) => x.id), ...(t.includes("ann.reporter@example.com") ? ["email"] : [])]]));
    await mue.stop();
    const domOk = ["mue-browser", "sentry-browser"].every((n) => isObj(dom[n]) && (dom[n] as Rec)["mutations"] === 0 && (dom[n] as Rec)["styles_added"] === 0 && (dom[n] as Rec)["stylesheets_added"] === 0);
    const linkOk = Object.keys(linked).length === 4 && Object.values(linked).every((l) => (l as Rec)["stored"] && (l as Rec)["linked"]);
    const leakOk = Object.values(leaks).every((l) => l.length === 0);
    const chromiumSkipped = Object.values(sources).some((x) => isObj(x) && x["status"] === "skip");
    return {
      status: linkOk && leakOk && domOk ? "pass" : chromiumSkipped && leakOk ? "skip" : "fail",
      pass_criterion: "feedback from @mue/telemetry (Chromium, Bun), @sentry/browser's captureFeedback and a legacy user_report each stored and linked to its event's issue; 0 seeded secrets (and no raw email) in the database or the API; 0 DOM mutations and 0 styles added by either SDK in Chromium",
      sources, linked, leaks, dom, method: "the Bun gate into a throwaway Mue; linkFeedback (the leader's minute job) called once; MutationObserver on the whole document from DOMContentLoaded through init + capture + feedback + flush (+300 ms)",
    };
  }

  // ==== B16 PostHog dual-forward ===========================================================================================

  async function b16(): Promise<Rec> {
    const mue = await k.startMue();
    const gc = await mue.gateNew();
    const pa = await mue.project("b16");
    const pca = await mue.project("b16ca", { policy: "residency: ca\n" });
    const sink = posthogSinkMock();
    const served = sink.serve();
    k.atExit(served.stop);
    const sec = secretsOf();
    const leaksIn = (t: string) => sec.filter((x) => t.includes(x.value)).map((x) => x.id);
    const env = { MUE_GATE_UPSTREAM: mue.url, MUE_GATE_ID: gc.id, MUE_GATE_SECRET: gc.secret };
    const B = "http://gate.bench";
    const sendA = (g: ReturnType<typeof createGate>, key: string) => g.fetch(reqV0(B, "/batch/", key, corpus.events.slice(0, 10).map((e) => phEventOf(e, { release: "b16@1", environment: "bench" })), "json"));
    const sendA1 = (g: ReturnType<typeof createGate>, key: string) => g.fetch(reqV1(B, key, corpus.events.slice(10, 20).map((e) => phEventOf(e, { release: "b16@1", environment: "bench" }))));
    const sendB = (g: ReturnType<typeof createGate>, key: string) => g.fetch(reqV1(B, key, corpus.events.slice(20, 30).map((e) => mueEventOf(e, { release: "b16@1", environment: "bench" }))));
    // Off: no MUE_GATE_FORWARD.
    const off = createGate(env, { warn: () => {} });
    for (const f of [sendA, sendA1, sendB]) await (await f(off, pa.key)).arrayBuffer();
    await off.flush();
    await sleep(300);
    const offRequests = sink.requests.length;
    // On: PostHog forward for both projects (ca must still never go out).
    const forwarded: { bytes: Uint8Array; target: string }[] = [];
    const fwd = JSON.stringify({ b16: { posthog: { host: served.url, key: "phc_b16sinkkey" } }, b16ca: { posthog: { host: served.url, key: "phc_b16sinkkey" } } });
    const on = createGate({ ...env, MUE_GATE_FORWARD: fwd }, { onForward: (bytes, target) => void forwarded.push({ bytes, target }), warn: () => {} });
    for (const f of [sendA, sendA1, sendB]) await (await f(on, pa.key)).arrayBuffer();
    for (const f of [sendA, sendB]) await (await f(on, pca.key)).arrayBuffer();
    await on.flush();
    await waitFor("the sink", async () => sink.requests.length >= offRequests + 3, 10_000, 100).catch(() => null);
    await sleep(300);
    const got = sink.requests.slice(offRequests);
    const byteForByte = got.length === forwarded.length && got.every((r, i) => Buffer.compare(Buffer.from(r.bytes), Buffer.from(forwarded[i]!.bytes)) === 0);
    const texts = got.map((r) => dec.decode(r.bytes));
    const bodies = texts.map((t) => {
      try {
        return JSON.parse(t) as Rec;
      } catch {
        return null;
      }
    });
    const mueAt = bodies.findIndex((b) => b && Array.isArray(b["batch"]) && (b["batch"] as Rec[]).some((e) => isObj(e["properties"]) && (e["properties"] as Rec)["$lib"] === "mue-telemetry"));
    const caBlocked = Number((await mue.sql<{ n: string }[]>`select coalesce(sum(count), 0)::text n from telemetry.ingest_drops where project_id = ${pca.id} and reason = 'forward_blocked'`)[0]!.n);
    // Arm A's forwarded bodies equal what the gate stored after scrubbing (same events, same scrubbed properties)?
    const checks = {
      off_without_env: offRequests === 0,
      on_three_requests: got.length === 3,
      byte_for_byte_with_on_forward: byteForByte,
      arm_a_paths_kept: got.slice(0, 2).map((r) => r.path.split("?")[0]).join(",") === "/batch/,/i/v1/analytics/events",
      mue_telemetry_on_v1: mueAt >= 0 && got[mueAt]!.path.split("?")[0] === "/i/v1/analytics/events",
      zero_seeded_secrets: texts.every((t) => leaksIn(t).length === 0),
      residency_ca_never_forwarded: texts.every((t) => !t.includes(pca.key)) && forwarded.length === 3,
      forward_blocked_counted: caBlocked >= 2,
      flags_never_forwarded: got.every((r) => !r.path.startsWith("/flags")),
    };
    served.stop();
    await mue.stop();
    return {
      status: Object.values(checks).every(Boolean) ? "pass" : "fail",
      pass_criterion: "off by default; forwarded byte for byte (the gate's scrubbed body, `onForward`) on the path it came in on, @mue/telemetry's capture v1 like posthog-node's; 0 seeded secrets at the sink; never for residency ca (forward_blocked counted)",
      checks, forwarded: got.map((r) => ({ path: r.path, bytes: r.bytes.byteLength })), forward_blocked: caBlocked, leaks: texts.map(leaksIn),
      method: "in-process gates (onForward is test-only) into a throwaway Mue; the PostHog sink mode of test/sentry-sink-mock.ts served on a port",
    };
  }

  // ==== B17 languages and bytes for P2's A/B ===============================================================================

  async function b17(): Promise<Rec> {
    const mue = await k.startMue();
    const p = await mue.project("b17");
    await mue.api("POST", "/v1/telemetry/projects/b17/flags", { key: "b17-on", rollout: 100 });
    const gate = await k.startGate(mue.url, await mue.gateNew());
    const dsn = `http://${p.key}@${gate.host}/${p.num}`;
    const drivers: Rec = {};
    const landed = async (release: string) => {
      const [r] = await mue.sql<{ n: string; env: string | null }[]>`select count(*)::text n, max(environment) env from telemetry.analytics_events where project_id = ${p.id} and release = ${release}`;
      return { events: Number(r!.n), environment: r!.env };
    };
    for (const name of POSTHOG_DRIVERS) {
      const release = `b17-${name}@1`;
      const r = await runPosthogDriver(name, { host: gate.url, key: p.key, release, environment: "bench", distinctId: `b17-${name}`, event: "b17_driver", flag: "b17-on", tmp: k.CACHE });
      drivers[name] = r.status === "ok" ? { arm: "A", sdk: r.out["sdk"], version: r.out["version"], flag: r.out["flag"], ms: round(r.ms, 0) } : { arm: "A", ...r };
    }
    {
      const a = mueAnalytics({ dsn, release: "b17-mue-telemetry@1", environment: "bench" });
      a.identify("b17-mue");
      const flag = await a.flag("b17-on");
      a.track("b17_driver", { via: "bun" });
      await a.flush(10_000);
      drivers["mue-telemetry"] = { arm: "A", sdk: "@mue/telemetry", flag };
    }
    await waitFor("driver events", async () => {
      for (const name of [...POSTHOG_DRIVERS, "mue-telemetry"]) {
        const d = drivers[name] as Rec;
        if (d["status"] === "skip" || d["status"] === "fail") continue;
        if ((await landed(`b17-${name}@1`)).events === 0) return false;
      }
      return true;
    }, 30_000, 500).catch(() => null);
    for (const name of [...POSTHOG_DRIVERS, "mue-telemetry"]) {
      const d = drivers[name] as Rec;
      if (d["status"] === "skip" || d["status"] === "fail") continue;
      const l = await landed(`b17-${name}@1`);
      Object.assign(d, { landed: l, pass: l.events > 0 && l.environment === "bench" && d["flag"] === true });
    }
    await gate.stop();
    await mue.stop();

    // ---- bytes: min + gzip, tree-shaken, for the browser ----
    log("B17 bytes");
    const dir = join(k.RUN, "b17-bytes");
    mkdirSync(dir, { recursive: true });
    const SDK = join(APP, "src/sdk");
    const ph = JSON.stringify(Bun.resolveSync("posthog-js", APP));
    const sentry = JSON.stringify(Bun.resolveSync("@sentry/browser", APP));
    const D = "https://0123456789abcdef0123456789abcdef@gate.example.com/1";
    const entries: Record<string, string> = {
      "posthog-js": `import posthog from ${ph};\nposthog.init("phc_x", { api_host: "https://gate.example.com" });\nposthog.capture("x");\nconsole.log(posthog.isFeatureEnabled("f"));\n`,
      "sentry-browser+posthog-js": `import posthog from ${ph};\nimport { init, captureException, captureFeedback } from ${sentry};\ninit({ dsn: "${D}" });\ncaptureException(new Error("x"));\ncaptureFeedback({ message: "m" });\nposthog.init("phc_x", { api_host: "https://gate.example.com" });\nposthog.capture("x");\nconsole.log(posthog.isFeatureEnabled("f"));\n`,
      "mue-telemetry-errors": `import { init } from ${JSON.stringify(join(SDK, "telemetry.ts"))};\ninit({ dsn: "${D}" }).captureException(new Error("x"));\n`,
      "mue-telemetry-errors+analytics+flags+feedback": `import { init, analytics } from ${JSON.stringify(join(SDK, "telemetry.ts"))};\nconst c = init({ dsn: "${D}" });\nconst id = c.captureException(new Error("x"));\nc.captureFeedback({ eventId: id, message: "m" });\nconst a = analytics({ dsn: "${D}" });\na.track("x");\nvoid a.flag("f").then(console.log);\n`,
    };
    const bytes: Record<string, { minified: number; gzip: number }> = {};
    for (const [name, code] of Object.entries(entries)) {
      const entry = join(dir, `${name.replace(/[^a-z0-9-]/gi, "_")}.ts`);
      writeFileSync(entry, code);
      const r = await Bun.build({ entrypoints: [entry], outdir: join(dir, "out", name.replace(/[^a-z0-9-]/gi, "_")), target: "browser", format: "esm", minify: true });
      if (!r.success) {
        bytes[name] = { minified: -1, gzip: -1 };
        continue;
      }
      const b = new Uint8Array(await r.outputs[0]!.arrayBuffer());
      bytes[name] = { minified: b.byteLength, gzip: Bun.gzipSync(b, { level: 9 }).byteLength };
    }
    // The Mue web bundle: P1's head (7dfc1a96) vs this worktree, both built under $TMPDIR (never dist/web here).
    let web: Rec;
    const base = join(k.RUN, "web-p1");
    mkdirSync(base, { recursive: true });
    const arc = Bun.spawnSync(["sh", "-c", `git archive 7dfc1a9617e4cd791c81da06c20228517a1ba26b . | tar -x -C ${JSON.stringify(base)}`], { cwd: APP, stderr: "pipe" });
    if (arc.exitCode !== 0) web = { status: "skip", reason: `git archive 7dfc1a96: ${arc.stderr.toString().slice(0, 200)}` };
    else {
      Bun.spawnSync(["ln", "-s", join(APP, "node_modules"), join(base, "node_modules")]);
      const before = await k.viteBuild(base, join(k.RUN, "web-p1-out"));
      const after = await k.viteBuild(APP, join(k.RUN, "web-p2-out"));
      if (before.ok && after.ok) {
        const b = k.webBytes(join(k.RUN, "web-p1-out"));
        const a = k.webBytes(join(k.RUN, "web-p2-out"));
        web = { p1: b, p2: a, delta: { js: a.js - b.js, js_gzip: a.js_gzip - b.js_gzip, css: a.css - b.css, css_gzip: a.css_gzip - b.css_gzip }, note: "all chunks (the P2 pages are lazy-loaded; first-load JS is the smaller part of the delta)" };
      } else web = { status: "skip", reason: [before, after].map((x) => (x.ok ? "" : x.reason)).join(" ").trim() };
    }
    const ran = Object.entries(drivers).filter(([, d]) => (d as Rec)["status"] !== "skip");
    const pass = ran.length > 0 && ran.every(([, d]) => (d as Rec)["pass"] === true);
    const g = (n: string) => bytes[n]?.gzip ?? 0;
    return {
      status: pass ? "pass" : "fail",
      pass_criterion: "per driver that runs: an event lands with its release and environment, and the remote flag answer (100 % flag) is true; a driver whose toolchain or artifact is missing is a recorded skip",
      drivers, skipped: Object.fromEntries(Object.entries(drivers).filter(([, d]) => (d as Rec)["status"] === "skip").map(([n, d]) => [n, (d as Rec)["reason"]])),
      bytes, web,
      comparison_gzip: {
        arm_a_sentry_browser_plus_posthog_js: g("sentry-browser+posthog-js"), mue_telemetry_all: g("mue-telemetry-errors+analytics+flags+feedback"),
        analytics_flags_feedback_cost_in_mue_telemetry: g("mue-telemetry-errors+analytics+flags+feedback") - g("mue-telemetry-errors"),
      },
      method: "drivers through the Bun gate into a throwaway Mue (posthog-js in Chromium, posthog-node in process, posthog-python via uv, posthog's JVM core via java); bytes: Bun.build --minify for the browser, gzip -9",
    };
  }

  // ==== B3's P2 split ======================================================================================================

  /**
   * P2's lines by arm, incrementally (vs P1's head 7dfc1a96) and cumulatively (vs the merge base with origin/main), with
   * B3's own counting (non-blank added lines; untracked files whole). Arm A only: the PostHog wire (src/telemetry/
   * posthog.ts) and the PostHog SDK drivers; arm B only: @mue/telemetry's analytics transport (src/sdk/analytics.ts) and
   * the /v1/a → PostHog v0 translator only its dual-forward needs (src/telemetry/a-to-posthog.ts). The gate's analytics
   * routes file serves both wires and stays shared, like the gate in P1.
   */
  function b3p2(git: (args: string[]) => string, classify: (path: string) => { cls: string; arm: string }): Rec {
    const A = new Set(["src/telemetry/posthog.ts"]);
    const Bset = new Set(["src/sdk/analytics.ts", "src/telemetry/a-to-posthog.ts"]);
    // P1's own arms keep B3's labels (`p1_A`, `p1_B`), so the cumulative count shows both A/Bs apart.
    const arm = (p: string, p1: string) => (p1 !== "shared" ? `p1_${p1}` : A.has(p) || /^test\/fixtures\/telemetry\/drivers\/posthog-/.test(p) ? "p2_A" : Bset.has(p) ? "p2_B" : "shared");
    const count = (base: string) => {
      const added = new Map<string, number>();
      let file = "";
      for (const line of git(["diff", base, "-U0", "--no-color", "--no-ext-diff", "--", "."]).split("\n")) {
        if (line.startsWith("+++ ")) file = line.slice(4).replace(/^b\//, "");
        else if (line.startsWith("+") && !line.startsWith("+++") && line.slice(1).trim()) added.set(file, (added.get(file) ?? 0) + 1);
      }
      const root = git(["rev-parse", "--show-toplevel"]).trim();
      for (const f of git(["ls-files", "--others", "--exclude-standard", "--full-name", "--", "."]).split("\n").filter(Boolean)) {
        added.set(f, readFileSync(join(root, f), "utf8").split("\n").filter((l) => l.trim()).length);
      }
      const by: Record<string, Record<string, number>> = {};
      for (const [path, n] of added) {
        const p = path.replace(/^apps\/mue\//, "");
        const { cls, arm: p1 } = classify(path);
        const a = arm(p, p1);
        by[cls] ??= {};
        by[cls][a] = (by[cls][a] ?? 0) + n;
      }
      const counted = ["prod", "test", "docs", "other"];
      return {
        base, by_class_and_arm: by,
        by_arm: Object.fromEntries(["shared", "p1_A", "p1_B", "p2_A", "p2_B"].map((a) => [a, counted.reduce((n, c) => n + (by[c]?.[a] ?? 0), 0)])),
        total: counted.reduce((n, c) => n + Object.values(by[c] ?? {}).reduce((x, y) => x + y, 0), 0),
      };
    };
    return {
      incremental_vs_p1: count("7dfc1a9617e4cd791c81da06c20228517a1ba26b"),
      cumulative_vs_main: count(git(["merge-base", "origin/main", "HEAD"]).trim()),
      arms: "p2_A: src/telemetry/posthog.ts + drivers/posthog-*; p2_B: src/sdk/analytics.ts + src/telemetry/a-to-posthog.ts; p1_A / p1_B: B3's P1 classification; the rest shared",
      totals_by_class: "prod / test / docs / other per base: sum by_class_and_arm[class]; `generated` (lockfiles) counted apart",
    };
  }

  return { shared, b11, b12, b13, b14, b15, b16, b17, b3p2 };
}
