// P2's normal-use scenarios 12–21 (plan telemetry-p2 "Normal-use scenarios") at small scale, end to end: unmodified
// PostHog SDKs and `@mue/telemetry` → the gate in process (`createGate`) → the real app's signed ingest → raw rows,
// the leader's jobs (run here by hand, as the sweeper runs them every minute) → issues, transitions and threads, read
// through the HTTP routes as members. P3's 22 (a real Vite build, its source map uploaded, a symbolicated thread) and P4's 28
// (analytics past the minute budget) are here too, on the same stack.
// Deterministic; the `mock` step runs this file 3× in a row (`--rerun-each 3`).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { PostHog } from "posthog-node";
import type { Actor } from "../src/domain/access.ts";
import { uploadBody, walkBuild } from "../src/cli/sourcemaps.ts";
import { createGate, type Gate, type GateOptions } from "../src/gate/gate.ts";
import { analytics, init, metrics } from "../src/sdk/telemetry.ts";
import { jsonPayload, serializeEnvelope } from "../src/telemetry/envelope.ts";
import { BUCKETS } from "../src/telemetry/metrics.ts";
import { hexId } from "../src/telemetry/normalize.ts";
import { createSession } from "../src/server/auth.ts";
import { buildApp } from "../src/server/http.ts";
import { emitTransitions } from "../src/server/telemetry-issues.ts";
import { evaluateAlerts, evaluateEscalations, evaluateGuards, GUARD_MIN_USERS, linkFeedback, rollupAnalytics } from "../src/server/telemetry-leader.ts";
import { hash } from "../src/telemetry/flags.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { apply, type App } from "./support/telemetry.ts";
import { gateClock, issuesChannelFiles } from "./telemetry-mock.ts";

const UPSTREAM = "http://test";
const GATE = "https://gate.test";

let env: TestEnv;
let app: App;
let ada: Actor;
let gateCreds: { id: string; secret: string };
const tokens: Record<"admin" | "bob" | "zed", string> = { admin: "", bob: "", zed: "" };

async function api(who: keyof typeof tokens, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method, headers: { "content-type": "application/json", authorization: `Bearer ${tokens[who]}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { status: res.status, json: await res.json() };
}
async function ok(who: keyof typeof tokens, method: string, path: string, body?: unknown): Promise<any> {
  const r = await api(who, method, path, body);
  if (r.status !== 200) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

/**
 * A gate in process, as `mue telemetry gate-new` printed it, routed to the app; its clock is the test's. `forward`:
 * `MUE_GATE_FORWARD`, its upstreams answered 200 by the test.
 */
function stack(o: Partial<GateOptions> = {}, forward?: string): { gate: Gate; clock: ReturnType<typeof gateClock>; transport: (u: string, i: RequestInit) => Promise<Response> } {
  const clock = gateClock();
  const gate = createGate({ MUE_GATE_UPSTREAM: UPSTREAM, MUE_GATE_ID: gateCreds.id, MUE_GATE_SECRET: gateCreds.secret, ...(forward ? { MUE_GATE_FORWARD: forward } : {}) }, {
    now: clock.now, fetch: async (req) => (req.url.startsWith(UPSTREAM) ? app.fetch(req) : new Response("{}")), ...o,
  });
  return { gate, clock, transport: (u, i) => gate.fetch(new Request(u, i)) };
}

async function project(slug: string, policy?: string): Promise<{ num: number; key: string; dsn: string; id: string }> {
  const r = await ok("admin", "POST", "/v1/telemetry/projects", { slug, channel: "eng/bugs", gate_url: GATE });
  if (policy) await apply(env, ada, { [`telemetry/${slug}.yaml`]: `issues_channel: eng/bugs\n${policy}` });
  return { num: r.project.num, key: r.key.public_key, dsn: r.dsn, id: r.project.id };
}

/** One envelope of error events, as an SDK posts it. */
const errorsReq = (p: { num: number; key: string }, events: Record<string, unknown>[]) =>
  new Request(`${GATE}/api/${p.num}/envelope/`, { method: "POST", headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${p.key}` },
    body: serializeEnvelope({ header: {}, items: events.map((e) => ({ header: { type: "event" }, payload: jsonPayload({ event_id: hexId(), timestamp: Date.now() / 1000, ...e }) })) }) as BodyInit });

const threadCount = async () => Number((await env.sql<{ n: string }[]>`select count(*) n from threads`)[0]!.n);
const threadsOf = (issueId: string) => env.sql<{ id: string }[]>`select id from threads where title like ${`%${issueId}`}`;
const messagesIn = async (threadId: string) => Number((await env.sql<{ n: string }[]>`select count(*) n from messages where thread_id = ${threadId}`)[0]!.n);

function posthogNode(key: string, transport: (u: string, i: RequestInit) => Promise<Response>, secret?: string) {
  return new PostHog(key, {
    host: GATE, flushAt: 1000, flushInterval: 0, featureFlagsPollingInterval: 3_600_000, enableLocalEvaluation: !!secret, ...(secret ? { personalApiKey: secret } : {}),
    fetch: async (url, init) => transport(String(url), { method: init.method, headers: init.headers as Record<string, string>, body: init.body as BodyInit }) as never,
  });
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  await apply(env, ada, {
    ...issuesChannelFiles("eng/bugs", "triage", "ch_telengbugs"),
    "people/members/bob.yaml": "id: mb_telbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/zed.yaml": "id: mb_telzed\nname: Zed\nkind: human\nrole: member\nteams: [people]\n",
  });
  tokens.admin = await createSession(env.ctx, env.snap.byHandle.get("ada")!, "cli");
  tokens.bob = await createSession(env.ctx, env.snap.byHandle.get("bob")!, "cli");
  tokens.zed = await createSession(env.ctx, env.snap.byHandle.get("zed")!, "cli");
  const g = await ok("admin", "POST", "/v1/telemetry/gates", { all_projects: true });
  gateCreds = { id: g.id, secret: g.secret };
});
afterAll(() => env.close());

