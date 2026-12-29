// Telemetry P2 ingest (plan telemetry-p2 "The concurrency model", step 3): analytics, feedback and metric minutes in a
// gate's signed batch, wire-agnostic, set-based, with every refusal counted so drops reconcile (H-P2-3), the project's
// `retry_after.analytics` past its minute budget (P4 C3) and D3's per-key directive for analytics.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import type { Ctx } from "../src/server/context.ts";
import { buildApp } from "../src/server/http.ts";
import { INGEST_WIDTH, ingestSlot } from "../src/server/telemetry-ingest.ts";
import { linkFeedback, rollupAnalytics } from "../src/server/telemetry-leader.ts";
import type { IngestAnalytics, IngestFeedback, IngestMetrics } from "../src/telemetry/protocol.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { apply, event, gateConfig, ingestRaw, item, newGate, newProject, type App, type Gate } from "./support/telemetry.ts";

let env: TestEnv;
let app: App;
let ada: Actor;
let gate: Gate;

const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

async function project(slug: string, policy = ""): Promise<{ id: string; num: number; key: string }> {
  const r = await newProject(env, ada, { slug, channel: "general" });
  if (policy) await apply(env, ada, { [`telemetry/${slug}.yaml`]: `issues_channel: general\n${policy}` });
  return { id: r.project.id, num: r.project.num, key: r.key.public_key };
}

const ana = (p: { num: number; key: string }, o: Record<string, unknown> = {}): IngestAnalytics => ({
  project: p.num, key: p.key, wire: "posthog",
  event: { uuid: crypto.randomUUID(), event: "page_view", distinct_hash: hex(32), session_id: "s1", occurred_at: Date.now(), release: "web@1", environment: "production", trace_id: null, flags: {}, props: { path: "/home" }, ...o } as never,
});

const fb = (p: { num: number; key: string }, o: Record<string, unknown> = {}): IngestFeedback => ({
  project: p.num, key: p.key, wire: "feedback",
  feedback: { event_id: null, message: "it broke", name: "Ada", contact_hash: hex(32), url: "https://app.test/x", tags: {}, release: "web@1", environment: "production", occurred_at: Date.now(), ...o } as never,
});

const hist = (at: number) => Array.from({ length: 24 }, (_, i) => (i === at ? 1 : 0));
const metric = (p: { num: number; key: string }, rows: Record<string, unknown>[]): IngestMetrics => ({ project: p.num, key: p.key, rows: rows as never });
const row = (o: Record<string, unknown> = {}) => ({ minute: Math.floor(Date.now() / 60_000) * 60_000, kind: "route", name: "GET /v1/me", release: "v1", flag: "", count: 1, errors: 0, sum: 3, max: 3, hist: hist(2), ...o });

async function send(body: Record<string, unknown>): Promise<any> {
  const res = await ingestRaw(app, gate, JSON.stringify({ events: [], drops: [], ...body }));
  if (res.status !== 200) throw new Error(`ingest ${res.status}: ${await res.text()}`);
  return res.json();
}

const drops = async (projectId: string, category: string) => Object.fromEntries((await env.tsql<{ reason: string; count: string }[]>`
  select reason, sum(count)::text as count from ingest_drops where project_id = ${projectId} and category = ${category} group by 1`).map((r) => [r.reason, Number(r.count)]));

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  gate = await newGate(env, ada);
});
afterAll(() => env.close());

