// Whether an agent's wrapper serves now (ADR 0002, 0014, 0020): one rule, in TS and in SQL, for `why`, a lead's wake
// and the owner-run FYI, so they never disagree about which wrappers are online.
import type { Sql, Tx } from "./db.ts";

/** A wrapper that has not been heard from for this long is offline: its heartbeat runs every 30 s. */
export const WRAPPER_GONE_MS = 5 * 60_000;

/** A wrapper as the rule reads it: its host row, and its member's suspension. */
export interface WrapperRow {
  adverts: { runs?: unknown } | null;
  draining_at: Date | null;
  pruned_at?: Date | null;
  disabled_at?: Date | null;
  last_seen_at: Date | null;
}

export type WrapperOffline = "none" | "pruned" | "suspended" | "draining" | "no_runs" | "offline";

/**
 * Why a wrapper does not serve now, or null when it is online: there is none, it was pruned, its agent is suspended, it
 * is drained, it advertises no runs, or it has not been heard from for WRAPPER_GONE_MS. `wrapperOnlineSql` is the same rule.
 */
export function wrapperOffline(h: WrapperRow | null | undefined, now = Date.now()): WrapperOffline | null {
  if (!h) return "none";
  if (h.pruned_at) return "pruned";
  if (h.disabled_at) return "suspended";
  if (h.draining_at) return "draining";
  if (!h.adverts?.runs) return "no_runs";
  if (!h.last_seen_at || now - h.last_seen_at.getTime() > WRAPPER_GONE_MS) return "offline";
  return null;
}

/** `wrapperOffline` is null, in SQL, over a `hosts h` row joined to its `members m`, for one that takes work: a cloud runner's has a `capacity` only when it does (ADR 0028). */
export function wrapperOnlineSql(q: Sql | Tx) {
  return q`((h.runner is null or (h.adverts->>'capacity')::numeric > 0) and h.pruned_at is null and m.disabled_at is null and h.draining_at is null and h.adverts ? 'runs'
            and h.last_seen_at > now() - make_interval(secs => ${WRAPPER_GONE_MS / 1000}))`;
}
