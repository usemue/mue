// Provenance: Mue's own gate ↔ server protocol (plan D3, D4; docs/telemetry-wire.md § Gate protocol) and the policy
// file's shape (D11). Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was
// consulted (A12). Web APIs only: the gate, the server and tests share these types.
import type { AnalyticsEvent } from "./analytics.ts";
import type { TelemetryEvent } from "./event.ts";
import type { Feedback } from "./feedback.ts";
import type { FlagDef } from "./flags.ts";
import type { MetricRow } from "./metrics.ts";
import type { ScrubRules } from "./scrub.ts";

/** Header naming the registered gate whose secret signed the request. */
export const GATE_HEADER = "mue-gate-id";
/** Header carrying the gate's build, shown to operators with its last-seen time (`mue telemetry gates`). */
export const GATE_VERSION_HEADER = "mue-gate-version";
export const GATE_VERSION = "p2.0";
export const INGEST_PATH = "/v1/telemetry/ingest";
export const GATE_CONFIG_PATH = "/v1/telemetry/gate/config";
/** A commit SHA as `mue telemetry release` and `mue errors resolve --in` send it: SHA-1 or SHA-256, 7 to 64 hex. */
export const COMMIT_SHA = /^[0-9a-f]{7,64}$/i;
/** One signed batch: at most this many events and this many bytes. */
export const MAX_BATCH_EVENTS = 100;
/** One signed batch: at most this many analytics events (they share MAX_BATCH_BYTES with everything else). */
export const MAX_BATCH_ANALYTICS = 1000;
/** Feedback items and metrics bodies a batch carries at most. */
export const MAX_BATCH_FEEDBACK = 100;
export const MAX_BATCH_METRICS = 100;
export const MAX_BATCH_BYTES = 1024 * 1024;
/** Drop rows a gate holds between reports, and Mue takes from one batch: past it they fold into one `overflow` row. */
export const MAX_DROP_ROWS = 500;
/** One client-reported drop (a client report item) counts at most this many; the gate clamps it. */
export const MAX_CLIENT_QUANTITY = 1_000_000;
/** One drop row in a gate's report counts at most this many; Mue clamps a larger one (it never skips it). */
export const MAX_DROP_COUNT = 1_000_000_000;

/**
 * SDK data categories (the names the MIT sentry-javascript and sentry-python transports use in client reports and
 * `X-Sentry-Rate-Limits`). A client report naming anything else is counted as `other`: drop rows are never named by a
 * client, so a public key cannot grow `ingest_drops` or a batch.
 */
export const DATA_CATEGORIES: readonly string[] = [
  "default", "error", "transaction", "replay", "security", "attachment", "session", "internal", "profile", "profile_chunk",
  "monitor", "feedback", "metric_bucket", "span", "log_item", "log_byte",
  // P2: PostHog / `@mue/telemetry` analytics events, flag exposures among them, and `/v1/m` metric rows.
  "analytics", "metric", "other",
];
/** Discard reasons an SDK may report (the MIT SDKs' client-report reasons); anything else is `other`. */
export const CLIENT_REASONS: readonly string[] = [
  "queue_overflow", "ratelimit_backoff", "network_error", "sample_rate", "before_send", "event_processor", "send_error",
  "buffer_overflow", "backpressure", "internal_sdk_error", "insufficient_data", "other",
];
/** Why a gate dropped something (`source: gate`); `overflow` is the fold past `MAX_DROP_ROWS`. */
export const GATE_REASONS: readonly string[] = [
  "bad_origin", "directive", "filtered", "fingerprint_limited", "forward_blocked", "forward_failed", "forward_backlog", "malformed",
  "rate_limited", "skipped_item", "too_large", "unsupported_encoding", "upstream_backlog", "upstream_failed", "overflow",
  // P2: `too_many_events` (a capture request over 1000 events), `bad_key` (a key of the wrong kind), `not_found` (an unknown
  // capture path). `trimmed` counts properties, tags or rows cut from a kept item: not an event, so reconciling events
  // leaves it out.
  "too_many_events", "bad_key", "not_found", "trimmed", "other",
];

/** A drop row's category and reason as Mue keeps them: known names, else `other`. */
export function dropName(source: DropRow["source"], category: unknown, reason: unknown): { category: string; reason: string } {
  const reasons = source === "gate" ? GATE_REASONS : CLIENT_REASONS;
  return {
    category: typeof category === "string" && DATA_CATEGORIES.includes(category) ? category : "other",
    reason: typeof reason === "string" && reasons.includes(reason) ? reason : "other",
  };
}

