// Provenance: Mue's own rendering of an error event as plain text, for an issue thread (the emitter) and `mue errors
// show`: every word of it is the reporting app's, so it is only ever shown inside `fenceUntrusted`. Field names follow
// the MIT-licensed getsentry/sentry-data-schemas event schema; no FSL or PolyForm source was consulted (A12). Web APIs
// only. P3: symbolicated frames (from Mue's own `sourcemap.ts`) with source context, the gate-stamped flags and the
// release's commit: the issue thread an agent reads (arm 3 of plan H-P3-1).
import type { Frame, TelemetryEvent } from "./event.ts";
import type { FramesSym, SymFrame } from "./sourcemap.ts";

/** What Mue knows beside the payload: frames symbolicated at ingest, the flags the gate stamped, the release's commit. */
export interface EventView {
  frames?: FramesSym | null;
  flags?: Record<string, unknown> | null;
  sha?: string | null;
  /** The frames as the SDK sent them, even when symbolicated (`mue errors show --raw`). */
  raw?: boolean;
}

/** Text a client chose, as engine text only when it is a plain token (`max` characters at most); else null. */
export const token = (s: unknown, max = 64): string | null => (typeof s === "string" && new RegExp(`^[A-Za-z0-9._@+:/-]{1,${max}}$`).test(s) ? s : null);

/** A reported finding as plain text (the emitter, `mue errors show`): its fingerprint and title, then the latest report's body. */
export const findingText = (i: { fingerprint_hash: string; type: string }, body: string | undefined): string => `${i.fingerprint_hash}\n${i.type}\n\n${body ?? "(no stored report)"}`;

/** Stack frames per exception. */
const FRAMES = 30;
/** Breadcrumbs, the last ones. */
const CRUMBS = 20;

const frameLine = (f: Frame | SymFrame) =>
  `  at ${f.function ?? "?"} (${("module" in f ? f.module : undefined) ?? f.filename ?? ("abs_path" in f ? f.abs_path : undefined) ?? "?"}${f.lineno ? `:${f.lineno}${f.colno ? `:${f.colno}` : ""}` : ""})${f.in_app === false ? "" : " [app]"}`;

/** Source context around a frame's line, the line itself marked, numbered from the frame's line number. */
function contextLines(f: Frame | SymFrame): string[] {
  if (f.context_line === undefined || !f.lineno) return [];
  const pre = f.pre_context ?? [];
  const post = f.post_context ?? [];
  const w = String(f.lineno + post.length).length;
  const row = (n: number, text: string, mark: boolean) => `    ${mark ? ">" : " "} ${String(n).padStart(w)} | ${text}`;
  return [...pre.map((l, i) => row(f.lineno! - pre.length + i, l, false)), row(f.lineno, f.context_line, true), ...post.map((l, i) => row(f.lineno! + 1 + i, l, false))];
}

/** The cut's marker. */
const CUT = "\n… (cut; mue errors events for the whole event)";

/**
 * Exceptions with their frames, message, request, release, trace, tags, flags and breadcrumbs, at most `max`
 * characters. With `view.frames`, each frame a map resolved shows its original file, line and function, and source
 * context where ingest kept it; `view.raw` shows the frames as sent. Over `max`, the frames give way first: source
 * context is kept for fewer frames (outermost dropped first), then the frames are cut; the facts after them (release
 * and commit, flags, breadcrumbs) are kept whole, so a deep stack never pushes them out of the thread.
 */
export function eventText(e: TelemetryEvent, max = Infinity, view: EventView = {}): string {
  const values = e.exception?.values ?? [];
  /** The exceptions and their frames, with context for at most `withContext` frames per exception (innermost first). */
  const frames = (withContext: number): string[] => {
    const lines: string[] = [];
    for (let i = values.length - 1; i >= 0; i--) {
      const x = values[i]!;
      lines.push(`${x.type ?? "Error"}: ${x.value ?? ""}`);
      const sym = view.raw ? undefined : view.frames?.[i]?.frames;
      const fs: (Frame | SymFrame)[] = sym && sym.length === (x.stacktrace?.frames.length ?? 0) ? sym : (x.stacktrace?.frames ?? []);
      let n = 0;
      for (const f of [...fs].reverse().slice(0, FRAMES)) {
        lines.push(frameLine(f));
        const ctx = view.raw ? [] : contextLines(f);
        if (ctx.length && n < withContext) {
          n++;
          lines.push(...ctx);
        }
      }
    }
    return lines;
  };
  const facts: string[] = [];
  if (e.message) facts.push(`message: ${e.message}`);
  if (e.transaction) facts.push(`transaction: ${e.transaction}`);
  if (e.request?.url) facts.push(`request: ${[e.request.method, e.request.url].filter(Boolean).join(" ")}`);
  facts.push(`level ${e.level}, platform ${e.platform}, release ${e.release ?? "(none)"}${view.sha ? ` (commit ${view.sha})` : ""}, environment ${e.environment}${e.sdk?.name ? `, sdk ${e.sdk.name} ${e.sdk.version ?? ""}`.trimEnd() : ""}`);
  if (e.contexts?.trace?.trace_id) facts.push(`trace: ${e.contexts.trace.trace_id}`);
  if (e.tags && Object.keys(e.tags).length) facts.push(`tags: ${Object.entries(e.tags).map(([k, v]) => `${k}=${v}`).join(", ")}`);
  if (view.flags && Object.keys(view.flags).length) facts.push(`flags: ${Object.entries(view.flags).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ")}`);
  const crumbs = e.breadcrumbs?.values ?? [];
  if (crumbs.length) {
    facts.push(`breadcrumbs (last ${Math.min(CRUMBS, crumbs.length)} of ${crumbs.length}):`);
    for (const b of crumbs.slice(-CRUMBS)) {
      const at = typeof b.timestamp === "number" ? new Date(b.timestamp * 1000).toISOString().slice(11, 19) : "--:--:--";
      facts.push(`  ${at} ${[b.category, b.level].filter(Boolean).join(" ")}${b.message ? `: ${b.message}` : ""}${b.data ? ` ${JSON.stringify(b.data)}` : ""}`);
    }
  }
  const tail = facts.join("\n");
  const whole = (head: string[]) => (head.length ? `${head.join("\n")}\n${tail}` : tail);
  for (const k of [Infinity, 5, 3, 1, 0]) {
    const out = whole(frames(k));
    if (out.length <= max) return out;
  }
  // Still over: the frames are cut, the facts kept; facts alone over `max` are cut at the end as before.
  const room = max - tail.length - CUT.length - 1;
  if (room <= 0) {
    const out = whole(frames(0));
    return `${out.slice(0, max)}${CUT}`;
  }
  return `${frames(0).join("\n").slice(0, room)}${CUT}\n${tail}`;
}
