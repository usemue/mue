#!/usr/bin/env bun
// The v0 refusal probe (P3 step 0, H-P2-3): does a sender send again what the gate refused? Each sender is pointed at a
// gate (`createGate` in process, a fake Mue upstream) behind a recorder that reads every POST's events (`seq`
// properties) before the gate answers. Two refusals each: a 1001-event batch (`too_many_events`) and a body over 1 MB
// (`too_large`). Senders: a raw one (one POST to `/batch/` each, no retry), posthog-js (Chromium, its default batching)
// and posthog-python (its defaults, and `flush_at` 1001 to make one 1001-event batch; 8.x posts to the v1 path). A
// sender "resends" when a `seq` of a refused request arrives again in a later request. Prints one JSON document: per
// sender and case the requests (path, status, events, bytes), whether it resent, and the gate's drop rows for it.
//
//   TMPDIR=/var/tmp/... bun scripts/telemetry-v0-probe.ts [--only raw|posthog-js|posthog-python]
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createGate } from "../src/gate/gate.ts";
import { decodeV0, MAX_ANALYTICS_EVENTS } from "../src/telemetry/posthog.ts";
import type { GateConfig } from "../src/telemetry/protocol.ts";
import { newSecret } from "../src/telemetry/sign.ts";
import { mueIngestMock } from "../test/mue-ingest-mock.ts";
import { runPosthogBurst } from "../test/telemetry-mock.ts";

const TMP = process.env["TMPDIR"];
if (!TMP || TMP.startsWith("/tmp")) throw new Error("set TMPDIR to a directory outside /tmp (the tmpfs is small)");
mkdirSync(join(TMP, "v0-probe"), { recursive: true });

const KEY = "0a".repeat(16);
const creds = { gateId: "tg_v0probe", secret: newSecret() };
const config: GateConfig = {
  version: "v0probe",
  projects: [{
    num: 1, slug: "probe", user_salt: "5a17".repeat(16), keys: [{ public_key: KEY, allowed_origins: [], environment: null }], allowed_origins: [],
    gate_limits: { key: 1e9, fingerprint: 1e9, analytics: 1e9 }, scrub: { keys: [], patterns: [] }, residency: "any", forward: "allowed", flags: [],
  }],
};
const mue = mueIngestMock({ ...creds, config });
const gate = createGate({ MUE_GATE_UPSTREAM: "http://mue.probe", MUE_GATE_ID: creds.gateId, MUE_GATE_SECRET: creds.secret }, { fetch: (r) => mue.fetch(r), warn: () => {} });

interface Seen { path: string; status: number; bytes: number; events: number | null; seqs: number[] }
let seen: Seen[] = [];
const server = Bun.serve({
  port: 0, hostname: "127.0.0.1", maxRequestBodySize: 64 * 1024 * 1024,
  async fetch(req) {
    const url = new URL(req.url);
    const bytes = new Uint8Array(await req.arrayBuffer());
    const res = await gate.fetch(new Request(req.url, { method: req.method, headers: req.headers, body: req.method === "GET" || req.method === "HEAD" ? null : bytes }), undefined, "127.0.0.1");
    if (req.method === "POST") {
      let events: number | null = null;
      let seqs: number[] = [];
      try {
        const body = (await decodeV0(bytes, req.headers.get("content-type"), url)) as unknown;
        const list = Array.isArray(body) ? body : body && typeof body === "object" && Array.isArray((body as { batch?: unknown }).batch) ? (body as { batch: unknown[] }).batch : [body];
        events = list.length;
        seqs = list.flatMap((e) => (typeof (e as { properties?: { seq?: unknown } })?.properties?.seq === "number" ? [(e as { properties: { seq: number } }).properties.seq] : []));
      } catch {
        // unreadable here too (the recorder's own 4 MB guard): events unknown
      }
      seen.push({ path: url.pathname, status: res.status, bytes: bytes.byteLength, events, seqs });
    }
    return res;
  },
});
const host = `http://127.0.0.1:${server.port}`;

