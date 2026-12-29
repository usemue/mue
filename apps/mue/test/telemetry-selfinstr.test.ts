// Mue's own telemetry (ADR 0018, D13), against an in-process fake gate recording what arrives: the server continues an
// incoming trace and reports an unhandled 500 in it; refusals, telemetry's own routes and the gate routes never report;
// `me` gives the web the public DSN only. The CLI sends the trace headers on its API calls, exports them to the
// processes it spawns and reports what it did not handle; with no DSN it sends and exports nothing.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { createSession } from "../src/server/auth.ts";
import { buildApp, type SelfTelemetry } from "../src/server/http.ts";
import { init } from "../src/sdk/telemetry.ts";
import { parseEnvelope, payloadJson } from "../src/telemetry/envelope.ts";
import type { TelemetryEvent } from "../src/telemetry/event.ts";
import { INGEST_PATH } from "../src/telemetry/protocol.ts";
import { parseBaggage, parseSentryTrace, parseTraceparent } from "../src/telemetry/trace.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { ingestRaw, newGate } from "./support/telemetry.ts";

const KEY = "0123456789abcdef0123456789abcdef";
const T = "4bf92f3577b34da6a3ce929d0e0e4736";
const S = "00f067aa0ba902b7";

/** A fake gate: the events of every envelope that reaches it. */
function fakeGate() {
  const events: TelemetryEvent[] = [];
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      requests++;
      for (const it of parseEnvelope(new Uint8Array(await req.arrayBuffer())).items) if (it.header["type"] === "event") events.push(payloadJson(it.payload) as unknown as TelemetryEvent);
      return Response.json({ id: "x" });
    },
  });
  return { events, get requests() { return requests; }, dsn: `http://${KEY}@127.0.0.1:${server.port}/3`, stop: () => server.stop(true) };
}

let env: TestEnv;
let sink: ReturnType<typeof fakeGate>;
let token: string;
let self: SelfTelemetry;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  sink = fakeGate();
  token = await createSession(env.ctx, env.actor("ada").memberId, "cli");
  self = { client: init({ dsn: sink.dsn, release: "dev+abc", environment: "test", autoCapture: false }), dsn: sink.dsn, release: "dev+abc", environment: "test" };
});
afterAll(() => {
  sink.stop();
  env.close();
});

/** The app with self-telemetry, and two routes that fail unhandled: an ordinary one and one under telemetry's prefix. */
function appWith(ctx = env.ctx, telemetry: SelfTelemetry | null = self) {
  const app = buildApp(ctx, telemetry ? { telemetry } : {});
  app.get("/v1/boom", () => {
    throw new Error("boom in a handler");
  });
  app.get("/v1/telemetry/boom", () => {
    throw new Error("boom in telemetry");
  });
  return app;
}
const get = (app: ReturnType<typeof appWith>, path: string, headers: Record<string, string> = {}) => app.fetch(new Request(`http://test${path}`, { headers: { authorization: `Bearer ${token}`, ...headers } }));

