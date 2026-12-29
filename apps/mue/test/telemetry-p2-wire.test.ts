// P2's pure wire modules (src/telemetry/): PostHog capture v0/v1 parsing on bodies the real SDKs produce (posthog-node
// run in-process against a fetch stub, posthog-js's own request encoder), the analytics normaliser and its caps,
// feedback items, metric histograms and the `/v1/m` body, and the capture → PostHog v0 translation. Hostile input
// throughout: only each module's documented error may escape.
import { afterAll, describe, expect, test } from "bun:test";
import { PostHog } from "posthog-node";
import { posthogV0Batch, validV0Batch } from "../src/telemetry/a-to-posthog.ts";
import { ANALYTICS_LIMITS, distinctHash, draftFromPosthog, finishAnalytics, MAX_EVENT_BYTES, occurredAt } from "../src/telemetry/analytics.ts";
import { WireError } from "../src/telemetry/envelope.ts";
import { contactHash, feedbackFromItem, feedbackFromUserReport, finishFeedback } from "../src/telemetry/feedback.ts";
import { BUCKET_BOUNDS_MS, bucketOf, emptyHist, mergeHist, MetricsAggregator, parseMetricsBatch, percentile } from "../src/telemetry/metrics.ts";
import { inflate, MAX_ANALYTICS_EVENTS, MAX_DECOMPRESSED_BYTES, parseCaptureV0, parseCaptureV1, remoteConfig, v1Result, type PhEvent } from "../src/telemetry/posthog.ts";
import { EMAIL, scrubber } from "../src/telemetry/scrub.ts";

const enc = new TextEncoder();
const U = (s: string) => new URL(s, "http://gate.test");
const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const UUID1 = "0190f0b6-1111-7000-8000-000000000001";
const b64 = (s: string) => btoa(Array.from(enc.encode(s), (b) => String.fromCharCode(b)).join(""));

async function gzip(bytes: Uint8Array, format: "gzip" | "deflate" = "gzip"): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new CompressionStream(format))).arrayBuffer());
}

async function wireCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof WireError) return e.code;
    throw e;
  }
}

async function bodyBytes(b: unknown): Promise<Uint8Array> {
  if (typeof b === "string") return enc.encode(b);
  if (b instanceof Uint8Array) return new Uint8Array(b);
  if (b instanceof ArrayBuffer) return new Uint8Array(b);
  if (b instanceof Blob) return new Uint8Array(await b.arrayBuffer());
  throw new Error(`body type ${Object.prototype.toString.call(b)}`);
}

// ---- posthog-js: its own request encoder (lib/src/request.js), driven under Bun with fetch stubbed ------------------

interface Sent { url: string; contentType: string | null; body: Uint8Array }
const realFetch = globalThis.fetch;
let jsSent: Sent[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const h = new Headers(init?.headers);
  jsSent.push({ url: String(input), contentType: h.get("content-type"), body: await bodyBytes(init?.body) });
  return new Response("{}", { status: 200 });
}) as typeof fetch;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { request: posthogJsRequest } = require("posthog-js/lib/src/request.js") as { request: (o: Record<string, unknown>) => void };
afterAll(() => {
  globalThis.fetch = realFetch;
});

const jsEvent = {
  event: "$pageview",
  properties: { token: "phc_js", distinct_id: "user-1", $lib: "web", $session_id: "0190f0b6-aaaa-7000-8000-00000000000a", $current_url: "https://app.example/x?token=abc&y=1", "$feature/new-ui": "test", $active_feature_flags: ["new-ui", "beta"], text: "héllo ✓ 😀" },
  uuid: UUID1,
  timestamp: new Date("2026-12-09T11:59:00.000Z"),
};

async function posthogJsBodies(): Promise<Record<string, Sent>> {
  const out: Record<string, Sent> = {};
  for (const [name, compression, transport] of [["gzip", "gzip-js", "fetch"], ["base64", "base64", "fetch"], ["json", undefined, "fetch"], ["beacon", "base64", "sendBeacon"]] as const) {
    jsSent = [];
    posthogJsRequest({ url: "http://gate.test/e/?ip=0&ver=1.458.1", method: "POST", data: [jsEvent, { ...jsEvent, uuid: undefined, event: "click" }], compression, timestampMode: "capture-body", transport, callback: () => {} });
    for (let i = 0; i < 50 && !jsSent.length; i++) await Bun.sleep(5);
    out[name] = jsSent[0]!;
  }
  return out;
}

// ---- posthog-node: capture v1 through its real sender ------------------------------------------------------------

