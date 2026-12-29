// PR #298 fix round 1: metric minutes. H1 (a hot (minute, route) key summed past 2^31 must not fail the
// batch and its neighbours' errors), M11 (`metrics.split_by_flag` enforced at the gate and at Mue; one set of row and
// minute limits, the excess counted `trimmed`) and the `rows`-not-a-list reconcile gap. Council P2 round 1 PH: a body
// costs tokens by its rows, `flag` only as `<defined split flag>=<variant>`, names capped per project minute at Mue,
// and `/v1/m` counted on the key's minute counter (`retry_after.metric`).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { createGate } from "../src/gate/gate.ts";
import { buildApp } from "../src/server/http.ts";
import { validateFlag } from "../src/telemetry/flags.ts";
import { BUCKETS, MAX_METRIC_NAMES, MAX_METRIC_RELEASES, MAX_METRIC_ROWS, metricSplit, metricTokens, parseMetricsBatch } from "../src/telemetry/metrics.ts";
import type { GateConfig, IngestMetrics } from "../src/telemetry/protocol.ts";
import { newSecret } from "../src/telemetry/sign.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { mueIngestMock } from "./mue-ingest-mock.ts";
import { apply, event, gateConfig, ingestRaw, item, newGate, newProject, type App, type Gate } from "./support/telemetry.ts";

const minuteNow = () => Math.floor(Date.now() / 60_000) * 60_000;
const hist = (at: number, n = 1) => Array.from({ length: BUCKETS }, (_, i) => (i === at ? n : 0));
const row = (o: Record<string, unknown> = {}) => ({ minute: minuteNow(), kind: "route", name: "GET /hot", release: "v1", flag: "", count: 1, errors: 0, sum: 3, max: 3, hist: hist(2), ...o });

const CHECKOUT = validateFlag({ key: "checkout", rollout: 100, variants: [{ key: "a", rollout: 50 }, { key: "b", rollout: 50 }] });

