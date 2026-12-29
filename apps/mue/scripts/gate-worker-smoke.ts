// The Worker entry of mue-gate (src/gate/worker.ts) under local workerd: `bunx wrangler@<pinned> dev --local` against a
// throwaway fake Mue. Sends one envelope (it must reach the mock, posted through ctx.waitUntil)
// and a brotli and a zstd body: the gate decodes what the runtime's DecompressionStream has and answers 415 for the
// rest. workerd (wrangler 4.166.0) has "brotli" but not "zstd", so brotli is 200 there and zstd is 415 (the plan's D9
// expected brotli to be missing on Workers; the feature detection decides). Then 50 concurrent envelopes against a
// slow Mue (1.5 s per ingest answer): each must reach Mue or be counted in a drop report, whichever isolate request
// started the post (requests share the gate's queue; Workers forbid awaiting another request's I/O objects, so this
// is where that would show). P2: one PostHog capture (gzip v0 `/batch/`, as posthog-js sends it), one `/flags/?v=2`
// answered at the edge from the config's flags, and one `/v1/m` metrics body (its route name scrubbed). Prints one JSON line; exit 0 = pass, 1 = fail, 3 = skipped (wrangler could not be fetched
// or started: a recorded skip, not a pass).
//
//   TMPDIR=/var/tmp/... bun scripts/gate-worker-smoke.ts
//
// wrangler is fetched by bunx and never added to package.json. Its state and bundle go under TMPDIR (a copy of
// wrangler.toml there points `main` at worker.ts), never into the checkout.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { jsonPayload, serializeEnvelope } from "../src/telemetry/envelope.ts";
import { hexId } from "../src/telemetry/normalize.ts";
import { evaluateAll, validateFlag } from "../src/telemetry/flags.ts";
import { BUCKETS } from "../src/telemetry/metrics.ts";
import { newSecret } from "../src/telemetry/sign.ts";
import { mueIngestMock, type MueMockOptions } from "../test/mue-ingest-mock.ts";

export const WRANGLER_VERSION = "4.166.0";
const APP = join(import.meta.dir, "..");
const KEY = "5".repeat(32);
const FLAGS = [validateFlag({ key: "beta", rollout: 100 }), validateFlag({ key: "split", rollout: 50, variants: [{ key: "a", rollout: 50 }, { key: "b", rollout: 50 }] })];

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
}

