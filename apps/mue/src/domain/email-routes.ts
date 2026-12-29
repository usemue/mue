// Central inbound routing (ADR 0021): one table per domain, `ops/email/<domain>.yaml`, maps exact addresses, wildcard
// patterns and a catch-all to channels. Pure: matching, the overlap errors and the redundancy warnings compile reports,
// and the explanation `mue email route` and Ops → Email show.

/** A local part Mue receives and sends at: lower-case letters, digits, '.', '_' and '-', never '+' (reply tokens). */
export const EMAIL_LOCAL = /^[a-z0-9](?:[a-z0-9_-]|\.(?!\.)){0,62}[a-z0-9]$|^[a-z0-9]$/;
/** A pattern's literal prefix and suffix, and what its one `*` stands for (one or more of these). */
const PATTERN_PART = /^[a-z0-9._-]*$/;
const MIDDLE = /^[a-z0-9._-]+$/;

export type RouteKind = "exact" | "pattern" | "catch_all";

/**
 * The local parts a certificate authority may mail to prove control of a domain (CA/B Forum BR 3.2.2.4.4; ACM uses the
 * same five). On the domain itself they would validate a certificate for it and every subdomain, so there no route
 * takes them: mail to them is rejected, and an exact route for one is refused.
 */
export const DCV_LOCALS: readonly string[] = ["admin", "administrator", "hostmaster", "postmaster", "webmaster"];

export interface EmailRoute {
  kind: RouteKind;
  /** The local part (exact), the pattern (`dev*`), or `*` (the catch-all). */
  match: string;
  /** The channel ID its mail lands in. */
  channel: string;
  display_name: string | null;
  senders: "anyone" | string[];
  /** The file that declares it, and where in it (`routes[2]`, `catch_all`, or a legacy channel's `ops.email`). */
  file: string;
  at: string;
}

export interface RouteTable {
  /** `ops/email/<domain>.yaml`; for a revision from before routing, the channels' own `ops.email` (`legacy`). */
  file: string;
  legacy: boolean;
  /** By local part, in file order: a channel's first is its primary (where a new outbound thread is sent from). */
  exact: Map<string, EmailRoute>;
  /** Most specific first: the longer literal part, then file order. */
  patterns: EmailRoute[];
  catchAll: EmailRoute | null;
  /** Local parts no route takes, whatever matches them: `DCV_LOCALS` when mail arrives on the domain itself, else none. */
  reserved: ReadonlySet<string>;
  /** Routes that change nothing (said by config-validate and at merge, never refused). */
  warnings: string[];
}

export interface RouteMatch {
  route: EmailRoute;
  /** Every other route that matches too, in the order they lose (`explainMatch` says why). */
  beaten: EmailRoute[];
}

/** A pattern's two literal parts, or null when it is not `prefix*suffix` with exactly one `*` and no '+'. */
export function splitPattern(p: string): { prefix: string; suffix: string } | null {
  const star = p.indexOf("*");
  if (star < 0 || p.indexOf("*", star + 1) >= 0 || p === "*") return null;
  const prefix = p.slice(0, star), suffix = p.slice(star + 1);
  return PATTERN_PART.test(prefix) && PATTERN_PART.test(suffix) ? { prefix, suffix } : null;
}

/**
 * Whether some local part Mue routes matches the pattern: its shortest match (one letter for the `*`) is a local part,
 * so it starts and ends with a letter or digit, has no '..' and fits in 64 characters. A longer middle never helps.
 */
export const patternLive = (s: { prefix: string; suffix: string }) => EMAIL_LOCAL.test(`${s.prefix}a${s.suffix}`);

const literal = (r: EmailRoute) => r.match.length - 1;
const parts = (r: EmailRoute) => splitPattern(r.match)!;

export function patternMatches(pattern: string, local: string): boolean {
  const s = splitPattern(pattern);
  if (!s || local.length <= s.prefix.length + s.suffix.length) return false;
  return local.startsWith(s.prefix) && local.endsWith(s.suffix) && MIDDLE.test(local.slice(s.prefix.length, local.length - s.suffix.length));
}

/**
 * The route mail to `local` takes: the exact address, else the pattern with the longest literal part, else the catch-all.
 * None for a reserved local part.
 */
export function routeFor(t: RouteTable, local: string): RouteMatch | null {
  if (!EMAIL_LOCAL.test(local) || t.reserved.has(local)) return null;
  const hits: EmailRoute[] = [];
  const exact = t.exact.get(local);
  if (exact) hits.push(exact);
  for (const p of t.patterns) if (patternMatches(p.match, local)) hits.push(p);
  if (t.catchAll) hits.push(t.catchAll);
  const [won, ...beaten] = hits;
  return won ? { route: won, beaten } : null;
}

/**
 * Why the route took the mail, and why each beaten route lost, from what the reader may see (`seen`: false for a route
 * to a channel they cannot read). A hidden winner is never named, nor its literal part's length.
 */
