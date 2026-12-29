// Telemetry P2 council round 2 fixes around the leader (Fable P2-11..P2-13): the leader's jobs on their own lock and
// loop, apart from the work sweeper (PO); the rollup's per-run budget; overdue jobs and self-metric write failures seen
// (PQ); feedback on the key's minute counter (`retry_after.feedback`) and a bounded link pass (PP).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import type { Ctx } from "../src/server/context.ts";
import { buildApp } from "../src/server/http.ts";
import { drops } from "../src/server/telemetry-admin.ts";
import { LEADER_RUN, LINK_FEEDBACK_ROWS, linkFeedback, rollupAnalytics, telemetryLeader, telemetryMinute } from "../src/server/telemetry-leader.ts";
import { MUE_PROJECT, statementRows } from "../src/server/telemetry-self-metrics.ts";
import { sweep } from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { apply, event, fakeStatements, ingestRaw, item, newGate, newProject, type App, type Gate } from "./support/telemetry.ts";

let env: TestEnv;
let app: App;
let ada: Actor;
let gate: Gate;

async function project(slug: string, policy = ""): Promise<{ id: string; num: number; key: string }> {
  const r = await newProject(env, ada, { slug, channel: "general" });
  if (policy) await apply(env, ada, { [`telemetry/${slug}.yaml`]: `issues_channel: general\n${policy}` });
  return { id: r.project.id, num: r.project.num, key: r.key.public_key };
}
async function send(body: Record<string, unknown>): Promise<any> {
  const res = await ingestRaw(app, gate, JSON.stringify({ events: [], drops: [], ...body }));
  if (res.status !== 200) throw new Error(`ingest ${res.status}: ${await res.text()}`);
  return res.json();
}
const fb = (p: { num: number; key: string }, o: Record<string, unknown> = {}) => ({ project: p.num, key: p.key, wire: "feedback", feedback: { message: "it broke", ...o } });

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  gate = await newGate(env, ada);
});
afterAll(() => env.close());

describe("the leader apart from the work sweeper (PO)", () => {
  test("a telemetry leader run held slow does not delay a core sweep tick; another node's run meanwhile is skipped", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let started = false;
    const running = telemetryLeader(env.ctx, async () => {
      started = true;
      await held;
      return 3;
    });
    while (!started) await Bun.sleep(5);
    // Another node (another connection): the lock is taken, its run is skipped.
    expect(await telemetryLeader(env.ctx, async () => 7)).toBeNull();
    // The work sweeper is its own leader: it runs its whole tick (its tail callback included) while telemetry is stuck.
    const t0 = performance.now();
    let tail = false;
    await sweep(env.ctx, async () => {
      tail = true;
    });
    expect(tail).toBe(true);
    expect(performance.now() - t0).toBeLessThan(5_000);
    release();
    expect(await running).toBe(3);
    // Released, and the minute's run is over: the next leads.
    await env.tsql`update leader_jobs set last_ok_at = now() - interval '56 seconds' where name = ${LEADER_RUN}`;
    expect(await telemetryLeader(env.ctx, async () => 1)).toBe(1);
  });

  test("the rollup stops taking chunks past its budget; the next runs catch up, nothing counted twice", async () => {
    const p = await project("loop-rollup");
    await env.tsql`update analytics_rollup set rolled_to = now() - interval '30 minutes'`;
    await send({ analytics: [{ project: p.num, key: p.key, wire: "posthog", event: { uuid: crypto.randomUUID(), event: "tick", distinct_hash: "a".repeat(64), session_id: null, occurred_at: Date.now(), release: "web@1", environment: "production", trace_id: null, flags: {}, props: {} } }] });
    const [w0] = await env.tsql<{ at: Date }[]>`select rolled_to as at from analytics_rollup`;
    expect((await rollupAnalytics(env.ctx, { budgetMs: 0 })).chunks).toBe(1);
    const [w1] = await env.tsql<{ at: Date }[]>`select rolled_to as at from analytics_rollup`;
    expect(w1!.at.getTime() - w0!.at.getTime()).toBe(5 * 60_000);
    expect((await rollupAnalytics(env.ctx)).chunks).toBeGreaterThanOrEqual(5);
    const [h] = await env.tsql<{ n: number }[]>`select coalesce(sum(events), 0)::int as n from analytics_hourly where project_id = ${p.id}`;
    expect(h!.n).toBe(1);
  });
});