const dropsNow = () => Object.fromEntries(Object.entries(mue.drops().filter((d) => d.source === "gate" && d.category === "analytics").reduce<Record<string, number>>((m, d) => {
  m[`${d.project}/${d.reason}`] = (m[`${d.project}/${d.reason}`] ?? 0) + d.count;
  return m;
}, {})));

/** One case: what the sender sent, what the gate refused, whether a refused event came again, and the drop rows it made. */
async function probe(sender: string, kase: string, drive: () => Promise<unknown>) {
  console.error(`[v0-probe] ${sender}: ${kase}`);
  seen = [];
  const before = dropsNow();
  const driver = await drive();
  await gate.flush();
  const after = dropsNow();
  const counted = Object.fromEntries(Object.entries(after).map(([k, n]) => [k, n - (before[k] ?? 0)]).filter(([, n]) => n));
  const refused = seen.filter((s) => s.status === 413);
  const refusedSeqs = new Set(refused.flatMap((s) => s.seqs));
  const later = seen.slice(seen.indexOf(refused[0]!) + 1);
  const resentSeqs = refused.length ? new Set(later.flatMap((s) => s.seqs).filter((q) => refusedSeqs.has(q))) : new Set<number>();
  const stored = seen.filter((s) => s.status === 200).reduce((n, s) => n + (s.events ?? 0), 0);
  return {
    sender, case: kase, driver, requests: seen.map(({ seqs: _, ...s }) => s), refused_requests: refused.length, refused_events: refused.reduce((n, s) => n + (s.events ?? 0), 0),
    resent: resentSeqs.size > 0, refused_events_sent_again: resentSeqs.size, events_answered_200: stored, gate_drops: counted,
  };
}

const raw = (events: unknown[]) => fetch(`${host}/batch/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ api_key: KEY, batch: events }) }).then(async (r) => (await r.arrayBuffer(), r.status));
const ev = (i: number, blob = 0) => ({ event: "probe", distinct_id: "d1", properties: { seq: i, ...(blob ? { blob: Buffer.from(crypto.getRandomValues(new Uint8Array(blob))).toString("base64").slice(0, blob) } : {}) } });
const base = { host, key: KEY, release: "probe@1", environment: "probe", distinctId: "probe-user", event: "probe", tmp: join(TMP, "v0-probe") };

const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : undefined;
// posthog-js first: run after the in-process raw sender's > 1 MB POST, its own > 1 MB POST to this server stalled (seen
// every time, not investigated further).
const cases: [string, string, () => Promise<unknown>][] = [
  ["posthog-js", "1001 events", () => runPosthogBurst("posthog-js", { ...base, count: MAX_ANALYTICS_EVENTS + 1, blob: 0 })],
  ["posthog-js", "> 1 MB body", () => runPosthogBurst("posthog-js", { ...base, count: 100, blob: 16_000 })],
  ["raw", "1001 events", () => raw(Array.from({ length: MAX_ANALYTICS_EVENTS + 1 }, (_, i) => ev(i)))],
  ["raw", "> 1 MB body", () => raw(Array.from({ length: 400 }, (_, i) => ev(i, 3_000)))],
  ["posthog-python", "1001 events (defaults)", () => runPosthogBurst("posthog-python", { ...base, count: MAX_ANALYTICS_EVENTS + 1, blob: 0 })],
  ["posthog-python", "1001 events (flush_at 1001)", () => runPosthogBurst("posthog-python", { ...base, count: MAX_ANALYTICS_EVENTS + 1, blob: 0, flushAt: MAX_ANALYTICS_EVENTS + 1 })],
  ["posthog-python", "> 1 MB body (defaults)", () => runPosthogBurst("posthog-python", { ...base, count: 100, blob: 12_000 })],
];
const out: unknown[] = [];
for (const [sender, kase, drive] of cases) if (!only || sender === only) out.push(await probe(sender, kase, drive));
console.log(JSON.stringify({ probe: "v0 refusals", gate: "createGate in process", results: out }, null, 2));
process.exit(0);
