// Provenance: Mue's own scrubber (plan D12): our own key denylist and value patterns, written from the public formats of
// the credentials it catches (JWT, AWS access key IDs, GitHub and Slack token prefixes, Standard Webhooks `whsec_`, PEM
// armour, RFC 6750 bearer tokens, the Luhn check) and Mue's own token shape. The `beforeSend` / `beforeBreadcrumb`
// hook points are the MIT SDKs' public options. Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm
// (Bugsink) source was consulted (A12). Web APIs only: the same module runs in browsers, the gate and Bun.
import type { Breadcrumb, TelemetryEvent, TraceContext } from "./event.ts";

export const FILTERED = "[Filtered]";
export const EMAIL = "[email]";

/** Keys whose values never leave a client: matched as whole words of the key (`x-api-key`, `userPassword`, `SESSION_ID`). */
export const DENY_KEYS: readonly string[] = [
  "password", "passwd", "pwd", "secret", "token", "api_key", "apikey", "auth", "authorization", "credentials", "credential",
  "private_key", "privatekey", "bearer", "cookie", "cookies", "session", "sid", "jwt", "csrf", "xsrf", "set_cookie", "access_token",
  "refresh_token", "client_secret", "signature",
];

/**
 * PostHog's identifier properties: random ids an SDK makes (session, window, device, anonymous person), never secrets,
 * whatever deny word their key holds (`session`). Their values still go through every value rule (Fable P2-3).
 */
const ID_KEYS = new Set(["$session_id", "$window_id", "$device_id", "$anon_distinct_id"]);

/** Headers removed outright (not just filtered): cookies and credentials. */
const DROP_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie", "x-sentry-auth", "x-api-key", "x-csrf-token", "x-xsrf-token", "webhook-signature"]);
const IP_HEADERS = new Set(["x-forwarded-for", "x-real-ip", "cf-connecting-ip", "true-client-ip", "forwarded"]);

export interface ScrubRules {
  /** Extra key words to filter (a project's `scrub.keys`). */
  keys?: readonly string[];
  /** Extra value patterns, regex sources (a project's `scrub.patterns`). */
  patterns?: readonly string[];
}

/**
 * One credential shape: the pattern, what a hit is replaced with, and `may`, a cheap condition every match needs (a
 * substring, a length, a digit count): a value failing it is not run through the pattern at all. H-P2-2 measured the
 * patterns (and the key words) as most of the gate's CPU on analytics properties, most of which can match nothing.
 */
interface ValueRule {
  re: RegExp;
  replace: (m: string, ...groups: string[]) => string;
  may?: (s: string) => boolean;
}

/** At least `n` ASCII digits (the card rule needs 13). */
function digitsAtLeast(s: string, n: number): boolean {
  if (s.length < n) return false;
  let k = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 48 && c <= 57 && ++k >= n) return true;
  }
  return false;
}

function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** A Mue session/claim/host token: 43 base64url characters (32 random bytes) mixing digits and both cases. */
const looksRandom = (s: string) => /\d/.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s);

/** A private key's marker, as a regex source: the one spelling, which `sourcemap.ts` reads raw sources with too. */
export const keyMarker = (side: string) => `-----${side} [A-Z ]{0,40}PRIVATE KEY-----`;

const PRIVATE_KEY: ValueRule = {
  re: new RegExp(`${keyMarker("BEGIN")}[\\s\\S]*?(${keyMarker("END")}|$)`, "g"), replace: () => FILTERED, may: (s) => s.includes("-----BEGIN "),
};

