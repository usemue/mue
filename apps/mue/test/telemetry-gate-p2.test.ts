// The gate's P2 routes (plan telemetry-p2 Steps 4–5, "Edge limits", "Wire surface additions (gate)") end to end through
// `gate.fetch` against the fake Mue (mue-ingest-mock.ts) and fake upstreams (sentry-sink-mock.ts, PostHog mode): PostHog
// capture v0/v1 with real posthog-js 1.458.1 and posthog-node 6.8.4 bodies, flags at the edge, the definitions route,
// remote config, `@mue/telemetry` on capture v1 and `/flags?v=2` (and the cut arm B paths), `/v1/m`, feedback items,
// flag stamping on errors, the per-key and project-wide analytics directives, one test per edge-limits row, drop reconciliation per
// path, the PostHog dual-forward and CORS.
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { _INTERNAL_copyFlagsFromScopeToEvent, _INTERNAL_insertFlagToScope, withScope } from "@sentry/core";
import { PostHog } from "posthog-node";
import { MAX_PERSON_PROPERTIES } from "../src/gate/analytics-routes.ts";
import { errorFlags } from "../src/server/telemetry-ingest-p2.ts";
import { createGate, MAX_EVENT_FLAGS, type Fetch, type GateOptions } from "../src/gate/gate.ts";
import { validV0Batch } from "../src/telemetry/a-to-posthog.ts";
import { distinctHash, MAX_EVENT_BYTES } from "../src/telemetry/analytics.ts";
import { jsonPayload, serializeEnvelope } from "../src/telemetry/envelope.ts";
import { evaluateAll, FlagError, flagsV2Error, posthogDefinitionsBody, validateFlag, type FlagDef } from "../src/telemetry/flags.ts";
import { BUCKETS, MAX_METRIC_NAMES, MAX_METRIC_VALUE } from "../src/telemetry/metrics.ts";
import { hexId } from "../src/telemetry/normalize.ts";
import { MAX_ANALYTICS_EVENTS, remoteConfig } from "../src/telemetry/posthog.ts";
import type { GateConfig, GateProject } from "../src/telemetry/protocol.ts";
import { newSecret } from "../src/telemetry/sign.ts";
import { cpuMsOf } from "./cpu-time.ts";
import { mueIngestMock, type MueMockOptions } from "./mue-ingest-mock.ts";
import { posthogSinkMock, sentrySinkMock } from "./sentry-sink-mock.ts";

const APP = join(import.meta.dir, "..");
const enc = new TextEncoder();
const dec = new TextDecoder();
const GATE = "https://gate.example";
const UPSTREAM = "http://mue-private.internal:7777";
const GATE_ID = "tg_01gatep2test";
const SECRET = newSecret();
const PH_HOST = "https://ph.example";
const PH_KEY = "phc_upstream_project_key";
const SALT = "5a17".repeat(16);
const K1 = "1".repeat(32);
const K1B = "6".repeat(32);
const KS = "5ec7".repeat(8);
const K2 = "2".repeat(32);
const K3 = "3".repeat(32);
const K4 = "4".repeat(32);
const CONN_IP = "203.0.113.9";
const CORPUS = JSON.parse(readFileSync(join(APP, "test/fixtures/telemetry/scrub-corpus.json"), "utf8")) as { secrets: { id: string; value: string }[]; event: Record<string, any> };

const FLAGS: FlagDef[] = [
  { key: "beta", rollout: 100 },
  { key: "checkout", rollout: 50, variants: [{ key: "a", rollout: 50 }, { key: "b", rollout: 50 }] },
  { key: "off", enabled: false, rollout: 100 },
  { key: "vip-only", rollout: 0, targets: ["vip"], payload: { color: "red" } },
  { key: "pro", rollout: 100, conditions: [{ property: "plan", op: "exact", value: "pro" }] },
].map(validateFlag);

function project(over: Partial<GateProject> = {}): GateProject {
  return {
    num: 1, slug: "web", user_salt: SALT, allowed_origins: [], gate_limits: { key: 600, fingerprint: 100, analytics: 6000 }, scrub: { keys: [], patterns: [] }, residency: "any", forward: "allowed", flags: FLAGS,
    keys: [{ public_key: K1, allowed_origins: [], environment: null }, { public_key: K1B, allowed_origins: [], environment: null }, { public_key: KS, allowed_origins: [], environment: null, kind: "flags_secret" }],
    ...over,
  };
}

function baseConfig(): GateConfig {
  return {
    version: "p2v1",
    projects: [
      project(),
      project({ num: 2, slug: "api", keys: [{ public_key: K2, allowed_origins: [], environment: "staging" }], flags: [] }),
      project({ num: 3, slug: "ca-app", residency: "ca", keys: [{ public_key: K3, allowed_origins: [], environment: null }] }),
      project({ num: 4, slug: "blocked", forward: "blocked", keys: [{ public_key: K4, allowed_origins: [], environment: null }] }),
    ],
  };
}

const ALL_RESPONSES: { status: number; headers: [string, string][]; body: string }[] = [];

interface Setup {
  config?: GateConfig;
  forward?: Record<string, unknown>;
  clock?: { t: number };
  directives?: MueMockOptions["directives"];
  gate?: Partial<GateOptions>;
}

function setup(o: Setup = {}) {
  const mue = mueIngestMock({ gateId: GATE_ID, secret: SECRET, config: o.config ?? baseConfig(), ...(o.directives ? { directives: o.directives } : {}) });
  const sentry = sentrySinkMock();
  const ph = posthogSinkMock();
  const forwarded: { bytes: Uint8Array; target: string }[] = [];
  const route: Fetch = async (req) => {
    const host = new URL(req.url).host;
    if (`http://${host}` === UPSTREAM) return mue.fetch(req);
    if (host === "sink.example") return sentry.fetch(req);
    if (host === "ph.example") return ph.fetch(req);
    throw new Error(`the gate called an unexpected host ${host}`);
  };
  const opts: GateOptions = { fetch: route, onForward: (bytes, target) => forwarded.push({ bytes, target }), warn: () => {}, ...o.gate };
  if (o.clock) {
    const c = o.clock;
    opts.now = () => c.t;
  }
  const env = { MUE_GATE_UPSTREAM: UPSTREAM, MUE_GATE_ID: GATE_ID, MUE_GATE_SECRET: SECRET, ...(o.forward ? { MUE_GATE_FORWARD: JSON.stringify(o.forward) } : {}) };
  const gate = createGate(env, opts);
  const call = async (req: Request, ip: string | null = CONN_IP) => {
    const res = await gate.fetch(req, undefined, ip);
    ALL_RESPONSES.push({ status: res.status, headers: [...res.headers], body: await res.clone().text() });
    return res;
  };
  const gateDrops = () => mue.drops().filter((d) => d.source === "gate");
  const dropCount = (reason: string, category?: string, project?: number) =>
    gateDrops().filter((d) => d.reason === reason && (category === undefined || d.category === category) && (project === undefined || d.project === project)).reduce((n, d) => n + d.count, 0);
  /** Gate drops of one category that are events (everything but `trimmed`). */
  const eventDrops = (category: string) => gateDrops().filter((d) => d.category === category && d.reason !== "trimmed").reduce((n, d) => n + d.count, 0);
  /** A posthog-node 6.8.4 client whose fetch is this gate. */
  const node = (o2: { key?: string; secret?: string; compression?: "gzip" | "none" } = {}) => {
    const errors: unknown[] = [];
    const client = new PostHog(o2.key ?? K1, {
      host: GATE, flushAt: 1000, flushInterval: 0, captureCompression: o2.compression ?? "gzip", enableLocalEvaluation: !!o2.secret, featureFlagsPollingInterval: 3_600_000,
      ...(o2.secret ? { personalApiKey: o2.secret } : {}),
      fetch: async (url, init) => call(new Request(url, { method: init.method, headers: init.headers as Record<string, string>, body: init.body as BodyInit | null })),
    });
    client.on("error", (e) => errors.push(e));
    return { client, errors };
  };
  return { mue, sentry, ph, gate, call, forwarded, gateDrops, dropCount, eventDrops, node };
}

const iso = () => new Date().toISOString();
const phEvent = (over: Record<string, unknown> = {}, props: Record<string, unknown> = {}) => ({
  event: "$pageview", distinct_id: "user-1", uuid: crypto.randomUUID(), timestamp: iso(),
  properties: { token: K1, $lib: "web", $current_url: "https://app.example/x?token=abc&y=1", $session_id: "0190f0b6-aaaa-7000-8000-00000000000a", ...props },
  ...over,
});
/** One event as `@mue/telemetry` sends it on capture v1: its `$lib`; release, environment and flags as properties. */
const mueEvent = (over: Record<string, unknown> = {}, props: Record<string, unknown> = {}) => ({
  event: "checkout", distinct_id: "user-1", uuid: crypto.randomUUID(), timestamp: iso(), properties: { $lib: "mue-telemetry", amount: 12, ...props }, ...over,
});

function v0(body: unknown, o: { path?: string; query?: string; headers?: Record<string, string> } = {}): Request {
  const raw = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
  return new Request(`${GATE}${o.path ?? "/e/"}${o.query ?? ""}`, { method: "POST", headers: { "content-type": "application/json", ...o.headers }, body: raw as BodyInit });
}

function v1(events: unknown[], o: { key?: string | null; headers?: Record<string, string>; gzip?: boolean; query?: string } = {}): Request {
  const json = JSON.stringify({ created_at: iso(), batch: events });
  const key = o.key === undefined ? K1 : o.key;
  const headers: Record<string, string> = { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...(o.gzip ? { "content-encoding": "gzip" } : {}), ...o.headers };
  return new Request(`${GATE}/i/v1/analytics/events${o.query ?? ""}`, { method: "POST", headers, body: (o.gzip ? gzipSync(json) : json) as BodyInit });
}

/** `/flags?v=2` as posthog-js and `@mue/telemetry` ask it: the key in the body. */
const flagsReq = (body: Record<string, unknown>, o: { headers?: Record<string, string> } = {}) => v0({ token: K1, ...body }, { path: "/flags", query: "?v=2", ...o });
/** A `/flags?v=2` answer's values: each flag's variant, else whether it is on. */
const flagValues = async (res: Response) =>
  Object.fromEntries(Object.entries(((await res.json()) as { flags: Record<string, { enabled: boolean; variant: string | null }> }).flags).map(([k, d]) => [k, d.variant ?? d.enabled]));