test("12 analytics: posthog-node and @mue/telemetry track → events / dau / adoption / funnel answer; nothing appears in any channel", async () => {
  const p = await project("ana");
  const s = stack();
  const before = await threadCount();
  const ph = posthogNode(p.key, s.transport);
  for (const u of ["u1", "u2", "u3"]) ph.capture({ distinctId: u, event: "visit", properties: { $release: "web@1", $environment: "production" } });
  ph.capture({ distinctId: "u1", event: "buy", properties: { $release: "web@2" } });
  await ph.shutdown();
  const a = analytics({ dsn: p.dsn, release: "web@2", environment: "production", transport: s.transport, flushInterval: 0 });
  a.identify("u2");
  a.track("buy", { plan: "pro" });
  expect(await a.flush(5000)).toBe(true);
  await s.gate.flush();
  await rollupAnalytics(env.ctx);
  const ev = await ok("bob", "GET", "/v1/telemetry/analytics/events?project=ana");
  expect(Object.fromEntries(ev.events.map((e: any) => [e.event, e.events]))).toMatchObject({ visit: 3, buy: 2 });
  const rows = await env.tsql<{ wire: string; release: string | null; environment: string | null }[]>`select wire, release, environment from analytics_events where project_id = ${p.id} and event = 'buy' order by wire`;
  expect([...rows]).toEqual([{ wire: "posthog", release: "web@2", environment: "production" }, { wire: "posthog", release: "web@2", environment: "production" }]);
  expect((await ok("bob", "GET", "/v1/telemetry/analytics/wau?project=ana")).wau).toBeGreaterThanOrEqual(3);
  const ad = await ok("bob", "GET", "/v1/telemetry/analytics/adoption?project=ana&event=buy&by=release");
  expect(ad.releases.map((r: any) => r.release)).toEqual(["web@2"]);
  const f = await ok("bob", "GET", "/v1/telemetry/analytics/funnel?project=ana&steps=visit,buy");
  // u2 visited through posthog-node and bought through @mue/telemetry: one actor across wires (the same hash)
  expect(f.steps.map((x: any) => x.actors)).toEqual([3, 2]);
  expect(await threadCount()).toBe(before);
}, 30_000);

test("13 flags: flags new 50 % a/b → posthog-node /flags and @mue/telemetry flag() agree; set 0 → off after the config TTL; history has both", async () => {
  const p = await project("flg");
  await ok("bob", "POST", "/v1/telemetry/projects/flg/flags", { key: "checkout", rollout: 50, variants: [{ key: "a", rollout: 50 }, { key: "b", rollout: 50 }] });
  const s = stack();
  const ph = posthogNode(p.key, s.transport);
  const mue = analytics({ dsn: p.dsn, release: "web@1", environment: "production", transport: s.transport, flagsTtl: 0, flushInterval: 0 });
  let on = 0;
  for (let i = 0; i < 20; i++) {
    const id = `user-${i}`;
    const viaPosthog = await ph.getFeatureFlag("checkout", id);
    mue.identify(id);
    const viaMue = await mue.flag("checkout");
    expect([id, viaMue]).toEqual([id, viaPosthog ?? false]);
    if (viaMue) on++;
  }
  expect(on).toBeGreaterThan(0);
  expect(on).toBeLessThan(20);
  await ok("bob", "POST", "/v1/telemetry/projects/flg/flags/checkout", { rollout: 0 });
  s.clock.advance(31_000);
  for (let i = 0; i < 20; i++) {
    mue.identify(`user-${i}`);
    expect(await mue.flag("checkout")).toBe(false);
  }
  await ph.shutdown();
  const h = await ok("bob", "GET", "/v1/telemetry/projects/flg/flags/checkout/history");
  expect(h.changes.map((c: any) => c.version)).toEqual([2, 1]);
}, 30_000);

test("14 flags on errors: an error from a flag=on user carries the flag; errors show breaks its events down by flag value", async () => {
  const p = await project("ferr");
  await ok("admin", "POST", "/v1/telemetry/projects/ferr/flags", { key: "beta", rollout: 100 });
  const s = stack();
  const c = init({ dsn: p.dsn, release: "web@1", environment: "production", transport: s.transport, autoCapture: false });
  c.setUser({ id: "u-beta" });
  c.captureException(new Error("beta broke"));
  await c.flush(5000);
  await s.gate.flush();
  const [iss] = (await ok("bob", "GET", "/v1/telemetry/issues?project=ferr")).issues;
  const shown = await ok("bob", "GET", `/v1/telemetry/issues/${iss.id}`);
  expect(shown.flags).toEqual([{ flag: "beta", value: "true", events: 1 }]);
}, 30_000);

