// The SDK (plan Step 6): @mue/telemetry (arm A, envelopes) against a fake gate recording what it sends; mueScrub in
// the official @sentry/bun; the Python port of the scrubber against the seeded-secret corpus (B8), compared with the
// TypeScript one.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseEnvelope, parseSentryAuth, payloadJson } from "../src/telemetry/envelope.ts";
import type { TelemetryEvent } from "../src/telemetry/event.ts";
import { clamp, normalizeEvent } from "../src/telemetry/normalize.ts";
import { FILTERED, scrubber } from "../src/telemetry/scrub.ts";
import { parseBaggage, parseSentryTrace, parseTraceparent } from "../src/telemetry/trace.ts";
import { exceptionValues, parseStack, QUEUE_MAX, retryAfter, type Client, type Options } from "../src/sdk/core.ts";
import { mueScrub } from "../src/sdk/mue-scrub.ts";
import { init as initA, parseRateLimits } from "../src/sdk/telemetry.ts";
import { pageUrl } from "../src/sdk/url.ts";
import corpus from "./fixtures/telemetry/scrub-corpus.json";

const FIX = join(import.meta.dir, "fixtures/telemetry");
const KEY = "0123456789abcdef0123456789abcdef";
const T = "4bf92f3577b34da6a3ce929d0e0e4736";
const S = "00f067aa0ba902b7";
const dec = new TextDecoder();

interface Seen {
  path: string;
  headers: Headers;
  body: Uint8Array;
}

/** A fake gate: records every request; `respond` decides the answer (200 by default), and may hold it. */
function fakeGate() {
  const seen: Seen[] = [];
  let respond: (s: Seen) => Response | Promise<Response> = () => Response.json({ id: "x" });
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const s = { path: new URL(req.url).pathname, headers: req.headers, body: new Uint8Array(await req.arrayBuffer()) };
      seen.push(s);
      return respond(s);
    },
  });
  return {
    seen,
    dsn: `http://${KEY}@127.0.0.1:${server.port}/7`,
    set respond(f: (s: Seen) => Response | Promise<Response>) {
      respond = f;
    },
    stop: () => server.stop(true),
  };
}

const gates: ReturnType<typeof fakeGate>[] = [];
const gate = () => {
  const g = fakeGate();
  gates.push(g);
  return g;
};
afterAll(() => {
  for (const g of gates) g.stop();
});

const init = (opts: Omit<Options, "release" | "environment"> & Partial<Options>): Client =>
  initA({ release: "web@1.2.3", environment: "staging", autoCapture: false, ...opts });

