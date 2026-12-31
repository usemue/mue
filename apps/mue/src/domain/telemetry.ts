// Telemetry policies (ADR 0018, D11): `telemetry/<slug>.yaml` compiled onto `defaultPolicy`. Pure: no database, no clock.
import { decode, TelemetryFile } from "../schema/config.ts";
import { defaultPolicy, type TelemetryPolicy } from "../telemetry/protocol.ts";
import { resolveChannelRef, type Snapshot } from "./config.ts";
import { parse as parseYaml, type Borrowed } from "./config-yaml.ts";

const SLUG = /^[a-z0-9][a-z0-9-]*$/;

export function compileTelemetry(files: Record<string, string>, snap: Pick<Snapshot, "channels" | "byPath">, invalid: { path: string; message: string }[], borrowed: Borrowed | undefined): Map<string, TelemetryPolicy> {
  const out = new Map<string, TelemetryPolicy>();
  for (const file of Object.keys(files).sort()) {
    if (!file.startsWith("telemetry/")) continue;
    const bad = (message: string) => invalid.push({ path: file, message });
    const m = /^telemetry\/([^/]+)\.yaml$/.exec(file);
    if (!m || !SLUG.test(m[1]!)) {
      bad("a telemetry policy is telemetry/<slug>.yaml, the slug in lower-case letters, digits and dashes");
      continue;
    }
    let f: TelemetryFile;
    try {
      f = decode(TelemetryFile, parseYaml(files[file]!, borrowed) ?? {});
    } catch (e) {
      bad(e instanceof Error ? e.message.replace(/^SchemaError\(|\)$/g, "") : String(e));
      continue;
    }
    const p = defaultPolicy(m[1]!);
    const count = (k: string, v: number | undefined, d: number, max?: number): number => {
      if (v === undefined) return d;
      if (!Number.isSafeInteger(v) || v < 1 || (max !== undefined && v > max)) bad(`${k} is a whole number ${max === undefined ? "of at least 1" : `from 1 to ${max}`} (got ${v})`);
      return v;
    };
    if (f.issues_channel !== undefined) {
      const id = resolveChannelRef(snap, "", f.issues_channel);
      const ch = id ? snap.channels.get(id) : undefined;
      if (!ch) bad(`unknown issues_channel '${f.issues_channel}'`);
      else if (ch.experiment) bad(`issues_channel '${f.issues_channel}' is an experiment router: name an ordinary channel`);
    }
    /** A positive number (a ratio, a fraction): `max` caps it when given. */
    const num = (k: string, v: number | undefined, d: number, max = Infinity): number => {
      if (v === undefined) return d;
      if (!Number.isFinite(v) || v <= 0 || v > max) bad(`${k} is a number above 0${max < Infinity ? ` and at most ${max}` : ""} (got ${v})`);
      return v;
    };
    if (f.alerts?.channel !== undefined) {
      const id = resolveChannelRef(snap, "", f.alerts.channel);
      const ch = id ? snap.channels.get(id) : undefined;
      if (!ch) bad(`unknown alerts.channel '${f.alerts.channel}'`);
      else if (ch.experiment) bad(`alerts.channel '${f.alerts.channel}' is an experiment router: name an ordinary channel`);
    }
    if (f.metrics?.split_by_flag !== undefined && f.metrics.split_by_flag !== null && !/^[A-Za-z0-9_.-]{1,200}$/.test(f.metrics.split_by_flag)) bad("metrics.split_by_flag is a flag key");
    const patterns = f.scrub?.patterns ?? [];
    for (const pat of patterns) {
      if (pat.length > 200) bad(`scrub pattern '${pat.slice(0, 40)}…' is over 200 characters`);
      else {
        try {
          new RegExp(pat, "g");
        } catch (e) {
          bad(`scrub pattern '${pat}' does not compile: ${e instanceof Error ? e.message : e}`);
        }
      }
    }
    out.set(p.slug, {
      slug: p.slug,
      issues_channel: f.issues_channel ?? null,
      emit: f.emit ? [...new Set(f.emit)] : p.emit,
      min_events: count("min_events", f.min_events, p.min_events),
      min_users: count("min_users", f.min_users, p.min_users),
      new_threads_per_hour: count("new_threads_per_hour", f.new_threads_per_hour, p.new_threads_per_hour),
      store_per_minute: count("store_per_minute", f.store_per_minute, p.store_per_minute),
      gate_limits: {
        key: count("gate_limits.key", f.gate_limits?.key, p.gate_limits.key),
        fingerprint: count("gate_limits.fingerprint", f.gate_limits?.fingerprint, p.gate_limits.fingerprint),
        analytics: count("gate_limits.analytics", f.gate_limits?.analytics, p.gate_limits.analytics),
      },
      // The sweep's dates must stay valid: ten years at most.
      retention_days: count("retention_days", f.retention_days, p.retention_days, 3650),
      scrub: { keys: [...(f.scrub?.keys ?? [])], patterns: [...patterns] },
      residency: f.residency ?? p.residency,
      forward: f.forward ?? p.forward,
      allowed_origins: [...(f.allowed_origins ?? [])],
      analytics: {
        events_per_minute: count("analytics.events_per_minute", f.analytics?.events_per_minute, p.analytics.events_per_minute),
        // The sweep's dates must stay valid here too: ten years at most.
        retention_days: count("analytics.retention_days", f.analytics?.retention_days, p.analytics.retention_days, 3650),
      },
      escalate: { factor: num("escalate.factor", f.escalate?.factor, p.escalate.factor), min_events: count("escalate.min_events", f.escalate?.min_events, p.escalate.min_events) },
      alerts: {
        ...(f.alerts?.channel !== undefined ? { channel: f.alerts.channel } : {}),
        route_p95_ratio: num("alerts.route_p95_ratio", f.alerts?.route_p95_ratio, p.alerts.route_p95_ratio),
        error_rate_abs: num("alerts.error_rate_abs", f.alerts?.error_rate_abs, p.alerts.error_rate_abs, 1),
        min_requests: count("alerts.min_requests", f.alerts?.min_requests, p.alerts.min_requests),
        event_loop_p99_ms: num("alerts.event_loop_p99_ms", f.alerts?.event_loop_p99_ms, p.alerts.event_loop_p99_ms),
        disk_free_pct: num("alerts.disk_free_pct", f.alerts?.disk_free_pct, p.alerts.disk_free_pct, 100),
      },
      metrics: { split_by_flag: f.metrics?.split_by_flag ?? null },
      sourcemaps: {
        // The hard caps (plan "Edge limits") bound what a policy may raise them to.
        max_artifacts: count("sourcemaps.max_artifacts", f.sourcemaps?.max_artifacts, p.sourcemaps.max_artifacts, 200),
        max_release_bytes: count("sourcemaps.max_release_bytes", f.sourcemaps?.max_release_bytes, p.sourcemaps.max_release_bytes, 100 * 1024 * 1024),
        max_total_bytes: count("sourcemaps.max_total_bytes", f.sourcemaps?.max_total_bytes, p.sourcemaps.max_total_bytes, 2 * 1024 ** 3),
        retention_days: count("sourcemaps.retention_days", f.sourcemaps?.retention_days, p.sourcemaps.retention_days, 3650),
        cold_parses_per_minute: count("sourcemaps.cold_parses_per_minute", f.sourcemaps?.cold_parses_per_minute, p.sourcemaps.cold_parses_per_minute, 1000),
        context_lines: f.sourcemaps?.context_lines === 0 ? 0 : count("sourcemaps.context_lines", f.sourcemaps?.context_lines, p.sourcemaps.context_lines, 5),
      },
      grouping: { version: f.grouping?.version ?? p.grouping.version },
    });
  }
  return out;
}
