// Telemetry P2 leader jobs (plan telemetry-p2 step 7): metric alerts as issues (transition-only), escalating issues,
// the expected-rate reopen, the canary guard (it proposes), Mue's own metrics; every transition through P1's outbox.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import type { Ctx } from "../src/server/context.ts";
import { buildApp } from "../src/server/http.ts";
import { emitTransitions, setIssueStatus, showIssue } from "../src/server/telemetry-issues.ts";
import { flagsNew, flagsSet } from "../src/server/telemetry-p2.ts";
import { alertRows, evaluateAlerts, evaluateEscalations, evaluateGuards, GUARD_MIN_USERS, judge, rollbackCommand, telemetryMinute } from "../src/server/telemetry-leader.ts";
import { poolRows, selfMetrics, statementRows } from "../src/server/telemetry-self-metrics.ts";
import { effective, evaluate, hash, validateFlag } from "../src/telemetry/flags.ts";
import { BUCKETS, bucketOf, emptyHist } from "../src/telemetry/metrics.ts";
import { defaultPolicy } from "../src/telemetry/protocol.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { apply, event, fakeStatements, gateConfig, ingest as ingestNow, item, newGate, newProject, type App, type Gate } from "./support/telemetry.ts";

/**
 * Ingest, a little later: an issue's `first_seen` is kept to the millisecond and a flag's `updated_at` to the microsecond, so
 * an event sent within the millisecond of a flag's change counts as from before it, and the guard leaves it out.
 */
const ingest: typeof ingestNow = async (...args) => {
  await Bun.sleep(2);
  return ingestNow(...args);
};

let env: TestEnv;
let app: App;
let ada: Actor;
let gate: Gate;

async function project(slug: string, policy = ""): Promise<{ id: string; num: number; key: string }> {
  const r = await newProject(env, ada, { slug, channel: "general" });
  if (policy) await apply(env, ada, { [`telemetry/${slug}.yaml`]: `issues_channel: general\n${policy}` });
  return { id: r.project.id, num: r.project.num, key: r.key.public_key };
}

const histAt = (ms: number, n: number) => {
  const h = emptyHist();
  h[bucketOf(ms)] = n;
  return h;
};

/** Route minutes `ago` minutes back (1 = the last complete minute): n requests at `ms`, `errors` of them failed. */
async function routeMinutes(projectId: string, name: string, release: string, from: number, to: number, n: number, ms: number, errors = 0) {
  for (let ago = from; ago >= to; ago--) {
    await env.tsql`
      insert into metrics_minute (project_id, minute, kind, name, release, flag, count, errors, sum, max, hist)
      values (${projectId}, date_trunc('minute', now()) - make_interval(mins => ${ago}), 'route', ${name}, ${release}, '', ${n}, ${errors}, ${n * ms}, ${ms}, ${histAt(ms, n)})
      on conflict do nothing`;
  }
}

const threadsFor = (issueId: string) => env.sql<{ id: string; channel_id: string }[]>`select id, channel_id from threads where title like ${`%${issueId}`}`;
const transitions = async (issueId: string) => [...await env.tsql<{ kind: string; emitted: boolean; from_status: string | null; to_status: string; reason: string | null }[]>`
  select kind, emitted_at is not null as emitted, from_status, to_status, reason from error_issue_transitions where issue_id = ${issueId} order by id`];
const metricIssues = (projectId: string) => env.tsql<{ id: string; fingerprint_hash: string; status: string; kind: string }[]>`
  select id, fingerprint_hash, status, kind from error_issues where project_id = ${projectId} and kind = 'metric' order by fingerprint_hash`;
const messages = async (threadId: string) => Number((await env.sql<{ n: string }[]>`select count(*) n from messages where thread_id = ${threadId}`)[0]!.n);

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  gate = await newGate(env, ada);
});
afterAll(() => env.close());

describe("judge: the alert thresholds", () => {
  const pol = defaultPolicy("x");
  const agg = (o: Partial<Parameters<typeof judge>[0][number]>) => ({ project_id: "p", kind: "route", name: "GET /a", w: true, n: 500, e: 0, mx: 10, mn: null, release: "v2", hist: histAt(10, 500), ...o });
  test("route latency: 3× the baseline's p95 fires; 1.2× does not; under min_requests nothing", () => {
    const base = agg({ w: false, n: 5000, hist: histAt(10, 5000), mx: 10 });
    expect(judge([base, agg({ hist: histAt(30, 500), mx: 30 })], pol).map((f) => f.fingerprint)).toEqual(["metric:route_latency:GET /a"]);
    expect(judge([base, agg({ hist: histAt(12, 500), mx: 12 })], pol)).toEqual([]);
    expect(judge([base, agg({ n: 50, hist: histAt(30, 50), mx: 30 })], pol)).toEqual([]);
  });
  test("route errors past error_rate_abs; vitals past their limits", () => {
    expect(judge([agg({ e: 25 })], pol).map((f) => f.type)).toEqual(["metric.route_errors"]);
    expect(judge([agg({ e: 5 })], pol)).toEqual([]);
    expect(judge([agg({ kind: "vital", name: "event_loop_p99_ms", n: 5, mx: 450 })], pol).map((f) => f.fingerprint)).toEqual(["metric:vital:event_loop_p99_ms"]);
    expect(judge([agg({ kind: "vital", name: "disk_free_pct", n: 5, mn: 4 })], pol).map((f) => f.fingerprint)).toEqual(["metric:vital:disk_free_pct"]);
    expect(judge([agg({ kind: "vital", name: "disk_free_pct", n: 5, mn: 40 })], pol)).toEqual([]);
  });
});

