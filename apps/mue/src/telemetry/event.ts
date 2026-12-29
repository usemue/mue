// Provenance: Mue's internal event shape, a subset of the public Sentry event payload as described by the MIT-licensed
// getsentry/sentry-data-schemas (relay event schema JSON) and the MIT SDKs' event types (sentry-javascript
// packages/core types). Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was
// consulted (A12, docs/telemetry-wire.md).

/** A stack frame as we keep it: innermost last, like the SDKs send it. */
export interface Frame {
  filename?: string;
  abs_path?: string;
  module?: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
  context_line?: string;
  pre_context?: string[];
  post_context?: string[];
  vars?: Record<string, unknown>;
  debug_id?: string;
  /** Set on the ingest-time view of a frame a source map resolved (P3); never sent by a client, never stored as such. */
  symbolicated?: boolean;
}

export interface ExceptionValue {
  type?: string;
  value?: string;
  module?: string;
  mechanism?: { type?: string; handled?: boolean };
  stacktrace?: { frames: Frame[] };
}

export interface Breadcrumb {
  timestamp?: number;
  type?: string;
  category?: string;
  level?: string;
  message?: string;
  data?: Record<string, unknown>;
}

export interface TraceContext {
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  op?: string;
  status?: string;
}

export type Level = "fatal" | "error" | "warning" | "info" | "debug";

/**
 * One error event, the same at the gate (from either wire), on Mue's ingest and in `telemetry.error_events.payload`.
 * Sentry-shaped on purpose: a forwarded envelope carries it unchanged.
 */
export interface TelemetryEvent {
  event_id: string;
  /** Seconds since the epoch. */
  timestamp: number;
  platform: string;
  level: Level;
  release: string | null;
  environment: string;
  dist?: string;
  server_name?: string;
  logger?: string;
  transaction?: string;
  message?: string;
  exception?: { values: ExceptionValue[] };
  breadcrumbs?: { values: Breadcrumb[] };
  tags?: Record<string, string>;
  user?: { id?: string; email?: string; ip_address?: string; username?: string; segment?: string };
  request?: { url?: string; method?: string; headers?: Record<string, string>; cookies?: unknown; query_string?: unknown; data?: unknown; env?: Record<string, unknown> };
  contexts?: Record<string, Record<string, unknown>> & { trace?: TraceContext };
  extra?: Record<string, unknown>;
  fingerprint?: string[];
  sdk?: { name?: string; version?: string };
  debug_meta?: unknown;
}

/** SDK rate-limit categories (the names `X-Sentry-Rate-Limits` and client reports use). */
export type Category = "error" | "transaction" | "attachment" | "session" | "profile" | "replay" | "monitor" | "span" | "log_item" | "feedback" | "default";

/** Why something was dropped, in `ingest_drops.reason` and drop reports. */
export type DropReason =
  | "rate_limited" | "fingerprint_limited" | "directive" | "too_large" | "unsupported_encoding" | "skipped_item" | "filtered"
  | "bad_origin" | "malformed" | "no_partition" | "store_cap" | "forward_blocked" | "forward_failed" | "upstream_failed" | string;

export const LEVELS: readonly Level[] = ["fatal", "error", "warning", "info", "debug"];