describe("analytics", () => {
  test("events land raw; the leader's minute rollup (H-P2-1 fallback) counts them hourly (one row, one event) and daily actors", async () => {
    const p = await project("ana");
    const who = hex(32);
    const a = await send({ analytics: [ana(p, { distinct_hash: who }), ana(p, { distinct_hash: who }), ana(p, { event: "signup" })] });
    expect(a.analytics).toEqual({ accepted: 3, stored: 3, dropped: 0 });
    expect(Number((await env.tsql<{ n: string }[]>`select count(*) n from analytics_events where project_id = ${p.id}`)[0]!.n)).toBe(3);
    // ingest takes no rollup lock: nothing is rolled up until the leader runs
    expect((await env.tsql`select 1 from analytics_hourly where project_id = ${p.id}`).length).toBe(0);
    await rollupAnalytics(env.ctx);
    const hourly = await env.tsql<{ event: string; events: number }[]>`select event, events from analytics_hourly where project_id = ${p.id} order by event`;
    expect(hourly.map((h) => [h.event, h.events])).toEqual([["page_view", 2], ["signup", 1]]);
    expect((await env.tsql`select 1 from analytics_actors_daily where project_id = ${p.id}`).length).toBe(2);
    // a second batch and a second run: recomputed, never counted twice
    await send({ analytics: [ana(p)] });
    await rollupAnalytics(env.ctx);
    await rollupAnalytics(env.ctx);
    expect((await env.tsql<{ events: number }[]>`select events from analytics_hourly where project_id = ${p.id} and event = 'page_view'`)[0]!.events).toBe(3);
  });

  test("a late event keeps its time inside the project's analytics retention (default 90 days; R4), so its actor is first seen on its release (QA Q3)", async () => {
    const p = await project("ana-late");
    const who = hex(32);
    const now = Date.now();
    const late = now - 26 * 3_600_000;
    const ancient = now - 500 * 86_400_000;
    await send({ analytics: [ana(p, { distinct_hash: who, event: "buy", release: "web@2", occurred_at: now }), ana(p, { distinct_hash: who, event: "buy", release: "web@1", occurred_at: late }),
      ana(p, { event: "old", occurred_at: ancient })] });
    const rows = await env.tsql<{ release: string; at: number }[]>`select release, extract(epoch from occurred_at) * 1000 as at from analytics_events where project_id = ${p.id} order by occurred_at`;
    expect(rows.map((r) => r.release)).toEqual(["web@1", "web@1", "web@2"]);
    // Clamped a day inside the retention, so the sweep keeps the first-seen row it may make.
    expect(Math.abs(Number(rows[0]!.at) - (now - 89 * 86_400_000))).toBeLessThan(60_000);
    expect(Number(rows[1]!.at)).toBe(late);
    await rollupAnalytics(env.ctx);
    const [first] = await env.tsql<{ release: string }[]>`select release from analytics_actors_first where project_id = ${p.id} and event = 'buy' and distinct_hash = ${who}`;
    expect(first!.release).toBe("web@1");
  });

  test("H-P2-3: every refusal is counted (unknown project, wrong key, unreadable, duplicate uuid), so sent − stored = Σ drops", async () => {
    const p = await project("ana-refuse");
    const dup = crypto.randomUUID();
    const sent = [
      ana(p), ana(p, { uuid: dup }), ana(p, { uuid: dup }), ana(p, { event: "" }), { ...ana(p), event: "nope" as never },
      { ...ana(p), key: "f".repeat(32) }, { ...ana(p), project: 999_999 },
    ];
    const a = await send({ analytics: sent });
    expect(a.analytics).toEqual({ accepted: 2, stored: 2, dropped: 5 });
    expect(await drops(p.id, "analytics")).toEqual({ duplicate: 1, malformed: 2, bad_key: 1 });
    const unknown = Number((await env.tsql<{ n: string }[]>`select coalesce(sum(count), 0)::text n from ingest_drops where project_id = 'unknown' and category = 'analytics'`)[0]!.n);
    expect(unknown).toBeGreaterThanOrEqual(1);
    expect(sent.length - a.analytics.stored).toBe(a.analytics.dropped);
  });

  test("PM: a duplicate uuid is booked on its own project, not on the batch's first", async () => {
    const first = await project("ana-dup-first");
    const other = await project("ana-dup-other");
    const dup = crypto.randomUUID();
    const a = await send({ analytics: [ana(first), ana(other, { uuid: dup }), ana(other, { uuid: dup })] });
    expect(a.analytics).toEqual({ accepted: 2, stored: 2, dropped: 1 });
    expect(await drops(first.id, "analytics")).toEqual({});
    expect(await drops(other.id, "analytics")).toEqual({ duplicate: 1 });
  });

  test("NUL bytes and lone surrogates in an event name or props never fail the batch", async () => {
    const p = await project("ana-text");
    const a = await send({ analytics: [ana(p, { event: "bad\u0000name\ud800", props: { "k\u0000": "v\udc00", nested: { x: "\u0000" } } }), ana(p)], events: [item(p.num, event())] });
    expect(a.analytics.stored).toBe(2);
    expect(a.stored).toBe(1);
    const [r] = await env.tsql<{ event: string }[]>`select event from analytics_events where project_id = ${p.id} and event like 'bad%'`;
    expect(r!.event).toBe("badname�");
  });

  test("C3: past analytics.events_per_minute Mue answers the project's retry_after.analytics for the rest of the minute; errors and other projects unaffected", async () => {
    const p = await project("ana-limit", "analytics: { events_per_minute: 4 }\n");
    const other = await project("ana-limit-other", "analytics: { events_per_minute: 4 }\n");
    // at the limit: no refusal
    const a = await send({ analytics: Array.from({ length: 4 }, () => ana(p)) });
    expect(a.analytics.stored).toBe(4);
    expect(a.directives[String(p.num)]?.retry_after).toBeUndefined();
    // past it: the project's analytics are refused for the rest of the minute, never thinned
    const b = await send({ analytics: [ana(p), ana(other)], events: [item(p.num, event())] });
    expect(b.analytics.stored).toBe(2);
    const ra = b.directives[String(p.num)]!.retry_after!;
    expect(ra["analytics"]).toBeGreaterThan(0);
    expect(ra["analytics"]).toBeLessThanOrEqual(60);
    expect(ra["error"]).toBeUndefined();
    expect(b.directives[String(p.num)]!.keys?.[p.key]).toBeUndefined();
    expect(b.directives[String(other.num)]?.retry_after).toBeUndefined();
    expect((b.directives[String(p.num)] as Record<string, unknown>)["sample"]).toBeUndefined();
  });

  test("D3 per key for analytics: a key past gate_limits.analytics × 2 gets its own retry_after.analytics", async () => {
    const p = await project("ana-key", "gate_limits: { analytics: 2 }\n");
    const a = await send({ analytics: Array.from({ length: 5 }, () => ana(p)) });
    expect(a.directives[String(p.num)]!.keys![p.key]!.retry_after!["analytics"]).toBeGreaterThan(0);
    expect(a.directives[String(p.num)]!.keys![p.key]!.retry_after!["error"]).toBeUndefined();
  });

  test("parallel batches on one hot event name, in every order, never deadlock and lose nothing", async () => {
    const p = await project("ana-hot");
    const batches = Array.from({ length: 12 }, (_, i) => Array.from({ length: 50 }, (_, j) => ana(p, { event: j % 2 ? "hot" : `cold${(i + j) % 7}`, release: `r${j % 3}` })));
    const answers = await Promise.all(batches.map((b) => send({ analytics: b })));
    expect(answers.reduce((n, a) => n + a.analytics.stored, 0)).toBe(600);
    await rollupAnalytics(env.ctx);
    const total = (await env.tsql<{ n: number }[]>`select sum(events)::float8 n from analytics_hourly where project_id = ${p.id}`)[0]!.n;
    expect(total).toBe(600);
  });

  test("over 1000 analytics items: 413", async () => {
    const p = await project("ana-many");
    const res = await ingestRaw(app, gate, JSON.stringify({ events: [], drops: [], analytics: Array.from({ length: 1001 }, () => ana(p)) }));
    expect(res.status).toBe(413);
  });
});