async function posthogNodeBodies(captureCompression: "gzip" | "none" | "deflate") {
  const sent: { url: string; headers: Record<string, string>; body: Uint8Array }[] = [];
  const errors: unknown[] = [];
  const client = new PostHog("phc_node", {
    host: "http://gate.test", flushAt: 100, flushInterval: 0, captureCompression, enableLocalEvaluation: false,
    fetch: async (url, opts) => {
      const body = await bodyBytes(opts.body);
      sent.push({ url, headers: { ...(opts.headers as Record<string, string>) }, body });
      const enc = (opts.headers as Record<string, string>)["Content-Encoding"] ?? null;
      const parsed = await parseCaptureV1(body, enc, (opts.headers as Record<string, string>)["Authorization"] ?? null, new URL(url));
      return new Response(JSON.stringify(v1Result(Object.fromEntries(parsed.events.map((e) => [String(e.uuid), "ok" as const])))), { status: 200 });
    },
  });
  client.on("error", (e) => errors.push(e));
  client.capture({ distinctId: "node-user", event: "signup", properties: { plan: "pro", $session_id: "sess-1", "$feature/beta": true, email: "a@b.co" }, uuid: UUID1 });
  client.capture({ distinctId: "node-user", event: "$identify", properties: { $set: { name: "Ann" } } });
  await client.flush();
  await client.shutdown();
  return { sent, errors };
}

