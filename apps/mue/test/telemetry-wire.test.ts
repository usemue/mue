// The pure wire modules (src/telemetry/): framing, normalisation, grouping v1, scrubbing, trace headers, signing, and
// hostile input through every parser (TELEMETRY_FUZZ_N scales it; scenario 8 runs 200k).
import { describe, expect, test } from "bun:test";
import { verifySignature } from "../src/server/hooks.ts";
import { categoryOf, eventsToEnvelope, formatDsn, parseDsn, parseEnvelope, parseSentryAuth, payloadJson, rateLimitHeader, serializeEnvelope, WireError } from "../src/telemetry/envelope.ts";
import type { TelemetryEvent } from "../src/telemetry/event.ts";
import { components, culprit, fingerprint, normalizeFilename, normalizeText } from "../src/telemetry/fingerprint.ts";
import { badText, normalizeEvent, safeText, TEXT_CHECKS } from "../src/telemetry/normalize.ts";
import { EMAIL, FILTERED, scrubber, sensitiveKey, truncateIp, withoutUserIds, DENY_KEYS } from "../src/telemetry/scrub.ts";
import { newSecret, signedHeaders } from "../src/telemetry/sign.ts";
import { continueFrom, formatBaggage, outgoingHeaders, parseBaggage, parseSentryTrace, parseTraceparent } from "../src/telemetry/trace.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const T = "4bf92f3577b34da6a3ce929d0e0e4736";
const S = "00f067aa0ba902b7";

describe("envelope framing", () => {
  test("items with and without length; \\r is kept; trailing newline optional", () => {
    const text = `{"event_id":"${"a".repeat(32)}","dsn":"https://k@gate/1"}\n{"type":"event","length":13}\n{"message":1}\n{"type":"attachment"}\nab\r\n{"type":"client_report"}\n{"x":1}`;
    const env = parseEnvelope(enc.encode(text));
    expect(env.header["dsn"]).toBe("https://k@gate/1");
    expect(env.items.map((i) => i.header.type)).toEqual(["event", "attachment", "client_report"]);
    expect(dec.decode(env.items[0]!.payload)).toBe('{"message":1}');
    expect(dec.decode(env.items[1]!.payload)).toBe("ab\r");
    expect(payloadJson(env.items[2]!.payload)).toEqual({ x: 1 });
  });

  test("a length-delimited payload may hold newlines", () => {
    const p = '{"a":"x\\ny"}\n\n';
    const env = parseEnvelope(enc.encode(`{}\n{"type":"attachment","length":${enc.encode(p).length}}\n${p}`));
    expect(dec.decode(env.items[0]!.payload)).toBe(p);
  });

  test("serialise → parse is the identity on items, lengths in bytes", () => {
    const env = { header: { event_id: "b".repeat(32) }, items: [{ header: { type: "event" }, payload: enc.encode('{"message":"héllo"}') }, { header: { type: "x-unknown" }, payload: new Uint8Array([0, 10, 13, 255]) }] };
    const bytes = serializeEnvelope(env);
    const back = parseEnvelope(bytes);
    expect(back.items.map((i) => [i.header.type, [...i.payload]])).toEqual(env.items.map((i) => [i.header.type, [...i.payload]]));
    expect(serializeEnvelope(back)).toEqual(bytes);
  });

  test("malformed envelopes are WireErrors", () => {
    for (const bad of ["", "not json", "[]", '{}\n{"length":3}\nabc', '{}\n{"type":"event","length":99}\nabc', '{}\n{"type":"event","length":-1}\n', '{}\n{"type":"event","length":1.5}\nx']) {
      expect(() => parseEnvelope(enc.encode(bad))).toThrow(WireError);
    }
  });

  test("DSN, auth header, categories, rate-limit header", () => {
    const d = parseDsn("https://abc123@gate.example.com/42");
    expect(d).toEqual({ protocol: "https", publicKey: "abc123", host: "gate.example.com", path: "", projectNum: 42 });
    expect(parseDsn("http://k:secret@localhost:8787/prefix/7").path).toBe("/prefix");
    expect(formatDsn(d)).toBe("https://abc123@gate.example.com/42");
    expect(() => parseDsn("https://gate/42")).toThrow(WireError);
    expect(() => parseDsn("https://k@gate/abc")).toThrow(WireError);
    expect(parseSentryAuth("Sentry sentry_version=7, sentry_client=sentry.javascript.browser/9, sentry_key=abc")).toEqual({ sentry_version: "7", sentry_client: "sentry.javascript.browser/9", sentry_key: "abc" });
    expect(categoryOf("event")).toBe("error");
    expect(categoryOf("client_report")).toBeNull();
    expect(rateLimitHeader([{ seconds: 59.2, categories: ["error"], reason: "key_quota" }])).toBe("60:error:key:key_quota");
  });
});