describe("one leader run a minute across nodes (PW, P2-16)", () => {
  test("two nodes' loops in the same minute (sequential, the lock free each time): the jobs run once; 55 s later again", async () => {
    await env.tsql`delete from leader_jobs where name = ${LEADER_RUN}`;
    let runs = 0;
    const run = async () => (runs++, 2);
    expect(await telemetryLeader(env.ctx, run)).toBe(2);
    expect(await telemetryLeader(env.ctx, run)).toBeNull(); // the other node, a few seconds later
    expect(runs).toBe(1);
    // The stamp is a leader job: `telemetry drops` shows when the leader last ran (overdue when no node runs it).
    expect((await drops(env.ctx, ada, {})).jobs.find((j) => j.name === LEADER_RUN)).toMatchObject({ failures: 0, overdue: false });
    await env.tsql`update leader_jobs set last_ok_at = now() - interval '56 seconds' where name = ${LEADER_RUN}`;
    expect(await telemetryLeader(env.ctx, run)).toBe(2);
    expect(runs).toBe(2);
  });

  test("an unlock that fails (the lease connection died) does not replace the run's result (PZ)", async () => {
    await env.tsql`delete from leader_jobs where name = ${LEADER_RUN}`;
    const real = env.ctx.tsql;
    const tsql = new Proxy(real, {
      get: (t, k) => k !== "reserve" ? Reflect.get(t, k) : async () => {
        const lease = await t.reserve();
        const q = (s: TemplateStringsArray, ...v: unknown[]) => s.join("").includes("pg_advisory_unlock")
          ? (lease as any)(s, ...v).then(() => Promise.reject(new Error("connection terminated")))
          : (lease as any)(s, ...v);
        return Object.assign(q, { release: () => lease.release() });
      },
    });
    const orig = console.error;
    const logged: string[] = [];
    console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
    try {
      expect(await telemetryLeader({ ...env.ctx, tsql } as Ctx, async () => 4)).toBe(4);
    } finally {
      console.error = orig;
    }
    expect(logged).toEqual([expect.stringContaining("telemetry leader unlock: connection terminated")]);
  });
});

describe("digests across nodes (P4 C4); the run stamp counts runs that throw (QH, P2-35)", () => {
  const backdate = () => env.tsql`update leader_jobs set last_ok_at = now() - interval '56 seconds' where name = ${LEADER_RUN}`;

  test("two nodes alternating the lead: each minute's statement calls counted once, none lost or doubled", async () => {
    await env.tsql`delete from leader_jobs where name = ${LEADER_RUN}`;
    const fake = await fakeStatements(env);
    const nodes = [env.ctx, { ...env.ctx } as Ctx]; // another node: another process on the same database
    const digest = (node: Ctx, counted: number[]) => async () => {
      counted.push((await statementRows(node, "self@1", { schema: fake.schema })).reduce((a, r) => a + r.count, 0));
      return 0;
    };
    let calls = 10;
    const counted: number[] = [];
    for (const [i, n] of [0, 0, 1, 0, 1, 1, 0].entries()) {
      if (i > 0) await backdate();
      await fake.set(9, (calls += 5), calls);
      expect(await telemetryLeader(nodes[n]!, digest(nodes[n]!, counted))).toBe(0);
      expect(await telemetryLeader(nodes[1 - n]!, digest(nodes[1 - n]!, counted))).toBeNull(); // not due: the other node waits
    }
    expect(counted).toEqual([0, 5, 5, 5, 5, 5, 5]); // the first run ever only sets the baseline
  });

  test("a run that throws keeps its start time and counts on the stamp's row; the next success clears it", async () => {
    await env.tsql`delete from leader_jobs where name = ${LEADER_RUN}`;
    const orig = console.error;
    console.error = () => {};
    try {
      await expect(telemetryLeader(env.ctx, () => Promise.reject(new Error("telemetry snapshot failed")))).rejects.toThrow("telemetry snapshot failed");
      await backdate();
      await expect(telemetryLeader(env.ctx, () => Promise.reject(new Error("still failing")))).rejects.toThrow("still failing");
    } finally {
      console.error = orig;
    }
    const failing = (await drops(env.ctx, ada, {})).jobs.find((j) => j.name === LEADER_RUN)!;
    expect(failing).toMatchObject({ failures: 2, last_error: "still failing", overdue: false });
    expect(Date.now() - failing.last_ok_at!.getTime()).toBeLessThan(30_000); // the start stamp (P2-16) stays
    await backdate();
    expect(await telemetryLeader(env.ctx, async () => 1)).toBe(1);
    expect((await drops(env.ctx, ada, {})).jobs.find((j) => j.name === LEADER_RUN)).toMatchObject({ failures: 0 });
  });
});

