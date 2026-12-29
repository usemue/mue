// A fake upstream for dual-forwarding: records each request's raw bytes, headers and path, and answers 200 (or a
// configured status). Sentry mode answers `{id}`; PostHog mode (B16) answers what PostHog's capture does: `{status: 1}`
// on v0 paths and `{results: {<uuid>: {result: "ok"}}}` on capture v1. In-process `fetch` handler, or a real server on
// port 0.
export interface SinkRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  bytes: Uint8Array;
}

export interface SentrySink {
  fetch(req: Request): Promise<Response>;
  requests: SinkRequest[];
  /** Answer this status from now on (e.g. 500 to test forward failures). */
  status: number;
  /** PostHog mode: every request body parsed as JSON (each forwarded capture body is plain JSON). */
  json(): unknown[];
  serve(): { url: string; stop(): void };
}

export function sentrySinkMock(o: { mode?: "sentry" | "posthog" } = {}): SentrySink {
  const posthog = o.mode === "posthog";
  const sink: SentrySink = {
    requests: [],
    status: 200,
    json: () => sink.requests.map((r) => JSON.parse(new TextDecoder().decode(r.bytes)) as unknown),
    async fetch(req) {
      const url = new URL(req.url);
      const bytes = new Uint8Array(await req.arrayBuffer());
      sink.requests.push({ method: req.method, path: url.pathname + url.search, headers: Object.fromEntries(req.headers), bytes });
      if (!posthog) return Response.json({ id: null }, { status: sink.status });
      if (url.pathname.startsWith("/i/v1/")) {
        let uuids: string[] = [];
        try {
          const b = JSON.parse(new TextDecoder().decode(bytes)) as { batch?: { uuid?: string }[] };
          uuids = (b.batch ?? []).map((e) => String(e.uuid));
        } catch {
          // an unreadable body still gets an answer
        }
        return Response.json({ results: Object.fromEntries(uuids.map((u) => [u, { result: "ok" }])) }, { status: sink.status });
      }
      return Response.json({ status: 1 }, { status: sink.status });
    },
    serve() {
      const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => sink.fetch(r) });
      return { url: `http://127.0.0.1:${s.port}`, stop: () => void s.stop(true) };
    },
  };
  return sink;
}

/** The PostHog sink (B16): `sentrySinkMock` in PostHog mode. */
export const posthogSinkMock = (): SentrySink => sentrySinkMock({ mode: "posthog" });
