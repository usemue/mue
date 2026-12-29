// `boundedInflate` pumps its streams by hand: `pipeThrough` on a request body could end the whole process on Bun 1.3.3.
// Its outcomes, what it leaves behind (the source cancelled, no unhandled rejection: bun test fails on one), and real
// compressed requests over HTTP on the paths that read them: the source-map upload and the gate.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { deflateSync, gzipSync } from "node:zlib";
import { createGate } from "../src/gate/gate.ts";
import { createSession } from "../src/server/auth.ts";
import { buildApp } from "../src/server/http.ts";
import { hexId } from "../src/telemetry/normalize.ts";
import { newSecret } from "../src/telemetry/sign.ts";
import { boundedInflate } from "../src/telemetry/inflate.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { mueIngestMock } from "./mue-ingest-mock.ts";
import { newProject } from "./support/telemetry.ts";

const bytes = (b: Uint8Array | string) => new Uint8Array(Buffer.from(b));
const gz = (b: Uint8Array | string) => bytes(gzipSync(b));
/** Incompressible, so its gzip is as long as it is. */
const noise = (n: number) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i += 65_536) crypto.getRandomValues(b.subarray(i, i + 65_536));
  return b;
};
const DATA = noise(300_000);
const DATA_GZ = gz(DATA);

/** `b` in 64 KB chunks; `idle` then sends nothing more and never closes, as a stalled client does; `gone` breaks off. */
function source(b: Uint8Array, end: "close" | "idle" | "gone" = "close") {
  let at = 0;
  const s = { cancelled: 0, stream: null as unknown as ReadableStream<Uint8Array> };
  s.stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (at < b.length) return c.enqueue(b.subarray(at, (at += 65_536)));
      if (end === "idle") return new Promise(() => {});
      return end === "gone" ? c.error(new Error("client gone")) : c.close();
    },
    cancel() { s.cancelled++; },
  }, { highWaterMark: 0 });
  return s;
}

describe("boundedInflate", () => {
  test("undoes one or several encodings, last applied first; both caps are inclusive", async () => {
    const ok = async (b: Uint8Array, formats: string[], cap: number, rawCap?: number) => {
      const r = await boundedInflate(source(b).stream, formats, cap, rawCap);
      expect("bytes" in r && Buffer.from(r.bytes).equals(Buffer.from(DATA))).toBe(true);
    };
    await ok(DATA, [], DATA.length);
    await ok(DATA_GZ, ["gzip"], DATA.length, DATA_GZ.length);
    await ok(gz(deflateSync(DATA)), ["deflate", "gzip"], 1e6);
    expect(await boundedInflate(source(gz("")).stream, ["gzip"], 100)).toEqual({ bytes: new Uint8Array(0) });
  });

  const bomb = gz(new Uint8Array(50_000_000));
  const failures: [string, Uint8Array, string[], number, number, "too_large" | "malformed"][] = [
    ["plain bytes over the cap", DATA, [], 100_000, 1e6, "too_large"],
    ["one byte over the output cap", DATA_GZ, ["gzip"], DATA.length - 1, 1e6, "too_large"],
    ["one byte over the input cap", DATA_GZ, ["gzip"], 1e6, DATA_GZ.length - 1, "too_large"],
    ["a bomb", bomb, ["gzip"], 1e6, 1e6, "too_large"],
    ["a bomb in a bomb", gz(bomb), ["gzip", "gzip"], 1e6, 1e6, "too_large"],
    ["a few bytes that inflate past the cap", gz(new Uint8Array(5000)), ["gzip"], 1000, 1e6, "too_large"],
    ["not gzip", DATA, ["gzip"], 1e6, 1e6, "malformed"],
    ["a few bytes, not gzip", noise(20), ["gzip"], 1e6, 1e6, "malformed"],
    ["not gzip inside gzip", gz(noise(20)), ["gzip", "gzip"], 1e6, 1e6, "malformed"],
    ["encodings in the wrong order", gz(deflateSync(DATA)), ["gzip", "deflate"], 1e6, 1e6, "malformed"],
  ];
  test.each(failures)("%s: refused, and a client that stays connected is let go", async (_name, b, formats, cap, rawCap, error) => {
    const s = source(b, "idle");
    expect(await boundedInflate(s.stream, formats, cap, rawCap)).toEqual({ error });
    await Bun.sleep(20);
    expect(s.cancelled).toBe(1);
  });

  test("a truncated body, an empty one and a client that breaks off are malformed", async () => {
    for (const s of [source(DATA_GZ.subarray(0, 200_000)), source(new Uint8Array(0)), source(DATA_GZ.subarray(0, 100_000), "gone")]) {
      expect(await boundedInflate(s.stream, ["gzip"], 1e6)).toEqual({ error: "malformed" });
    }
    await Bun.sleep(20);
  });
});