function lean(path: "/v1/m", body: unknown, o: { key?: string | null; query?: string; headers?: Record<string, string> } = {}): Request {
  const key = o.key === undefined ? K1 : o.key;
  return new Request(`${GATE}${path}${o.query ?? ""}`, { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...o.headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
}

function envReq(items: { type: string; payload: unknown }[], key = K1, num = 1): Request {
  const body = serializeEnvelope({ header: { sent_at: iso() }, items: items.map((x) => ({ header: { type: x.type }, payload: typeof x.payload === "string" ? enc.encode(x.payload) : jsonPayload(x.payload) })) });
  return new Request(`${GATE}/api/${num}/envelope/`, { method: "POST", headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${key}` }, body: body as BodyInit });
}

const errorEvent = (over: Record<string, unknown> = {}) => ({
  event_id: hexId(), timestamp: Date.now() / 1000, platform: "javascript", level: "error", release: "web@1", environment: "production",
  exception: { values: [{ type: "TypeError", value: "x is undefined", stacktrace: { frames: [{ filename: "src/app.ts", function: "boot", in_app: true }] } }] }, ...over,
});

/** `captureFeedback`'s event as @sentry/core 10.78.0 builds it (`contexts.feedback`, `type: "feedback"`). */
const feedbackPayload = (over: Record<string, unknown> = {}) => ({
  event_id: hexId(), timestamp: Date.now() / 1000, type: "feedback", level: "info", release: "web@1", environment: "production", tags: { page: "checkout" },
  contexts: { feedback: { message: "the button does nothing", name: "Ann", contact_email: "ann@example.com", url: "https://app.example/checkout", source: "api", associated_event_id: hexId(), ...over } },
});

const metricRow = (name: string, over: Record<string, unknown> = {}) => {
  const hist = new Array<number>(BUCKETS).fill(0);
  hist[5] = 3;
  return { minute: Math.floor(Date.now() / 60_000) * 60_000 - 60_000, kind: "route", name, count: 3, errors: 1, sum: 21, max: 9, hist, ...over };
};

// ---- posthog-js 1.458.1's own request encoder, run in a child process (it captures `fetch` at load) ----------------

interface JsBody { url: string; contentType: string | null; b64: string }
let jsCache: Record<string, JsBody> | null = null;
function posthogJsBodies(): Record<string, JsBody> {
  if (jsCache) return jsCache;
  const script = `
    const out = {};
    let cur = null;
    globalThis.fetch = async (input, init) => {
      const h = new Headers(init && init.headers);
      const b = init && init.body;
      const bytes = typeof b === "string" ? new TextEncoder().encode(b) : b instanceof Blob ? new Uint8Array(await b.arrayBuffer()) : new Uint8Array(b);
      out[cur] = { url: String(input), contentType: h.get("content-type"), b64: Buffer.from(bytes).toString("base64") };
      return new Response("{}", { status: 200 });
    };
    const { request } = require("posthog-js/lib/src/request.js");
    const ev = (uuid, event, props) => ({ event, properties: { token: ${JSON.stringify(K1)}, distinct_id: "js-user", $lib: "web", $session_id: "s-js", "$feature/beta": true, ...props }, uuid, timestamp: new Date() });
    const data = [ev("0190f0b6-1111-7000-8000-000000000001", "$pageview", { email_note: "ada@example.com" }), ev("0190f0b6-1111-7000-8000-000000000002", "$feature_flag_called", { $feature_flag: "beta", $feature_flag_response: true })];
    const jobs = [["gzip", "/e/", "gzip-js", data], ["base64", "/e/", "base64", data], ["json", "/e/", undefined, data], ["beacon", "/e/", "base64", data],
      ["flags_b64", "/flags/?v=2", "base64", { token: ${JSON.stringify(K1)}, distinct_id: "vip", person_properties: { plan: "pro", $lib: "web" } }],
      ["flags_gzip", "/flags/?v=2", "gzip-js", { token: ${JSON.stringify(K1)}, distinct_id: "vip", person_properties: { plan: "pro" } }]];
    (async () => {
      for (const [name, path, compression, d] of jobs) {
        cur = name;
        request({ url: "http://gate.test" + path + (path.includes("?") ? "&" : "?") + "ip=0&ver=1.458.1", method: "POST", data: d, compression, ...(path === "/e/" ? { timestampMode: "capture-body" } : {}), transport: name === "beacon" ? "sendBeacon" : "fetch", callback: () => {} });
        for (let i = 0; i < 100 && !out[name]; i++) await new Promise((r) => setTimeout(r, 5));
      }
      console.log(JSON.stringify(out));
    })();
  `;
  const r = Bun.spawnSync(["bun", "-e", script], { cwd: APP, stdout: "pipe", stderr: "pipe" });
  const line = r.stdout.toString().trim().split("\n").at(-1) ?? "";
  if (!line.startsWith("{")) throw new Error(`posthog-js child failed: ${r.stderr.toString().slice(-500)}`);
  jsCache = JSON.parse(line) as Record<string, JsBody>;
  return jsCache;
}

function replay(b: JsBody): Request {
  const u = new URL(b.url);
  return new Request(`${GATE}${u.pathname}${u.search}`, { method: "POST", headers: b.contentType ? { "content-type": b.contentType } : {}, body: Uint8Array.from(atob(b.b64), (c) => c.charCodeAt(0)) });
}

const clients: PostHog[] = [];
afterAll(async () => {
  for (const c of clients) await c.shutdown().catch(() => {});
});

// =====================================================================================================================

describe("arm A: PostHog capture v0", () => {
  test("posthog-js bodies (raw gzip, base64 form, bare base64 beacon, JSON) land as analytics: hashed, flags lifted, scrubbed", async () => {
    const bodies = posthogJsBodies();
    const s = setup();
    for (const name of ["gzip", "base64", "json", "beacon"]) {
      const res = await s.call(replay(bodies[name]!));
      expect([name, res.status, await res.json()]).toEqual([name, 200, { status: 1 }]);
    }
    await s.gate.flush();
    const got = s.mue.analytics();
    expect(got).toHaveLength(8);
    const hash = await distinctHash(SALT, "id:js-user");
    for (const a of got) {
      expect(a).toMatchObject({ project: 1, key: K1, wire: "posthog" });
      expect(a.event.distinct_hash).toBe(hash);
      expect(a.event.flags).toEqual({ beta: true });
      expect(a.event.session_id).toBe("s-js");
      // the raw id and the key never ride in the props
      expect(a.event.props["distinct_id"]).toBeUndefined();
      expect(a.event.props["token"]).toBeUndefined();
    }
    expect(got.filter((a) => a.event.event === "$pageview").map((a) => a.event.props["email_note"])).toEqual(["[email]", "[email]", "[email]", "[email]"]);
    // `$feature_flag_called` is an ordinary analytics event
    expect(got.filter((a) => a.event.event === "$feature_flag_called")).toHaveLength(4);
    expect(s.gateDrops()).toEqual([]);
  });

  test("every v0 path, with or without its trailing slash; one event, a list, or {api_key, batch}", async () => {
    const s = setup();
    for (const path of ["/e/", "/e", "/i/v0/e/", "/i/v0/e", "/batch/", "/batch", "/capture/", "/capture"]) {
      expect((await s.call(v0({ api_key: K1, batch: [phEvent()] }, { path }))).status).toBe(200);
    }
    expect((await s.call(v0(phEvent()))).status).toBe(200);
    expect((await s.call(v0([phEvent(), phEvent()], { path: "/batch/" }))).status).toBe(200);
    expect((await s.call(v0({ event: "e", distinct_id: "d" }, { query: `?token=${K1}` }))).status).toBe(200);
    await s.gate.flush();
    expect(s.mue.analytics()).toHaveLength(12);
  });

  test("keys: none → 401, unknown → 401, a flags_secret key → 401 bad_key (counted per event)", async () => {
    const s = setup();
    const code = async (r: Request) => {
      const res = await s.call(r);
      return [res.status, ((await res.json()) as { code: string }).code];
    };
    expect(await code(v0({ event: "e", distinct_id: "d" }))).toEqual([401, "no_key"]);
    expect(await code(v0({ api_key: "9".repeat(32), batch: [phEvent()] }))).toEqual([401, "unknown_key"]);
    expect(await code(v0({ api_key: KS, batch: [phEvent(), phEvent(), phEvent()] }))).toEqual([401, "bad_key"]);
    await s.gate.flush();
    expect(s.dropCount("bad_key", "analytics", 1)).toBe(3);
    expect(s.mue.analytics()).toHaveLength(0);
  });

  test("posthog-js `?ip=1`: a user with no distinct id is hashed by the connection's address (never stored)", async () => {
    const s = setup();
    await s.call(v0({ api_key: K1, batch: [{ event: "anon", properties: { $ip: "198.51.100.7" } }] }, { query: "?ip=1" }));
    await s.gate.flush(); // posts to Mue overlap: the next may land first
    await s.call(v0({ api_key: K1, batch: [{ event: "anon" }] }, { query: "?ip=0" }));
    await s.gate.flush();
    const [a, b] = s.mue.analytics();
    expect(a!.event.distinct_hash).toBe(await distinctHash(SALT, `ip:${CONN_IP}`));
    expect(a!.event.props["$ip"]).toBe("198.51.100.0");
    expect(JSON.stringify(s.mue.batches)).not.toContain(CONN_IP);
    expect(b!.event.distinct_hash).toBeNull();
  });
});

describe("arm A: capture v1 (posthog-node 6.8.4)", () => {
  test("posthog-node's v1 sender through the gate: per-uuid ok, events land with their session and flags", async () => {
    const s = setup();
    const { client, errors } = s.node();
    clients.push(client);
    client.capture({ distinctId: "node-user", event: "signup", properties: { plan: "pro", $session_id: "sess-1", "$feature/beta": true, email: "a@b.co" } });
    client.capture({ distinctId: "node-user", event: "$identify", properties: { $set: { name: "Ann" } } });
    await client.flush();
    await s.gate.flush();
    expect(errors).toEqual([]);
    const got = s.mue.analytics();
    expect(got.map((a) => [a.wire, a.event.event])).toEqual([["posthog", "signup"], ["posthog", "$identify"]]);
    expect(got[0]!.event).toMatchObject({ session_id: "sess-1", flags: { beta: true }, distinct_hash: await distinctHash(SALT, "id:node-user") });
    expect(got[0]!.event.props["email"]).toBe("[email]");
  });

  test("auth is checked before the body: Bearer and ?token= must agree; a flags_secret → bad_key; zstd → 415 counted", async () => {
    const s = setup();
    const status = async (r: Request) => (await s.call(r)).status;
    expect(await status(v1([phEvent()], { key: null }))).toBe(401);
    expect(await status(v1([phEvent()], { query: `?token=${K1B}` }))).toBe(401);
    expect(await status(v1([phEvent()], { key: KS }))).toBe(401);
    expect(await status(v1([phEvent()], { headers: { "content-encoding": "zstd" } }))).toBe(415);
    const ok = await s.call(v1([phEvent({ uuid: "0190f0b6-1111-7000-8000-00000000000a" })], { gzip: true }));
    expect(await ok.json()).toEqual({ results: { "0190f0b6-1111-7000-8000-00000000000a": { result: "ok" } } });
    await s.gate.flush();
    expect([s.dropCount("bad_key", "analytics"), s.dropCount("unsupported_encoding", "analytics")]).toEqual([1, 1]);
  });
});

describe("flags at the edge", () => {
  test("posthog-node remote evaluation (/flags/?v=4) answers what flags.ts evaluates, with no request to Mue", async () => {
    const s = setup();
    const { client } = s.node();
    clients.push(client);
    await s.call(v0(phEvent())); // loads the config
    const before = s.mue.requests.length;
    for (const id of ["vip", "u-1", "u-2", "u-3", "u-4"]) {
      const want = await evaluateAll(FLAGS, { distinct_id: id, person_properties: { plan: "pro" } });
      const all = await client.getAllFlags(id, { personProperties: { plan: "pro" } });
      for (const f of FLAGS) expect([id, f.key, all[f.key] ?? false]).toEqual([id, f.key, want[f.key]!.value]);
    }
    expect(await client.getFeatureFlagPayload("vip-only", "vip")).toEqual({ color: "red" });
    expect(s.mue.requests.slice(before).filter((r) => r.path !== "/v1/telemetry/ingest")).toEqual([]);
  });

  test("posthog-js /flags/?v=2 bodies (base64 form and gzip): the v2 shape, targets, conditions, variants", async () => {
    const s = setup();
    const want = await evaluateAll(FLAGS, { distinct_id: "vip", person_properties: { plan: "pro" } });
    for (const name of ["flags_b64", "flags_gzip"]) {
      const res = await s.call(replay(posthogJsBodies()[name]!));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { flags: Record<string, { enabled: boolean; variant: string | null; metadata: { payload?: string } }>; errorsWhileComputingFlags: boolean };
      expect(body.errorsWhileComputingFlags).toBe(false);
      expect(body.flags["vip-only"]).toMatchObject({ enabled: true, metadata: { payload: '{"color":"red"}' } });
      expect(body.flags["pro"]!.enabled).toBe(true);
      expect(body.flags["off"]!.enabled).toBe(false);
      const co = want["checkout"]!.value;
      expect([body.flags["checkout"]!.enabled, body.flags["checkout"]!.variant]).toEqual([co !== false, typeof co === "string" ? co : null]);
    }
    // flag_keys narrows the answer; disable_flags answers none
    const only = (await (await s.call(v0({ token: K1, distinct_id: "x", flag_keys: ["beta"] }, { path: "/flags/", query: "?v=2" }))).json()) as { flags: object };
    expect(Object.keys(only.flags)).toEqual(["beta"]);
    const none = (await (await s.call(v0({ token: K1, distinct_id: "x", disable_flags: true }, { path: "/flags/", query: "?v=2" }))).json()) as { flags: object };
    expect(none.flags).toEqual({});
    // a flags_secret may ask too (server-side remote evaluation)
    expect((await s.call(v0({ token: KS, distinct_id: "x" }, { path: "/flags/" }))).status).toBe(200);
    expect((await s.call(v0({ token: K1 }, { path: "/flags/" }))).status).toBe(400);
  });

  test("fail-static: config stale and Mue down → the last definitions keep answering", async () => {
    const clock = { t: 1_000_000 };
    const s = setup({ clock });
    const ask = async () => (await (await s.call(v0({ token: K1, distinct_id: "vip" }, { path: "/flags/" }))).json()) as { flags: Record<string, { enabled: boolean }>; errorsWhileComputingFlags: boolean };
    expect((await ask()).flags["vip-only"]!.enabled).toBe(true);
    s.mue.failConfig(true);
    clock.t += 31_000;
    const stale = await ask();
    expect(stale.errorsWhileComputingFlags).toBe(false);
    expect(stale.flags["vip-only"]!.enabled).toBe(true);
    expect(s.mue.requests.map((r) => r.status)).toEqual([200, 500]);
  });

  test("no config ever: {} with errorsWhileComputingFlags, and posthog-node keeps its default", async () => {
    const s = setup();
    s.mue.failConfig(true);
    const res = await s.call(v0({ token: K1, distinct_id: "vip" }, { path: "/flags/", query: "?v=2" }));
    expect([res.status, await res.json()]).toEqual([200, flagsV2Error()]);
    const { client } = s.node();
    clients.push(client);
    expect(await client.getFeatureFlag("beta", "vip", { sendFeatureFlagEvents: false })).toBeUndefined();
  });

  test("@mue/telemetry's /flags?v=2: every flag's value and payload; public or flags_secret key; unknown 401", async () => {
    const s = setup();
    const res = await s.call(flagsReq({ distinct_id: "vip", person_properties: { plan: "pro" } }));
    const want = await evaluateAll(FLAGS, { distinct_id: "vip", person_properties: { plan: "pro" } });
    const body = (await res.json()) as { flags: Record<string, { enabled: boolean; variant: string | null; metadata: { payload?: string } }> };
    expect(Object.fromEntries(Object.entries(body.flags).map(([k, d]) => [k, d.variant ?? d.enabled]))).toEqual(Object.fromEntries(FLAGS.map((f) => [f.key, want[f.key]!.value])));
    expect(Object.fromEntries(Object.entries(body.flags).filter(([, d]) => d.metadata.payload !== undefined).map(([k, d]) => [k, JSON.parse(d.metadata.payload!)]))).toEqual({ "vip-only": { color: "red" } });
    const plain = (await (await s.call(flagsReq({ token: KS, distinct_id: "nobody" }))).json()) as { flags: Record<string, { enabled: boolean; metadata: { payload?: string } }> };
    expect(plain.flags["pro"]!.enabled).toBe(false);
    expect(Object.values(plain.flags).some((d) => d.metadata.payload !== undefined)).toBe(false);
    expect((await s.call(flagsReq({ token: "9".repeat(32), distinct_id: "x" }))).status).toBe(401);
    expect((await s.call(flagsReq({ person_properties: {} }))).status).toBe(400);
    await s.gate.flush();
    expect(s.sentry.requests.length + s.ph.requests.length).toBe(0); // flags are never forwarded
  });
});

describe("local-evaluation definitions", () => {
  test("flags_secret Bearer → definitions for its environment, ETag/304, both paths; a public key → 401; no CORS", async () => {
    const config = baseConfig();
    config.projects[0]!.keys.push({ public_key: "7".repeat(32), allowed_origins: [], environment: "staging", kind: "flags_secret" });
    config.projects[0]!.flags = [...FLAGS, validateFlag({ key: "env-flag", rollout: 0, environments: { staging: { rollout: 100 } } })];
    const s = setup({ config });
    const get = (path: string, key: string | null, headers: Record<string, string> = {}) =>
      s.call(new Request(`${GATE}${path}`, { headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), origin: "https://evil.example", ...headers } }));
    const res = await get(`/flags/definitions?token=${K1}&send_cohorts&v=2`, KS);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(await res.json()).toEqual(posthogDefinitionsBody(config.projects[0]!.flags!, null));
    const etag = res.headers.get("etag")!;
    expect((await get("/flags/definitions", KS, { "if-none-match": etag })).status).toBe(304);
    expect((await get(`/api/feature_flag/local_evaluation?token=${K1}&send_cohorts`, KS)).status).toBe(200);
    const staging = (await (await get("/flags/definitions", "7".repeat(32))).json()) as { flags: { key: string; filters: { groups: { rollout_percentage: number }[] } }[] };
    expect(staging.flags.find((f) => f.key === "env-flag")!.filters.groups[0]!.rollout_percentage).toBe(100);
    expect((await get("/flags/definitions", K1)).status).toBe(401);
    expect((await get("/flags/definitions", null)).status).toBe(401);
    expect((await get(`/flags/definitions?token=${K2}`, KS)).status).toBe(401);
    await s.gate.flush();
    expect(s.dropCount("bad_key")).toBe(1);
  });

  test("posthog-node local evaluation over the gate's definitions agrees with the gate's own /flags", async () => {
    const s = setup();
    const { client } = s.node({ secret: KS });
    clients.push(client);
    expect(await client.waitForLocalEvaluationReady(10_000)).toBe(true);
    for (const id of ["vip", "a1", "b2", "c3", "d4", "e5"]) {
      const local = await client.getAllFlags(id, { onlyEvaluateLocally: true, personProperties: { plan: "pro" } });
      const edge = await flagValues(await s.call(flagsReq({ distinct_id: id, person_properties: { plan: "pro" } })));
      expect([id, local] as unknown[]).toEqual([id, edge]);
    }
  });
});

describe("remote config", () => {
  test("GET /array/<token>/config and config.js: posthog-js starts quietly; unknown 401; flags_secret refused", async () => {
    const s = setup();
    const res = await s.call(new Request(`${GATE}/array/${K1}/config`, { headers: { origin: "https://app.example" } }));
    expect(await res.json()).toEqual(remoteConfig(K1));
    expect(res.headers.get("access-control-allow-origin")).toBe("https://app.example");
    const js = await s.call(new Request(`${GATE}/array/${K1}/config.js`));
    expect(js.headers.get("content-type")).toBe("application/javascript");
    const w: { _POSTHOG_REMOTE_CONFIG?: Record<string, { config: unknown; siteApps: unknown[] }> } = {};
    new Function("window", await js.text())(w);
    expect(w._POSTHOG_REMOTE_CONFIG![K1]).toEqual({ config: remoteConfig(K1), siteApps: [] });
    expect((await s.call(new Request(`${GATE}/array/${"9".repeat(32)}/config`))).status).toBe(401);
    expect((await s.call(new Request(`${GATE}/array/${KS}/config`))).status).toBe(401);
    expect((await s.call(new Request(`${GATE}/array/${K1}/config`, { method: "POST", body: "{}" }))).status).toBe(405);
  });
});

describe("@mue/telemetry on capture v1", () => {
  test("its events land as wire posthog, release / environment / flags / session read from the event; Bearer or ?token=", async () => {
    const s = setup();
    const own = { $release: "web@3", $environment: "staging" };
    const res = await s.call(v1([mueEvent({ session_id: "s1" }, { ...own, "$feature/beta": true }), mueEvent({ event: "flag_seen" }, { ...own, note: "ada@example.com" })]));
    expect(res.status).toBe(200);
    await s.gate.flush(); // posts to Mue overlap: the next may land first
    expect((await s.call(v1([mueEvent()], { key: null, query: `?token=${K1}` }))).status).toBe(200);
    expect((await s.call(v1([mueEvent()], { query: `?token=${K1B}` }))).status).toBe(401);
    expect((await s.call(v1([mueEvent()], { key: KS }))).status).toBe(401);
    await s.gate.flush();
    const got = s.mue.analytics();
    expect(got.map((a) => [a.wire, a.event.release, a.event.environment])).toEqual([["posthog", "web@3", "staging"], ["posthog", "web@3", "staging"], ["posthog", null, "production"]]);
    expect(got[0]!.event).toMatchObject({ flags: { beta: true }, session_id: "s1" });
    expect(got[1]!.event.props["note"]).toBe("[email]");
    expect(s.dropCount("bad_key", "analytics")).toBe(1);
  });

  test("a key's fixed environment overrides the event's", async () => {
    const s = setup();
    await s.call(v1([mueEvent({}, { $environment: "prod" })], { key: K2 }));
    await s.gate.flush();
    expect(s.mue.analytics()[0]!.event.environment).toBe("staging");
  });
});

describe("shape B (PR #318 fix round 1): a project token straddling a cut leaves no prefix, on every gate path", () => {
  const TOKEN = "acme_live_q7w8e9r0t1y2u3i4o5p6a7s8";
  /** Text whose `max` cut falls 20 characters into TOKEN (`acme_live_q7w8e9r0t1` kept by a built-in-only cut). */
  const straddle = (max: number) => `${"x".repeat(max - 21)} ${TOKEN} tail`;
  test("errors, analytics (event name and props), feedback and metrics", async () => {
    const cfg = baseConfig();
    cfg.projects[0] = project({ scrub: { keys: [], patterns: ["acme_live_[a-z0-9]{24}"] } });
    const s = setup({ config: cfg });
    expect((await s.call(envReq([
      { type: "event", payload: errorEvent({ message: straddle(8 * 1024) }) },
      { type: "feedback", payload: feedbackPayload({ message: straddle(4 * 1024) }) },
    ]))).status).toBe(200);
    expect((await s.call(v1([mueEvent({ event: straddle(200), properties: { note: straddle(8 * 1024) } })]))).status).toBe(200);
    expect((await s.call(lean("/v1/m", { rows: [{ ...metricRow("x"), kind: "vital", name: straddle(200) }] }))).status).toBe(200);
    await s.gate.flush();
    const sent = JSON.stringify(s.mue.batches);
    expect(sent).toContain("xxxxxxxxxx");
    expect(s.mue.events()).toHaveLength(1);
    expect(s.mue.analytics()).toHaveLength(1);
    expect(s.mue.feedback()).toHaveLength(1);
    expect(s.mue.metrics()).toHaveLength(1);
    expect(sent).not.toContain("acme_live");
  });

  // Fix round 2: `stampFlags` cuts other providers' flags to 200 itself, after the parse.
  test("another provider's flag on a stamped error event, and the envelope's sdk header: in Mue's body and the Sentry forward", async () => {
    const cfg = baseConfig();
    cfg.projects[0] = project({ scrub: { keys: [], patterns: ["acme_live_[a-z0-9]{24}"] } });
    const s = setup({ config: cfg, forward: { web: { sentry: "https://f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0@sink.example/4242" } } });
    const payload = errorEvent({ user: { id: "vip" }, contexts: { flags: { values: [{ flag: "ld-note", result: straddle(200) }, { flag: straddle(200), result: true }] } } });
    const body = serializeEnvelope({ header: { sent_at: iso(), sdk: { name: straddle(128), version: TOKEN } }, items: [{ header: { type: "event" }, payload: jsonPayload(payload) }] });
    expect((await s.call(new Request(`${GATE}/api/1/envelope/`, { method: "POST", headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${K1}` }, body: body as BodyInit }))).status).toBe(200);
    await s.gate.flush();
    expect(s.mue.events()).toHaveLength(1);
    expect(s.mue.events()[0]!.flags_stamped).toBe(true);
    expect(s.forwarded).toHaveLength(1);
    for (const sent of [JSON.stringify(s.mue.batches), dec.decode(s.forwarded[0]!.bytes)]) {
      expect(sent).toContain("ld-note");
      expect(sent).toContain("xxxxxxxxxx");
      expect(sent).not.toContain("acme_live");
    }
  });
});