test("15 canary guard: a guarded 50 % flag and an error loop from flag=on users → one proposal naming the command, one message; the flag stays until a member confirms", async () => {
  const p = await project("kill");
  await ok("admin", "POST", "/v1/telemetry/projects/kill/flags", { key: "risky", rollout: 50, guard: { issue_events: 5, window_minutes: 10 } });
  const s = stack();
  const c = init({ dsn: p.dsn, release: "web@1", environment: "production", transport: s.transport, autoCapture: false });
  // users the flag is on for: evaluated by Mue as the gate does
  const onUsers: string[] = [];
  for (let i = 0; onUsers.length < 8 && i < 200; i++) {
    const r = await ok("admin", "POST", "/v1/telemetry/projects/kill/flags-eval", { distinct_id: `k${i}`, key: "risky" });
    if (r.flags["risky"].value === true) onUsers.push(`k${i}`);
  }
  for (const u of onUsers) {
    c.setUser({ id: u });
    c.captureException(new Error("risky path failed"));
  }
  await c.flush(5000);
  await s.gate.flush();
  await emitTransitions(env.ctx);
  expect(await evaluateGuards(env.ctx)).toBe(1);
  expect(await evaluateGuards(env.ctx)).toBe(0);
  // Proposed, not done: the flag is as it was.
  expect((await ok("bob", "GET", "/v1/telemetry/flags?project=kill")).flags[0]).toMatchObject({ key: "risky", rollout: 50, version: 1 });
  const [iss] = (await ok("bob", "GET", "/v1/telemetry/issues?project=kill")).issues;
  const [th] = await threadsOf(iss.id);
  const n = await messagesIn(th!.id);
  await emitTransitions(env.ctx);
  expect(await messagesIn(th!.id)).toBe(n + 1);
  expect(await threadsOf(iss.id)).toHaveLength(1);
  const [msg] = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${th!.id} order by created_at desc limit 1`;
  expect(msg!.body).toContain("**Rollback proposed**");
  expect(msg!.body).toContain("`mue flags set risky --project kill --off`");
  const t = (await ok("bob", "GET", `/v1/telemetry/issues/${iss.id}`)).transitions.filter((x: any) => x.kind === "guard");
  expect(t).toHaveLength(1);
  const a = analytics({ dsn: p.dsn, release: "web@1", environment: "production", transport: s.transport, flagsTtl: 0, flushInterval: 0 });
  a.identify(onUsers[0]!);
  expect(await a.flag("risky")).toBe(true);
  // A member confirms with the command the message names; the gate serves it off after its config TTL.
  await ok("admin", "POST", "/v1/telemetry/projects/kill/flags/risky", { enabled: false, reason: "confirming the guard's proposal" });
  s.clock.advance(31_000);
  expect(await a.flag("risky")).toBe(false);
}, 30_000);

test("15b forged users (the Opus probe): ids found offline from the public hash, sent as user.id through the public DSN → a proposal only; the flag stays at 50 %", async () => {
  const p = await project("forge");
  await ok("admin", "POST", "/v1/telemetry/projects/forge/flags", { key: "risky", rollout: 50, guard: { issue_events: 5, window_minutes: 10 } });
  // No Mue call: the bucket is sha1("<key>.<id>"), PostHog's public hash.
  const on: string[] = [];
  for (let i = 0; on.length < GUARD_MIN_USERS; i++) if ((await hash("risky", `mallory${i}`)) < 0.5) on.push(`mallory${i}`);
  const s = stack();
  const c = init({ dsn: p.dsn, release: "web@1", environment: "production", transport: s.transport, autoCapture: false });
  for (let i = 0; i < 6; i++) {
    c.setUser({ id: on[i % on.length]! });
    c.captureException(new Error("forged checkout failure"));
  }
  await c.flush(5000);
  await s.gate.flush();
  expect(await evaluateGuards(env.ctx)).toBe(1);
  const [flag] = (await ok("bob", "GET", "/v1/telemetry/flags?project=forge")).flags;
  expect(flag).toMatchObject({ key: "risky", rollout: 50, version: 1 });
  const [iss] = (await ok("bob", "GET", "/v1/telemetry/issues?project=forge")).issues;
  expect((await ok("bob", "GET", `/v1/telemetry/issues/${iss.id}`)).transitions.filter((x: any) => x.kind === "guard")).toHaveLength(1);
  await emitTransitions(env.ctx);
  expect(await threadsOf(iss.id)).toHaveLength(1);
  s.clock.advance(31_000);
  const a = analytics({ dsn: p.dsn, release: "web@1", environment: "production", transport: s.transport, flagsTtl: 0, flushInterval: 0 });
  a.identify(on[0]!);
  expect(await a.flag("risky")).toBe(true);
}, 30_000);

test("16 metrics alert: a client app's v2 slow route → one metric issue + one thread; recovery → resolved quietly, no thread", async () => {
  const p = await project("metr");
  const s = stack();
  const start = Math.floor(Date.now() / 60_000) * 60_000 - 35 * 60_000;
  let t = start;
  const m1 = metrics({ dsn: p.dsn, release: "v1", transport: s.transport, now: () => t, lagInterval: 0, timers: { setInterval: () => 0, clearInterval: () => {} } as never });
  for (let minute = 0; minute < 30; minute++) {
    for (let i = 0; i < 150; i++) m1.record("GET /checkout", 10);
    t += 60_000;
  }
  await m1.flush();
  const m2 = metrics({ dsn: p.dsn, release: "v2", transport: s.transport, now: () => t, lagInterval: 0, timers: { setInterval: () => 0, clearInterval: () => {} } as never });
  for (let minute = 0; minute < 5; minute++) {
    for (let i = 0; i < 150; i++) m2.record("GET /checkout", 40);
    t += 60_000;
  }
  await m2.flush();
  await s.gate.flush();
  expect(await evaluateAlerts(env.ctx)).toBe(1);
  await emitTransitions(env.ctx);
  const [iss] = (await ok("bob", "GET", "/v1/telemetry/issues?project=metr&kind=metric")).issues;
  expect(iss.fingerprint_hash).toBe("metric:route_latency:GET /checkout");
  expect(await threadsOf(iss.id)).toHaveLength(1);
  expect(await evaluateAlerts(env.ctx)).toBe(0);
  // v3 fixes it: the slow minutes age out of the window, and 15 quiet minutes resolve it with no thread or message
  await env.tsql`delete from metrics_minute where project_id = ${p.id} and release = 'v2'`;
  await env.tsql`update error_issues set last_seen = now() - interval '16 minutes' where id = ${iss.id}`;
  const [th] = await threadsOf(iss.id);
  const n = await messagesIn(th!.id);
  await evaluateAlerts(env.ctx);
  await emitTransitions(env.ctx);
  expect((await ok("bob", "GET", `/v1/telemetry/issues/${iss.id}`)).issue.status).toBe("resolved");
  expect(await messagesIn(th!.id)).toBe(n);
  expect(await threadsOf(iss.id)).toHaveLength(1);
}, 30_000);

test("17 escalating and expected reopen: expect --below 10/h then 50 events → reopened; an issue at 10× its week → one escalating message", async () => {
  const p = await project("esc");
  const s = stack();
  const c = init({ dsn: p.dsn, release: "web@1", environment: "production", transport: s.transport, autoCapture: false });
  const loop = async (n: number, msg: string) => {
    for (let i = 0; i < n; i++) c.captureMessage(msg, "error");
    await c.flush(5000);
    await s.gate.flush();
  };
  await loop(1, "expected noise");
  await emitTransitions(env.ctx);
  const [exp] = (await ok("bob", "GET", "/v1/telemetry/issues?project=esc")).issues;
  await ok("bob", "POST", `/v1/telemetry/issues/${exp.id}/expect`, { below: "10/h" });
  s.clock.advance(120_000);
  await loop(50, "expected noise");
  expect(await evaluateEscalations(env.ctx)).toBe(1);
  const shown = await ok("bob", "GET", `/v1/telemetry/issues/${exp.id}`);
  expect(shown.issue.status).toBe("open");
  expect(shown.transitions[0]).toMatchObject({ kind: "escalating", from_status: "expected", to_status: "open" });
  // escalating: an open issue a day old whose hour is far above its week
  await env.tsql`update error_issues set first_seen = now() - interval '3 days', escalated_at = null where id = ${exp.id}`;
  await env.tsql`update error_issue_hourly set events = 500 where issue_id = ${exp.id} and hour = date_trunc('hour', now())`;
  await emitTransitions(env.ctx);
  const [th] = await threadsOf(exp.id);
  const n = await messagesIn(th!.id);
  expect(await evaluateEscalations(env.ctx)).toBe(1);
  await emitTransitions(env.ctx);
  expect(await messagesIn(th!.id)).toBe(n + 1);
  expect(await evaluateEscalations(env.ctx)).toBe(0);
}, 30_000);

test("18 feedback: captureException → eventId → captureFeedback → on errors show and errors feedback; the email never stored, no contact hash (PG: the SDK scrubbed it, S3)", async () => {
  const p = await project("fdb");
  const s = stack();
  const c = init({ dsn: p.dsn, release: "web@1", environment: "production", transport: s.transport, autoCapture: false });
  const eventId = c.captureException(new Error("save failed"));
  expect(c.lastEventId()).toBe(eventId);
  c.captureFeedback({ eventId, message: "I lost my draft", name: "Ada", email: "ada@example.com" });
  await c.flush(5000);
  await s.gate.flush();
  // the feedback and its event may ride concurrent batches: the leader links what ingest could not see
  await linkFeedback(env.ctx);
  const [iss] = (await ok("bob", "GET", "/v1/telemetry/issues?project=fdb")).issues;
  const shown = await ok("bob", "GET", `/v1/telemetry/issues/${iss.id}`);
  expect(shown.issue.feedback).toBe(1);
  expect(shown.feedback).toEqual([expect.objectContaining({ message: "I lost my draft", name: "Ada", contact_hash: null })]);
  const all = await ok("bob", "GET", "/v1/telemetry/feedback?project=fdb");
  expect(all.feedback).toHaveLength(1);
  const raw = JSON.stringify(await env.tsql`select * from feedback where project_id = ${p.id}`);
  expect(raw).not.toContain("ada@example.com");
}, 30_000);

test("19 abuse on P2 paths: oversized props, a gzip bomb, NUL/surrogates, 10k exposures, a public key on definitions, an unknown path; no flags secret in the browser .env", async () => {
  const p = await project("abuse");
  const s = stack();
  const post = (path: string, body: BodyInit, headers: Record<string, string> = {}) => s.gate.fetch(new Request(`${GATE}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));
  const big = { api_key: p.key, event: "big", distinct_id: "u", properties: { blob: "x".repeat(40_000) } };
  expect((await post("/e/", JSON.stringify(big))).status).toBe(200);
  const bomb = gzipSync(Buffer.alloc(8 * 1024 * 1024, 0x20));
  expect((await post("/batch/", bomb, { "content-type": "text/plain" })).status).toBeGreaterThanOrEqual(400);
  expect((await post("/e/", JSON.stringify({ api_key: p.key, event: "bad\u0000name\ud800", distinct_id: "u" }))).status).toBe(200);
  const exposures = Array.from({ length: 1000 }, () => ({ event: "$feature_flag_called", distinct_id: "u", properties: { $feature_flag: "x", $feature_flag_response: true } }));
  for (let i = 0; i < 10; i++) expect((await post("/batch/", JSON.stringify({ api_key: p.key, batch: exposures }))).status).toBe(200);
  const defs = await s.gate.fetch(new Request(`${GATE}/flags/definitions?token=${p.key}`, { headers: { authorization: `Bearer ${p.key}` } }));
  expect(defs.status).toBe(401);
  expect((await post("/nope/", "{}")).status).toBe(404);
  await s.gate.flush();
  const stored = await env.tsql<{ event: string }[]>`select event from analytics_events where project_id = ${p.id} and event like 'bad%'`;
  expect(stored.map((r) => r.event)).toEqual(["badname�"]);
  const drops = await ok("admin", "GET", "/v1/telemetry/drops?project=abuse");
  expect(drops.drops.some((d: any) => d.reason === "too_large")).toBe(true);
  // the browser .env snippet never carries a flags secret
  const sec = await ok("admin", "POST", "/v1/telemetry/projects/abuse/keys", { kind: "flags_secret" });
  const pub = await ok("admin", "POST", "/v1/telemetry/projects/abuse/keys", {});
  expect(pub.env).not.toContain(sec.key.public_key);
  expect(pub.env).not.toContain("MUE_FLAGS_SECRET");
}, 60_000);