describe("leader jobs seen when they fail or stop (PQ)", () => {
  test("a self-metric write that fails makes its job fail (pool counts), counted as a drop too", async () => {
    const failing = { ...env.ctx, tsql: new Proxy(env.ctx.tsql, { get: (t, k) => (k === "begin" ? () => Promise.reject(new Error("too many clients already")) : Reflect.get(t, k)) }) } as Ctx;
    await telemetryMinute(failing, { release: "test" });
    const jobs = (await drops(env.ctx, ada, {})).jobs;
    expect(jobs.find((j) => j.name === "pool counts")).toMatchObject({ failures: 1, last_error: "too many clients already", overdue: true });
    const [d] = await env.tsql<{ n: number }[]>`select coalesce(sum(count), 0)::int as n from ingest_drops where project_id = ${MUE_PROJECT} and reason = 'self_flush_failed'`;
    expect(d!.n).toBeGreaterThan(0);
    await telemetryMinute(env.ctx, { release: "test" });
    expect((await drops(env.ctx, ada, {})).jobs.find((j) => j.name === "pool counts")).toMatchObject({ failures: 0, overdue: false });
  });

  test("a job with no success for 5 minutes is overdue and listed first, failing or not", async () => {
    await env.tsql`insert into leader_jobs (name, last_ok_at) values ('test stopped job', now() - interval '6 minutes') on conflict (name) do update set last_ok_at = excluded.last_ok_at, failures = 0`;
    const jobs = (await drops(env.ctx, ada, {})).jobs;
    expect(jobs[0]).toMatchObject({ name: "test stopped job", failures: 0, overdue: true });
    expect(jobs.filter((j) => !j.overdue).length).toBeGreaterThan(0);
  });
});

describe("feedback flood control (PP)", () => {
  test("feedback counts on the key's minute counter: past gate_limits.key × 2 the key is told retry_after.feedback", async () => {
    const p = await project("loop-fb", "gate_limits: { key: 5 }\n");
    const a = await send({ feedback: Array.from({ length: 10 }, () => fb(p)) });
    expect(a.directives[String(p.num)]?.keys).toBeUndefined();
    const b = await send({ feedback: [fb(p)] });
    expect(b.directives[String(p.num)].keys[p.key].retry_after).toEqual({ feedback: expect.any(Number) });
    // errors and feedback share it, as they share the gate's bucket: each category the key sent is told
    const q = await project("loop-fb2", "gate_limits: { key: 5 }\n");
    const c = await send({ feedback: Array.from({ length: 6 }, () => fb(q)), events: Array.from({ length: 5 }, () => item(q.num, event({ type: "FbBoom" }))).map((x) => ({ ...x, key: q.key })) });
    expect(Object.keys(c.directives[String(q.num)].keys[q.key].retry_after).sort()).toEqual(["error", "feedback"]);
  });

  test(`a link pass reads at most the newest ${LINK_FEEDBACK_ROWS} unlinked rows: spam naming random events never grows it`, async () => {
    const p = await project("loop-link");
    await send({ events: [{ ...item(p.num, event({ type: "LinkBoom" })), key: p.key }] });
    const [e] = await env.tsql<{ event_id: string; issue_id: string }[]>`select event_id::text, issue_id from error_events where project_id = ${p.id}`;
    // A real report from before the spam, then more spam rows than one pass reads, then a real one after it.
    const row = (eventId: string, ago: number) => ({ id: `fb_link${crypto.randomUUID().replace(/-/g, "")}`, project_id: p.id, event_id: eventId, message: "x", received_at: new Date(Date.now() - ago) });
    const early = row(e!.event_id, 60_000);
    const spam = Array.from({ length: LINK_FEEDBACK_ROWS + 10 }, (_, i) => row(crypto.randomUUID(), 50_000 - i));
    const late = row(e!.event_id, 0);
    await env.tsql`insert into feedback ${env.tsql([early, ...spam, late] as never)}`;
    expect(await linkFeedback(env.ctx)).toBe(1);
    const linked = await env.tsql<{ id: string }[]>`select id from feedback where project_id = ${p.id} and issue_id is not null`;
    expect(linked.map((r) => r.id)).toEqual([late.id]);
    // Once the spam ages past the pass's window (a day), the early one links.
    await env.tsql`update feedback set received_at = now() - interval '2 days' where id = any(${spam.map((s) => s.id)})`;
    expect(await linkFeedback(env.ctx)).toBe(1);
    const [iss] = await env.tsql<{ feedback: number }[]>`select feedback from error_issues where id = ${e!.issue_id}`;
    expect(iss!.feedback).toBe(2);
  });
});