describe("normalise", () => {
  test("SDK shapes: logentry, bare lists, tag pairs, ISO timestamps; release and environment always present", () => {
    const e = normalizeEvent({
      event_id: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", timestamp: "2026-12-09T10:00:00Z", level: "warn", logentry: { formatted: "hello 42" },
      exception: [{ type: "TypeError", value: "x is undefined", stacktrace: { frames: [{ filename: "app.js", function: "f", lineno: 3, in_app: true }] } }],
      breadcrumbs: [{ message: "clicked", timestamp: 1 }], tags: [["a", "b"], ["c", 1]], contexts: { trace: { trace_id: T, span_id: S } }, unknown: { x: 1 },
    }, 0);
    expect(e.event_id).toBe("a".repeat(32));
    expect(e.timestamp).toBe(Date.parse("2026-12-09T10:00:00Z") / 1000);
    expect(e.level).toBe("warning");
    expect(e.message).toBe("hello 42");
    expect(e.release).toBeNull();
    expect(e.environment).toBe("production");
    expect(e.tags).toEqual({ a: "b", c: "1" });
    expect(e.contexts?.trace).toEqual({ trace_id: T, span_id: S });
    expect((e as unknown as Record<string, unknown>)["unknown"]).toBeUndefined();
    expect(e.exception?.values[0]?.stacktrace?.frames[0]).toEqual({ filename: "app.js", function: "f", lineno: 3, in_app: true });
  });

  test("bounded: deep, wide and long input is cut, never thrown", () => {
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < 1000; i++) deep = (deep["d"] = {}) as Record<string, unknown>;
    const e = normalizeEvent({ extra: { root, big: "x".repeat(100_000), list: Array(10_000).fill(1) }, exception: { values: [{ type: "E", stacktrace: { frames: Array(5000).fill({ function: "f" }) } }] } });
    expect(JSON.stringify(e).length).toBeLessThan(60_000);
    expect(e.exception?.values[0]?.stacktrace?.frames.length).toBe(250);
  });

  test("events → envelope (the gate's dual-forward): one event item per event, parseable, schema-typed fields", () => {
    const ev = normalizeEvent({ message: "hi", release: "v2" });
    const env = parseEnvelope(serializeEnvelope(eventsToEnvelope([ev], "https://k@sentry.example/9")));
    expect(env.header["dsn"]).toBe("https://k@sentry.example/9");
    expect(env.header["event_id"]).toBe(ev.event_id);
    const got = payloadJson(env.items[0]!.payload);
    // The sentry-data-schemas event field types we promise (docs/telemetry-wire.md): hex event_id, numeric timestamp, enum level.
    expect(got["event_id"]).toMatch(/^[0-9a-f]{32}$/);
    expect(typeof got["timestamp"]).toBe("number");
    expect(["fatal", "error", "warning", "info", "debug"]).toContain(got["level"] as string);
    expect(got["release"]).toBe("v2");
    expect(eventsToEnvelope([ev, ev], "https://k@s/1").header["event_id"]).toBeUndefined();
  });
});

describe("text Postgres can keep (H2)", () => {
  test("NUL removed, lone surrogates replaced, a cut never splits a pair; keys too", () => {
    expect(safeText("a\u0000b", 10)).toBe("ab");
    expect(safeText("x\ud800y\udc00", 10)).toBe("x\ufffdy\ufffd");
    expect(safeText("ab😀", 3)).toBe("ab");
    expect(safeText("ab😀", 4)).toBe("ab😀");
    const e = normalizeEvent({ message: "m\u0000", release: "v\ud83d", tags: { "k\u0000": "v\udc00" }, extra: { "\ud800": { deep: "x\u0000" } } });
    const json = JSON.stringify(e);
    expect(json).not.toContain("\\u0000");
    expect(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])|(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i.test(json)).toBe(false);
    expect(e.release).toBe("v\ufffd");
  });
});