test("20 per-key retry_after: a leaked browser key floods; the server key in the same project keeps landing", async () => {
  const p = await project("leak", "gate_limits: { key: 5, analytics: 5 }\n");
  const server = (await ok("admin", "POST", "/v1/telemetry/projects/leak/keys", {})).key.public_key;
  const s = stack();
  const flood = analytics({ dsn: p.dsn, release: "web@1", environment: "production", transport: s.transport, flushInterval: 0, flushAt: 1 });
  for (let i = 0; i < 40; i++) flood.track("spam");
  await flood.flush(5000);
  await s.gate.flush();
  // one more post carries Mue's per-key answer to the gate
  flood.track("spam");
  await flood.flush(5000);
  await s.gate.flush();
  const serverDsn = p.dsn.replace(p.key, server);
  const sa = analytics({ dsn: serverDsn, release: "api@1", environment: "production", transport: s.transport, flushInterval: 0 });
  sa.track("server_event");
  await sa.flush(5000);
  await s.gate.flush();
  const rows = await env.tsql<{ event: string; n: number }[]>`select event, count(*)::int as n from analytics_events where project_id = ${p.id} group by 1`;
  const by = Object.fromEntries(rows.map((r) => [r.event, r.n]));
  expect(by["server_event"]).toBe(1);
  expect(by["spam"]).toBeLessThan(41);
}, 30_000);

