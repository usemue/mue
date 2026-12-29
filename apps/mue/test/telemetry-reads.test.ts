// Telemetry reads over stored data (plan telemetry-v1, step 6), through the real app: raw analytics events and their
// filters, an event's count over time and its splits, one metric over time, issues by release and by date. A window too
// large, a filter lost on the way in and a read past the statement timeout are refused by name, never a 500 and never
// "everything". Who may read is test/telemetry-authority.test.ts, the CLI's fence test/telemetry-cli.test.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { createSession } from "../src/server/auth.ts";
import { buildApp } from "../src/server/http.ts";
import { boundedRead, sinceFilter } from "../src/server/telemetry-issues.ts";
import { rollupAnalytics } from "../src/server/telemetry-leader.ts";
import { bucketOf, emptyHist } from "../src/telemetry/metrics.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { apply, event, ingestRaw, item, newGate, newProject, trace, type App, type Gate } from "./support/telemetry.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR;
let env: TestEnv;
let app: App;
let ada: Actor;
let gate: Gate;
let token: string;

/** A read as ada makes it: its status and answer. */
async function get(path: string, q: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const res = await app.fetch(new Request(`http://test/v1/telemetry/${path}?${new URLSearchParams(q)}`, { headers: { authorization: `Bearer ${token}` } }));
  return { status: res.status, json: await res.json() };
}
const read = async (path: string, q: Record<string, string>) => {
  const r = await get(path, q);
  if (r.status !== 200) throw new Error(`${path} ${r.status}: ${JSON.stringify(r.json)}`);
  return r.json;
};
const refused = async (path: string, q: Record<string, string>) => {
  const r = await get(path, q);
  return [r.status, r.json.code];
};

/** A project and a way to store raw events at a time (their partitions made as needed). */
async function project(slug: string) {
  const r = await newProject(env, ada, { slug, channel: "general" });
  const id = r.project.id;
  const store = async (at: number, name: string, o: { release?: string; environment?: string; session?: string; trace?: string; actor?: string; props?: unknown } = {}) => {
    const uuid = crypto.randomUUID();
    await env.tsql`select telemetry.ensure_day_partition('analytics_events', ${new Date(at).toISOString().slice(0, 10)}::date)`;
    await env.tsql`insert into analytics_events (project_id, received_at, uuid, occurred_at, event, distinct_hash, session_id, release, environment, trace_id, props, wire)
      values (${id}, ${new Date(at)}, ${uuid}, ${new Date(at)}, ${name}, ${o.actor ?? null}, ${o.session ?? null}, ${o.release ?? null}, ${o.environment ?? null}, ${o.trace ?? null}, ${env.tsql.json((o.props ?? {}) as never)}, 'posthog')`;
    return uuid;
  };
  const hourly = (at: number, name: string, events: number, release = "", environment = "") => env.tsql`
    insert into analytics_hourly (project_id, hour, event, release, environment, events) values (${id}, ${new Date(Math.floor(at / HOUR) * HOUR)}, ${name}, ${release}, ${environment}, ${events})`;
  return { id, num: r.project.num, key: r.key.public_key, store, hourly };
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  token = await createSession(env.ctx, ada.memberId, "cli");
  gate = await newGate(env, ada);
});
afterAll(() => env.close());