/** Exported for the test that checks each `may` never skips a value its pattern would change. */
export const BUILTIN_VALUES: readonly ValueRule[] = [
  PRIVATE_KEY,
  // Starts only where a token begins (not `\b`, which holds after every `-`): `eyJ-eyJ-…` is one scan, not one per `eyJ`.
  { re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, replace: () => FILTERED, may: (s) => s.includes("eyJ") },
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: () => FILTERED, may: (s) => s.includes("AKIA") || s.includes("ASIA") },
  { re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g, replace: () => FILTERED, may: (s) => s.includes("gh") || s.includes("github_pat_") },
  { re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, replace: () => FILTERED, may: (s) => s.includes("xox") },
  { re: /\bwhsec_[A-Za-z0-9+/=_-]{12,}/g, replace: () => FILTERED, may: (s) => s.includes("whsec_") },
  // Mue's own: a paired phone's token, a flags secret. No word ends in `mvd`; many end in `fs` (`refs_<sha256>` is kept), so
  // two letters before it are a word's, unless they end a written escape (`%AB`, `\xab`, `\u00ab`). One letter is `\n`'s.
  {
    re: /mvd_[A-Za-z0-9_-]{43}|(?:(?<![A-Za-z]{2})|(?<=(?:%|\\x|\\u[0-9A-Fa-f]{2})[A-Fa-f]{2}))fs_[0-9a-f]{64}/g, replace: () => FILTERED,
    may: (s) => s.includes("fs_") || s.includes("mvd_"),
  },
  {
    re: /\b(Bearer|Basic|Token|Claim|Host)\s+[A-Za-z0-9._~+/=-]{8,}/g, replace: (_m, scheme) => `${scheme} ${FILTERED}`,
    may: (s) => s.includes("Bearer") || s.includes("Basic") || s.includes("Token") || s.includes("Claim") || s.includes("Host"),
  },
  // Query-string secrets in URLs and form bodies: `?token=…&x=1` keeps `x`.
  { re: /([?&;])([^=&#\s?;]{1,64})=([^&#\s;]*)/g, replace: (m, sep, k, v) => (v && queryKey(k) ? `${sep}${k}=${FILTERED}` : m), may: (s) => s.includes("=") },
  { re: /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, replace: (m) => (looksRandom(m) ? FILTERED : m), may: (s) => s.length >= 43 },
  { re: /(?<![\d.])\d(?:[ -]?\d){12,18}(?![\d.])/g, replace: (m) => (luhn(m.replace(/\D/g, "")) ? FILTERED : m), may: (s) => digitsAtLeast(s, 13) },
  // The local part starts where its run begins, and at most 9 domain labels: starting anywhere in the run with an
  // open-ended label list backtracked the whole domain once per start (`a…a@1.1.1…`, 700 ms at 200k).
  { re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24}\b/g, replace: () => EMAIL, may: (s) => s.includes("@") },
];

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const BASE_DENY = new Set(DENY_KEYS);

/** A query key's verdict, judged once per key (`&k=v` repeated is one match per pair); bounded. */
const queryKeys = new Map<string, boolean>();
function queryKey(k: string): boolean {
  let hit = queryKeys.get(k);
  if (hit === undefined) {
    hit = sensitiveKey(decodeSafe(k), BASE_DENY);
    if (queryKeys.size < 10_000) queryKeys.set(k, hit);
  }
  return hit;
}

/** `xApiKey`, `X-API-KEY`, `api.key` → `x_api_key`: words joined by `_`, lower case. */
function words(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

export function sensitiveKey(key: string, deny: ReadonlySet<string>): boolean {
  const w = words(key);
  if (!w) return false;
  if (deny.has(w) || deny.has(w.replace(/_/g, ""))) return true;
  const padded = `_${w}_`;
  for (const d of deny) if (padded.includes(`_${d}_`)) return true;
  return false;
}

/**
 * An IP address cut to its /24 (IPv4) or /48 (IPv6): enough to tell networks apart, not people. A port and RFC 7239
 * quoting come off first (`1.2.3.4:80`, `[2001:db8::1]:443`, `for="…"`): an IPv4 address with a port is not IPv6.
 */
export function truncateIp(ip: string): string {
  let v = ip.trim().replace(/^for=/i, "").replace(/^"|"$/g, "");
  const bracketed = /^\[([^\]]*)\](?::\d{1,5})?$/.exec(v);
  v = bracketed ? bracketed[1]! : v.replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/, "$1");
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0`;
  if (v.includes(":")) {
    const parts = v.split("::")[0]!.split(":").filter(Boolean);
    return `${parts.slice(0, 3).concat(Array(Math.max(0, 3 - parts.length)).fill("0")).join(":")}::`;
  }
  return v === "{{auto}}" ? v : FILTERED;
}

export interface Scrubber {
  text(s: string): string;
  /**
   * A text's lines, as many out as in: a private key and the project's patterns are read across lines (a match becomes
   * `[Filtered]` and empty lines), every other rule judges each line by itself (`let t: Token` says nothing of the next).
   * `symbolicate` has already taken the keys out of a context window: here they are a deliberate second guard.
   */
  lines(ls: readonly string[]): string[];
  value(v: unknown): unknown;
  event(e: TelemetryEvent): TelemetryEvent;
  breadcrumb(b: Breadcrumb): Breadcrumb;
}

/** A scrubber with the built-in rules plus a project's. Project patterns that do not compile are ignored. */
export function scrubber(rules: ScrubRules = {}): Scrubber {
  const deny = new Set([...DENY_KEYS, ...(rules.keys ?? []).map(words).filter(Boolean)]);
  const extra: ValueRule[] = [];
  for (const p of rules.patterns ?? []) {
    if (typeof p !== "string" || !p || p.length > 200) continue;
    try {
      // Multi-line: a context window is scrubbed as one text (P3-50), and `^…$` must still mean one line (P4-4).
      extra.push({ re: new RegExp(p, "gm"), replace: () => FILTERED });
    } catch {
      // validated when the policy file is merged; a pattern this engine rejects is skipped
    }
  }
  const valueRules = [...BUILTIN_VALUES, ...extra];

  const run = (rules: readonly ValueRule[], s: string, keepLines: boolean): string => {
    let out = s;
    for (const r of rules) {
      if (r.may && !r.may(out)) continue;
      r.re.lastIndex = 0;
      const replace = r.replace as (m: string, ...g: string[]) => string;
      // `keepLines`: a match's line breaks follow its replacement, so lines scrubbed as one text stay aligned (P3-50).
      out = out.replace(r.re, keepLines ? (m: string, ...g: string[]) => {
        const rep = replace(m, ...g);
        const lost = m.split("\n").length - rep.split("\n").length;
        return lost > 0 ? rep + "\n".repeat(lost) : rep;
      } : replace);
    }
    return out;
  };
  const text = (s: string): string => run(valueRules, s, false);
  const lines = (ls: readonly string[]): string[] => {
    const own = run([PRIVATE_KEY], ls.join("\n"), true).split("\n").map((l) => run(BUILTIN_VALUES, l, false));
    return extra.length ? run(extra, own.join("\n"), true).split("\n") : own;
  };

  // Key words judged once per key name (analytics properties repeat `$browser`, `$current_url`… in every event); bounded.
  const keyMemo = new Map<string, boolean>();
  const sensitive = (k: string): boolean => {
    let hit = keyMemo.get(k);
    if (hit === undefined) {
      hit = !ID_KEYS.has(k) && sensitiveKey(k, deny);
      if (keyMemo.size < 10_000) keyMemo.set(k, hit);
    }
    return hit;
  };

  const value = (v: unknown, depth = 0): unknown => {
    if (typeof v === "string") return text(v);
    if (!v || typeof v !== "object") return v;
    // Past 12 levels nothing is read: it fails closed, so "each string at any depth" holds (`scrubItem`).
    if (depth > 12) return FILTERED;
    if (Array.isArray(v)) return v.map((x) => value(x, depth + 1));
    const out: Record<string, unknown> = {};
    // Keys are client text too (`{"ada@example.com": 1}`): the value patterns run on them as on values. A `__proto__`
    // key stays a key (defined, never assigned: assigning it would set the copy's prototype).
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const key = text(k);
      // A boolean under a sensitive key says only yes or no (a flag named `new-auth-flow` stays true).
      const s = sensitive(k) && x !== null && x !== "" && typeof x !== "boolean" ? FILTERED : value(x, depth + 1);
      if (key === "__proto__") Object.defineProperty(out, key, { value: s, enumerable: true, writable: true, configurable: true });
      else out[key] = s;
    }
    return out;
  };

  const headers = (h: Record<string, string>): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, x] of Object.entries(h)) {
      const lk = k.toLowerCase();
      if (DROP_HEADERS.has(lk)) continue;
      // Third-party SDK events (mueScrub) may carry a non-string header value.
      if (typeof x !== "string") out[k] = sensitiveKey(k, deny) ? FILTERED : (value(x) as string);
      else if (IP_HEADERS.has(lk)) out[k] = x.split(",").map((p) => truncateIp(p.replace(/^for=/i, "").replace(/"/g, ""))).join(", ");
      else out[k] = sensitiveKey(k, deny) ? FILTERED : text(x);
    }
    return out;
  };

  const event = (e: TelemetryEvent): TelemetryEvent => {
    const { request, user, event_id, contexts, ...rest } = e;
    const out = value(rest) as TelemetryEvent;
    // Random hex IDs are kept as they are: about one in 600 holds a digit run the card rule would take.
    if (event_id !== undefined) out.event_id = event_id;
    if (contexts) {
      const { trace, ...c } = contexts;
      const ctx = value(c) as NonNullable<TelemetryEvent["contexts"]>;
      if (trace) {
        const ids = Object.fromEntries((["trace_id", "span_id", "parent_span_id"] as const).filter((k) => trace[k] !== undefined).map((k) => [k, trace[k]]));
        ctx.trace = { ...(value(trace) as TraceContext), ...ids };
      }
      out.contexts = ctx;
    }
    if (user) {
      const { ip_address, ...u } = user;
      out.user = value(u) as NonNullable<TelemetryEvent["user"]>;
      if (ip_address) out.user.ip_address = truncateIp(ip_address);
    }
    if (request) {
      const { headers: h, cookies: _cookies, env, ...r } = request;
      const req = value(r) as NonNullable<TelemetryEvent["request"]>;
      // A query string without its `?` (sentry-python, Node): its first parameter is a parameter too.
      if (typeof r.query_string === "string") req.query_string = text(`?${r.query_string}`).slice(1);
      if (h) req.headers = headers(h);
      if (env) {
        const envOut = value(env) as Record<string, unknown>;
        if (typeof env["REMOTE_ADDR"] === "string") envOut["REMOTE_ADDR"] = truncateIp(env["REMOTE_ADDR"]);
        req.env = envOut;
      }
      out.request = req;
    }
    return out;
  };

  return { text, lines, value: (v) => value(v), event, breadcrumb: (b) => value(b) as Breadcrumb };
}

/**
 * One pass over a whole normalised item (an analytics event, a feedback, a metric row): every field but `exempt` goes
 * through `value` (each string at any depth, map keys included; numbers and booleans as they are), so a field added
 * later is scrubbed without anyone listing it. The item's own field names are Mue's, so they are not judged as keys
 * (`session_id` is not a session secret). Exempt only what the gate made or checked the shape of: hashes taken from raw
 * values first (`userKey`), uuids, hex ids.
 */
export function scrubItem<T extends object>(scrub: Scrubber, item: T, exempt: readonly (keyof T & string)[] = []): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) out[k] = (exempt as readonly string[]).includes(k) ? v : scrub.value(v);
  return out as T;
}

/**
 * The event without its user's identifiers (`id`, `username`, `email`): the gate calls it after computing the user hash,
 * whether or not it scrubs, and Mue again before storing, so only the hash (and the truncated address) is kept or
 * forwarded. Not part of `Scrubber.event`: a client scrubs before the gate hashes, and would leave it nothing to count
 * users by.
 */
export function withoutUserIds(e: TelemetryEvent): TelemetryEvent {
  if (!e.user) return e;
  const { id: _id, username: _username, email: _email, ...user } = e.user;
  const { user: _user, ...rest } = e;
  return Object.keys(user).length ? { ...rest, user } : rest;
}