describe("H-P4-2a: the string check without the lookbehind regex", () => {
  // The verdict corpus: NUL, lone high and low surrogates at every place, valid pairs, a reversed pair, a NUL between a
  // pair's halves, astral and Latin-1 text, and 5000 seeded random strings over those units.
  const units = ["a", "\u0000", "\ud800", "\udbff", "\udc00", "\udfff", "😀", "é", " "];
  const fixed = ["", "a", "\u0000", "a\u0000b", "\ud800", "x\ud800", "\ud800x", "\udc00", "x\udc00y", "\ud83d\ude00", "\udc00\ud800", "\ud800\u0000\udc00", "\ud800\ud800\udc00", "\ud800\udc00\udc00", "ab😀", `${"x".repeat(79)}\ud800`, "plain ascii text"];
  let seed = 0x2a;
  const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32);
  const corpus = [...fixed, ...Array.from({ length: 5000 }, () => Array.from({ length: Math.floor(rnd() * 9) }, () => units[Math.floor(rnd() * units.length)]).join(""))];

  test("native and regex paths: the same verdict and the same repair on every string (the regex is P3's golden)", () => {
    for (const s of corpus) {
      expect({ s, bad: TEXT_CHECKS.native.bad(s) }).toEqual({ s, bad: TEXT_CHECKS.regex.bad(s) });
      if (TEXT_CHECKS.regex.bad(s)) expect({ s, clean: TEXT_CHECKS.native.clean(s) }).toEqual({ s, clean: TEXT_CHECKS.regex.clean(s) });
    }
    // The four verdicts explore checked, and the module's pick on Bun is the native one.
    expect(["\u0000", "\ud800", "\udc00", "\ud83d\ude00"].map(badText)).toEqual([true, true, true, false]);
    expect(badText).toBe(TEXT_CHECKS.native.bad);
  });

  test("cost row: the native check is ≤ 0.1 µs per 80-character string (best of 5 rounds of 4200 strings × 20)", () => {
    const strings = Array.from({ length: 4200 }, (_, i) => `${"event property value ".repeat(4).slice(0, 76)}${String(i).padStart(4, "0")}`);
    let best = Infinity;
    let hits = 0;
    for (let r = 0; r < 5; r++) {
      const t = performance.now();
      for (let k = 0; k < 20; k++) for (const x of strings) if (TEXT_CHECKS.native.bad(x)) hits++;
      best = Math.min(best, ((performance.now() - t) * 1000) / (strings.length * 20));
    }
    expect(hits).toBe(0);
    expect(best).toBeLessThanOrEqual(0.1);
  });
});

