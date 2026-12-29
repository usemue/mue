// Live previews (ADR 0022): a web server an agent's wrapper runs from the claim's worktree. What the server, the wrapper,
// the CLI and the web share: limits, why a preview ended, and which domain previews may be served from.

/** A preview never outlives this, whatever uses it. */
export const HARD_TTL_MS = 24 * 60 * 60_000;
/** Nor this long without anyone using it (counted from its start until someone opens it). */
export const IDLE_TTL_MS = 2 * 60 * 60_000;
/** The ports a wrapper gives previews, both ends included. */
export const PORT_FIRST = 47_000;
export const PORT_LAST = 47_999;
/** Live previews per wrapper, unless its host.yaml sets `previews:`. */
export const PREVIEW_CAP = 2;
export const TITLE_MAX = 120;
export const NOTES_MAX = 10_000;

export type PreviewState = "starting" | "live" | "stopping" | "ended";

/** Why a preview ended, as people read it. */
export const END_REASONS = {
  agent: "stopped by its agent",
  person: "stopped by an operator",
  thread_settled: "its thread settled",
  thread_cancelled: "its thread was cancelled",
  thread_failed: "its thread failed",
  thread_migrated: "its thread moved to another process",
  claimed_elsewhere: "its thread continued on another wrapper",
  expired: "it reached the 24-hour limit",
  idle: "nobody used it for 2 hours",
  exited: "its command exited",
  start_failed: "it never became ready",
  worktree_gone: "its worktree was removed",
  port_lost: "another process took its port",
  wrapper_stopped: "its wrapper stopped",
  wrapper_restarted: "its wrapper restarted",
  wrapper_lost: "its wrapper no longer runs it",
  member_left: "its agent was suspended or removed",
  off: "previews were turned off on this server",
  unknown: "the server does not know it",
} as const;
export type EndReason = keyof typeof END_REASONS;
export const isEndReason = (x: unknown): x is EndReason => typeof x === "string" && Object.hasOwn(END_REASONS, x);

export const OFF_REASON = "Live previews are off on this server: MUE_PREVIEW_DOMAIN is not set, or the server's log says why they stay off";

/** The oldest Bun previews run on. Before 1.4 a paused socket went on reading, so a fast app or viewer filled the memory of Mue or a wrapper. */
export const PREVIEW_BUN = "1.4.4";
/** Why previews stay off on this Bun, or null. */
export function bunTooOld(version: string): string | null {
  const [major = 0, minor = 0, patch = 0] = version.split(/[.-]/).map(Number);
  const [m, n, p] = PREVIEW_BUN.split(".").map(Number) as [number, number, number];
  return (major - m || minor - n || patch - p) < 0 ? `live previews need Bun ${PREVIEW_BUN} or later, and this is ${version}` : null;
}

/** How long a ticket to a preview's origin can be redeemed, and how long the session it gives there lasts. */
export const TICKET_S = 60;
export const VIEWER_S = 12 * 60 * 60;
/** The gateway's port, unless `MUE_PREVIEW_PORT` says otherwise. */
export const GATEWAY_PORT = 7421;
/** `MUE_PREVIEW_PORT` as the server takes it: a port, and not Mue's own. */
export function gatewayPort(value: string | undefined, own: number): { port: number } | { problem: string } {
  const port = value === undefined ? GATEWAY_PORT : /^[1-9]\d{0,4}$/.test(value) ? Number(value) : 0;
  if (port < 1 || port > 65_535) return { problem: `'${value}' is not a port (1 to 65535)` };
  return port === own ? { problem: `${port} is the port Mue itself listens on (MUE_PORT)` } : { port };
}

/** A preview's host name: its ID with a hyphen, since a host name takes no underscore. */
const hostOf = (id: string, domain: string) => `${id.replace("_", "-")}.${domain}`;
/** The preview a host name is for, or null. */
export function previewOf(host: string, domain: string): string | null {
  const id = host.toLowerCase().replace(/:\d+$/, "").split(".")[0]!.replace("-", "_");
  return isPreviewId(id) && host.toLowerCase().replace(/:\d+$/, "") === hostOf(id, domain) ? id : null;
}
export const isPreviewId = (id: string) => /^pv_[0-9a-z]{26}$/.test(id);
/** Where a browser opens a preview: HTTPS, except a `.localhost` domain, which is this machine and the gateway's own port. */
export const previewOrigin = (id: string, domain: string, port: number) =>
  domain.endsWith(".localhost") ? `http://${hostOf(id, domain)}:${port}` : `https://${hostOf(id, domain)}`;

const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
/** Two-part public suffixes (`co.uk`, `com.au`): there the registrable domain is three labels. */
const TWO_PART_SUFFIX = /^(co|com|net|org|gov|ac|edu)\.[a-z]{2}$/;

function registrable(host: string): string {
  const labels = host.split(".");
  return labels.slice(TWO_PART_SUFFIX.test(labels.slice(-2).join(".")) ? -3 : -2).join(".");
}

/**
 * `MUE_PREVIEW_DOMAIN` as the server takes it: a host name whose registrable domain is not Mue's own (D1). A preview runs
 * whatever an agent wrote, and pages of one registrable domain are same-site: under Mue's, they would reach its cookies.
 * There is no public-suffix list here, so a name that only shares a suffix such as `github.io` with Mue is refused too.
 */
export function previewDomain(value: string | undefined, publicUrl: string): { domain: string | null; problem?: string } {
  const domain = value?.trim().toLowerCase();
  if (!domain) return { domain: null };
  const labels = domain.split(".");
  if (domain.length > 200 || labels.length < 2 || !labels.every((l) => l.length <= 63 && LABEL.test(l)) || /^\d+$/.test(labels.at(-1)!)) {
    return { domain: null, problem: `'${domain}' is not a domain name (such as mue-previews.dev, with no scheme, port or wildcard)` };
  }
  const own = new URL(publicUrl).hostname.toLowerCase();
  if (registrable(domain) === registrable(own)) {
    return { domain: null, problem: `'${domain}' shares a registrable domain with Mue (${own}); use a separate one, so a preview's pages are never same-site with Mue` };
  }
  return { domain };
}
