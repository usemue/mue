// Provenance: coercion of an SDK's event JSON into `TelemetryEvent`, following the field types of the MIT-licensed
// getsentry/sentry-data-schemas event schema and what the MIT SDKs (sentry-javascript, sentry-python) send (message as a
// string or a `logentry`, exceptions and breadcrumbs as `{values}` or a bare list, tags as an object or pairs). Our own
// limits and defaults. Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was
// consulted (A12). Web APIs only.
import { LEVELS, type Breadcrumb, type ExceptionValue, type Frame, type Level, type TelemetryEvent, type TraceContext } from "./event.ts";
import { FILTERED, scrubber, type Scrubber } from "./scrub.ts";

export const LIMITS = {
  frames: 250,
  exceptions: 10,
  breadcrumbs: 100,
  tags: 50,
  string: 16 * 1024,
  message: 8 * 1024,
  depth: 6,
  arrayItems: 100,
  objectKeys: 200,
} as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const BAD_TEXT = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * The two ways to find and repair what Postgres refuses (H-P4-2a): ES2024's `isWellFormed` / `toWellFormed`, ~87×
 * cheaper per string on Bun/JSC than the lookbehind regex (which JSC does not JIT), and the regex, the same verdicts and
 * repairs, kept for a browser older than Chrome 111, Safari 16.4 or Firefox 119 running the SDK (`clamp` reaches it).
 * NUL is removed before surrogates are repaired, in both, so a NUL between the halves of a pair leaves the pair whole.
 */
export const TEXT_CHECKS = {
  native: { bad: (s: string): boolean => !s.isWellFormed() || s.includes("\u0000"), clean: (s: string): string => s.replace(/\u0000/g, "").toWellFormed() },
  regex: { bad: (s: string): boolean => BAD_TEXT.test(s), clean: (s: string): string => s.replace(/\u0000/g, "").replace(LONE_SURROGATE, "\ufffd") },
};
/** Detected once at load: workerd and Bun have the native methods; an older browser keeps the regex, never a throw. */
const CHECK = typeof "".isWellFormed === "function" && typeof "".toWellFormed === "function" ? TEXT_CHECKS.native : TEXT_CHECKS.regex;

/** Whether Postgres would refuse the string in text or jsonb (a NUL or a lone surrogate). */
export const badText = CHECK.bad;

/**
 * `safeText` without the scrub at the cut: only for an id that is hashed and never stored or forwarded (`userKey`'s
 * "first 200 characters", the `/flags` distinct id), so every wire and every gate hashes the same characters.
 */
export function cutText(s: string, max: number): string {
  return cutClean(CHECK.bad(s) ? CHECK.clean(s) : s, max);
}