describe("grouping v1", () => {
  const ev = (o: Partial<TelemetryEvent>): TelemetryEvent => ({ ...normalizeEvent({}), ...o });
  const exc = (frames: TelemetryEvent extends never ? never : object[], type = "TypeError", value = "x 1 is undefined") =>
    ev({ exception: { values: [{ type, value, stacktrace: { frames } }] } });

  test("in-app frames, no line numbers: same code path groups, another does not", async () => {
    const a = await fingerprint(exc([{ filename: "/srv/app/src/a.ts", function: "f", lineno: 1, in_app: true }, { filename: "node_modules/x/y.js", function: "lib", in_app: false }]));
    const b = await fingerprint(exc([{ filename: "/home/ci/build/src/a.ts", function: "f", lineno: 99, in_app: true }], "TypeError", "y 2 is undefined"));
    const c = await fingerprint(exc([{ filename: "src/b.ts", function: "f", in_app: true }]));
    expect(a.hash).toBe(b.hash);
    expect(a.hash).not.toBe(c.hash);
    expect(a.hash).toMatch(/^[0-9a-f]{32}$/);
  });

  test("minified bundles without debug IDs fall back to type + normalised value", async () => {
    const a = exc([{ filename: "https://cdn.example/assets/main.3f9a2c1b.js", function: "a", in_app: true }], "TypeError", "id 42 not found");
    expect(components(a)).toEqual(["type:TypeError", "value:id <n> not found"]);
    const b = exc([{ filename: "https://cdn.example/assets/main.77aa2c1b.js", function: "zz", in_app: true }], "TypeError", "id 7 not found");
    expect((await fingerprint(a)).hash).toBe((await fingerprint(b)).hash);
  });

  test("client fingerprints with {{ default }}; message-only events", async () => {
    const base = exc([{ filename: "src/a.ts", function: "f", in_app: true }]);
    expect(components({ ...base, fingerprint: ["{{ default }}", "tenant-x"] })).toEqual([...components(base), "fp:tenant-x"]);
    expect(components({ ...base, fingerprint: ["db-down"] })).toEqual(["fp:db-down"]);
    expect(components(ev({ message: "timeout after 3000ms on 6f1c2d3e-0000-4000-8000-000000000000 at 2026-12-09T10:00:00Z" }))).toEqual(["message:timeout after <n>ms on <uuid> at <ts>"]);
    expect(normalizeText(`user "bob" 0xdeadbeef 12.5`)).toBe("user <str> <hex> <n>");
    expect(normalizeFilename("https://x.io/static/js/app.1a2b3c4d.js?v=1#x")).toBe("static/js/app.<hash>.js");
    expect(culprit(base)).toBe("src/a.ts in f");
  });

  // B21's split between releases: a hash with no digit, or with a `-` or `_`, was read as part of the name.
  test.each<[string, string[]]>([
    ["hex and letters with digits (webpack, Bun)", ["3f9a2c1b", "5d41402a", "4szb0yfq", "3f9a2c1b7d5e60af1b2c"]],
    ["all letters: Bun's", ["cqkjcepy", "sqmfsjtk", "vnxhbrwt"]],
    ["all letters: esbuild's, Vite's", ["BVHSVHOK", "BCWujgDG", "rXmQmLUY", "BMHLEWml"]],
    ["all letters, one vowel or none, or no word", ["qzvkdwxr", "ABCDWXYZ"]],
    ["base64url: Vite's, Rollup's", ["B2_x-9Qa", "DYf_mQCB", "wN_xNKmA", "-pEldfrD", "BArwRho-", "B--2TaWv", "_8ZFwP_x"]],
  ])("a content hash is taken out of a bundle's name: %s", (_, hashes) => {
    for (const h of hashes) for (const name of [`assets/index-${h}.js`, `assets/index.${h}.mjs`, `assets/docs-workspace-${h}.cjs`]) expect(normalizeFilename(`https://cdn.example/${name}`)).toBe(name.replace(h, "<hash>"));
  });

  test("without a URL's host (a server path, `app:///`, a bundler's source name) only letters with a digit are a hash", () => {
    const at = (filename: string) => components(exc([{ filename, function: "f", in_app: true }]));
    for (const from of ["", "/srv/shop/", "app:///", "file:///srv/shop/", "file://host/", "webpack://shop/", "C:\\shop\\"]) {
      expect(normalizeFilename(`${from}src/main-3f9a2c1b.js`)).toMatch(/src\/main-<hash>\.js$/);
      expect(at(`${from}src/main-3f9a2c1b.js`)).toEqual(["type:TypeError", "value:x <n> is undefined"]);
      for (const h of ["cqkjcepy", "BVHSVHOK", "BCWujgDG", "B2_x-9Qa"]) {
        expect(normalizeFilename(`${from}src/main-${h}.js`)).toEndWith(`src/main-${h}.js`);
        expect(at(`${from}src/main-${h}.js`)[1]).toEndWith(`src/main-${h}.js:f`);
      }
    }
    for (const from of ["https://cdn.example/", "http://localhost:3000/", "capacitor://localhost/"]) expect(normalizeFilename(`${from}src/main-cqkjcepy.js`)).toBe("src/main-<hash>.js");
  });

  test("the last words of a name are no hash: an unbundled app's files keep their names, and their frames group", () => {
    const told = [
      "docs-workspace.js", "user-settings.js", "error-messages.js", "call-transcript.js", "app.controller.mjs", "http_dispatcher.cjs", "use-errorBoundary.js",
      "auth-APIProvider.js", "http-error-404.js", "order-line-item2.js", "my_app-v2_final.js", "report-20261223.js", "_baseIndexOf.js", "controller.js", "a-short.js",
      "index-B2_x-9Qa.css",
      "user-findById.js", "orders.getOrderById.js", "api-convertToJson.js", "auth-signInUser.js", "db.connectToDatabase.js", "hooks-useIsMobile.js", "list_sortByDate.js",
      "Object.getPrototypeOf.js", "password-strength.js", "list-symptoms.js", "api-parseJSON.js", "user-getUserId.js", "docs-CHANGELOG.js", "handler-on-keyUp.js",
      "rpc-fromJSON.js", "app-dbConfig.js", "crypto-decrypts.js", "math-symmetry.js", "docs-TEMPLATE.js",
      // A part without a vowel at the start, behind a `-` or `_`, in the middle, at the end.
      "api-jwtUtils.js", "db.pgClient.js", "redis-wsClient.js", "lib_vmRunner.js", "report-pdfMaker.js", "auth-pwdReset.js", "lib-npmFetch.js", "net-grpcCall.js",
      "link-to-wsUrl.js", "app-my_v2Api.js", "api-to-s3Url.js",
      "api-getJwtId.js", "ui-useSwrJs.js", "api-parseJwt.js", "lib-httpsUrl.js",
      // Two of them, no word beside them, small letters or capitals only, a single letter.
      "db-getPgTxn.js", "net-httpGrpc.js", "lib-npmfetch.js", "CLUSTER_ADDSLOTS.js", "chart-getXAxis.js", "models-IRequest.js",
    ];
    for (const name of told) expect(normalizeFilename(`https://app.example/lib/${name}`)).toBe(`lib/${name}`);
    // Two runs of capitals, single letters, one case, a number beside a sign: only the missing host tells these.
    for (const name of [
      ...told,
      "api-parseIDs.js", "api-XMLtoCSV.js", "api-URLtoPDF.js", "api-iOSUtils.js", "ui-plotXvsY.js", "lib-MAXVALUE.js", "seed-2_1Roles.js",
    ]) expect(normalizeFilename(`lib/${name}`)).toBe(`lib/${name}`);
    const at = (filename: string) => components(exc([{ filename, function: "f", in_app: true }]));
    expect(at("src/user-settings.js")).toEqual(["type:TypeError", "frame:src/user-settings.js:f"]);
    expect(at("https://cdn.example/assets/main-cqkjcepy.js")).toEqual(["type:TypeError", "value:x <n> is undefined"]);
  });

  test("a vowel-less abbreviation anywhere in 8 characters of camelCase is no hash", () => {
    const abbreviations = ["aws", "cfg", "cmd", "csv", "gql", "grpc", "https", "jwt", "k8s", "npm", "pg", "pdf", "pkg", "pwd", "s3", "svg", "tcp", "v2", "vm", "ws"];
    const words = ["api", "by", "call", "client", "fetch", "from", "get", "id", "is", "key", "load", "make", "my", "name", "parse", "proxy", "query", "reset", "run", "server", "to", "url", "use", "user", "utils"];
    const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
    const names = new Set<string>();
    for (const x of abbreviations) for (const a of words) {
      for (const n of [x + cap(a), a + cap(x), `${a}-${x}`, `${x}_${a}`]) names.add(n);
      for (const b of words) for (const n of [x + cap(a) + cap(b), a + cap(x) + cap(b), a + cap(b) + cap(x), `${a}-${x}${cap(b)}`, `${a}_${b}${cap(x)}`, `${x}${cap(a)}-${b}`]) names.add(n);
    }
    // Letters and digits without a sign are a hash from 8 on, as before.
    const eight = [...names].filter((n) => n.length === 8 && (/[-_]/.test(n) || !/\d/.test(n)));
    expect(eight.length).toBeGreaterThan(1000);
    const masked = eight.flatMap((n) => ["api-", "db.", "lib_"].map((p) => `https://app.example/src/${p}${n}.js`)).filter((f) => normalizeFilename(f).includes("<hash>"));
    expect(masked).toEqual([]);
  });

  test("two files whose names end in 8-letter words are two groups under v2, for one type and value", async () => {
    const of = async (filename: string) => (await fingerprint(exc([{ filename, function: "f", in_app: true }]), 2)).hash;
    expect(await of("src/password-strength.js")).not.toBe(await of("src/user-findById.js"));
    expect(await of("src/api-parseIDs.js")).not.toBe(await of("src/api-XMLtoCSV.js"));
    expect(await of("src/api-jwtUtils.js")).not.toBe(await of("src/db.pgClient.js"));
  });

  test("a hostile name of 200,000 characters is read in one pass", () => {
    for (const unit of ["-a", "a", "-", "_abcdefgh", "aB", "-aaaaaaaa"]) {
      const t = performance.now();
      for (const from of ["", "https://x.io/"]) normalizeFilename(`${from}${unit.repeat(200_000 / unit.length)}!.js`);
      expect(performance.now() - t).toBeLessThan(200);
    }
  });
});