describe("PostHog capture v0 (posthog-js bodies)", () => {
  test("gzip (magic, no query flag), base64 form, bare base64 beacon and JSON all read the same", async () => {
    const bodies = await posthogJsBodies();
    expect(new URL(bodies["gzip"]!.url).searchParams.get("compression")).toBeNull();
    expect([...bodies["gzip"]!.body.slice(0, 2)]).toEqual([0x1f, 0x8b]);
    expect(bodies["base64"]!.contentType).toBe("application/x-www-form-urlencoded");
    expect(bodies["beacon"]!.contentType).toBe("text/plain");
    const parsed = await Promise.all(Object.values(bodies).map((s) => parseCaptureV0(s.body, s.contentType, new URL(s.url))));
    for (const p of parsed) {
      expect(p.token).toBe("phc_js");
      expect(p.invalid).toBe(0);
      expect(p.sentAt).toMatch(/^\d{4}-\d\d-\d\dT/);
      expect(p.events.map((e) => e.event)).toEqual(["$pageview", "click"]);
      expect(p.events[0]!.properties!["text"]).toBe("héllo ✓ 😀");
      expect(p.events[0]!.uuid).toBe(UUID1);
    }
  });

  test("one event, a bare list, {batch} with api_key; token fallbacks", async () => {
    const one = await parseCaptureV0(enc.encode(JSON.stringify({ event: "e", properties: { token: "t1" } })), "application/json", U("/i/v0/e/"));
    expect([one.token, one.events.length]).toEqual(["t1", 1]);
    const list = await parseCaptureV0(enc.encode(JSON.stringify([{ event: "e", api_key: "t2" }, 5, { nope: 1 }])), null, U("/batch/"));
    expect([list.token, list.events.length, list.invalid]).toEqual(["t2", 1, 2]);
    const batch = await parseCaptureV0(enc.encode(JSON.stringify({ api_key: "t3", batch: [{ event: "e" }], sent_at: "2026-12-09T00:00:00Z" })), null, U("/capture/"));
    expect([batch.token, batch.sentAt]).toEqual(["t3", "2026-12-09T00:00:00Z"]);
    const q = await parseCaptureV0(enc.encode(JSON.stringify({ event: "e" })), null, U("/e/?token=t4&sent_at=1765281600000"));
    expect([q.token, q.sentAt]).toEqual(["t4", "2025-12-09T12:00:00.000Z"]);
    const none = await parseCaptureV0(enc.encode(JSON.stringify({ event: "e" })), null, U("/e/"));
    expect(none.token).toBeNull();
    // A form carrying plain JSON, and a raw `+` read as a space.
    const json = await parseCaptureV0(enc.encode(`data=${encodeURIComponent('{"event":"f","properties":{"token":"t5"}}')}`), "application/x-www-form-urlencoded", U("/e/"));
    expect(json.token).toBe("t5");
    const plus = b64(JSON.stringify({ event: "g>>?", properties: { token: "t6" } }));
    expect(plus).toContain("+");
    expect((await parseCaptureV0(enc.encode(`data=${plus}&compression=base64`), "application/x-www-form-urlencoded", U("/e/"))).events[0]!.event).toBe("g>>?");
  });

  test("hostile bodies: only WireError, with the right code", async () => {
    const big = new Uint8Array(MAX_DECOMPRESSED_BYTES + 1024).fill(0x20);
    const bomb = await gzip(big);
    expect(bomb.byteLength).toBeLessThan(64 * 1024);
    expect(await wireCode(parseCaptureV0(bomb, null, U("/e/")))).toBe("too_large");
    expect(await wireCode(parseCaptureV1(bomb, "gzip", "Bearer t", U("/i/v1/analytics/events")))).toBe("too_large");
    expect(await wireCode(parseCaptureV1(await gzip(big, "deflate"), "deflate", "Bearer t", U("/i/v1/analytics/events")))).toBe("too_large");
    expect(await wireCode(parseCaptureV0(enc.encode("data=abc"), null, U("/e/?compression=lz64")))).toBe("unsupported_encoding");
    expect(await wireCode(parseCaptureV0(enc.encode("data=abc&compression=lz64"), "application/x-www-form-urlencoded", U("/e/")))).toBe("unsupported_encoding");
    const many = JSON.stringify({ api_key: "k", batch: Array.from({ length: 2000 }, () => ({ event: "e" })) });
    expect(await wireCode(parseCaptureV0(enc.encode(many), null, U("/batch/")))).toBe("too_many_events");
    expect(await wireCode(parseCaptureV0(enc.encode(JSON.stringify(Array.from({ length: MAX_ANALYTICS_EVENTS }, () => ({ event: "e" })))), null, U("/batch/")))).toBe("ok");
    for (const bad of ["5", '"x"', "null", "true", "{}", '{"batch":5}', "{", "", "data=!!!!", "data=%E0%A4%A", "\u0000\u0000", "not base64 at all ~~"]) {
      expect(await wireCode(parseCaptureV0(enc.encode(bad), bad.startsWith("data=") ? "application/x-www-form-urlencoded" : null, U("/e/")))).toBe("malformed");
    }
    const gz = await gzip(enc.encode(JSON.stringify({ event: "e" })));
    expect(await wireCode(parseCaptureV0(gz.slice(0, gz.length - 6), null, U("/e/")))).toBe("malformed");
    expect(await wireCode(parseCaptureV0(new Uint8Array([0x1f, 0x8b, 1, 2, 3]), null, U("/e/")))).toBe("malformed");
    expect(await wireCode(parseCaptureV0(enc.encode('{"event":"x"}'), null, U("/e/?compression=gzip-js")))).toBe("malformed");
    // NUL bytes and lone surrogates parse; the normaliser cleans them.
    const odd = await parseCaptureV0(enc.encode(JSON.stringify({ event: "a\u0000b\ud800", properties: { "k\u0000": "\udc00" } })), null, U("/e/"));
    expect(odd.events.length).toBe(1);
  });

  test("random bytes and mutated bodies never throw anything but WireError", async () => {
    let s = 1;
    const r = () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32;
    const seeds = [enc.encode(JSON.stringify({ api_key: "k", batch: [jsEvent] })), await gzip(enc.encode(JSON.stringify([jsEvent]))), enc.encode(`data=${encodeURIComponent(b64(JSON.stringify(jsEvent)))}`)];
    for (let i = 0; i < 600; i++) {
      const b = new Uint8Array(seeds[i % 3]!);
      for (let k = 0; k < 1 + Math.floor(r() * 6); k++) b[Math.floor(r() * b.length)] = Math.floor(r() * 256);
      const cut = r() < 0.3 ? b.slice(0, Math.floor(r() * b.length)) : b;
      expect(["ok", "malformed", "too_large", "unsupported_encoding", "too_many_events"]).toContain(await wireCode(parseCaptureV0(cut, r() < 0.5 ? "application/x-www-form-urlencoded" : null, U(r() < 0.2 ? "/e/?compression=base64" : "/e/"))));
      expect(["ok", "malformed", "too_large", "unsupported_encoding", "too_many_events"]).toContain(await wireCode(parseCaptureV1(cut, r() < 0.5 ? "gzip" : null, "Bearer k", U("/i/v1/analytics/events"))));
    }
  });

  test("remote config keeps posthog-js quiet", () => {
    const c = remoteConfig("phc_x");
    expect(c).toMatchObject({ supportedCompression: ["gzip-js", "base64"], hasFeatureFlags: true, sessionRecording: false, surveys: false, heatmaps: false, siteApps: [] });
    expect("autocaptureExceptions" in c || "errorTracking" in c || "autocapture_opt_out" in c).toBe(false);
  });
});