export type Wire = "envelope";
/** P2's analytics wire: PostHog capture (v0/v1), `@mue/telemetry`'s included. */
export type AnalyticsWire = "posthog";

export interface IngestEvent {
  /** The project's number (the DSN's last path segment). */
  project: number;
  /** The public key the SDK used. */
  key: string;
  wire: Wire;
  /** The gate's grouping hash (its per-fingerprint bucket), grouping v2 over the frames as sent; Mue groups by its own computation. */
  fingerprint_hint: string;
  /**
   * The same event's grouping v1 hash: Mue's store-cap directive and the gate's per-group drop rows name a v1 issue
   * (pre-P3, or a project pinned to v1) by it. Absent from a gate older than P3.
   */
  fingerprint_hint_v1?: string;
  /**
   * The event's user, pseudonymised at the gate before scrubbing: HMAC-SHA-256 (hex) under the project's `user_salt`
   * of its id, else its email, else the connection's IP when the SDK asked for `{{auto}}`. Absent when none is known.
   */
  user_hash?: string;
  /**
   * The gate evaluated the project's flags for this event's user and wrote them into `contexts.flags` (any client value
   * for a flag the project defines removed first). Only such events count towards a flag's canary guard.
   */
  flags_stamped?: true;
  event: TelemetryEvent;
}

export interface DropRow {
  project: number;
  category: string;
  reason: string;
  source: "gate" | "client_report";
  count: number;
  /**
   * An error drop's group (the gate's `fingerprint_hint`), on `directive` (Mue's store cap) and `fingerprint_limited`
   * rows: Mue adds the count to that issue's events, so its count (and a flag guard reading it) sees every event. At
   * most `MAX_HINT_ROWS` such rows a report; past it, drops count in the row without one.
   */
  hint?: string;
  /** With `hint`: the group's v1 hash (`fingerprint_hint_v1`); Mue counts the drops on whichever names an issue. */
  hint_v1?: string;
}

/** Drop rows a gate reports per fingerprint (`DropRow.hint`) between two reports. */
export const MAX_HINT_ROWS = 100;

/** An analytics event as a gate forwards it: normalised, distinct id hashed before scrubbing, props scrubbed. */
export interface IngestAnalytics {
  project: number;
  key: string;
  wire: AnalyticsWire;
  event: AnalyticsEvent;
}

/** User feedback (S6) as a gate forwards it: contact hashed before scrubbing, every text field scrubbed. */
export interface IngestFeedback {
  project: number;
  key: string;
  wire: "feedback" | "user_report";
  feedback: Feedback;
}

/** One `/v1/m` body's minute rows (route names scrubbed at the gate). */
export interface IngestMetrics {
  project: number;
  key: string;
  rows: MetricRow[];
  /** The tokens the gate took from the key's analytics bucket (`metricTokens` of the rows it read): Mue counts these. */
  units?: number;
}

/** `POST /v1/telemetry/ingest`'s body. Mue reads every list the same way: wire-agnostic. */
export interface IngestBatch {
  events: IngestEvent[];
  drops: DropRow[];
  analytics?: IngestAnalytics[];
  feedback?: IngestFeedback[];
  metrics?: IngestMetrics[];
}

/** What a gate applies until it expires: Mue's back-pressure, global across gates and isolates. */
export interface Directive {
  /**
   * Seconds to refuse a category for, from now, for every key of the project: `error` past the project-wide ceiling
   * (its live keys × `gate_limits.key` × the global factor), which only a flood across all its keys reaches;
   * `analytics` past `analytics.events_per_minute` across gates (P4 C3: refused and counted, never sampled).
   */
  retry_after?: Record<string, number>;
  /** Per key (D3): seconds to refuse a category for this public key alone; the project's other keys keep flowing. */
  keys?: Record<string, { retry_after?: Record<string, number> }>;
  /** Seconds to drop a grouping hash for: its issue is at its store cap this minute. */
  fingerprints?: Record<string, number>;
}

export interface IngestAnswer {
  accepted: number;
  stored: number;
  /** Counted on its issue, not stored (store cap). */
  counted: number;
  /** Refused by Mue: unknown project, no partition. */
  dropped: number;
  duplicate?: boolean;
  /** P2's lists, by kind: taken (accepted), stored, and refused by Mue (counted in its drops). */
  analytics?: { accepted: number; stored: number; dropped: number };
  feedback?: { accepted: number; stored: number; dropped: number };
  metrics?: { accepted: number; stored: number; dropped: number };
  /** By project number. */
  directives: Record<string, Directive>;
}