describe("errors carry flags", () => {
  test("contexts.flags.values (the sentry-javascript feature-flags shape) is copied to error_events.flags", async () => {
    const p = await project("eflags");
    const e = { ...event(), contexts: { flags: { values: [{ flag: "checkout", result: true }, { flag: "theme", result: "dark" }, { flag: 3, result: true }] } } };
    await send({ events: [item(p.num, e as never)] });
    const [r] = await env.tsql<{ flags: unknown }[]>`select flags from error_events where project_id = ${p.id}`;
    expect(r!.flags).toEqual({ checkout: true, theme: "dark" });
  });
});

describe("feedback (S6)", () => {
  test("linked to a stored event's issue, to an event in the same batch, late to an event stored after it; else kept unlinked", async () => {
    const p = await project("fb");
    const e1 = event({ type: "FbOne" });
    await send({ events: [item(p.num, e1)] });
    const dashed = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    // a stored event, and an event of this very batch
    const e2 = event({ type: "FbTwo" });
    const a = await send({ events: [item(p.num, e2)], feedback: [fb(p, { event_id: e1.event_id }), fb(p, { event_id: dashed(e2.event_id) }), fb(p, { event_id: crypto.randomUUID() })] });
    expect(a.feedback).toEqual({ accepted: 3, stored: 3, dropped: 0 });
    // feedback first, its event after
    const e3 = event({ type: "FbThree" });
    await send({ feedback: [fb(p, { event_id: e3.event_id })] });
    await send({ events: [item(p.num, e3)] });
    // ingest never updates feedback rows (its event may commit in a concurrent batch): the leader links it
    expect(await linkFeedback(env.ctx)).toBe(1);
    expect(await linkFeedback(env.ctx)).toBe(0);
    const issues = await env.tsql<{ type: string; feedback: number; id: string }[]>`select id, type, feedback from error_issues where project_id = ${p.id} order by type`;
    expect(issues.map((i) => [i.type, i.feedback])).toEqual([["FbOne", 1], ["FbThree", 1], ["FbTwo", 1]]);
    const rows = await env.tsql<{ issue_id: string | null }[]>`select issue_id from feedback where project_id = ${p.id}`;
    expect(rows.filter((r) => r.issue_id === null)).toHaveLength(1);
    expect(rows).toHaveLength(4);
  });

  test("a feedback with no message is refused and counted; fields are capped", async () => {
    const p = await project("fb-bad");
    // Words: one whitespace-free run past twice its limit is `[Filtered]` whole (P2-38), not cut.
    const a = await send({ feedback: [fb(p, { message: "" }), fb(p, { message: "word ".repeat(2_000), name: "nm ".repeat(167), tags: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`t${i}`, "v"])) })] });
    expect(a.feedback).toEqual({ accepted: 1, stored: 1, dropped: 1 });
    expect(await drops(p.id, "feedback")).toEqual({ malformed: 1 });
    const [r] = await env.tsql<{ message: string; name: string; tags: Record<string, string> }[]>`select message, name, tags from feedback where project_id = ${p.id}`;
    expect([r!.message.length, r!.name.length, Object.keys(r!.tags).length]).toEqual([4096, 200, 20]);
  });
});