/** What one request carried: normalised events and drop counts. */
function decode(s: Seen): { events: TelemetryEvent[]; drops: { reason: string; category: string; quantity: number }[] } {
  const env = parseEnvelope(s.body);
  const events = env.items.filter((i) => i.header.type === "event").map((i) => normalizeEvent(payloadJson(i.payload)));
  const drops = env.items.filter((i) => i.header.type === "client_report").flatMap((i) => payloadJson(i.payload)["discarded_events"] as never[]);
  return { events, drops };
}
/** A child process talking to an in-process fake gate: async, so this event loop can answer it. */
async function child(args: string[], env: Record<string, string | undefined> = process.env) {
  const p = Bun.spawn(["bun", ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stderr] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  return { exitCode, stderr };
}
const allEvents = (seen: Seen[]) => seen.flatMap((s) => decode(s).events);
const dropTotals = (seen: Seen[]) => {
  const out: Record<string, number> = {};
  for (const d of seen.flatMap((s) => decode(s).drops)) out[d.reason] = (out[d.reason] ?? 0) + d.quantity;
  return out;
};

describe("wire format", () => {
  test("arm A: one envelope per event to /api/<num>/envelope/, X-Sentry-Auth, release + environment + trace", async () => {
    const g = gate();
    const c = init({ dsn: g.dsn });
    const id = c.captureException(new TypeError("boom"));
    expect(await c.flush(2000)).toBe(true);
    expect(g.seen).toHaveLength(1);
    const s = g.seen[0]!;
    expect(s.path).toBe("/api/7/envelope/");
    expect(s.headers.get("content-type")).toBe("application/x-sentry-envelope");
    expect(parseSentryAuth(s.headers.get("x-sentry-auth"))).toMatchObject({ sentry_key: KEY, sentry_version: "7" });
    const env = parseEnvelope(s.body);
    expect(env.header).toMatchObject({ event_id: id, dsn: g.dsn, sdk: { name: "mue.telemetry" } });
    expect(env.items.map((i) => i.header.type)).toEqual(["event"]);
    const ev = normalizeEvent(payloadJson(env.items[0]!.payload));
    expect(ev).toMatchObject({ event_id: id, release: "web@1.2.3", environment: "staging", level: "error", platform: "node" });
    expect(ev.contexts?.trace?.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect((env.header["trace"] as Record<string, unknown>)["trace_id"]).toBe(ev.contexts?.trace?.trace_id);
    const ex = ev.exception!.values.at(-1)!;
    expect(ex).toMatchObject({ type: "TypeError", value: "boom", mechanism: { type: "generic", handled: true } });
    // Innermost last: the last frame is this test, in app.
    expect(ex.stacktrace!.frames.at(-1)).toMatchObject({ filename: expect.stringContaining("telemetry-sdk.test.ts"), in_app: true });
  });

  test("messages, breadcrumbs (bounded), user, tags, causes; every event has release, environment, trace", async () => {
    const g = gate();
    const c = init({ dsn: g.dsn, maxBreadcrumbs: 3 });
    for (let i = 0; i < 5; i++) c.addBreadcrumb({ category: "ui.click", message: `click ${i}` });
    c.setUser({ id: "u1" });
    c.setTag("surface", "cli");
    c.captureMessage("hello", "warning");
    c.captureException(new Error("outer", { cause: new Error("inner") }), { tags: { step: "2" }, extra: { n: 1 }, fingerprint: ["{{ default }}", "x"] });
    c.captureException("a string");
    await c.flush(2000);
    const evs = allEvents(g.seen);
    expect(evs).toHaveLength(3);
    for (const e of evs) {
      expect(e.release).toBe("web@1.2.3");
      expect(e.environment).toBe("staging");
      expect(e.contexts?.trace?.trace_id).toMatch(/^[0-9a-f]{32}$/);
      expect(e.breadcrumbs?.values.map((b) => b.message)).toEqual(["click 2", "click 3", "click 4"]);
      expect(e.user).toEqual({ id: "u1" });
      expect(e.tags?.["surface"]).toBe("cli");
    }
    expect(evs[0]).toMatchObject({ message: "hello", level: "warning" });
    expect(evs[1]).toMatchObject({ tags: { surface: "cli", step: "2" }, extra: { n: 1 }, fingerprint: ["{{ default }}", "x"] });
    // The cause chain, primary last.
    expect(evs[1]!.exception!.values.map((v) => v.value)).toEqual(["inner", "outer"]);
    expect(evs[2]!.exception!.values[0]).toMatchObject({ type: "Error", value: "a string" });
  });

  test("a DSN under a path prefix keeps it", async () => {
    const g = gate();
    const dsn = g.dsn.replace(/\/7$/, "/gate/7");
    const c = init({ dsn });
    c.captureMessage("m");
    await c.flush(2000);
    expect(g.seen.map((s) => s.path)).toEqual(["/gate/api/7/envelope/"]);
  });
});

describe("scrubbing (D12, S3)", () => {
  const secretError = () => {
    const e = new Error("login for ada@example.com with AKIAIOSFODNN7EXAMPLE");
    return e;
  };
  test("scrubs before sending by default; scrub: false sends as is", async () => {
    const g = gate();
    const on = init({ dsn: g.dsn });
    on.addBreadcrumb({ message: "GET /cb?token=crumbsecret1", data: { password: "hunter2" } });
    on.setUser({ email: "ada@example.com", ip_address: "203.0.113.77" });
    on.captureException(secretError(), { extra: { api_key: "k-123" } });
    await on.flush(2000);
    const sent = dec.decode(g.seen[0]!.body);
    for (const leak of ["ada@example.com", "AKIAIOSFODNN7EXAMPLE", "crumbsecret1", "hunter2", "k-123", "203.0.113.77"]) expect(sent).not.toContain(leak);
    expect(sent).toContain(FILTERED);

    const off = init({ dsn: g.dsn, scrub: false });
    off.captureException(secretError(), { extra: { api_key: "k-123" } });
    await off.flush(2000);
    const raw = dec.decode(g.seen[1]!.body);
    for (const leak of ["ada@example.com", "AKIAIOSFODNN7EXAMPLE", "k-123"]) expect(raw).toContain(leak);
  });

  test("beforeSend runs before the scrubber and can drop", async () => {
    const g = gate();
    const seen: string[] = [];
    const c = init({
      dsn: g.dsn,
      beforeSend: (e) => {
        seen.push(e.exception?.values[0]?.value ?? "");
        return e.exception?.values[0]?.value === "drop me" ? null : { ...e, extra: { added: "bob@example.com" } };
      },
    });
    c.captureException(new Error("keep ada@example.com"));
    c.captureException(new Error("drop me"));
    await c.flush(2000);
    expect(seen).toEqual(["keep ada@example.com", "drop me"]);
    const evs = allEvents(g.seen);
    expect(evs).toHaveLength(1);
    expect(evs[0]!.extra).toEqual({ added: "[email]" });
    expect(dropTotals(g.seen)).toEqual({ before_send: 1 });
  });

  test("random hex IDs survive the scrubber (a digit run in one would look like a card); a bare query string's first parameter is scrubbed", () => {
    const luhnRun = "4012888888881881"; // Luhn-valid
    const e = normalizeEvent({ event_id: `${luhnRun}abcdefabcdefabcd`, contexts: { trace: { trace_id: `abcdefabcdefabcd${luhnRun}`, span_id: S, op: "x" } }, request: { query_string: "token=abc&x=1" } });
    const out = scrubber().event(e);
    expect(out.event_id).toBe(`${luhnRun}abcdefabcdefabcd`);
    expect(out.contexts?.trace).toEqual({ trace_id: `abcdefabcdefabcd${luhnRun}`, span_id: S, op: "x" });
    expect(out.request?.query_string).toBe(`token=${FILTERED}&x=1`);
    expect(scrubber().text(`id ${luhnRun}`)).toBe(`id ${FILTERED}`);
  });
});

describe("page URLs", () => {
  /** `f` with the page at `href`, as in a browser. */
  async function onPage(href: string, f: (page: { href: string }) => Promise<void>) {
    const g = globalThis as { location?: unknown };
    const had = Object.getOwnPropertyDescriptor(g, "location");
    const page = { href };
    Object.defineProperty(g, "location", { value: page, configurable: true, writable: true });
    try {
      await f(page);
    } finally {
      if (had) Object.defineProperty(g, "location", had);
      else delete g.location;
    }
  }

  test("sign-in secrets are taken out of the query and the hash; the rest of the URL is as it was", () => {
    const cases: [string, string][] = [
      ["https://app.example/cb?code=SECRET&state=s1", "https://app.example/cb?state=s1"],
      ["https://app.example/cb?state=s1&code=SECRET#top", "https://app.example/cb?state=s1#top"],
      ["https://app.example/login?t=SECRET", "https://app.example/login"],
      ["https://app.example/#id_token=SECRET&state=s1", "https://app.example/#state=s1"],
      ["https://app.example/#access_token=SECRET&token_type=bearer&expires_in=3600", "https://app.example/#expires_in=3600"],
      ["https://app.example/?a=1#/cb?code=SECRET&x=2", "https://app.example/?a=1#/cb?x=2"],
      ["https://app.example/?a=1#/cb?code=SECRET", "https://app.example/?a=1#/cb"],
      ["https://app.example/?CODE=SECRET&%63ode=SECRET&refresh_token=SECRET&a=1", "https://app.example/?a=1"],
      ["https://app.example/#/code=SECRET&state=s1", "https://app.example/#state=s1"],
      ["https://app.example/#/t=SECRET", "https://app.example/"],
      ["https://app.example/#!code=SECRET", "https://app.example/"],
      ["https://app.example/#!/id_token=SECRET", "https://app.example/"],
      ["https://app.example/?%2Fcode=SECRET&a=1", "https://app.example/?a=1"],
      ["https://app.example/#/t", "https://app.example/#/t"],
      ["https://app.example/#/code/abc?tab=t&page=2", "https://app.example/#/code/abc?tab=t&page=2"],
      ["https://app.example/#!/tab=code&country_code=CA", "https://app.example/#!/tab=code&country_code=CA"],
      ["https://app.example/#a#code=SECRET&t=SECRET", "https://app.example/#a#code=SECRET"],
      ["https://app.example/?country_code=CA&tab=t&%zz=1&q=code#t", "https://app.example/?country_code=CA&tab=t&%zz=1&q=code#t"],
      ["/srv/app/src/a.ts", "/srv/app/src/a.ts"],
    ];
    for (const [url, want] of cases) expect(pageUrl(url)).toBe(want);
  });

  test("an event, a feedback and an inline script's frames carry the page without its secrets, whether or not the client scrubs", async () => {
    await onPage("https://app.example/cb?code=SECRET1&plan=pro#id_token=SECRET2", async (page) => {
      for (const scrub of [true, false]) {
        const g = gate();
        const urls: unknown[] = [];
        const c = initA({ dsn: g.dsn, release: "r", environment: "e", autoCapture: false, scrub, beforeSend: (e) => (urls.push(e.request?.url), e) });
        const err = new Error("boom");
        err.stack = `Error: boom\n    at pay (${page.href}:12:3)`;
        c.captureException(err);
        c.captureFeedback({ message: "it broke" });
        c.captureFeedback({ message: "there too", url: "https://app.example/login?t=SECRET3" });
        await c.flush(2000);
        const clean = "https://app.example/cb?plan=pro";
        expect(urls).toEqual([clean]);
        const items = g.seen.flatMap((s) => parseEnvelope(s.body).items.map((i) => payloadJson(i.payload) as any));
        expect(items.map((i) => i.request.url)).toEqual([clean, clean, clean]);
        expect(items[0].exception.values[0].stacktrace.frames).toMatchObject([{ function: "pay", filename: clean, lineno: 12, colno: 3 }]);
        expect(items.slice(1).map((i) => i.contexts.feedback.url)).toEqual([clean, "https://app.example/login"]);
        expect(g.seen.map((s) => dec.decode(s.body)).join()).not.toContain("SECRET");
        // The page as it is at each event.
        page.href = "https://app.example/next";
        c.captureMessage("later");
        await c.flush(2000);
        expect(decode(g.seen.at(-1)!).events[0]!.request?.url).toBe("https://app.example/next");
        page.href = "https://app.example/cb?code=SECRET1&plan=pro#id_token=SECRET2";
      }
    });
  });

  test("a hostile page URL costs no more than reading it", () => {
    for (const part of ["code=x&", "%", "=&", "aB", "#", "?", "_"]) {
      const url = `https://app.example/?${part.repeat(Math.ceil(200_000 / part.length))}`;
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const from = process.cpuUsage();
        pageUrl(url);
        const used = process.cpuUsage(from);
        best = Math.min(best, (used.user + used.system) / 1000);
      }
      expect({ part, slow: best > 500 }).toEqual({ part, slow: false });
    }
  });
});

describe("reset on logout", () => {
  test("nothing sent later is tied to who was signed in; what was captured before still goes as theirs", async () => {
    const g = gate();
    const c = initA({ dsn: g.dsn, release: "r", environment: "e", autoCapture: false });
    c.setUser({ id: "ann" });
    c.setTag("org", "acme");
    c.addBreadcrumb({ message: "opened Ann's invoice" });
    c.captureMessage("hers", "error");
    c.reset();
    expect(c.lastEventId()).toBeUndefined();
    c.captureMessage("nobody's", "error");
    c.setUser({ id: "bob" });
    c.setTag("org", "globex");
    c.captureMessage("his", "error");
    await c.flush(2000);
    const [hers, nobodys, his] = allEvents(g.seen);
    expect(hers).toMatchObject({ message: "hers", user: { id: "ann" }, tags: { org: "acme" }, breadcrumbs: { values: [{ message: "opened Ann's invoice" }] } });
    expect([nobodys!.user, nobodys!.tags, nobodys!.breadcrumbs]).toEqual([undefined, undefined, undefined]);
    expect([his!.user, his!.tags, his!.breadcrumbs]).toEqual([{ id: "bob" }, { org: "globex" }, undefined]);
    expect(nobodys!.contexts?.trace?.trace_id).not.toBe(hers!.contexts?.trace?.trace_id);
    expect(his!.contexts?.trace?.trace_id).toBe(nobodys!.contexts?.trace?.trace_id);
  });
});

describe("back-pressure, sampling, drops and client reports", () => {
  test("arm A: X-Sentry-Rate-Limits per category on a 429, and on a 200; drops reported on the next envelope", async () => {
    const g = gate();
    const c = init({ dsn: g.dsn });
    // A transaction-only limit does not stop errors.
    g.respond = () => new Response("{}", { status: 200, headers: { "X-Sentry-Rate-Limits": "60:transaction:key:quota" } });
    c.captureMessage("one");
    await c.flush(2000);
    c.captureMessage("two");
    await c.flush(2000);
    expect(allEvents(g.seen)).toHaveLength(2);
    // An error limit riding on a 200 stops errors locally, without a request.
    g.respond = () => new Response("{}", { status: 200, headers: { "X-Sentry-Rate-Limits": "1:error;default:key:quota" } });
    c.captureMessage("three");
    await c.flush(2000);
    const before = g.seen.length;
    c.captureMessage("four (limited)");
    c.captureMessage("five (limited)");
    expect(g.seen.length).toBe(before);
    await Bun.sleep(1100);
    g.respond = () => Response.json({ id: "x" });
    c.captureMessage("six");
    await c.flush(2000);
    const last = decode(g.seen.at(-1)!);
    expect(last.events.map((e) => e.message)).toEqual(["six"]);
    expect(last.drops).toEqual([{ reason: "ratelimit_backoff", category: "error", quantity: 2 }]);
  });

  test("arm A: a 429 without the header limits everything for Retry-After; flush sends a lone client report", async () => {
    const g = gate();
    const c = init({ dsn: g.dsn });
    g.respond = () => new Response("", { status: 429, headers: { "Retry-After": "30" } });
    c.captureMessage("refused");
    await c.flush(2000);
    c.captureMessage("limited");
    await c.flush(2000);
    expect(g.seen).toHaveLength(2);
    const report = parseEnvelope(g.seen[1]!.body);
    expect(report.items.map((i) => i.header.type)).toEqual(["client_report"]);
    expect(payloadJson(report.items[0]!.payload)["discarded_events"]).toEqual([{ reason: "ratelimit_backoff", category: "error", quantity: 1 }]);
  });

  test("sampleRate drops are counted", async () => {
    const g = gate();
    const c = init({ dsn: g.dsn, sampleRate: 0 });
    for (let i = 0; i < 4; i++) c.captureMessage("m");
    await c.flush(2000);
    expect(allEvents(g.seen)).toHaveLength(0);
    expect(dropTotals(g.seen)).toEqual({ sample_rate: 4 });
  });

  test("the queue is bounded; overflow is counted and reported", async () => {
    const g = gate();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    g.respond = async () => {
      await held;
      return Response.json({ id: "x" });
    };
    const c = init({ dsn: g.dsn });
    const n = QUEUE_MAX + 10;
    for (let i = 0; i < n; i++) c.captureMessage(`m${i}`);
    await Bun.sleep(50);
    release();
    expect(await c.flush(5000)).toBe(true);
    // The first event is in flight before the rest queue up behind it.
    expect(allEvents(g.seen)).toHaveLength(QUEUE_MAX + 1);
    expect(dropTotals(g.seen)).toEqual({ queue_overflow: n - QUEUE_MAX - 1 });
  });

  test("a network failure is counted and its drop report is kept for the next send", async () => {
    const g = gate();
    let fail = 2;
    const c = init({
      dsn: g.dsn,
      sampleRate: 1,
      transport: (u, i) => (fail-- > 0 ? Promise.reject(new TypeError("connection refused")) : fetch(u, i)),
    });
    // Fails twice: the event's send, then flush's lone drop report (whose drops are kept, not lost).
    c.captureMessage("lost");
    expect(await c.flush(2000)).toBe(true);
    expect(g.seen).toHaveLength(0);
    c.captureMessage("arrives");
    await c.flush(2000);
    expect(allEvents(g.seen).map((e) => e.message)).toEqual(["arrives"]);
    expect(dropTotals(g.seen)).toEqual({ network_error: 1 });
  });

  test("flush times out on a gate that never answers", async () => {
    const g = gate();
    g.respond = () => new Promise<Response>(() => {});
    const c = init({ dsn: g.dsn });
    c.captureMessage("stuck");
    expect(await c.flush(100)).toBe(false);
  });

  test("rate-limit and Retry-After parsing", () => {
    expect(parseRateLimits("60:error;transaction:key:quota, 5::organization, bad, :error")).toEqual({ error: 60, transaction: 60, "": 5 });
    expect(retryAfter("12")).toBe(12);
    expect(retryAfter(null)).toBe(60);
    expect(retryAfter(new Date(Date.now() + 30_000).toUTCString())).toBeGreaterThan(25);
  });
});

describe("trace propagation (D13, B6)", () => {
  const W3C = `00-${T}-${S}-01`;
  afterEach(() => {
    delete process.env["TRACEPARENT"];
    delete process.env["SENTRY_TRACE"];
    delete process.env["SENTRY_BAGGAGE"];
  });

  const traceOfFirst = async (g: ReturnType<typeof gate>, c: Client) => {
    c.captureMessage("m");
    await c.flush(2000);
    return allEvents(g.seen).at(-1)!.contexts!.trace!;
  };

  test("continues from traceparent only, sentry-trace only, and prefers traceparent", async () => {
    const g = gate();
    const c = init({ dsn: g.dsn });
    const h1: Record<string, string> = { traceparent: W3C };
    expect(c.continueTrace((n) => h1[n])).toMatchObject({ traceId: T, parentSpanId: S, sampled: true });
    expect(await traceOfFirst(g, c)).toMatchObject({ trace_id: T, parent_span_id: S });
    const other = "a".repeat(32);
    const h2: Record<string, string> = { "sentry-trace": `${other}-${S}-0` };
    c.continueTrace((n) => h2[n]);
    expect(await traceOfFirst(g, c)).toMatchObject({ trace_id: other, parent_span_id: S });
    const h3: Record<string, string> = { traceparent: W3C, "sentry-trace": `${other}-${S}` };
    expect(c.continueTrace((n) => h3[n]).traceId).toBe(T);
    // Nothing valid: a fresh trace.
    const fresh = c.continueTrace(() => "garbage");
    expect(fresh.traceId).not.toBe(T);
    expect(fresh.parentSpanId).toBeUndefined();
  });

  test("outgoing headers carry all three; baggage is ours when we start, the head's when we continue", () => {
    const c = init({ dsn: `http://${KEY}@127.0.0.1:1/7` });
    const t = c.startTrace();
    const h = c.traceHeaders();
    expect(parseTraceparent(h["traceparent"])).toMatchObject({ traceId: t.traceId, parentSpanId: t.spanId });
    expect(parseSentryTrace(h["sentry-trace"])).toMatchObject({ traceId: t.traceId, parentSpanId: t.spanId });
    expect(parseBaggage(h["baggage"])).toEqual({ "sentry-trace_id": t.traceId, "sentry-public_key": KEY, "sentry-release": "web@1.2.3", "sentry-environment": "staging" });
    const incoming: Record<string, string> = { traceparent: W3C, baggage: `sentry-trace_id=${T},sentry-release=api%401,other=x` };
    const cont = c.continueTrace((n) => incoming[n]);
    const out = c.traceHeaders();
    expect(out["traceparent"]).toBe(`00-${T}-${cont.spanId}-01`);
    expect(parseBaggage(out["baggage"])).toEqual({ "sentry-trace_id": T, "sentry-release": "api@1" });
    expect(c.childEnv()).toEqual({ TRACEPARENT: out["traceparent"]!, SENTRY_TRACE: out["sentry-trace"]!, SENTRY_BAGGAGE: out["baggage"]! });
  });

  test("a hint's trace wins over the current one (a server with many requests in flight)", async () => {
    const g = gate();
    const c = init({ dsn: g.dsn });
    const reqTrace = c.continueTrace((n) => (n === "traceparent" ? W3C : null));
    c.startTrace();
    c.captureException(new Error("in request"), { trace: reqTrace });
    await c.flush(2000);
    expect(allEvents(g.seen)[0]!.contexts!.trace).toMatchObject({ trace_id: T, span_id: reqTrace.spanId, parent_span_id: S });
  });

  test("init continues TRACEPARENT / SENTRY_TRACE from the environment", async () => {
    const g = gate();
    process.env["SENTRY_TRACE"] = `${"b".repeat(32)}-${S}-1`;
    expect(await traceOfFirst(g, init({ dsn: g.dsn }))).toMatchObject({ trace_id: "b".repeat(32), parent_span_id: S });
    process.env["TRACEPARENT"] = W3C;
    expect(await traceOfFirst(g, init({ dsn: g.dsn }))).toMatchObject({ trace_id: T, parent_span_id: S });
  });

  test("a child process given childEnv() reports in the parent's trace", async () => {
    const g = gate();
    const parent = init({ dsn: g.dsn });
    const t = parent.startTrace();
    const r = await child([join(FIX, "sdk-child.ts"), g.dsn, "capture"], { ...process.env, ...parent.childEnv() });
    expect(r.exitCode).toBe(0);
    const ev = allEvents(g.seen)[0]!;
    expect(ev).toMatchObject({ release: "child@1", contexts: { trace: { trace_id: t.traceId, parent_span_id: t.spanId } } });
  });
});

describe("autoCapture", () => {
  test("an uncaught error in Bun is reported (unhandled, fatal) and the process still exits 1", async () => {
    const g = gate();
    const r = await child([join(FIX, "sdk-child.ts"), g.dsn, "throw"]);
    expect(r.exitCode).toBe(1);
    const ev = allEvents(g.seen)[0]!;
    expect(ev.level).toBe("fatal");
    expect(ev.exception!.values.at(-1)).toMatchObject({ type: "TypeError", value: "child crashed", mechanism: { handled: false } });
  });
});

describe("unserialisable values", () => {
  test("clamp: a cycle, not a shared reference, is [Circular]; toJSON applies; a throwing getter is a placeholder", () => {
    const shared = { k: 1 };
    const bad = Object.defineProperty({}, "x", { enumerable: true, get: () => { throw new Error("no"); } });
    expect(clamp({ a: shared, b: [shared], d: new Date(0), bad, s: Symbol("s"), f: () => 1, n: 2n })).toEqual({ a: { k: 1 }, b: [{ k: 1 }], d: "1970-01-01T00:00:00.000Z", bad: "[unserialisable]", n: "2n" });
  });

  test("a BigInt or a cycle in extra, tags or the user is replaced by a placeholder; every event is kept", async () => {
    const g = gate();
    const r = await child([join(FIX, "sdk-child.ts"), g.dsn, "unserialisable"]);
    expect({ exitCode: r.exitCode, stderr: r.stderr }).toEqual({ exitCode: 0, stderr: "" });
    const evs = allEvents(g.seen);
    expect(evs.map((e) => e.exception!.values.at(-1)!.value)).toEqual(["bigint", "circular", "tags", "stored", "plain"]);
    expect(evs[0]!.extra).toEqual({ n: "10n" });
    expect(evs[1]!.extra).toEqual({ cycle: { self: "[Circular]" } });
    expect(evs[3]!.tags).toMatchObject({ n: "10n" });
    expect(evs[3]!.user).toMatchObject({ id: "u1" });
    expect(evs[4]!.tags).toEqual({ n: "plain" });
    expect(dropTotals(g.seen)["internal_sdk_error"]).toBeUndefined();
  });

  test.each(["crumb-bigint", "crumb-cycle"] as const)("%s does not poison later events: 5 arrive with a placeholder", async (mode) => {
    const g = gate();
    const r = await child([join(FIX, "sdk-child.ts"), g.dsn, mode]);
    expect({ exitCode: r.exitCode, stderr: r.stderr }).toEqual({ exitCode: 0, stderr: "" });
    const evs = allEvents(g.seen);
    expect(evs.map((e) => e.exception!.values.at(-1)!.value)).toEqual([0, 1, 2, 3, 4].map((i) => `plain ${i}`));
    const want = mode === "crumb-bigint" ? { n: "10n" } : { req: { url: "/x", self: "[Circular]" } };
    for (const e of evs) expect(e.breadcrumbs?.values.map((b) => b.data)).toEqual([want]);
    expect(dropTotals(g.seen)["internal_sdk_error"]).toBeUndefined();
  });
});

describe("stack parsing", () => {
  test("V8 / Bun", () => {
    const stack = `TypeError: x is undefined\n    at inner (/app/src/a.ts:3:9)\n    at async Object.<anonymous> (/app/node_modules/lib/index.js:10:2)\n    at /app/src/main.ts:20:5\n    at processTicksAndRejections (node:internal/process/task_queues:95:5)\n    at native`;
    expect(parseStack(stack)).toEqual([
      { filename: "native", in_app: false },
      { function: "processTicksAndRejections", filename: "node:internal/process/task_queues", lineno: 95, colno: 5, in_app: false },
      { filename: "/app/src/main.ts", lineno: 20, colno: 5, in_app: true },
      { function: "Object.<anonymous>", filename: "/app/node_modules/lib/index.js", lineno: 10, colno: 2, in_app: false },
      { function: "inner", filename: "/app/src/a.ts", lineno: 3, colno: 9, in_app: true },
    ]);
  });

  test("SpiderMonkey and JavaScriptCore", () => {
    const gecko = `inner@https://app.example.com/static/js/main.3f9a2c1b.js:1:2345\nouter/<@https://app.example.com/static/js/main.3f9a2c1b.js:1:999\n@https://app.example.com/static/js/main.3f9a2c1b.js:2:1`;
    expect(parseStack(gecko).map((f) => [f.function, f.lineno, f.colno, f.in_app])).toEqual([[undefined, 2, 1, true], ["outer/<", 1, 999, true], ["inner", 1, 2345, true]]);
    const jsc = `inner@http://localhost:5173/src/a.ts:3:9\nglobal code@http://localhost:5173/src/main.ts:20:5\n[native code]`;
    expect(parseStack(jsc).map((f) => f.function)).toEqual(["global code", "inner"]);
  });

  test("non-errors and cause loops", () => {
    expect(exceptionValues({ code: 1 }, true, "generic")).toEqual([{ type: "Error", value: '{"code":1}', mechanism: { type: "generic", handled: true } }]);
    const a = new Error("a");
    a.cause = a;
    expect(exceptionValues(a, false, "onerror")).toHaveLength(5);
  });
});

describe("seeded-secret corpus (B8): TypeScript scrubber, mueScrub, the Python port", () => {
  const seeds = corpus.secrets.map((s) => s.value);
  const leaks = (text: string) => corpus.secrets.filter((s) => text.includes(s.value)).map((s) => s.id);

  test("the corpus: 40 distinct secrets in 12 places, all present in the event", () => {
    expect(new Set(seeds).size).toBe(40);
    expect(new Set(corpus.secrets.map((s) => s.place))).toEqual(new Set(corpus.places));
    expect(corpus.places).toHaveLength(12);
    expect(leaks(JSON.stringify(corpus.event))).toHaveLength(40);
  });

  test("the TypeScript scrubber and mueScrub leave none", () => {
    expect(leaks(JSON.stringify(scrubber().event(corpus.event as unknown as TelemetryEvent)))).toEqual([]);
    const hooks = mueScrub();
    const meta = { capturedSpanScope: new Map([["k", "kept by reference"]]) };
    const out = hooks.beforeSend({ ...structuredClone(corpus.event), sdkProcessingMetadata: meta });
    expect(out.sdkProcessingMetadata).toBe(meta);
    expect(leaks(JSON.stringify(out))).toEqual([]);
    expect(hooks.beforeBreadcrumb({ category: "fetch", data: { url: "https://x/y?token=abc123" } })).toEqual({ category: "fetch", data: { url: `https://x/y?token=${FILTERED}` } });
  });

  test("the Python port leaves none and agrees with the TypeScript scrubber", () => {
    const script = join(FIX, "test_mue_scrub.py");
    const cmd = Bun.which("uv") ? ["uv", "run", "--no-project", "python", script] : ["python3", script];
    const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
    expect(r.stderr.toString()).not.toContain("FAIL");
    expect(r.exitCode).toBe(0);
    const py = JSON.parse(r.stdout.toString()) as { event: unknown; texts: Record<string, string> };
    expect(leaks(JSON.stringify(py.event))).toEqual([]);
    expect(py.event).toEqual(JSON.parse(JSON.stringify(scrubber().event(corpus.event as unknown as TelemetryEvent))));
    const s = scrubber();
    for (const [input, out] of Object.entries(py.texts)) expect([input, s.text(input)]).toEqual([input, out]);
  }, 60_000);

  test("mueScrub in the official @sentry/bun: nothing seeded reaches the gate (and without it, secrets do)", async () => {
    const run = async (mode: "scrub" | "none") => {
      const g = gate();
      const r = await child([join(FIX, "sentry-bun-driver.ts"), g.dsn, mode]);
      expect([r.exitCode, r.stderr]).toEqual([0, ""]);
      const sent = g.seen.map((s) => dec.decode(s.body)).join("\n");
      expect(sent).toContain(corpus.event.event_id);
      return leaks(sent);
    };
    expect(await run("scrub")).toEqual([]);
    expect((await run("none")).length).toBeGreaterThan(20);
  }, 60_000);
});