/** The cut alone, of a text already cleaned (`cutText`): a surrogate pair is never split. */
function cutClean(s: string, max: number): string {
  if (s.length <= max) return s;
  const last = s.charCodeAt(max - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** The built-in rules: what a cut scrubs before it cuts, unless a project's scrubber is in scope (`withCutRules`). */
const builtin = scrubber();
let cutRules: Scrubber = builtin;
const SPACE = /\s/;

/**
 * `fn` with a project's scrubber (built-in rules plus its `scrub.patterns`) as the rules every cut inside it scrubs with
 * (shape B: a project token straddling a cut kept its prefix, `acme_live_q7w8e9r0t1`, past the project's later scrub,
 * which never saw it whole). The gate and Mue's ingest wrap each item's parse in its project's scrubber; `null` (the
 * gate's test-only `scrub: false`) keeps the built-in rules. The parsers are synchronous, so the scope is exactly the
 * call: an async `fn` is refused, its cuts would run outside it.
 */
export function withCutRules<T>(sc: Scrubber | null | undefined, fn: () => T): T {
  const prev = cutRules;
  cutRules = sc ?? builtin;
  try {
    const out = fn();
    if (out instanceof Promise) throw new Error("withCutRules: fn must be synchronous");
    return out;
  } finally {
    cutRules = prev;
  }
}

/**
 * Where the token that ends `s` starts, its last whitespace-free run: what a cut at `s`'s end split, whatever its shape
 * (P2-38: any secret's start, `alice.smith@e`, `Bearer Abc`, `ghp_abc`, `sk-ant-a`, `password=hun`, `AKIA1234`).
 */
function tokenStart(s: string): number {
  let i = s.length;
  while (i > 0 && !SPACE.test(s[i - 1]!)) i--;
  return i;
}

const DIGIT = /[0-9]/;
const CARD_SEP = /[ -]/;

/**
 * Where the digits that end `s` start, single spaces and dashes between them and one after them included, as the card
 * rule reads them (`4111 1111 1111 `): the one built-in rule whose secret holds whitespace. (A `Bearer ` scheme or a PEM
 * header before a split is no secret, and a PEM body runs to the end of the text.) At most 18 digits, the most a split
 * card (13-19) has before the split, so a long table of numbers keeps the rest. `s.length` when it ends in no digits.
 */
function digitsStart(s: string): number {
  let i = s.length;
  for (let n = 0; n < 18 && i > 0; i--) {
    if (DIGIT.test(s[i - 1]!)) n++;
    else if (!(i > 1 && CARD_SEP.test(s[i - 1]!) && DIGIT.test(s[i - 2]!))) break;
  }
  return i;
}

/**
 * A string Postgres can keep, at most `max` UTF-16 units: NUL removed (no text or jsonb value may hold one), lone
 * surrogates replaced by U+FFFD (jsonb refuses them), and a cut that would split a surrogate pair made one unit
 * shorter. Every string an event carries passes here, object keys included: one bad string once failed a whole batch.
 * A longer string is scrubbed before it is cut (Q6: an email or a token straddling the cut left its prefix,
 * `alice.smith@e`, past every later scrub): cut to twice `max` (the scrub's cost bound; its rules are linear), the
 * rules run (the built-in ones, or the project's in a `withCutRules` scope), then cut to `max`. A token the scrub saw
 * whole was judged by those rules, so the plain cut is kept (QF, P2-33: a long `@scope/pkg@1.2.3` release, URL or path
 * keeps its prefix). Only what the pre-cut split, when it starts before the cut (the scrub shrank the text before it
 * under `max`, or it straddles the cut), may be a secret's start the rules could not see: the token, whatever its shape
 * (`tokenStart`), and the digits of a card written with separators, split inside a group or between two (`digitsStart`),
 * are dropped, and a text that was only that, or whitespace and that, becomes `[Filtered]`, never empty.
 */
export function safeText(s: string, max: number): string {
  if (s.length <= max) return cutText(s, max);
  // Split only when the pre-cut took less than the cleaned text (removed NULs are no split) and not at a token's end.
  // Cleaned once: the rules only ever put clean text in.
  const clean = cutText(s, s.length);
  const pre = cutClean(clean, 2 * max);
  const scrubbed = cutRules.text(pre);
  const cut = cutClean(scrubbed, max);
  let seen = scrubbed.length;
  if (pre.length < clean.length) {
    if (!SPACE.test(clean[pre.length]!)) seen = tokenStart(scrubbed);
    // Digits go on past the pre-cut: maybe a card's.
    if (/^[ -]?[0-9]/.test(clean.slice(pre.length, pre.length + 2))) seen = Math.min(seen, digitsStart(scrubbed));
  }
  if (seen > cut.length || seen === scrubbed.length) return cut;
  const kept = scrubbed.slice(0, seen);
  return kept.trim() ? kept : FILTERED;
}

const str = (v: unknown, max: number = LIMITS.string): string | undefined => (typeof v === "string" ? safeText(v, max) : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined);
const int = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : undefined);

export const HEX32 = /^[0-9a-f]{32}$/;
export const HEX16 = /^[0-9a-f]{16}$/;

/** Bytes as lower-case hex. */
export const hex = (bytes: ArrayBuffer | Uint8Array): string => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

/** A random 32-hex id (event IDs, trace IDs). */
export function hexId(bytes = 16): string {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/**
 * Any value made safe to keep and to serialise: bounded depth, string length, list length and key count; functions,
 * symbols and `undefined` dropped (null in a list); a BigInt as `<n>n`; `toJSON` applied (a Date as its ISO string); a
 * cycle as `[Circular]`; an object whose getter or `toJSON` throws as `[unserialisable]`. `JSON.stringify` of the result
 * cannot throw.
 */
export function clamp(v: unknown, depth: number = LIMITS.depth): unknown {
  return clampIn(v, depth, new Set());
}

function clampIn(v: unknown, depth: number, path: Set<object>): unknown {
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : String(v);
  if (typeof v === "string") return str(v);
  if (typeof v === "bigint") return `${v}n`;
  if (typeof v !== "object") return undefined;
  if (path.has(v)) return "[Circular]";
  if (depth <= 0) return "[depth]";
  path.add(v);
  try {
    const toJSON = (v as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") return clampIn(toJSON.call(v), depth - 1, path);
    if (Array.isArray(v)) return v.slice(0, LIMITS.arrayItems).map((x) => clampIn(x, depth - 1, path) ?? null);
    const out: Obj = {};
    let n = 0;
    for (const [k, x] of Object.entries(v as Obj)) {
      if (n++ >= LIMITS.objectKeys) break;
      const c = clampIn(x, depth - 1, path);
      if (c !== undefined) out[safeText(k, 200)] = c;
    }
    return out;
  } catch {
    return "[unserialisable]";
  } finally {
    path.delete(v);
  }
}

function timestamp(v: unknown, now: number): number {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v > 1e12 ? v / 1000 : v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t / 1000;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return now / 1000;
}

function level(v: unknown): Level {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  if ((LEVELS as readonly string[]).includes(s)) return s as Level;
  if (s === "warn") return "warning";
  if (s === "critical") return "fatal";
  if (s === "log") return "info";
  return "error";
}

function frame(v: unknown): Frame | null {
  if (!isObj(v)) return null;
  const f: Frame = {};
  for (const k of ["filename", "abs_path", "module", "function", "context_line", "debug_id"] as const) {
    const s = str(v[k], 1024);
    if (s !== undefined) f[k] = s;
  }
  for (const k of ["lineno", "colno"] as const) {
    const n = int(v[k]);
    if (n !== undefined) f[k] = n;
  }
  if (typeof v["in_app"] === "boolean") f.in_app = v["in_app"];
  for (const k of ["pre_context", "post_context"] as const) {
    if (Array.isArray(v[k])) f[k] = (v[k] as unknown[]).slice(0, 10).map((x) => str(x, 1024) ?? "");
  }
  if (isObj(v["vars"])) f.vars = clamp(v["vars"], 3) as Obj;
  return f;
}

function frames(v: unknown): Frame[] {
  const list = isObj(v) && Array.isArray(v["frames"]) ? (v["frames"] as unknown[]) : [];
  // Innermost frames are last: keep the newest ones when a stack is cut.
  return list.slice(-LIMITS.frames).map(frame).filter((f): f is Frame => !!f);
}

function exceptionValue(v: unknown): ExceptionValue | null {
  if (!isObj(v)) return null;
  const e: ExceptionValue = {};
  const type = str(v["type"], 256);
  const value = str(v["value"], LIMITS.message);
  const mod = str(v["module"], 256);
  if (type !== undefined) e.type = type;
  if (value !== undefined) e.value = value;
  if (mod !== undefined) e.module = mod;
  if (isObj(v["mechanism"])) {
    const m = v["mechanism"];
    e.mechanism = { ...(str(m["type"], 64) !== undefined ? { type: str(m["type"], 64)! } : {}), ...(typeof m["handled"] === "boolean" ? { handled: m["handled"] } : {}) };
  }
  const st = frames(v["stacktrace"]);
  if (st.length) e.stacktrace = { frames: st };
  return e.type === undefined && e.value === undefined && !e.stacktrace ? null : e;
}

function listOf(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (isObj(v) && Array.isArray(v["values"])) return v["values"] as unknown[];
  return [];
}

function breadcrumb(v: unknown, now: number): Breadcrumb | null {
  if (!isObj(v)) return null;
  const b: Breadcrumb = { timestamp: timestamp(v["timestamp"], now) };
  for (const k of ["type", "category", "level"] as const) {
    const s = str(v[k], 128);
    if (s !== undefined) b[k] = s;
  }
  const m = str(v["message"], LIMITS.message);
  if (m !== undefined) b.message = m;
  if (isObj(v["data"])) b.data = clamp(v["data"], 4) as Obj;
  return b;
}

function tags(v: unknown): Record<string, string> | undefined {
  const pairs: [unknown, unknown][] = Array.isArray(v) ? v.filter((p): p is unknown[] => Array.isArray(p) && p.length === 2).map((p) => [p[0], p[1]]) : isObj(v) ? Object.entries(v) : [];
  const out: Record<string, string> = {};
  for (const [k, x] of pairs.slice(0, LIMITS.tags)) {
    const key = str(k, 32);
    const val = str(x, 200);
    if (key && val !== undefined) out[key] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

export function traceContext(v: unknown): TraceContext | undefined {
  if (!isObj(v)) return undefined;
  const tid = typeof v["trace_id"] === "string" ? v["trace_id"].toLowerCase().replace(/-/g, "") : "";
  const sid = typeof v["span_id"] === "string" ? v["span_id"].toLowerCase() : "";
  if (!HEX32.test(tid) || !HEX16.test(sid)) return undefined;
  const t: TraceContext = { trace_id: tid, span_id: sid };
  const p = typeof v["parent_span_id"] === "string" ? v["parent_span_id"].toLowerCase() : "";
  if (HEX16.test(p)) t.parent_span_id = p;
  const op = str(v["op"], 128);
  if (op) t.op = op;
  const status = str(v["status"], 64);
  if (status) t.status = status;
  return t;
}

function message(v: Obj): string | undefined {
  const m = v["message"] ?? v["logentry"];
  if (typeof m === "string") return str(m, LIMITS.message);
  if (isObj(m)) return str(m["formatted"], LIMITS.message) ?? str(m["message"], LIMITS.message);
  return undefined;
}

/**
 * An SDK's event JSON as a `TelemetryEvent`. Never throws on content: unknown fields are dropped, wrong types are left
 * out, a missing ID or timestamp is filled. `release` and `environment` are always present (null / "production").
 */
export function normalizeEvent(raw: unknown, now = Date.now()): TelemetryEvent {
  const v: Obj = isObj(raw) ? raw : {};
  const id = typeof v["event_id"] === "string" ? v["event_id"].toLowerCase().replace(/-/g, "") : "";
  const ev: TelemetryEvent = {
    event_id: HEX32.test(id) ? id : hexId(),
    timestamp: timestamp(v["timestamp"], now),
    platform: str(v["platform"], 64) || "other",
    level: level(v["level"]),
    release: str(v["release"], 200) || null,
    environment: str(v["environment"], 64) || "production",
  };
  for (const k of ["dist", "server_name", "logger", "transaction"] as const) {
    const s = str(v[k], 256);
    if (s) ev[k] = s;
  }
  const msg = message(v);
  if (msg) ev.message = msg;
  const ex = listOf(v["exception"]).slice(-LIMITS.exceptions).map(exceptionValue).filter((e): e is ExceptionValue => !!e);
  if (ex.length) ev.exception = { values: ex };
  const crumbs = listOf(v["breadcrumbs"]).slice(-LIMITS.breadcrumbs).map((b) => breadcrumb(b, now)).filter((b): b is Breadcrumb => !!b);
  if (crumbs.length) ev.breadcrumbs = { values: crumbs };
  const t = tags(v["tags"]);
  if (t) ev.tags = t;
  if (isObj(v["user"])) {
    const u = v["user"];
    const user: NonNullable<TelemetryEvent["user"]> = {};
    for (const k of ["id", "email", "ip_address", "username", "segment"] as const) {
      const s = str(u[k], 256);
      if (s) user[k] = s;
    }
    if (Object.keys(user).length) ev.user = user;
  }
  if (isObj(v["request"])) {
    const r = v["request"];
    const req: NonNullable<TelemetryEvent["request"]> = {};
    const url = str(r["url"], 4096);
    const method = str(r["method"], 16);
    if (url) req.url = url;
    if (method) req.method = method;
    if (isObj(r["headers"]) || Array.isArray(r["headers"])) {
      const h: Record<string, string> = {};
      const pairs = Array.isArray(r["headers"]) ? (r["headers"] as unknown[]).filter((p): p is unknown[] => Array.isArray(p) && p.length === 2).map((p) => [p[0], p[1]] as const) : Object.entries(r["headers"] as Obj);
      for (const [k, x] of pairs.slice(0, 100)) {
        const key = str(k, 128);
        const val = str(x, 4096);
        if (key && val !== undefined) h[key] = val;
      }
      req.headers = h;
    }
    for (const k of ["cookies", "query_string", "data"] as const) if (r[k] !== undefined) req[k] = clamp(r[k], 4);
    if (isObj(r["env"])) req.env = clamp(r["env"], 2) as Obj;
    if (Object.keys(req).length) ev.request = req;
  }
  if (isObj(v["contexts"])) {
    const ctx: Record<string, Record<string, unknown>> = {};
    for (const [k, x] of Object.entries(v["contexts"]).slice(0, 30)) {
      if (k === "trace") continue;
      if (isObj(x)) ctx[safeText(k, 64)] = clamp(x, 4) as Obj;
    }
    const tr = traceContext(v["contexts"]["trace"]);
    if (tr) (ctx as NonNullable<TelemetryEvent["contexts"]>).trace = tr;
    if (Object.keys(ctx).length) ev.contexts = ctx;
  }
  if (isObj(v["extra"])) ev.extra = clamp(v["extra"], 5) as Obj;
  if (Array.isArray(v["fingerprint"])) {
    const fp = (v["fingerprint"] as unknown[]).slice(0, 10).map((x) => str(x, 256)).filter((x): x is string => x !== undefined);
    if (fp.length) ev.fingerprint = fp;
  }
  if (isObj(v["sdk"])) {
    const s = v["sdk"];
    ev.sdk = { ...(str(s["name"], 128) ? { name: str(s["name"], 128)! } : {}), ...(str(s["version"], 64) ? { version: str(s["version"], 64)! } : {}) };
  }
  if (v["debug_meta"] !== undefined) ev.debug_meta = clamp(v["debug_meta"], 5);
  return ev;
}