export function explainMatch(m: RouteMatch, seen: (r: EmailRoute) => boolean): { why: string; beaten: string[] } {
  const won = m.route, shown = seen(won);
  const why = won.kind === "exact" ? "an exact address comes first"
    : won.kind === "catch_all" ? "no exact address or pattern matches"
    : shown ? `no exact address, and the longest literal part (${literal(won)}) of the patterns that match` : "no exact address, and the most specific pattern that matches";
  const lost = (r: EmailRoute) => r.kind === "catch_all" ? "the catch-all comes last"
    : won.kind === "exact" ? "an exact address comes first"
    : shown ? `'${won.match}' has a longer literal part` : "a route with a longer literal part comes first";
  return { why, beaten: m.beaten.map(lost) };
}

/** The address a channel starts outbound threads from: its first exact route. */
export function primaryOf(t: RouteTable, channelId: string): string | null {
  for (const [local, r] of t.exact) if (r.channel === channelId) return local;
  return null;
}

/** Whether pattern `q` matches every local part `p` matches. */
const covers = (q: EmailRoute, p: EmailRoute) => parts(p).prefix.startsWith(parts(q).prefix) && parts(p).suffix.endsWith(parts(q).suffix);

/** Some local part both patterns match, or null: their prefixes, and their suffixes, must agree. */
function overlapExample(a: EmailRoute, b: EmailRoute): string | null {
  const x = parts(a), y = parts(b);
  const prefix = x.prefix.length >= y.prefix.length ? x.prefix : y.prefix;
  const suffix = x.suffix.length >= y.suffix.length ? x.suffix : y.suffix;
  if (!prefix.startsWith(x.prefix) || !prefix.startsWith(y.prefix) || !suffix.endsWith(x.suffix) || !suffix.endsWith(y.suffix)) return null;
  return `${prefix}x${suffix}`;
}

const sameLanding = (a: EmailRoute, b: EmailRoute) =>
  a.channel === b.channel && a.display_name === b.display_name && JSON.stringify(a.senders) === JSON.stringify(b.senders);

const named = (r: EmailRoute) => (r.kind === "catch_all" ? "catch_all" : `${r.at} '${r.match}'`);

/**
 * A table from its routes in file order: the errors (two exact routes for one address; an exact route for a reserved
 * local part; two patterns of the same literal length that can match one local part) and the warnings (a route that
 * changes nothing: without it every address it takes would land the same way). `path` names a channel ID for messages; each error names the later of its two routes.
 */
export function buildTable(file: string, legacy: boolean, routes: EmailRoute[], catchAll: EmailRoute | null, path: (channelId: string) => string, reserved: ReadonlySet<string> = new Set()): { table: RouteTable; errors: { route: EmailRoute; message: string }[] } {
  const errors: { route: EmailRoute; message: string }[] = [];
  const exact = new Map<string, EmailRoute>();
  const patterns: EmailRoute[] = [];
  for (const r of routes) {
    if (r.kind === "pattern") {
      patterns.push(r);
      continue;
    }
    if (reserved.has(r.match)) {
      errors.push({ route: r, message: `${r.at} '${r.match}' is reserved at the domain itself: a certificate authority may mail it to prove control of the domain and every subdomain (CA/B Forum BR 3.2.2.4.4), so Mue routes none of ${DCV_LOCALS.join(", ")} there` });
      continue;
    }
    const other = exact.get(r.match);
    if (other) errors.push({ route: r, message: legacy ? `ops.email.address '${r.match}' is already ${path(other.channel)}'s` : `${other.at} and ${r.at} are both the exact address ${r.match}` });
    else exact.set(r.match, r);
  }
  // Stable: equal literal lengths keep file order.
  patterns.sort((a, b) => literal(b) - literal(a));
  for (let i = 0; i < patterns.length; i++) {
    for (let j = i + 1; j < patterns.length && literal(patterns[j]!) === literal(patterns[i]!); j++) {
      const a = patterns[i]!, b = patterns[j]!;
      const ex = overlapExample(a, b);
      if (ex) errors.push({ route: b, message: `${named(a)} and ${named(b)} have the same literal length (${literal(a)}) and both match ${ex}: make one more specific` });
    }
  }
  const table: RouteTable = { file, legacy, exact, patterns, catchAll, reserved, warnings: [] };
  if (errors.length) return { table, errors };
  const landing = (r: EmailRoute) => `#${path(r.channel)}`;
  for (const [local, e] of exact) {
    // A channel's first exact route is where its new outbound threads are sent from: never "nothing".
    if (primaryOf(table, e.channel) === local) continue;
    const next = patterns.find((p) => patternMatches(p.match, local)) ?? catchAll;
    if (next && sameLanding(e, next)) table.warnings.push(`${file}: ${named(e)} changes nothing: without it, ${local} goes to ${landing(e)} through ${named(next)} with the same name and senders`);
  }
  for (const p of patterns) {
    // Without it, its addresses go to the less specific patterns that overlap it, and to the catch-all unless one of
    // those covers it whole. All of them landing the same way: it changes nothing.
    const below = patterns.filter((q) => literal(q) < literal(p) && overlapExample(p, q));
    const fallbacks = below.some((q) => covers(q, p)) ? below : catchAll ? [...below, catchAll] : null;
    if (fallbacks?.length && fallbacks.every((f) => sameLanding(p, f))) {
      table.warnings.push(`${file}: ${named(p)} changes nothing: without it, every address it matches goes to ${landing(p)} through ${fallbacks.map(named).join(" or ")} with the same name and senders`);
    }
  }
  return { table, errors };
}