describe("P2's arm B is cut (P4 C2)", () => {
  test("`/v1/a` and `/v1/f` answer 404 like any unknown path, counted `not_found` against no project", async () => {
    const s = setup();
    for (const p of ["/v1/a", "/v1/f"]) {
      const res = await s.call(new Request(`${GATE}${p}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${K1}` }, body: JSON.stringify({ events: [{ event: "e", distinct_id: "u" }], distinct_id: "u" }) }));
      expect([p, res.status]).toEqual([p, 404]);
    }
    await s.call(v1([mueEvent()]));
    await s.gate.flush();
    expect(s.mue.analytics()).toHaveLength(1);
    expect(s.dropCount("not_found", "other", 0)).toBe(2);
  });
});

describe("/v1/m metrics", () => {
  test("rows land with route names scrubbed (an id in a path is a leak); flags_secret refused; malformed counted", async () => {
    const s = setup();
    const res = await s.call(lean("/v1/m", { release: "api@2", rows: [metricRow("GET /users/:id"), metricRow("GET /reset?token=abc123secret"), metricRow("GET /u/ada@example.com")] }));
    expect([res.status, await res.json()]).toEqual([200, { accepted: 3, trimmed: 0 }]);
    expect((await s.call(lean("/v1/m", { rows: [metricRow("x")] }, { key: KS }))).status).toBe(401);
    expect((await s.call(lean("/v1/m", "not json"))).status).toBe(400);
    expect((await s.call(lean("/v1/m", { rows: 5 }))).status).toBe(400);
    await s.gate.flush();
    const [m] = s.mue.metrics();
    expect(m!.rows.map((r) => r.name).sort()).toEqual(["GET /reset?token=[Filtered]", "GET /u/[email]", "GET /users/:id"]);
    expect(m!.rows[0]!.release).toBe("api@2");
    expect([s.dropCount("bad_key", "metric"), s.dropCount("malformed", "metric")]).toEqual([1, 2]);
  });

  test("raw ids in route names are templated at the gate, whoever named the route (QA F2)", async () => {
    const s = setup();
    const rows = [metricRow("GET /orders/0190f0b6-1111-7000-8000-000000000001"), metricRow("GET /orders/0190f0b6-2222-7000-8000-000000000002"), metricRow("GET /users/12345/profile"),
      metricRow("GET /files/9f86d081884c7d65?x=1"), metricRow("GET /about"), { ...metricRow("12345"), kind: "vital" }];
    expect((await s.call(lean("/v1/m", { rows }))).status).toBe(200);
    await s.gate.flush();
    const names = s.mue.metrics()[0]!.rows.map((r) => `${r.kind} ${r.name}${r.kind === "route" && r.name === "GET /orders/:id" ? ` ${r.count}` : ""}`).sort();
    expect(names).toEqual(["route GET /about", "route GET /files/:id?x=1", "route GET /orders/:id 6", "route GET /users/:id/profile", "vital 12345"]);
  });
});

