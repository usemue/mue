// The gate (plan Steps 4–5, scenarios 7 and 8) end to end through `gate.fetch` against the fake Mue
// (mue-ingest-mock.ts) and the fake upstream Sentry (sentry-sink-mock.ts): both wires, every auth path, CORS, filters,
// buckets, directives, drop accounting, retries, dual-forward, scrubbing, and that nothing secret ever reaches an SDK.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { defaultStackParser } from "@sentry/browser";
import { connectionIp, createGate, readBody, MAX_BODY_BYTES, type Fetch, type GateOptions, type WaitUntil } from "../src/gate/gate.ts";
import { parseEnvelope, payloadJson, serializeEnvelope, jsonPayload } from "../src/telemetry/envelope.ts";
import { fingerprint } from "../src/telemetry/fingerprint.ts";
import { hexId } from "../src/telemetry/normalize.ts";
import { GATE_VERSION, MAX_HINT_ROWS, type DropRow, type GateConfig, type GateProject } from "../src/telemetry/protocol.ts";
import { newSecret } from "../src/telemetry/sign.ts";
import { mueIngestMock, type MueMockOptions } from "./mue-ingest-mock.ts";
import { sentrySinkMock } from "./sentry-sink-mock.ts";

const APP = join(import.meta.dir, "..");
const enc = new TextEncoder();
const dec = new TextDecoder();
const GATE = "https://gate.example";
const UPSTREAM = "http://mue-private.internal:7777";
const GATE_ID = "tg_01gatetest";
const SECRET = newSecret();
const SINK_DSN = "https://f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0@sink.example/4242";
const K1 = "1".repeat(32);
const K2 = "2".repeat(32);
const K3 = "3".repeat(32);
const T = "4bf92f3577b34da6a3ce929d0e0e4736";
const S = "00f067aa0ba902b7";
const CORPUS = JSON.parse(readFileSync(join(APP, "test/fixtures/telemetry/scrub-corpus.json"), "utf8")) as { secrets: { id: string; value: string }[]; event: Record<string, unknown> };

function project(over: Partial<GateProject> = {}): GateProject {
  return {
    num: 1, slug: "web", user_salt: "5a17".repeat(16), keys: [{ public_key: K1, allowed_origins: [], environment: null }], allowed_origins: [],
    gate_limits: { key: 600, fingerprint: 100, analytics: 6000 }, scrub: { keys: [], patterns: [] }, residency: "any", forward: "allowed", ...over,
  };
}

function baseConfig(): GateConfig {
  return {
    version: "v1",
    projects: [
      project(),
      project({ num: 2, slug: "api", keys: [{ public_key: K2, allowed_origins: [], environment: null }] }),
      project({ num: 3, slug: "ca-app", residency: "ca", keys: [{ public_key: K3, allowed_origins: [], environment: null }] }),
    ],
  };
}

/** Every answer any gate gave in this file: the last test checks none carries a secret or the upstream. */
const ALL_RESPONSES: { status: number; headers: [string, string][]; body: string }[] = [];

interface Setup {
  config?: GateConfig;
  forward?: Record<string, string>;
  clock?: { t: number };
  directives?: MueMockOptions["directives"];
  delayMs?: number;
  scrub?: boolean;
  extraEnv?: Record<string, string>;
}

function setup(o: Setup = {}) {
  const mue = mueIngestMock({ gateId: GATE_ID, secret: SECRET, config: o.config ?? baseConfig(), ...(o.directives ? { directives: o.directives } : {}), ...(o.delayMs ? { delayMs: o.delayMs } : {}) });
  const sink = sentrySinkMock();
  const forwarded: { bytes: Uint8Array; dsn: string }[] = [];
  const route: Fetch = async (req) => {
    const host = new URL(req.url).host;
    if (`http://${host}` === UPSTREAM) return mue.fetch(req);
    if (host === "sink.example") return sink.fetch(req);
    throw new Error(`the gate called an unexpected host ${host}`);
  };
  const opts: GateOptions = { fetch: route, onForward: (bytes, dsn) => forwarded.push({ bytes, dsn }) };
  if (o.clock) {
    const c = o.clock;
    opts.now = () => c.t;
  }
  if (o.scrub !== undefined) opts.scrub = o.scrub;
  const env = { MUE_GATE_UPSTREAM: UPSTREAM, MUE_GATE_ID: GATE_ID, MUE_GATE_SECRET: SECRET, ...(o.forward ? { MUE_GATE_FORWARD: JSON.stringify(o.forward) } : {}), ...o.extraEnv };
  const gate = createGate(env, opts);
  const call = async (req: Request, ctx?: WaitUntil) => {
    const res = await gate.fetch(req, ctx);
    ALL_RESPONSES.push({ status: res.status, headers: [...res.headers], body: await res.clone().text() });
    return res;
  };
  const gateDrops = () => mue.drops().filter((d) => d.source === "gate");
  const dropCount = (reason: string, source: DropRow["source"] = "gate") => mue.drops().filter((d) => d.reason === reason && d.source === source).reduce((n, d) => n + d.count, 0);
  return { mue, sink, gate, call, forwarded, gateDrops, dropCount };
}

function errorEvent(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event_id: hexId(), timestamp: Date.now() / 1000, platform: "javascript", level: "error", release: "web@1", environment: "production",
    exception: { values: [{ type: "TypeError", value: "x is undefined", stacktrace: { frames: [{ filename: "src/app.ts", function: "boot", lineno: 3, in_app: true }] } }] },
    contexts: { trace: { trace_id: T, span_id: S } }, sdk: { name: "sentry.javascript.browser", version: "10.0.0" }, ...over,
  };
}

function envelope(events: Record<string, unknown>[], header: Record<string, unknown> = {}, extra: { type: string; payload: unknown }[] = []): Uint8Array {
  return serializeEnvelope({
    header: { ...(events.length === 1 ? { event_id: events[0]!["event_id"] } : {}), sent_at: new Date().toISOString(), sdk: { name: "sentry.javascript.browser", version: "10.0.0" }, ...header },
    items: [...events.map((e) => ({ header: { type: "event" }, payload: jsonPayload(e) })), ...extra.map((x) => ({ header: { type: x.type }, payload: typeof x.payload === "string" ? enc.encode(x.payload) : jsonPayload(x.payload) }))],
  });
}

const auth = (key: string) => ({ "x-sentry-auth": `Sentry sentry_version=7, sentry_client=sentry.javascript.browser/10.0.0, sentry_key=${key}` });

function envReq(body: Uint8Array | string, o: { num?: number; key?: string | null; query?: string; headers?: Record<string, string>; path?: string } = {}): Request {
  const path = o.path ?? `/api/${o.num ?? 1}/envelope/${o.query ?? ""}`;
  const key = o.key === undefined ? K1 : o.key;
  return new Request(GATE + path, { method: "POST", headers: { "content-type": "application/x-sentry-envelope", ...(key ? auth(key) : {}), ...o.headers }, body: body as BodyInit });
}

/** An envelope carrying only a client report of `drops` (what an SDK sends when it has nothing else to send). */
const reportReq = (drops: Record<string, unknown>[]) => envReq(envelope([], {}, [{ type: "client_report", payload: { discarded_events: drops } }]));