test("S1 canary: an email, a Bearer token and an id in every client string of every wire the gate takes → 0 hits in every telemetry table and every forwarded body", async () => {
  const MAIL = "canary.person@leak.example";
  const TOKEN = "CanaryTok3nValue9f8e7d";
  // A Mue-shaped token (43 base64url characters, digits and both cases): an id the scrubber knows as a secret.
  const ID = `CanaryId7${"x".repeat(34)}`;
  const C = `${MAIL} Bearer ${TOKEN} ${ID}`;
  const p = await project("canary", "metrics: { split_by_flag: checkout }\n");
  await ok("admin", "POST", "/v1/telemetry/projects/canary/flags", { key: "checkout", rollout: 50, variants: [{ key: "a", rollout: 50 }, { key: "b", rollout: 50 }] });
  const forwarded: string[] = [];
  const s = stack({ onForward: (bytes) => forwarded.push(new TextDecoder().decode(bytes)) },
    JSON.stringify({ canary: { sentry: "https://f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0@sink.example/4242", posthog: { host: "https://ph.example", key: "phc_fwd" } } }));
  const post = (path: string, body: BodyInit, headers: Record<string, string> = {}) =>
    s.gate.fetch(new Request(`${GATE}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${p.key}`, ...headers }, body }));
  const minute = Math.floor(Date.now() / 60_000) * 60_000 - 60_000;
  const hist = new Array<number>(BUCKETS).fill(0);
  hist[3] = 1;
  const row = (kind: string, name: string, flag: string) => ({ minute, kind, name, flag, count: 1, errors: 0, sum: 3, max: 3, hist });
  // /v1/m: release, environment, every kind's name, flag values (the split flag's and another's)
  const m = await post("/v1/m", JSON.stringify({ release: C, environment: C, rows: [
    row("route", `GET /a/${C}`, `checkout=${C}`), row("pool", C, "checkout=a"), row("db", C, `${C}=1`), row("vital", C, ""),
  ] }));
  expect(m.status).toBe(200);
  // capture v1 as @mue/telemetry sends it: an analytics event, every string (its feedback is the envelope's item below)
  const uuid = crypto.randomUUID();
  const a = await post("/i/v1/analytics/events", JSON.stringify({ created_at: new Date().toISOString(), batch: [{ event: C, uuid, distinct_id: C, timestamp: new Date().toISOString(), session_id: C,
    properties: { $lib: "mue-telemetry", $release: C, $environment: C, p: C, [C]: C, deep: { x: [C] }, "$feature/checkout": C, [`$feature/${C}`]: true } }] }));
  expect([a.status, await a.json()]).toEqual([200, { results: { [uuid]: { result: "ok" } } }]);
  // PostHog capture v0
  expect((await post("/e/", JSON.stringify({ api_key: p.key, event: C, distinct_id: C, properties: { $release: C, $environment: C, $session_id: C, x: C, "$feature/checkout": C } }), {})).status).toBe(200);
  // envelope: an error event, a feedback item (payload release / environment / tags / url / name / message) and a user_report
  const env1 = serializeEnvelope({ header: { sent_at: new Date().toISOString() }, items: [
    { header: { type: "event" }, payload: jsonPayload({ event_id: hexId(), timestamp: Date.now() / 1000, level: "error", release: C, environment: C, message: C, tags: { t: C, [C]: C },
      user: { id: C, email: MAIL }, extra: { e: C }, exception: { values: [{ type: "Error", value: C, stacktrace: { frames: [{ filename: "src/a.ts", function: C, in_app: true }] } }] } }) },
    { header: { type: "feedback" }, payload: jsonPayload({ event_id: hexId(), timestamp: Date.now() / 1000, type: "feedback", release: C, environment: C, tags: { page: C, [C]: C },
      contexts: { feedback: { message: C, name: C, contact_email: MAIL, url: `https://app.example/?q=${C}`, associated_event_id: hexId() } } }) },
    { header: { type: "user_report" }, payload: jsonPayload({ event_id: hexId(), name: C, email: MAIL, comments: C }) },
  ] });
  const e = await s.gate.fetch(new Request(`${GATE}/api/${p.num}/envelope/`, { method: "POST", headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${p.key}` }, body: env1 as BodyInit }));
  expect(e.status).toBe(200);
  await s.gate.flush();

  // Everything landed (so 0 hits means scrubbed, not lost) ...
  const count = async (table: string) => Number((await env.tsql.unsafe(`select count(*) as n from telemetry.${table} where project_id = $1`, [p.id]))[0]!['n']);
  expect([await count("metrics_minute"), await count("analytics_events"), await count("feedback"), await count("error_events")]).toEqual([4, 2, 2, 1]);
  expect(forwarded.length).toBeGreaterThanOrEqual(3);
  // ... and nowhere: every telemetry table (partitions through their parents), every forwarded body.
  const tables = await env.tsql<{ name: string }[]>`
    select c.relname as name from pg_class c where c.relnamespace = 'telemetry'::regnamespace and c.relkind in ('r', 'p') and not c.relispartition order by 1`;
  expect(tables.length).toBeGreaterThan(10);
  let dump = "";
  for (const t of tables) dump += JSON.stringify(await env.tsql.unsafe(`select * from telemetry."${t.name}"`)) + "\n";
  for (const [where, text] of [["tables", dump], ["forwarded", forwarded.join("\n")]] as const) {
    for (const c of [MAIL, TOKEN, ID]) expect(`${where}: ${text.includes(c) ? c : "clean"}`).toBe(`${where}: clean`);
  }
}, 30_000);

test("R3 straddle canary (Q6): an email and a Bearer token starting just before each field's limit (release, feedback message, metric name, error message) on every wire → 0 hits of their prefix in every telemetry table and forwarded body", async () => {
  // Each secret's visible part at a bare cut: the email's local part and `@`, or `Bearer` and 4 characters (too short for
  // the Bearer rule after the cut). Scrubbed before the cut, neither survives.
  const SECRETS = [{ value: "qsix.person@leak.example", visible: 15, probe: "qsix.pe" }, { value: "Bearer Zq6~Tok3nValue9f8e7d", visible: 11, probe: "Zq6~" }];
  const at = (limit: number, secret: (typeof SECRETS)[number]) => `${"x".repeat(limit - secret.visible - 1)} ${secret.value} and more`;
  const p = await project("cutcanary");
  const forwarded: string[] = [];
  const s = stack({ onForward: (bytes) => forwarded.push(new TextDecoder().decode(bytes)) },
    JSON.stringify({ cutcanary: { sentry: "https://f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0@sink.example/4243", posthog: { host: "https://ph.example", key: "phc_fwd" } } }));
  const post = (path: string, body: string) =>
    s.gate.fetch(new Request(`${GATE}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${p.key}` }, body }));
  const minute = Math.floor(Date.now() / 60_000) * 60_000 - 60_000;
  const hist = new Array<number>(BUCKETS).fill(0);
  hist[3] = 1;
  for (const secret of SECRETS) {
    const rel = at(200, secret);
    expect((await post("/v1/m", JSON.stringify({ release: rel, rows: [{ minute, kind: "pool", name: at(200, secret), flag: "", count: 1, errors: 0, sum: 3, max: 3, hist }] }))).status).toBe(200);
    expect((await post("/i/v1/analytics/events", JSON.stringify({ created_at: new Date().toISOString(),
      batch: [{ event: "e", uuid: crypto.randomUUID(), distinct_id: "u1", timestamp: new Date().toISOString(), properties: { $lib: "mue-telemetry", $release: rel } }] }))).status).toBe(200);
    expect((await post("/e/", JSON.stringify({ api_key: p.key, event: "v0", distinct_id: "u2", properties: { $release: rel } }))).status).toBe(200);
    const env1 = serializeEnvelope({ header: { sent_at: new Date().toISOString() }, items: [
      { header: { type: "event" }, payload: jsonPayload({ event_id: hexId(), timestamp: Date.now() / 1000, level: "error", release: rel, message: at(8192, secret),
        exception: { values: [{ type: "Error", value: at(8192, secret) }] } }) },
      { header: { type: "feedback" }, payload: jsonPayload({ event_id: hexId(), timestamp: Date.now() / 1000, type: "feedback", release: rel, contexts: { feedback: { message: at(4096, secret) } } }) },
    ] });
    expect((await s.gate.fetch(new Request(`${GATE}/api/${p.num}/envelope/`, { method: "POST", headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${p.key}` }, body: env1 as BodyInit }))).status).toBe(200);
  }
  await s.gate.flush();

  const count = async (table: string) => Number((await env.tsql.unsafe(`select count(*) as n from telemetry.${table} where project_id = $1`, [p.id]))[0]!["n"]);
  expect([await count("analytics_events"), await count("feedback"), await count("error_events")]).toEqual([4, 2, 2]);
  expect(await count("metrics_minute")).toBeGreaterThanOrEqual(1);
  expect(forwarded.length).toBeGreaterThanOrEqual(2);
  const tables = await env.tsql<{ name: string }[]>`
    select c.relname as name from pg_class c where c.relnamespace = 'telemetry'::regnamespace and c.relkind in ('r', 'p') and not c.relispartition order by 1`;
  let dump = "";
  for (const t of tables) dump += JSON.stringify(await env.tsql.unsafe(`select * from telemetry."${t.name}"`)) + "\n";
  // Landed with its text up to the cut (so 0 hits means scrubbed, not lost).
  expect(dump).toContain("x".repeat(150));
  for (const [where, text] of [["tables", dump], ["forwarded", forwarded.join("\n")]] as const) {
    for (const { probe } of SECRETS) expect(`${where}: ${text.includes(probe) ? probe : "clean"}`).toBe(`${where}: clean`);
  }
}, 30_000);