describe("parseMetricsBatch (the gate's side)", () => {
  const NOW = minuteNow() + 30_000;
  test("PH: only <split flag>=<defined variant> keeps its own row; free text and other flags fold unflagged, counted trimmed", () => {
    const minute = minuteNow();
    const split = metricSplit("checkout", [CHECKOUT]);
    expect([...split].sort()).toEqual(["checkout=a", "checkout=b"]);
    const rows = [row({ minute, flag: "checkout=a" }), row({ minute, flag: "checkout=b" }), row({ minute, flag: "checkout=a" }), ...Array.from({ length: 5000 }, (_, i) => row({ minute, flag: `checkout=v${i}` })), row({ minute, flag: "beta=true" })];
    const r = parseMetricsBatch({ rows }, NOW, split);
    expect(r.rows.map((x) => [x.flag, x.count]).sort()).toEqual([["", MAX_METRIC_ROWS - 3], ["checkout=a", 2], ["checkout=b", 1]]);
    expect(r.trimmed).toBe(rows.length - MAX_METRIC_ROWS + (MAX_METRIC_ROWS - 3));
    // a boolean split flag: true / false; a split flag the project does not define, or none: nothing kept
    expect([...metricSplit("beta", [validateFlag({ key: "beta", rollout: 100 })])]).toEqual(["beta=true", "beta=false"]);
    expect(metricSplit("ghost", [CHECKOUT]).size).toBe(0);
    const none = parseMetricsBatch({ rows: [row({ minute, flag: "beta=true" }), row({ minute, flag: "checkout=a" }), row({ minute })] }, NOW);
    expect([none.rows.length, none.rows[0]!.flag, none.rows[0]!.count, none.trimmed]).toEqual([1, "", 3, 2]);
  });

  test("the row and minute limits are Mue's: past MAX_METRIC_ROWS and outside 2 h back / 5 min ahead are trimmed", () => {
    const r = parseMetricsBatch({ rows: [row({ minute: NOW - 3 * 3_600_000 }), row({ minute: NOW + 10 * 60_000 }), row({ minute: NOW - 3_600_000 })] }, NOW);
    expect([r.rows.length, r.trimmed]).toEqual([1, 2]);
  });

  function gateWith(analytics: number) {
    const UPSTREAM = "http://mue-private.internal:7777";
    const K = "1".repeat(32);
    const config: GateConfig = { version: "c1", projects: [{
      num: 1, slug: "web", user_salt: "5a17".repeat(16), allowed_origins: [], gate_limits: { key: 600, fingerprint: 100, analytics }, scrub: { keys: [], patterns: [] },
      residency: "any", forward: "allowed", flags: [CHECKOUT], split_by_flag: "checkout", keys: [{ public_key: K, allowed_origins: [], environment: null }],
    }] };
    const SECRET = newSecret();
    const mue = mueIngestMock({ gateId: "tg_01fixc", secret: SECRET, config });
    const gate = createGate({ MUE_GATE_UPSTREAM: UPSTREAM, MUE_GATE_ID: "tg_01fixc", MUE_GATE_SECRET: SECRET }, { fetch: (req) => mue.fetch(req), warn: () => {} });
    const post = (rows: unknown[]) => gate.fetch(new Request("https://gate.example/v1/m", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${K}` }, body: JSON.stringify({ rows }) }), undefined, "203.0.113.9");
    return { gate, mue, post };
  }

  test("the gate passes its config's split flag (GateProject.split_by_flag) and the flag's variants to /v1/m", async () => {
    const { gate, mue, post } = gateWith(6000);
    const m = minuteNow() - 60_000;
    const rows = [row({ minute: m, flag: "checkout=a" }), row({ minute: m, flag: "checkout=b" }), ...Array.from({ length: 50 }, (_, i) => row({ minute: m, flag: `checkout=v${i}` })), row({ minute: m, flag: "beta=true" })];
    const res = await post(rows);
    expect(await res.json()).toEqual({ accepted: 3, trimmed: 51 });
    await gate.flush();
    expect(mue.metrics()[0]!.rows.filter((x) => x.flag !== "").map((x) => x.flag).sort()).toEqual(["checkout=a", "checkout=b"]);
  });

  test("QA Q4: 25 bodies of 22 distinct checkout=v<n> each give at most variants + 2 rows of a route-minute, not 550", async () => {
    const { gate, mue, post } = gateWith(6000);
    const minute = minuteNow() - 60_000;
    for (let b = 0; b < 25; b++) {
      expect((await post(Array.from({ length: 22 }, (_, i) => row({ minute, flag: `checkout=v${b * 22 + i}` })))).status).toBe(200);
    }
    await gate.flush();
    const keys = new Set(mue.metrics().flatMap((m) => m.rows.map((x) => `${x.minute} ${x.kind} ${x.name} ${x.flag}`)));
    expect(keys.size).toBeLessThanOrEqual(CHECKOUT.variants.length + 2);
  });

  test("PH: a body costs a token per 10 rows of the key's analytics bucket, never one token for 1000 rows", async () => {
    const { post } = gateWith(150);
    const many = (n: number) => Array.from({ length: n }, (_, i) => row({ minute: minuteNow() - 60_000, name: `GET /r${i}` }));
    expect((await post(many(MAX_METRIC_ROWS))).status).toBe(200); // 100 of 150 tokens
    const refused = await post(many(MAX_METRIC_ROWS)); // 100 more: not there
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await post(many(10))).status).toBe(200); // 1 token still is
  });

  test("PS: the signed item carries what the body cost (units = metricTokens of the rows read), however many rows merge", async () => {
    const { gate, mue, post } = gateWith(6000);
    const minute = minuteNow() - 60_000;
    // 1000 rows of one route-minute merge into one row; the body still cost 100 tokens
    expect((await post(Array.from({ length: MAX_METRIC_ROWS }, () => row({ minute })))).status).toBe(200);
    await gate.flush();
    const [m] = mue.metrics();
    expect([m!.rows.length, m!.units]).toEqual([1, metricTokens(MAX_METRIC_ROWS)]);
  });
});

describe("ingest (Mue's side)", () => {
  let env: TestEnv;
  let app: App;
  let ada: Actor;
  let gate: Gate;

  async function project(slug: string, policy = ""): Promise<{ id: string; num: number; key: string }> {
    const r = await newProject(env, ada, { slug, channel: "general" });
    if (policy) await apply(env, ada, { [`telemetry/${slug}.yaml`]: `issues_channel: general\n${policy}` });
    return { id: r.project.id, num: r.project.num, key: r.key.public_key };
  }
  const metric = (p: { num: number; key: string }, rows: unknown): IngestMetrics => ({ project: p.num, key: p.key, rows: rows as never });
  async function send(body: Record<string, unknown>): Promise<any> {
    const res = await ingestRaw(app, gate, JSON.stringify({ events: [], drops: [], ...body }));
    if (res.status !== 200) throw new Error(`ingest ${res.status}: ${await res.text()}`);
    return res.json();
  }
  const drops = async (projectId: string) => Object.fromEntries((await env.tsql<{ reason: string; count: string }[]>`
    select reason, sum(count)::text as count from ingest_drops where project_id = ${projectId} and category = 'metric' group by 1`).map((r) => [r.reason, Number(r.count)]));

  beforeAll(async () => {
    process.env["MUE_LOG"] = "0";
    env = await testEnv();
    app = buildApp(env.ctx);
    ada = env.actor("ada");
    gate = await newGate(env, ada);
  });
  afterAll(() => env.close());

  test("H1: one (minute, route) key summed past 2^31 over several batches never fails a batch; a neighbour's error in it is stored", async () => {
    const minute = minuteNow();
    const hot = await project("fixc-hot");
    const other = await project("fixc-other");
    const items = (n: number) => Array.from({ length: n }, () => metric(hot, [row({ minute, count: 1e7, hist: hist(0, 1e7) })]));
    for (const n of [100, 100, 100]) expect((await send({ metrics: items(n) })).metrics).toEqual({ accepted: n, stored: n, dropped: 0 });
    const e = event({ type: "NeighbourError" });
    const a = await send({ metrics: items(10), events: [item(other.num, e)] });
    expect(a.metrics).toEqual({ accepted: 10, stored: 10, dropped: 0 });
    expect(a.stored).toBe(1);
    expect((await env.tsql`select 1 from error_events where project_id = ${other.id}`).length).toBe(1);
    const [m] = await env.tsql<{ b0: string; count: string }[]>`select hist[1]::text as b0, count::text from metrics_minute where project_id = ${hot.id}`;
    expect([m!.b0, m!.count]).toEqual(["3100000000", "3100000000"]);
    // the readers sum buckets as float8: a bigint bucket reads as a number
    const [r] = await env.tsql<{ b: number }[]>`select sum(v)::float8 as b from metrics_minute, unnest(hist) with ordinality as u(v, i) where project_id = ${hot.id} and i = 1`;
    expect(r!.b).toBe(3.1e9);
  });

  test("M11/PH: only the split flag's defined variants keep their own rows; others fold unflagged and count trimmed (stored all the same)", async () => {
    const minute = minuteNow();
    const p = await project("fixc-split", "metrics: { split_by_flag: checkout }\n");
    await env.tsql`insert into feature_flags (id, project_id, key, rollout, variants) values (${`ff_split${Date.now()}`}, ${p.id}, 'checkout', 100, ${env.tsql.json(CHECKOUT.variants as never)})`;
    const rows = Array.from({ length: 1500 }, (_, i) => row({ minute, flag: i === 0 ? "checkout=a" : i === 1 ? "checkout=b" : `checkout=v${i}` }));
    const a = await send({ metrics: [metric(p, rows), metric(p, [row({ minute, flag: "beta=true" }), row({ minute, flag: "checkout=a" })])] });
    // 500 past the row cap are not stored (trimmed, dropped); every row read is stored, flagged or folded
    expect(a.metrics).toEqual({ accepted: 1002, stored: 1002, dropped: 500 });
    const stored = await env.tsql<{ flag: string; count: string }[]>`select flag, count::text from metrics_minute where project_id = ${p.id} order by flag`;
    expect([...stored]).toEqual([{ flag: "", count: String(MAX_METRIC_ROWS - 2 + 1) }, { flag: "checkout=a", count: "2" }, { flag: "checkout=b", count: "1" }]);
    expect(await drops(p.id)).toEqual({ trimmed: 500 + (MAX_METRIC_ROWS - 2) + 1 });

    const none = await project("fixc-nosplit");
    await send({ metrics: [metric(none, [row({ minute, flag: "checkout=a" }), row({ minute })])] });
    expect([...(await env.tsql<{ flag: string; count: number }[]>`select flag, count::int from metrics_minute where project_id = ${none.id}`)]).toEqual([{ flag: "", count: 2 }]);
    expect(await drops(none.id)).toEqual({ trimmed: 1 });
  });

  test("M11: rows outside the shared minute window are trimmed, not malformed; an item whose rows are not a list is malformed", async () => {
    const p = await project("fixc-window");
    const a = await send({ metrics: [metric(p, [row({ minute: minuteNow() - 3 * 3_600_000 }), row({ minute: minuteNow() + 10 * 60_000 }), row(), row({ kind: "bogus" })]), metric(p, "x")] });
    expect(a.metrics).toEqual({ accepted: 1, stored: 1, dropped: 4 });
    expect(await drops(p.id)).toEqual({ trimmed: 2, malformed: 2 });
  });

  test("PH: past MAX_METRIC_NAMES names in one project minute, across bodies and batches, new names are kept as `other`", async () => {
    const minute = minuteNow();
    const p = await project("fixc-names");
    const body = (from: number) => metric(p, Array.from({ length: 150 }, (_, i) => row({ minute, name: `GET /n${from + i}` })));
    await send({ metrics: [body(0), body(150)] });
    await send({ metrics: [body(300)] });
    // a name the minute already has stays itself
    await send({ metrics: [metric(p, [row({ minute, name: "GET /n0" })])] });
    const names = await env.tsql<{ name: string; count: number }[]>`select name, count::int from metrics_minute where project_id = ${p.id} and kind = 'route'`;
    expect(names.filter((n) => n.name !== "other")).toHaveLength(MAX_METRIC_NAMES);
    expect(names.find((n) => n.name === "other")!.count).toBe(450 - MAX_METRIC_NAMES);
    expect(names.find((n) => n.name === "GET /n0")!.count).toBe(2);
    expect(await drops(p.id)).toEqual({ trimmed: 450 - MAX_METRIC_NAMES });
  });

  test("PH: /v1/m bodies count on the key's minute counter; past it the key gets retry_after.metric, not analytics", async () => {
    const p = await project("fixc-key", "gate_limits: { analytics: 10 }\n");
    // 25 units (a body of 1000 rows is 100 tokens; 5 of 50 rows are 5 each) past 10 × 2
    const a = await send({ metrics: Array.from({ length: 5 }, (_, i) => metric(p, Array.from({ length: 50 }, (_, j) => row({ name: `GET /k${i}-${j}` })))) });
    const ra = a.directives[String(p.num)]!.keys![p.key]!.retry_after!;
    expect(ra["metric"]).toBeGreaterThan(0);
    expect(ra["analytics"]).toBeUndefined();
  });

  test("PS: Mue counts the units the gate charged, not the rows that arrived; without units, the rows' tokens", async () => {
    const p = await project("fixc-units", "gate_limits: { analytics: 10 }\n");
    // one merged row, but a 250-row body (25 tokens at the gate): past 10 × 2
    const a = await send({ metrics: [{ ...metric(p, [row()]), units: 25 }] });
    expect(a.directives[String(p.num)]?.keys?.[p.key]?.retry_after?.["metric"]).toBeGreaterThan(0);
    const [k] = await env.tsql<{ n: number }[]>`select analytics_minute_events::int as n from keys where public_key = ${p.key}`;
    expect(k!.n).toBe(25);
    const q = await project("fixc-units2", "gate_limits: { analytics: 10 }\n");
    const b = await send({ metrics: [metric(q, [row()]), { ...metric(q, [row()]), units: "lots" }] });
    expect(b.directives[String(q.num)]?.keys).toBeUndefined();
    const [k2] = await env.tsql<{ n: number }[]>`select analytics_minute_events::int as n from keys where public_key = ${q.key}`;
    expect(k2!.n).toBe(2);
  });

  test(`PV: past ${MAX_METRIC_RELEASES} releases in one project minute, across batches, new releases are kept as \`other\``, async () => {
    const minute = minuteNow();
    const p = await project("fixc-releases");
    const body = (from: number, n: number) => metric(p, Array.from({ length: n }, (_, i) => row({ minute, release: `v${from + i}` })));
    await send({ metrics: [body(0, 15)] });
    await send({ metrics: [body(15, 15)] });
    // a release the minute already has stays itself
    await send({ metrics: [body(0, 1)] });
    const rel = await env.tsql<{ release: string; count: number }[]>`select release, count::int from metrics_minute where project_id = ${p.id}`;
    expect(rel.filter((r) => r.release !== "other")).toHaveLength(MAX_METRIC_RELEASES);
    expect(rel.find((r) => r.release === "other")!.count).toBe(30 - MAX_METRIC_RELEASES);
    expect(rel.find((r) => r.release === "v0")!.count).toBe(2);
    expect(await drops(p.id)).toEqual({ trimmed: 30 - MAX_METRIC_RELEASES });
  });

  test("the gate config carries the project's split flag", async () => {
    await project("fixc-cfg", "metrics: { split_by_flag: checkout }\n");
    await project("fixc-cfg2");
    const c = (await (await gateConfig(app, gate)).json()) as GateConfig;
    expect(c.projects.find((x) => x.slug === "fixc-cfg")!.split_by_flag).toBe("checkout");
    expect(c.projects.find((x) => x.slug === "fixc-cfg2")!.split_by_flag).toBeNull();
  });
});