describe("server", () => {
  test("an unhandled 500 is reported in the incoming traceparent's trace, with release, environment and route", async () => {
    const before = sink.events.length;
    const res = await get(appWith(), "/v1/boom", { traceparent: `00-${T}-${S}-01`, "sentry-trace": `${"1".repeat(32)}-${"2".repeat(16)}-1` });
    expect(res.status).toBe(500);
    expect(await self.client.flush(3000)).toBe(true);
    const [e] = sink.events.slice(before);
    expect(sink.events.length - before).toBe(1);
    // traceparent wins over sentry-trace when both are valid.
    expect(e!.contexts?.trace).toMatchObject({ trace_id: T, parent_span_id: S });
    expect(e!.contexts!.trace!.span_id).toMatch(/^[0-9a-f]{16}$/);
    expect(e!).toMatchObject({ release: "dev+abc", environment: "test", tags: { route: "GET /v1/boom" } });
    expect(e!.exception!.values.at(-1)).toMatchObject({ type: "Error", value: "boom in a handler", mechanism: { handled: false } });
  });

  test("sentry-trace alone is continued too; no incoming trace starts one", async () => {
    const before = sink.events.length;
    const app = appWith();
    await get(app, "/v1/boom", { "sentry-trace": `${T}-${S}-1` });
    await get(app, "/v1/boom");
    await self.client.flush(3000);
    const [a, b] = sink.events.slice(before);
    expect(a!.contexts?.trace).toMatchObject({ trace_id: T, parent_span_id: S });
    expect(b!.contexts!.trace!.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(b!.contexts!.trace!.trace_id).not.toBe(T);
  });

  test("refusals, telemetry's own routes and the gate's routes never report (no feedback loop)", async () => {
    const before = sink.requests;
    const app = appWith();
    expect((await get(app, "/v1/threads/th_nope", { traceparent: `00-${T}-${S}-01` })).status).toBe(404);
    expect((await get(app, "/v1/telemetry/boom", { traceparent: `00-${T}-${S}-01` })).status).toBe(500);
    // Ingest failing inside (its pool is down): the gate route answers 500 itself and reports nothing.
    const down = Object.assign(() => {
      throw new Error("telemetry pool down");
    }, { json: (v: unknown) => v });
    const broken = appWith({ ...env.ctx, tsql: down as never });
    const gate = await newGate(env, env.actor("ada"));
    const res = await ingestRaw(broken, gate, JSON.stringify({ events: [], drops: [] }), { headers: { traceparent: `00-${T}-${S}-01` } });
    expect(res.status).toBe(500);
    expect(new URL(`http://x${INGEST_PATH}`).pathname).toStartWith("/v1/telemetry/");
    await self.client.flush(3000);
    expect(sink.requests).toBe(before);
  });

  test("me gives the web the public DSN, release and environment; without self-telemetry, nothing", async () => {
    const me = await (await get(appWith(), "/v1/me")).json();
    expect(me.telemetry).toEqual({ dsn: sink.dsn, release: "dev+abc", environment: "test" });
    expect(JSON.stringify(me)).not.toContain("whsec_");
    const off = await (await get(appWith(env.ctx, null), "/v1/me")).json();
    expect(off.telemetry).toBeUndefined();
    // Off: a 500 is answered and nothing is sent anywhere.
    const before = sink.requests;
    expect((await get(appWith(env.ctx, null), "/v1/boom", { traceparent: `00-${T}-${S}-01` })).status).toBe(500);
    expect(sink.requests).toBe(before);
  });
});

describe("CLI", () => {
  let api: ReturnType<typeof Bun.serve>;
  const seen: Headers[] = [];
  let dir: string;
  let bin: string;
  let dump: string;

  beforeAll(() => {
    const app = buildApp(env.ctx);
    api = Bun.serve({ port: 0, fetch: (req) => (seen.push(req.headers), app.fetch(req)) });
    dir = mkdtempSync(`${tmpdir()}/mue-selfinstr-`);
    // A `git` that records the trace environment it was given, then says "not a checkout".
    bin = `${dir}/bin`;
    dump = `${dir}/git-env`;
    Bun.spawnSync(["mkdir", "-p", bin]);
    writeFileSync(`${bin}/git`, `#!/bin/sh\nprintf 'TRACEPARENT=%s\\nSENTRY_TRACE=%s\\nSENTRY_BAGGAGE=%s\\n' "$TRACEPARENT" "$SENTRY_TRACE" "$SENTRY_BAGGAGE" > "${dump}"\nexit 128\n`);
    chmodSync(`${bin}/git`, 0o755);
  });
  afterAll(() => {
    api.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  async function mue(args: string[], extra: Record<string, string>, server = api.url.href) {
    const p = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli/main.ts`, ...args], {
      cwd: dir,
      env: { PATH: `${bin}:${process.env["PATH"]}`, HOME: dir, TMPDIR: tmpdir(), MUE_CONFIG_DIR: dir, MUE_SERVER: server, MUE_TOKEN: token, GIT_CEILING_DIRECTORIES: dirname(dir), ...extra },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, exit };
  }

  test("with a DSN: the parent's trace continued, sent on every API call and exported to the processes it spawns", async () => {
    seen.length = 0;
    const r = await mue(["whoami"], { MUE_TELEMETRY_DSN: sink.dsn, TRACEPARENT: `00-${T}-${S}-01`, MUE_ENV: "ci" });
    expect(r.exit).toBe(0);
    expect(seen).toHaveLength(1);
    const h = seen[0]!;
    const tp = parseTraceparent(h.get("traceparent"));
    expect(tp).toMatchObject({ traceId: T, sampled: true });
    expect(tp!.parentSpanId).not.toBe(S);
    expect(parseSentryTrace(h.get("sentry-trace"))).toMatchObject({ traceId: T, parentSpanId: tp!.parentSpanId });
    expect(parseBaggage(h.get("baggage"))).toMatchObject({ "sentry-trace_id": T, "sentry-public_key": KEY, "sentry-environment": "ci" });
    // A child (git, deciding ancestry) gets the same trace in its environment.
    const refused = await mue(["errors", "resolve", "ei_x", "--in", "abc1234"], { MUE_TELEMETRY_DSN: sink.dsn, TRACEPARENT: `00-${T}-${S}-01` });
    expect([refused.exit, refused.err.split(":")[0]]).toEqual([3, "no_checkout"]);
    const childEnv = Object.fromEntries(readFileSync(dump, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    expect(parseTraceparent(childEnv["TRACEPARENT"])?.traceId).toBe(T);
    expect(parseSentryTrace(childEnv["SENTRY_TRACE"])?.traceId).toBe(T);
    expect(parseBaggage(childEnv["SENTRY_BAGGAGE"])["sentry-trace_id"]).toBe(T);
  });

  test("what the CLI did not handle is reported in its trace and sent before it exits", async () => {
    const before = sink.events.length;
    // Nothing listens there: the call fails with a network error, not a refusal.
    const closed = Bun.serve({ port: 0, fetch: () => new Response() });
    const url = closed.url.href;
    closed.stop(true);
    const r = await mue(["whoami"], { MUE_TELEMETRY_DSN: sink.dsn, TRACEPARENT: `00-${T}-${S}-01` }, url);
    expect(r.exit).toBe(1);
    const mine = sink.events.slice(before);
    expect(mine).toHaveLength(1);
    expect(mine[0]!).toMatchObject({ release: "dev", environment: "production", contexts: { trace: { trace_id: T, parent_span_id: S } } });
    expect(mine[0]!.exception!.values.at(-1)!.mechanism).toMatchObject({ handled: false });
  });

  test("with no DSN: no trace headers, nothing exported, nothing sent", async () => {
    seen.length = 0;
    const before = sink.requests;
    expect((await mue(["whoami"], {})).exit).toBe(0);
    for (const k of ["traceparent", "sentry-trace", "baggage"]) expect(seen[0]!.get(k)).toBeNull();
    expect((await mue(["errors", "resolve", "ei_x", "--in", "abc1234"], {})).exit).toBe(3);
    expect(readFileSync(dump, "utf8")).toBe("TRACEPARENT=\nSENTRY_TRACE=\nSENTRY_BAGGAGE=\n");
    // Even a trace handed down is not continued: with no DSN the CLI is not instrumented at all.
    const closed = Bun.serve({ port: 0, fetch: () => new Response() });
    const url = closed.url.href;
    closed.stop(true);
    expect((await mue(["whoami"], { TRACEPARENT: `00-${T}-${S}-01` }, url)).exit).toBe(1);
    expect(sink.requests).toBe(before);
  });
});
