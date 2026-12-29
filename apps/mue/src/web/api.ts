// The web client: same routes as the CLI. Cookie session; every mutation sends an Idempotency-Key.
import { createEffect, createSignal, type Resource } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { fillPath, route, type RouteId } from "../schema/routes.ts";
import { kept } from "./resource.ts";
import type { Analytics, Client as Telemetry } from "../sdk/telemetry.ts";

export class ApiError extends Error {
  constructor(public status: number, public problem: Record<string, any>) {
    super(String(problem["title"] ?? `HTTP ${status}`));
  }
}

/** randomUUID needs a secure context; the LAN dev server is plain HTTP. */
function requestKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Mue's own telemetry (ADR 0018, D13): started when the server's `me` names a public DSN, the SDK loaded only then. Its
 * trace headers ride on every api() call, which only ever goes to this origin, the API's.
 */
let traceHeaders: () => Record<string, string> = () => ({});
let telemetry: Promise<Telemetry | null> | null = null;
/** Mue's own analytics (plan telemetry-p2, step 6), on the same DSN: identified by the member's id, never a name. */
let analyticsClient: Analytics | null = null;
export function startTelemetry(t: { dsn: string; release: string; environment: string }, memberId?: string | null): Promise<Telemetry | null> {
  return (telemetry ??= import("../sdk/telemetry.ts").then(({ init, analytics }) => {
    const client = init(t);
    traceHeaders = () => client.traceHeaders();
    let storage: Storage | undefined;
    try {
      storage = localStorage;
    } catch {
      // storage refused: the anonymous id lives for this page
    }
    analyticsClient = analytics({ ...t, ...(storage ? { storage } : {}) });
    if (memberId) analyticsClient.identify(memberId);
    return client;
  }).catch((e: unknown) => {
    // A bad DSN (or a failed chunk load) leaves the page as it is, uninstrumented.
    console.error("telemetry off:", e);
    return null;
  }));
}
/** Report what a render error boundary caught (nothing when telemetry is off). */
export const reportError = (err: unknown) => void telemetry?.then((c) => c?.captureException(err, { handled: false }));
/** One analytics event of Mue's own web (nothing when telemetry is off). */
export const track = (event: string, props?: Record<string, unknown>) => void telemetry?.then(() => analyticsClient?.track(event, props));