describe("feedback items (S6)", () => {
  test("`feedback` and legacy `user_report` items become feedback: contact hashed before scrubbing, text scrubbed", async () => {
    const s = setup();
    const linked = hexId();
    const res = await s.call(envReq([
      { type: "event", payload: errorEvent() },
      { type: "feedback", payload: feedbackPayload({ message: "broken for ann@example.com", associated_event_id: linked }) },
      { type: "user_report", payload: { event_id: linked, name: "Bo", email: "bo@example.com", comments: "crashed with token ghp_Seed05aBcDeFgHiJkLmNoPqRsTuVwXyZ012345" } },
      { type: "user_report", payload: { event_id: linked, name: "Bo" } },
    ]));
    expect(res.status).toBe(200);
    await s.gate.flush();
    const fb = s.mue.feedback();
    expect(fb.map((f) => f.wire)).toEqual(["feedback", "user_report"]);
    expect(fb[0]!.feedback).toMatchObject({ event_id: linked, message: "broken for [email]", name: "Ann", url: "https://app.example/checkout", tags: { page: "checkout" }, contact_hash: await distinctHash(SALT, "email:ann@example.com") });
    expect(fb[1]!.feedback).toMatchObject({ message: "crashed with token [Filtered]", contact_hash: await distinctHash(SALT, "email:bo@example.com") });
    expect(JSON.stringify(s.mue.batches)).not.toContain("ann@example.com");
    expect(s.dropCount("skipped_item")).toBe(0);
    expect(s.dropCount("malformed", "feedback")).toBe(1);
    expect(s.mue.events()).toHaveLength(1);
  });

  test("a flags_secret key on an envelope is refused before the body is read (bad_key)", async () => {
    const s = setup();
    expect((await s.call(envReq([{ type: "event", payload: errorEvent() }], KS))).status).toBe(401);
    await s.gate.flush();
    expect(s.dropCount("bad_key", "error")).toBe(1);
  });
});

describe("flag stamping on error events", () => {
  test("the shape is @sentry/core's: contexts.flags = {values: [{flag, result}]}", () => {
    const ev = withScope(() => {
      _INTERNAL_insertFlagToScope("beta", true);
      return _INTERNAL_copyFlagsFromScopeToEvent({ contexts: {} } as never) as { contexts: { flags: unknown } };
    });
    expect(ev.contexts.flags).toEqual({ values: [{ flag: "beta", result: true }] });
  });

  test("an event gets its user's flags from the edge (on first, stamped), before its own other flags; no id → none", async () => {
    const s = setup();
    const own = { values: [{ flag: "mine", result: true }] };
    await s.call(envReq([
      { type: "event", payload: errorEvent({ user: { id: "vip" } }) },
      { type: "event", payload: errorEvent({ user: { id: "vip" }, contexts: { flags: own } }) },
      { type: "event", payload: errorEvent({ user: { email: "x@example.com" } }) },
    ]));
    await s.gate.flush(); // posts to Mue overlap: the next may land first
    await s.call(envReq([{ type: "event", payload: errorEvent({ user: { id: "vip" } }) }], K2, 2)); // a project without flags
    await s.gate.flush();
    const [a, b, c, d] = s.mue.events();
    const want = await evaluateAll(FLAGS, { distinct_id: "vip", environment: "production" });
    const values = (a!.event.contexts!["flags"] as { values: { flag: string; result: unknown }[] }).values;
    expect(new Map(values.map((v) => [v.flag, v.result]))).toEqual(new Map(Object.values(want).map((r) => [r.key, r.value])));
    expect(values.findIndex((v) => v.result === false)).toBeGreaterThan(values.findLastIndex((v) => v.result !== false));
    expect(values.find((v) => v.flag === "vip-only")!.result).toBe(true);
    expect((b!.event.contexts!["flags"] as { values: unknown[] }).values).toEqual([...values, ...own.values]);
    expect([a!.flags_stamped, b!.flags_stamped, c!.flags_stamped, d!.flags_stamped]).toEqual([true, true, undefined, undefined]);
    expect(c!.event.contexts?.["flags"]).toBeUndefined();
    expect(d!.event.contexts?.["flags"]).toBeUndefined();
  });

  test("PE: a client's claim about a flag the project defines never passes the gate; other providers' flags do", async () => {
    const s = setup();
    const forged = { values: [{ flag: "checkout", result: "a" }, { flag: "off", result: true }, { flag: "ld-banner", result: true }] };
    await s.call(envReq([
      { type: "event", payload: errorEvent({ contexts: { flags: forged } }) },
      { type: "event", payload: errorEvent({ user: { id: "vip" }, contexts: { flags: forged } }) },
    ]));
    await s.gate.flush();
    const [anon, user] = s.mue.events();
    // No user id: nothing the gate can evaluate, so the claims about its flags are just gone, and nothing is stamped.
    expect(anon!.event.contexts!["flags"]).toEqual({ values: [{ flag: "ld-banner", result: true }] });
    expect(anon!.flags_stamped).toBeUndefined();
    // A user: the gate's own answer for every defined flag, the other provider's flag after them.
    const want = await evaluateAll(FLAGS, { distinct_id: "vip", environment: "production" });
    const got = (user!.event.contexts!["flags"] as { values: { flag: string; result: unknown }[] }).values;
    expect(got.filter((v) => v.flag !== "ld-banner").map((v) => [v.flag, v.result]).sort()).toEqual(Object.values(want).map((r) => [r.key, r.value]).sort());
    expect(got.at(-1)).toEqual({ flag: "ld-banner", result: true });
    expect(got.find((v) => v.flag === "off")!.result).toBe(false);
    expect(user!.flags_stamped).toBe(true);
  });

  test("PU: the object shape ({flag: value}, which Mue also reads) is stripped too, with or without a user; others' flags kept", async () => {
    const s = setup();
    const forged = { values: { checkout: "a", off: true, "ld-banner": true } };
    await s.call(envReq([
      { type: "event", payload: errorEvent({ contexts: { flags: forged } }) },
      { type: "event", payload: errorEvent({ user: { id: "vip" }, contexts: { flags: forged } }) },
      { type: "event", payload: errorEvent({ contexts: { flags: { values: { "ld-banner": true } } } }) },
    ]));
    await s.gate.flush();
    const [anon, user, theirs] = s.mue.events();
    expect(anon!.event.contexts!["flags"]).toEqual({ values: [{ flag: "ld-banner", result: true }] });
    expect(anon!.flags_stamped).toBeUndefined();
    // What Mue stores of it: no defined flag, whichever shape came in.
    expect(errorFlags(anon!.event.contexts)).toEqual({ "ld-banner": true });
    const got = (user!.event.contexts!["flags"] as { values: { flag: string; result: unknown }[] }).values;
    const want = await evaluateAll(FLAGS, { distinct_id: "vip", environment: "production" });
    expect(got.find((v) => v.flag === "checkout")!.result).toBe(want["checkout"]!.value);
    expect(got.find((v) => v.flag === "off")!.result).toBe(false);
    expect(got.at(-1)).toEqual({ flag: "ld-banner", result: true });
    expect(user!.flags_stamped).toBe(true);
    // Nothing of the project's: left as sent.
    expect(theirs!.event.contexts!["flags"]).toEqual({ values: { "ld-banner": true } });
  });
});

