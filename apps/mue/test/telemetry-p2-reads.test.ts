// Telemetry P2 reads and verbs (plan telemetry-p2 step 8): analytics presets on rollups and raw events, the flag
// lifecycle (validation, versions, change rows, Mue's evaluation = the gate's module), metrics by route and release,
// feedback and the issue's events-by-flag breakdown.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { buildApp } from "../src/server/http.ts";
import { listIssues, showIssue, telemetrySweep } from "../src/server/telemetry-issues.ts";
import type { Ctx } from "../src/server/context.ts";
import { drops } from "../src/server/telemetry-admin.ts";
import { leaderJob, leaderTx, LEADER_STATEMENT_MS, rollupAnalytics } from "../src/server/telemetry-leader.ts";
import * as p2 from "../src/server/telemetry-p2.ts";
import { MUE_PROJECT, statementsReadable } from "../src/server/telemetry-self-metrics.ts";
import { evaluate } from "../src/telemetry/flags.ts";
import { bucketOf, emptyHist } from "../src/telemetry/metrics.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { apply, event, ingestRaw, item, newGate, newProject, type App, type Gate } from "./support/telemetry.ts";

let env: TestEnv;
let app: App;
let ada: Actor;
let gate: Gate;

const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

async function send(body: Record<string, unknown>): Promise<any> {
  const res = await ingestRaw(app, gate, JSON.stringify({ events: [], drops: [], ...body }));
  if (res.status !== 200) throw new Error(`ingest ${res.status}: ${await res.text()}`);
  return res.json();
}

const ana = (p: { num: number; key: string }, ev: string, who: string, o: Record<string, unknown> = {}) => ({
  project: p.num, key: p.key, wire: "posthog",
  event: { uuid: crypto.randomUUID(), event: ev, distinct_hash: who, session_id: null, occurred_at: Date.now(), release: "web@1", environment: "production", trace_id: null, flags: {}, props: {}, ...o },
});

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  gate = await newGate(env, ada);
});
afterAll(() => env.close());

describe("analytics presets", () => {
  test("events, DAU/WAU, adoption by release and a funnel in order", async () => {
    const r = await newProject(env, ada, { slug: "shop", channel: "general" });
    const p = { num: r.project.num, key: r.key.public_key };
    const [a, b, c] = [hex(32), hex(32), hex(32)];
    const t = Date.now();
    await send({ analytics: [
      ana(p, "visit", a, { occurred_at: t - 3000 }), ana(p, "cart", a, { occurred_at: t - 2000 }), ana(p, "buy", a, { occurred_at: t - 1000, release: "web@2" }),
      ana(p, "visit", b, { occurred_at: t - 3000 }), ana(p, "cart", b, { occurred_at: t - 2000 }),
      // c buys before visiting: not through the funnel
      ana(p, "buy", c, { occurred_at: t - 5000 }), ana(p, "visit", c, { occurred_at: t - 1000 }),
      ana(p, "visit", a, { occurred_at: t - 500 }),
    ] });
    await rollupAnalytics(env.ctx);
    const ev = await p2.analyticsEvents(env.ctx, ada, { project: "shop" });
    expect(ev.events.map((e) => [e.event, e.events])).toEqual([["visit", 4], ["buy", 2], ["cart", 2]]);
    const dau = await p2.analyticsDau(env.ctx, ada, { project: "shop" });
    expect(dau).not.toHaveProperty("wau");
    expect((await p2.analyticsWau(env.ctx, ada, { project: "shop" })).wau).toBe(3);
    expect(dau.dau.at(-1)!.dau).toBe(3);
    const ad = await p2.analyticsAdoption(env.ctx, ada, { project: "shop", event: "buy" });
    expect(ad.releases.map((x) => [x.release, x.events, x.share, x.actors])).toEqual([["web@1", 1, 0.5, 1], ["web@2", 1, 0.5, 1]]);
    const f = await p2.analyticsFunnel(env.ctx, ada, { project: "shop", steps: "visit,cart,buy" });
    expect(f.steps.map((x) => x.actors)).toEqual([3, 2, 1]);
    await expect(p2.analyticsFunnel(env.ctx, ada, { project: "shop", steps: "visit" })).rejects.toThrow(/2 to 5/);
  });
});