describe("analytics list", () => {
  test("newest received first, each filter alone and together, only this project's, `more` past the limit", async () => {
    const p = await project("raw");
    const other = await project("raw-other");
    const now = Date.now();
    const [t1, who] = [trace(), "ab".repeat(32)];
    const old = await p.store(now - 9 * DAY, "visit");
    const a = await p.store(now - 3 * HOUR, "visit", { release: "v1", environment: "staging", session: "s 1", props: { plan: "pro" } });
    const b = await p.store(now - 2 * HOUR, "buy", { release: "v2", environment: "production", trace: t1, actor: who });
    const c = await p.store(now - HOUR, "visit", { release: "v2", environment: "production", actor: who });
    await other.store(now - HOUR, "visit", { release: "v2" });
    const ids = async (q: Record<string, string> = {}) => (await read("analytics/list", { project: "raw", ...q })).events.map((e: any) => e.uuid);
    expect(await ids()).toEqual([c, b, a]);
    expect(await ids({ since: "30d" })).toEqual([c, b, a, old]);
    expect(await ids({ since: "150m" })).toEqual([c, b]);
    expect(await ids({ since: new Date(now - 90 * 60_000).toISOString() })).toEqual([c]);
    expect(await ids({ event: "visit" })).toEqual([c, a]);
    expect(await ids({ release: "v1" })).toEqual([a]);
    expect(await ids({ environment: "production" })).toEqual([c, b]);
    expect(await ids({ session: "s 1" })).toEqual([a]);
    expect(await ids({ trace: t1.toUpperCase() })).toEqual([b]);
    expect(await ids({ actor: who })).toEqual([c, b]);
    expect(await ids({ actor: who, event: "visit", release: "v2" })).toEqual([c]);
    const two = await read("analytics/list", { project: "raw", limit: "2" });
    expect([two.events.map((e: any) => e.uuid), two.more]).toEqual([[c, b], true]);
    const all = await read("analytics/list", { project: "raw", limit: "3" });
    expect(all.more).toBe(false);
    expect(all.events[2]).toMatchObject({ event: "visit", release: "v1", environment: "staging", session_id: "s 1", actor: null, props: { plan: "pro" } });
  });

  test("a bad or lost filter is a 422 that names it", async () => {
    const bad = (q: Record<string, string>) => refused("analytics/list", { project: "raw", ...q });
    for (const k of ["event", "release", "environment", "session", "trace", "actor", "since"]) expect(await bad({ [k]: "" })).toEqual([422, `bad_${k}`]);
    expect(await bad({ event: "a\u0000b" })).toEqual([422, "bad_event"]);
    expect(await bad({ event: "a".repeat(201) })).toEqual([422, "bad_event"]);
    expect(await bad({ trace: "abc" })).toEqual([422, "bad_trace"]);
    expect(await bad({ actor: "ada@example.com" })).toEqual([422, "bad_actor"]);
    for (const since of ["7", "yesterday", "-1h", "999999d", "0000-01-01", "2026-13-45", "99999999999999999999d", "2026-12-24 at noon", "2026-12-24T10"]) expect([since, ...await bad({ since })]).toEqual([since, 422, "bad_since"]);
    for (const limit of ["0", "101", "x", "-1"]) expect(await bad({ limit })).toEqual([422, "bad_limit"]);
    expect(await refused("analytics/list", {})).toEqual([422, "missing_field"]);
  });
});