describe("directives and buckets for analytics", () => {
  test("Mue's per-key retry_after.analytics refuses that key's analytics only: 200 + quota_limited and Retry-After on v0 and v1 (v1 with its per-uuid drop; posthog-node's sender takes it)", async () => {
    const holder: { d: Record<string, unknown> } = { d: {} };
    const s = setup({ directives: () => holder.d as never });
    await s.call(v0(phEvent()));
    await s.gate.flush();
    holder.d = { "1": { keys: { [K1]: { retry_after: { analytics: 30 } } } } };
    await s.call(v0(phEvent()));
    await s.gate.flush(); // the answer carrying the directive
    const refused = await s.call(v0(phEvent()));
    expect([refused.status, await refused.json(), refused.headers.get("retry-after")]).toEqual([200, { status: 1, quota_limited: ["events"] }, "30"]);
    const u = crypto.randomUUID();
    expect(await (await s.call(v1([phEvent({ uuid: u })]))).json()).toEqual({ results: { [u]: { result: "drop" } }, quota_limited: ["events"] });
    const m = crypto.randomUUID();
    const mv1 = await s.call(v1([mueEvent({ uuid: m })]));
    expect([await mv1.json(), mv1.headers.get("retry-after")]).toEqual([{ results: { [m]: { result: "drop" } }, quota_limited: ["events"] }, "30"]);
    // posthog-node 6's v1 sender reads `results` only: it reports the drop (as it did before the extra key), parses the
    // body and never resends.
    const before = ALL_RESPONSES.length;
    const { client, errors } = s.node();
    clients.push(client);
    client.capture({ distinctId: "node-user", event: "refused" });
    await client.flush();
    expect(errors.map((e) => String(e).replace(/batch \S+ /, ""))).toEqual(["CaptureError: Capture to /i/v1/analytics/events did not fully deliver: 1 dropped, 0 undelivered"]);
    expect(ALL_RESPONSES.slice(before).map((r) => [r.status, JSON.parse(r.body).quota_limited])).toEqual([[200, ["events"]]]);
    // the project's other key, and the same key's errors, keep flowing
    expect(await (await s.call(v0({ api_key: K1B, batch: [phEvent()] }))).json()).toEqual({ status: 1 });
    const err = await s.call(envReq([{ type: "event", payload: errorEvent() }]));
    expect([err.status, err.headers.get("x-sentry-rate-limits")]).toEqual([200, null]);
    await s.gate.flush();
    expect(s.dropCount("directive", "analytics")).toBe(4);
    expect(s.mue.analytics()).toHaveLength(3);
    expect(s.mue.events()).toHaveLength(1);
  });

  test("C3: Mue's project-wide retry_after.analytics (past events_per_minute) refuses every key's analytics, counted; errors and other projects flow", async () => {
    const holder: { d: Record<string, unknown> } = { d: {} };
    const s = setup({ directives: () => holder.d as never });
    await s.call(v0(phEvent()));
    await s.gate.flush();
    holder.d = { "1": { retry_after: { analytics: 30 } } };
    await s.call(v0(phEvent()));
    await s.gate.flush(); // the answer carrying the directive
    const a = await s.call(v0(phEvent()));
    expect([a.status, await a.json(), a.headers.get("retry-after")]).toEqual([200, { status: 1, quota_limited: ["events"] }, "30"]);
    const b = await s.call(v0({ api_key: K1B, batch: [phEvent()] }));
    expect(await b.json()).toEqual({ status: 1, quota_limited: ["events"] });
    const u = crypto.randomUUID();
    expect(await (await s.call(v1([phEvent({ uuid: u })]))).json()).toEqual({ results: { [u]: { result: "drop" } }, quota_limited: ["events"] });
    // never thinned: no event of the project passes until the directive expires; errors and project 2 keep flowing
    const err = await s.call(envReq([{ type: "event", payload: errorEvent() }]));
    expect([err.status, err.headers.get("x-sentry-rate-limits")]).toEqual([200, null]);
    const other = crypto.randomUUID();
    expect(await (await s.call(v1([mueEvent({ uuid: other })], { key: K2 }))).json()).toEqual({ results: { [other]: { result: "ok" } } });
    await s.gate.flush();
    expect(s.dropCount("directive", "analytics")).toBe(3);
    expect(s.mue.analytics()).toHaveLength(3);
    expect(s.mue.events()).toHaveLength(1);
  });

  test("the per-key analytics bucket (gate_limits.analytics) is apart from the errors' bucket", async () => {
    const config = baseConfig();
    config.projects[0]!.gate_limits = { key: 600, fingerprint: 100, analytics: 3 };
    const s = setup({ config, clock: { t: 5_000_000 } });
    const res = await s.call(v0({ api_key: K1, batch: [phEvent(), phEvent(), phEvent(), phEvent(), phEvent()] }));
    expect([res.status, await res.json()]).toEqual([200, { status: 1, quota_limited: ["events"] }]);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await s.call(envReq([{ type: "event", payload: errorEvent() }]))).status).toBe(200);
    // another key of the project has its own bucket
    expect(await (await s.call(v0({ api_key: K1B, batch: [phEvent()] }))).json()).toEqual({ status: 1 });
    await s.gate.flush();
    expect([s.mue.analytics().length, s.dropCount("rate_limited", "analytics"), s.mue.events().length]).toEqual([4, 2, 1]);
  });
});

// ---- one test per row of the plan's "Edge limits" table ---------------------------------------------------------------