describe("scrubbing (D12)", () => {
  const s = scrubber();
  test("keys by whole word", () => {
    const deny = new Set(DENY_KEYS);
    for (const k of ["password", "userPassword", "X-API-KEY", "api_key", "SESSION_ID", "csrfToken", "private-key", "Authorization"]) expect(sensitiveKey(k, deny)).toBe(true);
    for (const k of ["author", "authority_name", "passage", "tokenizer_mode", "keyboard"]) expect(sensitiveKey(k, deny)).toBe(false);
  });

  test("values: every built-in credential shape", () => {
    const cases: [string, string][] = [
      ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlX2hlcmU end", `jwt ${FILTERED} end`],
      ["aws AKIAIOSFODNN7EXAMPLE", `aws ${FILTERED}`],
      [`gh ghp_${"a1".repeat(18)}`, `gh ${FILTERED}`],
      ["slack xoxb-123456789012-abcdefghij", `slack ${FILTERED}`],
      ["hook whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", `hook ${FILTERED}`],
      ["Authorization: Bearer abc.def.ghi123", `Authorization: Bearer ${FILTERED}`],
      ["card 4111 1111 1111 1111 ok", `card ${FILTERED} ok`],
      ["not a card 4111 1111 1111 1112", "not a card 4111 1111 1111 1112"],
      ["mail ada@example.com now", `mail ${EMAIL} now`],
      ["https://x.io/cb?code=1&token=abc123&page=2", `https://x.io/cb?code=1&token=${FILTERED}&page=2`],
      ["-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----", FILTERED],
      ["claim Ab3dEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCde", `claim ${FILTERED}`],
    ];
    for (const [input, want] of cases) expect(s.text(input)).toBe(want);
  });

  test("events: headers and cookies dropped, IPs truncated, nested keys filtered, project rules added", () => {
    const e = normalizeEvent({
      message: "login for ada@example.com",
      user: { id: "u1", email: "ada@example.com", ip_address: "203.0.113.77" },
      request: { url: "https://app/x?password=hunter2", headers: { Cookie: "sid=1", Authorization: "Bearer zzz", "X-Forwarded-For": "203.0.113.9, 10.0.0.1", "User-Agent": "ua" }, cookies: { sid: "1" }, env: { REMOTE_ADDR: "2001:db8:abcd:12::1" } },
      extra: { config: { db_password: "pw", nested: [{ apiKey: "k" }] }, note: "plain" },
      tags: { session: "s1", region: "ca" },
      exception: { values: [{ type: "E", value: "tok AKIAIOSFODNN7EXAMPLE", stacktrace: { frames: [{ function: "f", vars: { secret: "s", ok: 1 } }] } }] },
    });
    const out = s.event(e);
    expect(out.message).toBe(`login for ${EMAIL}`);
    expect(out.user).toEqual({ id: "u1", email: EMAIL, ip_address: "203.0.113.0" });
    expect(out.request?.headers).toEqual({ "X-Forwarded-For": "203.0.113.0, 10.0.0.0", "User-Agent": "ua" });
    expect(out.request?.cookies).toBeUndefined();
    expect(out.request?.url).toBe(`https://app/x?password=${FILTERED}`);
    expect(out.request?.env?.["REMOTE_ADDR"]).toBe("2001:db8:abcd::");
    expect(out.extra).toEqual({ config: { db_password: FILTERED, nested: [{ apiKey: FILTERED }] }, note: "plain" });
    expect(out.tags).toEqual({ session: FILTERED, region: "ca" });
    expect(out.exception?.values[0]?.value).toBe(`tok ${FILTERED}`);
    expect(out.exception?.values[0]?.stacktrace?.frames[0]?.vars).toEqual({ secret: FILTERED, ok: 1 });
    expect(e.user?.email).toBe("ada@example.com"); // pure: the input is untouched
    const custom = scrubber({ keys: ["tenant"], patterns: ["ACME-\\d+"], }).event(normalizeEvent({ message: "id ACME-1234", extra: { tenant: "t" } }));
    expect(custom.message).toBe(`id ${FILTERED}`);
    expect(custom.extra).toEqual({ tenant: FILTERED });
    expect(truncateIp("not-an-ip")).toBe(FILTERED);
  });

  test("an address with a port, bracketed or RFC 7239-quoted is truncated, never kept whole", () => {
    expect(truncateIp("203.0.113.77:51234")).toBe("203.0.113.0");
    expect(truncateIp("[2001:db8::1]:443")).toBe("2001:db8:0::");
    expect(truncateIp("[2001:db8::1]")).toBe("2001:db8:0::");
    expect(truncateIp('for="203.0.113.77:4711"')).toBe("203.0.113.0");
    expect(truncateIp('"[2001:db8:cafe::17]:4711"')).toBe("2001:db8:cafe::");
    const out = scrubber().event(normalizeEvent({ user: { ip_address: "203.0.113.77:51234" }, request: { headers: { "X-Forwarded-For": "203.0.113.77:51234, 10.0.0.1", Forwarded: 'for="[2001:db8::1]:443"' } } }));
    expect(JSON.stringify(out)).not.toContain("203.0.113.77");
    expect(out.user?.ip_address).toBe("203.0.113.0");
    expect(out.request?.headers).toEqual({ "X-Forwarded-For": "203.0.113.0, 10.0.0.0", Forwarded: "2001:db8:0::" });
  });

  test("object keys are client text: the value patterns run on them", () => {
    const out = scrubber().value({ "ada@example.com": 1, ["ghp_" + "a1".repeat(18)]: 2, plain: { "bob@example.com": "x" } });
    expect(out).toEqual({ [EMAIL]: 1, [FILTERED]: 2, plain: { [EMAIL]: "x" } });
  });

  test("withoutUserIds: after hashing, the user's id, username and email go; the truncated address stays", () => {
    const e = normalizeEvent({ message: "m", user: { id: "cust-48213", username: "alice.smith", email: "alice@example.com", ip_address: "203.0.113.77" } });
    const out = withoutUserIds(scrubber().event(e));
    const dump = JSON.stringify(out);
    for (const raw of ["cust-48213", "alice.smith", "alice@example.com", "203.0.113.77"]) expect(dump).not.toContain(raw);
    expect(out.user).toEqual({ ip_address: "203.0.113.0" });
    expect(withoutUserIds(normalizeEvent({ message: "m", user: { id: "u1" } })).user).toBeUndefined();
    expect(e.user?.id).toBe("cust-48213"); // pure
  });
});

