#!/usr/bin/env bun
// Hot-row measurement (council P1 round 1, Fable F7): one crash-loop fingerprint from several gates into the real
// ingest (a throwaway Postgres, the telemetry pool of 4, `lock_timeout 2s`), to see whether per-event issue upserts
// wait on locks long enough to fail batches (55P03 → 500 → `upstream_failed`). Gates are in process (`createGate`,
// their fetch routed to the app), each fed by 32 concurrent SDK requests for SECONDS. Two policies: the default store
// cap (Mue's `fingerprints` directive soon stops every gate sending the hash) and an unreachable one (every event
// reaches the issue row: the worst case). Prints one JSON line. Everything shares one JS thread here (SDK loops, gates,
// Mue), so absolute latencies are pessimistic; compare runs, and read `lock_waiting_backends_avg` (Postgres's view).
//
// `--analytics` (P2, H-P2-1): analytics instead, one hot event name, posted as signed gate batches straight into the
// real ingest: GATES gates × 4 posts in flight each (a gate's MAX_INFLIGHT; 8 × 4 = the 32 connections) of 500 events
// (90 % one name, the rest 10 others, actors from a pool of 10k), for SECONDS. Pass: average lock-waiting telemetry
// backends < 1, no failed batch; the work pool is probed meanwhile (`GET /v1/me` every 200 ms, p99).
//
//   TMPDIR=/var/tmp/... bun scripts/telemetry-hotrow.ts [--gates 8] [--seconds 20] [--analytics]
import { createGate } from "../src/gate/gate.ts";
import { buildApp } from "../src/server/http.ts";
import * as telAdmin from "../src/server/telemetry-admin.ts";
import { jsonPayload, serializeEnvelope } from "../src/telemetry/envelope.ts";
import { hexId } from "../src/telemetry/normalize.ts";
import { stopTestCluster, testEnv } from "../src/testkit.ts";
import { apply } from "../test/support/telemetry.ts";

const arg = (n: string, d: number) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? Number(process.argv[i + 1]) : d;
};
const GATES = arg("gates", 8);
const SECONDS = arg("seconds", 20);
const CONNS = 32;

const q = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]! : null);
const r1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);

const log = (m: string) => console.error(`[hotrow ${new Date().toISOString().slice(11, 19)}] ${m}`);
const env = await testEnv();
const app = buildApp(env.ctx);
const ada = env.actor("ada");
const out: Record<string, unknown> = { gates: GATES, seconds: SECONDS, conns_per_gate: CONNS, telemetry_pool: 4, lock_timeout_ms: 2000 };