describe("edge limits", () => {
  test("analytics events per request: past 1000 → 413 too_many_events, counted on v0 and v1 (posthog-node's and @mue/telemetry's)", async () => {
    const s = setup();
    const many = Array.from({ length: MAX_ANALYTICS_EVENTS + 1 }, () => phEvent());
    for (const r of [v0({ api_key: K1, batch: many }, { path: "/batch/" }), v1(many), v1(many.map(() => mueEvent()))]) {
      const res = await s.call(r);
      expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([413, "too_many_events"]);
    }
    expect((await s.call(v0({ api_key: K1, batch: many.slice(1) }, { path: "/batch/" }))).status).toBe(200);
    await s.gate.flush();
    expect(s.dropCount("too_many_events", "analytics", 1)).toBe(3 * (MAX_ANALYTICS_EVENTS + 1));
    expect(s.mue.analytics()).toHaveLength(MAX_ANALYTICS_EVENTS);
  });

  test("posthog-node 6 (capture v1) past the cap: 413, which its lane reports undelivered and never resends; counted, so sent − stored = Σ drops", async () => {
    const s = setup();
    const errors: unknown[] = [];
    const client = new PostHog(K1, {
      host: GATE, flushAt: MAX_ANALYTICS_EVENTS + 200, flushInterval: 0, captureCompression: "gzip",
      fetch: async (url, init) => s.call(new Request(url, { method: init.method, headers: init.headers as Record<string, string>, body: init.body as BodyInit | null })),
    });
    clients.push(client);
    client.on("error", (e) => errors.push(e));
    const sent = MAX_ANALYTICS_EVENTS + 200;
    for (let i = 0; i < sent; i++) client.capture({ distinctId: `u${i}`, event: "big-batch" });
    await client.flush();
    await s.gate.flush();
    expect(ALL_RESPONSES.some((r) => r.status === 413)).toBe(true);
    expect(errors.length).toBe(1);
    expect(sent - s.mue.analytics().length).toBe(s.eventDrops("analytics"));
    expect(s.dropCount("too_many_events", "analytics", 1)).toBe(sent);
  });

  test("event body: 32 KB per event (too_large, the rest kept); request 1 MB; a gzip bomb stops at 4 MB", async () => {
    const s = setup();
    const big = phEvent({}, { blob: "x".repeat(MAX_EVENT_BYTES) });
    expect((await s.call(v0({ api_key: K1, batch: [big, phEvent()] }))).status).toBe(200);
    const huge = v0({ api_key: K1, batch: [phEvent({}, { blob: "y".repeat(1024 * 1024) })] }, { query: `?token=${K1}` });
    expect((await s.call(huge)).status).toBe(413);
    const bomb = gzipSync(enc.encode(`{"api_key":"${K1}","batch":[{"event":"e","properties":{"p":"${" ".repeat(5 * 1024 * 1024)}"}}]}`));
    expect(bomb.byteLength).toBeLessThan(MAX_EVENT_BYTES);
    expect((await s.call(v0(bomb, { query: `?token=${K1}`, headers: { "content-type": "text/plain" } }))).status).toBe(413);
    await s.gate.flush();
    expect(s.mue.analytics()).toHaveLength(1);
    // The event past 32 KB is counted, and each body answered 413 (one unit: its events are unknowable).
    expect(s.dropCount("too_large", "analytics", 1)).toBe(3);
  });

  // P3 step 0 (H-P2-3, refusals included): v0 left its 413s uncounted for @posthog/core's halving sender, so a sender
  // that never resends (a raw one; scripts/telemetry-v0-probe.ts found no SDK of today's that halves) lost them off the
  // ledger. Counted now; a resend counts again (posthog-js sends a refused > 1 MB body again unchanged): an
  // over-count, never a hole.
  test("v0 refusal ledger: a 1001-event batch and a > 1 MB body are counted on every v0 encoding; a resend counts again", async () => {
    const s = setup();
    const many = Array.from({ length: MAX_ANALYTICS_EVENTS + 1 }, () => phEvent());
    const json = JSON.stringify({ api_key: K1, batch: many });
    const bodies = [
      v0(json, { path: "/batch/" }),
      v0(gzipSync(json), { headers: { "content-type": "text/plain" } }),
      v0(`data=${encodeURIComponent(Buffer.from(json).toString("base64"))}`, { path: "/capture/", query: "?compression=base64", headers: { "content-type": "application/x-www-form-urlencoded" } }),
    ];
    for (const r of bodies) expect((await s.call(r)).status).toBe(413);
    await s.gate.flush();
    expect(s.dropCount("too_many_events", "analytics", 1)).toBe(3 * (MAX_ANALYTICS_EVENTS + 1));
    // Over 1 MB: refused unread, one unit; against the project `?token=` names, else `unknown` (its key is in the body).
    const big = () => JSON.stringify({ api_key: K1, batch: Array.from({ length: 400 }, () => phEvent({}, { blob: "b".repeat(3_000) })) });
    expect((await s.call(v0(big(), { path: "/batch/", query: `?token=${K1}` }))).status).toBe(413);
    expect((await s.call(v0(big(), { path: "/batch/" }))).status).toBe(413);
    // posthog-js sends the same body again: refused and counted again.
    expect((await s.call(v0(big(), { path: "/batch/" }))).status).toBe(413);
    await s.gate.flush();
    expect([s.dropCount("too_large", "analytics", 1), s.dropCount("too_large", "analytics", 0)]).toEqual([1, 2]);
    // A halving sender (posthog-node ≤ 5): its halves are taken, and the refusal stays counted.
    for (const half of [many.slice(0, 500), many.slice(500)]) expect((await s.call(v0({ api_key: K1, batch: half }, { path: "/batch/" }))).status).toBe(200);
    await s.gate.flush();
    expect(s.mue.analytics()).toHaveLength(MAX_ANALYTICS_EVENTS + 1);
    expect(s.dropCount("too_many_events", "analytics", 1)).toBe(3 * (MAX_ANALYTICS_EVENTS + 1));
  });

  test("event name: 200 characters, the rest cut (trimmed)", async () => {
    const s = setup();
    await s.call(v0(phEvent({ event: "e".repeat(300) })));
    await s.gate.flush();
    expect(s.mue.analytics()[0]!.event.event).toBe("e".repeat(200));
    expect(s.dropCount("trimmed", "analytics")).toBe(1);
  });

  test("props: 200 keys, depth 4, 8 KB strings, 32 KB total (past it the event is over 32 KB: too_large); cuts counted trimmed", async () => {
    const s = setup();
    const wide = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`k${i}`, i]));
    await s.call(v0({ event: "wide", distinct_id: "d", properties: { token: K1, ...wide } }));
    await s.gate.flush(); // posts to Mue overlap: the next may land first
    await s.call(v0({ event: "deep", distinct_id: "d", properties: { token: K1, a: { b: { c: { d: { e: 1 } } } }, long: "z".repeat(9000) } }));
    await s.call(v0({ event: "total", distinct_id: "d", properties: { token: K1, ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`s${i}`, "q".repeat(7000)])) } }));
    await s.gate.flush();
    const [w, d, t] = s.mue.analytics();
    expect(Object.keys(w!.event.props)).toHaveLength(200);
    expect(d!.event.props["a"]).toEqual({ b: { c: {} } });
    expect((d!.event.props["long"] as string).length).toBe(8192);
    // An event's own JSON is capped at 32 KB first, so props past 32 KB in total never reach the cap inside it
    // (test/telemetry-p2-wire.test.ts covers that cap on its own).
    expect(t).toBeUndefined();
    expect([s.dropCount("trimmed", "analytics"), s.dropCount("too_large", "analytics")]).toEqual([50 + 2, 1]);
  });

  test("distinct_id: 200 characters, cut before hashing (trimmed)", async () => {
    const s = setup();
    const id = "i".repeat(300);
    await s.call(v0(phEvent({ distinct_id: id })));
    await s.gate.flush();
    expect(s.mue.analytics()[0]!.event.distinct_hash).toBe(await distinctHash(SALT, `id:${id.slice(0, 200)}`));
    expect(s.dropCount("trimmed", "analytics")).toBe(1);
  });

  test("flag lists ($active_feature_flags / $feature/* / contexts.flags): 50 entries, keys 200 characters", async () => {
    const s = setup();
    const active = Array.from({ length: 60 }, (_, i) => `f${i}`);
    await s.call(v0(phEvent({}, { $active_feature_flags: active, [`$feature/${"k".repeat(201)}`]: true })));
    await s.call(v1([mueEvent({}, Object.fromEntries(active.map((k) => [`$feature/${k}`, true])))]));
    const flags = Array.from({ length: 60 }, (_, i) => ({ flag: `g${i}`, result: true }));
    await s.call(envReq([{ type: "event", payload: errorEvent({ contexts: { flags: { values: flags } } }) }]));
    await s.gate.flush();
    expect(s.mue.analytics().map((a) => Object.keys(a.event.flags).length)).toEqual([50, 50]);
    expect((s.mue.events()[0]!.event.contexts!["flags"] as { values: unknown[] }).values).toHaveLength(MAX_EVENT_FLAGS);
    expect(s.dropCount("trimmed", "analytics")).toBe(11 + 10);
    expect(s.dropCount("trimmed", "error")).toBe(10);
  });

  test("/flags person_properties: 50 keys, 1 KB values; the rest ignored (counted trimmed)", async () => {
    const s = setup();
    const filler = Object.fromEntries(Array.from({ length: MAX_PERSON_PROPERTIES }, (_, i) => [`p${i}`, i]));
    const ask = async (props: Record<string, unknown>) => (await flagValues(await s.call(flagsReq({ distinct_id: "u", person_properties: props }))))["pro"];
    expect(await ask({ plan: "pro", ...filler })).toBe(true);
    expect(await ask({ ...filler, plan: "pro" })).toBe(false);
    expect(await ask({ plan: "pro", big: "b".repeat(2000) })).toBe(true);
    expect(await ask({ plan: "pro".padEnd(1500, " ") })).toBe(false);
    await s.gate.flush();
    expect(s.dropCount("trimmed", "analytics")).toBe(1 + 1 + 1 + 1);
  });

  test("flags evaluated per request: at most the project's first 200", async () => {
    const config = baseConfig();
    config.projects[0]!.flags = Array.from({ length: 250 }, (_, i) => validateFlag({ key: `f${i}`, rollout: 100 }));
    const s = setup({ config });
    const body = (await (await s.call(v0({ token: K1, distinct_id: "x" }, { path: "/flags/" }))).json()) as { flags: object };
    expect(Object.keys(body.flags)).toHaveLength(200);
  });

  test("flag targets: 1000 ids per flag (`flags set` refuses more); the gate honours all 1000", async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `t${i}`);
    expect(() => validateFlag({ key: "x", targets: [...ids, "one-more"] })).toThrow(FlagError);
    const config = baseConfig();
    config.projects[0]!.flags = [validateFlag({ key: "x", rollout: 0, targets: ids })];
    const s = setup({ config });
    expect((await flagValues(await s.call(flagsReq({ distinct_id: "t999" }))))["x"]).toBe(true);
  });

  test("feedback message / name / email / url / tags: 4 KB / 200 / 200 / 2 KB / 20 tags; cut and counted", async () => {
    const s = setup();
    await s.call(envReq([{ type: "feedback", payload: { ...feedbackPayload({ message: "m".repeat(5000), name: "n".repeat(300), contact_email: `${"e".repeat(250)}@x.co`, url: `https://a.example/${"u".repeat(3000)}` }), tags: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`t${i}`, "v"])) } }]));
    await s.gate.flush();
    const f = s.mue.feedback()[0]!.feedback;
    expect([f.message.length, f.name!.length, f.url!.length, Object.keys(f.tags).length]).toEqual([4096, 200, 2048, 20]);
    expect(s.dropCount("trimmed", "feedback")).toBe(4 + 5);
  });

  test("/v1/m route names: 200 per body, the rest folded into `other` (trimmed)", async () => {
    const s = setup();
    await s.call(lean("/v1/m", { rows: Array.from({ length: 250 }, (_, i) => metricRow(`GET /r${i}`)) }));
    await s.gate.flush();
    const rows = s.mue.metrics()[0]!.rows;
    expect(rows).toHaveLength(MAX_METRIC_NAMES + 1);
    expect(rows.find((r) => r.name === "other")!.count).toBe(50 * 3);
    expect(s.dropCount("trimmed", "metric")).toBe(50);
  });

  test("metric values: count and ms clamped at 1e7; hist exactly 24 buckets (a row without is dropped)", async () => {
    const s = setup();
    await s.call(lean("/v1/m", { rows: [metricRow("a", { count: 2e7, max: 5e7 }), metricRow("b", { hist: [1, 2, 3] })] }));
    await s.gate.flush();
    const rows = s.mue.metrics()[0]!.rows;
    expect(rows.map((r) => [r.name, r.count, r.max])).toEqual([["a", MAX_METRIC_VALUE, MAX_METRIC_VALUE]]);
    expect(s.dropCount("trimmed", "metric")).toBe(2);
  });

  test("gate → Mue queue: byte-bounded and shared; upstream_backlog / upstream_failed counted in each item's category", async () => {
    const s = setup({ gate: { maxQueueBytes: 10 } });
    await s.call(v0(phEvent()));
    await s.call(envReq([{ type: "feedback", payload: feedbackPayload() }]));
    await s.call(lean("/v1/m", { rows: [metricRow("a")] }));
    await s.gate.flush();
    expect([s.dropCount("upstream_backlog", "analytics"), s.dropCount("upstream_backlog", "feedback"), s.dropCount("upstream_backlog", "metric")]).toEqual([1, 1, 1]);

    const f = setup();
    await f.call(v0(phEvent())); // loads the config
    await f.gate.flush();
    f.mue.failIngest(Infinity);
    await f.call(v0({ api_key: K1, batch: [phEvent(), phEvent()] }));
    await f.call(envReq([{ type: "feedback", payload: feedbackPayload() }, { type: "event", payload: errorEvent() }]));
    await f.call(lean("/v1/m", { rows: [metricRow("a")] }));
    await f.gate.flush();
    f.mue.failIngest(0);
    await f.gate.flush();
    expect([f.dropCount("upstream_failed", "analytics"), f.dropCount("upstream_failed", "feedback"), f.dropCount("upstream_failed", "metric"), f.dropCount("upstream_failed", "error")]).toEqual([2, 1, 1, 1]);
  });

  test("batches share MAX_BATCH_BYTES and hold at most 1000 analytics", async () => {
    const s = setup();
    for (let i = 0; i < 3; i++) await s.call(v0({ api_key: K1, batch: Array.from({ length: 900 }, () => ({ event: "e", distinct_id: "d", properties: { token: K1 } })) }));
    await s.gate.flush();
    expect(s.mue.analytics()).toHaveLength(2700);
    expect(Math.max(...s.mue.batches.map((b) => b.analytics?.length ?? 0))).toBeLessThanOrEqual(1000);
  });

  test("drop rows: past 498 the rest fold into one overflow row", async () => {
    const projects = Array.from({ length: 600 }, (_, i) => project({ num: 100 + i, slug: `p${i}`, flags: [], keys: [{ public_key: (100 + i).toString(16).padStart(32, "0"), allowed_origins: [], environment: null }] }));
    const s = setup({ config: { version: "many", projects } });
    for (const p of projects) await s.call(v0({ api_key: p.keys[0]!.public_key, batch: [{ event: "e", properties: { blob: "x".repeat(MAX_EVENT_BYTES) } }] }));
    await s.gate.flush();
    const rows = s.gateDrops();
    expect(rows.length).toBeLessThanOrEqual(500);
    expect(rows.reduce((n, d) => n + d.count, 0)).toBe(600);
    expect(rows.find((d) => d.reason === "overflow")!.project).toBe(0);
  });
});