describe("adoption: actors first seen, per event (review M13, QA F3)", () => {
  test("first seen is the earliest occurrence of that event: within a batch in any order, across days and runs; other events never count", async () => {
    const r = await newProject(env, ada, { slug: "adopt", channel: "general" });
    const p = { num: r.project.num, key: r.key.public_key };
    const [d, e, other] = [hex(32), hex(32), hex(32)];
    const t = Date.now();
    // d: one batch, v2 sent before v1, but v1 happened first. other: only a different event.
    await send({ analytics: [ana(p, "buy", d, { occurred_at: t - 1000, release: "v2" }), ana(p, "buy", d, { occurred_at: t - 2000, release: "v1" }), ana(p, "visit", other, { release: "v3" })] });
    // e: on v1 20 hours ago (Mue keeps an occurrence up to a day back), on v2 now; the later run brings the earlier one.
    await send({ analytics: [ana(p, "buy", e, { occurred_at: t - 500, release: "v2" })] });
    await rolled(r.project.id);
    await send({ analytics: [ana(p, "buy", e, { occurred_at: t - 20 * 3_600_000, release: "v1" })] });
    await rolled(r.project.id);
    const ad = await p2.analyticsAdoption(env.ctx, ada, { project: "adopt", event: "buy" });
    expect(Object.fromEntries(ad.releases.map((x) => [x.release, x.actors]))).toEqual({ v1: 2, v2: 0 });
  });
});

/**
 * Rolls up until the watermark passes the project's events (QI, P2-36): it never passes a still-open telemetry
 * transaction (another test's self-metrics flush, say), so one run may leave a batch for the next.
 */
async function rolled(projectId: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await rollupAnalytics(env.ctx);
    const [w] = await env.tsql<{ ok: boolean }[]>`
      select (select rolled_to from analytics_rollup) > (select max(received_at) from analytics_events where project_id = ${projectId}) as ok`;
    if (w!.ok) return;
    await Bun.sleep(100);
  }
  throw new Error("the rollup never passed the test's events");
}

describe("DAU's read model (P3 step 0)", () => {
  test("per (project, day, environment) counts: each actor once a day, under its first event's environment, equal to the raw count(distinct) whatever the runs", async () => {
    const r = await newProject(env, ada, { slug: "daily", channel: "general" });
    const p = { num: r.project.num, key: r.key.public_key };
    const [a, b, c] = [hex(32), hex(32), hex(32)];
    // a's first event today is in staging (an earlier batch), then production; b only production; c staging, a run later.
    await send({ analytics: [ana(p, "visit", a, { environment: "staging" })] });
    await send({ analytics: [ana(p, "visit", a), ana(p, "visit", b), ana(p, "cart", b)] });
    await rolled(r.project.id);
    await send({ analytics: [ana(p, "visit", a), ana(p, "visit", c, { environment: "staging" }), ana(p, "visit", b)] });
    await rolled(r.project.id);
    await rollupAnalytics(env.ctx);
    const counts = await env.tsql<{ environment: string; actors: number }[]>`select environment, actors from analytics_dau where project_id = ${r.project.id} order by 1`;
    expect([...counts]).toEqual([{ environment: "production", actors: 1 }, { environment: "staging", actors: 2 }]);
    const dau = await p2.analyticsDau(env.ctx, ada, { project: "daily" });
    const raw = await env.tsql<{ day: string; dau: number }[]>`
      select (received_at at time zone 'UTC')::date::text as day, count(distinct distinct_hash)::int as dau from analytics_events where project_id = ${r.project.id} group by 1 order by 1`;
    expect([...dau.dau]).toEqual([...raw]);
    expect(dau.dau.reduce((n, d) => n + d.dau, 0)).toBe(3);
    expect(dau).not.toHaveProperty("wau");
    // `analytics.wau` (P4 C7) answers what `dau` answered before: the last 7 days' count(distinct) over the actors.
    const [old] = await env.tsql<{ wau: number }[]>`
      select count(distinct distinct_hash)::int as wau from analytics_actors_daily where project_id = ${r.project.id} and day > (now() at time zone 'UTC')::date - 7`;
    expect(await p2.analyticsWau(env.ctx, ada, { project: "daily" })).toEqual({ project: "daily", wau: old!.wau });
    expect(old!.wau).toBe(3);
  });
});