describe("analytics series", () => {
  const events = (s: any) => s.points.map((p: any) => p.events);

  test("by day and by hour from the rollup: every point listed, the current one last, UTC", async () => {
    const p = await project("ser");
    const today = Math.floor(Date.now() / DAY) * DAY;
    await p.hourly(today - 2 * DAY + HOUR, "visit", 3, "v1");
    await p.hourly(today - 2 * DAY + 5 * HOUR, "visit", 4, "v2");
    await p.hourly(today, "visit", 5, "v2");
    await p.hourly(today, "buy", 50, "v2");
    await p.hourly(today - 3 * DAY, "visit", 2, "v1");
    await p.hourly(today - 4 * DAY, "visit", 100, "v1");
    const d = await read("analytics/series", { project: "ser", event: "visit", days: "3" });
    expect(d).toMatchObject({ project: "ser", event: "visit", interval: "day", days: 3, by: null });
    expect(d.series).toHaveLength(1);
    expect(d.series[0].points.map((x: any) => x.at)).toEqual([3, 2, 1, 0].map((n) => new Date(today - n * DAY).toISOString()));
    expect([d.series[0].events, events(d.series[0])]).toEqual([14, [2, 7, 0, 5]]);
    const hour = Math.floor(Date.now() / HOUR) * HOUR - HOUR;
    await p.hourly(hour, "tick", 2);
    const h = await read("analytics/series", { project: "ser", event: "tick", days: "1", interval: "hour" });
    expect(h.series[0].points).toHaveLength(25);
    expect(h.series[0].points.filter((x: any) => x.events)).toEqual([{ at: new Date(hour).toISOString(), events: 2 }]);
    expect((await read("analytics/series", { project: "ser", event: "never" })).series).toEqual([]);
  });

  test("the asked window is always covered: its first interval is the one it starts in", async () => {
    const p = await project("window");
    const today = Math.floor(Date.now() / DAY) * DAY;
    await p.hourly(today - HOUR, "visit", 6);
    await p.hourly(today, "visit", 1);
    const d = await read("analytics/series", { project: "window", event: "visit", days: "1" });
    expect(d.series[0].points).toEqual([{ at: new Date(today - DAY).toISOString(), events: 6 }, { at: new Date(today).toISOString(), events: 1 }]);
  });

  test("split by release and environment: largest first, none is null, past ten values the rest are `other`", async () => {
    const p = await project("split");
    const now = Date.now();
    await p.hourly(now, "visit", 5, "v1", "production");
    await p.hourly(now, "visit", 9, "v2", "staging");
    await p.hourly(now, "visit", 1, "", "production");
    const by = async (b: string, ev = "visit") => (await read("analytics/series", { project: "split", event: ev, by: b, days: "2" })).series.map((s: any) => [s.value, s.events, s.other]);
    expect(await by("release")).toEqual([["v2", 9, undefined], ["v1", 5, undefined], [null, 1, undefined]]);
    expect(await by("environment")).toEqual([["staging", 9, undefined], ["production", 6, undefined]]);
    for (let i = 1; i <= 13; i++) await p.hourly(now, "many", i, `r${i}`);
    const many = await by("release", "many");
    expect(many.map((x: any) => x[1])).toEqual([13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 6]);
    expect(many.at(-1)).toEqual([null, 6, true]);
  });

  test("split by a property reads raw events: any key, any JSON value as text, missing is null; the total is the unsplit one", async () => {
    const p = await project("props");
    const now = Date.now();
    for (const props of [{ plan: "pro" }, { plan: "pro" }, { plan: 7 }, { plan: true }, { plan: { a: 1 } }, { plan: null }, {}, { "it's; --": "x" }]) await p.store(now, "visit", { props });
    const s = async (by: string) => (await read("analytics/series", { project: "props", event: "visit", by, days: "2" })).series;
    const plan = await s("prop:plan");
    expect(plan[0].value === null ? plan[0].events : plan[1].events).toBe(3);
    expect(Object.fromEntries(plan.map((x: any) => [String(x.value), x.events]))).toEqual({ pro: 2, "7": 1, true: 1, '{"a": 1}': 1, null: 3 });
    expect((await s("prop:it's; --")).map((x: any) => [x.value, x.events])).toEqual([[null, 7], ["x", 1]]);
  });

  test("ingested events reach the series once rolled up, the same count split by a property", async () => {
    const p = await project("live");
    const send = Array.from({ length: 4 }, (_, i) => ({ project: p.num, key: p.key, wire: "posthog", event: { uuid: crypto.randomUUID(), event: "go", distinct_hash: null, session_id: null, occurred_at: Date.now(), release: "v1", environment: null, trace_id: null, flags: {}, props: { odd: i % 2 === 1 } } }));
    expect((await ingestRaw(app, gate, JSON.stringify({ events: [], drops: [], analytics: send }))).status).toBe(200);
    const total = async (q: Record<string, string>) => (await read("analytics/series", { project: "live", event: "go", days: "2", ...q })).series.map((s: any) => s.events);
    // The rollup never passes a transaction still open elsewhere in the cluster: it may take another run.
    for (let i = 0; i < 50 && !(await total({})).length; i++) {
      await rollupAnalytics(env.ctx);
      await Bun.sleep(50);
    }
    expect(await total({})).toEqual([4]);
    expect(await total({ by: "prop:odd" })).toEqual([2, 2]);
  });

  test("refused: no event, an unknown split or interval, too many points, a property past the project's raw retention", async () => {
    const bad = (q: Record<string, string>) => refused("analytics/series", { project: "ser", event: "visit", ...q });
    expect(await refused("analytics/series", { project: "ser" })).toEqual([422, "missing_field"]);
    for (const by of ["", "prop:", "session", "releases", `prop:${"k".repeat(201)}`]) expect([by.slice(0, 9), ...await bad({ by })]).toEqual([by.slice(0, 9), 422, "bad_by"]);
    for (const interval of ["minute", "", "week"]) expect(await bad({ interval })).toEqual([422, "bad_interval"]);
    expect(await bad({ interval: "hour", days: "90" })).toEqual([422, "too_many_points"]);
    expect(await bad({ interval: "hour", days: "62" })).toEqual([200, undefined]);
    expect(await bad({ days: "730" })).toEqual([200, undefined]);
    expect(await bad({ days: "731" })).toEqual([422, "bad_days"]);
    await apply(env, ada, { "telemetry/ser.yaml": "issues_channel: general\nanalytics:\n  retention_days: 3\n" });
    expect(await bad({ by: "prop:x", days: "4" })).toEqual([422, "bad_days"]);
    expect((await read("analytics/series", { project: "ser", event: "visit", by: "prop:x" })).days).toBe(3);
  });
});

