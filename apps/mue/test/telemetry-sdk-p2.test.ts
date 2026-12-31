// The SDK side of telemetry P2 Steps 5 and 6: `@mue/telemetry`'s analytics and flags on the PostHog wire (capture v1,
// `/flags?v=2`), S6
// headless feedback (`captureFeedback`, `lastEventId`, `onErrorCaptured`, no DOM), and the backend `metrics()` helper
// (`/v1/m`), against a fake transport recording what they send, read back with the gate's own parsers; capture v1's
// back-pressure against the real gate in process (P4-1).
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import ts from "typescript";
import { createGate } from "../src/gate/gate.ts";
import { draftFromPosthog } from "../src/telemetry/analytics.ts";
import { parseEnvelope, payloadJson } from "../src/telemetry/envelope.ts";
import { contactHash, feedbackFromItem } from "../src/telemetry/feedback.ts";
import { parseMetricsBatch } from "../src/telemetry/metrics.ts";
import { CAPTURE_V1_PATH, parseCaptureV1 } from "../src/telemetry/posthog.ts";
import { EMAIL, FILTERED } from "../src/telemetry/scrub.ts";
import { analytics, init, metrics, routeTemplate, type AnalyticsOptions, type KeyValueStorage, type MetricsTimers, type Timeouts } from "../src/sdk/telemetry.ts";
import type { GateProject } from "../src/telemetry/protocol.ts";
import { newSecret } from "../src/telemetry/sign.ts";
import { mueIngestMock } from "./mue-ingest-mock.ts";

const KEY = "0123456789abcdef0123456789abcdef";
const DSN = `https://${KEY}@gate.example.com/7`;
const GH = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const dec = new TextDecoder();
const GATE_UPSTREAM = "http://mue-private.internal:7777";
const GATE_ID = "tg_01sdkp2gate";
const GATE_SECRET = newSecret();
/** The DSN's project (7) as the gate's config names it; `analytics`: the key's bucket, per minute. */
const gateProject = (analytics: number): GateProject => ({
  num: 7, slug: "web", user_salt: "5a17".repeat(16), keys: [{ public_key: KEY, allowed_origins: [], environment: null }], allowed_origins: [],
  gate_limits: { key: 600, fingerprint: 100, analytics }, scrub: { keys: [], patterns: [] }, residency: "any", forward: "allowed", flags: [],
});

interface Req {
  url: string;
  path: string;
  headers: Headers;
  text: string;
  bytes: Uint8Array;
}

/** A transport that records every request; `respond` decides the answer (200 `{}` by default). */
function fake() {
  const seen: Req[] = [];
  let respond: (r: Req) => Response | Promise<Response> = () => Response.json({});
  const transport = async (url: string, init: RequestInit): Promise<Response> => {
    const body = init.body;
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body as Uint8Array);
    const r = { url, path: new URL(url).pathname, headers: new Headers(init.headers), text: dec.decode(bytes), bytes };
    seen.push(r);
    return respond(r);
  };
  return {
    seen,
    transport,
    set respond(f: (r: Req) => Response | Promise<Response>) {
      respond = f;
    },
    at: (path: string) => seen.filter((r) => r.path === path),
  };
}

const mk = (f: ReturnType<typeof fake>, o: Partial<AnalyticsOptions> = {}) =>
  analytics({ dsn: DSN, release: "web@2.0.0", environment: "staging", transport: f.transport, flushInterval: 60_000, ...o });

/** One capture v1 event as the SDK sends it. */
type V1Event = { event: string; uuid: string; distinct_id: string; timestamp: string; session_id: string; properties: Record<string, unknown> };
const batches = (f: ReturnType<typeof fake>) => f.at(CAPTURE_V1_PATH).map((r) => JSON.parse(r.text) as { created_at: string; batch: V1Event[] });
const events = (f: ReturnType<typeof fake>): V1Event[] => batches(f).flatMap((b) => b.batch);
/** An event's own properties: without the `$lib`, `$release`, `$environment` and `$feature/<key>` the SDK adds. */
const own = (e: V1Event) => Object.fromEntries(Object.entries(e.properties).filter(([k]) => !["$lib", "$release", "$environment"].includes(k) && !k.startsWith("$feature/")));
/** An event's flags as the gate reads them. */
const flagsOf = (e: V1Event) => Object.fromEntries(Object.entries(e.properties).filter(([k]) => k.startsWith("$feature/")).map(([k, v]) => [k.slice(9), v]));

/** `now` and `timers` for a client whose time moves only in `advance`, however long the machine takes in between. */
function manualClock() {
  let t = 1_765_000_000_000;
  let n = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  const timers: Timeouts = {
    setTimeout(fn, ms) {
      due.set(++n, { at: t + ms, fn });
      return n;
    },
    clearTimeout: (h) => void due.delete(h as number),
  };
  return {
    now: () => t,
    timers,
    /** `ms` later: what is under way settles first, and after each timer due by then, run at its own time. */
    async advance(ms: number) {
      const end = t + ms;
      for (;;) {
        // The fake transport answers from memory, so one turn of the event loop settles it.
        await new Promise((r) => setImmediate(r));
        const [next] = [...due].filter(([, d]) => d.at <= end).sort(([, a], [, b]) => a.at - b.at);
        if (!next) break;
        due.delete(next[0]);
        t = next[1].at;
        next[1].fn();
      }
      t = end;
    },
  };
}