describe("a late event and the project's analytics retention (R4)", () => {
  test("an event older than analytics.retention_days is clamped inside it, so the first-seen row it makes survives the sweep", async () => {
    const r = await newProject(env, ada, { slug: "late", channel: "general" });
    await apply(env, ada, { "telemetry/late.yaml": "issues_channel: general\nanalytics:\n  retention_days: 30\n" });
    const p = { num: r.project.num, key: r.key.public_key };
    const who = hex(32);
    const t = Date.now();
    await send({ analytics: [ana(p, "buy", who, { occurred_at: t - 3_600_000, release: "v2" })] });
    await rolled(r.project.id);
    // An offline client's queue, 200 days old: kept at 29 days back, not 200.
    await send({ analytics: [ana(p, "buy", who, { occurred_at: t - 200 * 86_400_000, release: "v1" })] });
    await rolled(r.project.id);
    const [ev] = await env.tsql<{ days: number }[]>`select max(extract(epoch from now() - occurred_at) / 86400)::float8 as days from analytics_events where project_id = ${r.project.id}`;
    expect(ev!.days).toBeGreaterThan(28.9);
    expect(ev!.days).toBeLessThan(29.1);
    await telemetrySweep(env.ctx);
    const first = await env.tsql<{ release: string }[]>`select release from analytics_actors_first where project_id = ${r.project.id} and distinct_hash = ${who}`;
    expect(first.map((x) => x.release)).toEqual(["v1"]);
  });
});

describe("the analytics rollup (review M9)", () => {
  test("incremental: a run adds only rows received since its watermark, so a second run counts nothing twice", async () => {
    const r = await newProject(env, ada, { slug: "rollup", channel: "general" });
    const p = { num: r.project.num, key: r.key.public_key };
    await send({ analytics: [ana(p, "tick", hex(32)), ana(p, "tick", hex(32))] });
    await rolled(r.project.id);
    await rollupAnalytics(env.ctx);
    await send({ analytics: [ana(p, "tick", hex(32))] });
    await rolled(r.project.id);
    const ev = await p2.analyticsEvents(env.ctx, ada, { project: "rollup" });
    expect(ev.events.map((e) => [e.event, e.events])).toEqual([["tick", 3]]);
  });

  test("a failed run shows in telemetry drops' leader jobs (not only stderr), and the next run catches up and clears it", async () => {
    const r = await newProject(env, ada, { slug: "rollup-fail", channel: "general" });
    const p = { num: r.project.num, key: r.key.public_key };
    await send({ analytics: [ana(p, "tock", hex(32))] });
    const failing = { ...env.ctx, tsql: new Proxy(env.ctx.tsql, { get: (t, k) => (k === "begin" ? () => Promise.reject(new Error("canceling statement due to statement timeout")) : Reflect.get(t, k)) }) } as Ctx;
    expect(await leaderJob(failing, "analytics rollup", async () => (await rollupAnalytics(failing), 0))).toBe(0);
    const job = async () => (await drops(env.ctx, ada, {})).jobs.find((j) => j.name === "analytics rollup");
    expect(await job()).toMatchObject({ failures: 1, last_error: "canceling statement due to statement timeout" });
    await leaderJob(env.ctx, "analytics rollup", async () => (await rollupAnalytics(env.ctx), 0));
    expect(await job()).toMatchObject({ failures: 0, last_ok_at: expect.any(Date) });
    expect((await p2.analyticsEvents(env.ctx, ada, { project: "rollup-fail" })).events.map((e) => [e.event, e.events])).toEqual([["tock", 1]]);
  });
});

describe("leader jobs past the pools' 5 s (PI)", () => {
  test("a leader transaction runs under LEADER_STATEMENT_MS, not the pool's 5 s; lock_timeout stays", async () => {
    const [x] = await leaderTx(env.ctx, (t) => t<{ st: string; lt: string }[]>`select current_setting('statement_timeout') as st, current_setting('lock_timeout') as lt`);
    expect(LEADER_STATEMENT_MS).toBe(60_000);
    expect(x).toEqual({ st: "1min", lt: "2s" });
    // set local: the pooled connection is back to 5 s afterwards
    const [y] = await env.tsql<{ st: string }[]>`select current_setting('statement_timeout') as st`;
    expect(y!.st).toBe("5s");
  });

  test("a job forced past its timeout shows in telemetry drops: failures counted per run in a row, the error kept; the others still run", async () => {
    const slow = () => leaderTx(env.ctx, (t) => t`select pg_sleep(1)`, 50).then(() => 0);
    expect(await leaderJob(env.ctx, "test slow job", slow)).toBe(0);
    expect(await leaderJob(env.ctx, "test slow job", slow)).toBe(0);
    expect(await leaderJob(env.ctx, "test fine job", async () => 2)).toBe(2);
    const jobs = (await drops(env.ctx, ada, {})).jobs;
    expect(jobs.find((j) => j.name === "test slow job")).toMatchObject({ failures: 2, last_ok_at: null, last_error: expect.stringContaining("statement timeout") });
    expect(jobs.find((j) => j.name === "test fine job")).toMatchObject({ failures: 0, last_ok_at: expect.any(Date) });
    // failing first
    expect(jobs.findIndex((j) => j.name === "test slow job")).toBeLessThan(jobs.findIndex((j) => j.name === "test fine job"));
    // not an admin: no installation-wide job rows
    await apply(env, ada, { "people/members/jobsmember.yaml": "id: mb_pijobs\nname: Jo\nkind: human\nrole: member\nteams: [people]\n" });
    expect((await drops(env.ctx, { memberId: "mb_pijobs", sessionKind: "cli" }, {})).jobs).toEqual([]);
  });
});