/** `n` requests, `width` at a time: the answers' statuses by the kind of body each sent. */
async function hammer(n: number, width: number, send: (i: number) => { kind: string; url: string; init: RequestInit }): Promise<Record<string, number[]>> {
  const seen: Record<string, Set<number>> = {};
  let i = 0;
  await Promise.all(Array.from({ length: width }, async () => {
    while (i < n) {
      const { kind, url, init } = send(i++);
      const res = await fetch(url, { method: "POST", ...init });
      await res.arrayBuffer();
      (seen[kind] ??= new Set()).add(res.status);
    }
  }));
  return Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, [...v]]));
}

/**
 * Serves `handler` with what ended the process on every request: `.body` is taken, time passes (the upload route waits
 * on its database there) while the bytes arrive, and only then are they read.
 */
const serveLate = (handler: (req: Request) => Response | Promise<Response>) => Bun.serve({
  port: 0,
  async fetch(req) {
    void req.body;
    await Bun.sleep(20);
    return handler(req);
  },
});

describe("compressed requests over HTTP", () => {
  let env: TestEnv;
  beforeAll(async () => {
    process.env["MUE_LOG"] = "0";
    env = await testEnv();
  });
  afterAll(() => env.close());

  test("a body that arrived before it is read", async () => {
    const server = serveLate(async (req) => {
      const r = await boundedInflate(req.body!, ["gzip"], 1e6);
      return new Response(null, { status: "bytes" in r && r.bytes.length === Number(req.headers.get("x-length")) ? 200 : 500 });
    });
    try {
      for (const size of [100, 20_000, 300_000]) {
        const init = { body: gz(DATA.subarray(0, size)), headers: { "x-length": String(size) } };
        expect(await hammer(40, 20, () => ({ kind: "ok", url: server.url.href, init }))).toEqual({ ok: [200] });
      }
    } finally {
      await server.stop(true);
    }
  }, 20_000);

  test("source-map uploads: good, broken and oversized ones at once are each answered", async () => {
    const ada = env.actor("ada");
    const token = await createSession(env.ctx, ada.memberId, "cli");
    await newProject(env, ada, { slug: "web", channel: "general" });
    const app = buildApp(env.ctx);
    const server = serveLate((req) => app.fetch(req));
    const map = JSON.stringify({ version: 3, sources: ["a.ts"], names: [], mappings: "AAAA", sourcesContent: [Buffer.from(DATA).toString("base64")] });
    const good = (i: number) => gz(JSON.stringify({ release: "r1", name: `assets/a${i}.js`, debug_id: hexId(), min_sha256: "a".repeat(64), map }));
    const bomb = gz(new Uint8Array(20 * 1024 * 1024));
    try {
      const url = `${server.url.href}v1/telemetry/projects/web/sourcemaps`;
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "content-encoding": "gzip" };
      expect(await hammer(80, 16, (i) => {
        const [kind, body] = ([["good", good(i)], ["cut", good(i).subarray(0, 100_000)], ["noise", DATA], ["bomb", bomb]] as const)[i % 4]!;
        return { kind, url, init: { headers, body } };
      })).toEqual({ good: [200], cut: [422], noise: [422], bomb: [413] });
    } finally {
      await server.stop(true);
    }
  }, 60_000);

  test("the gate: good, broken and oversized envelopes at once are each answered", async () => {
    const secret = newSecret(), key = "1".repeat(32), upstream = "http://mue.internal";
    const mue = mueIngestMock({
      gateId: "tg_1", secret,
      config: { version: "v1", projects: [{ num: 1, slug: "web", user_salt: "5a17".repeat(16), keys: [{ public_key: key, allowed_origins: [], environment: null }], allowed_origins: [], gate_limits: { key: 6000, fingerprint: 6000, analytics: 6000 }, scrub: { keys: [], patterns: [] }, residency: "any", forward: "allowed" }] },
    });
    const gate = createGate({ MUE_GATE_UPSTREAM: upstream, MUE_GATE_ID: "tg_1", MUE_GATE_SECRET: secret }, { fetch: (req) => mue.fetch(req) });
    const server = serveLate((req) => gate.fetch(req));
    const good = () => {
      const event = { event_id: hexId(), platform: "javascript", exception: { values: [{ type: "TypeError", value: "x is undefined" }] }, extra: { pad: Buffer.from(DATA.subarray(0, 60_000)).toString("base64") } };
      return gz(`{}\n{"type":"event"}\n${JSON.stringify(event)}\n`);
    };
    const bomb = gz(new Uint8Array(20 * 1024 * 1024));
    try {
      const url = `${server.url.href}api/1/envelope/?sentry_key=${key}`;
      expect(await hammer(160, 32, (i) => {
        const [kind, body] = ([["good", good()], ["cut", good().subarray(0, 30_000)], ["noise", DATA], ["bomb", bomb]] as const)[i % 4]!;
        return { kind, url, init: { headers: { "content-encoding": "gzip" }, body } };
      })).toEqual({ good: [200], cut: [400], noise: [400], bomb: [413] });
      await gate.flush();
      expect(mue.events()).toHaveLength(40);
    } finally {
      await server.stop(true);
    }
  }, 60_000);
});