export interface GateLimits {
  /** Events a minute per key, per gate process. */
  key: number;
  /** Events a minute per grouping hash, per gate process. */
  fingerprint: number;
  /** Analytics events a minute per key, per gate process (exposures included). */
  analytics: number;
}

export type KeyKind = "public" | "flags_secret";

export interface GateProject {
  num: number;
  slug: string;
  /** The key of the gate's user hash (`IngestEvent.user_hash`): one per project, so every gate counts a user alike. */
  user_salt: string;
  /** `kind` is absent from a P1 config: `public`. A `flags_secret` key only reads flag definitions. */
  keys: { public_key: string; allowed_origins: string[]; environment: string | null; kind?: KeyKind }[];
  allowed_origins: string[];
  gate_limits: GateLimits;
  scrub: ScrubRules;
  residency: "any" | "ca";
  forward: "allowed" | "blocked";
  /** The project's live flags (A9), answered at the edge; `[]` when none. */
  flags?: FlagDef[];
  /** `metrics.split_by_flag`: the one flag whose values `/v1/m` rows keep (`parseMetricsBatch`); absent or null, none. */
  split_by_flag?: string | null;
}

/** `GET /v1/telemetry/gate/config`'s body: the gate's live projects and keys. Cached by the gate for 30 s with its ETag. */
export interface GateConfig {
  version: string;
  projects: GateProject[];
}

/** `telemetry/<slug>.yaml` after defaults (D11). */
export type EmitKind = "new" | "regressed" | "escalating" | "guard";
export const EMIT_KINDS: readonly EmitKind[] = ["new", "regressed", "escalating", "guard"];

export interface TelemetryPolicy {
  slug: string;
  issues_channel: string | null;
  emit: EmitKind[];
  min_events: number;
  min_users: number;
  new_threads_per_hour: number;
  store_per_minute: number;
  gate_limits: GateLimits;
  retention_days: number;
  scrub: { keys: string[]; patterns: string[] };
  residency: "any" | "ca";
  forward: "allowed" | "blocked";
  allowed_origins: string[];
  /** A8: past `events_per_minute` across gates Mue answers `retry_after.analytics`; raw events kept `retention_days`. */
  analytics: { events_per_minute: number; retention_days: number };
  /** An open issue whose last hour passes `factor` × its 7-day hourly mean, with at least `min_events`, escalates. */
  escalate: { factor: number; min_events: number };
  /** A10's metric alerts (issues of kind `metric`); `channel` defaults to the issues channel. */
  alerts: { channel?: string; route_p95_ratio: number; error_rate_abs: number; min_requests: number; event_loop_p99_ms: number; disk_free_pct: number };
  /** RED split by one flag (cardinality): its key, or null. */
  metrics: { split_by_flag: string | null };
  /**
   * P3: per-(project, release) upload caps, the project's whole store, retention of unused artifacts, cold parses per
   * minute, context lines.
   */
  sourcemaps: { max_artifacts: number; max_release_bytes: number; max_total_bytes: number; retention_days: number; cold_parses_per_minute: number; context_lines: number };
  /** The grouping version new issues get (v1 issues are always still found). */
  grouping: { version: 1 | 2 };
}

/** The policy a project runs with when it has no file: events are stored, nothing emits (no channel). */
export function defaultPolicy(slug: string): TelemetryPolicy {
  return {
    slug, issues_channel: null, emit: [...EMIT_KINDS], min_events: 1, min_users: 1, new_threads_per_hour: 10, store_per_minute: 10,
    gate_limits: { key: 600, fingerprint: 10, analytics: 6000 }, retention_days: 30, scrub: { keys: [], patterns: [] }, residency: "any", forward: "allowed", allowed_origins: [],
    analytics: { events_per_minute: 6000, retention_days: 90 }, escalate: { factor: 10, min_events: 100 },
    alerts: { route_p95_ratio: 1.5, error_rate_abs: 0.02, min_requests: 100, event_loop_p99_ms: 200, disk_free_pct: 10 }, metrics: { split_by_flag: null },
    sourcemaps: { max_artifacts: 200, max_release_bytes: 100 * 1024 * 1024, max_total_bytes: 2 * 1024 ** 3, retention_days: 90, cold_parses_per_minute: 10, context_lines: 5 },
    grouping: { version: 2 },
  };
}