export async function api<T = any>(id: RouteId, params: Record<string, string> = {}, body?: unknown, query?: Record<string, string | undefined>): Promise<T> {
  // While the SDK loads, calls wait for it, so every call after `me` carries the trace.
  if (telemetry) await telemetry;
  const r = route(id);
  const url = new URL(fillPath(r.path, params), location.origin);
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, v);
  const res = await fetch(url, {
    method: r.method,
    credentials: "same-origin",
    headers: { ...traceHeaders(), ...(r.method === "GET" ? {} : { "content-type": "application/json", "idempotency-key": requestKey() }) },
    ...(r.method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) throw new ApiError(res.status, json);
  if (r.method !== "GET") actedAt = performance.now();
  return json as T;
}

/** When this tab last changed something: its own change shows at once, ahead of any grouping. */
let actedAt = -Infinity;
/** Whether live changes arriving now may be this tab's own action: the server names them within about a second. */
export const justActed = () => performance.now() - actedAt < 1_500;

/** Bumped when the server says something changed; pages refetch on it (invalidate-and-refetch). */
/** `spend`: huddles whose only change is their swarm's spend (refetch the swarm card alone). */
const [changes, setChanges] = createSignal({ n: 0, threads: [] as string[], channels: [] as string[], spend: [] as string[], config: false, inbox: false, content: false, ops: false, all: false });
export { changes };
const [online, setOnline] = createSignal(false);
export { online };

let everConnected = false;
let pending: { threads: Set<string>; channels: Set<string>; spend: Set<string>; config: boolean; inbox: boolean; content: boolean; ops: boolean } | null = null;
/** A hidden tab (another tab in front, a minimised window) refetches nothing: it holds what it missed until it is shown. */
let missed = false;
/** True in a hidden tab, which then refetches everything on screen when it is shown: ask it before a live refetch. */
export const held = (): boolean => document.hidden && (missed = true);
let socket: WebSocket | undefined;
let reconnect: ReturnType<typeof setTimeout> | undefined;
/** Everything on screen refetches: after a reconnect, as events meanwhile are not replayed, and in a tab shown again. */
const refetchAll = () => {
  if (held()) return;
  missed = false;
  setChanges((c) => ({ n: c.n + 1, threads: [], channels: [], spend: [], config: true, inbox: true, content: true, ops: true, all: true }));
};
export function startLive(): void {
  connectLive();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    // A dropped socket reconnects now, not at the end of its wait (a background tab's timers run late); opening refetches.
    if (socket?.readyState === WebSocket.CLOSED) { clearTimeout(reconnect); connectLive(); }
    else if (missed) refetchAll();
  });
}
function connectLive(): void {
  const ws = socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/sync`);
  let reopened = false;
  ws.onopen = () => {
    setOnline(true);
    if (reopened || everConnected) refetchAll();
    everConnected = true;
    reopened = true;
  };
  ws.onclose = () => {
    setOnline(false);
    reconnect = setTimeout(connectLive, 2000);
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type !== "changed") return;
    if (held()) return;
    if (!pending) {
      pending = { threads: new Set(), channels: new Set(), spend: new Set(), config: false, inbox: false, content: false, ops: false };
      setTimeout(() => {
        const p = pending!;
        pending = null;
        if (held()) return;
        setChanges((c) => ({ n: c.n + 1, threads: [...p.threads], channels: [...p.channels], spend: [...p.spend].filter((t) => !p.threads.has(t)), config: p.config, inbox: p.inbox, content: p.content, ops: p.ops, all: false }));
      }, 250);
    }
    for (const t of m.threads) pending.threads.add(t);
    for (const c of m.channels) pending.channels.add(c);
    for (const t of m.spend ?? []) pending.spend.add(t);
    pending.config ||= m.config;
    pending.inbox ||= m.inbox;
    pending.content ||= !!m.content;
    pending.ops ||= !!m.ops;
  };
}

/** One 60 s timer for relative times. */
const [now, setNow] = createSignal(Date.now());
setInterval(() => setNow(Date.now()), 60_000);
export function ago(d: string | null | undefined): string {
  if (!d) return "";
  const s = Math.max(0, Math.round((now() - new Date(d).getTime()) / 1000));
  return s < 60 ? "now" : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
}

/** "5m ago", or "just now". */
export const agoText = (d: string | null | undefined) => (ago(d) === "now" ? "just now" : `${ago(d)} ago`);

/** Time left until a future instant ("3h"), from the same shared timer. */
export function until(d: string | null | undefined): string {
  if (!d) return "";
  const s = Math.round((new Date(d).getTime() - now()) / 1000);
  if (s <= 0) return "due";
  return s < 3600 ? `${Math.max(1, Math.round(s / 60))}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
}

/**
 * A resource whose refetches keep object identity by `id`, so <For> rows (and their local edits)
 * survive live updates. Read through `kept` with the resource's source `key`: a failed refetch keeps the last good data
 * instead of throwing, and a new key drops it (undefined until that key loads).
 */
export function reconciled<T>(res: Resource<T>, key?: () => unknown): () => T | undefined {
  const [store, setStore] = createStore<{ v?: T }>({});
  const read = kept(res, key);
  createEffect(() => {
    const v = read();
    setStore("v", v === undefined ? undefined : reconcile(v as never, { key: "id", merge: true }) as never);
  });
  return () => store.v;
}

/** A text draft kept in localStorage per key, so navigating away loses nothing. */
export function draft(key: string): [() => string, (v: string) => void] {
  const k = `mue:draft:${key}`;
  const [v, setV] = createSignal(localStorage.getItem(k) ?? "");
  return [v, (x: string) => {
    setV(x);
    if (x) localStorage.setItem(k, x);
    else localStorage.removeItem(k);
  }];
}

export function problemText(e: unknown): string {
  if (e instanceof ApiError) {
    const p = e.problem;
    const parts = [p["title"]];
    for (const m of p["missing"] ?? []) parts.push(`missing ${m}`);
    for (const i of p["invalid"] ?? []) parts.push(`${i.path}: ${i.message}`);
    if (p["hint"]) parts.push(p["hint"]);
    return parts.join(" · ");
  }
  return e instanceof Error ? e.message : String(e);
}