describe("metrics", () => {
  test("rows with the same key merge element-wise, within a batch and across batches; bad rows are counted (outside the minute window: trimmed)", async () => {
    const p = await project("met");
    const a = await send({ metrics: [metric(p, [row(), row({ hist: hist(5), sum: 40, max: 40 }), row({ minute: Date.now() - 5 * 3_600_000 }), row({ hist: [1, 2] }), row({ kind: "bogus" })])] });
    expect(a.metrics).toEqual({ accepted: 2, stored: 2, dropped: 3 });
    await send({ metrics: [metric(p, [row({ count: 2, errors: 1, sum: 10, max: 9, hist: hist(5) })])] });
    const [m] = await env.tsql<{ count: string; errors: string; sum: number; max: number; hist: number[] }[]>`select count, errors, sum, max, hist::float8[] as hist from metrics_minute where project_id = ${p.id}`;
    expect([m!.count, m!.errors, m!.sum, m!.max]).toEqual(["4", "1", 53, 40]);
    expect(m!.hist[2]).toBe(1);
    expect(m!.hist[5]).toBe(2);
    expect(m!.hist).toHaveLength(24);
    expect(await drops(p.id, "metric")).toEqual({ malformed: 2, trimmed: 1 });
  });

  test("values are clamped: a count past 1e7 and a negative bucket never land as such", async () => {
    const p = await project("met-clamp");
    const a = await send({ metrics: [metric(p, [row({ count: 1e12, errors: 1e12, max: 1e12 }), row({ name: "x", hist: hist(1).map((x, i) => (i === 3 ? -1 : x)) })])] });
    expect(a.metrics.stored).toBe(1);
    const [m] = await env.tsql<{ count: string; errors: string; max: number }[]>`select count, errors, max from metrics_minute where project_id = ${p.id}`;
    expect([m!.count, m!.errors, m!.max]).toEqual(["10000000", "10000000", 1e7]);
  });
});