async function main(): Promise<{ code: number; result: Record<string, unknown> }> {
  const secret = newSecret();
  const mock: MueMockOptions = {
    gateId: "tg_smoke", secret,
    config: {
      version: "s1",
      projects: [{
        num: 7, slug: "smoke", user_salt: "5a17".repeat(16), keys: [{ public_key: KEY, allowed_origins: [], environment: null }], allowed_origins: [], gate_limits: { key: 600, fingerprint: 100, analytics: 6000 },
        scrub: { keys: [], patterns: [] }, residency: "any", forward: "allowed", flags: FLAGS,
      }],
    },
  };
  const mue = mueIngestMock(mock);
  const upstream = mue.serve();
  const dir = mkdtempSync(join(tmpdir(), "mue-gate-smoke-"));
  const port = freePort();
  const inspector = freePort();
  const toml = readFileSync(join(APP, "src/gate/wrangler.toml"), "utf8").replace(/^main = .*$/m, `main = ${JSON.stringify(join(APP, "src/gate/worker.ts"))}`);
  const vars = { MUE_GATE_UPSTREAM: upstream.url, MUE_GATE_ID: "tg_smoke", MUE_GATE_SECRET: secret };
  writeFileSync(join(dir, "wrangler.toml"), `${toml}\n[vars]\n${Object.entries(vars).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join("\n")}\n`);
  const proc = Bun.spawn(
    ["bunx", `wrangler@${WRANGLER_VERSION}`, "dev", "--local", "--config", join(dir, "wrangler.toml"), "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspector), "--persist-to", join(dir, "state"), "--show-interactive-dev-session=false", "--log-level", "warn"],
    { cwd: dir, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, stdout: "pipe", stderr: "pipe" },
  );
  let log = "";
  for (const s of [proc.stdout, proc.stderr]) void (async () => {
    for await (const c of s as unknown as AsyncIterable<Uint8Array>) log += new TextDecoder().decode(c);
  })();
  const base = `http://127.0.0.1:${port}`;
  const result: Record<string, unknown> = { wrangler: WRANGLER_VERSION };
  try {
    const deadline = Date.now() + 120_000;
    let up = false;
    while (Date.now() < deadline && proc.exitCode === null) {
      try {
        await fetch(`${base}/`);
        up = true;
        break;
      } catch {
        await Bun.sleep(500);
      }
    }
    if (!up) return { code: 3, result: { ...result, skipped: `wrangler dev did not start (exit ${proc.exitCode})`, log: log.slice(-2000) } };

    const event = { event_id: hexId(), timestamp: Date.now() / 1000, platform: "javascript", release: "smoke@1", environment: "ci", exception: { values: [{ type: "SmokeError", value: "from workerd" }] } };
    const env = serializeEnvelope({ header: { event_id: event.event_id, dsn: `http://${KEY}@127.0.0.1:${port}/7` }, items: [{ header: { type: "event" }, payload: jsonPayload(event) }] });
    const auth = { "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${KEY}` };
    const a = await fetch(`${base}/api/7/envelope/`, { method: "POST", headers: { "content-type": "application/x-sentry-envelope", ...auth }, body: env as BodyInit });
    result["envelope"] = a.status;
    const br = await fetch(`${base}/api/7/envelope/`, { method: "POST", headers: { "content-type": "application/x-sentry-envelope", "content-encoding": "br", ...auth }, body: brotliCompressSync(env) as Uint8Array<ArrayBuffer> });
    result["brotli"] = br.status;
    const zs = await fetch(`${base}/api/7/envelope/`, { method: "POST", headers: { "content-type": "application/x-sentry-envelope", "content-encoding": "zstd", ...auth }, body: Bun.zstdCompressSync(env) as Uint8Array<ArrayBuffer> });
    result["zstd"] = zs.status;

    // P2: a posthog-js-style capture (raw gzip, no Content-Encoding), flags at the edge, one metrics body.
    const ph = await fetch(`${base}/batch/`, { method: "POST", headers: { "content-type": "text/plain" }, body: gzipSync(JSON.stringify({ api_key: KEY, batch: [{ event: "$pageview", distinct_id: "smoke-user", properties: { $current_url: "https://app.example/?token=abc" } }] })) });
    result["capture"] = [ph.status, await ph.json()];
    const fl = await fetch(`${base}/flags/?v=2`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: KEY, distinct_id: "smoke-user" }) });
    const flBody = (await fl.json()) as { flags?: Record<string, { enabled: boolean; variant: string | null }> };
    const want2 = await evaluateAll(FLAGS, { distinct_id: "smoke-user" });
    result["flags"] = [fl.status, flBody.flags];
    const flagsOk = fl.status === 200 && FLAGS.every((f) => {
      const got = flBody.flags?.[f.key];
      const v = want2[f.key]!.value;
      return !!got && got.enabled === (v !== false) && got.variant === (typeof v === "string" ? v : null);
    });
    const hist = new Array<number>(BUCKETS).fill(0);
    hist[4] = 2;
    const mt = await fetch(`${base}/v1/m`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` }, body: JSON.stringify({ release: "smoke@1", rows: [{ minute: Math.floor(Date.now() / 60_000) * 60_000, kind: "route", name: "GET /u/ada@example.com", count: 2, errors: 0, sum: 10, max: 6, hist }] }) });
    result["metrics"] = mt.status;
    const until0 = Date.now() + 15_000;
    while ((!mue.analytics().length || !mue.metrics().length) && Date.now() < until0) await Bun.sleep(100);
    result["mue_analytics"] = mue.analytics().map((a) => [a.wire, a.event.event, a.event.props["$current_url"]]);
    result["mue_metrics"] = mue.metrics().flatMap((m) => m.rows.map((r) => r.name));
    const p2Ok = ph.status === 200 && flagsOk && mt.status === 200 && mue.analytics().length === 1 && mue.metrics().length === 1 && mue.metrics()[0]!.rows[0]!.name === "GET /u/[email]";

    const want = br.status === 200 ? 2 : 1;
    const until = Date.now() + 15_000;
    while (mue.events().length < want && Date.now() < until) await Bun.sleep(100);
    result["mue_events"] = mue.events().map((e) => [e.wire, e.event.exception?.values.at(-1)?.type]);
    const firstOk = mue.events().length === want;

    // 50 at once against a slow Mue: every event posted or counted (accepted + upstream_* drops = 50).
    mock.delayMs = 1500;
    const N = 50;
    const one = (i: number) => {
      const e = { ...event, event_id: hexId(), exception: { values: [{ type: `Concurrent${i}Error`, value: "at once" }] } };
      return fetch(`${base}/api/7/envelope/`, { method: "POST", headers: { "content-type": "application/x-sentry-envelope", ...auth }, body: serializeEnvelope({ header: { event_id: e.event_id }, items: [{ header: { type: "event" }, payload: jsonPayload(e) }] }) as BodyInit });
    };
    const statuses = (await Promise.all(Array.from({ length: N }, (_, i) => one(i)))).map((r) => r.status);
    result["concurrent_statuses"] = [...new Set(statuses)];
    const concurrent = () => mue.events().filter((e) => /^Concurrent\d+Error$/.test(e.event.exception?.values.at(-1)?.type ?? "")).length;
    const counted = () => mue.drops().filter((d) => d.source === "gate" && d.reason.startsWith("upstream_")).reduce((n, d) => n + d.count, 0);
    // Drop reports ride the next post at most every 10 s: one more event after that carries them.
    mock.delayMs = 0;
    const until2 = Date.now() + 40_000;
    let nudged = false;
    while (concurrent() + counted() < N && Date.now() < until2) {
      await Bun.sleep(500);
      if (!nudged && Date.now() > until2 - 28_000) {
        nudged = true;
        await one(-1);
      }
    }
    result["concurrent"] = { sent: N, posted: concurrent(), counted: counted(), ingest_posts: mue.requests.filter((r) => r.path === "/v1/telemetry/ingest").length };
    // workerd logs "Cannot perform I/O on behalf of a different request" (and hangs or cancels) when one is shared.
    result["cross_request_io"] = (log.match(/different request/gi) ?? []).length;
    const concurrentOk = statuses.every((s) => s === 200) && concurrent() + counted() === N && result["cross_request_io"] === 0;
    result["unsigned_requests"] = mue.requests.filter((r) => r.status === 401).length;
    const ok = a.status === 200 && (br.status === 200 || br.status === 415) && zs.status === 415 && firstOk && concurrentOk && p2Ok && result["unsigned_requests"] === 0;
    result["ok"] = ok;
    if (!ok) result["log"] = log.slice(-2000);
    return { code: ok ? 0 : 1, result };
  } finally {
    proc.kill();
    await Promise.race([proc.exited, Bun.sleep(5000)]);
    upstream.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { code, result } = await main();
  console.log(JSON.stringify(result));
  process.exit(code);
}
