// PR #298 fix round 1 (M10): the SDK's `/flags?v=2` request ends within 3 s against a gate that never answers, and a 429,
// 503 or failed request is not repeated before its `Retry-After` (or the flags TTL): `flag()` never hangs or hammers.
import { afterAll, describe, expect, test } from "bun:test";
import { analytics, type AnalyticsOptions } from "../src/sdk/telemetry.ts";

const KEY = "0123456789abcdef0123456789abcdef";
const DSN = `https://${KEY}@gate.example.com/7`;

/** Counts `/flags` requests; `respond` decides each answer. */
function gate(respond: () => Response | Promise<Response>) {
  const g = { flags: 0, respond, transport: async (url: string): Promise<Response> => {
    if (new URL(url).pathname !== "/flags") return Response.json({});
    g.flags++;
    return g.respond();
  } };
  return g;
}
/** A `/flags?v=2` answer with one flag. */
const v2 = (key: string, v: boolean | string) => ({ flags: { [key]: { key, enabled: v !== false, variant: typeof v === "string" ? v : null } }, errorsWhileComputingFlags: false });
const mk = (transport: AnalyticsOptions["transport"] | undefined, o: Partial<AnalyticsOptions> = {}) =>
  analytics({ dsn: DSN, release: "r", environment: "e", ...(transport ? { transport } : {}), flushInterval: 60_000, ...o });

// Accepts the connection and never answers.
const silent = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => undefined) });
afterAll(() => void silent.stop(true));

describe("flags: timeout", () => {
  test("a gate that never answers: flag() resolves within ~3 s, to the cached answer or false", async () => {
    // over real fetch (the request is aborted) and over a transport that ignores the signal
    const real = mk(undefined, { dsn: `http://${KEY}@127.0.0.1:${silent.port}/7` });
    let hang = false;
    const g = gate(() => (hang ? new Promise<Response>(() => undefined) : Response.json(v2("beta", "v2"))));
    const cached = mk(g.transport, { flagsTtl: 0 });
    expect(await cached.flag("beta")).toBe("v2");
    hang = true;
    const t = performance.now();
    expect(await Promise.all([real.flag("beta"), cached.flag("beta"), real.flags()])).toEqual([false, "v2", {}]);
    const took = performance.now() - t;
    expect(took).toBeGreaterThan(2500);
    expect(took).toBeLessThan(4500);
  }, 10_000);
});

describe("flags: back-off", () => {
  test("100 flag() calls under a 429 make one request; after its Retry-After it asks again", async () => {
    const g = gate(() => new Response("{}", { status: 429, headers: { "retry-after": "0.2" } }));
    const a = mk(g.transport);
    for (let i = 0; i < 100; i++) expect(await a.flag("beta")).toBe(false);
    expect(g.flags).toBe(1);
    await Bun.sleep(250);
    g.respond = () => Response.json(v2("beta", true));
    expect(await a.flag("beta")).toBe(true);
    expect(g.flags).toBe(2);
  });

  test("a 503 honours its Retry-After; a network failure waits the flags TTL", async () => {
    const unconfigured = gate(() => new Response("{}", { status: 503, headers: { "retry-after": "5" } }));
    const a = mk(unconfigured.transport, { flagsTtl: 0 });
    for (let i = 0; i < 100; i++) await a.flag("beta");
    expect(unconfigured.flags).toBe(1);
    const down = gate(() => Promise.reject(new TypeError("fetch failed")));
    const b = mk(down.transport);
    for (let i = 0; i < 100; i++) expect(await b.flags()).toEqual({});
    expect(down.flags).toBe(1);
  });
});