test("alertRows adds each bucket up over releases and minutes as unnesting every histogram does, empty buckets kept", async () => {
  const p = await project("alert-rows");
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (const release of ["v1", "v2", "v10"]) {
    for (const ago of [1, 3, 5, 6, 40, 700, 1439]) {
      for (const [kind, name] of [["route", "GET /mixed"], ["route", "GET /first-and-last"], ["vital", "event_loop_p99_ms"], ["vital", "never_seen"], ["pool", "work"]] as const) {
        const hist = emptyHist().map((_, i) => name === "never_seen" ? 0 : name === "GET /first-and-last" ? (i % (BUCKETS - 1) ? 0 : 1 + rnd(9)) : rnd(3) ? 0 : rnd(5000));
        const n = hist.reduce((x, y) => x + y, 0);
        await env.tsql`
          insert into metrics_minute (project_id, minute, kind, name, release, flag, count, errors, sum, max, hist)
          values (${p.id}, date_trunc('minute', now()) - make_interval(mins => ${ago}), ${kind}, ${name}, ${release}, '', ${n}, ${rnd(4)}, ${n * 1.5}, ${rnd(900)}, ${hist})`;
      }
    }
  }
  const [rows, unnested] = await env.tsql.begin(async (t) => [await alertRows(t), await t`
    with x as (
      select project_id, kind, name, release, minute >= date_trunc('minute', now()) - interval '5 minutes' as w, count, errors, sum, max, hist from metrics_minute
      where minute >= date_trunc('minute', now()) - interval '24 hours' and minute < date_trunc('minute', now()) and kind in ('route', 'vital')),
    s as (
      select project_id, kind, name, w, sum(count)::float8 as n, sum(errors)::float8 as e, max(max)::float8 as mx,
             min(case when count > 0 then sum / count end)::float8 as mn, max(release) as release from x group by 1, 2, 3, 4),
    h as (
      select project_id, kind, name, w, array_agg(b order by i) as hist
      from (select project_id, kind, name, w, i, sum(v)::float8 as b from x, unnest(x.hist) with ordinality as u(v, i) group by 1, 2, 3, 4, 5) y group by 1, 2, 3, 4)
    select s.*, h.hist from s join h using (project_id, kind, name, w)`] as const);
  const mine = (rs: readonly any[]) => rs.filter((r) => r.project_id === p.id).map((r) => ({ ...r })).sort((a, b) => `${a.name} ${a.w}`.localeCompare(`${b.name} ${b.w}`));
  expect(mine(rows)).toHaveLength(8); // four names (a pool's is not judged), each with its window and its baseline
  expect(mine(rows)).toEqual(mine(unnested));
  expect(mine(rows).every((r) => r.hist.length === BUCKETS)).toBe(true);
  expect(mine(rows).find((r) => r.name === "never_seen")!.hist).toEqual(emptyHist());
  await env.tsql`delete from metrics_minute where project_id = ${p.id}`;
});

describe("metric alerts are issues: new only on ok → firing, one thread, auto-resolved quietly", () => {
  test("a slow route and a failing route in v2: exactly 2 issues, 2 threads; firing on adds nothing; quiet → resolved, no thread", async () => {
    const p = await project("alerts");
    await routeMinutes(p.id, "GET /steady", "v1", 60, 6, 200, 10);
    await routeMinutes(p.id, "GET /slow", "v1", 60, 6, 200, 10);
    await routeMinutes(p.id, "POST /fail", "v1", 60, 6, 200, 10);
    // v1's steady state: nothing
    expect(await evaluateAlerts(env.ctx)).toBe(0);
    await routeMinutes(p.id, "GET /steady", "v2", 5, 1, 200, 10);
    await routeMinutes(p.id, "GET /slow", "v2", 5, 1, 200, 30);
    await routeMinutes(p.id, "POST /fail", "v2", 5, 1, 200, 10, 10);
    expect(await evaluateAlerts(env.ctx)).toBe(2);
    const issues = await metricIssues(p.id);
    expect(issues.map((i) => i.fingerprint_hash)).toEqual(["metric:route_errors:POST /fail", "metric:route_latency:GET /slow"]);
    await emitTransitions(env.ctx);
    for (const i of issues) expect(await threadsFor(i.id)).toHaveLength(1);
    // still firing next minute: no transition, no thread
    expect(await evaluateAlerts(env.ctx)).toBe(0);
    await emitTransitions(env.ctx);
    for (const i of issues) {
      expect(await threadsFor(i.id)).toHaveLength(1);
      expect((await transitions(i.id)).map((t) => t.kind)).toEqual(["new"]);
    }
    // v3 fixes both: the window goes quiet; 15 quiet minutes resolve them with an emitted transition (no thread, no message)
    await env.tsql`delete from metrics_minute where project_id = ${p.id} and release = 'v2'`;
    await env.tsql`update error_issues set last_seen = now() - interval '16 minutes' where project_id = ${p.id} and kind = 'metric'`;
    const before = await Promise.all(issues.map(async (i) => messages((await threadsFor(i.id))[0]!.id)));
    expect(await evaluateAlerts(env.ctx)).toBe(0);
    await emitTransitions(env.ctx);
    for (const [n, i] of issues.entries()) {
      expect((await transitions(i.id)).map((t) => [t.kind, t.emitted])).toEqual([["new", true], ["resolved", true]]);
      expect(await threadsFor(i.id)).toHaveLength(1);
      expect(await messages((await threadsFor(i.id))[0]!.id)).toBe(before[n]!);
    }
    expect((await metricIssues(p.id)).every((i) => i.status === "resolved")).toBe(true);
  });

  test("firing again after the resolve: regressed, one message on its still-open thread", async () => {
    const p = await project("alerts-again");
    await routeMinutes(p.id, "GET /x", "v1", 60, 6, 200, 10);
    await routeMinutes(p.id, "GET /x", "v2", 5, 1, 200, 40);
    expect(await evaluateAlerts(env.ctx)).toBe(1);
    await emitTransitions(env.ctx);
    const [iss] = await metricIssues(p.id);
    await env.tsql`update error_issues set status = 'resolved' where id = ${iss!.id}`;
    const th = (await threadsFor(iss!.id))[0]!;
    const n = await messages(th.id);
    expect(await evaluateAlerts(env.ctx)).toBe(1);
    await emitTransitions(env.ctx);
    expect((await transitions(iss!.id)).map((t) => t.kind)).toEqual(["new", "regressed"]);
    expect(await threadsFor(iss!.id)).toHaveLength(1);
    expect(await messages(th.id)).toBe(n + 1);
  });

  test("a regression clears the fix releases of the resolve it ends", async () => {
    const p = await project("alerts-fixed");
    await routeMinutes(p.id, "GET /z", "v1", 60, 6, 200, 10);
    await routeMinutes(p.id, "GET /z", "v2", 5, 1, 200, 40);
    await evaluateAlerts(env.ctx);
    const [iss] = await metricIssues(p.id);
    await setIssueStatus(env.ctx, ada, iss!.id, "resolve", { release: "v3" });
    const fixes = async () => (await env.tsql`select 1 from release_fixes where issue_id = ${iss!.id}`).length;
    expect(await fixes()).toBe(1);
    expect(await evaluateAlerts(env.ctx)).toBe(1);
    expect((await transitions(iss!.id)).map((t) => t.kind)).toEqual(["new", "resolved", "regressed"]);
    expect(await fixes()).toBe(0);
  });

  test("alerts.channel routes metric threads to their own channel", async () => {
    await apply(env, ada, { "channels/ops-alerts/channel.yaml": "schema: 1\nid: ch_opsalerts\ntitle: Ops alerts\n" });
    const p = await project("alerts-chan", "alerts: { channel: ops-alerts }\n");
    await routeMinutes(p.id, "GET /y", "v1", 60, 6, 200, 10);
    await routeMinutes(p.id, "GET /y", "v2", 5, 1, 200, 50);
    await evaluateAlerts(env.ctx);
    await emitTransitions(env.ctx);
    const [iss] = await metricIssues(p.id);
    expect((await threadsFor(iss!.id))[0]!.channel_id).toBe("ch_opsalerts");
  });
});