test("R1 precision next to the S1 canary: a defined flag's own variants (new-auth-flow=variant-b, checkout-session-v2=control) keep their values in analytics_events.flags and the forwarded body on @mue/telemetry's v1, PostHog v0 and v1; other values still scrubbed", async () => {
  const TOKEN = "PrecisionTok3nValue9f8e7d";
  const p = await project("precision");
  for (const [key, variants] of [["new-auth-flow", ["control", "variant-b"]], ["checkout-session-v2", ["control", "test"]]] as const) {
    await ok("admin", "POST", "/v1/telemetry/projects/precision/flags", { key, rollout: 50, variants: variants.map((k) => ({ key: k, rollout: 50 })) });
  }
  const forwarded: string[] = [];
  const s = stack({ onForward: (bytes) => forwarded.push(new TextDecoder().decode(bytes)) },
    JSON.stringify({ precision: { posthog: { host: "https://ph.example", key: "phc_fwd" } } }));
  const post = (path: string, body: string) =>
    s.gate.fetch(new Request(`${GATE}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${p.key}` }, body }));
  const own = { "new-auth-flow": "variant-b", "checkout-session-v2": "control" };
  // Beside them: a defined flag with a value it cannot have, and an undefined flag whose key holds a deny word.
  const feature = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [`$feature/${k}`, v]));
  const theirs = { "session-token-flag": "on" };
  expect((await post("/i/v1/analytics/events", JSON.stringify({ created_at: new Date().toISOString(), batch: [
    { event: "mue", uuid: crypto.randomUUID(), distinct_id: "u1", timestamp: new Date().toISOString(), properties: { $lib: "mue-telemetry", ...feature(own), ...feature(theirs) } },
  ] }))).status).toBe(200);
  expect((await post("/e/", JSON.stringify({ api_key: p.key, event: "v0", distinct_id: "u2", properties: { ...feature(own), ...feature(theirs) } }))).status).toBe(200);
  expect((await post("/i/v1/analytics/events", JSON.stringify({ created_at: new Date().toISOString(), batch: [
    { event: "v1", uuid: crypto.randomUUID(), distinct_id: "u3", timestamp: new Date().toISOString(), properties: { ...feature(own), "$feature/new-auth-flow": `Bearer ${TOKEN}` } },
  ] }))).status).toBe(200);
  await s.gate.flush();

  const rows = await env.tsql<{ event: string; flags: Record<string, unknown> }[]>`select event, flags from analytics_events where project_id = ${p.id} order by event`;
  expect(Object.fromEntries(rows.map((r) => [r.event, r.flags]))).toEqual({
    mue: { ...own, "session-token-flag": "[Filtered]" },
    v0: { ...own, "session-token-flag": "[Filtered]" },
    // Not one of its variants: the value is client text, scrubbed as before (the key's deny word `auth`).
    v1: { "new-auth-flow": "[Filtered]", "checkout-session-v2": "control" },
  });
  const sent = forwarded.join("\n");
  for (const [k, v] of Object.entries(own)) expect(sent).toContain(`"$feature/${k}":"${v}"`);
  expect(sent).not.toContain(TOKEN);
}, 30_000);