describe("trace headers", () => {
  test("traceparent, sentry-trace, baggage; traceparent wins", () => {
    expect(parseTraceparent(`00-${T}-${S}-01`)).toEqual({ traceId: T, parentSpanId: S, sampled: true });
    expect(parseTraceparent(`00-${T}-${S}-01-extra`)).toBeNull();
    expect(parseTraceparent(`00-${"0".repeat(32)}-${S}-01`)).toBeNull();
    expect(parseTraceparent(`ff-${T}-${S}-01`)).toBeNull();
    expect(parseSentryTrace(`${T}-${S}`)).toEqual({ traceId: T, parentSpanId: S, sampled: null });
    expect(parseSentryTrace(`${T}-${S}-0`)?.sampled).toBe(false);
    expect(parseBaggage("sentry-release=v%201,other=x;prop=1,bad key=1")).toEqual({ "sentry-release": "v 1", other: "x" });
    const other = "a".repeat(32);
    const h: Record<string, string> = { traceparent: `00-${T}-${S}-01`, "sentry-trace": `${other}-${S}-1`, baggage: formatBaggage({ "sentry-environment": "prod" }) };
    expect(continueFrom((n) => h[n])).toMatchObject({ traceId: T, via: "traceparent", baggage: { "sentry-environment": "prod" } });
    expect(continueFrom((n) => (n === "sentry-trace" ? h[n] : null))).toMatchObject({ traceId: other, via: "sentry-trace" });
    const out = outgoingHeaders(T, S, true, { release: "v1" });
    expect(out).toEqual({ traceparent: `00-${T}-${S}-01`, "sentry-trace": `${T}-${S}-1`, baggage: `sentry-trace_id=${T},sentry-release=v1` });
  });
});