describe("escalating and the expected rate", () => {
  test("an open issue a day old at 10× its week's hourly mean: one escalating message on its thread, at most once a day", async () => {
    const p = await project("esc", "escalate: { factor: 10, min_events: 100 }\n");
    await ingest(app, gate, [item(p.num, event({ type: "Esc" }))]);
    await emitTransitions(env.ctx);
    const [iss] = await env.tsql<{ id: string }[]>`select id from error_issues where project_id = ${p.id}`;
    await env.tsql`update error_issues set first_seen = now() - interval '3 days', last_seen = now() where id = ${iss!.id}`;
    for (let h = 1; h <= 48; h++) await env.tsql`insert into error_issue_hourly (issue_id, hour, events) values (${iss!.id}, date_trunc('hour', now()) - make_interval(hours => ${h}), 2) on conflict do nothing`;
    await env.tsql`update error_issue_hourly set events = 150 where issue_id = ${iss!.id} and hour = date_trunc('hour', now())`;
    const th = (await threadsFor(iss!.id))[0]!;
    const n = await messages(th.id);
    expect(await evaluateEscalations(env.ctx)).toBe(1);
    expect(await evaluateEscalations(env.ctx)).toBe(0);
    await emitTransitions(env.ctx);
    expect((await transitions(iss!.id)).at(-1)).toMatchObject({ kind: "escalating", emitted: true, from_status: "open", to_status: "open" });
    expect(await messages(th.id)).toBe(n + 1);
    expect(await threadsFor(iss!.id)).toHaveLength(1);
  });

  test("errors expect --below 10/h, then 50 events this hour: reopened as escalating (above expected rate)", async () => {
    const p = await project("expect");
    await ingest(app, gate, [item(p.num, event({ type: "Exp" }))]);
    const [iss] = await env.tsql<{ id: string }[]>`select id from error_issues where project_id = ${p.id}`;
    const r = await setIssueStatus(env.ctx, ada, iss!.id, "expect", { below: "10/h" });
    expect(r.issue.expected_rate).toBe(10);
    expect(await evaluateEscalations(env.ctx)).toBe(0);
    await ingest(app, gate, Array.from({ length: 50 }, () => item(p.num, event({ type: "Exp" }))));
    expect(await evaluateEscalations(env.ctx)).toBe(1);
    const t = (await transitions(iss!.id)).at(-1)!;
    expect(t).toMatchObject({ kind: "escalating", from_status: "expected", to_status: "open" });
    expect(t.reason).toContain("above expected rate");
    const [now] = await env.tsql<{ status: string; expected_rate: number | null }[]>`select status, expected_rate from error_issues where id = ${iss!.id}`;
    expect(now).toEqual({ status: "open", expected_rate: null });
  });
});

/** An error event the gate stamped with its own flag evaluation (`flags_stamped`), from user `user`. */
let users = 0;
const stamped = (num: number, type: string, result: boolean | string, o: { environment?: string; user?: string } = {}) =>
  ({ ...item(num, { ...event({ type, environment: o.environment ?? "production", user: o.user ?? `u${++users}` }), contexts: { flags: { values: [{ flag: "checkout", result }] } } } as never), flags_stamped: true as const });

/** A flag's config as gates serve it, and the guard's mark: the guard must never change the first three. */
const flagState = async (id: string) => (await env.tsql<{ rollout: number; environments: unknown; version: number; guard_version: number | null; changes: number }[]>`
  select rollout, environments, version, guard_version, (select count(*)::int from feature_flag_changes c where c.flag_id = f.id) as changes from feature_flags f where id = ${id}`)[0]!;