test("S2 guard past the store cap, through the gate: 22 errors from 22 flag=on users in one minute, store 10, guard 15/10 → trips; events 22, ≤ 10 rows", async () => {
  const p = await project("gcap", "store_per_minute: 10\ngate_limits: { key: 600, fingerprint: 1000, analytics: 6000 }\n");
  await ok("admin", "POST", "/v1/telemetry/projects/gcap/flags", { key: "risky", rollout: 50, guard: { issue_events: 15, window_minutes: 10 } });
  const onUsers: string[] = [];
  for (let i = 0; onUsers.length < 22 && i < 500; i++) {
    const r = await ok("admin", "POST", "/v1/telemetry/projects/gcap/flags-eval", { distinct_id: `g${i}`, key: "risky" });
    if (r.flags["risky"].value === true) onUsers.push(`g${i}`);
  }
  expect(onUsers).toHaveLength(22);
  const s = stack();
  const send = async (users: string[]) => {
    const res = await s.gate.fetch(errorsReq(p, users.map((u) => ({ level: "error", message: "checkout loop failed", environment: "production", user: { id: u } }))));
    expect(res.status).toBe(200);
    await s.gate.flush();
  };
  // 11 reach Mue: 10 stored, the 11th counted, and the gates told to drop the group for the rest of the minute ...
  await send(onUsers.slice(0, 11));
  // ... so the next 11 stop at the gate (directive), reported per fingerprint.
  await send(onUsers.slice(11));
  const [iss] = await env.tsql<{ id: string; events: number }[]>`select id, events::int from error_issues where project_id = ${p.id}`;
  const [stored] = await env.tsql<{ n: number }[]>`select count(*)::int as n from error_events where project_id = ${p.id}`;
  const [dropped] = await env.tsql<{ n: number }[]>`select coalesce(sum(count), 0)::int as n from ingest_drops where project_id = ${p.id} and reason = 'directive'`;
  expect({ events: iss!.events, stored: stored!.n, directive: dropped!.n }).toEqual({ events: 22, stored: 10, directive: 11 });
  expect(await evaluateGuards(env.ctx)).toBe(1);
  // proposed only (Fable P2-10)
  expect((await ok("bob", "GET", "/v1/telemetry/flags?project=gcap")).flags[0]).toMatchObject({ key: "risky", rollout: 50 });
}, 30_000);

test("S2 the gate's fingerprint bucket counts too: 22 errors of one group in one request, bucket 10 → 12 refused at the gate, events 22", async () => {
  const p = await project("gbucket", "store_per_minute: 10\ngate_limits: { key: 600, fingerprint: 10, analytics: 6000 }\n");
  const s = stack();
  const res = await s.gate.fetch(errorsReq(p, Array.from({ length: 22 }, (_, i) => ({ level: "error", message: "bucket loop failed", user: { id: `b${i}` } }))));
  expect(res.status).toBe(429);
  await s.gate.flush();
  const [iss] = await env.tsql<{ events: number }[]>`select events::int from error_issues where project_id = ${p.id}`;
  const [limited] = await env.tsql<{ n: number }[]>`select coalesce(sum(count), 0)::int as n from ingest_drops where project_id = ${p.id} and reason = 'fingerprint_limited'`;
  expect({ events: iss!.events, limited: limited!.n }).toEqual({ events: 22, limited: 12 });
}, 30_000);

