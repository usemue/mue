// Provenance: the Workers module entry shape (`export default { fetch(request, env, ctx) }`, `ctx.waitUntil`) from the
// public Cloudflare Workers runtime API; Mue's own code otherwise (plan D1, S1). Written for Mue; no FSL (Sentry
// server, Relay, sentry-cli) or PolyForm (Bugsink) source was consulted (A12). Web APIs only.
import { createGate, type Gate, type GateEnv, type WaitUntil } from "./gate.ts";

// One gate per isolate, built on the first request: `env` only exists then. Its caches and buckets are per isolate
// and approximate; Mue's directives make the caps global (D3).
let gate: Gate | null = null;

export default {
  fetch(req: Request, env: GateEnv, ctx: WaitUntil): Promise<Response> {
    // An isolate's memory is small: half the Bun entry's queue. Cloudflare sets `cf-connecting-ip` (an SDK's `{{auto}}` user IP).
    gate ??= createGate(env, { maxQueueBytes: 16 * 1024 * 1024 });
    return gate.fetch(req, ctx, req.headers.get("cf-connecting-ip"));
  },
};