describe("other refusals", () => {
  test("an unknown path → 404, counted not_found against project 0", async () => {
    const s = setup();
    for (const p of ["/s/", "/decide/", "/i/v0/x/", "/"]) expect((await s.call(new Request(`${GATE}${p}`, { method: "POST", body: "{}" }))).status).toBe(404);
    await s.call(v0(phEvent()));
    await s.gate.flush();
    expect(s.dropCount("not_found", "other", 0)).toBe(4);
  });

  test("a flags_secret key is refused on every capture route (401 bad_key, counted)", async () => {
    const s = setup();
    const reqs = [
      envReq([{ type: "event", payload: errorEvent() }], KS),
      lean("/v1/m", { rows: [] }, { key: KS }),
      v0({ api_key: KS, batch: [phEvent()] }),
      v1([phEvent()], { key: KS }),
    ];
    for (const r of reqs) expect(((await (await s.call(r)).json()) as { code: string }).code).toBe("bad_key");
    await s.gate.flush();
    expect(s.dropCount("bad_key")).toBe(4);
  });
});

// ---- H-P2-3: sent − forwarded to Mue = Σ gate drop rows (trimmed excluded), per path ---------------------------------

describe("reconcile per path (seeded over-limit items)", () => {
  const limited = () => {
    const config = baseConfig();
    config.projects[0]!.gate_limits = { key: 12, fingerprint: 100, analytics: 30 };
    return { config, clock: { t: 9_000_000 } };
  };
  /** 20 good events, one over 32 KB, one with a 300-character name (kept, trimmed), two that are not events. */
  const corpus = (): unknown[] => [
    ...Array.from({ length: 20 }, (_, i) => phEvent({ event: `e${i}` })), phEvent({}, { blob: "x".repeat(MAX_EVENT_BYTES) }), phEvent({ event: "n".repeat(300) }), { nope: 1 }, 5,
  ];
  async function check(s: ReturnType<typeof setup>, sent: number, category: string, forwarded: () => number) {
    await s.gate.flush();
    const dropped = s.eventDrops(category);
    expect(dropped).toBeGreaterThan(0);
    expect({ category, sent, accounted: forwarded() + dropped }).toEqual({ category, sent, accounted: sent });
  }

  test("v0 JSON", async () => {
    const s = setup(limited());
    let sent = 0;
    for (let i = 0; i < 2; i++) {
      const c = corpus();
      sent += c.length;
      await s.call(v0({ api_key: K1, batch: c }, { path: "/batch/" }));
    }
    // Past the cap on v0: 413, nothing taken, every event counted (P3 step 0).
    sent += MAX_ANALYTICS_EVENTS + 1;
    expect((await s.call(v0({ api_key: K1, batch: Array.from({ length: MAX_ANALYTICS_EVENTS + 1 }, () => phEvent()) }, { path: "/batch/" }))).status).toBe(413);
    await check(s, sent, "analytics", () => s.mue.analytics().length);
    expect(s.dropCount("rate_limited", "analytics")).toBeGreaterThan(0);
  });

  test("v0 gzip (posthog-js: raw gzip, no Content-Encoding)", async () => {
    const s = setup(limited());
    let sent = 0;
    for (let i = 0; i < 2; i++) {
      const c = corpus();
      sent += c.length;
      await s.call(v0(gzipSync(JSON.stringify({ api_key: K1, batch: c })), { headers: { "content-type": "text/plain" } }));
    }
    await check(s, sent, "analytics", () => s.mue.analytics().length);
  });

  test("v0 base64 form", async () => {
    const s = setup(limited());
    let sent = 0;
    for (let i = 0; i < 2; i++) {
      const c = corpus();
      sent += c.length;
      const b64 = Buffer.from(JSON.stringify({ api_key: K1, batch: c })).toString("base64");
      await s.call(v0(`data=${encodeURIComponent(b64)}`, { query: "?compression=base64", headers: { "content-type": "application/x-www-form-urlencoded" } }));
    }
    await check(s, sent, "analytics", () => s.mue.analytics().length);
  });

  test("v1", async () => {
    const s = setup(limited());
    let sent = 0;
    for (let i = 0; i < 2; i++) {
      const c = corpus();
      sent += c.length;
      await s.call(v1(c, { gzip: true }));
    }
    // Past the cap on v1: 413 and counted (posthog-node 6 never resends it).
    sent += MAX_ANALYTICS_EVENTS + 1;
    expect((await s.call(v1(Array.from({ length: MAX_ANALYTICS_EVENTS + 1 }, () => phEvent())))).status).toBe(413);
    await check(s, sent, "analytics", () => s.mue.analytics().length);
  });

  test("v1, @mue/telemetry's events", async () => {
    const s = setup(limited());
    let sent = 0;
    for (let i = 0; i < 2; i++) {
      const events = [...Array.from({ length: 20 }, () => mueEvent()), mueEvent({}, { blob: "x".repeat(MAX_EVENT_BYTES) }), mueEvent({ event: "n".repeat(300) }), { nope: 1 }, { event: 5 }];
      sent += events.length;
      await s.call(v1(events));
    }
    await check(s, sent, "analytics", () => s.mue.analytics().length);
  });

  test("feedback (envelope items, user reports)", async () => {
    const s = setup(limited());
    let sent = 0;
    const items = [
      ...Array.from({ length: 16 }, () => ({ type: "feedback", payload: feedbackPayload() })),
      { type: "feedback", payload: feedbackPayload({ message: "" }) },
      { type: "feedback", payload: "{not json" },
      { type: "feedback", payload: feedbackPayload({ message: "m".repeat(300 * 1024) }) },
      { type: "user_report", payload: { event_id: hexId(), comments: "hi", email: "a@b.co" } },
      { type: "user_report", payload: { event_id: hexId() } },
    ];
    sent += items.length;
    await s.call(envReq(items));
    await check(s, sent, "feedback", () => s.mue.feedback().length);
    expect(s.dropCount("rate_limited", "feedback")).toBeGreaterThan(0);
  });

  test("/v1/m (one body = one item)", async () => {
    const config = baseConfig();
    config.projects[0]!.gate_limits = { key: 600, fingerprint: 100, analytics: 5 };
    const s = setup({ config });
    // The last body's only row is out of range (a day old): its rows are trimmed and the body counts as malformed.
    const bodies = [...Array.from({ length: 7 }, (_, i) => ({ rows: [metricRow(`GET /r${i}`)] })), "not json", { rows: 5 }, { nope: 1 }, { rows: [metricRow("old", { minute: Date.now() - 3 * 86_400_000 })] }];
    for (const b of bodies) await s.call(lean("/v1/m", b));
    await check(s, bodies.length, "metric", () => s.mue.metrics().length);
  });
});

// ---- A5 / S2: PostHog dual-forward ---------------------------------------------------------------------------------