describe("metrics db: available is judged now (review M12)", () => {
  test("an old statements_unavailable report does not stick; the answer follows the extension", async () => {
    await env.tsql`insert into ingest_drops (project_id, hour, category, reason, source, count) values (${MUE_PROJECT}, date_trunc('hour', now()) - interval '3 hours', 'metric', 'statements_unavailable', 'mue', 1)
                   on conflict do nothing`;
    const live = await statementsReadable(env.ctx);
    expect((await p2.metricsDb(env.ctx, ada, {})).available).toBe(live);
    let readable = false;
    const fake = { tsql: ((s: TemplateStringsArray | string) => {
      if (typeof s === "string") return s;
      const q = s.join("?");
      if (q.includes("from pg_extension")) return Promise.resolve(readable ? [{ schema: "public" }] : []);
      return Promise.resolve([]);
    }) as unknown as Ctx["tsql"] } as Ctx;
    expect(await statementsReadable(fake)).toBe(false);
    readable = true;
    expect(await statementsReadable(fake)).toBe(true);
  });
});

describe("flags", () => {
  test("new → set → history: versions, diffs and reasons; Mue's eval is the gate's evaluate", async () => {
    await newProject(env, ada, { slug: "fl", channel: "general" });
    const made = await p2.flagsNew(env.ctx, ada, "fl", { key: "checkout", rollout: 50, variants: [{ key: "a", rollout: 50 }, { key: "b", rollout: 50 }], reason: "launch" });
    expect(made.flag).toMatchObject({ key: "checkout", version: 1, rollout: 50 });
    await expect(p2.flagsNew(env.ctx, ada, "fl", { key: "checkout" })).rejects.toThrow(/exists/);
    const set = await p2.flagsSet(env.ctx, ada, "fl", "checkout", { rollout: 0, reason: "rollback" });
    expect(set.flag.version).toBe(2);
    expect((await p2.flagsSet(env.ctx, ada, "fl", "checkout", { rollout: 0 })).changed).toBe(false);
    const h = await p2.flagsHistory(env.ctx, ada, "fl", "checkout");
    expect(h.changes.map((c: any) => [c.version, c.reason])).toEqual([[2, "rollback"], [1, "launch"]]);
    expect((h.changes[0] as any).diff).toEqual({ rollout: [50, 0] });
    await p2.flagsSet(env.ctx, ada, "fl", "checkout", { rollout: 50 });
    const ids = Array.from({ length: 50 }, (_, i) => `user-${i}`);
    const defs = (await env.tsql<any[]>`select key, enabled, rollout, variants, targets, conditions, environments, payload, version from feature_flags where key = 'checkout'`).map((d) => ({ ...d, rollout: Number(d.rollout) }));
    for (const id of ids) {
      const r = await p2.flagsEval(env.ctx, ada, "fl", { distinct_id: id });
      expect(r.flags["checkout"]!.value).toEqual((await evaluate(defs[0], { distinct_id: id })).value);
    }
  });

  test("refused: bad variants, too many targets, a bad guard, past 200 flags", async () => {
    await newProject(env, ada, { slug: "fl-bad", channel: "general" });
    await expect(p2.flagsNew(env.ctx, ada, "fl-bad", { key: "v", variants: [{ key: "a", rollout: 60 }, { key: "b", rollout: 30 }] })).rejects.toThrow();
    await expect(p2.flagsNew(env.ctx, ada, "fl-bad", { key: "t", targets: Array.from({ length: 1001 }, (_, i) => `u${i}`) })).rejects.toThrow();
    await expect(p2.flagsNew(env.ctx, ada, "fl-bad", { key: "g", guard: { issue_events: 0, window_minutes: 5 } })).rejects.toThrow(/guard/);
    await env.tsql`insert into feature_flags (id, project_id, key) select 'ff_cap' || g, p.id, 'cap' || g from generate_series(1, 200) g, projects p where p.slug = 'fl-bad'`;
    await expect(p2.flagsNew(env.ctx, ada, "fl-bad", { key: "one-more" })).rejects.toThrow(/at most 200/);
  });
});

