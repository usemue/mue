// The HTTP client shared by the CLI and the host wrapper. Every mutation sends an Idempotency-Key.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fillPath, route, type RouteId } from "../schema/routes.ts";
import type { Client as Telemetry } from "../sdk/telemetry.ts";
import { VERSION } from "../version.ts";
import { releaseFromHeaders, type Release } from "./update-notice.ts";

export interface CliConfig {
  server: string;
  token?: string;
  /** A lead run's wake (`MUE_LEAD_WAKE`, set by its wrapper, or on file beside its pass, `mue redeem`): sent with the agent's session so its posts count as that wake's. */
  leadWake?: string;
  /** The work claim whose token this is, on its cloud computer (`mue redeem`). */
  claim?: string;
}

export const CONFIG_DIR = process.env["MUE_CONFIG_DIR"] ?? `${process.env["XDG_CONFIG_HOME"] ?? `${process.env["HOME"]}/.config`}/mue`;
export const CONFIG_FILE = `${CONFIG_DIR}/config.json`;

export function loadConfig(): CliConfig {
  const server = process.env["MUE_SERVER"];
  const file = existsSync(CONFIG_FILE) ? (JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as CliConfig) : null;
  // A claim token (the agent's) wins over the CLI login: claim-scoped writes are fenced by it.
  const claimFile = process.env["MUE_CLAIM_TOKEN_FILE"];
  // A configured claim token that is missing fails closed: never fall back to a person's login.
  if (claimFile && !existsSync(claimFile)) throw new Error(`claim token file ${claimFile} is gone: the claim ended, stop`);
  const claimToken = claimFile ? readFileSync(claimFile, "utf8").trim() : undefined;
  const token = claimToken ?? process.env["MUE_TOKEN"] ?? file?.token;
  // A pass on file (`mue redeem`) names its own wake.
  const leadWake = process.env["MUE_LEAD_WAKE"] || (token && token === file?.token ? file.leadWake : undefined);
  return { server: server ?? file?.server ?? "http://localhost:7420", ...(token ? { token } : {}), ...(leadWake ? { leadWake } : {}), ...(token && token === file?.token && file.claim ? { claim: file.claim } : {}) };
}

export function saveConfig(c: CliConfig): void {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2), { mode: 0o600 });
}

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly problem: Record<string, unknown>) {
    super(String(problem["title"] ?? `HTTP ${status}`));
  }
  get code(): string {
    return String(this.problem["code"] ?? "error");
  }
}

/** What a refusal says: its code and reason, what was wrong with the input, `more` (the caller's own lines), what to try. */
export function refusalLines(e: ApiError, more: string[] = []): string[] {
  const p = e.problem as { missing?: string[]; invalid?: { path: string; message: string }[]; try?: string };
  return [`${e.code}: ${e.message}`, ...(p.missing ?? []).map((m) => `  missing ${m}`), ...(p.invalid ?? []).map((i) => `  ${i.path}: ${i.message}`), ...more, ...(p.try ? [`try: ${p.try}`] : [])];
}

/**
 * Mue's own telemetry in the CLI (ADR 0018, D13): only with `MUE_TELEMETRY_DSN`, and the SDK is loaded only then (no DSN:
 * nothing loaded, nothing sent). One trace per invocation, continuing `TRACEPARENT`/`SENTRY_TRACE` when a parent set
 * them, and exported into `process.env` for the processes this CLI spawns (given it explicitly: Bun hands a child the
 * environment the process started with).
 */
let self: Promise<Telemetry | null> | undefined;
export function selfTelemetry(): Promise<Telemetry | null> {
  return (self ??= (async () => {
    const dsn = process.env["MUE_TELEMETRY_DSN"];
    if (!dsn) return null;
    try {
      const { init } = await import("../sdk/telemetry.ts");
      const t = init({ dsn, release: VERSION, environment: process.env["MUE_ENV"] || "production" });
      Object.assign(process.env, t.childEnv());
      return t;
    } catch (e) {
      // A bad DSN never stops the CLI.
      console.error(`mue: MUE_TELEMETRY_DSN ignored: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  })());
}

export class Client {
  /** `traceparent`, `sentry-trace` and `baggage` for each request, when Mue's own telemetry is on. */
  traceHeaders?: () => Record<string, string>;
  /** The server's release, as its last /v1 answer named it (X-Mue-Version and its siblings); null until one did. */
  release: Release | null = null;

  constructor(public readonly server: string, public token: string | undefined, private readonly leadWake?: string) {}

  /** The credentials every request carries: the token, and a lead run's wake beside it (and the trace, when on). */
  private auth(headers: Record<string, string>): Record<string, string> {
    if (this.token) headers["authorization"] = `Bearer ${this.token}`;
    if (this.leadWake) headers["mue-lead-wake"] = this.leadWake;
    headers["x-mue-client-version"] = VERSION;
    if (this.traceHeaders) Object.assign(headers, this.traceHeaders());
    return headers;
  }

  async call<T = any>(id: RouteId, params: Record<string, string> = {}, body?: unknown, query?: Record<string, string | undefined>, opts: { key?: string; signal?: AbortSignal } = {}): Promise<T> {
    const r = route(id);
    const url = new URL(fillPath(r.path, params), this.server);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
    const headers = this.auth({ "content-type": "application/json" });
    if (r.method !== "GET") headers["idempotency-key"] = opts.key ?? crypto.randomUUID();
    // Every call is bounded; long-polls pass their own longer signal.
    const signal = opts.signal ?? AbortSignal.timeout(30_000);
    const res = await fetch(url, { method: r.method, headers, ...(r.method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }), signal });
    this.release = releaseFromHeaders(res.headers) ?? this.release;
    const text = await res.text();
    const json = text ? JSON.parse(text) : {};
    if (!res.ok) throw new ApiError(res.status, json);
    return json as T;
  }

  /** Upload a file's bytes for one thread, or a new thread in a channel (ADR 0011): what that post or reply then carries by ID. */
  async upload(name: string, mime: string, bytes: Uint8Array, target: { thread: string } | { channel: string }): Promise<{ id: string; name: string; mime: string; size: number }> {
    const headers = this.auth({ "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(name), "x-file-type": mime });
    const url = new URL(route("files.upload").path, this.server);
    for (const [k, v] of Object.entries(target)) url.searchParams.set(k, v);
    const res = await fetch(url, { method: "POST", headers, body: bytes as Uint8Array<ArrayBuffer>, signal: AbortSignal.timeout(300_000) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, json as Record<string, unknown>);
    return json as { id: string; name: string; mime: string; size: number };
  }

  /** A route whose body is already encoded bytes (a gzip JSON source-map upload): its JSON answer. */
  async send<T = any>(id: RouteId, params: Record<string, string>, bytes: Uint8Array, headers: Record<string, string>): Promise<T> {
    const r = route(id);
    const res = await fetch(new URL(fillPath(r.path, params), this.server), { method: r.method, headers: this.auth(headers), body: bytes as Uint8Array<ArrayBuffer>, signal: AbortSignal.timeout(300_000) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, json as Record<string, unknown>);
    return json as T;
  }

  /** A file's bytes from a GET route that answers with them (files.get, claims.files.get). */
  async download(id: "files.get" | "claims.files.get", params: Record<string, string>): Promise<Uint8Array> {
    const headers = this.auth({});
    const res = await fetch(new URL(fillPath(route(id).path, params), this.server), { headers, signal: AbortSignal.timeout(300_000) });
    if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => ({}))) as Record<string, unknown>);
    return new Uint8Array(await res.arrayBuffer());
  }
}