// PR #318 fix round 1, shape B: Mue cleans every item again, and its cuts scrub with the project's own patterns too, so a
// project token straddling a cut (a gate that did not cut, or cut with the built-in rules only) leaves no prefix.
describe("shape B: a project token straddling Mue's cut", () => {
  test("leaves no prefix in errors, analytics, feedback or metrics", async () => {
    const p = await project("shape-b", `scrub:\n  patterns:\n    - "acme_live_[a-z0-9]{24}"\n`);
    const token = "acme_live_q7w8e9r0t1y2u3i4o5p6a7s8";
    const straddle = (max: number) => `${"x".repeat(max - 21)} ${token} tail`;
    const a = await send({
      events: [item(p.num, { ...event(), message: straddle(8 * 1024) } as never)],
      analytics: [ana(p, { event: straddle(200), props: { note: straddle(16 * 1024) } })],
      feedback: [fb(p, { message: straddle(4096) })],
      metrics: [metric(p, [row({ kind: "vital", name: straddle(200) })])],
    });
    expect([a.analytics.stored, a.feedback.stored, a.metrics.stored]).toEqual([1, 1, 1]);
    const stored = JSON.stringify([
      await env.tsql`select payload from error_events where issue_id in (select id from error_issues where project_id = ${p.id})`,
      await env.tsql`select event, props from analytics_events where project_id = ${p.id}`,
      await env.tsql`select message from feedback where project_id = ${p.id}`,
      await env.tsql`select name from metrics_minute where project_id = ${p.id}`,
    ]);
    expect(stored).toContain("xxxxxxxxxx");
    expect(stored.match(/x{100}/g)!.length).toBeGreaterThanOrEqual(5);
    expect(stored).not.toContain("acme_live");
  });

  // The issue's type and an event row's own columns cut the parsed event again, shorter than its parse did.
  test("leaves no prefix in the columns cut after the parse: issue type, session, SDK, flags", async () => {
    const p = await project("shape-b-cols", `scrub:\n  patterns:\n    - "acme_live_[a-z0-9]{24}"\n`);
    const token = "acme_live_q7w8e9r0t1y2u3i4o5p6a7s8";
    const straddle = (max: number) => `${"x".repeat(max - 21)} ${token} tail`;
    await send({
      events: [item(p.num, {
        ...event(), exception: { values: [{ type: straddle(200), value: "v" }] }, tags: { session_id: straddle(64) },
        sdk: { name: straddle(100), version: straddle(40) }, contexts: { flags: { values: [{ flag: "ld-note", result: straddle(200) }] } },
      } as never)],
    });
    const [issue] = await env.tsql<{ type: string }[]>`select type from error_issues where project_id = ${p.id}`;
    const [row] = await env.tsql<{ session_id: string; sdk: string; flags: Record<string, string> }[]>`select session_id, sdk, flags from error_events where project_id = ${p.id}`;
    const cols = [issue!.type, row!.session_id, row!.sdk, row!.flags["ld-note"]!];
    expect(cols.map((c) => c.slice(0, 5))).toEqual(["xxxxx", "xxxxx", "xxxxx", "xxxxx"]);
    expect(cols.filter((c) => c.includes("acme"))).toEqual([]);
  });
});