/** A store like `localStorage`. */
function memoryStorage(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe("analytics: capture v1 (POST /i/v1/analytics/events)", () => {
  test("shape: Bearer key, {created_at, batch}; each event has id, uuid, ISO time, session, $lib; the gate reads release/env on every one", async () => {
    const f = fake();
    const a = mk(f);
    a.track("signup", { plan: "pro" });
    a.track("page_view");
    expect(await a.flush()).toBe(true);
    const [req] = f.at(CAPTURE_V1_PATH);
    expect(req!.url).toBe("https://gate.example.com/i/v1/analytics/events");
    expect(req!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(req!.headers.get("content-type")).toBe("application/json");
    const body = JSON.parse(req!.text);
    expect(Object.keys(body).sort()).toEqual(["batch", "created_at"]);
    expect(new Date(body.created_at).toISOString()).toBe(body.created_at);
    const evs = body.batch as V1Event[];
    expect(evs.map((e) => e.event)).toEqual(["signup", "page_view"]);
    // The gate's own parser takes the body as any capture v1 SDK's.
    const parsed = await parseCaptureV1(req!.bytes, null, req!.headers.get("authorization"), new URL(req!.url));
    expect([parsed.token, parsed.invalid, parsed.events.length]).toEqual([KEY, 0, 2]);
    for (const [i, e] of evs.entries()) {
      expect(e.distinct_id).toBe(a.distinctId());
      expect(e.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(new Date(e.timestamp).toISOString()).toBe(e.timestamp);
      expect(e.session_id).toBe(evs[0]!.session_id);
      expect(e.properties["$lib"]).toBe("mue-telemetry");
      expect(flagsOf(e)).toEqual({});
      const { draft, trimmed } = draftFromPosthog(parsed.events[i]!);
      expect(trimmed).toBe(0);
      expect([draft.release, draft.environment, draft.session_id]).toEqual(["web@2.0.0", "staging", e.session_id]);
    }
    expect(own(evs[0]!)).toEqual({ plan: "pro" });
    expect(own(evs[1]!)).toEqual({});
    // A prefixed DSN keeps its path; the anonymous id is random per client.
    const g = fake();
    const b = analytics({ dsn: `https://${KEY}@gate.example.com/telemetry/7`, release: "r", environment: "e", transport: g.transport });
    b.track("x");
    await b.flush();
    expect(g.seen[0]!.url).toBe("https://gate.example.com/telemetry/i/v1/analytics/events");
    expect(b.distinctId()).not.toBe(a.distinctId());
  });

  test("props are scrubbed client-side by default (S3), and sent as given with scrub: false", async () => {
    const props = { password: "hunter2", note: `mail ann@example.com, key ${GH}`, nested: { api_key: "k-123", ok: 1 } };
    const on = fake();
    const a = mk(on);
    a.track("settings_saved", props);
    await a.flush();
    const p = events(on)[0]!.properties;
    expect(p["password"]).toBe(FILTERED);
    expect(p["note"]).toBe(`mail ${EMAIL}, key ${FILTERED}`);
    expect(p["nested"]).toEqual({ api_key: FILTERED, ok: 1 });
    expect(on.seen[0]!.text).not.toContain("hunter2");
    expect(on.seen[0]!.text).not.toContain(GH);
    expect(props.password).toBe("hunter2");

    const off = fake();
    const b = mk(off, { scrub: false });
    b.track("settings_saved", props);
    await b.flush();
    expect(own(events(off)[0]!)).toEqual(props);
  });

  test("batching: a full batch goes at once, the rest on the timer or flush()", async () => {
    const f = fake();
    const a = mk(f, { flushAt: 3, flushInterval: 30 });
    for (let i = 0; i < 7; i++) a.track(`e${i}`);
    await Bun.sleep(5);
    // Two full batches went without a flush; one event waits for the timer.
    expect(batches(f).map((b) => b.batch.length)).toEqual([3, 3]);
    await Bun.sleep(60);
    expect(batches(f).map((b) => b.batch.length)).toEqual([3, 3, 1]);
    expect(events(f).map((e) => e.event)).toEqual(["e0", "e1", "e2", "e3", "e4", "e5", "e6"]);
    a.track("last");
    expect(await a.flush()).toBe(true);
    expect(batches(f).length).toBe(4);
  });

  test("429 + Retry-After backs analytics off: nothing more is sent until it ends", async () => {
    const f = fake();
    f.respond = () => new Response("slow down", { status: 429, headers: { "retry-after": "60" } });
    const a = mk(f, { flushAt: 2 });
    a.track("a");
    a.track("b");
    await a.flush();
    expect(f.at(CAPTURE_V1_PATH).length).toBe(1);
    f.respond = () => Response.json({});
    for (let i = 0; i < 5; i++) a.track(`later${i}`);
    await a.flush();
    expect(f.at(CAPTURE_V1_PATH).length).toBe(1);
  });

  /** The events a client says it threw away while backing off, one number per report. */
  const reported = (f: ReturnType<typeof fake>) => f.at("/api/7/envelope/").map((r) => {
    const report = parseEnvelope(r.bytes).items[0]!;
    expect(report.header.type).toBe("client_report");
    const [d, ...rest] = payloadJson(report.payload)["discarded_events"] as { reason: string; category: string; quantity: number }[];
    expect([d!.reason, d!.category, rest]).toEqual(["ratelimit_backoff", "analytics", []]);
    return d!.quantity;
  });
  type Answer = (r: { path: string; text: string }) => Response;
  /** `/flags` answered with flags f (on) and g (`b`), anything else by `answer`. */
  const withFlags = (answer: Answer): Answer => (r) => (r.path === "/flags" ? Response.json(v2({ f: true, g: "b" })) : answer(r));
  const limitedBy = (s: string) => () => new Response("{}", { status: 429, headers: { "retry-after": s } });

  test("P4-17: what a back-off throws away (queued before it or tracked in it) is reported once, and that flush() is false", async () => {
    const f = fake();
    // As the gate: it limits the events, never the report.
    f.respond = (r) => (r.path === CAPTURE_V1_PATH ? limitedBy("60")() : Response.json({}));
    const a = mk(f, { flushAt: 2 });
    // The first two are the 429's, the gate's to count; the third waits in the queue when the back-off starts.
    for (const e of ["a", "b", "waiting"]) a.track(e);
    await Bun.sleep(5);
    for (let i = 0; i < 4; i++) a.track(`in${i}`);
    expect(await a.flush()).toBe(false);
    expect(reported(f)).toEqual([5]);
    // Nothing thrown away since: true, and no second report.
    expect(await a.flush()).toBe(true);
    expect(reported(f)).toEqual([5]);
    a.track("more");
    expect(await Promise.all([a.flush(), a.flush()])).toEqual([false, false]);
    expect(reported(f)).toEqual([5, 1]);
    expect(events(f).map((e) => e.event)).toEqual(["a", "b"]);
  });

  test("P4-17: without a flush, the timer reports it once the back-off ends, asking nothing before; a report that failed goes with the next event", async () => {
    const f = fake();
    const { now, timers, advance } = manualClock();
    f.respond = limitedBy("0.1");
    // An interval of 0 must not spin while it waits.
    const a = mk(f, { flushAt: 1, flushInterval: 0, now, timers });
    a.track("first");
    await advance(5);
    a.track("in");
    f.respond = () => {
      throw new TypeError("fetch failed");
    };
    await advance(50);
    expect(reported(f)).toEqual([]);
    await advance(100);
    expect(reported(f)).toEqual([1]);
    f.respond = () => Response.json({});
    a.track("next");
    expect(await a.flush()).toBe(false);
    expect(reported(f)).toEqual([1, 1]);
    expect(await a.flush()).toBe(true);
    expect(reported(f)).toEqual([1, 1]);
  });

  test("a report the gate answers with an error is kept, and a later flush() sends it", async () => {
    for (const status of [503, 429]) {
      const f = fake();
      const { now, timers, advance } = manualClock();
      f.respond = limitedBy("0.05");
      const a = mk(f, { flushAt: 1, now, timers });
      a.track("first");
      await advance(5);
      a.track("thrown");
      f.respond = () => new Response("", { status });
      expect(await a.flush()).toBe(false);
      const failed = reported(f).length;
      expect(failed).toBeGreaterThan(0);
      f.respond = () => Response.json({});
      await a.flush();
      await a.flush();
      expect([status, reported(f).slice(failed)]).toEqual([status, [1]]);
    }
  });

  test("P4-13: a flag exposure and an $identify tracked (or waiting) in a back-off are kept, and sent when it ends", async () => {
    const f = fake();
    const { now, timers, advance } = manualClock();
    f.respond = withFlags(limitedBy("0.15"));
    const a = mk(f, { flushAt: 1, flushInterval: 20, now, timers });
    a.track("first");
    await advance(5);
    f.respond = withFlags(() => Response.json({}));
    a.identify("ann");
    expect([await a.flag("f"), await a.flag("g"), await a.flag("f")]).toEqual([true, "b", true]);
    a.track("thrown");
    // Kept, not sent: this flush is false, and holds nothing back for the next.
    expect(await a.flush()).toBe(false);
    expect(events(f).map((e) => e.event)).toEqual(["first"]);
    await advance(200);
    expect(events(f).map((e) => [e.event, e.distinct_id, e.properties["$feature_flag"]])).toEqual([
      ["first", events(f)[0]!.distinct_id, undefined], ["$identify", "ann", undefined], ["$feature_flag_called", "ann", "f"], ["$feature_flag_called", "ann", "g"],
    ]);
    expect(events(f)[1]!.properties["$anon_distinct_id"]).toBe(events(f)[0]!.distinct_id);
    expect(await a.flush()).toBe(true);
    // Sent once: reading them again tracks nothing.
    await a.flag("f");
    a.identify("ann");
    await a.flush();
    expect(events(f).length).toBe(4);
  });

  test("P4-13: an exposure or $identify the gate refused, a failed request lost or a full queue left out is tracked anew by the next call, never sent again itself", async () => {
    const drop: Answer = (r) => Response.json({ results: Object.fromEntries((JSON.parse(r.text).batch as V1Event[]).map((e) => [e.uuid, { result: "drop" }])) });
    const answers: Record<string, Answer> = {
      drop, "429": limitedBy("0.01"), "503": () => new Response("", { status: 503 }),
      network: () => {
        throw new TypeError("fetch failed");
      },
    };
    for (const [name, answer] of Object.entries(answers)) {
      const f = fake();
      f.respond = withFlags(answer);
      const a = mk(f);
      a.identify("ann");
      await a.flag("f");
      await a.flush();
      await Bun.sleep(20);
      f.respond = withFlags(() => Response.json({}));
      a.identify("ann");
      await a.flag("f");
      expect([name, await a.flush()]).toEqual([name, true]);
      const evs = events(f);
      expect([name, evs.map((e) => e.event)]).toEqual([name, ["$identify", "$feature_flag_called", "$identify", "$feature_flag_called"]]);
      expect(new Set(evs.map((e) => e.uuid)).size).toBe(4);
    }
    const g = fake();
    g.respond = withFlags(() => Response.json({}));
    const b = mk(g, { maxQueueEvents: 1 });
    b.track("full");
    await b.flag("f");
    await b.flush();
    await b.flag("f");
    await b.flush();
    expect(events(g).map((e) => e.event)).toEqual(["full", "$feature_flag_called"]);
  });

  test("the real gate's capture v1 past the key's analytics bucket: drop + quota_limited + Retry-After, and @mue/telemetry sends nothing until it ends; a dropped event is never sent again", async () => {
    // P4-1: the gate in process (`createGate`) against the fake Mue, the key's bucket 60 a minute on the gate's own
    // (frozen) clock: 61 events in one batch → 60 ok, 1 drop, `Retry-After: 1`.
    const clock = { t: 5_000_000 };
    const mue = mueIngestMock({ gateId: GATE_ID, secret: GATE_SECRET, config: { version: "sdk", projects: [gateProject(60)] } });
    const gate = createGate({ MUE_GATE_UPSTREAM: GATE_UPSTREAM, MUE_GATE_ID: GATE_ID, MUE_GATE_SECRET: GATE_SECRET }, { fetch: (req) => mue.fetch(req), now: () => clock.t, warn: () => {} });
    const answers: { status: number; retryAfter: string | null; body: any }[] = [];
    const transport = async (url: string, init: RequestInit) => {
      const res = await gate.fetch(new Request(url, init));
      if (new URL(url).pathname === CAPTURE_V1_PATH) answers.push({ status: res.status, retryAfter: res.headers.get("retry-after"), body: await res.clone().json() });
      return res;
    };
    const a = analytics({ dsn: DSN, release: "web@2.0.0", environment: "staging", transport, flushAt: 100, flushInterval: 60_000 });
    for (let i = 0; i < 61; i++) a.track(`e${i}`);
    await a.flush();
    expect(answers).toHaveLength(1);
    const first = answers[0]!;
    expect([first.status, first.retryAfter, first.body.quota_limited]).toEqual([200, "1", ["events"]]);
    expect(Object.values(first.body.results as Record<string, { result: string }>).filter((r) => r.result === "drop")).toHaveLength(1);
    // Inside the window: nothing is sent, whatever is tracked.
    for (let i = 0; i < 5; i++) a.track(`inside${i}`);
    expect(await a.flush()).toBe(false);
    expect(answers).toHaveLength(1);
    // Past it (the SDK's clock is real; the gate's bucket refills one token a second): the next event goes, and is taken.
    await Bun.sleep(1_050);
    clock.t += 1_000;
    a.track("after");
    await a.flush();
    expect(answers).toHaveLength(2);
    expect([answers[1]!.status, answers[1]!.retryAfter, answers[1]!.body.quota_limited]).toEqual([200, null, undefined]);
    expect(Object.values(answers[1]!.body.results)).toEqual([{ result: "ok" }]);
    await gate.flush();
    expect(mue.analytics().map((x) => x.event.event)).toEqual([...Array.from({ length: 60 }, (_, i) => `e${i}`), "after"]);
    // Every event is accounted for: 61 stored, 1 refused by the gate, 5 thrown away by the SDK and reported (P4-17).
    const drops = mue.drops().map((d) => [d.category, d.reason, d.source, d.count]);
    expect(drops.sort()).toEqual([["analytics", "rate_limited", "gate", 1], ["analytics", "ratelimit_backoff", "client_report", 5]]);
  });

  test("a per-category X-Sentry-Rate-Limits: `analytics` (or all) backs off, another category does not", async () => {
    for (const [header, stops] of [["30:analytics:key:rate_limited", true], ["30::key", true], ["30:error;feedback:key", false]] as const) {
      const f = fake();
      f.respond = () => new Response("{}", { headers: { "x-sentry-rate-limits": header } });
      const a = mk(f);
      a.track("first");
      await a.flush();
      f.respond = () => Response.json({});
      a.track("second");
      await a.flush();
      expect(f.at(CAPTURE_V1_PATH).length).toBe(stops ? 1 : 2);
    }
  });

  test("the queue is bounded by count and by bytes: past either, new events are dropped", async () => {
    const f = fake();
    const a = mk(f, { flushAt: 100, maxQueueEvents: 3 });
    for (let i = 0; i < 6; i++) a.track(`e${i}`);
    await a.flush();
    expect(events(f).map((e) => e.event)).toEqual(["e0", "e1", "e2"]);

    const g = fake();
    const b = mk(g, { flushAt: 100, maxQueueBytes: 2000 });
    for (let i = 0; i < 10; i++) b.track("big", { blob: "x".repeat(600) });
    await b.flush();
    // ~800 bytes each: two fit in 2000.
    expect(events(g).length).toBe(2);
  });

  test("a network failure loses that batch, never throws, and the next one goes", async () => {
    const f = fake();
    let fail = true;
    f.respond = () => {
      if (fail) throw new TypeError("fetch failed");
      return Response.json({});
    };
    const a = mk(f);
    a.track("lost");
    expect(await a.flush()).toBe(true);
    fail = false;
    a.track("kept");
    await a.flush();
    expect(f.at(CAPTURE_V1_PATH).map((r) => JSON.parse(r.text).batch[0].event)).toEqual(["lost", "kept"]);
  });
});

describe("identify", () => {
  test("identify sends $identify with the anonymous id, and later events carry the new id; storage keeps both", async () => {
    const f = fake();
    const store = memoryStorage();
    const a = mk(f, { storage: store });
    const anon = a.distinctId();
    a.track("before");
    a.identify("user-42", { plan: "pro" });
    a.identify("user-42");
    a.track("after");
    await a.flush();
    const evs = events(f);
    expect(evs.map((e) => [e.event, e.distinct_id])).toEqual([["before", anon], ["$identify", "user-42"], ["after", "user-42"]]);
    expect(own(evs[1]!)).toEqual({ $anon_distinct_id: anon, $set: { plan: "pro" } });
    // A new client with the same store is the same person.
    const b = mk(fake(), { storage: store });
    expect(b.distinctId()).toBe("user-42");
    expect(store.data.get("mue_anon_id")).toBe(anon);
    // An anonymous id with a digit run the scrubber's card rule takes (about one UUID in 450) is still sent whole.
    const g = fake();
    const card = "24165280-6597-4774-89df-99a48cd61999";
    const d = mk(g, { storage: { getItem: (k) => (k === "mue_anon_id" ? card : null), setItem: () => undefined } });
    d.identify("user-42", { note: card });
    await d.flush();
    expect(own(events(g)[0]!)).toEqual({ $anon_distinct_id: card, $set: { note: `${FILTERED}df-99a48cd61999` } });
    // No store: a random anonymous id, kept for the client's lifetime.
    const c = mk(fake());
    expect(c.distinctId()).toBe(c.distinctId());
  });
});

describe("identify after a lost one", () => {
  const sets = (f: ReturnType<typeof fake>) => events(f).filter((e) => e.event === "$identify").map((e) => [e.distinct_id, e.properties["$set"]]);
  const lose = async (f: ReturnType<typeof fake>, a: ReturnType<typeof mk>) => {
    f.respond = () => new Response("{}", { status: 429, headers: { "retry-after": "0.01" } });
    await a.flush();
    await Bun.sleep(20);
    f.respond = () => Response.json({});
  };

  test("the next identify of that id sets what the lost one carried, the newest value winning; once it arrived, nothing more", async () => {
    const f = fake();
    const a = mk(f);
    a.identify("ann", { plan: "pro", seats: 1 });
    await lose(f, a);
    a.identify("ann");
    await a.flush();
    a.identify("ann");
    a.identify("ann", { seats: 2 });
    await lose(f, a);
    a.identify("ann", { team: "x" });
    await a.flush();
    expect(sets(f)).toEqual([["ann", { plan: "pro", seats: 1 }], ["ann", { plan: "pro", seats: 1 }], ["ann", { seats: 2 }], ["ann", { plan: "pro", seats: 2, team: "x" }]]);
  });

  test("never another id's properties, in `$set` or in the flags request", async () => {
    const f = fake();
    const a = mk(f);
    a.identify("ann", { plan: "pro" });
    await lose(f, a);
    a.identify("bob");
    await lose(f, a);
    a.identify("bob");
    await a.flags();
    await a.flush();
    expect(sets(f)).toEqual([["ann", { plan: "pro" }], ["bob", undefined], ["bob", undefined]]);
    expect(JSON.parse(f.at("/flags")[0]!.text)).toEqual({ token: KEY, distinct_id: "bob" });
  });
});

/** A `/flags?v=2` answer (`flagsV2Response`'s shape) for flag values. */
const v2 = (flags: Record<string, boolean | string>) => ({
  flags: Object.fromEntries(Object.entries(flags).map(([key, v]) => [key, { key, enabled: v !== false, variant: typeof v === "string" ? v : null, reason: { code: "condition_match" }, metadata: { version: 1 } }])),
  errorsWhileComputingFlags: false, requestId: "r",
});

describe("flags: POST /flags?v=2", () => {
  function flagGate(answer: () => Record<string, boolean | string>) {
    const f = fake();
    f.respond = (r) => (r.path === "/flags" ? Response.json(v2(answer())) : Response.json({}));
    return f;
  }

  test("flags() asks with the distinct id (and person properties after identify); the answer is cached and requests dedup", async () => {
    const f = flagGate(() => ({ beta: true, theme: "dark" }));
    const a = mk(f);
    const [x, y, z] = await Promise.all([a.flags(), a.flag("beta"), a.flag("theme")]);
    expect(x).toEqual({ beta: true, theme: "dark" });
    expect([y, z]).toEqual([true, "dark"]);
    expect(await a.flags()).toEqual({ beta: true, theme: "dark" });
    expect(f.at("/flags").length).toBe(1);
    const req = f.at("/flags")[0]!;
    expect(req.url).toBe("https://gate.example.com/flags?v=2");
    expect(JSON.parse(req.text)).toEqual({ token: KEY, distinct_id: a.distinctId() });
    expect(await a.flag("missing")).toBe(false);
    // A new id is a new answer.
    a.identify("u1", { plan: "pro" });
    await a.flags();
    expect(f.at("/flags").length).toBe(2);
    expect(JSON.parse(f.at("/flags")[1]!.text)).toEqual({ token: KEY, distinct_id: "u1", person_properties: { plan: "pro" } });
  });

  test("the cache lasts flagsTtl", async () => {
    const f = flagGate(() => ({ beta: true }));
    const a = mk(f, { flagsTtl: 20 });
    await a.flag("beta");
    await a.flag("beta");
    expect(f.at("/flags").length).toBe(1);
    await Bun.sleep(30);
    await a.flag("beta");
    expect(f.at("/flags").length).toBe(2);
  });

  test("flag() tracks one $feature_flag_called per key per value per session; later events carry the flags", async () => {
    let theme = "dark";
    const f = flagGate(() => ({ beta: true, theme }));
    const a = mk(f, { flagsTtl: 0 });
    await a.flag("beta");
    await a.flag("beta");
    await a.flag("theme");
    theme = "light";
    await a.flag("theme");
    await a.flag("theme");
    await a.flag("missing");
    a.track("clicked");
    await a.flush();
    const evs = events(f);
    const exposures = evs.filter((e) => e.event === "$feature_flag_called").map(own);
    expect(exposures).toEqual([
      { $feature_flag: "beta", $feature_flag_response: true },
      { $feature_flag: "theme", $feature_flag_response: "dark" },
      { $feature_flag: "theme", $feature_flag_response: "light" },
      { $feature_flag: "missing", $feature_flag_response: false },
    ]);
    expect(evs.at(-1)!.event).toBe("clicked");
    expect(flagsOf(evs.at(-1)!)).toEqual({ beta: true, theme: "light" });
    // The gate reads them as the event's flags.
    expect(draftFromPosthog(evs.at(-1)!).draft.flags).toEqual({ beta: true, theme: "light" });
  });

  test("a failed fetch answers the last cached answer, else false; it never throws and tracks no exposure without an answer", async () => {
    const f = fake();
    let mode: "down" | "up" | "500" | "unconfigured" = "down";
    f.respond = (r) => {
      if (r.path !== "/flags") return Response.json({});
      if (mode === "down") throw new TypeError("fetch failed");
      if (mode === "500") return new Response("oops", { status: 500 });
      if (mode === "unconfigured") return Response.json({ flags: {}, errorsWhileComputingFlags: true });
      return Response.json(v2({ beta: "v2" }));
    };
    const a = mk(f, { flagsTtl: 0 });
    expect(await a.flag("beta")).toBe(false);
    expect(await a.flags()).toEqual({});
    mode = "up";
    expect(await a.flag("beta")).toBe("v2");
    mode = "500";
    expect(await a.flag("beta")).toBe("v2");
    mode = "unconfigured";
    expect(await a.flag("beta")).toBe("v2");
    mode = "down";
    expect(await a.flags()).toEqual({ beta: "v2" });
    await a.flush();
    expect(events(f).filter((e) => e.event === "$feature_flag_called").length).toBe(1);
  });
});

describe("reset on logout", () => {
  test("a new anonymous id and session, in the store too, with none of the last person's properties or flags; what was tracked before stays theirs", async () => {
    const f = fake();
    f.respond = (r) => (r.path === "/flags" ? Response.json(v2({ beta: JSON.parse(r.text).distinct_id === "ann" })) : Response.json({}));
    const store = memoryStorage();
    const a = mk(f, { storage: store });
    const first = a.distinctId();
    a.identify("ann", { plan: "pro" });
    expect(await a.flag("beta")).toBe(true);
    a.track("hers");
    a.reset();
    const anon = a.distinctId();
    expect([first, "ann"]).not.toContain(anon);
    a.track("nobody's");
    expect(await a.flag("beta")).toBe(false);
    a.identify("bob");
    await a.flags();
    await a.flush();

    const evs = events(f);
    expect(evs.map((e) => [e.event, e.distinct_id])).toEqual([
      ["$identify", "ann"], ["$feature_flag_called", "ann"], ["hers", "ann"], ["nobody's", anon], ["$feature_flag_called", anon], ["$identify", "bob"],
    ]);
    const by = (event: string) => evs.find((e) => e.event === event)!;
    expect(by("hers").session_id).toBe(evs[0]!.session_id);
    expect(by("nobody's").session_id).not.toBe(by("hers").session_id);
    expect(flagsOf(by("nobody's"))).toEqual({});
    // Bob is linked to the anonymous id made at the logout, not to the one Ann was linked to.
    expect(own(evs.at(-1)!)).toEqual({ $anon_distinct_id: anon });
    expect(f.at("/flags").map((r) => JSON.parse(r.text))).toEqual([
      { token: KEY, distinct_id: "ann", person_properties: { plan: "pro" } }, { token: KEY, distinct_id: anon }, { token: KEY, distinct_id: "bob" },
    ]);
  });

  test("a page loaded after it is nobody's: the store holds the new anonymous id and no identified one", () => {
    const store = memoryStorage();
    const a = mk(fake(), { storage: store });
    a.identify("ann");
    a.reset();
    expect([...store.data.values()].join()).not.toContain("ann");
    expect(mk(fake(), { storage: store }).distinctId()).toBe(a.distinctId());
  });

  test("a flag asked before it and answered after it is not tracked for whoever comes next", async () => {
    const f = fake();
    let answer = (_: Response) => {};
    f.respond = (r) => (r.path === "/flags" ? new Promise<Response>((ok) => (answer = ok)) : Response.json({}));
    const a = mk(f);
    a.identify("ann");
    const asked = a.flag("beta");
    a.reset();
    answer(Response.json(v2({ beta: true })));
    expect(await asked).toBe(true);
    a.track("later");
    await a.flush();
    expect(events(f).map((e) => e.event)).toEqual(["$identify", "later"]);
    expect(flagsOf(events(f)[1]!)).toEqual({});
  });
});

describe("S6 headless feedback (errors SDK)", () => {
  const errors = (f: ReturnType<typeof fake>, scrub = true) =>
    init({ dsn: DSN, release: "web@2.0.0", environment: "staging", transport: f.transport, autoCapture: false, scrub });

  /** Every item of every envelope sent. */
  const items = (f: ReturnType<typeof fake>) => f.seen.filter((r) => r.path.endsWith("/envelope/")).flatMap((r) => parseEnvelope(r.bytes).items);

  test("captureFeedback sends a `feedback` envelope item the gate reads, linked to the error's event id", async () => {
    const f = fake();
    const c = errors(f);
    const errId = c.captureException(new Error("checkout failed"));
    expect(c.lastEventId()).toBe(errId);
    const fbId = c.captureFeedback({ message: "The pay button did nothing", eventId: errId, name: "Ann", email: "ann@example.com", url: "https://shop.example.com/cart", tags: { page: "cart" } });
    expect(fbId).toMatch(/^[0-9a-f]{32}$/);
    expect(fbId).not.toBe(errId);
    // Feedback is not an error: lastEventId stays the error's.
    expect(c.lastEventId()).toBe(errId);
    expect(await c.flush()).toBe(true);
    const all = items(f);
    expect(all.map((i) => i.header.type)).toEqual(["event", "feedback"]);
    const raw = payloadJson(all[1]!.payload);
    expect(raw["type"]).toBe("feedback");
    expect(raw["event_id"]).toBe(fbId);
    expect(raw["level"]).toBe("info");
    expect((raw["contexts"] as Record<string, Record<string, unknown>>)["feedback"]!["source"]).toBe("api");
    const fb = feedbackFromItem(raw);
    expect(fb).not.toBeNull();
    expect(fb!.trimmed).toBe(0);
    expect(fb!.draft).toMatchObject({ event_id: errId, message: "The pay button did nothing", name: "Ann", url: "https://shop.example.com/cart", tags: { page: "cart" }, release: "web@2.0.0", environment: "staging" });
    // Scrubbed like every payload, the email too (S3, client scrubbing first; Fable P2-4/P2-9).
    expect(fb!.draft.email).toBe(EMAIL);
    // The envelope header names the feedback's id.
    const env = parseEnvelope(f.seen.at(-1)!.bytes);
    expect(env.header["event_id"]).toBe(fbId);
  });

  test("secrets in the message, name and tags are scrubbed; the linked id survives even when it looks like a card number", async () => {
    const f = fake();
    const c = errors(f);
    // A random hex id whose leading digits pass Luhn: the card rule would take it.
    const linked = "4111111111111111abcdefabcdefabcd";
    c.captureFeedback({ message: `my token is ${GH}`, eventId: linked, name: "Ann ann@example.com", tags: { session: "s3cr3t", ok: "fine" } });
    await c.flush();
    const raw = payloadJson(items(f)[0]!.payload);
    const fb = feedbackFromItem(raw)!.draft;
    expect(fb.event_id).toBe(linked);
    expect(fb.message).toBe(`my token is ${FILTERED}`);
    expect(fb.name).toBe(`Ann ${EMAIL}`);
    expect(fb.tags).toEqual({ session: FILTERED, ok: "fine" });
    expect(f.seen[0]!.text).not.toContain(GH);

    const g = fake();
    const c2 = errors(g, false);
    c2.captureFeedback({ message: "raw", email: "bob@example.com" });
    await c2.flush();
    expect(feedbackFromItem(payloadJson(items(g).at(-1)!.payload))!.draft.email).toBe("bob@example.com");
  });

  test("PG: the default (scrubbing) SDK path has no contact hash, never one shared by every reporter; a raw contact hashes per reporter, any case", async () => {
    const f = fake();
    const c = errors(f);
    for (const email of ["Alice@Example.com", "bob@other.org"]) c.captureFeedback({ message: "hi", email });
    await c.flush();
    for (const i of items(f)) expect(await contactHash("salt", feedbackFromItem(payloadJson(i.payload))!.draft)).toBeNull();
    const draft = feedbackFromItem(payloadJson(items(f)[0]!.payload))!.draft;
    for (const placeholder of [EMAIL, FILTERED]) expect(await contactHash("salt", { ...draft, email: placeholder })).toBeNull();
    // An SDK that does not scrub sends the address: hashed per reporter, trimmed and lower-cased.
    const [a, b, a2] = await Promise.all(["Alice@Example.com", "bob@other.org", " alice@example.COM "].map((email) => contactHash("salt", { ...draft, email })));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).not.toBe(a);
    expect(a2).toBe(a);
  });

  test("feedback has its own rate-limit category: a `feedback` limit drops feedback, errors still go", async () => {
    const f = fake();
    f.respond = () => new Response("{}", { headers: { "x-sentry-rate-limits": "60:feedback:key" } });
    const c = errors(f);
    c.captureException(new Error("one"));
    await c.flush();
    f.respond = () => Response.json({});
    c.captureFeedback({ message: "dropped" });
    c.captureException(new Error("two"));
    await c.flush();
    const all = items(f);
    expect(all.filter((i) => i.header.type === "feedback")).toEqual([]);
    expect(all.filter((i) => i.header.type === "event").length).toBe(2);
    // The drop is reported, under its category.
    const reports = all.filter((i) => i.header.type === "client_report").flatMap((i) => payloadJson(i.payload)["discarded_events"] as unknown[]);
    expect(reports).toContainEqual({ reason: "ratelimit_backoff", category: "feedback", quantity: 1 });
  });

  test("onErrorCaptured: every exception and error-level message, scrubbed; unsubscribe; lastEventId even when sampled out", async () => {
    const f = fake();
    const c = errors(f);
    const seen: [string, string | undefined][] = [];
    const off = c.onErrorCaptured((id, ev) => seen.push([id, ev.exception?.values.at(-1)?.value ?? ev.message]));
    const thrower = c.onErrorCaptured(() => {
      throw new Error("a listener's bug");
    });
    const a = c.captureException(new Error(`leaked ${GH}`));
    const b = c.captureMessage("disk full", "error");
    const info = c.captureMessage("hello", "info");
    expect(c.lastEventId()).toBe(info);
    expect(seen).toEqual([[a, `leaked ${FILTERED}`], [b, "disk full"]]);
    off();
    thrower();
    c.captureException(new Error("after unsubscribe"));
    expect(seen.length).toBe(2);
    await c.flush();
    expect(items(f).filter((i) => i.header.type === "event").length).toBe(4);

    const g = fake();
    const sampled = init({ dsn: DSN, release: "r", environment: "e", transport: g.transport, autoCapture: false, sampleRate: 0 });
    let called = 0;
    sampled.onErrorCaptured(() => called++);
    const id = sampled.captureException(new Error("sampled out"));
    expect(sampled.lastEventId()).toBe(id);
    expect(called).toBe(0);
  });

  test("no DOM, CSS or UI: no SDK module references document, createElement, style, head, querySelector, innerHTML, appendChild", () => {
    const DOM = new Set(["document", "createElement", "createElementNS", "style", "head", "querySelector", "querySelectorAll", "innerHTML", "outerHTML", "insertAdjacentHTML", "appendChild", "insertBefore", "adoptedStyleSheets", "CSSStyleSheet", "attachShadow", "customElements"]);
    const dir = join(import.meta.dir, "../src/sdk");
    const files = readdirSync(dir).filter((f) => /\.(ts|tsx|js|mjs)$/.test(f));
    expect(files).toEqual(expect.arrayContaining(["analytics.ts", "core.ts", "metrics.ts", "telemetry.ts"]));
    const problems: string[] = [];
    for (const name of files) {
      // The source text, comments aside: every identifier, property name and string literal.
      const sf = ts.createSourceFile(name, readFileSync(join(dir, name), "utf8"), ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node) => {
        if ((ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteralLike(n)) && DOM.has(n.text)) problems.push(`${name}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${n.text}`);
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(problems).toEqual([]);
    // The check itself catches what it should.
    const probe = ts.createSourceFile("x.ts", `document.head.appendChild(document.createElement("style")); el["innerHTML"] = "";`, ts.ScriptTarget.Latest, true);
    const hits: string[] = [];
    const v = (n: ts.Node) => {
      if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && DOM.has(n.text)) hits.push(n.text);
      ts.forEachChild(n, v);
    };
    v(probe);
    expect(hits).toEqual(["document", "head", "appendChild", "document", "createElement", "style", "innerHTML"]);
  });
});

describe("metrics(): RED + vitals to POST /v1/m", () => {
  /** Timers fired by hand. */
  function manualTimers(): MetricsTimers & { fire(ms: number): void; live: number } {
    const timers = new Map<number, { fn: () => void; ms: number }>();
    let n = 0;
    return {
      setInterval(fn, ms) {
        timers.set(++n, { fn, ms });
        return n;
      },
      clearInterval(h) {
        timers.delete(h as number);
      },
      fire(ms) {
        for (const t of timers.values()) if (t.ms === ms) t.fn();
      },
      get live() {
        return timers.size;
      },
    };
  }

  const MIN = 60_000;
  const T0 = 1_765_000_000_000 - (1_765_000_000_000 % MIN);

  test("wrap records RED per route template; a completed minute posts rows parseMetricsBatch accepts", async () => {
    const f = fake();
    const timers = manualTimers();
    let now = T0 + 1000;
    let split = "new_checkout=on";
    const m = metrics({ dsn: DSN, release: "api@3.1.0", environment: "prod", transport: f.transport, timers, now: () => now, flag: () => split, lagInterval: 0, vitals: () => ({ rss_mb: 120, cpu_pct: 12.5, bad: Number.NaN }) });
    const handler = m.wrap(async (req: Request) => {
      const p = new URL(req.url).pathname;
      if (p.endsWith("/boom")) throw new Error("boom");
      return new Response("ok", { status: p.includes("/7") ? 503 : 200 });
    });
    await handler(new Request("https://api.example.com/users/42"));
    await handler(new Request("https://api.example.com/users/7"));
    await expect(handler(new Request("https://api.example.com/users/boom"))).rejects.toThrow("boom");
    split = "";
    await handler(new Request("https://api.example.com/files/550e8400-e29b-41d4-a716-446655440000", { method: "DELETE" }));
    m.record("job:nightly", 1500, false);
    // Still the same minute: nothing to send yet (the vitals sampled now land in this minute).
    await m.flush();
    expect(f.at("/v1/m")).toEqual([]);
    now = T0 + MIN + 5;
    timers.fire(60_000);
    await Bun.sleep(1);
    const [req] = f.at("/v1/m");
    expect(req!.url).toBe("https://gate.example.com/v1/m");
    expect(req!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    const json = JSON.parse(req!.text);
    expect(json.release).toBe("api@3.1.0");
    expect(json.environment).toBe("prod");
    // The project's split flag (`metrics.split_by_flag`), as the gate passes it: its values are kept.
    const parsed = parseMetricsBatch(json, now, new Set(["new_checkout=on", "new_checkout=off"]));
    expect(parsed.trimmed).toBe(0);
    expect(parsed.rows.length).toBe(json.rows.length);
    const by = Object.fromEntries(parsed.rows.map((r) => [`${r.kind} ${r.name} ${r.flag}`, r]));
    expect(Object.keys(by).sort()).toEqual([
      "route DELETE /files/:id ",
      "route GET /users/:id new_checkout=on",
      "route GET /users/boom new_checkout=on",
      "route job:nightly ",
      "vital cpu_pct ",
      "vital rss_mb ",
    ]);
    expect(by["route GET /users/:id new_checkout=on"]).toMatchObject({ minute: T0, count: 2, errors: 1, release: "api@3.1.0" });
    expect(by["route GET /users/boom new_checkout=on"]).toMatchObject({ count: 1, errors: 1 });
    expect(by["route job:nightly "]).toMatchObject({ count: 1, errors: 0, sum: 1500, max: 1500 });
    expect(by["vital rss_mb "]).toMatchObject({ count: 1, sum: 120 });
    expect(by["route job:nightly "]!.hist.length).toBe(24);
    // stop() posts the current minute too and clears the timers.
    m.record("job:late", 5);
    await m.stop();
    expect(timers.live).toBe(0);
    const last = parseMetricsBatch(JSON.parse(f.at("/v1/m").at(-1)!.text), now);
    expect(last.rows.map((r) => [r.minute, r.name])).toContainEqual([T0 + MIN, "job:late"]);
  });

  test("event-loop lag: the interval's drift, one event_loop_p99_ms vital per send", async () => {
    const f = fake();
    const timers = manualTimers();
    let now = T0;
    const m = metrics({ dsn: DSN, release: "r", transport: f.transport, timers, now: () => now, lagInterval: 100 });
    for (const late of [0, 2, 1, 250, 3]) {
      now += 100 + late;
      timers.fire(100);
    }
    await m.stop();
    const rows = parseMetricsBatch(JSON.parse(f.at("/v1/m")[0]!.text)).rows;
    expect(rows).toEqual([expect.objectContaining({ kind: "vital", name: "event_loop_p99_ms", count: 1, max: 250 })]);
  });

  test("during a 429's back-off rows stay for a later send (the 429's own are the gate's to count); works as Bun.serve's and Hono's fetch", async () => {
    const f = fake();
    let now = T0;
    f.respond = () => new Response("", { status: 429, headers: { "retry-after": "120" } });
    const m = metrics({ dsn: DSN, release: "r", transport: f.transport, timers: manualTimers(), now: () => now, lagInterval: 0 });
    m.record("GET /a", 10);
    now += MIN;
    await m.flush();
    f.respond = () => Response.json({});
    m.record("GET /b", 10);
    now += MIN;
    await m.flush();
    expect(f.at("/v1/m").length).toBe(1);
    now += 2 * MIN;
    await m.flush();
    expect(f.at("/v1/m").length).toBe(2);
    expect(parseMetricsBatch(JSON.parse(f.at("/v1/m")[1]!.text)).rows.map((r) => r.name)).toEqual(["GET /b"]);

    const g = fake();
    const live = metrics({ dsn: DSN, release: "r", transport: g.transport, timers: manualTimers(), lagInterval: 0 });
    const app = new Hono().get("/items/:id", (c) => c.text(`item ${c.req.param("id")}`));
    const server = Bun.serve({ port: 0, fetch: live.wrap(app.fetch) });
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/items/123`);
      expect(await res.text()).toBe("item 123");
      expect((await fetch(`http://127.0.0.1:${server.port}/nope`)).status).toBe(404);
    } finally {
      server.stop(true);
    }
    await live.stop();
    const names = parseMetricsBatch(JSON.parse(g.at("/v1/m")[0]!.text)).rows.map((r) => [r.name, r.count, r.errors]);
    expect(names).toEqual([["GET /items/:id", 1, 0], ["GET /nope", 1, 0]]);
  });

  test("routeTemplate: numeric, UUID and hex segments become :id", () => {
    const t = (u: string, method = "GET") => routeTemplate(new Request(u, { method }));
    expect(t("https://x/users/42/posts/9f86d081884c7d65")).toBe("GET /users/:id/posts/:id");
    expect(t("https://x/a/550E8400-E29B-41D4-A716-446655440000", "POST")).toBe("POST /a/:id");
    expect(t("https://x/blog/deadbeef/cafe/v2/about")).toBe("GET /blog/deadbeef/cafe/v2/about");
    expect(t("https://x/")).toBe("GET /");
  });
});