test("22 a Vite app (sourcemapDebugIds), uploaded then deployed: one issue whose thread shows the original file, line, function and 5 context lines", async () => {
  // A throw under five shared frames (each checks its result, so no frame is a tail call or inlined).
  const src = `export interface Line { qty: number; product?: { price: { amount: number } } }
export function checkout(lines: Line[]): number { const t = total(lines); if (t < 0) throw new RangeError("negative"); return t; }
function total(lines: Line[]): number { let n = 0; for (const l of lines) n += lineAmount(l); return n; }
function lineAmount(l: Line): number { const p = unitPrice(l); if (p < 0) throw new RangeError("negative"); return p * l.qty; }
function unitPrice(l: Line): number { const a = priceOf(l); if (Number.isNaN(a)) throw new TypeError("nan"); return a; }
function priceOf(l: Line): number {
  const amount = l.product!.price.amount;
  return amount;
}
export function audit(l: Line): number[] { return [total([l]), lineAmount(l), unitPrice(l), priceOf(l)]; }
(globalThis as any).__shop = { checkout, audit };
`;
  const throwLine = src.split("\n").findIndex((l) => l.includes("l.product!.price.amount")) + 1;
  // The real path: a stack names it, and the uploaded names must too when TMPDIR is a symlink.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mue-e2e-vite-")));
  try {
    const p = await project("vite22");
    writeFileSync(join(root, "index.html"), `<!doctype html><script type="module" src="./main.ts"></script>`);
    writeFileSync(join(root, "main.ts"), src);
    const { build } = await import("vite");
    const out = join(root, "dist");
    await build({ root, configFile: false, logLevel: "silent", build: { outDir: out, sourcemap: true, minify: true, modulePreload: { polyfill: false }, rollupOptions: { output: { sourcemapDebugIds: true } } } });
    // As `mue telemetry sourcemaps upload` sends them.
    const { artifacts } = await walkBuild(out);
    expect(artifacts).toHaveLength(1);
    const up = await app.fetch(new Request("http://test/v1/telemetry/projects/vite22/sourcemaps", {
      method: "POST", headers: { authorization: `Bearer ${tokens.bob}`, "content-type": "application/json", "content-encoding": "gzip" }, body: uploadBody("vite22", "shop@1", artifacts[0]!) as BodyInit,
    }));
    expect([up.status, ((await up.json()) as { status: string }).status]).toEqual([200, "stored"]);
    await import(join(out, "assets", readdirSync(join(out, "assets")).find((f) => f.endsWith(".js"))!));
    const s = stack();
    const client = init({ dsn: p.dsn, release: "shop@1", environment: "production", transport: s.transport, autoCapture: false });
    client.addBreadcrumb({ category: "ui.action", message: "click Checkout", timestamp: Date.now() / 1000 });
    try {
      (globalThis as any).__shop.checkout([{ qty: 1 }]);
    } catch (e) {
      client.captureException(e);
    }
    expect(await client.flush(10_000)).toBe(true);
    await s.gate.flush();
    const [ev] = await env.tsql<{ sym_status: string | null; frames_sym: any }[]>`select sym_status, frames_sym from telemetry.error_events where project_id = ${p.id}`;
    expect(ev!.sym_status).toBe("ok");
    expect(ev!.frames_sym[0].frames.at(-1)).toMatchObject({ function: "priceOf", lineno: throwLine, mapped: true });
    await emitTransitions(env.ctx);
    const issues = await env.tsql<{ thread_id: string }[]>`select thread_id from telemetry.error_issues where project_id = ${p.id}`;
    expect(issues).toHaveLength(1);
    const [msg] = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${issues[0]!.thread_id} order by created_at, id limit 1`;
    expect(msg!.body).toMatch(new RegExp(`at priceOf \\(\\S*main\\.ts:${throwLine}:`));
    // 5 lines before, the line, 5 after.
    expect(msg!.body.split("\n").filter((l) => /^ {4}[ >] +\d+ \| /.test(l)).slice(0, 11)).toHaveLength(11);
    expect(msg!.body).toMatch(new RegExp(`> +${throwLine} \\|   const amount = l\\.product!\\.price\\.amount;`));
    expect(msg!.body).toContain("ui.action: click Checkout");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("28 a flood past analytics.events_per_minute from two keys: both refused with retry_after.analytics, every refusal counted, @mue/telemetry backs off, errors unaffected", async () => {
  const p = await project("aflood", "analytics: { events_per_minute: 4 }\n");
  const k2 = (await ok("admin", "POST", "/v1/telemetry/projects/aflood/keys", {})).key.public_key as string;
  const s = stack();
  const batch = (n: number) => Array.from({ length: n }, (_, i) => ({
    event: "flood", distinct_id: `f${i}`, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), properties: { $lib: "mue-telemetry" },
  }));
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    s.gate.fetch(new Request(`${GATE}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));
  /** capture v1 (`@mue/telemetry`, @posthog/core) with the project's first key; capture v0 (posthog-node) with its second. */
  const viaV1 = (n: number) => post("/i/v1/analytics/events", { created_at: new Date().toISOString(), batch: batch(n) }, { authorization: `Bearer ${p.key}` });
  const viaV0 = (n: number) => post("/batch/", { api_key: k2, batch: batch(n) });
  // 3 + 3 reach Mue in one flush: 6 past the project's 4 a minute, all stored (never thinned) ...
  expect(Object.values((await (await viaV1(3)).json()).results).every((r: any) => r.result === "ok")).toBe(true);
  expect(await (await viaV0(3)).json()).toEqual({ status: 1 });
  await s.gate.flush();
  // ... and Mue answers retry_after.analytics for the project: both keys are refused at the gate for the rest of the minute
  const r1 = await viaV1(2);
  const r1Body = await r1.json();
  expect(Object.values(r1Body.results).map((r: any) => r.result)).toEqual(["drop", "drop"]);
  expect(r1Body.quota_limited).toEqual(["events"]);
  expect(Number(r1.headers.get("retry-after"))).toBeGreaterThan(0);
  const r0 = await viaV0(3);
  expect(await r0.json()).toEqual({ status: 1, quota_limited: ["events"] });
  expect(Number(r0.headers.get("retry-after"))).toBeGreaterThan(0);
  // P4-1: @mue/telemetry backs off on that answer: one request refused, then no event inside the window, only the count of
  // what it threw away (P4-17)
  const sent: string[] = [];
  const a = analytics({ dsn: p.dsn, release: "web@1", environment: "production", flushInterval: 0, transport: (u, i) => (sent.push(new URL(u).pathname), s.transport(u, i)) });
  a.track("flood");
  await a.flush(5000);
  for (let i = 0; i < 5; i++) a.track("flood");
  expect(await a.flush(5000)).toBe(false);
  expect(sent).toEqual(["/i/v1/analytics/events", `/api/${p.num}/envelope/`]);
  // errors from the same keys flow
  expect((await s.gate.fetch(errorsReq(p, [{ level: "error", message: "still flows" }]))).status).toBe(200);
  await s.gate.flush();
  const [stored] = await env.tsql<{ n: number }[]>`select count(*)::int as n from analytics_events where project_id = ${p.id}`;
  const [refused] = await env.tsql<{ n: number }[]>`select coalesce(sum(count), 0)::int as n from ingest_drops where project_id = ${p.id} and reason = 'directive' and category = 'analytics'`;
  const [errors] = await env.tsql<{ n: number }[]>`select count(*)::int as n from error_events where project_id = ${p.id}`;
  const [errorDrops] = await env.tsql<{ n: number }[]>`select coalesce(sum(count), 0)::int as n from ingest_drops where project_id = ${p.id} and category = 'error'`;
  const [thrown] = await env.tsql<{ n: number }[]>`select sum(count)::int as n from ingest_drops where project_id = ${p.id} and source = 'client_report' and category = 'analytics' and reason = 'ratelimit_backoff'`;
  expect({ stored: stored!.n, refused: refused!.n, thrown: thrown!.n, errors: errors!.n, errorDrops: errorDrops!.n }).toEqual({ stored: 6, refused: 6, thrown: 5, errors: 1, errorDrops: 0 });
}, 30_000);

test("21 authority: a project without an issues channel is installation admins' alone; every cell is in telemetry-authority.test.ts", async () => {
  await ok("admin", "POST", "/v1/telemetry/projects", { slug: "auth21" });
  const r = await api("bob", "POST", "/v1/telemetry/projects/auth21/flags", { key: "x" });
  expect([r.status, r.json.code]).toEqual([404, "not_found"]);
  expect((await api("bob", "GET", "/v1/telemetry/flags?project=auth21")).status).toBe(404);
  expect((await api("admin", "POST", "/v1/telemetry/projects/auth21/flags", { key: "x" })).status).toBe(200);
}, 30_000);