describe("keys and the gate config", () => {
  test("a flags_secret key never writes events; the config lists keys with their kind and the project's flags", async () => {
    const p = await project("kinds");
    const secret = hex(16);
    await env.tsql`insert into keys (id, project_id, public_key, kind) values (${`ky_${hex(8)}`}, ${p.id}, ${secret}, 'flags_secret')`;
    await env.tsql`insert into feature_flags (id, project_id, key, rollout, variants) values (${`ff_${hex(8)}`}, ${p.id}, 'checkout', 50, ${env.tsql.json([{ key: "a", rollout: 50 }, { key: "b", rollout: 50 }] as never)})`;
    const a = await send({ events: [{ ...item(p.num, event()), key: secret }], analytics: [{ ...ana(p), key: secret }] });
    expect(a.dropped).toBe(1);
    expect(a.analytics).toEqual({ accepted: 0, stored: 0, dropped: 1 });
    const c = (await (await gateConfig(app, gate)).json()) as { projects: { slug: string; keys: { kind: string }[]; flags: unknown[]; gate_limits: { analytics: number } }[] };
    const mine = c.projects.find((x) => x.slug === "kinds")!;
    expect(mine.keys.map((k) => k.kind).sort()).toEqual(["flags_secret", "public"]);
    expect(mine.flags).toEqual([{ key: "checkout", enabled: true, rollout: 50, variants: [{ key: "a", rollout: 50 }, { key: "b", rollout: 50 }], targets: [], conditions: [], environments: {}, payload: null, version: 1 }]);
    expect(mine.gate_limits.analytics).toBe(6000);
  });

  test("ingest uses only the telemetry pool for the new lists", async () => {
    const p = await project("pool");
    let work = 0;
    const sql = new Proxy(env.sql, { apply: (t, self, args) => (work++, Reflect.apply(t as never, self, args)) });
    const isolated = buildApp({ ...env.ctx, sql } as Ctx);
    const res = await ingestRaw(isolated, gate, JSON.stringify({ events: [], drops: [], analytics: [ana(p)], feedback: [fb(p)], metrics: [metric(p, [row()])] }));
    expect(res.status).toBe(200);
    expect(work).toBe(0);
  });
});

// P3 step 0 (B12a): the pool's fifth connection, the leader's lease, let a fifth batch at once onto the hot project and
// key rows (lock waits 0.3 → 1.2); ingest works on at most INGEST_WIDTH batches at once, reads and transaction together.
describe("ingest width (P3 step 0, B12a)", () => {
  test("at most 4 batches at once per server; the next waits for a slot, in order; a batch that throws frees its slot", async () => {
    const ctx = {} as Ctx;
    let running = 0;
    let most = 0;
    const order: number[] = [];
    const gates = Array.from({ length: 10 }, () => Promise.withResolvers<void>());
    const runs = gates.map((g, i) => ingestSlot(ctx, async () => {
      most = Math.max(most, ++running);
      order.push(i);
      await g.promise;
      running--;
      if (i === 0) throw new Error("batch 0 failed");
      return i;
    }));
    await Bun.sleep(5);
    expect([INGEST_WIDTH, most, order]).toEqual([4, 4, [0, 1, 2, 3]]);
    gates[0]!.resolve();
    await expect(runs[0]!).rejects.toThrow("batch 0 failed");
    await Bun.sleep(5);
    expect(order).toEqual([0, 1, 2, 3, 4]);
    for (const g of gates) g.resolve();
    expect(await Promise.all(runs.slice(1))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(most).toBe(4);
    // Another server (Ctx) has its own slots.
    expect(await ingestSlot({} as Ctx, async () => "free")).toBe("free");
  });
});