describe("Standard Webhooks signing (WebCrypto) agrees with the server's verifier", () => {
  test("sign here, verify with node:crypto (hooks.ts); tampering, another secret and stale timestamps fail", async () => {
    const secret = newSecret();
    const body = JSON.stringify({ events: [], drops: [] });
    const h = new Headers(await signedHeaders(secret, body));
    expect(verifySignature(secret.slice(6), h, body)).toBe(true);
    expect(verifySignature(secret.slice(6), h, `${body} `)).toBe(false);
    expect(verifySignature(newSecret().slice(6), h, body)).toBe(false);
    const old = new Headers(await signedHeaders(secret, body, { now: Date.now() - 600_000 }));
    expect(verifySignature(secret.slice(6), old, body)).toBe(false);
  });
});

// Hostile input: random bytes, mutated valid inputs and structured junk through every parser. Only WireError may escape
// a parse; normalise, scrub and fingerprint never throw.
describe("hostile input", () => {
  const N = Number(process.env["TELEMETRY_FUZZ_N"] ?? 4000);
  let seed = 0x5eed;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <X>(xs: X[]) => xs[Math.floor(rnd() * xs.length)]!;
  const valid = `{"event_id":"${"a".repeat(32)}"}\n{"type":"event","length":20}\n{"message":"hello!"}\n{"type":"client_report"}\n{"discarded_events":[]}\n`;
  const junk = (): unknown => pick<() => unknown>([
    () => null, () => rnd(), () => "x".repeat(Math.floor(rnd() * 50)), () => [junk(), junk()], () => ({ [pick(["message", "exception", "values", "frames", "request", "user", "headers", "tags", "contexts", "trace", "fingerprint", "level", "timestamp", "length", "type"])]: junk() }),
    () => ({ values: [junk()] }), () => ({ frames: [{ filename: junk(), function: junk(), in_app: junk() }] }), () => -1, () => 1e308, () => "\u0000\ud800",
  ])();
  const mutate = (s: string) => {
    const b = enc.encode(s);
    for (let i = 0; i < 1 + rnd() * 6; i++) b[Math.floor(rnd() * b.length)] = Math.floor(rnd() * 256);
    return b;
  };
  const s = scrubber();

  test(`${N} inputs per parser`, async () => {
    const onlyWire = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        if (!(e instanceof WireError)) throw e;
      }
    };
    for (let i = 0; i < N; i++) {
      const bytes = pick([() => mutate(valid), () => crypto.getRandomValues(new Uint8Array(Math.floor(rnd() * 200))), () => enc.encode(JSON.stringify(junk()) + "\n" + JSON.stringify(junk()))])();
      onlyWire(() => parseEnvelope(bytes));
      const text = dec.decode(bytes);
      onlyWire(() => parseDsn(text));
      parseSentryAuth(text);
      parseTraceparent(text);
      parseSentryTrace(text);
      parseBaggage(text);
      const ev = normalizeEvent(junk());
      s.event(ev);
      s.text(text);
      await fingerprint(ev);
    }
  }, 120_000);
});
