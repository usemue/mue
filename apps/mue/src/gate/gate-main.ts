#!/usr/bin/env bun
// Provenance: Mue's own Bun entry for the gate (plan D1, "Wire surface (gate)"): environment, Bun.serve, a 10 s drop
// report tick and a graceful stop. Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink)
// source was consulted (A12). The one module under src/gate/ allowed to touch its host (Bun, process): everything it
// imports is Web-only.
import { connectionIp, createGate, type GateEnv } from "./gate.ts";

function need(name: "MUE_GATE_UPSTREAM" | "MUE_GATE_ID" | "MUE_GATE_SECRET"): string {
  const v = process.env[name];
  if (!v) {
    console.error(`mue-gate: ${name} is required (MUE_GATE_UPSTREAM, MUE_GATE_ID, MUE_GATE_SECRET; optional MUE_GATE_FORWARD, MUE_GATE_PORT)`);
    process.exit(2);
  }
  return v;
}

const env: GateEnv = { MUE_GATE_UPSTREAM: need("MUE_GATE_UPSTREAM"), MUE_GATE_ID: need("MUE_GATE_ID"), MUE_GATE_SECRET: need("MUE_GATE_SECRET") };
if (process.env["MUE_GATE_FORWARD"]) env.MUE_GATE_FORWARD = process.env["MUE_GATE_FORWARD"];
let gate: ReturnType<typeof createGate>;
try {
  gate = createGate(env);
} catch (e) {
  console.error(`mue-gate: ${(e as Error).message}`);
  process.exit(2);
}

const port = Number(process.env["MUE_GATE_PORT"] ?? 8787);
// Bodies past 2 MB are refused by Bun before the handler reads them; the handler's own cap (1 MB decompressed) is the rule.
// The connection IP an SDK's `{{auto}}` user IP means: the socket peer, or behind a proxy on this machine its last
// X-Forwarded-For hop (`connectionIp`).
const server = Bun.serve({ port, maxRequestBodySize: 2 * 1024 * 1024, fetch: (req, srv) => gate.fetch(req, undefined, connectionIp(req, srv.requestIP(req)?.address ?? null)) });
// Drop reports reach Mue at least every 10 s even when no event is flowing.
const tick = setInterval(() => void gate.flush(), 10_000);
console.log(`mue-gate listening on :${server.port}`);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(tick);
  await server.stop();
  // Everything queued and every pending drop count goes to Mue before the process ends.
  await gate.flush();
  process.exit(0);
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