describe("metrics series", () => {
  test("a route by minute and by hour: releases and flags merged, percentiles from the merged histogram; a vital's mean and max, a reported 0 apart from nothing", async () => {
    const p = await project("mser");
    // One hour, so its minutes never fall on both sides of an hour's start.
    const hour = Math.floor(Date.now() / HOUR) * HOUR - HOUR;
    const put = (min: number, kind: string, name: string, o: { release?: string; flag?: string; n: number; errors?: number; sum: number; max: number; ms?: number }) => {
      const hist = emptyHist();
      if (o.ms) hist[bucketOf(o.ms)]! += o.n;
      return env.tsql`insert into metrics_minute (project_id, minute, kind, name, release, flag, count, errors, sum, max, hist)
        values (${p.id}, ${new Date(hour + min * 60_000)}, ${kind}, ${name}, ${o.release ?? ""}, ${o.flag ?? ""}, ${o.n}, ${o.errors ?? 0}, ${o.sum}, ${o.max}, ${hist})`;
    };
    await env.tsql`select telemetry.ensure_day_partition('metrics_minute', ${new Date(hour).toISOString().slice(0, 10)}::date)`;
    await put(10, "route", "GET /x", { release: "v1", n: 90, sum: 900, max: 10, ms: 10 });
    await put(10, "route", "GET /x", { release: "v2", flag: "f=a", n: 10, errors: 5, sum: 3000, max: 300, ms: 300 });
    await put(12, "route", "GET /x", { release: "v2", n: 100, sum: 1000, max: 10, ms: 10 });
    await put(10, "route", "GET /y", { n: 1000, errors: 1000, sum: 1, max: 1, ms: 1 });
    await put(10, "vital", "lag", { n: 2, sum: 30, max: 20 });
    await put(11, "vital", "lag", { n: 1, sum: 0, max: 0 });
    await put(10, "pool", "lag", { n: 1, sum: 4, max: 4 });
    const s = async (q: Record<string, string>) => (await read("metrics/series", { project: "mser", minutes: "180", ...q })).points;
    const at = (points: any[], min: number) => points.find((x) => x.at === new Date(hour + min * 60_000).toISOString());
    const route = await s({ route: "GET /x" });
    expect(route).toHaveLength(181);
    expect(at(route, 10)).toMatchObject({ count: 100, error_rate: 0.05 });
    expect(at(route, 10).p50_ms).toBeLessThan(13);
    expect(at(route, 10).p99_ms).toBeGreaterThan(240);
    expect(at(route, 11)).toEqual({ at: new Date(hour + 11 * 60_000).toISOString(), count: 0, error_rate: null, p50_ms: null, p95_ms: null, p99_ms: null });
    const hours = await s({ route: "GET /x", interval: "hour" });
    expect(hours).toHaveLength(4);
    expect(at(hours, 0)).toMatchObject({ count: 200, error_rate: 0.025 });
    const lag = await s({ vital: "lag" });
    expect([at(lag, 10), at(lag, 11), at(lag, 12)].map(({ at: _, ...x }) => x)).toEqual([{ count: 2, mean: 15, max: 20 }, { count: 1, mean: 0, max: 0 }, { count: 0, mean: null, max: null }]);
    expect(at(await s({ pool: "lag" }), 10)).toMatchObject({ mean: 4, max: 4 });
  });

  test("the asked window is always covered: --minutes 60 by the hour has the previous hour too", async () => {
    const p = await project("mwin");
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    // The previous hour's last minute: inside the last 60 minutes but for this hour's last one.
    const at = new Date(hour - 60_000);
    await env.tsql`select telemetry.ensure_day_partition('metrics_minute', ${at.toISOString().slice(0, 10)}::date)`;
    await env.tsql`insert into metrics_minute (project_id, minute, kind, name, count, errors, sum, max, hist) values (${p.id}, ${at}, 'route', 'GET /x', 3, 0, 3, 1, ${emptyHist()})`;
    const { points } = await read("metrics/series", { project: "mwin", route: "GET /x", minutes: "60", interval: "hour" });
    expect(points.map((x: any) => [x.at, x.count])).toEqual([[new Date(hour - HOUR).toISOString(), 3], [new Date(hour).toISOString(), 0]]);
  });

  test("refused: none or two metrics, a database statement, an empty name, too many points", async () => {
    const bad = (q: Record<string, string>) => refused("metrics/series", { project: "mser", ...q });
    expect(await bad({})).toEqual([422, "bad_metric"]);
    expect(await bad({ route: "a", vital: "b" })).toEqual([422, "bad_metric"]);
    expect(await bad({ db: "123" })).toEqual([422, "bad_metric"]);
    expect(await bad({ route: "" })).toEqual([422, "bad_route"]);
    expect(await bad({ route: "a", interval: "day" })).toEqual([422, "bad_interval"]);
    expect(await bad({ route: "a", minutes: "20160" })).toEqual([422, "too_many_points"]);
    expect(await bad({ route: "a", minutes: "20160", interval: "hour" })).toEqual([200, undefined]);
    expect(await refused("metrics/series", { route: "a" })).toEqual([422, "missing_field"]);
  });
});