if (process.argv.includes("--analytics")) {
  out["mode"] = "analytics";
  out["conns_per_gate"] = 4;
  const slug = "hot-analytics";
  const p = await telAdmin.projectNew(env.ctx, ada, { slug });
  await apply(env, ada, { [`telemetry/${slug}.yaml`]: "gate_limits: { analytics: 100000000 }\nanalytics: { events_per_minute: 100000000 }\n" });
  const g = await telAdmin.gateNew(env.ctx, ada, { projects: [slug] });
  const { signedHeaders } = await import("../src/telemetry/sign.ts");
  const { createSession } = await import("../src/server/auth.ts");
  const token = await createSession(env.ctx, env.snap.byHandle.get("ada")!, "cli");
  const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
  const actors = Array.from({ length: 10_000 }, () => hex(32));
  const names = Array.from({ length: 10 }, (_, i) => `event_${i}`);
  const batchOf = () => JSON.stringify({
    events: [], drops: [],
    analytics: Array.from({ length: 500 }, () => ({
      project: p.project.num, key: p.key.public_key, wire: "posthog",
      event: {
        uuid: crypto.randomUUID(), event: Math.random() < 0.9 ? "$pageview" : names[Math.floor(Math.random() * 10)], distinct_hash: actors[Math.floor(Math.random() * actors.length)],
        session_id: null, occurred_at: Date.now(), release: "hot@1", environment: "bench", trace_id: null, flags: {}, props: { $current_url: "https://app.test/home", $browser: "Chrome" },
      },
    })),
  });
  const ingest: { ms: number; status: number }[] = [];
  const probes: number[] = [];
  let lockWaits = 0;
  let samples = 0;
  const flag = { on: true };
  const sampler = (async () => {
    while (flag.on) {
      const [r] = await env.sql<{ n: string }[]>`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
      lockWaits += Number(r!.n);
      samples++;
      await Bun.sleep(50);
    }
  })();
  const prober = (async () => {
    while (flag.on) {
      const t = performance.now();
      await app.fetch(new Request("http://test/v1/me", { headers: { authorization: `Bearer ${token}` } }));
      probes.push(performance.now() - t);
      await Bun.sleep(200);
    }
  })();
  log(`analytics: sending`);
  const until = performance.now() + SECONDS * 1000;
  let sent = 0;
  const cpu0 = process.cpuUsage();
  await Promise.all(Array.from({ length: GATES * 4 }, async () => {
    while (performance.now() < until) {
      const body = batchOf();
      const t = performance.now();
      const res = await app.fetch(new Request("http://test/v1/telemetry/ingest", {
        method: "POST", headers: { "content-type": "application/json", "mue-gate-id": g.id, ...(await signedHeaders(g.secret, body)) }, body,
      }));
      ingest.push({ ms: performance.now() - t, status: res.status });
      if (res.ok) await res.json();
      else await res.text();
      sent += 500;
    }
  }));
  const cpu = process.cpuUsage(cpu0);
  flag.on = false;
  await sampler;
  await prober;
  const [stored] = await env.tsql<{ n: string }[]>`select count(*) as n from telemetry.analytics_events where project_id = ${p.project.id}`;
  const [rolled] = await env.tsql<{ n: number }[]>`select coalesce(sum(events), 0)::float8 as n from telemetry.analytics_hourly where project_id = ${p.project.id}`;
  const ms = ingest.map((x) => x.ms);
  out["analytics"] = {
    sent, stored: Number(stored!.n), rolled_up: rolled!.n, batches: ingest.length, events_per_batch: 500,
    ingest_status: Object.fromEntries([...new Set(ingest.map((x) => x.status))].map((s) => [s, ingest.filter((x) => x.status === s).length])),
    ingest_ms: { p50: r1(q(ms, 0.5)), p99: r1(q(ms, 0.99)), max: r1(ms.length ? Math.max(...ms) : null) },
    ev_per_s: Math.round(Number(stored!.n) / SECONDS), ev_per_cpu_s: Math.round(Number(stored!.n) / ((cpu.user + cpu.system) / 1e6)),
    lock_waiting_backends_avg: r1(samples ? lockWaits / samples : 0), lock_samples: samples,
    work_pool_probe_ms: { p50: r1(q(probes, 0.5)), p99: r1(q(probes, 0.99)), samples: probes.length },
    upstream_failed: ingest.filter((x) => x.status !== 200).length,
    pass: (samples ? lockWaits / samples : 0) < 1 && ingest.every((x) => x.status === 200) && Number(stored!.n) === sent,
  };
  console.log(JSON.stringify(out));
  await env.close();
  stopTestCluster();
  process.exit(0);
}

for (const [name, policy] of [["default_store_cap", ""], ["no_store_cap", "store_per_minute: 1000000\n"]] as const) {
  const slug = `hot-${name.replace(/_/g, "-")}`;
  const p = await telAdmin.projectNew(env.ctx, ada, { slug });
  await apply(env, ada, { [`telemetry/${slug}.yaml`]: `gate_limits: { key: 100000000, fingerprint: 100000000 }\n${policy}` });
  const g = await telAdmin.gateNew(env.ctx, ada, { projects: [slug] });
  const ingest: { ms: number; status: number }[] = [];
  const gates = Array.from({ length: GATES }, () => createGate({ MUE_GATE_UPSTREAM: "http://test", MUE_GATE_ID: g.id, MUE_GATE_SECRET: g.secret }, {
    fetch: async (req) => {
      const t = performance.now();
      // As over a network: the gate's 10 s timeout aborts its wait (Mue may still commit the batch).
      const res = await Promise.race([
        Promise.resolve(app.fetch(req)),
        new Promise<never>((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true })),
      ]).catch((e) => {
        ingest.push({ ms: performance.now() - t, status: 0 });
        throw e;
      });
      if (new URL(req.url).pathname === "/v1/telemetry/ingest") ingest.push({ ms: performance.now() - t, status: res.status });
      return res;
    },
  }));
  // Postgres's own view: telemetry backends waiting on a lock, sampled every 50 ms.
  let lockWaits = 0;
  let samples = 0;
  const sampling = { on: true };
  const sampler = (async () => {
    while (sampling.on) {
      const [r] = await env.sql<{ n: string }[]>`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
      lockWaits += Number(r!.n);
      samples++;
      await Bun.sleep(50);
    }
  })();
  const body = () => {
    const e = { event_id: hexId(), timestamp: Date.now() / 1000, platform: "javascript", release: "hot@1", environment: "bench", exception: { values: [{ type: "TypeError", value: "crash loop: cannot read properties of undefined" }] } };
    return serializeEnvelope({ header: { event_id: e.event_id }, items: [{ header: { type: "event" }, payload: jsonPayload(e) }] }) as BodyInit;
  };
  log(`${name}: sending`);
  const until = performance.now() + SECONDS * 1000;
  let sent = 0;
  await Promise.all(gates.flatMap((gate) => Array.from({ length: CONNS }, async () => {
    while (performance.now() < until) {
      sent++;
      await gate.fetch(new Request(`https://gate.test/api/${p.project.num}/envelope/`, { method: "POST", headers: { "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${p.key.public_key}` }, body: body() }));
    }
  })));
  log(`${name}: sent ${sent}, flushing`);
  for (const gate of gates) await gate.flush();
  sampling.on = false;
  await sampler;
  const [iss] = await env.tsql<{ events: string }[]>`select coalesce(sum(events), 0) as events from telemetry.error_issues where project_id = ${p.project.id}`;
  const drops = await env.tsql<{ source: string; reason: string; n: string }[]>`
    select source, reason, sum(count) as n from telemetry.ingest_drops where project_id = ${p.project.id} group by 1, 2 order by 1, 2`;
  const ms = ingest.map((x) => x.ms);
  out[name] = {
    sent, accepted_by_mue: Number(iss?.events ?? 0), ingest_posts: ingest.length,
    ingest_status: Object.fromEntries([...new Set(ingest.map((x) => x.status))].map((s) => [s, ingest.filter((x) => x.status === s).length])),
    ingest_ms: { p50: r1(q(ms, 0.5)), p99: r1(q(ms, 0.99)), max: r1(ms.length ? Math.max(...ms) : null) },
    lock_waiting_backends_avg: r1(samples ? lockWaits / samples : 0), lock_samples: samples,
    drops: Object.fromEntries(drops.map((d) => [`${d.source}/${d.reason}`, Number(d.n)])),
  };
}
console.log(JSON.stringify(out));
await env.close();
stopTestCluster();