describe("PostHog capture v1 (posthog-node 6.8.4 bodies)", () => {
  for (const compression of ["gzip", "none", "deflate"] as const) {
    test(`compression ${compression}: Bearer token, events, session id back in properties; our v1Result satisfies the sender`, async () => {
      const { sent, errors } = await posthogNodeBodies(compression);
      expect(errors).toEqual([]);
      expect(sent.length).toBe(1);
      const s = sent[0]!;
      expect(new URL(s.url).pathname).toBe("/i/v1/analytics/events");
      expect(s.headers["Authorization"]).toBe("Bearer phc_node");
      expect(s.headers["Content-Encoding"]).toBe(compression === "none" ? undefined : compression);
      const p = await parseCaptureV1(s.body, s.headers["Content-Encoding"] ?? null, s.headers["Authorization"] ?? null, new URL(s.url));
      expect(p.token).toBe("phc_node");
      expect(p.sentAt).toMatch(/^\d{4}-/);
      expect(p.events.map((e) => [e.event, e.distinct_id])).toEqual([["signup", "node-user"], ["$identify", "node-user"]]);
      expect(p.events[0]!.uuid).toBe(UUID1);
      expect(p.events[0]!.properties!["$session_id"]).toBe("sess-1");
      expect(p.events[0]!.properties!["$feature/beta"]).toBe(true);
      expect((p.events[1]!.properties!["$set"] as Record<string, unknown>)["name"]).toBe("Ann");
      const d = draftFromPosthog(p.events[0]!, NOW).draft;
      expect([d.session_id, d.flags, d.uuid]).toEqual(["sess-1", { beta: true }, UUID1]);
    });
  }

  test("encodings and shapes", async () => {
    const body = enc.encode(JSON.stringify({ created_at: "x", batch: [{ event: "e", uuid: UUID1, distinct_id: "d", session_id: "s", window_id: "w", options: {}, properties: {} }] }));
    const p = await parseCaptureV1(body, null, null, U("/i/v1/analytics/events?token=qt"));
    expect([p.token, p.events[0]!.properties!["$window_id"], p.historicalMigration]).toEqual(["qt", "w", false]);
    expect(await wireCode(parseCaptureV1(body, "zstd", "Bearer t", U("/i/v1/analytics/events")))).toBe("unsupported_encoding");
    expect(await wireCode(parseCaptureV1(body, "br", "Bearer t", U("/i/v1/analytics/events")))).toBe("unsupported_encoding");
    expect(await wireCode(parseCaptureV1(enc.encode("[]"), null, "Bearer t", U("/i/v1/analytics/events")))).toBe("malformed");
    expect(await wireCode(parseCaptureV1(enc.encode('{"batch":[1]}'), "identity", "Bearer t", U("/i/v1/analytics/events")))).toBe("ok");
    expect(v1Result({ [UUID1]: "ok", b: "drop", c: "retry" })).toEqual({ results: { [UUID1]: { result: "ok" }, b: { result: "drop" }, c: { result: "retry" } } });
  });
});