describe("errors list --release, --since", () => {
  test("seen in a release: its first, its last or one between; last seen since; both with the other filters", async () => {
    const p = await project("iss");
    const other = await project("iss-other");
    const send = async (num: number, type: string, release: string) => expect((await ingestRaw(app, gate, JSON.stringify({ events: [item(num, event({ type, release }))], drops: [] }))).status).toBe(200);
    for (const r of ["v1", "v2", "v3"]) await send(p.num, "Long", r);
    await send(p.num, "Late", "v3");
    await send(other.num, "Else", "v2");
    await env.tsql`update error_issues set last_seen = now() - interval '3 days' where project_id = ${p.id} and type = 'Late'`;
    const types = async (q: Record<string, string>) => (await read("issues", { project: "iss", ...q })).issues.map((i: any) => i.type).sort();
    expect(await types({})).toEqual(["Late", "Long"]);
    expect(await types({ release: "v1" })).toEqual(["Long"]);
    expect(await types({ release: "v2" })).toEqual(["Long"]);
    expect(await types({ release: "v3" })).toEqual(["Late", "Long"]);
    expect(await types({ release: "v9" })).toEqual([]);
    expect(await types({ since: "1d" })).toEqual(["Long"]);
    expect(await types({ since: "4d", release: "v3" })).toEqual(["Late", "Long"]);
    expect(await types({ since: "4d", release: "v3", status: "resolved" })).toEqual([]);
    expect((await read("issues", { release: "v2" })).issues.map((i: any) => i.type).sort()).toEqual(["Else", "Long"]);
    expect(await refused("issues", { release: "" })).toEqual([422, "bad_release"]);
    for (const k of ["project", "status", "kind"]) expect(await refused("issues", { [k]: "" })).toEqual([422, `bad_${k}`]);
    expect(await refused("issues", { since: "" })).toEqual([422, "bad_since"]);
    expect(await refused("issues", { since: "soon" })).toEqual([422, "bad_since"]);
  });
});

test("a since without a zone is UTC, whatever zone the server runs in", () => {
  const tz = process.env["TZ"];
  process.env["TZ"] = "America/Toronto";
  try {
    expect(new Date("2026-07-01T10:00").toISOString()).toBe("2026-07-01T14:00:00.000Z");
    const at = (since: string) => sinceFilter({ since })!.toISOString();
    for (const since of ["2026-07-01T10:00", "2026-07-01 10:00", "2026-07-01 10:00:00.000", "2026-07-01T10:00:00Z", "2026-07-01T12:00+02:00", "2026-07-01 06:00-0400"]) expect([since, at(since)]).toEqual([since, "2026-07-01T10:00:00.000Z"]);
    expect(at("2026-07-01")).toBe("2026-07-01T00:00:00.000Z");
  } finally {
    if (tz === undefined) delete process.env["TZ"];
    else process.env["TZ"] = tz;
  }
});

test("a read past the statement timeout is refused by name with how to narrow it; any other failure stays itself", async () => {
  // The pool every one of these reads runs on keeps 5 s; here one statement is given less.
  expect((await env.tsql<{ st: string }[]>`select current_setting('statement_timeout') as st`)[0]!.st).toBe("5s");
  const slow = () => env.tsql.begin(async (t) => {
    await t`set local statement_timeout = 50`;
    await t`select pg_sleep(2)`;
  });
  await expect(boundedRead("take fewer days", slow)).rejects.toMatchObject({ status: 422, code: "read_timeout", message: expect.stringContaining("take fewer days") });
  await expect(boundedRead("x", () => env.tsql`select 1 / 0`)).rejects.toMatchObject({ code: "22012" });
});