describe("analytics first seen floor (QA, P2-22)", () => {
  test("a 399-day-old occurred_at is stored inside retention (89 days back), but moves the actor's first seen at most 7 days before receipt", async () => {
    const p = await project("loop-first");
    const who = "f".repeat(64);
    const ev = (occurred_at: number, release: string) => ({ project: p.num, key: p.key, wire: "posthog", event: { uuid: crypto.randomUUID(), event: "signup", distinct_hash: who, session_id: null, occurred_at, release, environment: "production", trace_id: null, flags: {}, props: {} } });
    // The watermark never passes a still-open telemetry transaction (a self-metrics flush, say): roll until it passes.
    const rolled = async () => {
      for (let i = 0; i < 50; i++) {
        await rollupAnalytics(env.ctx);
        const [w] = await env.tsql<{ ok: boolean }[]>`
          select (select rolled_to from analytics_rollup) > (select max(received_at) from analytics_events where project_id = ${p.id}) as ok`;
        if (w!.ok) return;
        await Bun.sleep(100);
      }
      throw new Error("the rollup never passed the test's events");
    };
    await send({ analytics: [ev(Date.now(), "web@9")] });
    await rolled();
    await send({ analytics: [ev(Date.now() - 399 * 86_400_000, "web@1")] });
    await rolled();
    const [stored] = await env.tsql<{ days: number }[]>`
      select extract(epoch from now() - min(occurred_at)) / 86400 as days from analytics_events where project_id = ${p.id}`;
    // Event storage is as ingest clamps it (the project's retention, R4): still far older than the first-seen floor.
    expect(Number(stored!.days)).toBeGreaterThan(30);
    const [first] = await env.tsql<{ days: number; release: string }[]>`
      select extract(epoch from now() - occurred_at) / 86400 as days, release from analytics_actors_first where project_id = ${p.id} and distinct_hash = ${who}`;
    expect(Number(first!.days)).toBeLessThan(7.01);
    expect(Number(first!.days)).toBeGreaterThan(6.9);
  });
});

describe("feedback links bounded per project (QB, P2-23)", () => {
  test("one project's feedback spam (more than a pass reads) does not starve another project's late link", async () => {
    const spammer = await project("loop-link-spam");
    const quiet = await project("loop-link-quiet");
    await send({ events: [{ ...item(quiet.num, event({ type: "QuietBoom" })), key: quiet.key }] });
    const [e] = await env.tsql<{ event_id: string; issue_id: string }[]>`select event_id::text, issue_id from error_events where project_id = ${quiet.id}`;
    const row = (projectId: string, eventId: string, ago: number) => ({ id: `fb_qb${crypto.randomUUID().replace(/-/g, "")}`, project_id: projectId, event_id: eventId, message: "x", received_at: new Date(Date.now() - ago) });
    // The quiet project's report is older than all of the spam: an installation-wide newest-N pass would never read it.
    const real = row(quiet.id, e!.event_id, 60_000);
    const spam = Array.from({ length: LINK_FEEDBACK_ROWS * 6 }, (_, i) => row(spammer.id, crypto.randomUUID(), 50_000 - i));
    await env.tsql`insert into feedback ${env.tsql([real, ...spam] as never)}`;
    expect(await linkFeedback(env.ctx)).toBe(1);
    const [linked] = await env.tsql<{ issue_id: string }[]>`select issue_id from feedback where id = ${real.id}`;
    expect(linked!.issue_id).toBe(e!.issue_id);
  });
});