describe("analytics normaliser", () => {
  test("posthog-js event: flags, ids, release, environment, trace, $ip, token out; the caller's object untouched", () => {
    const props = { ...jsEvent.properties, $release: "web@1.2", $environment: "prod", $trace_id: "4BF92F35-77B3-4DA6-A3CE-929D0E0E4736", $ip: "203.0.113.77", $sentry_event_id: "abc" };
    const e: PhEvent = { event: "$pageview", distinct_id: "user-1", properties: props, uuid: UUID1.toUpperCase(), timestamp: "2026-12-09T11:59:00.000Z" };
    const { draft, trimmed } = draftFromPosthog(e, NOW);
    expect(trimmed).toBe(0);
    expect(draft).toMatchObject({ uuid: UUID1, event: "$pageview", distinct_id: "user-1", session_id: props.$session_id, occurred_at: NOW - 60_000, release: "web@1.2", environment: "prod", trace_id: "4bf92f3577b34da6a3ce929d0e0e4736", flags: { "new-ui": "test", beta: true } });
    expect(draft.props["token"]).toBeUndefined();
    expect(draft.props["$feature/new-ui"]).toBeUndefined();
    expect(draft.props["$active_feature_flags"]).toBeUndefined();
    expect(draft.props["$ip"]).toBe("203.0.113.0");
    expect(draft.props["$sentry_event_id"]).toBe("abc");
    expect(e.properties!["token"]).toBe("phc_js");
  });

  test("caps: keys, depth, string size, total size, name, distinct id, flags; every cut counted", () => {
    const wide = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, i]));
    expect(draftFromPosthog({ event: "e", properties: wide }, NOW)).toMatchObject({ trimmed: 100 });
    expect(Object.keys(draftFromPosthog({ event: "e", properties: wide }, NOW).draft.props).length).toBe(200);
    const deep = { a: { b: { c: { d: { e: 1 } } } }, keep: { b: { c: { d: 1 } } } };
    const dd = draftFromPosthog({ event: "e", properties: deep }, NOW);
    expect(dd.draft.props).toEqual({ a: { b: { c: {} } }, keep: { b: { c: { d: 1 } } } });
    expect(dd.trimmed).toBe(1);
    const long = draftFromPosthog({ event: "x".repeat(300), distinct_id: "d".repeat(300), properties: { s: "y".repeat(10_000) } }, NOW);
    expect([long.draft.event.length, long.draft.distinct_id!.length, (long.draft.props["s"] as string).length, long.trimmed]).toEqual([200, 200, 8192, 3]);
    const fat = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}`, "z".repeat(8000)]));
    const ft = draftFromPosthog({ event: "e", properties: fat }, NOW);
    expect(Object.keys(ft.draft.props).length).toBe(4);
    expect(ft.trimmed).toBe(6);
    expect(JSON.stringify(ft.draft.props).length).toBeLessThanOrEqual(ANALYTICS_LIMITS.propsTotal);
    const flags = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`$feature/f${i}`, true]));
    const fl = draftFromPosthog({ event: "e", properties: { ...flags, [`$feature/${"k".repeat(201)}`]: true, "$feature/bad": 5 } }, NOW);
    expect(Object.keys(fl.draft.flags).length).toBe(50);
    expect(fl.trimmed).toBe(12);
    const arr = draftFromPosthog({ event: "e", properties: { a: Array.from({ length: 150 }, (_, i) => i) } }, NOW);
    expect([(arr.draft.props["a"] as unknown[]).length, arr.trimmed]).toEqual([100, 50]);
  });

  test("NUL and lone surrogates are cleaned everywhere, keys included", () => {
    const { draft } = draftFromPosthog({ event: "a\u0000b\ud800", distinct_id: "d\u0000", properties: { "k\u0000\udc00": "v\u0000\ud800", nested: { "x\u0000": ["\ud800"] }, $session_id: "s\u0000", "$feature/f\u0000": "v\ud800" } }, NOW);
    const all = JSON.stringify(draft);
    expect(all).not.toMatch(/\\u0000|\\ud[89ab]|\\udc/);
    expect(draft.event).toBe("ab�");
    expect(draft.props["k�"]).toBe("v�");
  });

  test("wrong types never throw; finished events stay under MAX_EVENT_BYTES", () => {
    const junk: unknown[] = [null, 5, "x", [], { event: 5 }, { event: "e", properties: "p", distinct_id: {}, timestamp: {}, uuid: 7, $set: 1 }, { event: "e", properties: [1, 2] }, { event: "e", properties: { a: () => 1, b: undefined, c: Number.NaN, d: Infinity } }];
    for (const j of junk) {
      const { draft } = draftFromPosthog(j as PhEvent, NOW);
      const f = finishAnalytics(draft, null, scrubber());
      expect(enc.encode(JSON.stringify(f)).byteLength).toBeLessThan(MAX_EVENT_BYTES * 3);
      expect(draft.uuid).toMatch(/^[0-9a-f-]{36}$/);
    }
    const huge = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`k${i}`, { s: "é".repeat(9000), deep: { a: { b: { c: { d: 1 } } } } }]));
    const f = finishAnalytics(draftFromPosthog({ event: "e", properties: huge }, NOW).draft, "h", null);
    expect(JSON.stringify(f.props).length).toBeLessThanOrEqual(ANALYTICS_LIMITS.propsTotal);
  });

  test("timestamps: ISO, ms, seconds, junk, future, ancient", () => {
    expect(occurredAt("2026-12-09T11:00:00Z", NOW)).toBe(NOW - 3_600_000);
    expect(occurredAt(NOW - 1000, NOW)).toBe(NOW - 1000);
    expect(occurredAt((NOW - 1000) / 1000, NOW)).toBe(NOW - 1000);
    expect(occurredAt("1765281599", NOW)).toBe(1765281599000);
    expect(occurredAt("garbage", NOW)).toBe(NOW);
    expect(occurredAt(NOW + 3 * 86_400_000, NOW)).toBe(NOW);
    expect(occurredAt("1990-01-01T00:00:00Z", NOW)).toBe(NOW - 400 * 86_400_000);
  });

  test("distinct hash is the gate's HMAC, taken before scrubbing; the raw id never reaches the event", async () => {
    const { draft } = draftFromPosthog({ event: "e", distinct_id: "ann@example.com", properties: { note: "mail ann@example.com", password: "hunter2" } }, NOW);
    const h = await distinctHash("salt-1", draft.distinct_id!);
    const key = await crypto.subtle.importKey("raw", enc.encode("salt-1"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    expect(h).toBe(Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode("ann@example.com"))), (b) => b.toString(16).padStart(2, "0")).join(""));
    const f = finishAnalytics(draft, h, scrubber());
    expect(f.props).toEqual({ note: `mail ${EMAIL}`, password: "[Filtered]" });
    expect(JSON.stringify(f)).not.toContain("ann@example.com");
  });
});

describe("feedback (S6)", () => {
  // The event @sentry/core 10.78.0 `captureFeedback` builds (contexts.feedback; type feedback), as an envelope item.
  const sentryFeedback = {
    event_id: "c".repeat(32), type: "feedback", level: "info", timestamp: (NOW - 1000) / 1000, release: "web@1", environment: "prod",
    contexts: { feedback: { message: "The export button does nothing for ann@example.com", name: "Ann", contact_email: "Ann@Example.com ", url: "https://app.example/x?token=s3cr3tvalue", source: "api", associated_event_id: "AB".repeat(16) } },
    tags: { page: "export", n: 3 },
  };

  test("feedback item, user_report: one shape", () => {
    const a = feedbackFromItem(sentryFeedback, NOW)!;
    expect(a.trimmed).toBe(0);
    expect(a.draft).toEqual({ event_id: "ab".repeat(16), message: sentryFeedback.contexts.feedback.message, name: "Ann", email: "Ann@Example.com", url: sentryFeedback.contexts.feedback.url, tags: { page: "export", n: "3" }, release: "web@1", environment: "prod", occurred_at: NOW - 1000 });
    const b = feedbackFromUserReport({ event_id: "d".repeat(32), name: "Bo", email: "bo@x.io", comments: "crashed" }, NOW)!;
    expect(b.draft).toMatchObject({ event_id: "d".repeat(32), message: "crashed", name: "Bo", email: "bo@x.io", url: null, occurred_at: NOW });
    const c = feedbackFromItem({ type: "feedback", contexts: { feedback: { message: "hi", associated_event_id: "nope" } }, tags: { a: "b" } }, NOW)!;
    expect(c.draft).toMatchObject({ event_id: null, message: "hi", tags: { a: "b" } });
    for (const none of [null, 5, {}, { contexts: { feedback: { message: "  " } } }, { type: "x", message: "m" }]) {
      expect(feedbackFromItem(none, NOW)).toBeNull();
      expect(feedbackFromUserReport(none, NOW)).toBeNull();
    }
  });

  test("caps and cleaning, counted", () => {
    const tags = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`t${i}`, "v"]));
    const f = feedbackFromItem({ type: "feedback", contexts: { feedback: { message: `m\u0000${"m".repeat(5000)}`, name: "n".repeat(300), contact_email: "e".repeat(300), url: "u".repeat(3000) } }, tags }, NOW)!;
    expect([f.draft.message.length, f.draft.name!.length, f.draft.email!.length, f.draft.url!.length, Object.keys(f.draft.tags).length]).toEqual([4096, 200, 200, 2048, 20]);
    expect(f.draft.message).not.toContain("\u0000");
    expect(f.trimmed).toBe(9);
  });

  test("contact hash before scrubbing; the email does not survive", async () => {
    const { draft } = feedbackFromItem(sentryFeedback, NOW)!;
    const h = await contactHash("salt", draft);
    expect(h).toBe(await distinctHash("salt", "email:ann@example.com"));
    const done = finishFeedback(draft, h, scrubber());
    expect(done.message).toBe(`The export button does nothing for ${EMAIL}`);
    expect(done.url).toBe("https://app.example/x?token=[Filtered]");
    expect(JSON.stringify(done)).not.toMatch(/example\.com/i);
    expect(await contactHash("salt", { ...draft, email: null })).toBeNull();
  });
});

describe("metrics", () => {
  test("bucket edges: bounds are inclusive; 24 buckets", () => {
    expect(BUCKET_BOUNDS_MS.length).toBe(23);
    expect([bucketOf(0), bucketOf(1), bucketOf(1.0001), bucketOf(1.6), bucketOf(60_000), bucketOf(60_000.5), bucketOf(1e9), bucketOf(Number.NaN), bucketOf(-5)]).toEqual([0, 0, 1, 1, 22, 23, 23, 0, 0]);
    for (let i = 1; i < BUCKET_BOUNDS_MS.length; i++) expect(BUCKET_BOUNDS_MS[i]! / BUCKET_BOUNDS_MS[i - 1]!).toBeGreaterThan(1.4);
    expect(emptyHist().length).toBe(24);
  });

  test("percentile interpolates inside the bucket; merging is exact", () => {
    const h = emptyHist();
    h[bucketOf(10)] = 100; // bucket (7.4, 12]
    expect(percentile(h, 0.5)).toBeCloseTo(7.4 + 4.6 * 0.5, 9);
    expect(percentile(h, 1)).toBe(12);
    expect(percentile(h, 0.5, 9)).toBe(9);
    expect(percentile(emptyHist(), 0.99)).toBe(0);
    const last = emptyHist();
    last[23] = 3;
    expect([percentile(last, 0.5), percentile(last, 0.5, 90_000)]).toEqual([60_000, 90_000]);
    const a = emptyHist();
    const b = emptyHist();
    for (let i = 0; i < 1000; i++) (i % 2 ? a : b)[bucketOf(i * 3.7)]!++;
    const all = emptyHist();
    for (let i = 0; i < 1000; i++) all[bucketOf(i * 3.7)]!++;
    expect(mergeHist(a, b)).toEqual(all);
    expect(percentile(mergeHist(a, b), 0.95)).toBe(percentile(all, 0.95));
  });

  test("aggregator: minutes, errors, gauges, drain, the 200-name fold", () => {
    let t = NOW + 5_000;
    const m = new MetricsAggregator(() => t, { release: "api@1", flag: "beta=on" });
    m.record("route", "GET /x", 12);
    m.record("route", "GET /x", 40, true);
    m.gauge("vital", "rss_mb", 300);
    for (let i = 0; i < 250; i++) m.record("route", `GET /r${i}`, 1);
    expect(m.drain(t)).toEqual([]);
    t += 60_000;
    m.record("route", "GET /x", 1);
    const rows = m.drain(t);
    const x = rows.find((r) => r.name === "GET /x")!;
    expect(x).toMatchObject({ minute: NOW, kind: "route", release: "api@1", flag: "beta=on", count: 2, errors: 1, sum: 52, max: 40 });
    expect(x.hist.reduce((s, n) => s + n, 0)).toBe(2);
    expect(rows.find((r) => r.kind === "vital")).toMatchObject({ count: 1, sum: 300, max: 300 });
    expect(rows.filter((r) => r.kind === "route").length).toBe(201);
    expect(rows.find((r) => r.name === "other")!.count).toBe(51);
    expect(m.folded).toBe(51);
    expect(m.drain(t + 60_000).map((r) => r.minute)).toEqual([NOW + 60_000]);
    m.record("route", "n", Number.NaN);
    m.record("route", "huge", 1e12);
    expect(m.drain(t + 120_000).find((r) => r.name === "huge")!.max).toBe(1e7);
  });

  test("parseMetricsBatch: clamps, drops, folds, merges; never throws", () => {
    const row = (over: Record<string, unknown> = {}) => ({ minute: NOW + 1234, kind: "route", name: "GET /a", count: 2, errors: 1, sum: 30, max: 20, hist: emptyHist().map((_, i) => (i === 5 ? 2 : 0)), ...over });
    const r = parseMetricsBatch({ release: "api@2", environment: "prod", rows: [
      row(), row(), row({ count: 1e9 }), row({ hist: [1, 2] }), row({ kind: "nope" }), row({ name: 5 }), row({ hist: emptyHist().map(() => -1) }), "x", row({ minute: "now" }), row({ errors: 99, name: "GET /b" }),
    ] }, NOW);
    expect(r.release).toBe("api@2");
    expect(r.environment).toBe("prod");
    const a = r.rows.find((x) => x.name === "GET /a")!;
    expect(a).toMatchObject({ minute: NOW, count: 4 + 1e7, errors: 3 });
    expect(r.rows.find((x) => x.name === "GET /b")!.errors).toBe(2);
    expect(r.trimmed).toBe(8);
    const many = parseMetricsBatch({ rows: Array.from({ length: 300 }, (_, i) => row({ name: `r${i}` })).concat([row({ kind: "vital", name: "cpu" })]) });
    expect(many.rows.filter((x) => x.kind === "route").length).toBe(201);
    expect(many.rows.find((x) => x.name === "other")!.count).toBe(200);
    expect(many.rows.find((x) => x.kind === "vital")!.name).toBe("cpu");
    expect(many.trimmed).toBe(100);
    expect(parseMetricsBatch({ rows: [row({ minute: NOW - 3 * 86_400_000 })] }, NOW).rows).toEqual([]);
    for (const junk of [null, 5, "x", [], { rows: 5 }, { rows: [null, [], { hist: "x" }] }]) expect(() => parseMetricsBatch(junk)).not.toThrow();
    expect(parseMetricsBatch({ rows: [row({ name: "x\u0000\ud800" })] }).rows[0]!.name).toBe("x�");
  });
});

describe("__proto__ in analytics props (review low correctness-proto-keys)", () => {
  test("a prop named __proto__ is a key of the stored props, never their prototype", () => {
    const e = JSON.parse('{"event": "x", "distinct_id": "d", "properties": {"__proto__": {"$sentry_event_id": "planted", "admin": true}, "a": {"__proto__": {"b": 1}}}}') as PhEvent;
    const { draft } = draftFromPosthog(e, NOW);
    expect(Object.getPrototypeOf(draft.props)).toBeNull();
    expect(Object.hasOwn(draft.props, "__proto__")).toBe(true);
    expect((draft.props as Record<string, unknown>)["admin"]).toBeUndefined();
    expect((draft.props["a"] as Record<string, unknown>)["b"]).toBeUndefined();
    expect(draft.trace_id).toBeNull();
    // Scrubbed (what Mue stores and forwards), the key is still a key.
    const stored = finishAnalytics(draft, null, scrubber()).props;
    expect(Object.hasOwn(stored, "__proto__")).toBe(true);
    expect(stored["admin"]).toBeUndefined();
    expect(JSON.parse(JSON.stringify(stored))["__proto__"]).toEqual({ $sentry_event_id: "planted", admin: true });
  });
});

describe("capture → PostHog v0 (dual-forward)", () => {
  test("an admitted event forwards as a valid v0 batch that parses back to the same analytics fields", async () => {
    // Two events as @mue/telemetry sends them on capture v1; the second has no id (its forward makes no person).
    const props = { $lib: "mue-telemetry", $release: "api@3", $environment: "prod", "$feature/beta": "v2", "$feature/off": false, amount: 12 };
    const sent = await parseCaptureV1(enc.encode(JSON.stringify({ created_at: new Date(NOW).toISOString(), batch: [
      { event: "checkout", uuid: UUID1, distinct_id: "u1", timestamp: new Date(NOW - 1000).toISOString(), session_id: "s1", properties: props },
      { event: "anon", uuid: "0190f0b6-1111-7000-8000-000000000002", timestamp: new Date(NOW).toISOString(), properties: {} },
    ] })), null, "Bearer k", U("/i/v1/analytics/events"));
    const kept = sent.events.map((e) => {
      const { draft } = draftFromPosthog(e, NOW);
      // The raw id stands in for its hash here, so the forward parses back to the same fields.
      return { event: finishAnalytics(draft, draft.distinct_id, null), anon_hash: null };
    });
    const text = posthogV0Batch(kept, "phc_fwd");
    const json = JSON.parse(text) as { batch: { properties: Record<string, unknown>; distinct_id: string; uuid: string }[] };
    expect(validV0Batch(json)).toBe(true);
    expect(json.batch.length).toBe(2);
    expect(json.batch[0]!.properties).toEqual({ amount: 12, $lib: "mue-telemetry", $release: "api@3", $environment: "prod", $session_id: "s1", "$feature/beta": "v2", "$feature/off": false, $active_feature_flags: ["beta"] });
    expect(json.batch[1]!.distinct_id).toBe(json.batch[1]!.uuid);
    expect(json.batch[1]!.properties["$process_person_profile"]).toBe(false);
    const parsed = await parseCaptureV0(enc.encode(text), "application/json", U("/batch/"));
    expect(parsed.token).toBe("phc_fwd");
    const back = draftFromPosthog(parsed.events[0]!, NOW).draft;
    const first = draftFromPosthog(sent.events[0]!, NOW).draft;
    for (const k of ["uuid", "event", "distinct_id", "session_id", "occurred_at", "release", "environment", "flags"] as const) expect(back[k]).toEqual(first[k]);
  });

  test("validV0Batch refuses what PostHog would", () => {
    const ok = { api_key: "k", batch: [{ event: "e", distinct_id: "d", properties: {} }] };
    expect(validV0Batch(ok)).toBe(true);
    for (const bad of [null, [], {}, { ...ok, api_key: "" }, { ...ok, batch: [] }, { ...ok, batch: [{ event: "", distinct_id: "d", properties: {} }] }, { ...ok, batch: [{ event: "e", properties: {} }] }, { ...ok, batch: [{ event: "e", distinct_id: "d" }] },
      { ...ok, batch: [{ event: "e", distinct_id: "d", properties: {}, timestamp: "nope" }] }, { ...ok, batch: [{ event: "e", distinct_id: "d", properties: {}, uuid: "x" }] }, { ...ok, batch: Array.from({ length: 1001 }, () => ok.batch[0]) }]) {
      expect(validV0Batch(bad)).toBe(false);
    }
  });

  test("inflate is the bounded decompressor", async () => {
    const small = await inflate(await gzip(enc.encode("hello")), "gzip");
    expect(new TextDecoder().decode(small)).toBe("hello");
    expect(await wireCode(inflate(await gzip(new Uint8Array(2000)), "gzip", 1000))).toBe("too_large");
  });
});
