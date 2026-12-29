// A fake Mue for the gate (protocol.ts): checks every request's Standard Webhooks signature and gate ID, serves a
// GateConfig with ETag / 304, records ingest batches, answers IngestAnswer with configurable directives and dedups
// `webhook-id` like the real ingest. P2: batches carry `analytics`, `feedback` and `metrics` lists, counted in the answer. Kept fast: the gate-alone benchmark (B4a) runs against it.
import { verifySignature } from "../src/server/hooks.ts";
import { GATE_CONFIG_PATH, GATE_HEADER, INGEST_PATH, type Directive, type GateConfig, type IngestAnswer, type IngestBatch } from "../src/telemetry/protocol.ts";

export interface MueMockOptions {
  gateId: string;
  secret: string;
  config: GateConfig;
  /** Directives in every answer, by project number (or computed from the batch). */
  directives?: Record<string, Directive> | ((b: IngestBatch) => Record<string, Directive>);
  /** Delay each ingest answer (the gate must not hold the SDK's answer for it). */
  delayMs?: number;
}

export interface MueMock {
  fetch(req: Request): Promise<Response>;
  /** Every request: path, method, status answered. */
  requests: { method: string; path: string; status: number; webhookId: string | null }[];
  /** Accepted (first-seen) ingest batches. */
  batches: IngestBatch[];
  config: GateConfig;
  directives: MueMockOptions["directives"];
  /** Fail the next n ingest POSTs (Infinity: every one) with 503 (with `Retry-After` when given), or as a network failure (before recording them). */
  failIngest(n: number, how?: "503" | "network", retryAfter?: number): void;
  /** Make every config fetch fail with 500 (true) or work again (false). */
  failConfig(on: boolean): void;
  events(): IngestBatch["events"];
  drops(): IngestBatch["drops"];
  /** P2's lists across accepted batches. */
  analytics(): NonNullable<IngestBatch["analytics"]>;
  feedback(): NonNullable<IngestBatch["feedback"]>;
  metrics(): NonNullable<IngestBatch["metrics"]>;
  serve(): { url: string; stop(): void };
}

export function mueIngestMock(opts: MueMockOptions): MueMock {
  const seen = new Map<string, IngestAnswer>();
  let failing = 0;
  let failHow: "503" | "network" = "503";
  let failRetryAfter: number | undefined;
  let configDown = false;
  const m: MueMock = {
    requests: [],
    batches: [],
    config: opts.config,
    directives: opts.directives,
    failIngest(n, how = "503", retryAfter) {
      failing = n;
      failHow = how;
      failRetryAfter = retryAfter;
    },
    failConfig(on) {
      configDown = on;
    },
    events: () => m.batches.flatMap((b) => b.events),
    drops: () => m.batches.flatMap((b) => b.drops),
    analytics: () => m.batches.flatMap((b) => b.analytics ?? []),
    feedback: () => m.batches.flatMap((b) => b.feedback ?? []),
    metrics: () => m.batches.flatMap((b) => b.metrics ?? []),
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.text();
      const answer = async (status: number, res: () => Response) => {
        m.requests.push({ method: req.method, path: url.pathname, status, webhookId: req.headers.get("webhook-id") });
        return res();
      };
      if (req.headers.get(GATE_HEADER) !== opts.gateId || !verifySignature(opts.secret.replace(/^whsec_/, ""), req.headers, body)) return answer(401, () => Response.json({ code: "unsigned" }, { status: 401 }));
      if (req.method === "GET" && url.pathname === GATE_CONFIG_PATH) {
        if (configDown) return answer(500, () => new Response("down", { status: 500 }));
        const etag = `"${m.config.version}"`;
        if (req.headers.get("if-none-match") === etag) return answer(304, () => new Response(null, { status: 304, headers: { etag } }));
        return answer(200, () => Response.json(m.config, { headers: { etag } }));
      }
      if (req.method === "POST" && url.pathname === INGEST_PATH) {
        if (failing > 0) {
          failing--;
          if (failHow === "network") {
            m.requests.push({ method: req.method, path: url.pathname, status: 0, webhookId: req.headers.get("webhook-id") });
            throw new TypeError("fetch failed");
          }
          return answer(503, () => new Response("busy", { status: 503, headers: failRetryAfter ? { "retry-after": String(failRetryAfter) } : {} }));
        }
        if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        const id = req.headers.get("webhook-id")!;
        const prior = seen.get(id);
        if (prior) return answer(200, () => Response.json({ ...prior, duplicate: true }));
        const batch = JSON.parse(body) as IngestBatch;
        m.batches.push(batch);
        const d = typeof m.directives === "function" ? m.directives(batch) : (m.directives ?? {});
        const a: IngestAnswer = { accepted: batch.events.length, stored: batch.events.length, counted: 0, dropped: 0, directives: d };
        const all = (n: number) => ({ accepted: n, stored: n, dropped: 0 });
        if (batch.analytics?.length) a.analytics = all(batch.analytics.length);
        if (batch.feedback?.length) a.feedback = all(batch.feedback.length);
        if (batch.metrics?.length) a.metrics = all(batch.metrics.length);
        seen.set(id, a);
        return answer(200, () => Response.json(a));
      }
      return answer(404, () => new Response("not found", { status: 404 }));
    },
    serve() {
      const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => m.fetch(r) });
      return { url: `http://127.0.0.1:${s.port}`, stop: () => void s.stop(true) };
    },
  };
  return m;
}