describe("metrics", () => {
  test("routes by release with p50/p95/p99 from merged histograms; vitals latest and max", async () => {
    const r = await newProject(env, ada, { slug: "met", channel: "general" });
    const pid = r.project.id;
    const hist = (pairs: [number, number][]) => {
      const h = emptyHist();
      for (const [ms, n] of pairs) h[bucketOf(ms)]! += n;
      return h;
    };
    for (const [ago, rel, h] of [[2, "v1", hist([[10, 90], [100, 10]])], [1, "v1", hist([[10, 90], [100, 10]])], [1, "v2", hist([[300, 100]])]] as const) {
      await env.tsql`insert into metrics_minute (project_id, minute, kind, name, release, count, errors, sum, max, hist)
                     values (${pid}, date_trunc('minute', now()) - make_interval(mins => ${ago}), 'route', 'GET /x', ${rel}, 100, ${rel === "v2" ? 5 : 0}, 1, ${rel === "v2" ? 300 : 100}, ${h as number[]})`;
    }
    await env.tsql`insert into metrics_minute (project_id, minute, kind, name, count, sum, max, hist) values (${pid}, date_trunc('minute', now()) - interval '1 minute', 'vital', 'rss_mb', 1, 120, 120, ${emptyHist()})`;
    const m = await p2.metricsRoutes(env.ctx, ada, { project: "met" });
    const v1 = m.routes.find((x) => x.release === "v1")!;
    const v2 = m.routes.find((x) => x.release === "v2")!;
    expect([v1.count, v1.error_rate]).toEqual([200, 0]);
    expect(v1.p50_ms).toBeLessThan(15);
    expect(v1.p99_ms).toBeGreaterThan(55);
    expect([v2.count, v2.error_rate]).toEqual([100, 0.05]);
    expect(v2.p50_ms).toBeGreaterThan(240);
    const vit = await p2.metricsVitals(env.ctx, ada, { project: "met" });
    expect(vit.vitals).toEqual([expect.objectContaining({ name: "rss_mb", latest: 120, max: 120 })]);
  });
});

describe("issues: feedback, flags and kinds", () => {
  test("errors show lists the issue's feedback and its events by flag value; errors list --kind; errors feedback", async () => {
    const r = await newProject(env, ada, { slug: "fbk", channel: "general" });
    const num = r.project.num;
    const flagged = (result: unknown) => ({ ...event({ type: "Flagged" }), contexts: { flags: { values: [{ flag: "checkout", result }] } } });
    const on = flagged("a");
    await send({ events: [item(num, on as never), item(num, flagged("a") as never), item(num, flagged(false) as never)] });
    await send({ feedback: [{ project: num, key: r.key.public_key, wire: "feedback", feedback: { event_id: on.event_id, message: "checkout broke", name: "Ada", contact_hash: null, url: null, tags: {}, release: "v1", environment: "production", occurred_at: Date.now() } }] });
    const [iss] = (await listIssues(env.ctx, ada, { project: "fbk", kind: "error" })).issues;
    expect((await listIssues(env.ctx, ada, { project: "fbk", kind: "metric" })).issues).toEqual([]);
    const shown = await showIssue(env.ctx, ada, iss!.id);
    expect(shown.issue.feedback).toBe(1);
    expect(shown.feedback.map((f: any) => f.message)).toEqual(["checkout broke"]);
    expect([...shown.flags]).toEqual([{ flag: "checkout", value: '"a"', events: 2 }, { flag: "checkout", value: "false", events: 1 }]);
    const all = await p2.errorsFeedback(env.ctx, ada, { project: "fbk" });
    expect(all.feedback).toEqual([expect.objectContaining({ project: "fbk", issue_id: iss!.id, message: "checkout broke" })]);
    await expect(listIssues(env.ctx, ada, { kind: "nope" })).rejects.toThrow(/kind/);
  });
});