describe("PostHog dual-forward (B16)", () => {
  const FWD = { web: { posthog: { host: PH_HOST, key: PH_KEY } }, "ca-app": { posthog: { host: PH_HOST, key: PH_KEY } }, blocked: { posthog: { host: PH_HOST, key: PH_KEY } } };
  const secrets = CORPUS.secrets.map((x) => x.value);
  /** Every corpus secret, placed in analytics properties the way an app would send them. */
  const seeded = (ip: string): Record<string, unknown> => {
    const e = CORPUS.event;
    const { trace: _t, ...contexts } = e["contexts"] as Record<string, unknown>;
    const { "X-Forwarded-For": _x, ...headers } = e["request"]["headers"] as Record<string, string>;
    return {
      message: e["message"], transaction: e["transaction"], exception: e["exception"]["values"][0]["value"], frame_vars: e["exception"]["values"][0]["stacktrace"]["frames"][0]["vars"],
      breadcrumbs: e["breadcrumbs"]["values"], $current_url: e["request"]["url"], query: `?${e["request"]["query_string"]}`, headers, cookies: e["request"]["cookies"],
      extra: e["extra"], contexts, user: { email: e["user"]["email"], session_token: e["user"]["session_token"] }, tags: e["tags"], $ip: ip,
    };
  };
  const seededEvents = () => [phEvent({}, seeded("198.51.100.200")), phEvent({}, seeded(CORPUS.event["user"]["ip_address"] as string))];
  const leaks = (text: string) => secrets.filter((x) => text.includes(x));

  test("off by default", async () => {
    const s = setup();
    await s.call(v0({ api_key: K1, batch: seededEvents() }));
    await s.call(v1([mueEvent()]));
    await s.gate.flush();
    expect([s.ph.requests.length, s.forwarded.length]).toEqual([0, 0]);
  });

  test("arm A v0: the scrubbed events, byte for byte, to the same path with the upstream key; 0 seeded secrets", async () => {
    const s = setup({ forward: FWD });
    for (const path of ["/e/", "/batch/", "/i/v0/e/"]) await s.call(v0({ api_key: K1, batch: seededEvents(), sent_at: iso() }, { path }));
    await s.gate.flush();
    expect(s.ph.requests.map((r) => r.path).sort()).toEqual(["/batch/", "/e/", "/i/v0/e/"]);
    expect(s.forwarded.map((f) => f.target).sort()).toEqual(["/batch/", "/e/", "/i/v0/e/"].map((p) => PH_HOST + p));
    for (const r of s.ph.requests) expect(r.bytes).toEqual(s.forwarded.find((f) => f.target === PH_HOST + r.path)!.bytes);
    const bodies = s.ph.json() as { api_key: string; batch: { properties: Record<string, unknown>; distinct_id: string }[]; sent_at?: string }[];
    for (const b of bodies) {
      expect(b.api_key).toBe(PH_KEY);
      expect(b.sent_at).toBeDefined();
      expect(b.batch.map((e) => e.properties["$ip"])).toEqual(["198.51.100.0", "203.0.113.0"]);
      expect(validV0Batch(b)).toBe(true);
    }
    const all = s.ph.requests.map((r) => dec.decode(r.bytes)).join("\n");
    expect(leaks(all)).toEqual([]);
    expect(all).not.toContain(K1);
    // what Mue got is clean too
    expect(leaks(JSON.stringify(s.mue.batches))).toEqual([]);
  });

  test("the seeding is real: with the test-only scrub off, the secrets do reach the sink", async () => {
    const s = setup({ forward: FWD, gate: { scrub: false } });
    await s.call(v0({ api_key: K1, batch: seededEvents() }));
    await s.gate.flush();
    expect(leaks(dec.decode(s.ph.requests[0]!.bytes)).length).toBeGreaterThan(30);
  });

  test("v1 (posthog-node's and @mue/telemetry's): same path, Bearer upstream key, created_at kept", async () => {
    const s = setup({ forward: FWD });
    await s.call(v1(seededEvents(), { gzip: true }));
    await s.call(v1([mueEvent({}, { $release: "web@9", ...seeded("198.51.100.200") }), mueEvent({ distinct_id: undefined })]));
    await s.gate.flush();
    const [a, b] = s.ph.requests;
    expect([a!.path, b!.path]).toEqual(["/i/v1/analytics/events", "/i/v1/analytics/events"]);
    expect([a!.headers["authorization"], b!.headers["authorization"]]).toEqual([`Bearer ${PH_KEY}`, `Bearer ${PH_KEY}`]);
    const v1body = JSON.parse(dec.decode(a!.bytes)) as { created_at: string; batch: unknown[] };
    expect([typeof v1body.created_at, v1body.batch.length]).toEqual(["string", 2]);
    const mue = JSON.parse(dec.decode(b!.bytes)) as { created_at: string; batch: { properties: Record<string, unknown> }[] };
    expect([typeof mue.created_at, mue.batch.length, mue.batch[0]!.properties["$release"], mue.batch[0]!.properties["$lib"]]).toEqual(["string", 2, "web@9", "mue-telemetry"]);
    for (const [i, r] of s.ph.requests.entries()) expect(r.bytes).toEqual(s.forwarded.filter((f) => f.target === PH_HOST + r.path)[i]!.bytes);
    expect(leaks(s.ph.requests.map((r) => dec.decode(r.bytes)).join("\n"))).toEqual([]);
  });

  test("a canary in every field of v0, v1 and @mue/telemetry's v1 (names, ids, uuid and timestamp objects, depth 13, flags, release, session): 0 hits upstream or in Mue", async () => {
    const MAIL = "canary.person@leak.example";
    const TOKEN = "sk_canary_token_value_9f8e7d";
    const both = `${MAIL} Bearer ${TOKEN}`;
    const deep = (n: number): Record<string, unknown> => (n ? { a: deep(n - 1) } : { leak: both, [MAIL]: both });
    const props = () => ({
      shallow: both, [`key ${MAIL}`]: 1, deep: deep(13), list: [[[[[[[[[[[[[both]]]]]]]]]]]]], $session_id: both, $window_id: both, $release: both, $environment: both,
      $app_version: both, "$feature/beta": both, [`$feature/${MAIL}`]: true, $anon_distinct_id: both, $set: { email: MAIL, note: both }, $set_once: { first: both },
      $process_person_profile: both, $current_url: `https://app.example/?q=${MAIL}`,
    });
    const v0ev = () => ({ event: `signup ${both}`, distinct_id: both, uuid: { v: both }, timestamp: { v: both }, properties: { token: K1, ...props() }, $set: { x: both }, $set_once: { y: both } });
    const v1ev = () => ({ ...v0ev(), uuid: crypto.randomUUID(), session_id: both, window_id: both, options: { process_person_profile: both, cookieless_mode: both }, properties: props() });
    const s = setup({ forward: FWD });
    for (const path of ["/e/", "/batch/"]) expect((await s.call(v0({ api_key: K1, batch: [v0ev(), v0ev()], sent_at: both }, { path }))).status).toBe(200);
    expect((await s.call(v1([v1ev(), { ...v1ev(), timestamp: { v: both } }]))).status).toBe(200);
    const mueEv = () => mueEvent({ event: `checkout ${both}`, distinct_id: both, timestamp: { v: both }, session_id: both }, { ...props(), [`$feature/${MAIL}`]: true, [`$feature/x Bearer ${TOKEN}`]: "a" });
    expect((await s.call(v1([mueEv(), mueEv()]))).status).toBe(200);
    await s.gate.flush();
    expect(s.ph.requests.map((r) => r.path).sort()).toEqual(["/batch/", "/e/", "/i/v1/analytics/events", "/i/v1/analytics/events"]);
    expect(s.mue.analytics()).toHaveLength(8);
    const upstream = s.ph.requests.map((r) => dec.decode(r.bytes)).join("\n");
    for (const where of [upstream, JSON.stringify(s.mue.batches)]) for (const c of [MAIL, TOKEN]) expect(where).not.toContain(c);
    // The events still went: named, scrubbed, valid for PostHog.
    for (const r of s.ph.requests.filter((x) => x.path !== "/i/v1/analytics/events")) expect(validV0Batch(JSON.parse(dec.decode(r.bytes)))).toBe(true);
    expect(upstream).toContain("signup [email] Bearer [Filtered]");
  });

  test("PF: the forward names the user by the stored distinct_hash (the anonymous id by its hash); PostHog's random ids keep their values", async () => {
    const s = setup({ forward: FWD });
    const ids = { $session_id: "0193a8f2-1c3e-7b4d-9e5f-6a7b8c9d0e1f", $window_id: "0193a8f2-aaaa-7b4d-9e5f-6a7b8c9d0e1f", $device_id: "0193a8f2-bbbb-7b4d-9e5f-6a7b8c9d0e1f" };
    const ev = { event: "signup", distinct_id: "ada@example.com", properties: { ...ids, $anon_distinct_id: "anon-42" } };
    expect((await s.call(v0({ api_key: K1, batch: [ev] }, { path: "/batch/" }))).status).toBe(200);
    await s.gate.flush(); // posts to Mue overlap: the next may land first
    expect((await s.call(v1([mueEvent({ event: "visit", distinct_id: "user-7" })]))).status).toBe(200);
    await s.gate.flush();
    const stored = s.mue.analytics().map((a) => a.event);
    const sent = (s.ph.json() as { batch: { distinct_id: string; properties: Record<string, unknown> }[] }[]).flatMap((b) => b.batch);
    expect(sent.map((e) => e.distinct_id as string | null)).toEqual(stored.map((e) => e.distinct_hash));
    expect(sent[0]!.distinct_id).toBe(await distinctHash(SALT, "id:ada@example.com"));
    expect(sent[1]!.distinct_id).toBe(await distinctHash(SALT, "id:user-7"));
    expect(sent[0]!.properties).toMatchObject({ ...ids, $anon_distinct_id: await distinctHash(SALT, "id:anon-42") });
    const upstream = s.ph.requests.map((r) => dec.decode(r.bytes)).join("\n");
    for (const raw of ["ada@example.com", "anon-42", "user-7", "[email]"]) expect(upstream).not.toContain(raw);
  });

  test("a 1000-event /e/ body of hostile props, forward configured: bounded gate time", async () => {
    const s = setup({ forward: FWD, config: { ...baseConfig(), projects: baseConfig().projects.map((p) => ({ ...p, gate_limits: { ...p.gate_limits, analytics: 100_000 } })) } });
    // ~3.4 KB of the rules' worst shapes an event: 1000 of them nearly the 4 MiB the gate inflates a body to.
    const hostile = { jwt: "eyJ-".repeat(200), mail: `${"a".repeat(64)}@${"1.".repeat(350)}!`, query: "&k=v".repeat(200), card: "1 ".repeat(400) };
    const batch = Array.from({ length: 1000 }, () => phEvent({}, hostile));
    const { ms } = await cpuMsOf(async () => {
      expect((await s.call(v0(gzipSync(JSON.stringify({ api_key: K1, batch })), { headers: { "content-encoding": "gzip" } }))).status).toBe(200);
      await s.gate.flush();
    });
    expect(ms).toBeLessThan(5_000);
    expect(s.mue.analytics().length + s.eventDrops("analytics")).toBe(1000);
  });

  test("never for residency ca or forward blocked (forward_blocked, analytics); upstream failures forward_failed", async () => {
    const s = setup({ forward: FWD });
    await s.call(v0({ api_key: K3, batch: [phEvent(), phEvent()] }));
    await s.call(v1([mueEvent()], { key: K4 }));
    s.ph.status = 500;
    await s.call(v0(phEvent()));
    await new Promise((r) => setTimeout(r, 20));
    await s.gate.flush();
    expect(s.ph.requests.map((r) => r.path)).toEqual(["/e/"]);
    expect([s.dropCount("forward_blocked", "analytics", 3), s.dropCount("forward_blocked", "analytics", 4), s.dropCount("forward_failed", "analytics", 1)]).toEqual([2, 1, 1]);
    expect(s.mue.analytics()).toHaveLength(4);
  });

  test("the object form takes a Sentry DSN beside PostHog; flags, feedback and metrics never forward; bad values stop the gate", async () => {
    const s = setup({ forward: { web: { sentry: "https://f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0@sink.example/4242", posthog: { host: PH_HOST, key: PH_KEY } } } });
    await s.call(envReq([{ type: "event", payload: errorEvent() }, { type: "feedback", payload: feedbackPayload() }]));
    await s.call(v0({ token: K1, distinct_id: "vip" }, { path: "/flags/" }));
    await s.call(flagsReq({ distinct_id: "vip" }));
    await s.call(lean("/v1/m", { rows: [metricRow("a")] }));
    await s.gate.flush();
    expect([s.sentry.requests.length, s.ph.requests.length]).toEqual([1, 0]);
    const bad = (v: unknown) => () => createGate({ MUE_GATE_UPSTREAM: UPSTREAM, MUE_GATE_ID: GATE_ID, MUE_GATE_SECRET: SECRET, MUE_GATE_FORWARD: JSON.stringify(v) });
    expect(bad({ web: { posthog: { host: "ftp://x", key: "k" } } })).toThrow("http");
    expect(bad({ web: { posthog: { host: PH_HOST } } })).toThrow("posthog");
    expect(bad({ web: 5 })).toThrow();
  });
});

describe("CORS", () => {
  const origins = (): GateConfig => {
    const c = baseConfig();
    c.projects[0]!.allowed_origins = ["https://app.example"];
    return c;
  };

  test("preflight on every P2 browser route for an allowed origin; another origin 403", async () => {
    const s = setup({ config: origins() });
    for (const p of ["/e/", "/i/v0/e/", "/batch/", "/flags/?v=2", "/i/v1/analytics/events", "/v1/m", `/array/${K1}/config`]) {
      const ok = await s.call(new Request(`${GATE}${p}`, { method: "OPTIONS", headers: { origin: "https://app.example", "access-control-request-method": "POST" } }));
      expect([p, ok.status, ok.headers.get("access-control-allow-origin")]).toEqual([p, 204, "https://app.example"]);
      expect(ok.headers.get("access-control-allow-methods")).toContain("POST");
    }
    const bad = await s.call(new Request(`${GATE}/e/?token=${K1}`, { method: "OPTIONS", headers: { origin: "https://evil.example" } }));
    expect(bad.status).toBe(403);
  });

  test("answers carry the allowed origin; a refused origin is 403 and counted", async () => {
    const s = setup({ config: origins() });
    const o = { origin: "https://app.example" };
    for (const r of [v0(phEvent(), { headers: o }), v1([phEvent()], { headers: o }), v1([mueEvent()], { headers: o }), flagsReq({ distinct_id: "x" }, { headers: o }), lean("/v1/m", { rows: [] }, { headers: o }), v0({ token: K1, distinct_id: "x" }, { path: "/flags/", headers: o })]) {
      const res = await s.call(r);
      expect([new URL(r.url).pathname, res.status, res.headers.get("access-control-allow-origin")]).toEqual([new URL(r.url).pathname, 200, "https://app.example"]);
    }
    const evil = { origin: "https://evil.example" };
    expect((await s.call(v0({ api_key: K1, batch: [phEvent(), phEvent()] }, { headers: evil }))).status).toBe(403);
    expect((await s.call(v1([mueEvent()], { headers: evil }))).status).toBe(403);
    expect((await s.call(flagsReq({ distinct_id: "x" }, { headers: evil }))).status).toBe(403);
    await s.gate.flush();
    expect(s.dropCount("bad_origin", "analytics")).toBe(3);
  });
});

test("no response ever carried the gate's secret, the upstream URL, the forward key or a flags secret in a capture answer", () => {
  expect(ALL_RESPONSES.length).toBeGreaterThan(100);
  for (const r of ALL_RESPONSES) {
    const all = `${r.headers.map(([k, v]) => `${k}: ${v}`).join("\n")}\n${r.body}`;
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain("mue-private.internal");
    expect(all).not.toContain(PH_KEY);
  }
});