describe("the canary guard proposes (Fable P2-10)", () => {
  test("a guarded 50 % flag and an error loop from flag=on users: one guard proposal naming the command, once; the flag untouched", async () => {
    const p = await project("guard");
    const flagId = `ff_guard${Date.now()}`;
    await env.tsql`insert into feature_flags (id, project_id, key, rollout, guard) values (${flagId}, ${p.id}, 'checkout', 50, ${env.tsql.json({ issue_events: 5, window_minutes: 10 } as never)})`;
    await ingest(app, gate, [...Array.from({ length: 3 }, () => stamped(p.num, "CheckoutBoom", true)), ...Array.from({ length: 8 }, () => stamped(p.num, "Other", false))]);
    expect(await evaluateGuards(env.ctx)).toBe(0);
    await ingest(app, gate, Array.from({ length: 3 }, () => stamped(p.num, "CheckoutBoom", true)));
    expect(await evaluateGuards(env.ctx)).toBe(1);
    expect(await evaluateGuards(env.ctx)).toBe(0);
    // Marked proposed on version 1; the rollout, the version and the change log are as they were.
    expect(await flagState(flagId)).toEqual({ rollout: 50, environments: {}, version: 1, guard_version: 1, changes: 0 });
    const [boom] = await env.tsql<{ id: string }[]>`select id from error_issues where project_id = ${p.id} and type = 'CheckoutBoom'`;
    const guards = (await transitions(boom!.id)).filter((t) => t.kind === "guard");
    expect(guards).toHaveLength(1);
    expect(guards[0]!.reason).toContain("rollback of checkout proposed (now 50 %; nothing was changed)");
    expect(guards[0]!.reason).toContain("`mue flags set checkout --project guard --off`");
    await emitTransitions(env.ctx);
    const [th] = await threadsFor(boom!.id);
    const [msg] = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${th!.id} order by created_at desc limit 1`;
    expect(msg!.body).toContain("**Rollback proposed**");
    expect(msg!.body).toContain("mue flags set checkout --project guard --off");
    // the gate's next config still serves 50 %
    const c = (await (await gateConfig(app, gate)).json()) as { projects: { slug: string; flags: { key: string; rollout: number; version: number }[] }[] };
    expect(c.projects.find((x) => x.slug === "guard")!.flags[0]).toMatchObject({ key: "checkout", rollout: 50, version: 1 });
    // A change by a person re-arms the guard on the new version (counting what comes after it: a new issue).
    await env.tsql`update feature_flags set rollout = 40, version = 2, updated_at = now() where id = ${flagId}`;
    await ingest(app, gate, Array.from({ length: 6 }, () => stamped(p.num, "CheckoutBoom2", true)));
    expect(await evaluateGuards(env.ctx)).toBe(1);
    expect(await flagState(flagId)).toMatchObject({ rollout: 40, version: 2, guard_version: 2 });
    // Confirmed with --off (version 3): an off flag is no canary, nothing more is proposed; nor where an override turns it off.
    await env.tsql`update feature_flags set enabled = false, version = 3, updated_at = now() where id = ${flagId}`;
    await ingest(app, gate, Array.from({ length: 6 }, () => stamped(p.num, "CheckoutBoom3", true)));
    expect(await evaluateGuards(env.ctx)).toBe(0);
    await env.tsql`update feature_flags set enabled = true, environments = ${env.tsql.json({ production: { enabled: false } } as never)}, version = 4 where id = ${flagId}`;
    expect(await evaluateGuards(env.ctx)).toBe(0);
  });
});

describe("forged guard trips (PE, Fable P2-2)", () => {
  const guarded = async (slug: string) => {
    const p = await project(slug);
    await env.tsql`insert into feature_flags (id, project_id, key, rollout, guard) values (${`ff_${slug}${Date.now()}`}, ${p.id}, 'checkout', 50, ${env.tsql.json({ issue_events: 5, window_minutes: 10 } as never)})`;
    return p;
  };

  test("client-claimed flags (not stamped by the gate) never count, from any number of users", async () => {
    const p = await guarded("guard-forged");
    const claimed = () => item(p.num, { ...event({ type: "ForgedBoom", user: `f${++users}` }), contexts: { flags: { values: [{ flag: "checkout", result: true }] } } } as never);
    await ingest(app, gate, Array.from({ length: 30 }, claimed));
    expect(await evaluateGuards(env.ctx)).toBe(0);
  });

  test(`stamped events from fewer than ${GUARD_MIN_USERS} distinct users never fire; one more user does`, async () => {
    const p = await guarded("guard-one-user");
    await ingest(app, gate, Array.from({ length: 30 }, (_, i) => stamped(p.num, "OneUserBoom", true, { user: i % 2 ? "mallory" : "trudy" })));
    expect(await evaluateGuards(env.ctx)).toBe(0);
    // Users are counted among stored events, across the window's issues (this one is past its per-minute store cap).
    await ingest(app, gate, [stamped(p.num, "ThirdUserBoom", true, { user: "victor" })]);
    expect(await evaluateGuards(env.ctx)).toBe(1);
  });

  test("the Opus probe: three ids the flag is on for, found offline from the public hash, sent as the user: a proposal, never a rollback", async () => {
    const p = await guarded("guard-probe");
    const [f] = await env.tsql<{ id: string }[]>`select id from feature_flags where project_id = ${p.id}`;
    // PostHog's bucket: sha1("<key>.<id>"), public; anyone finds ids a 50 % flag is on for.
    const on: string[] = [];
    for (let i = 0; on.length < GUARD_MIN_USERS; i++) if ((await hash("checkout", `forged${i}`)) < 0.5) on.push(`forged${i}`);
    for (const id of on) expect((await evaluate(validateFlag({ key: "checkout", rollout: 50 }), { distinct_id: id })).value).toBe(true);
    // ≥ issue_events (5) errors with those ids as `user.id`: the gate's own evaluation stamps them on (as here).
    await ingest(app, gate, Array.from({ length: 6 }, (_, i) => stamped(p.num, "ProbeBoom", true, { user: on[i % on.length]! })));
    expect(await evaluateGuards(env.ctx)).toBe(1);
    expect(await flagState(f!.id)).toEqual({ rollout: 50, environments: {}, version: 1, guard_version: 1, changes: 0 });
    const [boom] = await env.tsql<{ id: string }[]>`select id from error_issues where project_id = ${p.id} and type = 'ProbeBoom'`;
    expect((await transitions(boom!.id)).filter((t) => t.kind === "guard")).toHaveLength(1);
    await emitTransitions(env.ctx);
    expect(await threadsFor(boom!.id)).toHaveLength(1);
  });
});

describe("alerts.channel authority (review low security-telemetry-alerts-channel-authority)", () => {
  test("those who may post in the alerts channel change the metric issue its thread suggests; readers there only read it", async () => {
    await apply(env, ada, {
      "people/members/olga.yaml": "id: mb_alolga\nname: Olga\nkind: human\nrole: member\nteams: [people]\n",
      "people/members/rita.yaml": "id: mb_alrita\nname: Rita\nkind: human\nrole: member\nteams: [people]\n",
      "channels/al-issues/channel.yaml": "schema: 1\nid: ch_alissues\ntitle: Issues\naccess:\n  grants:\n    read: []\n    post: []\n",
      "channels/al-alerts/channel.yaml": "schema: 1\nid: ch_alalerts\ntitle: Alerts\naccess:\n  grants:\n    read: [member:olga, member:rita]\n    post: [member:olga]\n",
    });
    const r = await newProject(env, ada, { slug: "al-auth", channel: "al-issues" });
    await apply(env, ada, { "telemetry/al-auth.yaml": "issues_channel: al-issues\nalerts: { channel: al-alerts }\n" });
    await routeMinutes(r.project.id, "GET /z", "v1", 60, 6, 200, 10);
    await routeMinutes(r.project.id, "GET /z", "v2", 5, 1, 200, 60);
    await evaluateAlerts(env.ctx);
    const [iss] = await metricIssues(r.project.id);
    const olga: Actor = { memberId: "mb_alolga", sessionKind: "cli" };
    const rita: Actor = { memberId: "mb_alrita", sessionKind: "cli" };
    expect((await showIssue(env.ctx, rita, iss!.id)).issue.id).toBe(iss!.id);
    await expect(setIssueStatus(env.ctx, rita, iss!.id, "resolve", { next: true })).rejects.toThrow(/posting/);
    await setIssueStatus(env.ctx, olga, iss!.id, "resolve", { next: true });
    expect((await metricIssues(r.project.id))[0]!.status).toBe("resolved");
  });
});

describe("the canary guard per environment and past the store cap (review M6, M7)", () => {
  const on = (num: number, environment: string, type = "EnvBoom") => stamped(num, type, true, { environment });

  test("base 10 %, production 20 %: production's errors trip it, the proposal names both scopes, no scope changed", async () => {
    const p = await project("guard-env");
    const flagId = `ff_genv${Date.now()}`;
    await env.tsql`insert into feature_flags (id, project_id, key, rollout, environments, guard)
                   values (${flagId}, ${p.id}, 'checkout', 10, ${env.tsql.json({ production: { rollout: 20 }, staging: { rollout: 100 } } as never)}, ${env.tsql.json({ issue_events: 5, window_minutes: 10 } as never)})`;
    // Staging is fully rolled out: not a canary, its errors do not count.
    await ingest(app, gate, Array.from({ length: 8 }, () => on(p.num, "staging", "StagingBoom")));
    expect(await evaluateGuards(env.ctx)).toBe(0);
    await ingest(app, gate, Array.from({ length: 6 }, () => on(p.num, "production")));
    expect(await evaluateGuards(env.ctx)).toBe(1);
    const [f] = await env.tsql<{ rollout: number; environments: Record<string, { rollout?: number }>; version: number }[]>`select rollout, environments, version from feature_flags where id = ${flagId}`;
    const def = validateFlag({ key: "checkout", rollout: Number(f!.rollout), environments: f!.environments });
    expect([effective(def, "production").rollout, effective(def, null).rollout, effective(def, "staging").rollout, f!.version]).toEqual([20, 10, 100, 1]);
    expect((await flagState(flagId)).changes).toBe(0);
    const [boom] = await env.tsql<{ id: string }[]>`select id from error_issues where project_id = ${p.id} and type = 'EnvBoom'`;
    const reason = (await transitions(boom!.id)).find((t) => t.kind === "guard")!.reason!;
    expect(reason).toContain("now 10 %, 20 % in production");
    // PX: the base off and the canary override off; staging, fully rolled out, restated (`--env` replaces). QE (P2-32):
    // staging inherits `enabled` from the base that `--off` turns off, so it is restated on, as it serves now.
    const named = reason.match(/`mue flags set (\S+) --project (\S+) (.+)`/)!;
    expect(named[3]).toBe("--off --env production:off --env staging:on:100");
    // Confirmed as named (the CLI's `--env <env>:on|off[:<rollout>]` parse): only the canaries stop serving.
    const args = named[3]!.split(" ");
    const environments = Object.fromEntries(args.flatMap((x, i) => (args[i - 1] === "--env" ? [x.split(":")] : []))
      .map(([e, state, rollout]) => [e, { ...(state ? { enabled: state === "on" } : {}), ...(rollout !== undefined ? { rollout: Number(rollout) } : {}) }]));
    const applied = (await flagsSet(env.ctx, ada, "guard-env", "checkout", { enabled: !args.includes("--off"), environments })).flag;
    expect([null, "production", "staging"].map((e) => effective(applied, e))).toEqual([
      { enabled: false, rollout: 10 }, { enabled: false, rollout: 10 }, { enabled: true, rollout: 100 },
    ]);
  });

  test("QE (P2-32): with the base untouched (an override-only canary), an inheriting override is restated as it is", () => {
    const f = { enabled: true, rollout: 0, environments: { production: { rollout: 30 }, staging: { rollout: 100 }, dev: { enabled: false } } };
    expect(rollbackCommand("checkout", "p", f)).toBe("mue flags set checkout --project p --env production:off --env staging::100 --env dev:off");
    // The base a canary: every override that inherits `enabled` says what it serves now.
    expect(rollbackCommand("checkout", "p", { ...f, rollout: 10 })).toBe("mue flags set checkout --project p --off --env production:off --env staging:on:100 --env dev:off");
  });

  test("QG (P2-34): a flag changed between the scan and the write is not proposed from the count for its old version", async () => {
    const p = await project("guard-stale");
    const flagId = `ff_gstale${Date.now()}`;
    await env.tsql`insert into feature_flags (id, project_id, key, rollout, guard)
                   values (${flagId}, ${p.id}, 'checkout', 50, ${env.tsql.json({ issue_events: 5, window_minutes: 10 } as never)})`;
    await ingest(app, gate, Array.from({ length: 6 }, () => on(p.num, "production", "StaleBoom")));
    // A member's `flags set` lands after the scan read version 1, before the guard's transaction locks the row.
    let bumped = false;
    const tsql = new Proxy(env.ctx.tsql, {
      get: (real, k) => k !== "begin" ? Reflect.get(real, k) : (fn: (t: unknown) => unknown) => real.begin(async (t) => {
        const q = async (strings: TemplateStringsArray, ...v: unknown[]) => {
          if (!bumped && strings.join("?").includes("for update") && v[0] === flagId) {
            bumped = true;
            await env.tsql`update feature_flags set version = version + 1, rollout = 40, updated_at = now() where id = ${flagId}`;
          }
          return (t as any)(strings, ...v);
        };
        return fn(q);
      }),
    });
    expect(await evaluateGuards({ ...env.ctx, tsql } as Ctx)).toBe(0);
    expect(bumped).toBe(true);
    expect(await flagState(flagId)).toMatchObject({ rollout: 40, version: 2, guard_version: null });
    const [boom] = await env.tsql<{ id: string }[]>`select id from error_issues where project_id = ${p.id} and type = 'StaleBoom'`;
    expect((await transitions(boom!.id)).filter((t) => t.kind === "guard")).toEqual([]);
  });

  test("an override-only canary (base 0 %, production 30 %) is guarded too", async () => {
    const p = await project("guard-env-only");
    const flagId = `ff_gonly${Date.now()}`;
    await env.tsql`insert into feature_flags (id, project_id, key, rollout, environments, guard)
                   values (${flagId}, ${p.id}, 'checkout', 0, ${env.tsql.json({ production: { rollout: 30 } } as never)}, ${env.tsql.json({ issue_events: 5, window_minutes: 10 } as never)})`;
    await ingest(app, gate, Array.from({ length: 6 }, () => on(p.num, "production")));
    expect(await evaluateGuards(env.ctx)).toBe(1);
    expect(await flagState(flagId)).toMatchObject({ rollout: 0, environments: { production: { rollout: 30 } }, version: 1, guard_version: 1 });
    // PX: only the override serves, so the command turns it off and leaves the base (0 %) alone.
    const [boom] = await env.tsql<{ id: string }[]>`select id from error_issues where project_id = ${p.id} and type = 'EnvBoom'`;
    expect((await transitions(boom!.id)).find((t) => t.kind === "guard")!.reason).toContain("`mue flags set checkout --project guard-env-only --env production:off`");
  });

  test("PY (P2-18): a change re-arms the guard but errors from before it never propose again; new ones after it do", async () => {
    const p = await project("guard-rearm");
    await flagsNew(env.ctx, ada, "guard-rearm", { key: "checkout", rollout: 50, guard: { issue_events: 5, window_minutes: 10 } });
    await ingest(app, gate, Array.from({ length: 6 }, () => stamped(p.num, "RearmBoom", true)));
    expect(await evaluateGuards(env.ctx)).toBe(1);
    // Confirmed with a lower rollout, then a description edit: each a new version, no new errors, nothing proposed.
    await flagsSet(env.ctx, ada, "guard-rearm", "checkout", { rollout: 5 });
    expect(await evaluateGuards(env.ctx)).toBe(0);
    await flagsSet(env.ctx, ada, "guard-rearm", "checkout", { description: "checkout v2" });
    expect(await evaluateGuards(env.ctx)).toBe(0);
    // The issue first seen before the change keeps erroring: judged on the version before, not counted again.
    await ingest(app, gate, Array.from({ length: 6 }, () => stamped(p.num, "RearmBoom", true)));
    expect(await evaluateGuards(env.ctx)).toBe(0);
    // A new issue after the change counts.
    await ingest(app, gate, Array.from({ length: 6 }, () => stamped(p.num, "RearmBoom2", true)));
    expect(await evaluateGuards(env.ctx)).toBe(1);
  });

  test("a threshold above the per-minute store cap still fires: events are counted, not stored rows", async () => {
    const p = await project("guard-cap");
    const flagId = `ff_gcap${Date.now()}`;
    await env.tsql`insert into feature_flags (id, project_id, key, rollout, guard) values (${flagId}, ${p.id}, 'checkout', 50, ${env.tsql.json({ issue_events: 30, window_minutes: 5 } as never)})`;
    await ingest(app, gate, Array.from({ length: 40 }, () => on(p.num, "production", "LoopBoom")));
    const [stored] = await env.tsql<{ n: number }[]>`select count(*)::int as n from error_events where project_id = ${p.id}`;
    expect(stored!.n).toBeLessThan(30);
    expect(await evaluateGuards(env.ctx)).toBe(1);
  });
});

describe("metric issues honour ignore and the expected rate (review M8)", () => {
  const fireRoute = async (id: string, name: string) => {
    await routeMinutes(id, name, "v1", 60, 6, 200, 10);
    await routeMinutes(id, name, "v2", 5, 1, 200, 10, 50);
  };

  test("an ignore --for that ran out, or an ignore --events reached, reopens on the next firing (quietly, as ingest does)", async () => {
    const p = await project("metric-ignore");
    await fireRoute(p.id, "GET /a");
    await fireRoute(p.id, "GET /b");
    await evaluateAlerts(env.ctx);
    const [a, b] = await metricIssues(p.id);
    await env.tsql`update error_issues set status = 'ignored', ignored_until = now() + interval '1 hour' where id = ${a!.id}`;
    await env.tsql`update error_issues set status = 'ignored', ignored_events = events + 2 where id = ${b!.id}`;
    await evaluateAlerts(env.ctx);
    expect((await metricIssues(p.id)).map((i) => i.status)).toEqual(["ignored", "ignored"]);
    await env.tsql`update error_issues set ignored_until = now() - interval '1 second' where id = ${a!.id}`;
    await evaluateAlerts(env.ctx);
    expect((await metricIssues(p.id)).map((i) => i.status)).toEqual(["open", "open"]);
    expect((await transitions(a!.id)).at(-1)).toMatchObject({ kind: "reopened", from_status: "ignored", to_status: "open", emitted: true, reason: "the ignore period ended" });
    expect((await transitions(b!.id)).at(-1)).toMatchObject({ kind: "reopened", reason: "the ignore's event count was reached" });
  });

  test("an expected metric issue firing past its expected rate this hour reopens (escalating)", async () => {
    const p = await project("metric-expected");
    await fireRoute(p.id, "GET /c");
    await evaluateAlerts(env.ctx);
    const [iss] = await metricIssues(p.id);
    await env.tsql`update error_issues set status = 'expected', expected_rate = 1 where id = ${iss!.id}`;
    await evaluateAlerts(env.ctx);
    expect(await evaluateEscalations(env.ctx)).toBe(1);
    expect((await transitions(iss!.id)).at(-1)).toMatchObject({ kind: "escalating", from_status: "expected", to_status: "open" });
  });
});

describe("Mue's own metrics", () => {
  test("route RED by route template, vitals, pools; telemetry's own routes left out", async () => {
    const m = selfMetrics(env.ctx, { release: "self@1", timer: false, home: process.env["TMPDIR"] ?? "/var/tmp" });
    const instrumented = buildApp(env.ctx, { metrics: m });
    for (let i = 0; i < 3; i++) await instrumented.fetch(new Request("http://test/v1/threads/th_nope"));
    await instrumented.fetch(new Request("http://test/v1/telemetry/ingest", { method: "POST", body: "{}" }));
    await Bun.sleep(250); // the event-loop sampler fires every 100 ms
    await m.flush(Date.now());
    m.stop();
    const rows = await env.tsql<{ kind: string; name: string; count: string; release: string }[]>`
      select kind, name, sum(count)::text as count, release from metrics_minute where project_id = 'tp_mue' and release = 'self@1' group by 1, 2, 4 order by 1, 2`;
    const routes = rows.filter((r) => r.kind === "route");
    expect(routes.map((r) => r.name)).toEqual(["GET /v1/threads/:id"]);
    expect(routes[0]!.count).toBe("3");
    expect(rows.filter((r) => r.kind === "vital").map((r) => r.name)).toEqual(expect.arrayContaining(["cpu_pct", "event_loop_p99_ms", "rss_mb", "disk_free_pct"]));
    const pools = await poolRows(env.ctx, "self@1");
    expect(pools.length).toBeGreaterThan(0);
    expect(pools.every((r) => r.kind === "pool" && /^mue-(work|telemetry):/.test(r.name))).toBe(true);
  });

  test("pg_stat_statements absent: recorded unavailable once, the rest of the minute runs", async () => {
    const orig = console.error;
    const logged: string[] = [];
    console.error = (...a: unknown[]) => void logged.push(String(a[0]));
    try {
      expect(await statementRows(env.ctx, "self@1")).toEqual([]);
      expect(await statementRows(env.ctx, "self@1")).toEqual([]);
      expect(await telemetryMinute(env.ctx, { release: "self@1" })).toBeGreaterThanOrEqual(0);
    } finally {
      console.error = orig;
    }
    const installed = (await env.tsql`select 1 from pg_extension where extname = 'pg_stat_statements'`).length > 0;
    if (!installed) expect(logged.filter((l) => l.includes("pg_stat_statements unavailable"))).toHaveLength(1);
  });

  test("pg_stat_statements created after Mue started: digests begin without a restart; each absence reported once", async () => {
    const fake = await fakeStatements(env);
    await fake.set(42, 15, 30);
    const ctx = { ...env.ctx } as Ctx;
    let schema = "digest_missing"; // no view there: the extension is absent
    const orig = console.error;
    const logged: string[] = [];
    console.error = (...a: unknown[]) => void logged.push(String(a[0]));
    try {
      expect(await statementRows(ctx, "self@1", { schema })).toEqual([]);
      expect(await statementRows(ctx, "self@1", { schema })).toEqual([]);
      schema = fake.schema; // an admin ran `create extension pg_stat_statements`
      expect(await statementRows(ctx, "self@1", { schema })).toEqual([]); // the first snapshot is the baseline
      await fake.set(42, 20, 40);
      expect(await statementRows(ctx, "self@1", { schema })).toEqual([expect.objectContaining({ kind: "db", name: "42", count: 5 })]);
      schema = "digest_missing";
      expect(await statementRows(ctx, "self@1", { schema })).toEqual([]);
    } finally {
      console.error = orig;
    }
    expect(logged.filter((l) => l.includes("pg_stat_statements unavailable"))).toHaveLength(2);
  });

  test("a statement reset counts its whole count, as does a statement new since the snapshot; no change, no row", async () => {
    const fake = await fakeStatements(env);
    const o = { schema: fake.schema };
    await fake.set(7, 100, 200);
    expect(await statementRows(env.ctx, "self@1", o)).toEqual([]); // the first snapshot ever: the baseline
    await fake.set(7, 105, 210);
    expect(await statementRows(env.ctx, "self@1", o)).toEqual([expect.objectContaining({ name: "7", count: 5 })]);
    await fake.set(7, 3, 6); // pg_stat_statements_reset(), then 3 calls
    await fake.set(8, 2, 4); // a statement first seen since
    const rows = await statementRows(env.ctx, "self@1", o);
    expect(rows.map((r) => [r.name, r.count, Math.round(r.sum)])).toEqual([["7", 3, 6], ["8", 2, 4]]);
    expect(await statementRows(env.ctx, "self@1", o)).toEqual([]);
  });

  test("P4-6 a leader gap: a snapshot older than 5 minutes only re-baselines (no digest rows booked); the next minute counts again", async () => {
    const fake = await fakeStatements(env);
    const o = { schema: fake.schema };
    await fake.set(9, 100, 200);
    expect(await statementRows(env.ctx, "self@1", o)).toEqual([]); // the baseline
    await env.tsql`update db_statements set seen_at = now() - interval '6 minutes'`; // no node led for 6 minutes
    await fake.set(9, 400, 800);
    expect(await statementRows(env.ctx, "self@1", o)).toEqual([]); // the gap's 300 calls are not this minute's
    expect((await env.tsql<{ calls: string }[]>`select calls::text from db_statements where queryid = '9'`)[0]!.calls).toBe("400");
    await fake.set(9, 404, 808);
    expect(await statementRows(env.ctx, "self@1", o)).toEqual([expect.objectContaining({ name: "9", count: 4 })]);
  });

  test("P4-5 db_statements is pruned: a row the view no longer holds goes once unseen for the metrics' retention (14 days); rows the view holds stay", async () => {
    const fake = await fakeStatements(env);
    const o = { schema: fake.schema };
    await fake.set(10, 1, 1);
    await fake.set(11, 1, 1);
    await statementRows(env.ctx, "self@1", o);
    await env.sql`delete from digest_fake.pg_stat_statements where queryid in (10, 11)`; // evicted from the view
    await fake.set(12, 1, 1);
    await env.tsql`update db_statements set seen_at = now() - interval '15 days' where queryid = '10'`;
    await env.tsql`update db_statements set seen_at = now() - interval '13 days' where queryid = '11'`;
    await statementRows(env.ctx, "self@1", o);
    expect((await env.tsql<{ queryid: string }[]>`select queryid from db_statements order by 1`).map((r) => r.queryid)).toEqual(["11", "12"]);
  });

  test("an unchanged statement's row is not rewritten every minute, only once a day; a changed one is", async () => {
    const fake = await fakeStatements(env);
    const o = { schema: fake.schema };
    const versions = async () =>
      Object.fromEntries((await env.tsql<{ queryid: string; v: string }[]>`select queryid, ctid::text || ':' || xmin::text as v from db_statements`).map((r) => [r.queryid, r.v]));
    for (const id of [20, 21, 22]) await fake.set(id, 1, 1);
    await statementRows(env.ctx, "self@1", o);
    await env.tsql`update db_statements set seen_at = now() - interval '23 hours' where queryid = '20'`;
    await env.tsql`update db_statements set seen_at = now() - interval '25 hours' where queryid = '21'`;
    const before = await versions();
    await fake.set(22, 3, 5);
    expect(await statementRows(env.ctx, "self@1", o)).toEqual([expect.objectContaining({ name: "22", count: 2 })]);
    const after = await versions();
    expect(after["20"]).toBe(before["20"]!);
    expect(after["21"]).not.toBe(before["21"]!);
    expect(after["22"]).not.toBe(before["22"]!);
    const fresh = await env.tsql<{ queryid: string }[]>`select queryid from db_statements where seen_at > now() - interval '1 minute' order by 1`;
    expect(fresh.map((r) => r.queryid)).toEqual(["21", "22"]);
  });

  test("a row from before 0058 (no `seen_at`) is pruned by its `first_seen` once the view no longer holds it; one the view holds stays", async () => {
    const fake = await fakeStatements(env);
    await env.tsql`insert into db_statements (queryid, query, first_seen) values
      ('30', 'select 30', now() - interval '15 days'), ('31', 'select 31', now() - interval '15 days'), ('32', 'select 32', now() - interval '13 days')`;
    await fake.set(31, 1, 1);
    await statementRows(env.ctx, "self@1", { schema: fake.schema });
    expect((await env.tsql<{ queryid: string }[]>`select queryid from db_statements order by 1`).map((r) => r.queryid)).toEqual(["31", "32"]);
  });

  test("a statement carrying a password or a verifier keeps its counts, never its text; a row stored with it is cleared, extension or not", async () => {
    const fake = await fakeStatements(env);
    const o = { schema: fake.schema };
    const carrying = [
      "CREATE ROLE mue_x LOGIN PASSWORD 'SCRAM-SHA-256$4096:c2FsdA==$leaked:leaked'",
      "ALTER ROLE mue_x PASSWORD 'SCRAM-SHA-256$4096:c2FsdA==$leaked:leaked'",
      "ALTER USER postgres PASSWORD 'SCRAM-SHA-256$4096:c2FsdA==$leaked:leaked'", // psql's \password
      "alter role mue_x\n  with encrypted password/* */'leaked'",
      `create role mue_x login password 'leaked' -- ${"x".repeat(9000)}`,
      `create role mue_x /* ${"x".repeat(9000)} */ password 'leaked'`,
      "do $$ begin execute format('alter role x set y = %L', 'SCRAM-SHA-256$4096:leaked'); end $$",
      "create subscription s connection 'postgres://u:leaked@h/db' publication p",
    ];
    const texts = async () => (await env.tsql<{ queryid: string; query: string }[]>`select queryid, query from db_statements order by queryid::int`).map((r) => r.query);
    await fake.set(40, 1, 1);
    for (const [i, q] of carrying.entries()) await fake.set(41 + i, 1, 1, q);
    await statementRows(env.ctx, "self@1", o);
    const withheld = "(text withheld: it carries a credential)";
    expect(await texts()).toEqual(["select 40", ...carrying.map(() => withheld)]);
    await fake.set(41, 3, 5, carrying[0]);
    expect(await statementRows(env.ctx, "self@1", o)).toEqual([expect.objectContaining({ name: "41", count: 2 })]);
    // Stored by a release from before the rule: unchanged in the view, gone from it, or the extension gone altogether.
    await env.tsql`update db_statements set query = ${carrying[1]!} where queryid = '42'`;
    await env.tsql`insert into db_statements (queryid, query, calls, ms, seen_at) values ('60', ${carrying[3]!}, 1, 1, now())`;
    await statementRows(env.ctx, "self@1", { schema: "digest_missing" });
    expect(await texts()).toEqual(["select 40", ...carrying.map(() => withheld), withheld]);
  });

  test("pg_stat_statements is read from its extension's schema, not the telemetry pool's search_path", async () => {
    // The test cluster cannot preload the library, but the view still resolves: reading it then fails on the preload,
    // not on "relation does not exist" (the telemetry pool's search_path is `telemetry`, the extension is in public).
    await env.sql`create extension if not exists pg_stat_statements schema public`;
    const orig = console.error;
    const logged: string[] = [];
    console.error = (...a: unknown[]) => void logged.push(String(a[0]));
    const ctx = { ...env.ctx };
    try {
      expect(await statementRows(ctx, "self@1")).toEqual([]);
    } finally {
      console.error = orig;
      await env.sql`drop extension if exists pg_stat_statements`;
    }
    const line = logged.find((l) => l.includes("pg_stat_statements unavailable")) ?? "";
    expect(line).not.toContain("does not exist");
    expect(line).toContain("shared_preload_libraries");
  });
});