describe("arm A: envelopes", () => {
  test("an envelope lands in Mue signed, normalised, scrubbed, with its fingerprint hint; the SDK gets {id}", async () => {
    const { call, gate, mue } = setup();
    const ev = errorEvent({ message: "for ada@example.com" });
    const res = await call(envReq(envelope([ev])));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: ev["event_id"] });
    await gate.flush();
    const got = mue.events();
    expect(got).toHaveLength(1);
    const ie = got[0]!;
    expect(ie).toMatchObject({ project: 1, key: K1, wire: "envelope" });
    expect(ie.event).toMatchObject({ event_id: ev["event_id"], release: "web@1", environment: "production", message: "for [email]" });
    expect(ie.event.contexts?.trace?.trace_id).toBe(T);
    expect(ie.fingerprint_hint).toBe((await fingerprint(ie.event)).hash);
    // config fetched once, ingest posted once; every request verified by the mock (401 otherwise)
    expect(mue.requests.map((r) => [r.method, r.path, r.status])).toEqual([["GET", "/v1/telemetry/gate/config", 200], ["POST", "/v1/telemetry/ingest", 200]]);
  });

  test("auth: X-Sentry-Auth, ?sentry_key= or the envelope's dsn; all present must agree", async () => {
    const { call } = setup();
    const ok = (r: Response) => expect(r.status).toBe(200);
    ok(await call(envReq(envelope([errorEvent()]))));
    ok(await call(envReq(envelope([errorEvent()]), { key: null, query: `?sentry_key=${K1}&sentry_version=7` })));
    ok(await call(envReq(envelope([errorEvent()], { dsn: `${GATE.replace("://", `://${K1}@`)}/1` }), { key: null })));
    ok(await call(envReq(envelope([errorEvent()], { dsn: `${GATE.replace("://", `://${K1}@`)}/1` }), { query: `?sentry_key=${K1}` })));
    const code = async (r: Request) => {
      const res = await call(r);
      return [res.status, ((await res.json()) as { code: string }).code];
    };
    expect(await code(envReq(envelope([errorEvent()]), { query: `?sentry_key=${K2}` }))).toEqual([401, "key_mismatch"]);
    expect(await code(envReq(envelope([errorEvent()], { dsn: `https://${K2}@gate.example/1` })))).toEqual([401, "key_mismatch"]);
    expect(await code(envReq(envelope([errorEvent()], { dsn: `https://${K1}@gate.example/2` }), { key: null }))).toEqual([401, "wrong_project"]);
    expect(await code(envReq(envelope([errorEvent()]), { num: 2 }))).toEqual([401, "wrong_project"]);
    expect(await code(envReq(envelope([errorEvent()]), { key: null }))).toEqual([401, "no_key"]);
    expect(await code(envReq(envelope([errorEvent()]), { key: "9".repeat(32) }))).toEqual([401, "unknown_key"]);
    expect(await code(envReq(envelope([errorEvent()], { dsn: "not a dsn" }), { key: null }))).toEqual([401, "bad_dsn"]);
    // sentry_secret is never required, and ignored when sent
    ok(await call(envReq(envelope([errorEvent()]), { key: null, headers: { "x-sentry-auth": `Sentry sentry_key=${K1}, sentry_secret=whatever, sentry_version=7` } })));
  });

  test("tunnel: line 1's dsn names key and project, and its host must be the gate's", async () => {
    const { call, gate, mue } = setup();
    const dsn = `https://${K1}@gate.example/1`;
    expect((await call(envReq(envelope([errorEvent()], { dsn }), { path: "/tunnel", key: null, headers: { "content-type": "text/plain;charset=UTF-8" } }))).status).toBe(200);
    expect((await call(envReq(envelope([errorEvent()], { dsn: `https://${K1}@elsewhere.example/1` }), { path: "/tunnel", key: null }))).status).toBe(403);
    expect((await call(envReq(envelope([errorEvent()]), { path: "/tunnel", key: null }))).status).toBe(401);
    await gate.flush();
    expect(mue.events()).toHaveLength(1);
  });

  test("a revoked key (absent from the next config) is refused", async () => {
    const clock = { t: 1_000_000 };
    const { call, mue } = setup({ clock });
    expect((await call(envReq(envelope([errorEvent()])))).status).toBe(200);
    mue.config = { ...baseConfig(), version: "v2", projects: baseConfig().projects.map((p) => (p.num === 1 ? { ...p, keys: [] } : p)) };
    expect((await call(envReq(envelope([errorEvent()])))).status).toBe(200); // still cached
    clock.t += 30_001;
    expect((await call(envReq(envelope([errorEvent()])))).status).toBe(401);
  });

  test("unknown keys never make the gate ask Mue: the cached config is the negative cache (once per 30 s)", async () => {
    const clock = { t: 1_000_000 };
    const { call, mue } = setup({ clock });
    const unknown = () => call(envReq(envelope([errorEvent()]), { key: "f".repeat(32) }));
    expect((await unknown()).status).toBe(401); // the first request of all fetches the config
    expect(mue.requests).toHaveLength(1);
    for (let i = 0; i < 20; i++) expect((await unknown()).status).toBe(401);
    expect(mue.requests).toHaveLength(1);
    clock.t += 30_001;
    await unknown();
    await unknown();
    expect(mue.requests.map((r) => r.status)).toEqual([200, 304]); // one conditional refetch, If-None-Match → 304
    expect(mue.requests).toHaveLength(2);
  });

  test("Mue unreachable: the last good config keeps serving; with none ever fetched, 503", async () => {
    const clock = { t: 1_000_000 };
    const a = setup({ clock });
    expect((await a.call(envReq(envelope([errorEvent()])))).status).toBe(200);
    a.mue.failConfig(true);
    clock.t += 60_000;
    expect((await a.call(envReq(envelope([errorEvent()])))).status).toBe(200);
    const b = setup({ clock });
    b.mue.failConfig(true);
    const res = await b.call(envReq(envelope([errorEvent()])));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
  });

  test("items: client_report → drops (source client_report); sessions, transactions, attachments, unknown → skipped_item", async () => {
    const { call, gate, mue, dropCount } = setup();
    const body = envelope([errorEvent()], {}, [
      { type: "client_report", payload: { timestamp: 1, discarded_events: [{ reason: "queue_overflow", category: "error", quantity: 3 }, { reason: "sample_rate", category: "transaction", quantity: 2 }, { bad: 1 }] } },
      { type: "session", payload: { sid: "x" } },
      { type: "transaction", payload: { type: "transaction" } },
      { type: "attachment", payload: "raw bytes" },
      { type: "x-something-new", payload: {} },
    ]);
    expect((await call(envReq(body))).status).toBe(200);
    await gate.flush();
    expect(mue.events()).toHaveLength(1);
    expect(dropCount("queue_overflow", "client_report")).toBe(3);
    expect(dropCount("sample_rate", "client_report")).toBe(2);
    expect(dropCount("skipped_item")).toBe(4);
    expect(mue.drops().filter((d) => d.reason === "skipped_item").map((d) => d.category).sort()).toEqual(["attachment", "default", "session", "transaction"]);
  });

  test("malformed envelopes are 400 and counted; a malformed event item is skipped and counted", async () => {
    const { call, gate, dropCount } = setup();
    expect((await call(envReq("{not json\n"))).status).toBe(400);
    const res = await call(envReq(`{}\n{"type":"event"}\n{broken\n{"type":"event"}\n${JSON.stringify(errorEvent())}\n`));
    expect(res.status).toBe(200);
    await gate.flush();
    expect(dropCount("malformed")).toBe(2);
  });
});

describe("limits and encodings", () => {
  test("an event item over 256 KB, or a body over 1 MB, is 413 and counted", async () => {
    const { call, gate, dropCount } = setup();
    const big = errorEvent({ extra: { blob: "x".repeat(300 * 1024) } });
    expect((await call(envReq(envelope([big])))).status).toBe(413);
    const many = envelope(Array.from({ length: 6 }, () => errorEvent({ extra: { blob: "y".repeat(200 * 1024) } })));
    expect(many.byteLength).toBeGreaterThan(MAX_BODY_BYTES);
    expect((await call(envReq(many))).status).toBe(413);
    await gate.flush();
    expect(dropCount("too_large")).toBe(2);
  });

  test("gzip and deflate everywhere; brotli and zstd where the runtime has them (Bun does)", async () => {
    const { call, gate, mue } = setup();
    const body = envelope([errorEvent()]);
    expect((await call(envReq(gzipSync(body), { headers: { "content-encoding": "gzip" } }))).status).toBe(200);
    expect((await call(envReq(deflateSync(body), { headers: { "content-encoding": "deflate" } }))).status).toBe(200);
    expect((await call(envReq(brotliCompressSync(body), { headers: { "content-encoding": "br" } }))).status).toBe(200);
    expect((await call(envReq(Bun.zstdCompressSync(body), { headers: { "content-encoding": "zstd" } }))).status).toBe(200);
    expect((await call(envReq("garbage", { headers: { "content-encoding": "gzip" } }))).status).toBe(400);
    expect((await call(envReq(body, { headers: { "content-encoding": "compress" } }))).status).toBe(415);
    await gate.flush();
    expect(mue.events()).toHaveLength(4);
  });

  test("brotli where DecompressionStream lacks it (Workers) is 415, counted unsupported_encoding", async () => {
    const real = globalThis.DecompressionStream;
    class WorkersLike extends real {
      constructor(format: CompressionFormat) {
        if (!["gzip", "deflate", "deflate-raw"].includes(format)) throw new TypeError(`unsupported format ${format}`);
        super(format);
      }
    }
    globalThis.DecompressionStream = WorkersLike;
    try {
      const { call, gate, dropCount } = setup();
      const res = await call(envReq(brotliCompressSync(envelope([errorEvent()])), { headers: { "content-encoding": "br" } }));
      expect(res.status).toBe(415);
      expect((await call(envReq(gzipSync(envelope([errorEvent()])), { headers: { "content-encoding": "gzip" } }))).status).toBe(200);
      await gate.flush();
      expect(dropCount("unsupported_encoding")).toBe(1);
    } finally {
      globalThis.DecompressionStream = real;
    }
  });

  test("a zip bomb never inflates past the cap", async () => {
    const bomb = gzipSync(new Uint8Array(512 * 1024 * 1024)); // 512 MB of zeros in about 500 KB
    expect(bomb.byteLength).toBeLessThan(MAX_BODY_BYTES);
    let produced = 0;
    const real = globalThis.DecompressionStream;
    class Counting extends real {
      constructor(format: CompressionFormat) {
        super(format);
        const reader = this.readable;
        const counted = reader.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(c, ctl) { produced += c.byteLength; ctl.enqueue(c); } }));
        Object.defineProperty(this, "readable", { value: counted });
      }
    }
    globalThis.DecompressionStream = Counting;
    const rssBefore = process.memoryUsage().rss;
    try {
      const r = await readBody(new Request(GATE, { method: "POST", headers: { "content-encoding": "gzip" }, body: bomb }));
      expect(r).toEqual({ error: "too_large" });
    } finally {
      globalThis.DecompressionStream = real;
    }
    expect(produced).toBeLessThan(MAX_BODY_BYTES + 256 * 1024);
    expect(process.memoryUsage().rss - rssBefore).toBeLessThan(64 * 1024 * 1024);
    const { call } = setup();
    expect((await call(envReq(bomb, { headers: { "content-encoding": "gzip" } }))).status).toBe(413);
  });
});

describe("CORS and inbound filters", () => {
  const origins = (): GateConfig => ({ version: "o1", projects: [project({ allowed_origins: ["https://app.example"], keys: [{ public_key: K1, allowed_origins: ["https://admin.example"], environment: null }] }), project({ num: 2, slug: "api", keys: [{ public_key: K2, allowed_origins: [], environment: null }] })] });

  test("preflight and responses for allowed origins (project's ∪ key's; empty means any); bad origin 403, counted", async () => {
    const { call, gate, dropCount } = setup({ config: origins() });
    const pre = (origin: string, path = `/api/1/envelope/?sentry_key=${K1}`) => call(new Request(GATE + path, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST" } }));
    const p1 = await pre("https://app.example");
    expect(p1.status).toBe(204);
    expect(p1.headers.get("access-control-allow-origin")).toBe("https://app.example");
    expect(p1.headers.get("access-control-allow-headers")).toContain("x-sentry-auth");
    expect((await pre("https://admin.example")).status).toBe(204);
    expect((await pre("https://evil.example")).status).toBe(403);
    expect((await pre("https://anything.example", "/api/2/envelope/")).status).toBe(204);
    expect((await pre("https://evil.example", "/api/1/envelope/")).status).toBe(403);

    const res = await call(envReq(envelope([errorEvent()]), { headers: { origin: "https://admin.example" } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://admin.example");
    expect(res.headers.get("access-control-expose-headers")).toContain("x-sentry-rate-limits");
    const bad = await call(envReq(envelope([errorEvent()]), { headers: { origin: "https://evil.example" } }));
    expect(bad.status).toBe(403);
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
    expect((await call(envReq(envelope([errorEvent()]), { num: 2, key: K2, headers: { origin: "https://evil.example" } }))).status).toBe(200);
    // server SDKs send no Origin
    expect((await call(envReq(envelope([errorEvent()])))).status).toBe(200);
    await gate.flush();
    expect(dropCount("bad_origin")).toBe(1);
  });

  test("browser-extension frames and crawlers are dropped and counted, and still answered 200", async () => {
    const { call, gate, mue, dropCount } = setup();
    const ext = errorEvent({ exception: { values: [{ type: "Error", value: "x", stacktrace: { frames: [{ filename: "chrome-extension://abcdef/content.js", function: "f" }] } }] } });
    expect((await call(envReq(envelope([ext])))).status).toBe(200);
    const moz = errorEvent({ exception: { values: [{ type: "Error", value: "x", stacktrace: { frames: [{ abs_path: "moz-extension://1234/inject.js", function: "g" }] } }] } });
    expect((await call(envReq(envelope([moz])))).status).toBe(200);
    expect((await call(envReq(envelope([errorEvent()]), { headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" } }))).status).toBe(200);
    expect((await call(envReq(envelope([errorEvent({ request: { url: "https://app/x", headers: { "User-Agent": "Mozilla/5.0 (compatible; bingbot/2.0)" } } })])))).status).toBe(200);
    expect((await call(envReq(envelope([errorEvent()]), { headers: { "user-agent": "facebookexternalhit/1.1" } }))).status).toBe(200);
    // a headless browser is not a crawler (B1 drives one)
    expect((await call(envReq(envelope([errorEvent()]), { headers: { "user-agent": "Mozilla/5.0 HeadlessChrome/130.0" } }))).status).toBe(200);
    await gate.flush();
    expect(mue.events()).toHaveLength(1);
    expect(dropCount("filtered")).toBe(5);
  });
});

describe("buckets and directives", () => {
  test("per-key bucket: 429 + Retry-After + X-Sentry-Rate-Limits (error:key:rate_limited); refills with time", async () => {
    const clock = { t: 1_000_000 };
    const { call, gate, mue, dropCount } = setup({ clock, config: { version: "b", projects: [project({ gate_limits: { key: 3, fingerprint: 100, analytics: 6000 } })] } });
    for (let i = 0; i < 3; i++) expect((await call(envReq(envelope([errorEvent()])))).status).toBe(200);
    const res = await call(envReq(envelope([errorEvent()])));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("20");
    expect(res.headers.get("x-sentry-rate-limits")).toBe("20:error:key:rate_limited");
    // client reports are never rate-limited
    const cr = await call(envReq(envelope([], {}, [{ type: "client_report", payload: { discarded_events: [{ reason: "ratelimit_backoff", category: "error", quantity: 1 }] } }])));
    expect(cr.status).toBe(200);
    clock.t += 20_000;
    expect((await call(envReq(envelope([errorEvent()])))).status).toBe(200);
    await gate.flush();
    expect(mue.events()).toHaveLength(4);
    expect(dropCount("rate_limited")).toBe(1);
    expect(dropCount("ratelimit_backoff", "client_report")).toBe(1);
  });

  test("per-fingerprint bucket: one group is limited, others still pass", async () => {
    const { call, gate, mue, dropCount } = setup({ config: { version: "f", projects: [project({ gate_limits: { key: 600, fingerprint: 2, analytics: 6000 } })] } });
    for (let i = 0; i < 2; i++) expect((await call(envReq(envelope([errorEvent()])))).status).toBe(200);
    const res = await call(envReq(envelope([errorEvent()])));
    expect(res.status).toBe(429);
    expect(res.headers.get("x-sentry-rate-limits")).toMatch(/^\d+:error:key:fingerprint_limited$/);
    const other = errorEvent({ exception: { values: [{ type: "OtherError", value: "different" }] } });
    expect((await call(envReq(envelope([other])))).status).toBe(200);
    await gate.flush();
    expect(mue.events()).toHaveLength(3);
    expect(dropCount("fingerprint_limited")).toBe(1);
  });

  test("store-cap and fingerprint-bucket drops are reported per group (hint) for the issue's count; at most MAX_HINT_ROWS rows, the rest in the plain row", async () => {
    const { call, gate, mue } = setup({ directives: (b) => ({ "1": { fingerprints: Object.fromEntries(b.events.map((e) => [e.fingerprint_hint, 60])) } }) });
    const group = (i: number) => errorEvent({ exception: { values: [{ type: `Loop${i}`, value: "boom" }] } });
    const n = MAX_HINT_ROWS + 5;
    for (let i = 0; i < n; i++) expect((await call(envReq(envelope([group(i)])))).status).toBe(200);
    await gate.flush();
    const hints = new Set(mue.events().map((e) => e.fingerprint_hint));
    expect(hints.size).toBe(n);
    for (let round = 0; round < 2; round++) for (let i = 0; i < n; i++) await call(envReq(envelope([group(i)])));
    await gate.flush();
    // Per report: at most MAX_HINT_ROWS rows with a hint; every drop is in some row.
    const perReport = mue.batches.map((b) => b.drops.filter((d) => d.reason === "directive" && d.hint !== undefined).length);
    expect(Math.max(...perReport)).toBe(MAX_HINT_ROWS);
    const rows = mue.drops().filter((d) => d.reason === "directive");
    expect(rows.some((d) => d.hint === undefined)).toBe(true);
    expect(rows.every((d) => d.hint === undefined || hints.has(d.hint))).toBe(true);
    expect(rows.reduce((x, d) => x + d.count, 0)).toBe(2 * n);
  });

  test("Mue's directives: retry_after → 429 and the header riding a 200; fingerprints → dropped quietly; analytics apart", async () => {
    const holder: { d: MueMockOptions["directives"] } = { d: {} };
    const { call, gate, mue, dropCount } = setup({ directives: (b) => (typeof holder.d === "function" ? holder.d(b) : holder.d ?? {}) });
    const ev = errorEvent();
    expect((await call(envReq(envelope([ev])))).status).toBe(200);
    await gate.flush();
    const hash = mue.events()[0]!.fingerprint_hint;
    holder.d = { "1": { fingerprints: { [hash]: 60 } } };
    expect((await call(envReq(envelope([errorEvent()])))).status).toBe(200); // carries the answer with the directive
    await gate.flush();
    expect((await call(envReq(envelope([errorEvent()])))).status).toBe(200);
    await gate.flush();
    expect(mue.events()).toHaveLength(2);
    expect(dropCount("directive")).toBe(1);

    holder.d = { "1": { retry_after: { error: 30 } } };
    expect((await call(envReq(envelope([errorEvent({ exception: { values: [{ type: "Fresh" }] } })])))).status).toBe(200);
    await gate.flush();
    const refused = await call(envReq(envelope([errorEvent({ exception: { values: [{ type: "Fresh2" }] } })])));
    expect(refused.status).toBe(429);
    expect(refused.headers.get("x-sentry-rate-limits")).toBe("30:error:key:directive");
    const reportOnly = await call(envReq(envelope([], {}, [{ type: "client_report", payload: { discarded_events: [] } }])));
    expect(reportOnly.status).toBe(200);
    expect(reportOnly.headers.get("x-sentry-rate-limits")).toBe("30:error:key:directive");
    // project 2 is not affected
    expect((await call(envReq(envelope([errorEvent()]), { num: 2, key: K2 }))).status).toBe(200);

    // A project-wide `retry_after.analytics` (P4 C3) refuses analytics only: errors keep flowing.
    const s = setup({ directives: { "1": { retry_after: { analytics: 30 } } } });
    expect((await s.call(envReq(envelope([errorEvent()])))).status).toBe(200);
    await s.gate.flush();
    for (let i = 0; i < 5; i++) expect((await s.call(envReq(envelope([errorEvent()])))).status).toBe(200);
    await s.gate.flush();
    expect(s.mue.events()).toHaveLength(6);
    expect(s.dropCount("directive")).toBe(0);
  });

  test("both grouping hashes ride every event (P3-3); a store-cap directive naming either drops it, reported with both", async () => {
    const holder: { d: Record<string, { fingerprints: Record<string, number> }> } = { d: {} };
    const { call, gate, mue, dropCount } = setup({ directives: () => holder.d });
    const ev = errorEvent({ exception: { values: [{ type: "TypeError", value: "x", stacktrace: { frames: [{ filename: "src/a.ts", function: "a", in_app: true }] } }] } });
    expect((await call(envReq(envelope([ev])))).status).toBe(200);
    await gate.flush();
    const ie = mue.events()[0]!;
    expect(ie.fingerprint_hint).toBe((await fingerprint(ie.event, 2)).hash);
    expect(ie.fingerprint_hint_v1).toBe((await fingerprint(ie.event, 1)).hash);
    // A v1 issue at its store cap: Mue names it by the v1 hash.
    holder.d = { "1": { fingerprints: { [ie.fingerprint_hint_v1!]: 60 } } };
    expect((await call(envReq(envelope([errorEvent()])))).status).toBe(200); // carries the answer with the directive
    await gate.flush();
    expect((await call(envReq(envelope([{ ...ev, event_id: "c".repeat(32) }])))).status).toBe(200);
    await gate.flush();
    expect(dropCount("directive")).toBe(1);
    expect(mue.drops().filter((d) => d.reason === "directive")).toEqual([{ project: 1, category: "error", reason: "directive", source: "gate", count: 1, hint: ie.fingerprint_hint, hint_v1: ie.fingerprint_hint_v1! }]);
  });

  test("P3-18: two unrelated TypeErrors in forEach callbacks of one bundle (Sentry SDK frames, no maps) keep their own fingerprint buckets", async () => {
    const { call, gate, mue, dropCount } = setup({ config: { version: "f", projects: [project({ gate_limits: { key: 600, fingerprint: 1, analytics: 6000 } })] } });
    const bundle = (colno: number) => ({ filename: "https://shop.example/assets/index-Ab3dE9xQ12.js", abs_path: "https://shop.example/assets/index-Ab3dE9xQ12.js", lineno: 1, colno, function: "?", in_app: true });
    const bug = (colno: number, value: string) => errorEvent({ exception: { values: [{ type: "TypeError", value, stacktrace: { frames: [bundle(999), { filename: "<anonymous>", function: "Array.forEach", in_app: true }, bundle(colno)] } }] } });
    expect((await call(envReq(envelope([bug(2345, "Cannot read properties of undefined (reading 'price')")])))).status).toBe(200);
    expect((await call(envReq(envelope([bug(8810, "items.map is not a function")])))).status).toBe(200);
    // The same bug again is its own group's second event: limited.
    expect((await call(envReq(envelope([bug(2345, "Cannot read properties of undefined (reading 'price')")])))).status).toBe(429);
    await gate.flush();
    const hints = mue.events().map((e) => e.fingerprint_hint);
    expect(new Set(hints).size).toBe(2);
    expect(dropCount("fingerprint_limited")).toBe(1);
  });

  test("P3-24: two unrelated minified TypeErrors awaited in `Promise.all` (real V8 stacks, @sentry/browser frames) keep their own fingerprint buckets", async () => {
    const { call, gate, mue, dropCount } = setup({ config: { version: "f", projects: [project({ gate_limits: { key: 600, fingerprint: 1, analytics: 6000 } })] } });
    // Node 24.19's stacks for a one-line bundle (the path replaced by its URL); the parser is the browser SDK's own.
    const F = "https://shop.example/assets/index-Ab3dE9xQ12.js";
    const bug = (value: string, fn: string, col: number, caller: string, callerCol: number) => {
      const frames = defaultStackParser(`TypeError: ${value}\n    at ${fn} (${F}:1:${col})\n    at async Promise.all (index 0)\n    at async ${caller} (${F}:1:${callerCol})`);
      return errorEvent({ exception: { values: [{ type: "TypeError", value, stacktrace: { frames } }] } });
    };
    const cart = bug("Cannot read properties of undefined (reading 'price')", "cartTotal", 55, "loadCart", 154);
    const profile = bug("u.tags.map is not a function", "renderProfile", 118, "loadProfile", 218);
    expect((await call(envReq(envelope([cart])))).status).toBe(200);
    expect((await call(envReq(envelope([profile])))).status).toBe(200);
    // The same bug again is its own group's second event: limited.
    expect((await call(envReq(envelope([{ ...cart, event_id: "d".repeat(32) }])))).status).toBe(429);
    await gate.flush();
    expect(new Set(mue.events().map((e) => e.fingerprint_hint)).size).toBe(2);
    expect(dropCount("fingerprint_limited")).toBe(1);
  });

  test("D3 per key: a key's own retry_after refuses only that key; the project's other key keeps landing", async () => {
    const config = baseConfig();
    config.projects[0]!.keys.push({ public_key: "5".repeat(32), allowed_origins: [], environment: null });
    const holder: { d: Record<string, unknown> } = { d: {} };
    const { call, gate, mue } = setup({ config, directives: () => holder.d as never });
    expect((await call(envReq(envelope([errorEvent()])))).status).toBe(200);
    await gate.flush();
    holder.d = { "1": { keys: { [K1]: { retry_after: { error: 30 } } } } };
    expect((await call(envReq(envelope([errorEvent()])))).status).toBe(200); // carries the answer with the directive
    await gate.flush();
    const leaked = await call(envReq(envelope([errorEvent()])));
    expect(leaked.status).toBe(429);
    expect(leaked.headers.get("x-sentry-rate-limits")).toBe("30:error:key:directive");
    const server = await call(envReq(envelope([errorEvent()]), { key: "5".repeat(32) }));
    expect(server.status).toBe(200);
    expect(server.headers.get("x-sentry-rate-limits")).toBeNull();
    await gate.flush();
    expect(mue.events().filter((e) => e.key === "5".repeat(32))).toHaveLength(1);
    expect(mue.events().filter((e) => e.key === K1)).toHaveLength(2);
  });

  test("drop reports reconcile: events sent = events forwarded to Mue + events the gate counted as dropped", async () => {
    const { call, gate, mue } = setup({ config: { version: "r", projects: [project({ gate_limits: { key: 30, fingerprint: 8, analytics: 6000 } })] } });
    let sent = 0;
    const shapes = ["A", "B", "C", "D", "E"];
    for (let i = 0; i < 60; i++) {
      const type = shapes[i % shapes.length]!;
      const ev = errorEvent({ exception: { values: [{ type, value: "v" }] } });
      const ua = i % 13 === 0 ? { "user-agent": "Googlebot/2.1" } : undefined;
      await call(envReq(envelope([ev]), ua ? { headers: ua } : {}));
      sent++;
    }
    await gate.flush();
    const counted = mue.drops().filter((d) => d.source === "gate" && d.category === "error").reduce((n, d) => n + d.count, 0);
    expect(mue.events().length).toBeGreaterThan(0);
    expect(counted).toBeGreaterThan(0);
    expect(mue.events().length + counted).toBe(sent);
  });
});

describe("forwarding to Mue", () => {
  test("Bun (no ctx): the SDK's answer never waits on Mue; flush() delivers", async () => {
    const { call, gate, mue } = setup({ delayMs: 300 });
    await call(envReq(envelope([errorEvent()]))); // config fetch (not delayed)
    await gate.flush();
    const t0 = performance.now();
    expect((await call(envReq(envelope([errorEvent()])))).status).toBe(200);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(mue.batches).toHaveLength(1);
    await gate.flush();
    expect(mue.events()).toHaveLength(2);
  });

  test("Worker (ctx.waitUntil): the post rides waitUntil, the answer does not wait", async () => {
    const { call, mue } = setup({ delayMs: 200 });
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) };
    const t0 = performance.now();
    expect((await call(envReq(envelope([errorEvent()])), ctx)).status).toBe(200);
    expect(performance.now() - t0).toBeLessThan(150);
    expect(mue.batches).toHaveLength(0);
    expect(waits.length).toBeGreaterThan(0);
    await Promise.all(waits);
    expect(mue.events()).toHaveLength(1);
  });

  test("batches hold at most 100 events; drops ride on the next post", async () => {
    const { call, gate, mue } = setup({ delayMs: 50, config: { version: "m", projects: [project({ gate_limits: { key: 1000, fingerprint: 1000, analytics: 6000 } })] } });
    const many = Array.from({ length: 150 }, () => errorEvent());
    await call(envReq(envelope(many.slice(0, 100))));
    await call(envReq(envelope(many.slice(100))));
    await call(reportReq([{ reason: "network_error", category: "error", quantity: 2 }]));
    await gate.flush();
    expect(mue.events()).toHaveLength(150);
    expect(Math.max(...mue.batches.map((b) => b.events.length))).toBeLessThanOrEqual(100);
    expect(mue.drops()).toContainEqual({ project: 1, category: "error", reason: "network_error", source: "client_report", count: 2 });
  });

  test("a network failure is retried once with the same webhook-id; twice failed → upstream_failed in the next report", async () => {
    const a = setup();
    await a.call(envReq(envelope([errorEvent()])));
    await a.gate.flush();
    a.mue.failIngest(1, "network");
    await a.call(envReq(envelope([errorEvent()])));
    await a.gate.flush();
    const posts = a.mue.requests.filter((r) => r.path === "/v1/telemetry/ingest");
    expect(posts.map((p) => p.status)).toEqual([200, 0, 200]);
    expect(posts[1]!.webhookId).toBe(posts[2]!.webhookId);
    expect(a.mue.events()).toHaveLength(2);

    const b = setup();
    await b.call(envReq(envelope([errorEvent()])));
    await b.gate.flush();
    b.mue.failIngest(2, "network");
    await b.call(envReq(envelope([errorEvent()], {}, [{ type: "client_report", payload: { discarded_events: [{ reason: "queue_overflow", category: "error", quantity: 1 }] } }])));
    await b.gate.flush();
    const p2 = b.mue.requests.filter((r) => r.path === "/v1/telemetry/ingest");
    // the flush's own report carries what failed
    expect(p2.map((p) => p.status)).toEqual([200, 0, 0, 200]);
    expect(p2[1]!.webhookId).toBe(p2[2]!.webhookId);
    expect(p2[3]!.webhookId).not.toBe(p2[2]!.webhookId);
    await b.call(envReq(envelope([errorEvent()])));
    await b.gate.flush();
    expect(b.dropCount("upstream_failed")).toBe(1);
    expect(b.dropCount("queue_overflow", "client_report")).toBe(1); // the failed batch's drops are not lost
    expect(b.mue.events()).toHaveLength(2);
  });

  test("a 5xx is retried once with the same webhook-id, never split: a failing Mue gets at most 2 posts a batch (G1)", async () => {
    // One 503, then Mue is back: the retry (same webhook-id) lands the whole batch.
    const x = setup();
    x.mue.failIngest(1);
    await x.call(envReq(envelope([errorEvent(), errorEvent()])));
    await x.gate.flush();
    const p1 = x.mue.requests.filter((r) => r.path === "/v1/telemetry/ingest");
    expect(p1.map((p) => p.status)).toEqual([503, 200]);
    expect(p1[0]!.webhookId).toBe(p1[1]!.webhookId);
    expect(x.mue.events()).toHaveLength(2);

    // Mue answers 503 to everything: 100 events in 4 batches make at most 8 posts, all counted upstream_failed.
    const y = setup();
    y.mue.failIngest(Infinity);
    for (let i = 0; i < 4; i++) await y.call(envReq(envelope(Array.from({ length: 25 }, () => errorEvent()))));
    await y.gate.flush();
    const posts = y.mue.requests.filter((r) => r.path === "/v1/telemetry/ingest");
    const byId = new Map<string | null, number>();
    for (const p of posts) byId.set(p.webhookId, (byId.get(p.webhookId) ?? 0) + 1);
    for (const tries of byId.values()) expect(tries).toBeLessThanOrEqual(2);
    // 4 event batches and at most 2 drop-only reports (the first failure's, the flush's); halving made ~197 posts here
    expect(byId.size).toBeLessThanOrEqual(6);
    // Mue back: the next report counts every event that failed.
    y.mue.failIngest(0);
    await y.gate.flush();
    expect(y.dropCount("upstream_failed")).toBe(100);
  });

  test("a 5xx's Retry-After is waited for before the one retry", async () => {
    const x = setup();
    x.mue.failIngest(1, "503", 1);
    await x.call(envReq(envelope([errorEvent()])));
    const t0 = performance.now();
    await x.gate.flush();
    expect(performance.now() - t0).toBeGreaterThanOrEqual(900);
    expect(x.mue.requests.filter((r) => r.path === "/v1/telemetry/ingest").map((p) => p.status)).toEqual([503, 200]);
    expect(x.mue.events()).toHaveLength(1);
  });

  test("Mue dedups a replayed batch (same webhook-id): same answer, recorded once", async () => {
    const { mue } = setup();
    const { signedHeaders } = await import("../src/telemetry/sign.ts");
    const body = JSON.stringify({ events: [], drops: [{ project: 1, category: "error", reason: "x", source: "gate", count: 1 }] });
    const h = { "mue-gate-id": GATE_ID, ...(await signedHeaders(SECRET, body, { id: "msg_replay" })) };
    const a1 = await (await mue.fetch(new Request(UPSTREAM + "/v1/telemetry/ingest", { method: "POST", headers: h, body }))).json();
    const a2 = await (await mue.fetch(new Request(UPSTREAM + "/v1/telemetry/ingest", { method: "POST", headers: h, body }))).json();
    expect(a2).toEqual({ ...a1, duplicate: true });
    expect(mue.batches).toHaveLength(1);
    expect((await mue.fetch(new Request(UPSTREAM + "/v1/telemetry/ingest", { method: "POST", body }))).status).toBe(401);
  });
});

describe("P1's arm B is cut (P4 C1)", () => {
  test("`/v1/e` answers 404 like any unknown path, counted `not_found` against no project", async () => {
    const { call, gate, mue, dropCount } = setup();
    const res = await call(new Request(`${GATE}/v1/e`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${K1}` }, body: JSON.stringify({ events: [{ message: "m" }] }) }));
    expect(res.status).toBe(404);
    await gate.flush();
    expect(mue.events()).toHaveLength(0);
    expect(dropCount("not_found")).toBe(1);
  });

  test("a key's fixed environment overrides the event's", async () => {
    const { call, gate, mue } = setup({ config: { version: "e", projects: [project({ keys: [{ public_key: K1, allowed_origins: [], environment: "preview" }] })] } });
    await call(envReq(envelope([errorEvent()])));
    await gate.flush();
    expect(mue.events()[0]!.event.environment).toBe("preview");
  });
});

describe("dual-forward (S2, B7)", () => {
  const leaks = (text: string) => CORPUS.secrets.filter((s) => text.includes(s.value)).map((s) => s.id);

  test("off when MUE_GATE_FORWARD is unset", async () => {
    const { call, gate, sink, forwarded } = setup();
    await call(envReq(envelope([CORPUS.event])));
    await gate.flush();
    expect(sink.requests).toHaveLength(0);
    expect(forwarded).toHaveLength(0);
  });

  test("on: the scrubbed envelope, byte for byte, to the upstream DSN with its key; zero seeded secrets", async () => {
    const { call, gate, sink, forwarded, mue } = setup({ forward: { web: SINK_DSN } });
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) };
    expect((await call(envReq(envelope([CORPUS.event])), ctx)).status).toBe(200);
    await Promise.all(waits);
    expect(sink.requests).toHaveLength(1);
    const r = sink.requests[0]!;
    expect(r.path).toBe("/api/4242/envelope/");
    expect(r.headers["x-sentry-auth"]).toContain("sentry_key=f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0");
    expect(r.headers["content-type"]).toBe("application/x-sentry-envelope");
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]!.dsn).toBe(SINK_DSN);
    expect(r.bytes).toEqual(forwarded[0]!.bytes);
    const text = dec.decode(r.bytes);
    expect(leaks(text)).toEqual([]);
    expect(text).not.toContain(K1);
    const env = parseEnvelope(r.bytes);
    expect(env.header["dsn"]).toBe(SINK_DSN);
    expect(env.items.map((i) => i.header.type)).toEqual(["event"]);
    const fwd = payloadJson(env.items[0]!.payload);
    expect(fwd).toEqual(JSON.parse(JSON.stringify(mue.events()[0]!.event)));
    expect(leaks(JSON.stringify(mue.events()))).toEqual([]);
    expect(fwd["release"]).toBe("corpus@1");

  });

  test("never for residency ca or forward: blocked (forward_blocked counted); upstream failures counted forward_failed", async () => {
    const cfg = baseConfig();
    cfg.projects.push(project({ num: 4, slug: "blocked", forward: "blocked", keys: [{ public_key: "4".repeat(32), allowed_origins: [], environment: null }] }));
    const { call, gate, sink, dropCount, mue } = setup({ config: cfg, forward: { web: SINK_DSN, "ca-app": SINK_DSN, blocked: SINK_DSN } });
    expect((await call(envReq(envelope([errorEvent()]), { num: 3, key: K3 }))).status).toBe(200);
    expect((await call(envReq(envelope([errorEvent()]), { num: 4, key: "4".repeat(32) }))).status).toBe(200);
    expect((await call(envReq(envelope([errorEvent()]), { num: 3, key: K3 }))).status).toBe(200);
    await gate.flush();
    expect(sink.requests).toHaveLength(0);
    expect(mue.events()).toHaveLength(3); // Mue still gets them
    expect(dropCount("forward_blocked")).toBe(3);

    sink.status = 500;
    await call(envReq(envelope([errorEvent()])));
    await new Promise((r) => setTimeout(r, 20));
    await gate.flush();
    expect(sink.requests).toHaveLength(1);
    expect(dropCount("forward_failed")).toBe(1);
  });

  test("a bad MUE_GATE_FORWARD stops the gate at start", () => {
    expect(() => setup({ forward: { web: "not a dsn" } })).toThrow(/not a DSN/);
    expect(() => setup({ extraEnv: { MUE_GATE_FORWARD: "{" } })).toThrow(/not JSON/);
  });
});

describe("scrubbing at the gate (D12)", () => {
  const leaks = (text: string) => CORPUS.secrets.filter((s) => text.includes(s.value)).map((s) => s.id);

  test("always on: no environment variable turns it off", async () => {
    for (const extraEnv of [{ MUE_GATE_SCRUB: "false" }, { MUE_GATE_SCRUB: "0" }, { SCRUB: "off", MUE_SCRUB: "false" }]) {
      const { call, gate, mue } = setup({ extraEnv });
      await call(envReq(envelope([CORPUS.event])));
      await gate.flush();
      expect(leaks(JSON.stringify(mue.events()))).toEqual([]);
    }
  });

  test("the test-only option scrub:false is what B8's client-only arm uses (it does let secrets through)", async () => {
    const { call, gate, mue } = setup({ scrub: false });
    await call(envReq(envelope([CORPUS.event])));
    await gate.flush();
    expect(leaks(JSON.stringify(mue.events())).length).toBeGreaterThan(30);
  });

  test("project scrub rules from the config are applied", async () => {
    const { call, gate, mue } = setup({ config: { version: "s", projects: [project({ scrub: { keys: ["tenant"], patterns: ["ACME-\\d+"] } })] } });
    await call(envReq(envelope([errorEvent({ message: "order ACME-1234", extra: { tenant: "t-9" } })])));
    await gate.flush();
    expect(mue.events()[0]!.event).toMatchObject({ message: "order [Filtered]", extra: { tenant: "[Filtered]" } });
  });
});

describe("official SDKs against the gate", () => {
  const hasBun = existsSync(join(APP, "node_modules/@sentry/bun/package.json"));
  test.skipIf(!hasBun)("@sentry/bun reports through the gate: an issue-ready event with release, environment and trace_id", async () => {
    const { gate, mue } = setup();
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => gate.fetch(r) });
    try {
      const dsn = `http://${K1}@127.0.0.1:${server.port}/1`;
      const script = `import * as Sentry from "@sentry/bun";
Sentry.init({ dsn: process.env.DSN, release: "sdk@3", environment: "qa", defaultIntegrations: false });
Sentry.captureException(new Error("boom from @sentry/bun for ada@example.com"));
await Sentry.flush(5000);`;
      const proc = Bun.spawn(["bun", "-e", script], { cwd: APP, env: { ...process.env, DSN: dsn }, stdout: "pipe", stderr: "pipe" });
      const code = await proc.exited;
      expect(code).toBe(0);
      await gate.flush();
      const evs = mue.events();
      expect(evs).toHaveLength(1);
      const e = evs[0]!.event;
      expect(e).toMatchObject({ release: "sdk@3", environment: "qa" });
      expect(e.exception?.values.at(-1)?.value).toBe("boom from @sentry/bun for [email]");
      expect(e.contexts?.trace?.trace_id).toMatch(/^[0-9a-f]{32}$/);
      expect(e.sdk?.name).toBe("sentry.javascript.bun");
    } finally {
      void server.stop(true);
    }
  }, 30_000);
  // TODO(@sentry/browser): B1 drives it in Chromium through Playwright (the benchmark), not here: it needs a DOM.
});

describe("the Bun entry (mue-gate)", () => {
  test("serves on MUE_GATE_PORT, refuses to start without its environment, and flushes to Mue on SIGTERM", async () => {
    const mue = mueIngestMock({ gateId: GATE_ID, secret: SECRET, config: baseConfig(), delayMs: 100 });
    const upstream = mue.serve();
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = probe.port!;
    void probe.stop(true);
    const main = join(APP, "src/gate/gate-main.ts");
    const bare = Bun.spawnSync(["bun", main], { env: { PATH: process.env["PATH"] ?? "" }, stderr: "pipe" });
    expect(bare.exitCode).toBe(2);
    expect(bare.stderr.toString()).toContain("MUE_GATE_UPSTREAM is required");
    const proc = Bun.spawn(["bun", main], { env: { PATH: process.env["PATH"] ?? "", MUE_GATE_UPSTREAM: upstream.url, MUE_GATE_ID: GATE_ID, MUE_GATE_SECRET: SECRET, MUE_GATE_PORT: String(port) }, stdout: "pipe", stderr: "pipe" });
    try {
      let res: Response | null = null;
      for (let i = 0; i < 100 && !res; i++) {
        try {
          res = await fetch(`http://127.0.0.1:${port}/api/1/envelope/`, { method: "POST", headers: auth(K1), body: envelope([errorEvent()]) as BodyInit });
        } catch {
          await Bun.sleep(50);
        }
      }
      expect(res?.status).toBe(200);
      proc.kill("SIGTERM");
      expect(await proc.exited).toBe(0);
      expect(mue.events()).toHaveLength(1);
    } finally {
      proc.kill();
      upstream.stop();
    }
  }, 20_000);
});

test("no response ever carried the gate's secret, the upstream URL or a forward DSN (every body and header above)", () => {
  expect(ALL_RESPONSES.length).toBeGreaterThan(100);
  const needles = [SECRET, SECRET.slice(6), UPSTREAM, "mue-private.internal", ":7777", SINK_DSN, "sink.example", "f0f0f0f0f0f0f0f0", GATE_ID];
  const hits = ALL_RESPONSES.flatMap((r) => needles.filter((n) => r.body.includes(n) || r.headers.some(([k, v]) => k.includes(n) || v.includes(n))));
  expect(hits).toEqual([]);
});

describe("bounded by design (council P1 round 1)", () => {
  /** A gate on the mock whose every ingest body size is recorded. */
  function sized(o: { config?: GateConfig; delayMs?: number; gate?: Partial<GateOptions>; sinkDelayMs?: number } = {}) {
    const mue = mueIngestMock({ gateId: GATE_ID, secret: SECRET, config: o.config ?? baseConfig(), ...(o.delayMs ? { delayMs: o.delayMs } : {}) });
    const sizes: number[] = [];
    const lines: string[] = [];
    let sinkCalls = 0;
    const fetch: Fetch = async (req) => {
      const u = new URL(req.url);
      if (u.host === "sink.example") {
        sinkCalls++;
        await new Promise((r) => setTimeout(r, o.sinkDelayMs ?? 0));
        return new Response("{}");
      }
      if (u.pathname === "/v1/telemetry/ingest") sizes.push((await req.clone().arrayBuffer()).byteLength);
      return mue.fetch(req);
    };
    const gate = createGate({ MUE_GATE_UPSTREAM: UPSTREAM, MUE_GATE_ID: GATE_ID, MUE_GATE_SECRET: SECRET, MUE_GATE_FORWARD: JSON.stringify({ web: SINK_DSN }) }, { fetch, warn: (l) => lines.push(l), ...o.gate });
    return { mue, gate, sizes, lines, sinkCalls: () => sinkCalls };
  }
  const hostileReport = (n: number, tag: string) => ({
    type: "client_report",
    payload: { timestamp: Date.now() / 1000, discarded_events: Array.from({ length: n }, (_, i) => ({ reason: `${tag}-reason-${i}-${"r".repeat(60)}`, category: `${tag}-cat-${i}-${"c".repeat(30)}`, quantity: 1 })) },
  });

  test("H1: a hostile client report never pushes an ingest body past MAX_BATCH_BYTES, and names no drop row", async () => {
    const { gate, mue, sizes } = sized();
    // 30 envelopes × 2000 client-named drops each, with ~1 MB of events queued alongside.
    for (let i = 0; i < 30; i++) {
      const big = errorEvent({ message: `m${i} ${"x".repeat(30_000)}` });
      expect((await gate.fetch(envReq(envelope([big], {}, [hostileReport(2000, `t${i}`)])))).status).toBe(200);
    }
    await gate.fetch(envReq(envelope([errorEvent()], {}, [hostileReport(2000, "last")])));
    await gate.flush();
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1024 * 1024);
    expect(mue.events()).toHaveLength(31);
    const drops = mue.drops().filter((d) => d.source === "client_report");
    // Every client-named row is `other`: one row, the full count kept.
    expect(new Set(drops.map((d) => `${d.category}/${d.reason}`))).toEqual(new Set(["other/other"]));
    expect(drops.reduce((n, d) => n + d.count, 0)).toBe(30 * 2000 + 2000);
    for (const b of mue.batches) expect(b.drops.length).toBeLessThanOrEqual(500);
  });

  test("H1: known categories and reasons keep their names; past 500 rows the rest fold into one overflow row", async () => {
    const { gate, mue } = sized();
    await gate.fetch(envReq(envelope([], {}, [{ type: "client_report", payload: { discarded_events: [{ reason: "ratelimit_backoff", category: "error", quantity: 3 }, { reason: "sample_rate", category: "transaction", quantity: 2 }] } }])));
    await gate.flush();
    expect(mue.drops().map((d) => [d.category, d.reason, d.count])).toEqual(expect.arrayContaining([["error", "ratelimit_backoff", 3], ["transaction", "sample_rate", 2]]));
    // 600 configured projects' worth of distinct known rows (one per project number) cannot exceed the cap.
    const projects = Array.from({ length: 600 }, (_, i) => project({ num: 100 + i, slug: `p${i}`, keys: [{ public_key: (100 + i).toString(16).padStart(32, "0"), allowed_origins: [], environment: null }] }));
    const big = sized({ config: { version: "v600", projects } });
    for (const p of projects) await big.gate.fetch(envReq(envelope([], {}, [{ type: "client_report", payload: { discarded_events: [{ reason: "send_error", category: "error", quantity: 1 }] } }]), { num: p.num, key: p.keys[0]!.public_key }));
    await big.gate.flush();
    const rows = big.mue.batches.map((b) => b.drops.length);
    expect(Math.max(...rows)).toBeLessThanOrEqual(500);
    expect(big.mue.drops().reduce((n, d) => n + d.count, 0)).toBe(600);
    const overflow = big.mue.drops().filter((d) => d.reason === "overflow");
    expect(overflow.length).toBeGreaterThan(0);
    expect(overflow.every((d) => d.project === 0 && d.category === "other")).toBe(true);
  });

  test("M6: users are hashed before scrubbing, under the project's salt: two email-only users are two, the same user is one", async () => {
    const { gate, mue } = sized();
    const send = async (user: Record<string, unknown>, ip?: string) => {
      await gate.fetch(envReq(envelope([errorEvent({ user })])), undefined, ip);
      await gate.flush(); // posts to Mue overlap: without this a later event may land first
    };
    await send({ email: "ada@example.com" });
    await send({ email: "bob@example.com" });
    await send({ email: "ada@example.com" });
    await send({ id: "cust-48213", username: "alice.smith", email: "[email]" });
    await send({ email: "[email]" }); // scrubbed by the client: nothing to count
    await send({ ip_address: "{{auto}}" }, "203.0.113.9");
    await send({ ip_address: "{{auto}}" }, "203.0.113.10");
    const hashes = mue.events().map((e) => e.user_hash);
    expect(hashes.slice(0, 3).every((h) => /^[0-9a-f]{64}$/.test(h!))).toBe(true);
    expect(hashes[0]).not.toBe(hashes[1]);
    expect(hashes[0]).toBe(hashes[2]);
    expect(hashes[3]).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes[4]).toBeUndefined();
    expect(hashes[5]).not.toBe(hashes[6]);
    // the event itself is scrubbed as before: the raw email never leaves the gate
    expect(JSON.stringify(mue.events())).not.toContain("ada@example.com");
    // nor the user's id or username: once hashed, they go
    expect(JSON.stringify(mue.events())).not.toMatch(/cust-48213|alice\.smith/);
    // another gate (another process, another isolate) hashes the same user alike: the salt is the project's
    const other = sized();
    await other.gate.fetch(envReq(envelope([errorEvent({ user: { email: "ada@example.com" } })])));
    await other.gate.flush();
    expect(other.mue.events()[0]!.user_hash).toBe(hashes[0]);
  });

  test("G8: a client-reported quantity is clamped at 1e6, so the real drops merged into its row survive", async () => {
    const { gate, mue } = sized();
    const huge = { reason: "queue_overflow", category: "error", quantity: 2e9 };
    await gate.fetch(envReq(envelope([], {}, [{ type: "client_report", payload: { discarded_events: [huge, { reason: "queue_overflow", category: "error", quantity: 3 }] } }])));
    await gate.fetch(reportReq([{ ...huge, reason: "network_error" }, { reason: "network_error", category: "error", quantity: 2 }]));
    await gate.flush();
    const count = (reason: string) => mue.drops().filter((d) => d.reason === reason && d.source === "client_report").reduce((n, d) => n + d.count, 0);
    expect(count("queue_overflow")).toBe(1_000_003);
    expect(count("network_error")).toBe(1_000_002);
  });

  test("G6: behind a loopback proxy {{auto}} users hash by their X-Forwarded-For hop; a [Filtered] id falls through to email", async () => {
    const { gate, mue } = sized();
    const viaProxy = async (xff: string) => {
      const req = envReq(envelope([errorEvent({ user: { ip_address: "{{auto}}" } })]), { headers: { "x-forwarded-for": xff } });
      await gate.fetch(req, undefined, connectionIp(req, "127.0.0.1"));
      await gate.flush(); // in the order sent
    };
    await viaProxy("198.51.100.1, 203.0.113.20");
    await viaProxy("198.51.100.1, 203.0.113.21");
    await viaProxy("203.0.113.20"); // the client's own leading entries never choose: same last hop, same user
    const send = async (user: Record<string, unknown>) => {
      await gate.fetch(envReq(envelope([errorEvent({ user })])));
      await gate.flush();
    };
    await send({ id: "[Filtered]", email: "ada@example.com" });
    await send({ id: "[Filtered]", email: "bob@example.com" });
    const h = mue.events().map((e) => e.user_hash);
    expect(h.every((x) => /^[0-9a-f]{64}$/.test(x!))).toBe(true);
    expect(h[0]).not.toBe(h[1]);
    expect(h[0]).toBe(h[2]);
    expect(h[3]).not.toBe(h[4]);
    // a public peer is the address itself, whatever the header says
    expect(connectionIp(new Request("http://g/", { headers: { "x-forwarded-for": "10.0.0.1" } }), "203.0.113.5")).toBe("203.0.113.5");
  });

  test("M8: the queue is capped by bytes, not by count: past it events are counted upstream_backlog", async () => {
    const { gate, mue } = sized({ delayMs: 50, gate: { maxQueueBytes: 200_000 } });
    // Words (P2-38: one whitespace-free run past twice the message limit is `[Filtered]` whole): 8 KB events.
    for (let i = 0; i < 40; i++) await gate.fetch(envReq(envelope([errorEvent({ message: "y ".repeat(10_000) })])));
    await gate.flush();
    const backlog = mue.drops().filter((d) => d.reason === "upstream_backlog").reduce((n, d) => n + d.count, 0);
    expect(backlog).toBeGreaterThan(0);
    expect(mue.events().length + backlog).toBe(40);
  });

  test("M8: a hung Mue times out and is counted; dual-forwards in flight are capped (forward_backlog)", async () => {
    const hung: Fetch = (req) => new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));
    const lines: string[] = [];
    const g = createGate({ MUE_GATE_UPSTREAM: UPSTREAM, MUE_GATE_ID: GATE_ID, MUE_GATE_SECRET: SECRET }, { fetch: hung, fetchTimeoutMs: 50, warn: (l) => lines.push(l) });
    // no config: 503 after the config fetch times out, and the operator gets one line
    expect((await g.fetch(envReq(envelope([errorEvent()])))).status).toBe(503);
    expect(lines).toEqual([expect.stringMatching(/^mue-gate: config fetch failed: TimeoutError/)]);

    const { gate, mue, sinkCalls } = sized({ sinkDelayMs: 100 });
    const ctx = { waits: [] as Promise<unknown>[], waitUntil(p: Promise<unknown>) { this.waits.push(p); } };
    await Promise.all(Array.from({ length: 20 }, () => gate.fetch(envReq(envelope([errorEvent()])), ctx)));
    await Promise.all(ctx.waits);
    await gate.fetch(envReq(envelope([errorEvent()])));
    await gate.flush();
    expect(sinkCalls()).toBeLessThanOrEqual(9);
    expect(mue.drops().filter((d) => d.reason === "forward_backlog").reduce((n, d) => n + d.count, 0) + sinkCalls()).toBe(21);
  });

  test("M9: a gate refused by Mue says so on stderr, once a minute, and sends its version", async () => {
    const clock = { t: 1_000_000 };
    const lines: string[] = [];
    const versions: (string | null)[] = [];
    const g = createGate({ MUE_GATE_UPSTREAM: UPSTREAM, MUE_GATE_ID: GATE_ID, MUE_GATE_SECRET: SECRET }, {
      now: () => clock.t, warn: (l) => lines.push(l),
      fetch: async (req) => {
        versions.push(req.headers.get("mue-gate-version"));
        return Response.json({ code: "unknown_gate" }, { status: 401 });
      },
    });
    for (let i = 0; i < 5; i++) {
      clock.t += 2_000;
      await g.fetch(envReq(envelope([errorEvent()])));
    }
    expect(lines).toEqual(["mue-gate: config fetch answered 401 unknown_gate"]);
    clock.t += 60_000;
    await g.fetch(envReq(envelope([errorEvent()])));
    expect(lines).toHaveLength(2);
    expect(versions.every((v) => v === GATE_VERSION)).toBe(true);
  });
});
